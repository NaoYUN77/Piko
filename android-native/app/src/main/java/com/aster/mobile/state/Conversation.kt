package com.aster.mobile.state

import com.aster.mobile.net.LiveStreamSnapshot
import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.UiMessage
import com.aster.mobile.net.UploadedAttachment

/**
 * Optimistic-send state machine + history merge, ported from docs/web-client.md §5.
 * Pure Kotlin (no Android imports) so the full matrix is unit-testable on the JVM.
 */

enum class OutgoingStatus { SENDING, QUEUED, RUNNING, STEER, DONE, FAILED }

data class OutgoingMessage(
    val clientMessageId: String,
    val text: String,
    val createdAt: Long,
    val requestId: String? = null,
    val status: OutgoingStatus = OutgoingStatus.SENDING,
    val steer: Boolean = false,
    val error: String? = null,
    val attachments: List<UploadedAttachment> = emptyList(),
)

/** Flattened row consumed by the chat list. */
data class ChatItem(
    val id: String,
    val role: String,
    val text: String,
    val createdAt: Long,
    /** complete | failed | aborted | sending | queued | running */
    val status: String,
    val requestId: String? = null,
    val clientMessageId: String? = null,
    val steer: Boolean = false,
    val local: Boolean = false,
    val modelLabel: String? = null,
    val toolName: String? = null,
    val toolFailed: Boolean = false,
    val errorCode: String? = null,
    val hostSource: String? = null,
    val attachments: List<UploadedAttachment> = emptyList(),
)

object Conversation {

    /**
     * Merge server history with locally optimistic outgoing messages.
     *
     * - A local outgoing bubble is replaced once a *user* server row carries the same
     *   `clientMessageId` or `requestId` (never by text match, never by an assistant
     *   row's requestId — mirrors the web dedup rules).
     * - QUEUED outgoing rows render only in the queue panel, not as chat bubbles.
     * - Remote steer temp rows (`steer:<steerId>`) yield to durable history rows whose
     *   `requestId` matches, so no duplicate steer bubble survives a refresh.
     */
    fun mergeHistory(
        server: List<UiMessage>,
        outgoing: List<OutgoingMessage>,
        remoteSteers: List<OutgoingMessage>,
        queued: List<QueuedRequest>? = null,
    ): List<ChatItem> {
        val serverUserKeys = HashSet<String>()
        for (m in server) {
            if (m.role != "user") continue
            m.clientMessageId?.takeIf { it.isNotBlank() }?.let { serverUserKeys.add(it) }
            m.requestId?.takeIf { it.isNotBlank() }?.let { serverUserKeys.add(it) }
        }

        // Only hide a QUEUED outgoing bubble when it is actually rendered in the visible
        // queue panel (or when caller omits `queued` for legacy tests). If the worker already
        // claimed it (queue is empty) before HTTP 202 / RequestRunning reconciled, keep the
        // user bubble visible in chat so a sent message can never vanish from both surfaces.
        val queuedKeys: Set<String>? = queued?.let { list ->
            HashSet<String>(list.size * 2).apply {
                for (q in list) {
                    if (q.clientMessageId.isNotBlank()) add(q.clientMessageId)
                    if (q.requestId.isNotBlank()) add(q.requestId)
                }
            }
        }

        val out = ArrayList<ChatItem>(server.size + outgoing.size + remoteSteers.size)
        for (m in server) out += fromServer(m)

        for (o in outgoing) {
            val durable = (o.clientMessageId.isNotBlank() && serverUserKeys.contains(o.clientMessageId)) ||
                (o.requestId != null && serverUserKeys.contains(o.requestId))
            if (durable) continue
            if (o.status == OutgoingStatus.QUEUED && !o.steer) {
                val visibleInQueuePanel = queuedKeys == null ||
                    (o.clientMessageId.isNotBlank() && queuedKeys.contains(o.clientMessageId)) ||
                    (o.requestId != null && queuedKeys.contains(o.requestId))
                if (visibleInQueuePanel) continue
            }
            out += fromOutgoing(o)
        }

        val historyUserRequestIds = server.filter { it.role == "user" }
            .mapNotNull { it.requestId }.toSet()
        for (s in remoteSteers) {
            if (s.requestId != null && historyUserRequestIds.contains(s.requestId)) continue
            out += fromOutgoing(s)
        }

        out.sortBy { it.createdAt }
        return out
    }

    fun fromServer(m: UiMessage): ChatItem = ChatItem(
        id = "srv:${m.id}",
        role = m.role,
        text = m.text,
        createdAt = m.createdAt,
        status = m.status,
        requestId = m.requestId,
        clientMessageId = m.clientMessageId,
        steer = m.requestId?.startsWith("steer:") == true,
        local = false,
        modelLabel = m.model?.label,
        toolName = m.tool?.name,
        toolFailed = m.tool?.status == "failed",
        errorCode = m.errorCode,
        hostSource = m.hostSource,
        attachments = m.attachments,
    )

    fun fromOutgoing(o: OutgoingMessage): ChatItem = ChatItem(
        id = "local:${o.clientMessageId}",
        role = "user",
        text = o.text,
        createdAt = o.createdAt,
        status = when (o.status) {
            OutgoingStatus.SENDING -> "sending"
            OutgoingStatus.QUEUED -> "queued"
            OutgoingStatus.RUNNING -> "running"
            OutgoingStatus.STEER -> "steer"
            OutgoingStatus.DONE -> "complete"
            OutgoingStatus.FAILED -> "failed"
        },
        requestId = o.requestId,
        clientMessageId = o.clientMessageId,
        steer = o.steer || o.status == OutgoingStatus.STEER ||
            (o.requestId?.startsWith("steer:") == true),
        local = true,
        errorCode = o.error,
        attachments = o.attachments,
    )

    /** True when a live stream payload contains active generation, thinking, tools, or compaction. */
    fun hasVisibleLive(live: LiveStreamSnapshot?): Boolean {
        if (live == null) return false
        return live.running ||
            live.compacting ||
            live.text.isNotBlank() ||
            live.thinking.isNotBlank() ||
            live.tools.isNotEmpty()
    }

    /**
     * Reconcile the `live` stream card state from an authoritative SSE `snapshot`:
     * - If the server reports an active running request, ALWAYS surface either the server's
     *   in-flight live snapshot or a synthetic `running = true` placeholder so returning from
     *   background immediately shows thinking progress.
     * - If the server reports no active request, clear any stale local live state unless the
     *   snapshot itself explicitly includes visible live content.
     */
    fun resolveSnapshotLive(
        activeRequest: ServerEvent.ActiveRequest?,
        snapshotLive: LiveStreamSnapshot?,
    ): LiveStreamSnapshot? {
        if (hasVisibleLive(snapshotLive)) return snapshotLive
        if (activeRequest != null && activeRequest.status == "running") {
            return LiveStreamSnapshot(running = true)
        }
        return null
    }

    /** Normalize incoming `live.stream` frames so idle empty payloads clear the live card. */
    fun normalizeLiveEvent(live: LiveStreamSnapshot): LiveStreamSnapshot? =
        if (hasVisibleLive(live)) live else null

    /**
     * POST /messages 202 landed: stamp the server requestId without ever downgrading a
     * message that SSE already promoted to RUNNING / DONE / FAILED.
     */
    fun markSubmitted(
        o: OutgoingMessage,
        requestId: String,
        activeRequestId: String? = null,
        activeStatus: String? = null,
    ): OutgoingMessage {
        val nextStatus = when {
            o.status == OutgoingStatus.DONE ||
                o.status == OutgoingStatus.FAILED ||
                o.status == OutgoingStatus.STEER ||
                o.status == OutgoingStatus.RUNNING -> o.status
            activeRequestId == requestId && activeStatus == "running" -> OutgoingStatus.RUNNING
            else -> OutgoingStatus.QUEUED
        }
        return o.copy(requestId = requestId, status = nextStatus)
    }

    /** SSE `request.queued` landed: stamp requestId without downgrading RUNNING/DONE/FAILED. */
    fun markQueued(
        o: OutgoingMessage,
        requestId: String,
        activeRequestId: String? = null,
        activeStatus: String? = null,
    ): OutgoingMessage = markSubmitted(o, requestId, activeRequestId, activeStatus)

    /** SSE `request.running` landed: promote SENDING/QUEUED to RUNNING without downgrading DONE/FAILED. */
    fun markRunning(o: OutgoingMessage, requestId: String): OutgoingMessage {
        val nextStatus = when (o.status) {
            OutgoingStatus.DONE, OutgoingStatus.FAILED -> o.status
            else -> OutgoingStatus.RUNNING
        }
        return o.copy(requestId = requestId, status = nextStatus)
    }

    /** steer 202 accepted: re-key to `steer:<clientMessageId>`, mark done —原 request 收尾不归它管. */
    fun markSteerAccepted(o: OutgoingMessage, steerId: String): OutgoingMessage =
        o.copy(requestId = steerId, status = OutgoingStatus.DONE, steer = true)

    /**
     * `request.steered` replay/echo for our own optimistic steer: fill in requestId,
     * never insert a duplicate row.
     */
    fun markSteerEcho(o: OutgoingMessage, steerId: String): OutgoingMessage =
        o.copy(requestId = steerId, status = OutgoingStatus.DONE, steer = true)

    /**
     * `queue.changed` rollback: a clientMessageId we believed steered re-appeared in the
     * server queue — revert it to a queued row (spec §5.2 回退对账).
     */
    fun reconcileWithQueue(
        outgoing: List<OutgoingMessage>,
        queue: List<QueuedRequest>,
    ): List<OutgoingMessage> {
        val byClientId = queue.associateBy { it.clientMessageId }
        return outgoing.map { o ->
            val row = byClientId[o.clientMessageId]
            when {
                row == null -> o
                o.steer || o.requestId?.startsWith("steer:") == true ->
                    o.copy(steer = false, status = OutgoingStatus.QUEUED, requestId = row.requestId)
                else -> o.copy(status = OutgoingStatus.QUEUED, requestId = row.requestId)
            }
        }
    }

    /**
     * Should a send go to steer instead of POST /messages?
     * Per spec: only when an active request is `running`; queued/idle keep normal send.
     */
    fun shouldSteer(activeRequestId: String?, activeStatus: String?): Boolean =
        activeRequestId != null && activeStatus == "running"

    /** 409 on steer → retry the same clientMessageId as a normal message. */
    fun steerFallbackCodes(code: String): Boolean =
        code == "NO_ACTIVE_REQUEST" || code == "REQUEST_NOT_ACTIVE"

    /**
     * One flattened tool-call row inside a [ToolCallGroupCapsule] — Kotlin mirror
     * of `ToolCallEntry` in `web/src/features/chat/ToolRow.tsx`.
     */
    data class ToolCallEntry(val id: String, val name: String, val failed: Boolean)

    /**
     * A chat row plus the tool calls that belong to it — Kotlin mirror of
     * `GroupedMessageEntry` in `web/src/features/chat/MessageList.tsx`.
     */
    data class GroupedEntry(val message: ChatItem, val trailingTools: List<ToolCallEntry>)

    /**
     * Merge consecutive tool-call rows into a single capsule attached to the
     * assistant reply that follows them; orphan tool rows (no reply yet) keep a
     * standalone capsule so no process state is lost. Ported 1:1 from
     * `groupMessagesWithTrailingTools` in `web/src/features/chat/MessageList.tsx`.
     */
    fun groupMessagesWithTrailingTools(messages: List<ChatItem>): List<GroupedEntry> {
        val result = ArrayList<GroupedEntry>(messages.size)
        val pendingTools = ArrayList<ChatItem>()

        fun flushOrphan() {
            val first = pendingTools.firstOrNull() ?: return
            result += GroupedEntry(first, pendingTools.map { it.toToolCallEntry() })
            pendingTools.clear()
        }

        for (msg in messages) {
            if (msg.toolName != null) {
                pendingTools += msg
                continue
            }
            if (msg.role == "assistant" && pendingTools.isNotEmpty()) {
                result += GroupedEntry(msg, pendingTools.map { it.toToolCallEntry() })
                pendingTools.clear()
                continue
            }
            flushOrphan()
            result += GroupedEntry(msg, emptyList())
        }
        flushOrphan()
        return result
    }

    private fun ChatItem.toToolCallEntry(): ToolCallEntry =
        ToolCallEntry(id = id, name = toolName ?: "", failed = toolFailed)

    /**
     * assistant ChatItem.id → 就近上溯的 user 文本，作为评测捕获的 userInput；
     * 服务端也会按 messageId 自行补齐，这只是顺带的一份快照。
     */
    fun assistantPrompts(messages: List<ChatItem>): Map<String, String> {
        val map = HashMap<String, String>()
        var lastUser: String? = null
        for (m in messages) {
            when {
                m.toolName != null -> Unit
                m.role == "user" -> lastUser = m.text
                m.role == "assistant" -> map[m.id] = lastUser.orEmpty()
            }
        }
        return map
    }

    /** Server history rows are keyed `srv:<id>`; capture payloads want the bare id. */
    fun serverMessageId(itemId: String): String = itemId.removePrefix("srv:")

    /** `formatTime` port (`web/src/lib/time.ts`): HH:mm, empty for invalid stamps. */
    fun formatTime(timestamp: Long): String {
        if (timestamp <= 0) return ""
        return runCatching {
            java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault())
                .format(java.util.Date(timestamp))
        }.getOrDefault("")
    }

    /** Remote steer (from another client) → temporary live user row. */
    fun remoteSteerRow(
        steerId: String,
        clientMessageId: String,
        text: String,
        createdAt: Long,
    ): OutgoingMessage = OutgoingMessage(
        clientMessageId = "steer-remote:$steerId:$clientMessageId",
        text = text,
        createdAt = createdAt,
        requestId = steerId,
        status = OutgoingStatus.DONE,
        steer = true,
    )
}
