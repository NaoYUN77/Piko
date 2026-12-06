package com.aster.mobile.net

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** Shared lenient codec: unknown fields never crash the client (mirrors web zod .passthrough semantics). */
val PikoJson: Json = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    isLenient = true
    explicitNulls = false
}

@Serializable
data class HealthResponse(val ok: Boolean = false, val version: String = "")

@Serializable
data class MessageModel(
    val provider: String? = null,
    val id: String = "",
    val label: String = "",
)

@Serializable
data class ToolSummary(val name: String = "", val status: String = "")

@Serializable
data class UploadedAttachment(
    val id: String = "",
    val name: String = "",
    val mimeType: String = "",
    val bytes: Long = 0,
    val kind: String = "file",
    val workspacePath: String = "",
    val url: String = "",
)

@Serializable
data class UploadResponse(val upload: UploadedAttachment = UploadedAttachment())

@Serializable
data class UiMessage(
    val id: String = "",
    val role: String = "",
    val text: String = "",
    val createdAt: Long = 0,
    val status: String = "complete",
    val requestId: String? = null,
    val clientMessageId: String? = null,
    val model: MessageModel? = null,
    val errorCode: String? = null,
    val tool: ToolSummary? = null,
    val hostSource: String? = null,
    val attachments: List<UploadedAttachment> = emptyList(),
)

@Serializable
data class MessagePage(
    val messages: List<UiMessage> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class QueuedRequest(
    val requestId: String = "",
    val clientMessageId: String = "",
    val text: String = "",
    val createdAt: Long = 0,
    val attachments: List<UploadedAttachment> = emptyList(),
)

@Serializable
data class QueueResponse(val items: List<QueuedRequest> = emptyList())

@Serializable
data class SubmitMessageRequest(
    val clientMessageId: String,
    val text: String,
    val attachmentIds: List<String>? = null,
)

@Serializable
data class SubmitMessageResponse(val requestId: String = "", val status: String = "queued")

@Serializable
data class SteerResponse(val steerId: String = "", val requestId: String = "", val status: String = "")

@Serializable
data class PromoteResponse(val requestId: String = "", val mode: String = "", val steerId: String? = null)

@Serializable
data class ModelEntry(
    val provider: String = "",
    val id: String = "",
    val name: String = "",
    val label: String = "",
    val kind: String? = null,
    val supplier: String? = null,
    val family: String? = null,
    val contextWindow: Int? = null,
)

@Serializable
data class ModelScope(
    val suppliers: List<String> = emptyList(),
    val families: List<String> = emptyList(),
)

@Serializable
data class ModelsResponse(
    val canSelect: Boolean = false,
    val current: ModelEntry = ModelEntry(),
    val primary: ModelEntry = ModelEntry(),
    val chain: List<ModelEntry> = emptyList(),
    val selectable: List<ModelEntry> = emptyList(),
    val scope: ModelScope? = null,
    val effective: String? = null,
)

@Serializable
data class ModelUsageRequested(
    val provider: String? = null,
    val id: String = "",
    val label: String = "",
    val kind: String = "primary",
)

@Serializable
data class ModelUsage(
    val requested: ModelUsageRequested = ModelUsageRequested(),
    val actual: MessageModel = MessageModel(),
    val kind: String = "primary",
    val degraded: Boolean = false,
)

@Serializable
data class ApprovalCaller(
    val kind: String = "main",
    val conversationId: String? = null,
    val subagentId: String? = null,
    val task: String? = null,
)

@Serializable
data class ApprovalRequestView(
    val id: String = "",
    val status: String = "pending",
    val caller: ApprovalCaller = ApprovalCaller(),
    val toolName: String = "",
    val args: JsonElement? = null,
    val rule: String = "",
    val reason: String = "",
    val categoryKey: String = "",
    val summary: String = "",
    val createdAt: String = "",
    val expiresAt: String = "",
    val resolvedAt: String? = null,
    val decisionReason: String? = null,
)

@Serializable
data class ApprovalListResponse(val items: List<ApprovalRequestView> = emptyList())

@Serializable
data class ApprovalResolveResponse(val approval: ApprovalRequestView = ApprovalRequestView())

@Serializable
data class ApprovalResolveRequest(val decision: String, val reason: String? = null)

@Serializable
data class SubagentSnapshot(
    val id: String = "",
    val task: String = "",
    val status: String = "",
    val currentTool: String? = null,
    val startedAt: Long = 0,
    val finishedAt: Long? = null,
    val error: String? = null,
)

@Serializable
data class LiveStreamToolSlot(
    val callId: String = "",
    val name: String = "",
    val status: String = "pending",
)

@Serializable
data class LiveStreamSnapshot(
    val running: Boolean = false,
    val text: String = "",
    val thinking: String = "",
    val model: String? = null,
    val tools: List<LiveStreamToolSlot> = emptyList(),
    val compacting: Boolean = false,
)

@Serializable
data class BrowserStepItem(
    val id: String = "",
    val index: Int = 0,
    val tool: String = "",
    val summary: String = "",
    val status: String = "",
    val startedAt: Long = 0,
    val finishedAt: Long? = null,
    val durationMs: Long? = null,
)

@Serializable
data class BrowserHandoffView(
    val id: String = "",
    val subagentId: String? = null,
    val kind: String = "",
    val title: String = "",
    val message: String = "",
    val url: String = "",
    val codeHint: String? = null,
    val snapshotDataUrl: String? = null,
    val createdAt: String = "",
    val status: String = "pending",
)

@Serializable
data class BrowserTabInfo(
    val id: String = "",
    val url: String = "",
    val title: String = "",
    val active: Boolean = false,
)

@Serializable
data class BrowserViewportSize(val width: Int = 0, val height: Int = 0)

@Serializable
data class BrowserStatusSnapshot(
    val configured: Boolean = false,
    val connected: Boolean = false,
    val running: Boolean? = null,
    val mode: String = "idle",
    val url: String = "",
    val title: String = "",
    val viewport: BrowserViewportSize = BrowserViewportSize(),
    val activeSubagentId: String? = null,
    val steps: List<BrowserStepItem> = emptyList(),
    val pendingHandoff: BrowserHandoffView? = null,
    val tabs: List<BrowserTabInfo>? = null,
    val targetFps: Int? = null,
    val vncAvailable: Boolean = false,
    val updatedAt: Long = 0,
)

@Serializable
data class BrowserCursorTelemetry(
    val x: Float = 0f,
    val y: Float = 0f,
    val px: Float = 0f,
    val py: Float = 0f,
    val label: String? = null,
    val clicking: Boolean = false,
    val visible: Boolean = false,
    val timestamp: Long = 0,
)

@Serializable
data class BrowserScreenshot(
    val mimeType: String = "",
    val data: String = "",
    val url: String = "",
    val title: String = "",
    val width: Int = 0,
    val height: Int = 0,
    val capturedAt: Long = 0,
)

@Serializable
data class BrowserSessionOpResponse(
    val ok: Boolean = false,
    val status: BrowserStatusSnapshot = BrowserStatusSnapshot(),
)

@Serializable
data class BrowserStreamFrame(
    val mimeType: String = "image/jpeg",
    val data: String = "",
    val width: Int = 0,
    val height: Int = 0,
    val timestamp: Long = 0,
)

@Serializable
data class SecretFieldSpec(
    val key: String = "",
    val label: String = "",
    val secret: Boolean = false,
    val placeholder: String? = null,
    val required: Boolean? = null,
)

@Serializable
data class SecretInjectionRequestView(
    val id: String = "",
    val purpose: String = "",
    val targetDomains: List<String> = emptyList(),
    val usage: String = "both",
    val fields: List<SecretFieldSpec> = emptyList(),
    val requestedBy: String = "",
    val createdAt: String = "",
    val expiresAt: Long = 0,
    val allowPersist: Boolean = false,
)

@Serializable
data class SecretInjectionPendingResponse(val pending: List<SecretInjectionRequestView> = emptyList())

@Serializable
data class SecretInjectionSubmitRequest(
    val values: Map<String, String>,
    val persist: Boolean? = null,
)

@Serializable
data class SavedSecretMetadata(
    val id: String = "",
    val purpose: String = "",
    val targetDomains: List<String> = emptyList(),
    val usage: String = "",
    val fieldKeys: List<String> = emptyList(),
    val persisted: Boolean = false,
    val createdAt: String = "",
    val lastUsedAt: String? = null,
)

@Serializable
data class SecretInjectionSubmitResponse(val ok: Boolean = false, val secret: SavedSecretMetadata? = null)

@Serializable
data class OkResponse(val ok: Boolean = false)

@Serializable
data class CredentialRequestView(
    val requestId: String = "",
    val connectionId: String? = null,
    val provider: String = "",
    val slug: String = "",
    val tool: String = "",
)

@Serializable
data class ErrorBody(val code: String = "", val message: String = "")

@Serializable
data class ErrorResponse(val error: ErrorBody = ErrorBody())

/** Api error carrying the contract code + optional queue requestStatus. */
class ApiException(
    val code: String,
    message: String,
    val httpStatus: Int = 0,
    val requestStatus: String? = null,
) : Exception(message)

/* ============================ usage (spec 04) ============================ */

@Serializable
data class ContextOccupancySnapshot(
    val usedTokens: Long = 0,
    val contextWindow: Long? = null,
    val ratio: Double? = null,
    val provider: String? = null,
    val modelId: String? = null,
    val updatedAt: Long? = null,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val reasoningTokens: Long = 0,
)

@Serializable
data class UsageTotals(
    val calls: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val reasoningTokens: Long = 0,
    val totalTokens: Long = 0,
    val cacheHitRate: Double? = null,
    val costUsd: Double? = null,
)

@Serializable
data class UsageTrendPoint(
    val key: String = "",
    val label: String = "",
    val calls: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val totalTokens: Long = 0,
    val costUsd: Double? = null,
)

@Serializable
data class UsageBySourceItem(
    val source: String = "",
    val calls: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val totalTokens: Long = 0,
    val share: Double = 0.0,
    val costUsd: Double? = null,
)

@Serializable
data class UsageByModelItem(
    val provider: String = "",
    val modelId: String = "",
    val calls: Long = 0,
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheHitRate: Double? = null,
    val totalTokens: Long = 0,
    val share: Double = 0.0,
    val costUsd: Double? = null,
)

@Serializable
data class UsageCallItem(
    val id: Long = 0,
    val timestamp: Long = 0,
    val source: String = "",
    val subagentId: String? = null,
    val provider: String = "",
    val modelId: String = "",
    val inputTokens: Long = 0,
    val outputTokens: Long = 0,
    val cacheReadTokens: Long = 0,
    val cacheWriteTokens: Long = 0,
    val reasoningTokens: Long = 0,
    val totalTokens: Long = 0,
    val costUsd: Double? = null,
    val durationMs: Long? = null,
    val contextWindow: Long? = null,
)

@Serializable
data class UsageBudgetState(
    val dailyTokenBudget: Long? = null,
    val todayTokens: Long = 0,
    val lastAlertDate: String? = null,
)

@Serializable
data class UsageAvailableModel(val provider: String = "", val modelId: String = "")

@Serializable
data class UsageSummaryResponse(
    val range: String = "1d",
    val timezone: String = "",
    val contextOccupancy: ContextOccupancySnapshot = ContextOccupancySnapshot(),
    val totals: UsageTotals = UsageTotals(),
    val trend: List<UsageTrendPoint> = emptyList(),
    val bySource: List<UsageBySourceItem> = emptyList(),
    val byModel: List<UsageByModelItem> = emptyList(),
    val availableModels: List<UsageAvailableModel> = emptyList(),
    val recentCalls: List<UsageCallItem> = emptyList(),
    val budget: UsageBudgetState = UsageBudgetState(),
)

@Serializable
data class UsageBudgetResponse(val budget: UsageBudgetState = UsageBudgetState())

/* ============================ connectors ============================ */

@Serializable
data class ConnectorDefinition(
    val provider: String = "",
    val displayName: String = "",
    val transport: String = "oauth",
    val defaultScopes: List<String> = emptyList(),
    val tools: List<String> = emptyList(),
)

@Serializable
data class ConnectorConnection(
    val id: String = "",
    val provider: String = "",
    val slug: String = "",
    val status: String = "",
    val accountLabel: String? = null,
    val scopes: List<String> = emptyList(),
    val createdAt: String? = null,
    val updatedAt: String? = null,
    val lastErrorCode: String? = null,
)

@Serializable
data class ConnectorListResponse(
    val providers: List<ConnectorDefinition> = emptyList(),
    val connections: List<ConnectorConnection> = emptyList(),
)

@Serializable
data class CreateConnectorRequest(val provider: String, val slug: String)

@Serializable
data class CreateConnectorResponse(
    val connection: ConnectorConnection? = null,
    val created: Boolean = false,
)

@Serializable
data class OAuthStartResponse(val url: String = "")

/** GET/PUT /connectors/{provider}/oauth-config — never echoes the stored secret back. */
@Serializable
data class ConnectorOAuthConfig(
    val provider: String = "",
    val configured: Boolean = false,
    val source: String = "",
    val clientId: String? = null,
    val hasClientSecret: Boolean = false,
    val callbackUrl: String = "",
)

@Serializable
data class ConnectorOAuthConfigRequest(
    val clientId: String,
    val clientSecret: String? = null,
    val callbackBaseUrl: String? = null,
)

@Serializable
data class ConnectorOAuthCompleteRequest(val callbackUrl: String)

@Serializable
data class ConnectorOAuthCompleteResponse(val connection: ConnectorConnection = ConnectorConnection())

/* ============================ mcp ============================ */

@Serializable
data class McpServerSummary(
    val name: String = "",
    val transport: String = "http",
    val url: String? = null,
    val command: String? = null,
    val args: List<String>? = null,
    val headers: Map<String, String>? = null,
    val envKeys: List<String>? = null,
    val hasOAuth: Boolean = false,
    val authStatus: String = "none",
    val available: Boolean = false,
    val toolCount: Int = 0,
    val redirectPort: Int? = null,
    val callbackUrl: String? = null,
    val lastErrorCode: String? = null,
)

@Serializable
data class McpServersResponse(val items: List<McpServerSummary> = emptyList())

/** POST/PATCH /mcp/servers upsert payload — also the dry-run body for /mcp/servers/test. */
@Serializable
data class McpServerUpsertRequest(
    val name: String,
    // No default: Json(encodeDefaults=false) would otherwise drop transport=="http"
    // from the wire payload.
    val transport: String,
    val url: String? = null,
    val command: String? = null,
    val args: List<String>? = null,
    val headers: Map<String, String>? = null,
    val env: Map<String, String>? = null,
    val oauth: Boolean? = null,
)

@Serializable
data class McpServerMutationResponse(
    val server: McpServerSummary = McpServerSummary(),
    val items: List<McpServerSummary> = emptyList(),
)

@Serializable
data class McpServerDeleteResponse(
    val deleted: Boolean = false,
    val name: String = "",
    val items: List<McpServerSummary> = emptyList(),
)

@Serializable
data class McpImportRequest(val rawJson: String)

@Serializable
data class McpImportResponse(
    val imported: List<String> = emptyList(),
    val items: List<McpServerSummary> = emptyList(),
)

@Serializable
data class McpTestResponse(
    val ok: Boolean = false,
    val latencyMs: Long = 0,
    val toolCount: Int? = null,
    val message: String? = null,
)

@Serializable
data class McpOAuthStartRequest(val mode: String = "web", val redirectUrl: String? = null)

@Serializable
data class McpSignInStartResult(
    val kind: String = "",
    val serverName: String = "",
    val reconnected: Boolean = false,
    val toolCount: Int = 0,
    val reconnectErrorCode: String? = null,
    val authorizationUrl: String = "",
    val redirectUrl: String = "",
    val state: String = "",
    val scope: String? = null,
)

@Serializable
data class McpSignInCompleteRequest(val state: String, val redirectUrl: String)

@Serializable
data class McpSignInCompleteResult(
    val serverName: String = "",
    val reconnected: Boolean = false,
    val toolCount: Int = 0,
    val reconnectErrorCode: String? = null,
)

/* ============================ secrets vault ============================ */

@Serializable
data class SavedSecretsResponse(val secrets: List<SavedSecretMetadata> = emptyList())

@Serializable
data class RevokeSecretResponse(val ok: Boolean = false, val id: String = "")

/* ============================ skills ============================ */

@Serializable
data class SkillItem(
    val name: String = "",
    val description: String = "",
    val files: List<String> = emptyList(),
    val updatedAt: String? = null,
)

@Serializable
data class SkillsListResponse(
    val enabled: Boolean = false,
    val dir: String = "",
    val items: List<SkillItem> = emptyList(),
)

@Serializable
data class SkillDetailResponse(
    val name: String = "",
    val description: String = "",
    val body: String = "",
    val files: List<String> = emptyList(),
    val updatedAt: String? = null,
)

@Serializable
data class SkillDeleteResponse(
    val deleted: Boolean = false,
    val name: String = "",
    val items: List<SkillItem> = emptyList(),
)

/* ============================ providers & model routing ============================ */

@Serializable
data class ModelCost(
    val input: Double = 0.0,
    val output: Double = 0.0,
    val cacheRead: Double = 0.0,
    val cacheWrite: Double = 0.0,
)

@Serializable
data class ConfiguredModel(
    val id: String = "",
    val name: String? = null,
    val api: String = "openai-completions",
    val contextWindow: Long = 0,
    val maxTokens: Long = 0,
    val reasoning: Boolean? = null,
    val input: List<String> = emptyList(),
    val origin: String? = null,
)

@Serializable
data class ProviderPreset(
    val presetId: String = "",
    val label: String = "",
    val category: String = "official",
    val defaultApi: String = "openai-completions",
    val supportedApis: List<String> = emptyList(),
    val defaultBaseUrl: String = "",
    val defaultAuthType: String = "api_key",
    val supportsCatalogFetch: Boolean = false,
    val defaultCatalogPath: String? = null,
    val defaultModels: List<ConfiguredModel> = emptyList(),
)

@Serializable
data class ProviderAuthView(
    val type: String = "none",
    val mode: String? = null,
    val hasCredential: Boolean = false,
    val hint: String? = null,
    val envVar: String? = null,
)

@Serializable
data class ProviderCatalog(val path: String = "", val timeoutMs: Int? = null)

@Serializable
data class ProviderRecordView(
    val id: String = "",
    val presetId: String? = null,
    val label: String = "",
    val source: String = "dynamic",
    val enabled: Boolean = true,
    val baseUrl: String = "",
    val apiBaseUrls: Map<String, String> = emptyMap(),
    val defaultApi: String = "openai-completions",
    val auth: ProviderAuthView = ProviderAuthView(),
    val catalog: ProviderCatalog? = null,
    val models: List<ConfiguredModel> = emptyList(),
    val updatedAt: String = "",
)

@Serializable
data class ProviderPresetsResponse(val presets: List<ProviderPreset> = emptyList())

@Serializable
data class ProvidersListResponse(val items: List<ProviderRecordView> = emptyList())

@Serializable
data class ProviderResponse(val provider: ProviderRecordView = ProviderRecordView())

@Serializable
data class ProviderTestResult(
    val ok: Boolean = false,
    val latencyMs: Long = 0,
    val discoveredModels: Int? = null,
    val sampleModels: List<String> = emptyList(),
    val models: List<ConfiguredModel> = emptyList(),
    val errorCode: String? = null,
    val message: String? = null,
)

@Serializable
data class ProviderRefreshResponse(
    val provider: ProviderRecordView = ProviderRecordView(),
    val added: Int = 0,
    val skipped: Int = 0,
)

@Serializable
data class ProviderModelRef(val provider: String = "", val modelId: String = "")

@Serializable
data class ChatRouting(
    val primary: ProviderModelRef = ProviderModelRef(),
    val fallbacks: List<ProviderModelRef> = emptyList(),
)

@Serializable
data class ModelRoutingConfig(
    val chat: ChatRouting = ChatRouting(),
    val subagent: ProviderModelRef? = null,
    val dreaming: ProviderModelRef? = null,
    val compaction: ProviderModelRef? = null,
)

@Serializable
data class ModelRoutingResponse(
    val routing: ModelRoutingConfig = ModelRoutingConfig(),
    val resolved: Map<String, ProviderModelRef> = emptyMap(),
    val effective: String? = null,
)

/* ============================ automations (workbench) ============================ */

@Serializable
data class RoutineScheduleSpec(
    val kind: String = "",
    val at: String? = null,
    val days: List<Int> = emptyList(),
    val minutes: Int? = null,
    val from: String? = null,
    val to: String? = null,
)

@Serializable
data class RoutineScheduleView(
    val routineId: Long = 0,
    val kind: String = "",
    val spec: RoutineScheduleSpec = RoutineScheduleSpec(),
    val nextDueAt: String? = null,
    val lastRunAt: String? = null,
)

@Serializable
data class RoutineRunItem(
    val id: Long = 0,
    val routineId: Long = 0,
    val runKey: String = "",
    val trigger: String = "",
    val status: String = "",
    val scheduledFor: String? = null,
    val notBefore: String? = null,
    val startedAt: String? = null,
    val finishedAt: String? = null,
    val reply: String? = null,
    val errorCode: String? = null,
    val attempts: Int = 0,
    val leaseUntil: String? = null,
    val createdAt: String = "",
)

@Serializable
data class RoutineItem(
    val id: Long = 0,
    val chatId: String = "",
    val title: String = "",
    val timezone: String = "",
    val mode: String = "notify",
    val brief: String? = null,
    val text: String? = null,
    val delivery: String = "always",
    val status: String = "active",
    val conversationId: Long? = null,
    val consecutiveFailures: Int = 0,
    val lastError: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
    val schedule: RoutineScheduleView? = null,
    val recentRuns: List<RoutineRunItem> = emptyList(),
)

@Serializable
data class WatcherSourceItem(
    val id: Long = 0,
    val watcherId: Long = 0,
    val kind: String = "",
    val location: String = "",
    val mode: String = "poll",
    val status: String = "",
    val intervalSec: Int = 0,
    val nextCheckAt: String? = null,
    val reconcileAt: String? = null,
    val failures: Int = 0,
    val lastError: String? = null,
    val lastCheckAt: String? = null,
)

@Serializable
data class WatcherItem(
    val id: Long = 0,
    val chatId: String = "",
    val threadTs: String? = null,
    val kind: String = "",
    val target: String = "",
    val label: String = "",
    val status: String = "",
    val maxEventsPerHour: Int = 0,
    val deliveryMode: String = "triage",
    val triagePrompt: String? = null,
    val createdAt: String = "",
    val stoppedAt: String? = null,
    val source: WatcherSourceItem? = null,
)

@Serializable
data class WatchDigestItem(
    val id: Long = 0,
    val watcherId: Long = 0,
    val eventId: Long = 0,
    val text: String = "",
    val status: String = "",
    val createdAt: String = "",
)

@Serializable
data class WatchDigest(val items: List<WatchDigestItem> = emptyList())

@Serializable
data class ReminderItem(
    val id: Long = 0,
    val chatId: String = "",
    val ownerId: String = "",
    val content: String = "",
    val dueAt: String = "",
    val timezone: String = "",
    val createdAt: String = "",
    val status: String = "pending",
    val attempts: Int = 0,
    val messageId: String? = null,
    val sentAt: String? = null,
    val failureCode: String? = null,
)

@Serializable
data class RoutinesSection(
    val enabled: Boolean = false,
    val paused: Boolean = false,
    val items: List<RoutineItem> = emptyList(),
)

@Serializable
data class WatchersSection(
    val enabled: Boolean = false,
    val quietHours: String? = null,
    val digestTime: String = "",
    val timezone: String = "",
    val items: List<WatcherItem> = emptyList(),
    val digest: WatchDigest = WatchDigest(),
)

@Serializable
data class RemindersSection(
    val enabled: Boolean = false,
    val items: List<ReminderItem> = emptyList(),
)

@Serializable
data class AutomationsResponse(
    val routines: RoutinesSection = RoutinesSection(),
    val watchers: WatchersSection = WatchersSection(),
    val reminders: RemindersSection = RemindersSection(),
)

/* ============================ eval captures ============================ */

/**
 * One-click Bad Case / Golden snapshot — mirrors the server's
 * `eval-captures` JSON records (see src/evals/capture-store.ts).
 */
@Serializable
data class EvalCaptureRecord(
    val id: String = "",
    val verdict: String = "",
    val tags: List<String> = emptyList(),
    val note: String? = null,
    val messageId: String? = null,
    val conversationId: String? = null,
    val model: String? = null,
    val userInput: String? = null,
    val assistantOutput: String? = null,
    val capturedAt: String = "",
)

@Serializable
data class EvalCapturesResponse(val items: List<EvalCaptureRecord> = emptyList())

@Serializable
data class EvalCaptureCreateResponse(val capture: EvalCaptureRecord = EvalCaptureRecord())

/* ============================ reply style ============================ */

/**
 * Built-in reply-style preset — mirrors the server's `/api/v1/settings/style`
 * contract (see src/persona/style.ts). `id` is one of crisp/minimal/neutral/detailed.
 */
@Serializable
data class ReplyStylePresetDto(
    val id: String = "",
    val label: String = "",
    val summary: String = "",
)

@Serializable
data class ReplyStyleResponse(
    val preset: String = "crisp",
    val customInstructions: String = "",
    val updatedAt: String? = null,
    val presets: List<ReplyStylePresetDto> = emptyList(),
)

@Serializable
data class UpdateReplyStyleRequest(
    val preset: String,
    val customInstructions: String = "",
)

/* ============================ memory management ============================ */

@Serializable
data class MemoryFileEntryDto(
    val path: String = "",
    val bytes: Long = 0,
    val updatedAt: String = "",
    val isCore: Boolean = false,
)

@Serializable
data class MemoryCoreRenderDto(
    val estimatedTokens: Int = 0,
    val included: List<String> = emptyList(),
    val truncatedFiles: List<String> = emptyList(),
    val omittedFiles: List<String> = emptyList(),
)

@Serializable
data class MemorySnapshotDto(
    val id: String = "",
    val actor: String = "owner",
    val reason: String = "",
    val at: String = "",
    val seq: Int = 0,
    val files: Int = 0,
    val digest: String = "",
)

@Serializable
data class MemoryWorkingProgressDto(
    val id: String = "",
    val text: String = "",
    val status: String = "in-progress",
)

@Serializable
data class MemoryWorkingTaskDto(
    val status: String = "none",
    val goal: String? = null,
    val scope: String? = null,
    val constraints: List<String> = emptyList(),
    val progress: List<MemoryWorkingProgressDto> = emptyList(),
    val blockers: List<String> = emptyList(),
    val nextStep: String? = null,
    val notes: String? = null,
)

@Serializable
data class MemoryWorkingPreferenceDto(
    val id: String = "",
    val text: String = "",
    val scope: String = "global",
    val expiresAt: Long? = null,
)

@Serializable
data class MemoryWorkingStateDto(
    val version: Int = 1,
    val revision: Int = 0,
    val task: MemoryWorkingTaskDto = MemoryWorkingTaskDto(),
    val preferences: List<MemoryWorkingPreferenceDto> = emptyList(),
    val updatedAt: Long = 0,
)

@Serializable
data class MemoryOverviewResponse(
    val enabled: Boolean = false,
    val coreTokens: Int = 0,
    val revision: Int = 0,
    val files: List<MemoryFileEntryDto> = emptyList(),
    val coreRender: MemoryCoreRenderDto? = null,
    val working: MemoryWorkingStateDto? = null,
    val snapshots: List<MemorySnapshotDto> = emptyList(),
)

@Serializable
data class MemoryFileResponse(
    val path: String = "",
    val content: String = "",
    val digest: String = "",
    val bytes: Long = 0,
)

@Serializable
data class MemoryWriteRequest(
    val path: String,
    val content: String,
)

@Serializable
data class MemoryWriteResponse(
    val file: MemoryFileResponse = MemoryFileResponse(),
    val revision: Int = 0,
)

@Serializable
data class MemoryDeleteResponse(
    val ok: Boolean = false,
    val path: String = "",
    val revision: Int = 0,
)

@Serializable
data class MemorySearchHitDto(
    val path: String = "",
    val hits: Int = 0,
    val snippet: String = "",
)

@Serializable
data class MemorySearchResponse(
    val query: String = "",
    val hits: List<MemorySearchHitDto> = emptyList(),
)

@Serializable
data class MemoryRestoreResponse(
    val restored: String = "",
    val previous: String = "",
    val files: Int = 0,
    val revision: Int = 0,
)
