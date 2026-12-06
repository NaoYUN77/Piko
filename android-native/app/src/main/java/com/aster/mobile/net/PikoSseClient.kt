package com.aster.mobile.net

import com.aster.mobile.SseEventParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Foreground UI SSE subscription to `/api/v1/events`, sharing the exact line parser
 * ([SseEventParser]) the background keep-alive service uses.
 *
 * - `?after=` + `Last-Event-ID` replay from a durable cursor on every reconnect.
 * - Exponential backoff 1s → 15s (mirrors the web client's ladder).
 * - 45s read watchdog: the server heartbeats every 15s, so a socket silent for 45s
 *   is treated as half-open and reconnected.
 */
class PikoSseClient(
    private val baseUrlProvider: () -> String,
    private val cursorStore: CursorStore,
    private val onEvent: (event: ServerEvent, eventId: Long) -> Unit,
    private val client: OkHttpClient = PikoApiClient.defaultClient()
        // Server heartbeats every 15s; 45s of silence means a half-open NAT socket.
        .newBuilder().readTimeout(45, TimeUnit.SECONDS).build(),
) {

    /** Durable cursor abstraction — backed by SharedPreferences in the app, a map in tests. */
    interface CursorStore {
        fun load(): Long
        fun save(id: Long)
    }

    enum class State { IDLE, CONNECTING, OPEN, RECONNECTING, CLOSED }

    private val _state = MutableStateFlow(State.IDLE)
    val state: StateFlow<State> = _state

    @Volatile private var running = false
    @Volatile private var lastActivityAtMs: Long = 0L
    @Volatile private var activeCall: Call? = null
    @Volatile private var nudgeRequested = false
    private val wakeSignal = Channel<Unit>(Channel.CONFLATED)
    private var job: Job? = null
    private val lastEventId = AtomicLong(0)

    fun start(scope: CoroutineScope) {
        if (running) return
        running = true
        lastEventId.set(cursorStore.load())
        job = scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        running = false
        nudgeRequested = false
        activeCall?.cancel()
        activeCall = null
        wakeSignal.trySend(Unit)
        job?.cancel()
        job = null
        _state.value = State.CLOSED
    }

    /**
     * Immediately drop a half-open socket and/or cancel exponential backoff when returning to
     * foreground so missed events replay without waiting up to 45s readTimeout + backoff.
     */
    fun nudgeReconnect(force: Boolean = false) {
        if (!running) return
        val silentMs = System.currentTimeMillis() - lastActivityAtMs
        if (!force && _state.value == State.OPEN && lastActivityAtMs > 0L && silentMs <= 20_000L) {
            return
        }
        nudgeRequested = true
        activeCall?.cancel()
        client.connectionPool.evictAll()
        wakeSignal.trySend(Unit)
    }

    private suspend fun waitBackoff(ms: Long) {
        if (!running || nudgeRequested) return
        withTimeoutOrNull(ms) {
            wakeSignal.receive()
        }
    }

    private suspend fun loop() {
        var attempt = 0
        while (running && kotlinx.coroutines.currentCoroutineContext().isActive) {
            nudgeRequested = false
            wakeSignal.tryReceive()
            _state.value = if (attempt == 0) State.CONNECTING else State.RECONNECTING
            val baseUrl = baseUrlProvider().trimEnd('/')
            if (baseUrl.isBlank()) {
                waitBackoff(1_000L)
                if (nudgeRequested) attempt = 0
                continue
            }
            try {
                streamOnce(baseUrl)
                attempt = 0
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                if (nudgeRequested) {
                    attempt = 0
                } else {
                    attempt += 1
                }
            }
            if (!running) break
            if (nudgeRequested) {
                attempt = 0
                continue
            }
            waitBackoff(minOf(1_000L * (1L shl minOf(attempt, 4)), 15_000L))
            if (nudgeRequested) attempt = 0
        }
        _state.value = State.CLOSED
    }

    private fun streamOnce(baseUrl: String) {
        // Re-read durable cursor before every connect so foreground picks up any events
        // already consumed by AsterKeepAliveService while backgrounded.
        val persisted = cursorStore.load()
        val cursor = lastEventId.accumulateAndGet(persisted) { current, loaded ->
            maxOf(current, loaded)
        }
        val url = baseUrl + "/api/v1/events" + if (cursor > 0) "?after=$cursor" else ""
        val request = Request.Builder().url(url)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .header(PikoApiClient.CLIENT_HEADER, PikoApiClient.CLIENT_HEADER_VALUE)
            .apply { if (cursor > 0) header("Last-Event-ID", cursor.toString()) }
            .build()

        val call = client.newCall(request)
        activeCall = call
        if (nudgeRequested || !running) {
            call.cancel()
            if (activeCall === call) activeCall = null
            return
        }
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) throw ApiException("HTTP_${response.code}", "SSE ${response.code}", response.code)
                val body = response.body ?: throw ApiException("NETWORK_ERROR", "SSE empty body")
                lastActivityAtMs = System.currentTimeMillis()
                _state.value = State.OPEN

                val parser = SseEventParser()
                BufferedReader(InputStreamReader(body.byteStream(), StandardCharsets.UTF_8)).use { reader ->
                    while (running) {
                        // readLine() is bounded by the socket's 45s read timeout — silence
                        // past that throws SocketTimeoutException and drops to the backoff.
                        val line = reader.readLine() ?: break
                        lastActivityAtMs = System.currentTimeMillis()
                        parser.feedLine(line) { eventType, data, id ->
                            if (id > 0) {
                                lastEventId.accumulateAndGet(id) { cur, next -> maxOf(cur, next) }
                                cursorStore.save(id)
                            }
                            // Pass 0L for non-persisted live events so replay guards never
                            // mistake them for historical replays (id <= sseResumeCursor).
                            onEvent(ServerEventParser.parse(eventType, data), if (id > 0) id else 0L)
                        }
                    }
                    parser.flush { eventType, data, id ->
                        onEvent(ServerEventParser.parse(eventType, data), if (id > 0) id else 0L)
                    }
                }
            }
        } finally {
            if (activeCall === call) {
                activeCall = null
            }
        }
    }
}
