package com.aster.mobile.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.ConnectorListResponse
import com.aster.mobile.net.ConnectorOAuthConfig
import com.aster.mobile.net.McpServerSummary
import com.aster.mobile.net.McpServerUpsertRequest
import com.aster.mobile.net.McpSignInStartResult
import com.aster.mobile.net.SavedSecretMetadata
import com.aster.mobile.net.SkillDetailResponse
import com.aster.mobile.net.SkillItem
import com.aster.mobile.net.SkillsListResponse
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val CONNECTOR_DESCRIPTIONS: Map<String, String> = mapOf(
    "github" to "代码仓库、Issue 与 Pull Request",
    "gmail" to "邮件读取与发送",
    "google_calendar" to "日程查看与创建",
    "google_drive" to "云端文档与文件",
    "outlook" to "邮件与日历",
    "linear" to "任务与项目管理",
    "notion" to "知识库与页面",
    "feishu" to "消息、文档与多维表格",
    "slack" to "频道消息与协作",
    "discord" to "社区消息与频道",
    "spotify" to "播放控制与歌单",
)

private data class ConnectorCard(
    val id: String,
    val name: String,
    val status: String, // disconnected | pending | connected | error
    val accountLabel: String?,
    val error: String?,
)

/** Mirrors web `mapConnectorList`: prefer the connection whose slug == provider. */
private fun mapConnectors(resp: ConnectorListResponse): List<ConnectorCard> {
    val defs = resp.providers.associateBy { it.provider }
    return CONNECTOR_IDS.map { (id, fallbackName) ->
        val def = defs[id]
        val conn = resp.connections.firstOrNull { it.provider == id && it.slug == id }
            ?: resp.connections.firstOrNull { it.provider == id }
        ConnectorCard(
            id = id,
            name = def?.displayName?.ifBlank { fallbackName } ?: fallbackName,
            status = when (conn?.status) {
                "connected" -> "connected"
                "pending" -> "pending"
                "error" -> "error"
                else -> "disconnected"
            },
            accountLabel = conn?.accountLabel?.takeIf { it.isNotBlank() },
            error = conn?.lastErrorCode,
        )
    }
}

/**
 * 「连接」tab — four sub-pages behind a segmented capsule:
 * 连接器 (flat 11-provider OAuth list) / MCP / 技能 / 凭据.
 * OAuth always opens in the system browser; returning to the foreground
 * auto-refreshes the list.
 */
@Composable
fun ConnectorsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var tab by rememberSaveable { mutableStateOf(0) }
    var refreshTick by remember { mutableStateOf(0) }
    var manualRefreshing by remember { mutableStateOf(false) }
    var coldError by remember { mutableStateOf<String?>(null) }

    val connectors = remember(ui.connectorList) {
        ui.connectorList?.let(::mapConnectors).orEmpty()
    }
    val mcpServers = ui.mcpServers
    val skills = ui.skills
    val secrets = ui.savedSecrets

    val hasLoadedCurrentTab = when (tab) {
        0 -> ui.connectorList != null
        1 -> ui.mcpLoaded
        2 -> ui.skillsLoaded
        else -> ui.savedSecretsLoaded
    }

    var oauthSheet by remember { mutableStateOf<ConnectorCard?>(null) }
    var mcpSheetOpen by remember { mutableStateOf(false) }
    var mcpEditTarget by remember { mutableStateOf<McpServerSummary?>(null) }
    var skillDetailName by remember { mutableStateOf<String?>(null) }

    val scope = rememberCoroutineScope()

    // Foreground resume → background SWR refresh AFTER ViewModel finishes socket eviction &
    // EasyTier healing. Never blanks existing live data.
    LaunchedEffect(ui.foregroundResumeEpoch) {
        if (ui.foregroundResumeEpoch > 0) refreshTick++
    }

    LaunchedEffect(ui.baseUrl, refreshTick, tab) {
        if (vm.apiClient() == null) {
            if (!hasLoadedCurrentTab) coldError = "尚未连接服务器"
            manualRefreshing = false
            return@LaunchedEffect
        }
        val wasCold = !hasLoadedCurrentTab
        if (wasCold) coldError = null
        try {
            vm.fetchConnectorsTab(tab)
            coldError = null
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            val msg = when (e) {
                is ApiException -> e.message
                is java.net.SocketTimeoutException -> "连接超时，请点右上角重试"
                else -> "数据加载失败"
            }
            if (wasCold) {
                coldError = msg
            } else if (manualRefreshing) {
                vm.toast(msg)
            }
        }
        manualRefreshing = false
    }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        ScreenHeader("连接") {
            SegmentedCapsule(
                options = listOf("连接器", "MCP", "技能", "凭据"),
                selected = tab,
                onSelect = {
                    tab = it
                    coldError = null
                    refreshTick++
                },
            )
            Spacer(Modifier.weight(1f))
            when (tab) {
                1 -> PikoPillButton("+ 添加 MCP", PillStyle.Primary) {
                    mcpEditTarget = null
                    mcpSheetOpen = true
                }
                2 -> PikoPillButton("↻ 刷新", PillStyle.Outline, enabled = !manualRefreshing) {
                    scope.launch {
                        val api = vm.apiClient() ?: return@launch
                        manualRefreshing = true
                        coldError = null
                        try {
                            vm.updateSkills(api.reloadSkills())
                        } catch (e: Exception) {
                            val msg = when (e) {
                                is ApiException -> e.message
                                is java.net.SocketTimeoutException -> "连接超时，请点右上角重试"
                                else -> "刷新失败"
                            }
                            if (!ui.skillsLoaded) coldError = msg else vm.toast(msg)
                        }
                        manualRefreshing = false
                    }
                }
                else -> Surface(
                    onClick = {
                        manualRefreshing = true
                        refreshTick++
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Icon(
                        Icons.Outlined.Refresh,
                        "刷新",
                        tint = Piko.textSecondary,
                        modifier = Modifier.padding(7.dp).size(15.dp),
                    )
                }
            }
        }

        val emptyText = when (tab) {
            0 -> "暂无连接器数据"
            1 -> "mcp.json 中未配置 MCP 服务"
            2 -> "暂无已部署技能，可在对话中让 Piko 创建或安装"
            else -> "保险箱里还没有已保存凭据"
        }
        val isEmpty = when (tab) {
            0 -> connectors.isEmpty()
            1 -> mcpServers.isEmpty()
            2 -> skills.items.isEmpty()
            else -> secrets.isEmpty()
        }

        val showColdLoading = !hasLoadedCurrentTab && coldError == null
        val showColdError = !hasLoadedCurrentTab && coldError != null
        if (showColdLoading || showColdError || (hasLoadedCurrentTab && isEmpty)) {
            CenteredState(
                loading = showColdLoading,
                error = if (showColdError) coldError else null,
                empty = true,
                emptyText = emptyText,
            ) {
                manualRefreshing = true
                coldError = null
                refreshTick++
            }
        } else {
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                when (tab) {
                    0 -> connectors.forEach { card ->
                        ConnectorRow(card, onOpenSheet = { oauthSheet = card })
                    }
                    1 -> mcpServers.forEach { server ->
                        McpRow(
                            server,
                            vm,
                            onChanged = { refreshTick++ },
                            onEdit = {
                                mcpEditTarget = server
                                mcpSheetOpen = true
                            },
                        )
                    }
                    2 -> skills.items.forEach { skill ->
                        SkillCard(
                            skill,
                            vm,
                            onChanged = { refreshTick++ },
                            onView = { skillDetailName = skill.name },
                        )
                    }
                    else -> secrets.forEach { secret ->
                        SecretRow(secret, vm, onChanged = { refreshTick++ })
                    }
                }
                Spacer(Modifier.height(20.dp))
            }
        }
    }

    oauthSheet?.let { card ->
        ConnectorOAuthSheet(
            card = card,
            vm = vm,
            onChanged = { refreshTick++ },
            onDismiss = { oauthSheet = null },
        )
    }
    if (mcpSheetOpen) {
        McpEditorSheet(
            existing = mcpEditTarget,
            vm = vm,
            onSaved = { items ->
                vm.updateMcpServers(items)
                mcpSheetOpen = false
            },
            onDismiss = { mcpSheetOpen = false },
        )
    }
    skillDetailName?.let { name ->
        SkillDetailSheet(name, vm, onDismiss = { skillDetailName = null })
    }
}

/* ============================ shared sheet chrome ============================ */

@Composable
private fun SheetScroll(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(bottom = 26.dp),
    ) {
        content()
    }
}

@Composable
private fun SheetLabel(text: String) {
    Text(text, color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
}

@Composable
private fun SheetField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    mono: Boolean = true,
    password: Boolean = false,
    readOnly: Boolean = false,
    minLines: Int = 1,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        placeholder = { Text(placeholder, color = Piko.textMuted, fontSize = 12.sp) },
        readOnly = readOnly,
        minLines = minLines,
        singleLine = minLines <= 1,
        shape = RoundedCornerShape(10.dp),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        textStyle = TextStyle(
            color = Piko.foreground,
            fontSize = 12.5.sp,
            fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
        ),
        colors = OutlinedTextFieldDefaults.colors(
            focusedContainerColor = Piko.composer,
            unfocusedContainerColor = Piko.composer,
            focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
            unfocusedBorderColor = Piko.border,
        ),
        modifier = modifier.fillMaxWidth(),
    )
}

@Composable
private fun IconAction(icon: androidx.compose.ui.graphics.vector.ImageVector, desc: String, onClick: () -> Unit) {
    Box(
        Modifier
            .size(28.dp)
            .clip(RoundedCornerShape(8.dp))
            .border(1.dp, Piko.hairline, RoundedCornerShape(8.dp))
            .background(Piko.card)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, desc, tint = Piko.textMuted, modifier = Modifier.size(13.dp))
    }
}

/** Full-width white primary button for sheet footers. */
@Composable
private fun SheetPrimaryButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(999.dp),
        color = if (enabled) Piko.primary else Piko.sendIdle,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            label,
            color = if (enabled) Piko.primaryForeground else Piko.textMuted,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            modifier = Modifier.padding(vertical = 11.dp).fillMaxWidth(),
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
    }
}

@Composable
private fun InlineError(text: String?) {
    text?.let {
        Spacer(Modifier.height(8.dp))
        Text(it, color = Piko.destructive, fontSize = 11.5.sp)
    }
}

/* ============================ connectors ============================ */

@Composable
private fun ConnectorRow(card: ConnectorCard, onOpenSheet: () -> Unit) {
    val (dot, statusLabel) = when (card.status) {
        "connected" -> Piko.online to "已连接"
        "pending" -> Piko.attention to "授权中"
        "error" -> Piko.destructive to "异常"
        else -> Piko.textMuted to "未连接"
    }
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            ConnectorBrandIcon(card.id)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        card.name,
                        color = Piko.foreground,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.width(8.dp))
                    StatusDot(dot)
                }
                Spacer(Modifier.height(3.dp))
                Text(
                    when {
                        !card.accountLabel.isNullOrBlank() -> "$statusLabel · ${card.accountLabel}"
                        else -> "$statusLabel · ${CONNECTOR_DESCRIPTIONS[card.id] ?: "第三方服务"}"
                    },
                    color = Piko.textMuted,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(10.dp))
            PikoPillButton(
                if (card.status == "connected") "管理" else "连接",
                if (card.status == "connected") PillStyle.Outline else PillStyle.Primary,
                onClick = onOpenSheet,
            )
        }
    }
}

/**
 * OAuth configuration sheet: callback URL copy, client id/secret fields,
 * 「保存并前往授权」→ PUT oauth-config → create + start → system browser, plus a
 * manual-callback paste strip for networks where the redirect can't return.
 */
@Composable
private fun ConnectorOAuthSheet(
    card: ConnectorCard,
    vm: PikoViewModel,
    onChanged: () -> Unit,
    onDismiss: () -> Unit,
) {
    var config by remember { mutableStateOf<ConnectorOAuthConfig?>(null) }
    var clientId by remember { mutableStateOf("") }
    var clientSecret by remember { mutableStateOf("") }
    var callbackInput by remember { mutableStateOf("") }
    var showManualFallback by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var doneText by remember { mutableStateOf<String?>(null) }
    var copied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(card.id) {
        val api = vm.apiClient() ?: return@LaunchedEffect
        try {
            val c = api.getConnectorOAuthConfig(card.id)
            config = c
            if (c.clientId != null) clientId = c.clientId.orEmpty()
        } catch (e: Exception) {
            errorText = (e as? ApiException)?.message ?: "配置加载失败"
        }
    }

    PikoBottomSheet(onDismissRequest = onDismiss) {
        SheetScroll {
            Row(verticalAlignment = Alignment.CenterVertically) {
                ConnectorBrandIcon(card.id)
                Spacer(Modifier.width(10.dp))
                Text(card.name, color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.width(8.dp))
                val (dot, label) = when (card.status) {
                    "connected" -> Piko.online to "已连接"
                    "pending" -> Piko.attention to "授权中"
                    "error" -> Piko.destructive to "异常"
                    else -> Piko.textMuted to "未连接"
                }
                StatusDot(dot)
                Spacer(Modifier.width(5.dp))
                Text(label, color = dot, fontSize = 11.5.sp)
            }
            Spacer(Modifier.height(16.dp))

            SheetLabel("回调地址（唯一，填到平台应用后台）")
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                SheetField(
                    value = config?.callbackUrl ?: "",
                    onValueChange = {},
                    placeholder = "加载中…",
                    readOnly = true,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                IconAction(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, "复制") {
                    val cb = config?.callbackUrl.orEmpty()
                    if (cb.isNotBlank()) {
                        clipboard.setText(AnnotatedString(cb))
                        copied = true
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
            Text(
                "所有连接器共用此回调地址（按当前部署服务器地址生成），Client ID 与 Client Secret 需在对应平台创建应用后填写。",
                color = Piko.textMuted,
                fontSize = 11.sp,
                lineHeight = 16.sp,
            )
            Spacer(Modifier.height(12.dp))

            SheetLabel("Client ID")
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                SheetField(
                    value = clientId,
                    onValueChange = { clientId = it },
                    placeholder = "OAuth Client ID",
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                PikoPillButton("粘贴", PillStyle.Outline) {
                    clientId = runCatching { clipboard.getText()?.text?.trim() }.getOrNull().orEmpty()
                }
            }
            Spacer(Modifier.height(12.dp))

            SheetLabel("Client Secret")
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                SheetField(
                    value = clientSecret,
                    onValueChange = { clientSecret = it },
                    placeholder = if (config?.hasClientSecret == true) "已保存，留空不覆盖" else "OAuth Client Secret",
                    password = true,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                PikoPillButton("粘贴", PillStyle.Outline) {
                    clientSecret = runCatching { clipboard.getText()?.text?.trim() }.getOrNull().orEmpty()
                }
            }
            Spacer(Modifier.height(16.dp))

            SheetPrimaryButton(
                if (busy) "处理中…" else "保存并前往授权",
                enabled = !busy && clientId.isNotBlank(),
            ) {
                busy = true
                errorText = null
                doneText = null
                scope.launch {
                    try {
                        val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                        api.putConnectorOAuthConfig(
                            card.id,
                            clientId.trim(),
                            clientSecret.trim().takeIf { it.isNotBlank() },
                        )
                        api.createConnector(card.id, card.id)
                        val url = api.startConnectorOAuth(card.id).url
                        if (url.isBlank()) throw ApiException("INVALID_RESPONSE", "服务器没有返回授权地址")
                        runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                        onChanged()
                    } catch (e: Exception) {
                        errorText = (e as? ApiException)?.message ?: "授权启动失败"
                    }
                    busy = false
                }
            }
            InlineError(errorText)
            doneText?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, color = Piko.online, fontSize = 11.5.sp)
            }
            Spacer(Modifier.height(14.dp))
            Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
            Spacer(Modifier.height(10.dp))

            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable { showManualFallback = !showManualFallback }
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    if (showManualFallback) "收起手动完成授权" else "授权后未自动返回？展开粘贴浏览器地址",
                    color = Piko.textMuted,
                    fontSize = 11.5.sp,
                )
            }
            if (showManualFallback) {
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SheetField(
                        value = callbackInput,
                        onValueChange = { callbackInput = it },
                        placeholder = "粘贴授权跳转后的完整地址（含 code 与 state）",
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(8.dp))
                    PikoPillButton("提交", PillStyle.Outline, enabled = !busy && callbackInput.isNotBlank()) {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                                api.completeConnectorOAuth(card.id, callbackInput.trim())
                                doneText = "授权完成"
                                callbackInput = ""
                                onChanged()
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "回调交换失败"
                            }
                            busy = false
                        }
                    }
                }
            }

            if (card.status == "connected" || card.status == "pending") {
                Spacer(Modifier.height(14.dp))
                Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
                Spacer(Modifier.height(14.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("当前账号", color = Piko.textMuted, fontSize = 11.5.sp)
                        Text(
                            card.accountLabel ?: card.id,
                            color = Piko.foreground,
                            fontSize = 12.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    PikoPillButton("断开连接", PillStyle.Destructive, enabled = !busy) {
                        busy = true
                        scope.launch {
                            try {
                                vm.apiClient()?.deleteConnector(card.id)
                                onChanged()
                                onDismiss()
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "断开失败"
                            }
                            busy = false
                        }
                    }
                }
            }
        }
    }
}

/* ============================ mcp servers ============================ */

@Composable
private fun McpRow(
    server: McpServerSummary,
    vm: PikoViewModel,
    onChanged: () -> Unit,
    onEdit: () -> Unit,
) {
    var oauth by remember { mutableStateOf<McpSignInStartResult?>(null) }
    var pastedUrl by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var confirmingDelete by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var doneText by remember { mutableStateOf<String?>(null) }
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    LaunchedEffect(confirmingDelete) {
        if (confirmingDelete) {
            delay(3_000)
            confirmingDelete = false
        }
    }

    val (dot, label) = when {
        !server.available -> Piko.textMuted to "不可用"
        server.authStatus == "authorized" -> Piko.online to "已授权"
        server.authStatus == "auth_required" -> Piko.attention to "待授权"
        else -> Piko.online to "在线"
    }

    PanelCard(icon = Icons.Outlined.Extension, title = server.name, badge = server.transport.uppercase(), right = {
        StatusDot(dot)
        Spacer(Modifier.width(5.dp))
        Text(label, color = dot, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
    }) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            MiniChip("工具 ${server.toolCount}")
            if (server.hasOAuth) MiniChip("OAuth")
        }
        server.url?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (server.url == null && !server.command.isNullOrBlank()) {
            Spacer(Modifier.height(5.dp))
            Text(
                server.command + server.args.orEmpty().joinToString("") { " $it" },
                color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        server.lastErrorCode?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.destructive, fontSize = 11.sp)
        }
        errorText?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.destructive, fontSize = 11.sp)
        }
        doneText?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.online, fontSize = 11.sp)
        }

        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (server.hasOAuth && server.authStatus != "authorized") {
                PikoPillButton(
                    if (busy) "处理中…" else if (oauth == null) "发起授权" else "打开授权页",
                    PillStyle.Primary,
                    enabled = !busy,
                ) {
                    val existing = oauth
                    if (existing != null) {
                        runCatching {
                            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(existing.authorizationUrl)))
                        }
                    } else {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                val api = vm.apiClient()
                                    ?: throw ApiException("OFFLINE", "尚未连接服务器")
                                val result = api.startMcpOAuth(server.name, mode = "web")
                                if (result.kind == "authorized") {
                                    doneText = "已授权 · ${result.toolCount} 个工具"
                                    onChanged()
                                } else {
                                    oauth = result
                                    runCatching {
                                        ctx.startActivity(
                                            Intent(Intent.ACTION_VIEW, Uri.parse(result.authorizationUrl))
                                        )
                                    }
                                }
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "授权启动失败"
                            }
                            busy = false
                        }
                    }
                }
            }
            PikoPillButton("编辑", PillStyle.Outline, enabled = !busy, onClick = onEdit)
            PikoPillButton(
                if (confirmingDelete) "确认移除" else "移除",
                PillStyle.Destructive,
                enabled = !busy,
            ) {
                if (!confirmingDelete) {
                    confirmingDelete = true
                } else {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            vm.apiClient()?.deleteMcpServer(server.name)
                            onChanged()
                        } catch (e: Exception) {
                            errorText = (e as? ApiException)?.message ?: "移除失败"
                        }
                        confirmingDelete = false
                        busy = false
                    }
                }
            }
        }

        oauth?.let {
            Spacer(Modifier.height(8.dp))
            Text(
                "跨网无法自动回调时，粘贴浏览器地址栏中的回调 URL：",
                color = Piko.textMuted,
                fontSize = 11.sp,
            )
            Spacer(Modifier.height(6.dp))
            SheetField(
                value = pastedUrl,
                onValueChange = { pastedUrl = it },
                placeholder = "http://127.0.0.1:…/callback?code=…",
            )
            Spacer(Modifier.height(8.dp))
            PikoPillButton("完成授权", PillStyle.Primary, enabled = !busy && pastedUrl.isNotBlank()) {
                busy = true
                errorText = null
                scope.launch {
                    try {
                        val api = vm.apiClient()
                            ?: throw ApiException("OFFLINE", "尚未连接服务器")
                        val done = api.completeMcpOAuth(server.name, it.state, pastedUrl.trim())
                        doneText = if (done.reconnected) {
                            "授权完成 · ${done.toolCount} 个工具"
                        } else "授权已提交"
                        oauth = null
                        onChanged()
                    } catch (e: Exception) {
                        errorText = (e as? ApiException)?.message ?: "回调交换失败"
                    }
                    busy = false
                }
            }
        }
    }
}

/**
 * Add/edit MCP server sheet — form mode (HTTP vs STDIO transport, dynamic
 * headers, OAuth toggle, dry-run test) or raw JSON import.
 */
@Composable
private fun McpEditorSheet(
    existing: McpServerSummary?,
    vm: PikoViewModel,
    onSaved: (List<McpServerSummary>) -> Unit,
    onDismiss: () -> Unit,
) {
    var mode by rememberSaveable { mutableStateOf(0) } // 0 form / 1 json
    var name by rememberSaveable { mutableStateOf(existing?.name ?: "") }
    var transport by rememberSaveable { mutableStateOf(existing?.transport ?: "http") }
    var url by rememberSaveable { mutableStateOf(existing?.url ?: "") }
    var command by rememberSaveable { mutableStateOf(existing?.command ?: "") }
    var args by rememberSaveable { mutableStateOf(existing?.args?.joinToString(" ") ?: "") }
    var oauthWanted by rememberSaveable { mutableStateOf(existing?.hasOAuth ?: false) }
    var headers by remember {
        mutableStateOf(existing?.headers?.toList() ?: emptyList())
    }
    // Rows whose value the server already holds — blank input means "keep", never resend.
    val keptHeaderKeys = remember { existing?.headers?.keys ?: emptySet() }
    var json by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val isStdio = transport == "stdio"

    fun buildRequest(): McpServerUpsertRequest {
        // Blank-value rows are dropped entirely — a previously saved header shows
        // "已保存" as placeholder and is never resent (masked or otherwise).
        val hdrs = headers
            .map { it.first.trim() to it.second }
            .filter { it.first.isNotBlank() && it.second.isNotBlank() }
            .toMap()
            .ifEmpty { null }
        return McpServerUpsertRequest(
            name = name.trim(),
            transport = if (isStdio) "stdio" else "http",
            url = if (isStdio) null else url.trim().takeIf { it.isNotBlank() },
            command = if (isStdio) command.trim().takeIf { it.isNotBlank() } else null,
            args = if (isStdio) {
                args.split(Regex("\\s+")).filter { it.isNotBlank() }.ifEmpty { null }
            } else null,
            headers = if (isStdio) null else hdrs,
            oauth = oauthWanted,
        )
    }

    PikoBottomSheet(onDismissRequest = onDismiss) {
        SheetScroll {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.Extension, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text(
                    if (existing == null) "添加 MCP 服务" else "编辑 ${existing.name}",
                    color = Piko.foreground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Spacer(Modifier.height(14.dp))
            SegmentedCapsule(
                options = listOf("表单配置", "JSON 粘贴导入"),
                selected = mode,
                onSelect = { mode = it },
            )
            Spacer(Modifier.height(14.dp))

            if (mode == 1) {
                SheetField(
                    value = json,
                    onValueChange = { json = it },
                    placeholder = "{\"mcpServers\": { \"name\": { \"url\": \"https://…\" } } }",
                    minLines = 8,
                )
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PikoPillButton("粘贴", PillStyle.Outline) {
                        json = runCatching { clipboard.getText()?.text }.getOrNull().orEmpty()
                    }
                    Spacer(Modifier.weight(1f))
                    PikoPillButton(if (busy) "导入中…" else "保存并生效", PillStyle.Primary, enabled = !busy && json.isNotBlank()) {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                                val resp = api.importMcpServers(json)
                                onSaved(resp.items)
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "导入失败"
                            }
                            busy = false
                        }
                    }
                }
                InlineError(errorText)
                return@SheetScroll
            }

            SheetLabel("服务名称")
            Spacer(Modifier.height(6.dp))
            SheetField(
                value = name,
                onValueChange = { name = it },
                placeholder = "my-mcp-server",
                readOnly = existing != null,
            )
            Spacer(Modifier.height(12.dp))

            SheetLabel("传输协议")
            Spacer(Modifier.height(6.dp))
            SegmentedCapsule(
                options = listOf("HTTP 远程端点", "STDIO 本地命令"),
                selected = if (isStdio) 1 else 0,
                onSelect = { transport = if (it == 1) "stdio" else "http" },
            )
            Spacer(Modifier.height(12.dp))

            if (isStdio) {
                SheetLabel("命令")
                Spacer(Modifier.height(6.dp))
                SheetField(value = command, onValueChange = { command = it }, placeholder = "npx")
                Spacer(Modifier.height(12.dp))
                SheetLabel("参数")
                Spacer(Modifier.height(6.dp))
                SheetField(value = args, onValueChange = { args = it }, placeholder = "-y @scope/server")
                Spacer(Modifier.height(12.dp))
            } else {
                SheetLabel("服务端点 URL")
                Spacer(Modifier.height(6.dp))
                SheetField(value = url, onValueChange = { url = it }, placeholder = "https://mcp.example.com/sse")
                Spacer(Modifier.height(12.dp))

                SheetLabel("Headers（可选）")
                Spacer(Modifier.height(6.dp))
                headers.forEachIndexed { idx, pair ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        SheetField(
                            value = pair.first,
                            onValueChange = { v -> headers = headers.toMutableList().apply { set(idx, v to pair.second) } },
                            placeholder = "Header 名",
                            modifier = Modifier.weight(1f),
                        )
                        Spacer(Modifier.width(6.dp))
                        SheetField(
                            value = pair.second,
                            onValueChange = { v -> headers = headers.toMutableList().apply { set(idx, pair.first to v) } },
                            placeholder = if (keptHeaderKeys.contains(pair.first)) "已保存，留空不变" else "值",
                            password = true,
                            modifier = Modifier.weight(1.3f),
                        )
                        Spacer(Modifier.width(6.dp))
                        PikoPillButton("×", PillStyle.Ghost) {
                            headers = headers.toMutableList().apply { removeAt(idx) }
                        }
                    }
                    Spacer(Modifier.height(6.dp))
                }
                PikoPillButton("+ 添加", PillStyle.Outline) {
                    headers = headers + ("" to "")
                }
                Spacer(Modifier.height(12.dp))
            }

            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("OAuth 两步授权", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    Text(
                        "服务端点需要先经浏览器完成授权",
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                    )
                }
                SheetSwitch(checked = oauthWanted, onToggle = { oauthWanted = !oauthWanted })
            }
            Spacer(Modifier.height(14.dp))
            Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
            Spacer(Modifier.height(14.dp))

            val formValid = name.isNotBlank() && if (isStdio) command.isNotBlank() else url.isNotBlank()
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton(if (testing) "测试中…" else "测试连通", PillStyle.Outline, enabled = formValid && !busy && !testing) {
                    testing = true
                    testResult = null
                    errorText = null
                    scope.launch {
                        try {
                            val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            val r = api.testMcpServer(buildRequest())
                            testOk = r.ok
                            testResult = if (r.ok) {
                                "连通正常 · ${r.toolCount?.let { "$it 个工具 · " } ?: ""}${r.latencyMs}ms"
                            } else r.message ?: "连通测试失败"
                        } catch (e: Exception) {
                            testOk = false
                            testResult = (e as? ApiException)?.message ?: "连通测试失败"
                        }
                        testing = false
                    }
                }
                Spacer(Modifier.weight(1f))
                PikoPillButton(if (busy) "保存中…" else "保存并生效", PillStyle.Primary, enabled = formValid && !busy) {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            val req = buildRequest()
                            val resp = if (existing == null) api.createMcpServer(req)
                            else api.updateMcpServer(existing.name, req)
                            onSaved(resp.items)
                        } catch (e: Exception) {
                            errorText = (e as? ApiException)?.message ?: "保存失败"
                        }
                        busy = false
                    }
                }
            }
            testResult?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, color = if (testOk) Piko.online else Piko.destructive, fontSize = 11.5.sp)
            }
            InlineError(errorText)
        }
    }
}

/* ============================ skills ============================ */

@Composable
private fun SkillCard(
    skill: SkillItem,
    vm: PikoViewModel,
    onChanged: () -> Unit,
    onView: () -> Unit,
) {
    var busy by remember { mutableStateOf(false) }
    var confirmingDelete by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(confirmingDelete) {
        if (confirmingDelete) {
            delay(3_000)
            confirmingDelete = false
        }
    }

    val attachments = skill.files.count { it != "SKILL.md" }

    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(Piko.online)
                Spacer(Modifier.width(8.dp))
                Text(
                    skill.name,
                    color = Piko.foreground,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                PikoPillButton("查看", PillStyle.Outline, onClick = onView)
            }
            if (skill.description.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    skill.description,
                    color = Piko.textMuted,
                    fontSize = 12.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(10.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                MiniChip("SKILL.md")
                if (attachments > 0) {
                    Spacer(Modifier.width(6.dp))
                    MiniChip("附件 $attachments")
                }
                skill.updatedAt?.let {
                    Spacer(Modifier.width(6.dp))
                    MiniChip(Format.isoShort(it))
                }
                Spacer(Modifier.weight(1f))
                PikoPillButton(
                    if (confirmingDelete) "确认移除" else "移除",
                    PillStyle.Destructive,
                    enabled = !busy,
                ) {
                    if (!confirmingDelete) {
                        confirmingDelete = true
                    } else {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                vm.apiClient()?.deleteSkill(skill.name)
                                onChanged()
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "移除失败"
                            }
                            confirmingDelete = false
                            busy = false
                        }
                    }
                }
            }
            errorText?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, color = Piko.destructive, fontSize = 11.sp)
            }
        }
    }
}

@Composable
private fun SkillDetailSheet(name: String, vm: PikoViewModel, onDismiss: () -> Unit) {
    var detail by remember { mutableStateOf<SkillDetailResponse?>(null) }
    var errorText by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(name) {
        val api = vm.apiClient() ?: return@LaunchedEffect
        try {
            detail = api.getSkill(name)
        } catch (e: Exception) {
            errorText = (e as? ApiException)?.message ?: "加载失败"
        }
    }

    PikoBottomSheet(onDismissRequest = onDismiss) {
        SheetScroll {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(Piko.online)
                Spacer(Modifier.width(8.dp))
                Text(
                    name,
                    color = Piko.foreground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            detail?.description?.takeIf { it.isNotBlank() }?.let {
                Spacer(Modifier.height(4.dp))
                Text(it, color = Piko.textMuted, fontSize = 12.sp)
            }
            Spacer(Modifier.height(14.dp))
            Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
            Spacer(Modifier.height(14.dp))
            when {
                detail != null -> MarkdownView(detail?.body.orEmpty())
                errorText != null -> Text(errorText.orEmpty(), color = Piko.destructive, fontSize = 12.sp)
                else -> Text("加载中…", color = Piko.textMuted, fontSize = 12.sp)
            }
        }
    }
}

/* ============================ secrets vault ============================ */

@Composable
private fun SecretRow(secret: SavedSecretMetadata, vm: PikoViewModel, onChanged: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    PanelCard(icon = Icons.Outlined.Key, title = secret.purpose.ifBlank { secret.id }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                if (secret.targetDomains.isNotEmpty()) {
                    Text(
                        secret.targetDomains.joinToString("  "),
                        color = Piko.textSecondary,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    "字段 ${secret.fieldKeys.joinToString("、").ifBlank { "—" }} · 更新于 ${Format.isoShort(secret.lastUsedAt ?: secret.createdAt)}",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
            }
            PikoPillButton("删除", PillStyle.Destructive, enabled = !busy) {
                busy = true
                scope.launch {
                    try {
                        vm.apiClient()?.revokeSecret(secret.id)
                        onChanged()
                    } catch (ignored: Exception) {}
                    busy = false
                }
            }
        }
    }
}

/** Local copy of the settings switch — 36×20dp track, 16dp thumb. */
@Composable
private fun SheetSwitch(checked: Boolean, onToggle: () -> Unit) {
    Box(
        Modifier
            .size(width = 36.dp, height = 20.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(if (checked) Piko.primary else Piko.border)
            .clickable(onClick = onToggle)
            .padding(2.dp),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Box(
            Modifier
                .size(16.dp)
                .clip(CircleShape)
                .background(if (checked) Piko.primaryForeground else Piko.card),
        )
    }
}
