package com.aster.mobile.net

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement

/**
 * Kotlin mirror of `web/src/api/events.ts` parseServerEvent — the single source of truth
 * for /api/v1/events payloads. Unknown or malformed events collapse to [Ignored]; the
 * parser never throws, so contract drift can only hide new events, never crash the app.
 */
sealed interface ServerEvent {
    data class Snapshot(
        val activeRequest: ActiveRequest?,
        val queue: List<QueuedRequest>?,
        val modelVersion: Long?,
        val pendingApprovals: List<ApprovalRequestView>?,
        val activeSubagents: List<SubagentSnapshot>?,
        val latestEventId: Long?,
        val live: LiveStreamSnapshot?,
        val browser: BrowserStatusSnapshot?,
        val pendingSecretInjections: List<SecretInjectionRequestView>?,
    ) : ServerEvent

    @Serializable
    data class ActiveRequest(
        val requestId: String = "",
        val status: String? = null,
        val clientMessageId: String? = null,
    )

    data class QueueChanged(val items: List<QueuedRequest>) : ServerEvent
    data class RequestQueued(val requestId: String, val clientMessageId: String) : ServerEvent
    data class RequestRunning(val requestId: String, val clientMessageId: String? = null) : ServerEvent
    data class RequestDone(val requestId: String, val message: UiMessage, val usage: ModelUsage) : ServerEvent
    data class RequestFailed(val requestId: String, val code: String?, val message: String?) : ServerEvent
    data class RequestAborted(val requestId: String) : ServerEvent
    data class RequestSteered(
        val requestId: String,
        val steerId: String,
        val clientMessageId: String,
        val text: String,
        val createdAt: Long,
    ) : ServerEvent
    data class SteerDone(val requestId: String, val steerId: String, val message: UiMessage) : ServerEvent
    data class ModelChanged(val current: ModelEntry, val version: Long?) : ServerEvent
    data class ProvidersChanged(val action: String, val providerId: String) : ServerEvent
    data class HostMessage(val message: UiMessage, val source: String?) : ServerEvent
    data object ConnectorChanged : ServerEvent
    data object McpChanged : ServerEvent
    data object SkillsChanged : ServerEvent
    data class LiveStream(val live: LiveStreamSnapshot) : ServerEvent
    data class CredentialRequest(val request: CredentialRequestView) : ServerEvent
    data class ApprovalRequested(val approval: ApprovalRequestView) : ServerEvent
    data class ApprovalResolved(val approval: ApprovalRequestView) : ServerEvent
    data class SubagentUpdated(val subagent: SubagentSnapshot) : ServerEvent
    data class BrowserStatus(val status: BrowserStatusSnapshot) : ServerEvent
    data class BrowserHandoffRequested(val handoff: BrowserHandoffView) : ServerEvent
    data class BrowserHandoffResolved(val handoffId: String, val action: String) : ServerEvent
    data class SecretInjectionRequested(val request: SecretInjectionRequestView) : ServerEvent
    data class SecretInjectionResolved(val requestId: String, val status: String) : ServerEvent
    data class Ignored(val event: String) : ServerEvent
}

object ServerEventParser {

    @Serializable
    private data class SnapshotPayload(
        val activeRequest: ServerEvent.ActiveRequest? = null,
        val queue: List<QueuedRequest>? = null,
        val modelVersion: Long? = null,
        val pendingApprovals: List<ApprovalRequestView>? = null,
        val activeSubagents: List<SubagentSnapshot>? = null,
        val latestEventId: Long? = null,
        val live: LiveStreamSnapshot? = null,
        val browser: BrowserStatusSnapshot? = null,
        val pendingSecretInjections: List<SecretInjectionRequestView>? = null,
    )

    @Serializable private data class QueueChangedPayload(val items: List<QueuedRequest> = emptyList())
    @Serializable private data class QueuedPayload(val requestId: String = "", val clientMessageId: String = "")
    @Serializable private data class RunningPayload(val requestId: String = "", val clientMessageId: String? = null)
    @Serializable private data class DonePayload(
        val requestId: String = "",
        val message: UiMessage = UiMessage(),
        val model: ModelUsage? = null,
    )
    @Serializable private data class FailedPayload(
        val requestId: String = "",
        val code: String? = null,
        val message: String? = null,
    )
    @Serializable private data class AbortedPayload(val requestId: String = "")
    @Serializable private data class SteeredPayload(
        val requestId: String = "",
        val steerId: String = "",
        val clientMessageId: String = "",
        val text: String = "",
        val createdAt: Long = 0,
    )
    @Serializable private data class SteerDonePayload(
        val requestId: String = "",
        val steerId: String = "",
        val message: UiMessage = UiMessage(),
    )
    @Serializable private data class ModelChangedPayload(
        val current: ModelEntry = ModelEntry(),
        val version: Long? = null,
    )
    @Serializable private data class ProvidersChangedPayload(val action: String = "", val providerId: String = "")
    @Serializable private data class HostMessagePayload(
        val message: UiMessage = UiMessage(),
        val source: String? = null,
    )
    @Serializable private data class HandoffRequestedPayload(val handoff: BrowserHandoffView = BrowserHandoffView())
    @Serializable private data class HandoffResolvedPayload(val handoffId: String = "", val action: String = "")
    @Serializable private data class SecretRequestedPayload(val request: SecretInjectionRequestView = SecretInjectionRequestView())
    @Serializable private data class SecretResolvedPayload(val requestId: String = "", val status: String = "")

    private inline fun <reified T> decode(data: JsonElement): T? =
        runCatching { PikoJson.decodeFromJsonElement<T>(data) }.getOrNull()

    private fun fallbackUsage(message: UiMessage): ModelUsage {
        val actual = message.model ?: MessageModel(id = "unknown", label = "未知模型")
        return ModelUsage(
            requested = ModelUsageRequested(id = actual.id, label = actual.label, kind = "primary"),
            actual = actual,
            kind = "primary",
            degraded = false,
        )
    }

    /** Parse one SSE frame; returns [ServerEvent.Ignored] for heartbeat/unknown/malformed. Never throws. */
    fun parse(event: String, rawJson: String): ServerEvent {
        if (event == "heartbeat") return ServerEvent.Ignored(event)
        val data: JsonElement = try {
            PikoJson.parseToJsonElement(rawJson)
        } catch (e: Exception) {
            return ServerEvent.Ignored(event)
        }
        return parse(event, data)
    }

    fun parse(event: String, data: JsonElement): ServerEvent = when (event) {
        "snapshot" -> decode<SnapshotPayload>(data)?.let { p ->
            ServerEvent.Snapshot(
                activeRequest = p.activeRequest,
                queue = p.queue,
                modelVersion = p.modelVersion,
                pendingApprovals = p.pendingApprovals,
                activeSubagents = p.activeSubagents,
                latestEventId = p.latestEventId,
                live = p.live,
                browser = p.browser,
                pendingSecretInjections = p.pendingSecretInjections,
            )
        } ?: ServerEvent.Ignored(event)
        "queue.changed" -> decode<QueueChangedPayload>(data)
            ?.let { ServerEvent.QueueChanged(it.items) } ?: ServerEvent.Ignored(event)
        "request.queued" -> decode<QueuedPayload>(data)
            ?.let { ServerEvent.RequestQueued(it.requestId, it.clientMessageId) } ?: ServerEvent.Ignored(event)
        "request.running" -> decode<RunningPayload>(data)
            ?.let { ServerEvent.RequestRunning(it.requestId, it.clientMessageId?.takeIf { id -> id.isNotBlank() }) }
            ?: ServerEvent.Ignored(event)
        "request.done" -> decode<DonePayload>(data)
            ?.let { ServerEvent.RequestDone(it.requestId, it.message, it.model ?: fallbackUsage(it.message)) }
            ?: ServerEvent.Ignored(event)
        "request.failed" -> decode<FailedPayload>(data)
            ?.let { ServerEvent.RequestFailed(it.requestId, it.code, it.message) } ?: ServerEvent.Ignored(event)
        "request.aborted" -> decode<AbortedPayload>(data)
            ?.let { ServerEvent.RequestAborted(it.requestId) } ?: ServerEvent.Ignored(event)
        "request.steered" -> decode<SteeredPayload>(data)
            ?.let { ServerEvent.RequestSteered(it.requestId, it.steerId, it.clientMessageId, it.text, it.createdAt) }
            ?: ServerEvent.Ignored(event)
        "steer.done" -> decode<SteerDonePayload>(data)
            ?.let { ServerEvent.SteerDone(it.requestId, it.steerId, it.message) } ?: ServerEvent.Ignored(event)
        "model.changed" -> decode<ModelChangedPayload>(data)
            ?.let { ServerEvent.ModelChanged(it.current, it.version) } ?: ServerEvent.Ignored(event)
        "providers.changed" -> decode<ProvidersChangedPayload>(data)
            ?.let { ServerEvent.ProvidersChanged(it.action, it.providerId) } ?: ServerEvent.Ignored(event)
        "connector.changed" -> ServerEvent.ConnectorChanged
        "mcp.changed" -> ServerEvent.McpChanged
        "skills.changed" -> ServerEvent.SkillsChanged
        "live.stream" -> decode<LiveStreamSnapshot>(data)
            ?.let { ServerEvent.LiveStream(it) } ?: ServerEvent.Ignored(event)
        "host.message" -> decode<HostMessagePayload>(data)
            ?.let { ServerEvent.HostMessage(it.message, it.source) } ?: ServerEvent.Ignored(event)
        "credential.request" -> decode<CredentialRequestView>(data)
            ?.let { ServerEvent.CredentialRequest(it) } ?: ServerEvent.Ignored(event)
        "approval.requested" -> decode<ApprovalRequestView>(data)
            ?.let { ServerEvent.ApprovalRequested(it) } ?: ServerEvent.Ignored(event)
        "approval.resolved" -> decode<ApprovalRequestView>(data)
            ?.let { ServerEvent.ApprovalResolved(it) } ?: ServerEvent.Ignored(event)
        "subagent.updated" -> decode<SubagentSnapshot>(data)
            ?.let { ServerEvent.SubagentUpdated(it) } ?: ServerEvent.Ignored(event)
        "browser.status" -> decode<BrowserStatusSnapshot>(data)
            ?.let { ServerEvent.BrowserStatus(it) } ?: ServerEvent.Ignored(event)
        "browser.handoff.requested" -> decode<HandoffRequestedPayload>(data)
            ?.let { ServerEvent.BrowserHandoffRequested(it.handoff) } ?: ServerEvent.Ignored(event)
        "browser.handoff.resolved" -> decode<HandoffResolvedPayload>(data)
            ?.let { ServerEvent.BrowserHandoffResolved(it.handoffId, it.action) } ?: ServerEvent.Ignored(event)
        "secret.injection.requested" -> decode<SecretRequestedPayload>(data)
            ?.let { ServerEvent.SecretInjectionRequested(it.request) } ?: ServerEvent.Ignored(event)
        "secret.injection.resolved" -> decode<SecretResolvedPayload>(data)
            ?.let { ServerEvent.SecretInjectionResolved(it.requestId, it.status) } ?: ServerEvent.Ignored(event)
        else -> ServerEvent.Ignored(event)
    }
}
