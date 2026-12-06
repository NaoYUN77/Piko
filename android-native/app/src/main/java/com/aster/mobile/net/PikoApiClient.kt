package com.aster.mobile.net

import android.content.ContentResolver
import android.net.Uri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * REST client for the Piko HTTP API (spec 02 — zero-auth; the transport boundary is
 * EasyTier mesh membership). Every non-GET request carries `X-Aster-Client: android`
 * as the CSRF / DNS-rebinding proof — injected once by an OkHttp interceptor so no
 * call site can forget it.
 */
class PikoApiClient(
    @Volatile var baseUrl: String,
    private val client: OkHttpClient = defaultClient(),
) {

    companion object {
        const val CLIENT_HEADER = "X-Aster-Client"
        const val CLIENT_HEADER_VALUE = "android"
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .addInterceptor { chain ->
                val original = chain.request()
                if (original.method.equals("GET", ignoreCase = true) ||
                    original.header(CLIENT_HEADER) != null
                ) {
                    chain.proceed(original)
                } else {
                    chain.proceed(
                        original.newBuilder()
                            .header(CLIENT_HEADER, CLIENT_HEADER_VALUE)
                            .build()
                    )
                }
            }
            .build()
    }

    private val base: String get() = baseUrl.trimEnd('/')

    private fun url(path: String) = "$base$path"

    /** Drop pooled idle sockets (critical after Android Doze / EasyTier NAT sleep). */
    fun evictIdleConnections() {
        client.connectionPool.evictAll()
    }

    /** Fast 4s liveness probe used on foreground resume so recovery never hangs. */
    suspend fun quickHealthCheck(): Boolean = withContext(Dispatchers.IO) {
        val probeClient = client.newBuilder()
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(4, TimeUnit.SECONDS)
            .build()
        val request = Request.Builder().url(url("/api/v1/health")).get()
            .header("Accept", "application/json")
            .build()
        try {
            probeClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext false
                val body = response.body?.string().orEmpty()
                runCatching { decode<HealthResponse>(body).ok }.getOrDefault(false)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            false
        }
    }

    private fun buildGetRequest(path: String): Request =
        Request.Builder().url(url(path)).get()
            .header("Accept", "application/json")
            .build()

    private suspend fun get(path: String): String = withContext(Dispatchers.IO) {
        try {
            execute(buildGetRequest(path))
        } catch (_: IOException) {
            // Stale pooled socket after backgrounding / NAT sleep: evict and retry GET once.
            evictIdleConnections()
            delay(250L)
            execute(buildGetRequest(path))
        }
    }

    private suspend fun post(path: String, body: String = ""): String = withContext(Dispatchers.IO) {
        val payload = body.ifEmpty { "{}" }
        val request = Request.Builder().url(url(path))
            .post(payload.toRequestBody(JSON_MEDIA))
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private suspend fun put(path: String, body: String = ""): String = withContext(Dispatchers.IO) {
        val payload = body.ifEmpty { "{}" }
        val request = Request.Builder().url(url(path))
            .put(payload.toRequestBody(JSON_MEDIA))
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private suspend fun patch(path: String, body: String = ""): String = withContext(Dispatchers.IO) {
        val payload = body.ifEmpty { "{}" }
        val request = Request.Builder().url(url(path))
            .patch(payload.toRequestBody(JSON_MEDIA))
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private suspend fun delete(path: String): String = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url(path))
            .delete()
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private fun execute(request: Request): String {
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                throw toApiException(response.code, body)
            }
            return body
        }
    }

    private fun toApiException(status: Int, body: String): ApiException {
        val parsed = runCatching { PikoJson.decodeFromString<ErrorResponse>(body) }.getOrNull()
        if (parsed != null && parsed.error.code.isNotBlank()) {
            val requestStatus = runCatching {
                PikoJson.parseToJsonElement(body).jsonObject["error"]
                    ?.jsonObject?.get("requestStatus")?.jsonPrimitive?.content
            }.getOrNull()
            return ApiException(parsed.error.code, parsed.error.message, status, requestStatus)
        }
        return ApiException("HTTP_$status", "请求失败（HTTP $status）", status)
    }

    private inline fun <reified T> decode(body: String): T = PikoJson.decodeFromString(body)

    /* ---------------- health / pairing ---------------- */

    suspend fun health(): HealthResponse {
        val h = decode<HealthResponse>(get("/api/v1/health"))
        if (!h.ok) throw ApiException("UNHEALTHY", "服务器健康检查未通过")
        return h
    }

    /* ---------------- messages ---------------- */

    suspend fun listMessages(before: String? = null, limit: Int = 40): MessagePage {
        val query = buildString {
            append("?limit=").append(limit)
            if (!before.isNullOrBlank()) append("&before=").append(before)
        }
        return decode(get("/api/v1/messages$query"))
    }

    suspend fun sendMessage(
        clientMessageId: String,
        text: String,
        attachmentIds: List<String> = emptyList(),
    ): SubmitMessageResponse =
        decode(
            post(
                "/api/v1/messages",
                PikoJson.encodeToString(
                    SubmitMessageRequest(
                        clientMessageId = clientMessageId,
                        text = text,
                        attachmentIds = attachmentIds.takeIf { it.isNotEmpty() },
                    )
                ),
            )
        )

    suspend fun steer(
        requestId: String,
        clientMessageId: String,
        text: String,
        attachmentIds: List<String> = emptyList(),
    ): SteerResponse =
        decode(
            post(
                "/api/v1/requests/${enc(requestId)}/steer",
                PikoJson.encodeToString(
                    SubmitMessageRequest(
                        clientMessageId = clientMessageId,
                        text = text,
                        attachmentIds = attachmentIds.takeIf { it.isNotEmpty() },
                    )
                ),
            )
        )

    /**
     * Zero-copy binary streaming upload to POST /api/v1/uploads directly from Android
     * ContentResolver input stream without buffering the full file in RAM.
     */
    suspend fun uploadFile(
        contentResolver: ContentResolver,
        uri: Uri,
        fileName: String,
        mimeType: String? = null,
        contentLength: Long = -1L,
    ): UploadedAttachment = withContext(Dispatchers.IO) {
        val safeMime = mimeType?.trim()?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"
        val mediaType = safeMime.toMediaTypeOrNull() ?: "application/octet-stream".toMediaType()
        val streamingBody = object : RequestBody() {
            override fun contentType(): MediaType = mediaType
            override fun contentLength(): Long = if (contentLength > 0L) contentLength else -1L
            override fun writeTo(sink: BufferedSink) {
                val input = contentResolver.openInputStream(uri)
                    ?: throw IOException("无法读取所选文件")
                input.use { stream ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        val read = stream.read(buffer)
                        if (read < 0) break
                        if (read > 0) sink.write(buffer, 0, read)
                    }
                }
            }
        }
        val uploadClient = client.newBuilder()
            .writeTimeout(60, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .build()
        val encodedName = enc(fileName).replace("+", "%20")
        val request = Request.Builder()
            .url(url("/api/v1/uploads"))
            .post(streamingBody)
            .header("Accept", "application/json")
            .header("X-File-Name", encodedName)
            .build()
        uploadClient.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                throw toApiException(response.code, body)
            }
            decode<UploadResponse>(body).upload
        }
    }

    suspend fun abort(requestId: String) {
        post("/api/v1/requests/${enc(requestId)}/abort")
    }

    suspend fun promote(requestId: String): PromoteResponse =
        decode(post("/api/v1/requests/${enc(requestId)}/promote"))

    suspend fun getQueue(): QueueResponse = decode(get("/api/v1/queue"))

    /* ---------------- models ---------------- */

    suspend fun listModels(): ModelsResponse = decode(get("/api/v1/models"))

    suspend fun selectModel(modelId: String, provider: String? = null): ModelsResponse {
        val payload = buildString {
            append("{\"action\":\"select\",\"modelId\":")
            append(PikoJson.encodeToString(modelId))
            if (provider != null) append(",\"provider\":").append(PikoJson.encodeToString(provider))
            append("}")
        }
        return decode(post("/api/v1/models/select", payload))
    }

    suspend fun selectPrimaryModel(): ModelsResponse =
        decode(post("/api/v1/models/select", "{\"action\":\"primary\"}"))

    /* ---------------- approvals ---------------- */

    suspend fun listApprovals(): ApprovalListResponse = decode(get("/api/v1/approvals"))

    suspend fun resolveApproval(id: String, decision: String, reason: String? = null): ApprovalResolveResponse =
        decode(
            post(
                "/api/v1/approvals/${enc(id)}/resolve",
                PikoJson.encodeToString(ApprovalResolveRequest(decision, reason)),
            )
        )

    /* ---------------- secret injections ---------------- */

    suspend fun listPendingSecretInjections(): SecretInjectionPendingResponse =
        decode(get("/api/v1/secret-injections/pending"))

    suspend fun submitSecretInjection(
        requestId: String,
        values: Map<String, String>,
        persist: Boolean? = null,
    ): SecretInjectionSubmitResponse =
        decode(
            post(
                "/api/v1/secret-injections/${enc(requestId)}/submit",
                PikoJson.encodeToString(SecretInjectionSubmitRequest(values, persist)),
            )
        )

    suspend fun cancelSecretInjection(requestId: String, reason: String = "cancelled") {
        post(
            "/api/v1/secret-injections/${enc(requestId)}/cancel",
            "{\"reason\":${PikoJson.encodeToString(reason)}}",
        )
    }

    /* ---------------- browser ---------------- */

    suspend fun browserStatus(): BrowserStatusSnapshot = decode(get("/api/v1/browser/status"))

    suspend fun browserScreenshot(): BrowserScreenshot = decode(get("/api/v1/browser/screenshot"))

    suspend fun browserTakeover(active: Boolean): BrowserStatusSnapshot =
        decode(post("/api/v1/browser/takeover", "{\"active\":$active}"))

    suspend fun browserNavigate(action: String): BrowserStatusSnapshot =
        decode(post("/api/v1/browser/navigate", "{\"action\":${PikoJson.encodeToString(action)}}"))

    suspend fun browserInput(jsonBody: String) {
        post("/api/v1/browser/input", jsonBody)
    }

    suspend fun browserInputClick(x: Int, y: Int, button: String = "left") {
        browserInput("{\"type\":\"click\",\"x\":$x,\"y\":$y,\"button\":\"$button\"}")
    }

    suspend fun browserInputMouse(type: String, x: Int, y: Int, button: String = "left") {
        browserInput("{\"type\":${PikoJson.encodeToString(type)},\"x\":$x,\"y\":$y,\"button\":\"$button\"}")
    }

    suspend fun browserInputMove(x: Int, y: Int) {
        browserInput("{\"type\":\"mousemove\",\"x\":$x,\"y\":$y}")
    }

    suspend fun browserInputWheel(x: Int, y: Int, deltaX: Int, deltaY: Int) {
        browserInput("{\"type\":\"wheel\",\"x\":$x,\"y\":$y,\"deltaX\":$deltaX,\"deltaY\":$deltaY}")
    }

    suspend fun browserInputType(text: String) {
        browserInput("{\"type\":\"type\",\"text\":${PikoJson.encodeToString(text)}}")
    }

    suspend fun browserInputKey(key: String, code: String? = null) {
        browserInput(
            buildString {
                append("{\"type\":\"key\",\"key\":").append(PikoJson.encodeToString(key))
                if (code != null) append(",\"code\":").append(PikoJson.encodeToString(code))
                append("}")
            }
        )
    }

    suspend fun browserClose(): BrowserStatusSnapshot =
        decode<BrowserSessionOpResponse>(post("/api/v1/browser/close")).status

    /** POST /browser/session/reset — clears cookies & site data, keeps the session. */
    suspend fun browserReset(): BrowserStatusSnapshot =
        decode<BrowserSessionOpResponse>(post("/api/v1/browser/session/reset")).status

    suspend fun browserHandoffResolve(handoffId: String, jsonBody: String) {
        post("/api/v1/browser/handoffs/${enc(handoffId)}/resolve", jsonBody)
    }

    fun browserWsUrl(maxWidth: Int? = null): String {
        val ws = base.replaceFirst(Regex("^http", RegexOption.IGNORE_CASE), "ws")
        val path = "$ws/api/v1/browser/ws"
        return if (maxWidth != null) "$path?maxWidth=$maxWidth" else path
    }

    /* ---------------- usage ---------------- */

    suspend fun usageSummary(range: String = "1d"): UsageSummaryResponse =
        decode(get("/api/v1/usage?range=${enc(range)}"))

    suspend fun updateDailyTokenBudget(dailyTokenBudget: Long?): UsageBudgetResponse =
        decode(
            post(
                "/api/v1/usage/budget",
                "{\"dailyTokenBudget\":${dailyTokenBudget ?: "null"}}",
            )
        )

    /* ---------------- connectors ---------------- */

    suspend fun listConnectors(): ConnectorListResponse = decode(get("/api/v1/connectors"))

    /** Idempotent create: an existing provider/slug pair returns 200 + created:false. */
    suspend fun createConnector(provider: String, slug: String): CreateConnectorResponse =
        decode(
            post(
                "/api/v1/connectors",
                PikoJson.encodeToString(CreateConnectorRequest(provider, slug)),
            )
        )

    suspend fun startConnectorOAuth(slug: String): OAuthStartResponse =
        decode(post("/api/v1/connectors/${enc(slug)}/oauth/start"))

    suspend fun deleteConnector(slug: String) {
        delete("/api/v1/connectors/${enc(slug)}")
    }

    suspend fun getConnectorOAuthConfig(provider: String): ConnectorOAuthConfig =
        decode(get("/api/v1/connectors/${enc(provider)}/oauth-config"))

    suspend fun putConnectorOAuthConfig(
        provider: String,
        clientId: String,
        clientSecret: String? = null,
        callbackBaseUrl: String? = null,
    ): ConnectorOAuthConfig =
        decode(
            put(
                "/api/v1/connectors/${enc(provider)}/oauth-config",
                PikoJson.encodeToString(
                    ConnectorOAuthConfigRequest(clientId, clientSecret, callbackBaseUrl)
                ),
            )
        )

    suspend fun completeConnectorOAuth(provider: String, callbackUrl: String): ConnectorOAuthCompleteResponse =
        decode(
            post(
                "/api/v1/connectors/${enc(provider)}/oauth/complete",
                PikoJson.encodeToString(ConnectorOAuthCompleteRequest(callbackUrl)),
            )
        )

    /* ---------------- mcp servers ---------------- */

    suspend fun listMcpServers(): McpServersResponse = decode(get("/api/v1/mcp/servers"))

    suspend fun createMcpServer(request: McpServerUpsertRequest): McpServerMutationResponse =
        decode(post("/api/v1/mcp/servers", PikoJson.encodeToString(request)))

    suspend fun updateMcpServer(name: String, request: McpServerUpsertRequest): McpServerMutationResponse =
        decode(patch("/api/v1/mcp/servers/${enc(name)}", PikoJson.encodeToString(request)))

    suspend fun deleteMcpServer(name: String): McpServerDeleteResponse =
        decode(delete("/api/v1/mcp/servers/${enc(name)}"))

    suspend fun importMcpServers(rawJson: String): McpImportResponse =
        decode(post("/api/v1/mcp/servers/import", PikoJson.encodeToString(McpImportRequest(rawJson))))

    /** Dry-run connectivity probe — nothing is persisted server-side. */
    suspend fun testMcpServer(request: McpServerUpsertRequest): McpTestResponse =
        decode(post("/api/v1/mcp/servers/test", PikoJson.encodeToString(request)))

    suspend fun startMcpOAuth(
        serverName: String,
        mode: String = "web",
        redirectUrl: String? = null,
    ): McpSignInStartResult =
        decode(
            post(
                "/api/v1/mcp/servers/${enc(serverName)}/oauth/start",
                PikoJson.encodeToString(McpOAuthStartRequest(mode, redirectUrl)),
            )
        )

    suspend fun completeMcpOAuth(
        serverName: String,
        state: String,
        redirectUrl: String,
    ): McpSignInCompleteResult =
        decode(
            post(
                "/api/v1/mcp/servers/${enc(serverName)}/oauth/complete",
                PikoJson.encodeToString(McpSignInCompleteRequest(state, redirectUrl)),
            )
        )

    /* ---------------- secrets vault ---------------- */

    suspend fun listSavedSecrets(): SavedSecretsResponse = decode(get("/api/v1/secrets"))

    suspend fun revokeSecret(secretId: String): RevokeSecretResponse =
        decode(delete("/api/v1/secrets/${enc(secretId)}"))

    /* ---------------- skills ---------------- */

    suspend fun listSkills(): SkillsListResponse = decode(get("/api/v1/skills"))

    suspend fun getSkill(name: String): SkillDetailResponse =
        decode(get("/api/v1/skills/${enc(name)}"))

    /** Hot-reload the server-side skill index, then return the fresh list. */
    suspend fun reloadSkills(): SkillsListResponse = decode(post("/api/v1/skills/reload"))

    suspend fun deleteSkill(name: String): SkillDeleteResponse =
        decode(delete("/api/v1/skills/${enc(name)}"))

    /* ---------------- providers & model routing ---------------- */

    suspend fun listProviderPresets(): ProviderPresetsResponse =
        decode(get("/api/v1/provider-presets"))

    suspend fun listProviders(): ProvidersListResponse = decode(get("/api/v1/providers"))

    suspend fun createProvider(jsonBody: String): ProviderResponse =
        decode(post("/api/v1/providers", jsonBody))

    suspend fun updateProvider(id: String, jsonBody: String): ProviderResponse =
        decode(patch("/api/v1/providers/${enc(id)}", jsonBody))

    suspend fun deleteProvider(id: String) {
        delete("/api/v1/providers/${enc(id)}")
    }

    /** Dry-run connectivity probe — nothing is persisted server-side. */
    suspend fun testProviderDraft(jsonBody: String): ProviderTestResult =
        decode(post("/api/v1/providers/test", jsonBody))

    /** Connectivity probe for a saved provider (uses stored credentials). */
    suspend fun testSavedProvider(id: String, modelId: String? = null): ProviderTestResult =
        decode(
            post(
                "/api/v1/providers/${enc(id)}/test",
                if (modelId != null) "{\"modelId\":${PikoJson.encodeToString(modelId)}}" else "{}",
            )
        )

    suspend fun refreshProviderModels(id: String): ProviderRefreshResponse =
        decode(post("/api/v1/providers/${enc(id)}/models/refresh"))

    suspend fun getModelRouting(): ModelRoutingResponse = decode(get("/api/v1/model-routing"))

    suspend fun updateModelRouting(jsonBody: String): ModelRoutingResponse =
        decode(put("/api/v1/model-routing", jsonBody))

    /* ---------------- eval captures ---------------- */

    suspend fun listEvalCaptures(verdict: String? = null, tag: String? = null): EvalCapturesResponse {
        val query = buildString {
            var sep = "?"
            if (!verdict.isNullOrBlank()) {
                append(sep).append("verdict=").append(enc(verdict))
                sep = "&"
            }
            if (!tag.isNullOrBlank()) {
                append(sep).append("tag=").append(enc(tag))
            }
        }
        return decode(get("/api/v1/evals/captures$query"))
    }

    /** Caller builds the JSON body ({verdict,tags,note,messageId,…}) — the wire is stable. */
    suspend fun createEvalCapture(jsonBody: String): EvalCaptureCreateResponse =
        decode(post("/api/v1/evals/captures", jsonBody))

    suspend fun deleteEvalCapture(id: String) {
        delete("/api/v1/evals/captures/${enc(id)}")
    }

    /* ---------------- reply style settings ---------------- */

    suspend fun getReplyStyle(): ReplyStyleResponse = decode(get("/api/v1/settings/style"))

    suspend fun updateReplyStyle(preset: String, customInstructions: String): ReplyStyleResponse =
        decode(
            put(
                "/api/v1/settings/style",
                PikoJson.encodeToString(UpdateReplyStyleRequest(preset, customInstructions)),
            )
        )

    /* ---------------- automations (workbench) ---------------- */

    suspend fun getAutomations(): AutomationsResponse = decode(get("/api/v1/automations"))

    suspend fun pauseRoutine(id: Long) {
        post("/api/v1/routines/$id/pause")
    }

    suspend fun resumeRoutine(id: Long) {
        post("/api/v1/routines/$id/resume")
    }

    suspend fun runRoutineNow(id: Long) {
        post("/api/v1/routines/$id/run-now")
    }

    suspend fun deleteRoutine(id: Long) {
        delete("/api/v1/routines/$id")
    }

    suspend fun stopWatcher(id: Long) {
        post("/api/v1/watchers/$id/stop")
    }

    suspend fun flushWatchDigest() {
        post("/api/v1/watchers/digest/flush")
    }

    suspend fun cancelReminder(id: Long) {
        post("/api/v1/reminders/$id/cancel")
    }

    /* ---------------- memory management ---------------- */

    suspend fun getMemoryOverview(snapshotLimit: Int = 30): MemoryOverviewResponse =
        decode(get("/api/v1/memory/overview?snapshotLimit=$snapshotLimit"))

    suspend fun readMemoryFile(path: String): MemoryFileResponse =
        decode(get("/api/v1/memory/file?path=${enc(path)}"))

    suspend fun writeMemoryFile(path: String, content: String): MemoryWriteResponse =
        decode(
            put(
                "/api/v1/memory/file",
                PikoJson.encodeToString(MemoryWriteRequest(path = path, content = content)),
            )
        )

    suspend fun deleteMemoryFile(path: String): MemoryDeleteResponse =
        decode(delete("/api/v1/memory/file?path=${enc(path)}"))

    suspend fun searchMemory(query: String, limit: Int = 20): MemorySearchResponse =
        decode(get("/api/v1/memory/search?q=${enc(query)}&limit=$limit"))

    suspend fun restoreMemorySnapshot(id: String): MemoryRestoreResponse =
        decode(post("/api/v1/memory/snapshots/${enc(id)}/restore"))

    private fun enc(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")
}
