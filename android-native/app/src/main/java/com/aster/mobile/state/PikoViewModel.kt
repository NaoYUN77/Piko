package com.aster.mobile.state

import android.app.Application
import android.content.SharedPreferences
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.aster.mobile.AsterEasyTier
import com.aster.mobile.AsterKeepAliveService
import com.aster.mobile.AsterNotificationPoster
import com.aster.mobile.AsterSyncWorker
import com.aster.mobile.PikoSoundPlayer
import com.aster.mobile.PikoSynthesis
import com.aster.mobile.SseEventParser
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.ApprovalRequestView
import com.aster.mobile.net.BrowserHandoffView
import com.aster.mobile.net.BrowserStatusSnapshot
import com.aster.mobile.net.BrowserStreamClient
import com.aster.mobile.net.ConnectorListResponse
import com.aster.mobile.net.CredentialRequestView
import com.aster.mobile.net.HealthProbe
import com.aster.mobile.net.LiveStreamSnapshot
import com.aster.mobile.net.McpServerSummary
import com.aster.mobile.net.MessageModel
import com.aster.mobile.net.ModelEntry
import com.aster.mobile.net.ModelsResponse
import com.aster.mobile.net.PairLink
import com.aster.mobile.net.PikoApiClient
import com.aster.mobile.net.PikoSseClient
import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.SavedSecretMetadata
import com.aster.mobile.net.SecretInjectionRequestView
import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.SkillsListResponse
import com.aster.mobile.net.UiMessage
import com.aster.mobile.net.UploadedAttachment
import com.aster.mobile.net.evalCaptureBody
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * Single state owner for the whole app — the Kotlin equivalent of the web client's
 * zustand stores (chat / connection / queue / approvals / secrets / browser / model).
 */
class PikoViewModel(app: Application) : AndroidViewModel(app) {

    enum class ConnectionState { UNPAIRED, CONNECTING, CONNECTED, ERROR }

    /** What the CONNECTING UI should say: tunnel bring-up vs HTTP readiness probe. */
    enum class ConnectPhase { NONE, TUNNEL, PROBE }

    data class PendingAttachment(
        val localId: String,
        val name: String,
        val mimeType: String,
        val isImage: Boolean,
        val uploading: Boolean = true,
        val uploaded: UploadedAttachment? = null,
        val error: String? = null,
    )

    data class UiState(
        val connection: ConnectionState = ConnectionState.UNPAIRED,
        val connectPhase: ConnectPhase = ConnectPhase.NONE,
        val baseUrl: String = "",
        val tunnelPort: Int = 0,
        val error: String? = null,
        val messages: List<ChatItem> = emptyList(),
        val serverMessages: List<UiMessage> = emptyList(),
        val hasMore: Boolean = false,
        val nextCursor: String? = null,
        val live: LiveStreamSnapshot? = null,
        val activeRequestId: String? = null,
        val activeStatus: String? = null,
        val queue: List<QueuedRequest> = emptyList(),
        val promoting: Set<String> = emptySet(),
        val approvals: List<ApprovalRequestView> = emptyList(),
        val pendingSecrets: List<SecretInjectionRequestView> = emptyList(),
        val credentialRequest: CredentialRequestView? = null,
        val browser: BrowserStatusSnapshot? = null,
        val handoff: BrowserHandoffView? = null,
        val models: ModelsResponse? = null,
        val sseState: PikoSseClient.State = PikoSseClient.State.IDLE,
        val keepAliveEnabled: Boolean = false,
        val notificationsGranted: Boolean = true,
        val notifBannerDismissed: Boolean = false,
        val themeMode: ThemeMode = ThemeMode.DARK,
        val subagents: List<com.aster.mobile.net.SubagentSnapshot> = emptyList(),
        val automations: com.aster.mobile.net.AutomationsResponse? = null,
        val connectorList: ConnectorListResponse? = null,
        val mcpServers: List<McpServerSummary> = emptyList(),
        val mcpLoaded: Boolean = false,
        val skills: SkillsListResponse = SkillsListResponse(),
        val skillsLoaded: Boolean = false,
        val savedSecrets: List<SavedSecretMetadata> = emptyList(),
        val savedSecretsLoaded: Boolean = false,
        val skillsVersion: Int = 0,
        val foregroundResumeEpoch: Int = 0,
        val soundEnabled: Boolean = true,
        val hapticsEnabled: Boolean = true,
        val pendingAttachments: List<PendingAttachment> = emptyList(),
        val toast: String? = null,
    )

    private val _ui = MutableStateFlow(UiState())
    val ui: StateFlow<UiState> = _ui.asStateFlow()

    private val app: Application = app
    private val cache = MessageCache(app)
    private val outgoing = LinkedHashMap<String, OutgoingMessage>()
    private val remoteSteers = LinkedHashMap<String, OutgoingMessage>()

    @Volatile
    private var api: PikoApiClient? = null
    private var sse: PikoSseClient? = null
    private var sseCollectJob: Job? = null
    private var historyJob: Job? = null
    private var foregroundRecoveryJob: Job? = null

    @Volatile
    private var wasBackgrounded: Boolean = false

    @Volatile
    private var hasReceivedSnapshot: Boolean = false

    /**
     * Cursor snapshot taken at (re)subscribe time. Frames arriving with
     * `id <= sseResumeCursor` are server replays of events that already fired —
     * they update state but must never re-trigger the audible cues.
     */
    @Volatile
    private var sseResumeCursor: Long = 0

    /**
     * Lazy-by-provider: resolves `api` at each use, so it is safe to touch while
     * CONNECTING (api still null) and always follows the newest connection after
     * a re-pair instead of pinning the first PikoApiClient forever.
     */
    val browserStream = BrowserStreamClient(apiProvider = { api }, scope = viewModelScope)

    /** Foreground cue engine (synthesized bells + haptics) shared by SSE triggers and 试听. */
    val soundPlayer = PikoSoundPlayer(app)

    /** Live REST client for native screens (usage / connectors / providers). Null while unpaired. */
    fun apiClient(): PikoApiClient? = api

    private val keepAlivePrefs: SharedPreferences
        get() = app.getSharedPreferences("aster_keepalive", 0)

    private val uiPrefs: SharedPreferences
        get() = app.getSharedPreferences(ThemeMode.PREFS_NAME, 0)

    companion object {
        // Shared with AsterKeepAliveService (its PREFS_NAME/PREF_* are package-private Java).
        private const val KEY_BASE_URL = "baseUrl"
        private const val KEY_LAST_EVENT_ID = "lastEventId"
        private const val KEY_USER_DISABLED_KEEP_ALIVE = "userDisabledKeepAlive"
        private const val MAX_ATTACHMENTS = 6
        private const val MAX_IMAGE_BYTES = 12L * 1024L * 1024L
        private const val MAX_FILE_BYTES = 25L * 1024L * 1024L
    }

    init {
        update { s ->
            s.copy(
                themeMode = ThemeMode.fromStorage(uiPrefs.getString(ThemeMode.KEY_THEME_MODE, null)),
                notifBannerDismissed = uiPrefs.getBoolean(ThemeMode.KEY_NOTIF_BANNER_DISMISSED, false),
                soundEnabled = soundPlayer.soundEnabled,
                hapticsEnabled = soundPlayer.hapticsEnabled,
            )
        }
        // SWR: paint the last snapshot immediately, before any network touches glass.
        // Corrupt SharedPreferences / payloads must never crash the launch.
        val cached = runCatching { cache.load() }.getOrDefault(emptyList())
        if (cached.isNotEmpty()) {
            update { s ->
                s.copy(
                    serverMessages = cached,
                    messages = Conversation.mergeHistory(cached, outgoing.values.toList(), remoteSteers.values.toList()),
                )
            }
        }
        runCatching { autoConnect() }
    }

    private inline fun update(crossinline f: (UiState) -> UiState) {
        _ui.value = f(_ui.value)
    }

    /* ============================ connection ============================ */

    /** Stored pair info present → reconnect without any user involvement. */
    private fun autoConnect() {
        val pairLink = AsterEasyTier.pairLinkFromPreferences(app)
        val direct = keepAlivePrefs.getString("directBaseUrl", "") ?: ""
        when {
            !pairLink.isNullOrBlank() -> connect(PairLink.Parsed.EasyTier(pairLink, null))
            !direct.isBlank() -> connect(PairLink.Parsed.Direct(direct))
        }
    }

    fun pair(raw: String) {
        val parsed = try {
            PairLink.parse(raw)
        } catch (e: PairLink.ParseException) {
            update { it.copy(error = e.message) }
            return
        }
        when (parsed) {
            is PairLink.Parsed.Direct ->
                keepAlivePrefs.edit().putString("directBaseUrl", parsed.baseUrl).apply()
            is PairLink.Parsed.EasyTier -> Unit // persisted by AsterEasyTier.connect
        }
        connect(parsed)
    }

    /** Last stored pairing target (EasyTier link or direct base URL), if any. */
    fun savedPairTarget(): String {
        val link = AsterEasyTier.pairLinkFromPreferences(app)
        if (!link.isNullOrBlank()) return link.trim()
        return keepAlivePrefs.getString("directBaseUrl", "")?.trim() ?: ""
    }

    fun connect(parsed: PairLink.Parsed) {
        update {
            it.copy(
                connection = ConnectionState.CONNECTING,
                connectPhase = if (parsed is PairLink.Parsed.EasyTier) {
                    ConnectPhase.TUNNEL
                } else ConnectPhase.PROBE,
                error = null,
            )
        }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val base = when (parsed) {
                    is PairLink.Parsed.Direct -> parsed.baseUrl
                    is PairLink.Parsed.EasyTier ->
                        AsterEasyTier.connect(app, parsed.pairLink)
                }
                onTunnelReady(base)
            } catch (t: Throwable) {
                // JNI errors (UnsatisfiedLinkError etc.) and serialization/network
                // Throwables degrade to the error card — never a crash.
                if (t is kotlinx.coroutines.CancellationException) throw t
                update {
                    it.copy(
                        connection = ConnectionState.ERROR,
                        connectPhase = ConnectPhase.NONE,
                        error = t.message ?: "连接失败",
                    )
                }
            }
        }
    }

    /**
     * Health probe after the tunnel reports bound — the HTTP server inside the mesh
     * needs a beat to come up, and first-handshake NAT traversal on mobile data can
     * be slow, so probe ~18s before declaring failure (see [HealthProbe]).
     */
    private suspend fun onTunnelReady(base: String) {
        update { it.copy(connectPhase = ConnectPhase.PROBE) }
        val normalizedBase = base.trim().trimEnd('/')
        if (normalizedBase.isNotBlank()) {
            keepAlivePrefs.edit().putString(KEY_BASE_URL, normalizedBase).apply()
        }
        val client = PikoApiClient(normalizedBase)
        var lastError: Exception? = null
        for (delayMs in HealthProbe.delaysMs()) {
            try {
                client.health()
                onConnected(client, normalizedBase)
                return
            } catch (e: Exception) {
                lastError = e
                delay(delayMs)
            }
        }
        update {
            it.copy(
                connection = ConnectionState.ERROR,
                connectPhase = ConnectPhase.NONE,
                error = lastError?.message ?: "服务器健康检查未通过",
            )
        }
    }

    private suspend fun onConnected(client: PikoApiClient, base: String) {
        api = client
        keepAlivePrefs.edit().putString(KEY_BASE_URL, base).apply()
        val userDisabled = keepAlivePrefs.getBoolean(KEY_USER_DISABLED_KEEP_ALIVE, false)
        update {
            it.copy(
                connection = ConnectionState.CONNECTED,
                connectPhase = ConnectPhase.NONE,
                baseUrl = base,
                tunnelPort = base.substringAfterLast(':').toIntOrNull() ?: 0,
                keepAliveEnabled = !userDisabled && AsterKeepAliveService.isEnabledInPreferences(app),
            )
        }
        if (!userDisabled) {
            setKeepAliveEnabled(true, userInitiated = false)
        }
        startSse()
        refreshAll()
    }

    /** Called from MainActivity.onPause() so the next foreground resume forces fresh SSE + history sync. */
    fun onAppBackground() {
        wasBackgrounded = true
    }

    /**
     * Called from MainActivity.onResume(). Evicts half-open pooled sockets immediately,
     * checks whether EasyTier moved to a new port or needs revival, wakes foreground SSE,
     * syncs missed chat history/queue/approvals (since AsterKeepAliveService advances the
     * shared SSE cursor while backgrounded), and ONLY THEN bumps [UiState.foregroundResumeEpoch]
     * so dependent screens refresh over a verified live tunnel.
     */
    fun onAppForeground() {
        val returningFromBackground = wasBackgrounded
        wasBackgrounded = false
        api?.evictIdleConnections()
        val s = _ui.value
        val shouldRecover = s.connection == ConnectionState.CONNECTED ||
            (s.connection == ConnectionState.CONNECTING && savedPairTarget().isNotBlank())
        if (!shouldRecover) return
        if (foregroundRecoveryJob?.isActive == true) return
        foregroundRecoveryJob = viewModelScope.launch(Dispatchers.IO) {
            try {
                // 1. Sync baseUrl if AsterKeepAliveService restarted EasyTier on a new local port.
                var baseUrlChanged = false
                val storedBase = AsterKeepAliveService.baseUrlFromPreferences(app).trim().trimEnd('/')
                val currentClient = api
                if (storedBase.isNotBlank() && currentClient != null &&
                    storedBase != currentClient.baseUrl.trimEnd('/')
                ) {
                    baseUrlChanged = true
                    currentClient.baseUrl = storedBase
                    currentClient.evictIdleConnections()
                    update {
                        it.copy(
                            baseUrl = storedBase,
                            tunnelPort = storedBase.substringAfterLast(':').toIntOrNull() ?: it.tunnelPort,
                        )
                    }
                }

                // 2. Fast liveness probe; heal EasyTier if the tunnel went down while backgrounded.
                val healthy = api?.quickHealthCheck() == true
                if (!healthy) {
                    val pairLink = AsterEasyTier.pairLinkFromPreferences(app)?.trim().orEmpty()
                    if (pairLink.isNotBlank()) {
                        val healedUrl = runCatching {
                            if (AsterEasyTier.ensureRunning(app)) {
                                AsterEasyTier.localUrlFromPreferences(app)?.trim()?.trimEnd('/').orEmpty()
                            } else {
                                AsterEasyTier.connect(app, pairLink).trim().trimEnd('/')
                            }
                        }.getOrNull().orEmpty()
                        if (healedUrl.isNotBlank()) {
                            val existingApi = api
                            if (existingApi != null) {
                                existingApi.baseUrl = healedUrl
                                existingApi.evictIdleConnections()
                            } else {
                                api = PikoApiClient(healedUrl)
                            }
                            baseUrlChanged = true
                            keepAlivePrefs.edit().putString(KEY_BASE_URL, healedUrl).apply()
                            update {
                                it.copy(
                                    baseUrl = healedUrl,
                                    tunnelPort = healedUrl.substringAfterLast(':').toIntOrNull() ?: it.tunnelPort,
                                )
                            }
                        }
                    }
                }

                // 3. Advance replay cursor from prefs and force-reconnect SSE when returning
                // from background (Android/OEM ROMs freeze idle sockets in <20s, and keep-alive
                // may have advanced KEY_LAST_EVENT_ID past request.done while backgrounded).
                val latestCursor = AsterKeepAliveService.lastEventIdFromPreferences(app)
                if (latestCursor > sseResumeCursor) {
                    sseResumeCursor = latestCursor
                }
                val forceReconnect = returningFromBackground || !healthy || baseUrlChanged
                sse?.nudgeReconnect(force = forceReconnect)

                // 4. Refresh chat history + operational slices on Main so replies that completed
                // in background (already past the shared SSE cursor) appear immediately.
                withContext(Dispatchers.Main) {
                    refreshHistory()
                    refreshQueue()
                    refreshApprovals()
                    refreshPendingSecrets()
                    refreshBrowserStatus()
                    refreshAutomations()
                    refreshConnectors()
                    refreshMcpServers()
                    refreshSkills()
                    refreshSavedSecrets()
                }
            } finally {
                // 5. Signal foreground screens (e.g. 连接) only after recovery has completed.
                update { it.copy(foregroundResumeEpoch = it.foregroundResumeEpoch + 1) }
            }
        }
    }

    private fun refreshAll() {
        viewModelScope.launch {
            refreshHistory()
            refreshQueue()
            refreshModels()
            refreshApprovals()
            refreshPendingSecrets()
            refreshBrowserStatus()
            refreshAutomations()
            refreshConnectors()
            refreshMcpServers()
            refreshSkills()
            refreshSavedSecrets()
        }
    }

    /* ============================ SSE ============================ */

    private fun startSse() {
        sse?.stop()
        val cursorStore = object : PikoSseClient.CursorStore {
            override fun load(): Long = AsterKeepAliveService.lastEventIdFromPreferences(app)
            override fun save(id: Long) {
                keepAlivePrefs.edit().putLong(KEY_LAST_EVENT_ID, id).apply()
            }
        }
        sseResumeCursor = AsterKeepAliveService.lastEventIdFromPreferences(app)
        val client = PikoSseClient(
            baseUrlProvider = { _ui.value.baseUrl },
            cursorStore = cursorStore,
            onEvent = { ev, id ->
                viewModelScope.launch(Dispatchers.Main) {
                    handleEvent(ev, id)
                }
            },
        )
        sse = client
        client.start(viewModelScope)
        sseCollectJob?.cancel()
        sseCollectJob = viewModelScope.launch {
            client.state.collect { st -> update { it.copy(sseState = st) } }
        }
    }

    private fun handleEvent(ev: ServerEvent, eventId: Long = 0) {
        // Replay guard: server replays everything after the durable cursor on
        // reconnect — state updates are wanted, audible re-notification is not.
        val isFreshEvent = eventId <= 0 || eventId > sseResumeCursor
        if (isFreshEvent) {
            if (wasBackgrounded) {
                // Foreground SSE socket may still be open for 10-60s after onPause() and
                // consume events ahead of AsterKeepAliveService — post a deduped heads-up
                // system notification directly so background replies never vanish silently.
                dispatchBackgroundNotificationIfNeeded(ev)
            } else {
                when (ev) {
                    is ServerEvent.RequestDone, is ServerEvent.HostMessage ->
                        soundPlayer.play(PikoSynthesis.SoundCue.REPLY_DONE)
                    is ServerEvent.ApprovalRequested, is ServerEvent.SecretInjectionRequested,
                    is ServerEvent.BrowserHandoffRequested ->
                        soundPlayer.play(PikoSynthesis.SoundCue.ATTENTION)
                    is ServerEvent.RequestFailed ->
                        soundPlayer.play(PikoSynthesis.SoundCue.ERROR)
                    else -> Unit
                }
            }
        }
        when (ev) {
            is ServerEvent.Snapshot -> {
                val isReconnect = hasReceivedSnapshot
                hasReceivedSnapshot = true
                val resolvedLive = Conversation.resolveSnapshotLive(ev.activeRequest, ev.live)
                update { s ->
                    s.copy(
                        activeRequestId = ev.activeRequest?.requestId,
                        activeStatus = ev.activeRequest?.status,
                        queue = ev.queue ?: s.queue,
                        approvals = ev.pendingApprovals ?: s.approvals,
                        live = resolvedLive,
                        browser = ev.browser ?: s.browser,
                        pendingSecrets = ev.pendingSecretInjections ?: s.pendingSecrets,
                        subagents = ev.activeSubagents ?: s.subagents,
                    )
                }
                val active = ev.activeRequest
                if (active != null && active.requestId.isNotBlank()) {
                    val target = active.clientMessageId?.let { outgoing[it] }
                        ?: outgoing.values.find { it.requestId == active.requestId }
                    if (target != null) {
                        outgoing[target.clientMessageId] = if (active.status == "running") {
                            Conversation.markRunning(target, active.requestId)
                        } else {
                            Conversation.markQueued(target, active.requestId, active.requestId, active.status)
                        }
                    }
                }
                ev.browser?.pendingHandoff?.let { h -> update { it.copy(handoff = h) } }
                emitMessages()
                // On any SSE reconnect, pull authoritative history so replies finished during
                // a disconnect or background keep-alive gap always surface in the chat list.
                if (isReconnect) {
                    refreshHistory()
                }
            }
            is ServerEvent.QueueChanged -> {
                val reconciled = Conversation.reconcileWithQueue(outgoing.values.toList(), ev.items)
                outgoing.clear()
                reconciled.forEach { outgoing[it.clientMessageId] = it }
                update { it.copy(queue = ev.items, promoting = emptySet()) }
                emitMessages()
            }
            is ServerEvent.RequestQueued -> {
                val uiNow = _ui.value
                val own = outgoing[ev.clientMessageId]
                if (own != null) {
                    outgoing[ev.clientMessageId] = Conversation.markQueued(
                        own,
                        ev.requestId,
                        uiNow.activeRequestId,
                        uiNow.activeStatus,
                    )
                }
                update { s ->
                    val alreadyRunning = s.activeRequestId == ev.requestId && s.activeStatus == "running"
                    if (alreadyRunning || s.queue.any { it.requestId == ev.requestId }) s
                    else s.copy(
                        queue = s.queue + QueuedRequest(
                            ev.requestId,
                            ev.clientMessageId,
                            own?.text ?: "",
                            own?.createdAt ?: 0L,
                        ),
                    )
                }
                emitMessages()
            }
            is ServerEvent.RequestRunning -> {
                update { s ->
                    s.copy(
                        activeRequestId = ev.requestId,
                        activeStatus = "running",
                        live = s.live ?: LiveStreamSnapshot(running = true),
                        queue = s.queue.filterNot {
                            it.requestId == ev.requestId ||
                                (ev.clientMessageId != null && it.clientMessageId == ev.clientMessageId)
                        },
                    )
                }
                markOutgoingRunning(ev.requestId, ev.clientMessageId)
            }
            is ServerEvent.RequestDone -> {
                markOutgoingStatus(ev.requestId, ev.message.clientMessageId, OutgoingStatus.DONE)
                update { it.copy(activeRequestId = null, activeStatus = null, live = null) }
                mergeDoneMessage(ev.message)
                refreshHistory()
            }
            is ServerEvent.RequestFailed -> {
                markOutgoingStatus(ev.requestId, null, OutgoingStatus.FAILED, ev.code)
                update { it.copy(activeRequestId = null, activeStatus = null, live = null) }
                emitMessages()
                refreshHistory()
            }
            is ServerEvent.RequestAborted -> {
                update { s ->
                    s.copy(
                        activeRequestId = if (s.activeRequestId == ev.requestId) null else s.activeRequestId,
                        activeStatus = if (s.activeRequestId == ev.requestId) null else s.activeStatus,
                        live = if (s.activeRequestId == ev.requestId) null else s.live,
                        queue = s.queue.filterNot { it.requestId == ev.requestId },
                    )
                }
                removeOutgoingByRequestId(ev.requestId)
                refreshHistory()
            }
            is ServerEvent.RequestSteered -> {
                // Own optimistic steer? Fill requestId only. Remote steer → temp user row.
                val own = outgoing.values.find { it.clientMessageId == ev.clientMessageId }
                if (own != null) {
                    outgoing[own.clientMessageId] = Conversation.markSteerEcho(own, ev.steerId)
                } else if (!remoteSteers.containsKey(ev.steerId)) {
                    remoteSteers[ev.steerId] =
                        Conversation.remoteSteerRow(ev.steerId, ev.clientMessageId, ev.text, ev.createdAt)
                }
                emitMessages()
            }
            is ServerEvent.SteerDone -> {
                mergeDoneMessage(ev.message)
                refreshHistory()
            }
            is ServerEvent.LiveStream -> update { s ->
                val normalized = Conversation.normalizeLiveEvent(ev.live)
                s.copy(
                    live = normalized ?: if (s.activeStatus == "running") LiveStreamSnapshot(running = true) else null,
                )
            }
            is ServerEvent.ModelChanged -> update { s ->
                s.copy(models = s.models?.copy(current = ev.current))
            }
            is ServerEvent.HostMessage -> {
                mergeDoneMessage(ev.message)
                refreshHistory()
            }
            is ServerEvent.ApprovalRequested -> update { s ->
                s.copy(approvals = (s.approvals.filterNot { it.id == ev.approval.id } + ev.approval))
            }
            is ServerEvent.ApprovalResolved -> update { s ->
                s.copy(approvals = s.approvals.filterNot { it.id == ev.approval.id })
            }
            is ServerEvent.SecretInjectionRequested -> update { s ->
                s.copy(pendingSecrets = (s.pendingSecrets.filterNot { it.id == ev.request.id } + ev.request))
            }
            is ServerEvent.SecretInjectionResolved -> {
                update { s -> s.copy(pendingSecrets = s.pendingSecrets.filterNot { it.id == ev.requestId }) }
                refreshSavedSecrets()
            }
            is ServerEvent.BrowserStatus -> {
                update { it.copy(browser = ev.status, handoff = ev.status.pendingHandoff ?: it.handoff) }
            }
            is ServerEvent.BrowserHandoffRequested -> {
                update { it.copy(handoff = ev.handoff) }
                // The handoff arrives ahead of the next status broadcast — pull
                // /browser/status now so `ui.browser` (mode=awaiting_human,
                // connected) stays in sync for the interactive handoff surfaces.
                refreshBrowserStatus()
            }
            is ServerEvent.BrowserHandoffResolved -> update {
                it.copy(handoff = if (it.handoff?.id == ev.handoffId) null else it.handoff)
            }
            is ServerEvent.CredentialRequest -> update { it.copy(credentialRequest = ev.request) }
            is ServerEvent.ConnectorChanged -> refreshConnectors()
            is ServerEvent.McpChanged -> refreshMcpServers()
            // Live-push skill updates straight into UiState while also bumping skillsVersion.
            is ServerEvent.SkillsChanged -> {
                update { it.copy(skillsVersion = it.skillsVersion + 1) }
                refreshSkills()
            }
            is ServerEvent.ProvidersChanged -> refreshModels()
            is ServerEvent.SubagentUpdated -> update { s ->
                val finished = ev.subagent.status == "done" || ev.subagent.status == "failed" ||
                    ev.subagent.finishedAt != null
                s.copy(
                    subagents = if (finished) {
                        s.subagents.filterNot { it.id == ev.subagent.id }
                    } else {
                        s.subagents.filterNot { it.id == ev.subagent.id } + ev.subagent
                    },
                )
            }
            is ServerEvent.Ignored -> Unit
        }
    }

    private fun dispatchBackgroundNotificationIfNeeded(ev: ServerEvent) {
        if (!keepAlivePrefs.getBoolean("notifyEnabled", true)) return
        when (ev) {
            is ServerEvent.RequestDone -> {
                val text = ev.message.text.trim()
                if (ev.message.role == "assistant" && text.isNotEmpty()) {
                    val body = SseEventParser.truncateSummary(text, SseEventParser.MAX_SUMMARY_CHARS)
                    val key = if (ev.requestId.isNotBlank()) "reply:${ev.requestId}" else "reply:${body.hashCode()}"
                    AsterNotificationPoster.postDedup(app, key, "Piko 已回复", body)
                }
            }
            is ServerEvent.HostMessage -> {
                val title = SseEventParser.hostMessageTitle(ev.source)
                val raw = ev.message.text.trim()
                val body = if (raw.isEmpty()) "收到一条新提醒" else SseEventParser.truncateSummary(raw, SseEventParser.MAX_SUMMARY_CHARS)
                val key = if (ev.message.id.isNotBlank()) "host:${ev.message.id}" else "host:${body.hashCode()}"
                AsterNotificationPoster.postDedup(app, key, title, body)
            }
            is ServerEvent.ApprovalRequested -> {
                val body = SseEventParser.truncateSummary(
                    "${ev.approval.toolName}（请进入应用查看详情）",
                    SseEventParser.MAX_SUMMARY_CHARS,
                )
                AsterNotificationPoster.postDedup(app, "approval:${ev.approval.id}", "需要你审批", body)
            }
            is ServerEvent.BrowserHandoffRequested -> {
                val body = SseEventParser.truncateSummary(
                    ev.handoff.title.ifBlank { ev.handoff.url.ifBlank { "请打开 Piko 完成页面验证" } },
                    SseEventParser.MAX_SUMMARY_CHARS,
                )
                AsterNotificationPoster.postDedup(app, "handoff:${ev.handoff.id}", "浏览器需要你接管", body)
            }
            is ServerEvent.SecretInjectionRequested -> {
                val body = SseEventParser.truncateSummary(
                    ev.request.purpose.ifBlank { "请打开 Piko 授权凭据" },
                    SseEventParser.MAX_SUMMARY_CHARS,
                )
                AsterNotificationPoster.postDedup(app, "secret:${ev.request.id}", "需要安全凭据", body)
            }
            else -> Unit
        }
    }

    private fun mergeDoneMessage(m: UiMessage) {
        update { s ->
            val existing = s.serverMessages
            if (existing.any { it.id == m.id }) s else s.copy(serverMessages = existing + m)
        }
        emitMessages()
    }

    private fun markOutgoingRunning(requestId: String, clientMessageId: String? = null) {
        val o = clientMessageId?.let { outgoing[it] }
            ?: outgoing.values.find { it.requestId == requestId }
        if (o != null) {
            outgoing[o.clientMessageId] = Conversation.markRunning(o, requestId)
        }
        emitMessages()
    }

    private fun markOutgoingStatus(
        requestId: String,
        clientMessageId: String?,
        status: OutgoingStatus,
        error: String? = null,
    ) {
        val o = clientMessageId?.let { outgoing[it] }
            ?: outgoing.values.find { it.requestId == requestId }
            ?: return
        outgoing[o.clientMessageId] = o.copy(
            requestId = o.requestId ?: requestId,
            status = status,
            error = error ?: o.error,
        )
    }

    private fun removeOutgoingByRequestId(requestId: String) {
        val o = outgoing.values.find { it.requestId == requestId } ?: return
        outgoing.remove(o.clientMessageId)
        emitMessages()
    }

    private fun emitMessages() {
        update { s ->
            s.copy(
                messages = Conversation.mergeHistory(
                    s.serverMessages,
                    outgoing.values.toList(),
                    remoteSteers.values.toList(),
                    s.queue,
                )
            )
        }
    }

    /* ============================ data ============================ */

    fun refreshHistory(before: String? = null) {
        val client = api ?: return
        historyJob?.cancel()
        historyJob = viewModelScope.launch {
            try {
                val page = client.listMessages(before = before, limit = 40)
                update { s ->
                    val merged = if (before == null) page.messages
                    else page.messages + s.serverMessages
                    val dedup = merged.distinctBy { it.id }
                    s.copy(
                        serverMessages = dedup,
                        hasMore = page.hasMore,
                        nextCursor = page.nextCursor,
                    )
                }
                if (before == null) cache.save(page.messages)
                emitMessages()
            } catch (e: Exception) {
                // Cache/SWR keeps the screen alive; stay silent.
            }
        }
    }

    fun loadOlder() {
        val cursor = _ui.value.nextCursor ?: return
        refreshHistory(before = cursor)
    }

    fun refreshQueue() = withApi { client ->
        val items = client.getQueue().items
        update { it.copy(queue = items) }
    }

    fun refreshModels() = withApi { client ->
        val models = client.listModels()
        update { it.copy(models = models) }
    }

    fun refreshApprovals() = withApi { client ->
        val pending = client.listApprovals().items.filter { it.status == "pending" }
        update { s -> s.copy(approvals = pending) }
    }

    fun refreshPendingSecrets() = withApi { client ->
        val pending = client.listPendingSecretInjections().pending
        update { it.copy(pendingSecrets = pending) }
    }

    fun refreshBrowserStatus() = withApi { client ->
        val status = client.browserStatus()
        update { it.copy(browser = status) }
    }

    /* ============================ connectors / mcp / skills / secrets ============================ */

    fun refreshConnectors() = withApi { client ->
        val resp = client.listConnectors()
        update { it.copy(connectorList = resp) }
    }

    fun refreshMcpServers() = withApi { client ->
        val items = client.listMcpServers().items
        update { it.copy(mcpServers = items, mcpLoaded = true) }
    }

    fun refreshSkills() = withApi { client ->
        val resp = client.listSkills()
        update { it.copy(skills = resp, skillsLoaded = true) }
    }

    fun refreshSavedSecrets() = withApi { client ->
        val items = client.listSavedSecrets().secrets
        update { it.copy(savedSecrets = items, savedSecretsLoaded = true) }
    }

    fun updateMcpServers(items: List<McpServerSummary>) {
        update { it.copy(mcpServers = items, mcpLoaded = true) }
    }

    fun updateSkills(resp: SkillsListResponse) {
        update { it.copy(skills = resp, skillsLoaded = true) }
    }

    /** Direct tab fetch for cold-start or manual refresh — updates live UiState on success. */
    suspend fun fetchConnectorsTab(tab: Int) {
        val client = api ?: throw ApiException("OFFLINE", "尚未连接服务器")
        when (tab) {
            0 -> {
                val resp = client.listConnectors()
                update { it.copy(connectorList = resp) }
            }
            1 -> {
                val items = client.listMcpServers().items
                update { it.copy(mcpServers = items, mcpLoaded = true) }
            }
            2 -> {
                val resp = client.listSkills()
                update { it.copy(skills = resp, skillsLoaded = true) }
            }
            else -> {
                val items = client.listSavedSecrets().secrets
                update { it.copy(savedSecrets = items, savedSecretsLoaded = true) }
            }
        }
    }

    /* ============================ automations ============================ */

    fun refreshAutomations() = withApi { client ->
        val a = client.getAutomations()
        update { it.copy(automations = a) }
    }

    /** Automation op → silent refetch; failures surface as a toast, never a crash. */
    private fun automationOp(doneToast: String? = null, op: suspend (PikoApiClient) -> Unit) {
        val client = api ?: return
        viewModelScope.launch {
            try {
                op(client)
                refreshAutomations()
                doneToast?.let { toast(it) }
            } catch (e: Exception) {
                toast((e as? ApiException)?.message ?: "操作失败")
            }
        }
    }

    fun pauseRoutine(id: Long) = automationOp("已暂停定时任务") { it.pauseRoutine(id) }
    fun resumeRoutine(id: Long) = automationOp("已恢复定时任务") { it.resumeRoutine(id) }
    fun runRoutineNow(id: Long) = automationOp("已触发立即执行") { it.runRoutineNow(id) }
    fun deleteRoutine(id: Long) = automationOp("已删除定时任务") { it.deleteRoutine(id) }
    fun stopWatcher(id: Long) = automationOp("已停止监控") { it.stopWatcher(id) }
    fun flushWatchDigest() = automationOp { it.flushWatchDigest() }
    fun cancelReminder(id: Long) = automationOp("已取消提醒") { it.cancelReminder(id) }

    /** Launch a suspend op against the current api client; silently skips while unpaired. */
    private inline fun withApi(crossinline block: suspend (PikoApiClient) -> Unit) {
        val client = api ?: return
        viewModelScope.launch {
            try { block(client) } catch (ignored: Exception) {}
        }
    }

    /* ============================ attachments ============================ */

    fun uploadAttachment(uri: Uri, nameOverride: String? = null, mimeOverride: String? = null) {
        val client = api
        if (client == null) {
            toast("尚未连接服务器")
            return
        }
        if (_ui.value.pendingAttachments.size >= MAX_ATTACHMENTS) {
            toast("单条消息最多附加 $MAX_ATTACHMENTS 个文件")
            return
        }
        val resolver = app.contentResolver
        val resolvedMime = mimeOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: runCatching { resolver.getType(uri) }.getOrNull()?.takeIf { it.isNotBlank() }
            ?: "application/octet-stream"
        var queriedName: String? = null
        var queriedSize: Long = -1L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                            queriedName = cursor.getString(nameIdx)
                        }
                        val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                            queriedSize = cursor.getLong(sizeIdx)
                        }
                    }
                }
        }
        val isImage = resolvedMime.equals("image/png", ignoreCase = true) ||
            resolvedMime.equals("image/jpeg", ignoreCase = true) ||
            resolvedMime.equals("image/jpg", ignoreCase = true) ||
            resolvedMime.equals("image/webp", ignoreCase = true) ||
            resolvedMime.equals("image/gif", ignoreCase = true)
        val fallbackExt = when (resolvedMime.lowercase()) {
            "image/png" -> ".png"
            "image/jpeg", "image/jpg" -> ".jpg"
            "image/webp" -> ".webp"
            "image/gif" -> ".gif"
            "application/pdf" -> ".pdf"
            else -> ""
        }
        val resolvedName = nameOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: queriedName?.trim()?.takeIf { it.isNotEmpty() }
            ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: if (isImage) "image_${System.currentTimeMillis()}$fallbackExt" else "upload_${System.currentTimeMillis()}$fallbackExt"
        val limit = if (isImage) MAX_IMAGE_BYTES else MAX_FILE_BYTES
        if (queriedSize > limit) {
            toast("文件超过 ${limit / (1024L * 1024L)} MB 上限")
            return
        }
        val localId = UUID.randomUUID().toString()
        val entry = PendingAttachment(
            localId = localId,
            name = resolvedName,
            mimeType = resolvedMime,
            isImage = isImage,
            uploading = true,
        )
        update { s -> s.copy(pendingAttachments = s.pendingAttachments + entry) }
        viewModelScope.launch {
            try {
                val uploaded = client.uploadFile(
                    contentResolver = resolver,
                    uri = uri,
                    fileName = resolvedName,
                    mimeType = resolvedMime,
                    contentLength = queriedSize,
                )
                update { s ->
                    s.copy(
                        pendingAttachments = s.pendingAttachments.map { item ->
                            if (item.localId == localId) {
                                item.copy(
                                    name = uploaded.name,
                                    mimeType = uploaded.mimeType,
                                    isImage = uploaded.kind == "image",
                                    uploading = false,
                                    uploaded = uploaded,
                                    error = null,
                                )
                            } else item
                        }
                    )
                }
            } catch (e: Exception) {
                val msg = (e as? ApiException)?.message ?: e.message ?: "上传失败"
                update { s ->
                    s.copy(pendingAttachments = s.pendingAttachments.filterNot { it.localId == localId })
                }
                toast("上传失败：$msg")
            }
        }
    }

    fun removePendingAttachment(localId: String) {
        update { s ->
            s.copy(pendingAttachments = s.pendingAttachments.filterNot { it.localId == localId })
        }
    }

    /* ============================ sending ============================ */

    /**
     * Send text and/or pending uploaded attachments.
     */
    fun send(text: String) {
        val t = text.trim()
        val s = _ui.value
        if (s.pendingAttachments.any { it.uploading }) {
            toast("附件上传中，请稍候")
            return
        }
        val readyAttachments = s.pendingAttachments.mapNotNull { it.uploaded }
        if (t.isEmpty() && readyAttachments.isEmpty()) return
        val client = api ?: return
        if (readyAttachments.isNotEmpty()) {
            update { it.copy(pendingAttachments = emptyList()) }
        }
        val attachmentIds = readyAttachments.map { it.id }
        val cmid = UUID.randomUUID().toString()
        val now = System.currentTimeMillis()

        val activeRequestId = s.activeRequestId
        if (Conversation.shouldSteer(s.activeRequestId, s.activeStatus) && activeRequestId != null) {
            val o = OutgoingMessage(
                clientMessageId = cmid,
                text = t,
                createdAt = now,
                status = OutgoingStatus.SENDING,
                steer = true,
                attachments = readyAttachments,
            )
            outgoing[cmid] = o
            emitMessages()
            viewModelScope.launch {
                try {
                    val resp = client.steer(activeRequestId, cmid, t, attachmentIds)
                    outgoing[cmid] = Conversation.markSteerAccepted(o, resp.steerId)
                } catch (e: ApiException) {
                    if (Conversation.steerFallbackCodes(e.code)) {
                        fallbackSend(client, o)
                        return@launch
                    }
                    outgoing[cmid] = o.copy(status = OutgoingStatus.FAILED, error = e.code)
                } catch (e: Exception) {
                    outgoing[cmid] = o.copy(status = OutgoingStatus.FAILED, error = "NETWORK_ERROR")
                }
                emitMessages()
            }
            return
        }

        val o = OutgoingMessage(
            clientMessageId = cmid,
            text = t,
            createdAt = now,
            status = OutgoingStatus.SENDING,
            attachments = readyAttachments,
        )
        outgoing[cmid] = o
        emitMessages()
        viewModelScope.launch { fallbackSend(client, o) }
    }

    private suspend fun fallbackSend(client: PikoApiClient, o: OutgoingMessage) {
        try {
            val resp = client.sendMessage(
                clientMessageId = o.clientMessageId,
                text = o.text,
                attachmentIds = o.attachments.map { it.id },
            )
            val uiNow = _ui.value
            val latest = outgoing[o.clientMessageId] ?: o
            outgoing[o.clientMessageId] = Conversation.markSubmitted(
                latest,
                resp.requestId,
                uiNow.activeRequestId,
                uiNow.activeStatus,
            )
        } catch (e: Exception) {
            val code = (e as? ApiException)?.code ?: "NETWORK_ERROR"
            val latest = outgoing[o.clientMessageId] ?: o
            outgoing[o.clientMessageId] = latest.copy(status = OutgoingStatus.FAILED, error = code)
        }
        emitMessages()
    }

    fun retry(item: ChatItem) {
        if (item.clientMessageId != null) outgoing.remove(item.clientMessageId)
        send(item.text)
    }

    fun abortActive() {
        val id = _ui.value.activeRequestId ?: return
        abort(id)
    }

    fun abort(requestId: String) = withApi { it.abort(requestId) }

    fun promote(requestId: String) {
        val client = api ?: return
        update { it.copy(promoting = it.promoting + requestId) }
        viewModelScope.launch {
            try {
                val resp = client.promote(requestId)
                update { s ->
                    s.copy(
                        queue = s.queue.filterNot { it.requestId == requestId },
                        promoting = s.promoting - requestId,
                        toast = if (resp.mode == "steered") "已插入本轮" else "已开始执行",
                    )
                }
                val o = outgoing.values.find { it.requestId == requestId }
                if (o != null) {
                    outgoing[o.clientMessageId] = if (resp.mode == "steered") {
                        o.copy(status = OutgoingStatus.DONE, steer = true, requestId = resp.steerId)
                    } else {
                        o.copy(status = OutgoingStatus.RUNNING, requestId = resp.requestId)
                    }
                    emitMessages()
                }
            } catch (e: ApiException) {
                update { s -> s.copy(promoting = s.promoting - requestId) }
                if (e.code == "QUEUE_ITEM_NOT_QUEUED") {
                    refreshQueue(); refreshHistory()
                    toast(
                        when (e.requestStatus) {
                            "running" -> "该消息已开始执行"
                            "done", "failed" -> "该消息已结束"
                            "aborted" -> "该消息已取消"
                            else -> "队列已更新"
                        }
                    )
                } else toast(e.message)
            } catch (e: Exception) {
                update { s -> s.copy(promoting = s.promoting - requestId) }
                toast("操作失败")
            }
        }
    }

    fun toast(message: String?) {
        update { it.copy(toast = message) }
        if (message != null) {
            viewModelScope.launch {
                delay(2_400)
                update { s -> if (s.toast == message) s.copy(toast = null) else s }
            }
        }
    }

    /* ============================ eval captures ============================ */

    /** ⭐ one-tap Golden capture; 👎 Bad Case via the tag-sheet. Failures surface as a toast. */
    fun captureEval(
        verdict: String,
        tags: List<String> = emptyList(),
        note: String? = null,
        messageId: String? = null,
        userInput: String? = null,
        assistantOutput: String? = null,
    ) {
        val client = api ?: return
        viewModelScope.launch {
            try {
                client.createEvalCapture(
                    evalCaptureBody(verdict, tags, note, messageId, userInput, assistantOutput)
                )
                toast(if (verdict == "good") "已收入 Golden Set" else "已记录 Bad Case")
            } catch (e: Exception) {
                toast((e as? ApiException)?.message ?: "保存失败")
            }
        }
    }

    /* ============================ approvals / secrets ============================ */

    fun resolveApproval(id: String, decision: String) = withApi { client ->
        client.resolveApproval(id, decision)
        update { s -> s.copy(approvals = s.approvals.filterNot { it.id == id }) }
    }

    fun submitSecret(requestId: String, values: Map<String, String>, persist: Boolean) = withApi { client ->
        client.submitSecretInjection(requestId, values, persist)
        update { s -> s.copy(pendingSecrets = s.pendingSecrets.filterNot { it.id == requestId }) }
        if (persist) refreshSavedSecrets()
    }

    fun cancelSecret(requestId: String) = withApi { client ->
        client.cancelSecretInjection(requestId)
        update { s -> s.copy(pendingSecrets = s.pendingSecrets.filterNot { it.id == requestId }) }
    }

    fun dismissCredentialRequest() = update { it.copy(credentialRequest = null) }

    /* ============================ browser ============================ */

    fun browserTakeover(active: Boolean) = withApi { client ->
        val status = client.browserTakeover(active)
        update { it.copy(browser = status) }
    }

    fun browserNavigate(action: String) = withApi { client ->
        val status = client.browserNavigate(action)
        update { it.copy(browser = status) }
    }

    fun browserClose() = withApi { client ->
        val status = client.browserClose()
        update { it.copy(browser = status) }
        browserStream.stop()
    }

    /** 清空 Cookie 与站点数据（任务运行中服务端会拒绝，由调用方禁用按钮）。 */
    fun browserReset() = withApi { client ->
        val status = client.browserReset()
        update { it.copy(browser = status) }
    }

    /** Grab a fresh snapshot and paint it into the live stage. */
    fun browserScreenshot() = withApi { client ->
        val shot = client.browserScreenshot()
        runCatching { android.util.Base64.decode(shot.data, android.util.Base64.DEFAULT) }
            .getOrNull()
            ?.let { browserStream.injectFrame(it) }
    }

    fun browserClick(x: Int, y: Int) = withApi { it.browserInputClick(x, y) }
    fun browserWheel(x: Int, y: Int, dx: Int, dy: Int) = withApi { it.browserInputWheel(x, y, dx, dy) }
    fun browserMove(x: Int, y: Int) = withApi { it.browserInputMove(x, y) }
    fun browserType(text: String) = withApi { it.browserInputType(text) }
    fun browserKey(key: String, code: String? = null) = withApi { it.browserInputKey(key, code) }

    fun resolveHandoff(handoffId: String, body: String) = withApi { client ->
        client.browserHandoffResolve(handoffId, body)
        update { it.copy(handoff = null) }
    }

    /* ============================ models ============================ */

    fun selectModel(model: ModelEntry) = withApi { client ->
        val resp = client.selectModel(model.id, model.provider.takeIf { it.isNotBlank() })
        update { it.copy(models = resp.copy(scope = it.models?.scope)) }
        if (resp.effective == "next_request") toast("当前回复继续使用原模型，下一次回复生效")
    }

    fun selectPrimaryModel() = withApi { client ->
        val resp = client.selectPrimaryModel()
        update { it.copy(models = resp.copy(scope = it.models?.scope)) }
    }

    /* ============================ theme & notifications ============================ */

    fun setSoundEnabled(enabled: Boolean) {
        soundPlayer.soundEnabled = enabled
        update { it.copy(soundEnabled = enabled) }
    }

    fun setHapticsEnabled(enabled: Boolean) {
        soundPlayer.hapticsEnabled = enabled
        update { it.copy(hapticsEnabled = enabled) }
    }

    /** Settings 「试听」— always audible, vibration still honors its own toggle. */
    fun previewSound(cue: PikoSynthesis.SoundCue) = soundPlayer.preview(cue)

    fun setThemeMode(mode: ThemeMode) {
        uiPrefs.edit().putString(ThemeMode.KEY_THEME_MODE, mode.storageKey).apply()
        update { it.copy(themeMode = mode) }
    }

    /** Notification-permission banner "×" — never nags again once dismissed. */
    fun dismissNotificationBanner() {
        uiPrefs.edit().putBoolean(ThemeMode.KEY_NOTIF_BANNER_DISMISSED, true).apply()
        update { it.copy(notifBannerDismissed = true) }
    }

    /* ============================ connectivity probe ============================ */

    /** Result card for 设置 → 测试连接 (mirrors the web `ConnectionTestResult`). */
    data class ConnTestResult(
        val ok: Boolean,
        val message: String,
        val version: String = "",
        val latencyMs: Long = 0,
    )

    /**
     * One-shot health probe against `candidate` (or the live baseUrl when null).
     * Never touches `api`/SSE — it only reports whether the address answers.
     */
    fun testConnection(candidate: String?, onDone: (ConnTestResult) -> Unit) {
        val target = (candidate?.takeIf { it.isNotBlank() } ?: _ui.value.baseUrl).trimEnd('/')
        if (target.isBlank()) {
            onDone(ConnTestResult(false, "缺少服务器地址"))
            return
        }
        viewModelScope.launch(Dispatchers.IO) {
            val started = System.currentTimeMillis()
            val result = try {
                val health = PikoApiClient(target).health()
                ConnTestResult(
                    ok = health.ok,
                    message = if (health.ok) "" else "服务未就绪",
                    version = health.version,
                    latencyMs = System.currentTimeMillis() - started,
                )
            } catch (e: Exception) {
                ConnTestResult(false, e.message ?: "连接失败")
            }
            withContext(Dispatchers.Main) { onDone(result) }
        }
    }

    /* ============================ keep-alive ============================ */

    fun setKeepAliveEnabled(enabled: Boolean, userInitiated: Boolean = true) {
        if (userInitiated) {
            AsterKeepAliveService.setUserDisabledPreference(app, !enabled)
        }
        AsterKeepAliveService.setEnabledPreference(app, enabled)
        update { it.copy(keepAliveEnabled = enabled) }
        val ctx = app
        if (enabled) {
            AsterSyncWorker.schedule(ctx)
            try {
                val targetBaseUrl = _ui.value.baseUrl.ifBlank {
                    AsterKeepAliveService.baseUrlFromPreferences(ctx)
                }.trim().trimEnd('/')
                val intent = android.content.Intent(ctx, AsterKeepAliveService::class.java)
                    .setAction(AsterKeepAliveService.ACTION_START)
                if (targetBaseUrl.isNotBlank()) {
                    intent.putExtra(AsterKeepAliveService.EXTRA_BASE_URL, targetBaseUrl)
                }
                androidx.core.content.ContextCompat.startForegroundService(ctx, intent)
            } catch (ignored: Exception) {}
        } else {
            runCatching {
                val intent = android.content.Intent(ctx, AsterKeepAliveService::class.java)
                    .setAction(AsterKeepAliveService.ACTION_STOP)
                ctx.startService(intent)
            }
        }
    }

    fun setNotificationsGranted(granted: Boolean) {
        update { it.copy(notificationsGranted = granted) }
        if (granted &&
            _ui.value.connection == ConnectionState.CONNECTED &&
            !keepAlivePrefs.getBoolean(KEY_USER_DISABLED_KEEP_ALIVE, false) &&
            !AsterKeepAliveService.isRunning()
        ) {
            setKeepAliveEnabled(true, userInitiated = false)
        }
    }

    fun clearError() = update { it.copy(error = null) }

    fun disconnect() {
        foregroundRecoveryJob?.cancel()
        foregroundRecoveryJob = null
        sse?.stop()
        sse = null
        sseCollectJob?.cancel()
        sseCollectJob = null
        historyJob?.cancel()
        historyJob = null
        api = null
        browserStream.stop()
        AsterEasyTier.disconnect()
        keepAlivePrefs.edit().remove("directBaseUrl").apply()
        update {
            UiState(
                connection = ConnectionState.UNPAIRED,
                notificationsGranted = it.notificationsGranted,
                notifBannerDismissed = it.notifBannerDismissed,
                themeMode = it.themeMode,
            )
        }
    }

    override fun onCleared() {
        sse?.stop()
        browserStream.stop()
        soundPlayer.close()
        super.onCleared()
    }
}
