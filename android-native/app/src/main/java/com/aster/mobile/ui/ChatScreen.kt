package com.aster.mobile.ui

import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.OpenInFull
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarOutline
import androidx.compose.material.icons.outlined.ThumbDownOffAlt
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApprovalRequestView
import com.aster.mobile.net.BrowserHandoffView
import com.aster.mobile.net.BrowserStatusSnapshot
import com.aster.mobile.net.LiveStreamSnapshot
import com.aster.mobile.net.LiveStreamToolSlot
import com.aster.mobile.net.EVAL_BAD_CASE_TAGS
import com.aster.mobile.net.PikoSseClient
import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.SecretInjectionRequestView
import com.aster.mobile.state.ChatItem
import com.aster.mobile.state.Conversation
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.markdown.MarkdownBlocks
import com.aster.mobile.ui.theme.Piko

private const val COMPOSER_PLACEHOLDER = "给 Piko 发消息，或输入 $ 呼出命令…"
private const val NOTIFICATION_BANNER_COPY = "开启系统提醒，不错过后台审批或定时通知"

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ChatScreen(
    vm: PikoViewModel,
    ui: PikoViewModel.UiState,
    onRequestNotifications: () -> Unit = {},
    onBrowserFullScreenChange: (Boolean) -> Unit = {},
) {
    var showBrowserSheet by remember { mutableStateOf(false) }
    var showModelSheet by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val focusManager = LocalFocusManager.current
    val imeVisible = WindowInsets.isImeVisible

    val browserActive = ui.browser?.let { it.running != false && it.connected } == true
    val pendingHandoff = ui.handoff?.takeIf { it.status == "pending" }
    // The handoff card embeds a live interactive stage, so the frame stream must
    // stay up while a handoff is pending — even before the first status poll.
    val shouldStreamBrowser = browserActive || pendingHandoff != null
    LaunchedEffect(shouldStreamBrowser) {
        if (shouldStreamBrowser) vm.browserStream.start() else vm.browserStream.stop()
    }
    // The browser window is an in-window overlay (not a Dialog sheet) so it can
    // ride the scaffold's imePadding; while it's open the nav bar hides.
    val browserOverlayVisible = showBrowserSheet && (browserActive || pendingHandoff != null)
    LaunchedEffect(browserOverlayVisible) { onBrowserFullScreenChange(browserOverlayVisible) }
    DisposableEffect(Unit) {
        onDispose {
            vm.browserStream.stop()
            onBrowserFullScreenChange(false)
        }
    }

    val grouped = remember(ui.messages) {
        Conversation.groupMessagesWithTrailingTools(ui.messages)
            .filter { it.message.toolName == null }
    }
    // 助手回复 → 就近用户输入，供评测捕获的 userInput 快照。
    val promptByAssistantId = remember(ui.messages) {
        Conversation.assistantPrompts(ui.messages)
    }

    // Follow the stream: stay pinned to bottom when new content or thinking state arrives.
    LaunchedEffect(
        grouped.size,
        grouped.lastOrNull()?.message?.id,
        ui.live != null,
        ui.live?.text?.length,
        ui.live?.thinking?.length,
    ) {
        if (grouped.isNotEmpty() || ui.live != null) {
            listState.scrollToItem(grouped.size + 2)
        }
    }

    val companionMode = when {
        ui.approvals.isNotEmpty() || ui.handoff != null -> PikoLogoMode.Approval
        ui.live?.running == true && ui.live.tools.size > 1 -> PikoLogoMode.Busy
        ui.live?.running == true -> PikoLogoMode.Thinking
        else -> PikoLogoMode.Idle
    }

    // imePadding lives on the PikoRoot Scaffold so the composer stays flush with
    // the keyboard without double-counting the bottom navigation bar.
    Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().background(Piko.stage)) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                // While a handoff is pending the inline HandoffCard alone owns
                // the browser surface — no duplicated strip + 交回 button on top.
                val dockedBrowser = ui.browser?.takeIf {
                    shouldShowDockedBrowserStrip(browserActive, pendingHandoff != null)
                }
                val showDockedStrip = dockedBrowser != null
                Column(Modifier.fillMaxSize()) {
                    if (dockedBrowser != null) {
                        Spacer(Modifier.height(52.dp))
                        BrowserDockedStrip(
                            vm = vm,
                            status = dockedBrowser,
                            pendingHandoff = pendingHandoff,
                            onExpand = { showBrowserSheet = true },
                        )
                    }
                    Box(Modifier.weight(1f).fillMaxWidth()) {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(
                                start = 12.dp,
                                end = 12.dp,
                                top = if (showDockedStrip) 10.dp else 56.dp,
                                bottom = 10.dp,
                            ),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (ui.hasMore) {
                                item(key = "load-more") {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                                        TextButton(onClick = { vm.loadOlder() }) {
                                            Text("加载更早", color = Piko.textMuted, fontSize = 12.sp)
                                        }
                                    }
                                }
                            }
                            items(grouped, key = { it.message.id }) { entry ->
                                MessageRow(entry, vm, promptByAssistantId[entry.message.id])
                            }
                            val live = ui.live
                                ?: if (ui.activeStatus == "running") LiveStreamSnapshot(running = true) else null
                            if (Conversation.hasVisibleLive(live) && live != null) {
                                item(key = "live") {
                                    LiveStreamCard(live, activeModelLabel = ui.models?.current?.label)
                                }
                            }
                        }
                        if (ui.messages.isEmpty() && ui.live == null) {
                            WelcomeHint(Modifier.align(Alignment.Center))
                        }
                    }
                }

                ChatHeader(
                    ui = ui,
                    companionMode = companionMode,
                )
            }

            CapsuleSlot(
                vm,
                ui,
                compactHandoff = imeVisible,
                onExpandBrowser = { showBrowserSheet = true },
            )

            if (!ui.notificationsGranted && !ui.notifBannerDismissed) {
                NotificationPromptBanner(
                    onEnable = onRequestNotifications,
                    onDismiss = { vm.dismissNotificationBanner() },
                )
            }

            val docPicker = rememberLauncherForActivityResult(
                contract = ActivityResultContracts.OpenMultipleDocuments(),
            ) { uris ->
                uris.forEach { uri -> vm.uploadAttachment(uri) }
            }

            Composer(
                ui = ui,
                onSend = { text ->
                    vm.send(text)
                    focusManager.clearFocus()
                },
                onStop = { vm.abortActive() },
                onModelClick = { showModelSheet = true },
                onAttachClick = { docPicker.launch(arrayOf("*/*")) },
                onPasteImageUri = { uri -> vm.uploadAttachment(uri) },
                onRemoveAttachment = { localId -> vm.removePendingAttachment(localId) },
            )
        }

        val browserSnapshot = ui.browser
        if (browserOverlayVisible) {
            BrowserWindowSheet(
                vm = vm,
                status = browserSnapshot ?: BrowserStatusSnapshot(
                    connected = true,
                    mode = "awaiting_human",
                    url = pendingHandoff?.url.orEmpty(),
                ),
                pendingHandoff = pendingHandoff,
                onClose = { showBrowserSheet = false },
            )
        }
    }
    if (showModelSheet) {
        ModelSheet(ui, onSelect = { vm.selectModel(it) }, onPrimary = { vm.selectPrimaryModel() }, onClose = { showModelSheet = false })
    }
}

/* ============================ floating header ============================ */

/**
 * Transparent centered floating Piko capsule:
 * no full-width backdrop and no right-side button so chat bubbles flow openly
 * through the space on both sides of the capsule.
 */
@Composable
private fun ChatHeader(
    ui: PikoViewModel.UiState,
    companionMode: PikoLogoMode,
) {
    val sseOpen = ui.sseState == PikoSseClient.State.OPEN
    val statusLabel = when {
        companionMode == PikoLogoMode.Approval -> "待审批"
        !sseOpen -> "离线"
        companionMode == PikoLogoMode.Busy -> "并行中"
        companionMode == PikoLogoMode.Thinking -> "思考中"
        else -> "在线"
    }

    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = Piko.card.copy(alpha = 0.78f),
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border.copy(alpha = 0.75f)),
            modifier = Modifier.semantics { contentDescription = "Piko · $statusLabel" },
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
            ) {
                PikoLogo(Modifier.size(22.dp), mode = companionMode)
                Spacer(Modifier.width(8.dp))
                Text(
                    "Piko",
                    color = Piko.foreground,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
    }
}

/** 7dp status dot; pulses while connecting/working like `animate-pulse`. */
@Composable
private fun PulsingDot(color: Color, pulsing: Boolean, size: androidx.compose.ui.unit.Dp = 7.dp) {
    val animated by rememberInfiniteTransition(label = "dot").animateFloat(
        initialValue = 0.35f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(700), RepeatMode.Reverse),
        label = "dotAlpha",
    )
    val alpha = if (pulsing) animated else 1f
    Box(Modifier.size(size).clip(CircleShape).background(color.copy(alpha = alpha)))
}

/** Empty-conversation welcome: brand logo + a nudge, mirroring the web empty state. */
@Composable
private fun WelcomeHint(modifier: Modifier = Modifier) {
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        Surface(
            shape = CircleShape,
            color = Piko.card,
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
            modifier = Modifier.size(76.dp),
        ) {
            PikoLogo(Modifier.padding(14.dp))
        }
        Spacer(Modifier.height(14.dp))
        Text("向 Piko 发条消息开始", color = Piko.textSecondary, fontSize = 14.sp)
        Spacer(Modifier.height(4.dp))
        Text("回复、工具调用与审批都实时同步", color = Piko.textMuted, fontSize = 12.sp)
    }
}

/* ============================ messages ============================ */

@Composable
private fun MessageRow(entry: Conversation.GroupedEntry, vm: PikoViewModel, promptText: String?) {
    val item = entry.message
    when {
        item.toolName != null -> Unit
        item.role == "user" -> UserBubble(item, vm)
        item.role == "system" -> SystemCard(item)
        else -> AssistantCard(item, vm, promptText)
    }
}

@Composable
private fun UserBubble(item: ChatItem, vm: PikoViewModel) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        if (item.attachments.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .padding(bottom = if (item.text.isNotBlank()) 6.dp else 0.dp)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                item.attachments.forEach { att ->
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = Piko.card,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        ) {
                            Icon(
                                if (att.kind == "image") Icons.Outlined.Image else Icons.Outlined.Description,
                                contentDescription = null,
                                tint = Piko.textSecondary,
                                modifier = Modifier.size(14.dp),
                            )
                            Spacer(Modifier.width(5.dp))
                            Text(
                                att.name,
                                color = Piko.foreground,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.widthIn(max = 160.dp),
                            )
                        }
                    }
                }
            }
        }
        if (item.text.isNotBlank()) {
            Surface(
                shape = RoundedCornerShape(20.dp),
                color = Piko.bubbleUser,
                modifier = Modifier.widthIn(max = 300.dp),
            ) {
                Text(
                    item.text,
                    color = Piko.bubbleUserForeground,
                    fontSize = 14.5.sp,
                    lineHeight = 24.sp,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                )
            }
        }
        Row(
            Modifier.padding(top = 4.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (item.steer) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.chip,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                ) {
                    Text(
                        "插话 · 本轮",
                        color = Piko.foreground,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                Spacer(Modifier.width(6.dp))
            }
            when (item.status) {
                "sending" -> Text("发送中", color = Piko.textMuted, fontSize = 11.sp)
                "queued" -> Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Outlined.Schedule, null, tint = Piko.textMuted, modifier = Modifier.size(12.dp))
                    Text(" 排队中", color = Piko.textMuted, fontSize = 11.sp)
                }
                "aborted" -> Text("已停止", color = Piko.textMuted, fontSize = 11.sp)
            }
            val time = Conversation.formatTime(item.createdAt)
            if (time.isNotEmpty()) {
                if (item.status == "sending" || item.status == "queued" || item.status == "aborted") {
                    Spacer(Modifier.width(6.dp))
                }
                Text(time, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
            }
        }
        if (item.status == "failed") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.destructive.copy(alpha = 0.1f),
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.destructive.copy(alpha = 0.3f)),
                ) {
                    Text(
                        item.errorCode ?: "发送失败",
                        color = Piko.destructive,
                        fontSize = 11.sp,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
                TextButton(onClick = { vm.retry(item) }) {
                    Text("重试", color = Piko.textSecondary, fontSize = 12.sp)
                }
            }
        }
    }
}

@Composable
private fun SystemCard(item: ChatItem) {
    val (sourceLabel, sourceIcon) = when (item.hostSource) {
        "routine" -> "定时任务" to Icons.Outlined.Schedule
        "watch" -> "监控动态" to Icons.Outlined.Notifications
        else -> "自动提醒" to Icons.Outlined.Notifications
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp)) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = Piko.card,
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
            ) {
                Icon(sourceIcon, null, tint = Piko.textSecondary, modifier = Modifier.size(12.dp))
                Spacer(Modifier.width(4.dp))
                Text(sourceLabel, color = Piko.textSecondary, fontSize = 11.sp, fontWeight = FontWeight.Medium)
            }
        }
        Spacer(Modifier.height(10.dp))
        MarkdownView(item.text)
        val time = Conversation.formatTime(item.createdAt)
        if (time.isNotEmpty()) {
            Text(
                time,
                color = Piko.textMuted,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
    }
}

@Composable
private fun AssistantCard(
    item: ChatItem,
    vm: PikoViewModel,
    promptText: String?,
) {
    var goldenDone by remember(item.id) { mutableStateOf(false) }
    var badDone by remember(item.id) { mutableStateOf(false) }
    var showBadSheet by remember { mutableStateOf(false) }
    val captureMessageId = Conversation.serverMessageId(item.id)

    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp)) {
        if (item.text.isNotBlank()) {
            MarkdownView(item.text)
        } else {
            Text("（无文本内容）", color = Piko.textSecondary, fontSize = 13.sp)
        }
        if (item.status == "aborted") {
            Spacer(Modifier.height(8.dp))
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = Piko.card,
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
            ) {
                Text(
                    "已停止",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 2.dp),
                )
            }
        }
        if (item.status == "failed") {
            Spacer(Modifier.height(8.dp))
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Piko.destructive.copy(alpha = 0.1f),
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.destructive.copy(alpha = 0.3f)),
            ) {
                Text(
                    "回复失败 ${item.errorCode ?: ""}".trim(),
                    color = Piko.destructive,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }
        }

        // Meta line under the reply.
        Column(Modifier.padding(top = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                item.modelLabel?.let {
                    Text(
                        it,
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 200.dp),
                    )
                    Text(" · ", color = Piko.border, fontSize = 11.sp)
                }
                Text(
                    Conversation.formatTime(item.createdAt),
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                )
                if (item.status == "complete") {
                    Spacer(Modifier.width(8.dp))
                    Icon(
                        if (goldenDone) Icons.Outlined.Star else Icons.Outlined.StarOutline,
                        contentDescription = "收入 Golden",
                        tint = if (goldenDone) Piko.foreground else Piko.textMuted,
                        modifier = Modifier
                            .size(20.dp)
                            .clip(CircleShape)
                            .clickable {
                                goldenDone = true
                                vm.captureEval(
                                    verdict = "good",
                                    tags = listOf("great_answer"),
                                    messageId = captureMessageId,
                                    userInput = promptText,
                                    assistantOutput = item.text,
                                )
                            }
                            .padding(2.dp),
                    )
                    if (goldenDone) {
                        Text("已收 Golden", color = Piko.textMuted, fontSize = 10.sp)
                    }
                    Spacer(Modifier.width(2.dp))
                    Icon(
                        Icons.Outlined.ThumbDownOffAlt,
                        contentDescription = "标记 Bad Case",
                        tint = if (badDone) Piko.foreground else Piko.textMuted,
                        modifier = Modifier
                            .size(20.dp)
                            .clip(CircleShape)
                            .clickable { showBadSheet = true }
                            .padding(2.dp),
                    )
                }
            }
        }
    }

    if (showBadSheet) {
        BadCaseSheet(
            onDismiss = { showBadSheet = false },
            onSave = { tags, note ->
                vm.captureEval(
                    verdict = "bad",
                    tags = tags,
                    note = note,
                    messageId = captureMessageId,
                    userInput = promptText,
                    assistantOutput = item.text,
                )
                badDone = true
                showBadSheet = false
            },
        )
    }
}

/**
 * 👎 Bad Case 标记底页：与 web 端同一组 8 个简短标签 chip + 可选一行备注 + 保存。
 * 单色、无说教文案，保存即关页。
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BadCaseSheet(
    onDismiss: () -> Unit,
    onSave: (tags: List<String>, note: String) -> Unit,
) {
    var selected by remember { mutableStateOf(setOf<String>()) }
    var note by remember { mutableStateOf("") }

    PikoBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Text("标记 Bad Case", color = Piko.foreground, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(12.dp))
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                EVAL_BAD_CASE_TAGS.forEach { (id, label) ->
                    val active = selected.contains(id)
                    Surface(
                        onClick = {
                            selected = if (active) selected - id else selected + id
                        },
                        shape = RoundedCornerShape(999.dp),
                        color = if (active) Piko.primary else Piko.chip,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                    ) {
                        Text(
                            label,
                            color = if (active) Piko.primaryForeground else Piko.textSecondary,
                            fontSize = 11.5.sp,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
            OutlinedTextField(
                value = note,
                onValueChange = { note = it },
                placeholder = {
                    Text("一句话描述哪里不对（可选）", color = Piko.textMuted, fontSize = 12.sp)
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                textStyle = TextStyle(color = Piko.foreground, fontSize = 13.sp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = Piko.composer,
                    unfocusedContainerColor = Piko.composer,
                    focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
                    unfocusedBorderColor = Piko.border,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(12.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                PikoPillButton("取消", PillStyle.Ghost, onClick = onDismiss)
                Spacer(Modifier.width(8.dp))
                PikoPillButton("保存", PillStyle.Primary) {
                    onSave(selected.toList(), note)
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

/* ============================ live stream ============================ */

/**
 * Live streaming reply card — 1:1 port of LiveStreamCard.tsx (方案 A 极简折叠流):
 * thinking strip (collapsed one-line preview), streaming markdown with a blinking
 * caret, meta line, and a single expandable live tool capsule.
 */
@Composable
private fun LiveStreamCard(live: LiveStreamSnapshot, activeModelLabel: String?) {
    var thinkingOpen by remember { mutableStateOf(false) }
    var liveToolsExpanded by remember { mutableStateOf(false) }
    val hasText = live.text.isNotBlank()
    val hasThinking = live.thinking.isNotBlank()
    val isActivelyThinking = live.running && !hasText && !live.compacting
    val thinkingPreview = remember(live.thinking) {
        live.thinking.lines().map { it.trim() }.filter { it.isNotEmpty() }.lastOrNull() ?: ""
    }
    val modelLabel = live.model ?: activeModelLabel
    val statusLabel = when {
        live.compacting -> "整理上下文"
        live.tools.any { it.status == "sleeping" } -> "等待审批"
        live.running -> "生成中"
        else -> "同步中"
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp)) {
        if (live.compacting) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .border(1.dp, Piko.hairline, RoundedCornerShape(12.dp))
                    .background(Piko.inset)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                SpinnerDot()
                Spacer(Modifier.width(8.dp))
                Text("正在整理上下文，即将继续回复…", color = Piko.textSecondary, fontSize = 12.sp)
            }
            Spacer(Modifier.height(10.dp))
        }

        if (hasThinking || isActivelyThinking) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .border(1.dp, Piko.hairline, RoundedCornerShape(12.dp))
                    .background(Piko.inset)
                    .clickable(enabled = hasThinking) { thinkingOpen = !thinkingOpen }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (isActivelyThinking) {
                        SpinnerDot()
                    } else {
                        Box(Modifier.size(6.dp).clip(CircleShape).background(Piko.textMuted))
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(
                        if (isActivelyThinking) "思考中" else "已思考",
                        color = Piko.foreground,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    if (!thinkingOpen && thinkingPreview.isNotEmpty()) {
                        Spacer(Modifier.width(8.dp))
                        Text(
                            thinkingPreview,
                            color = Piko.textMuted,
                            fontSize = 11.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                    if (hasThinking) {
                        Icon(
                            if (thinkingOpen) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                            null,
                            tint = Piko.textMuted,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
                if (thinkingOpen && hasThinking) {
                    Text(
                        live.thinking,
                        color = Piko.textSecondary,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 8.dp)
                            .heightIn(max = 224.dp)
                            .verticalScroll(rememberScrollState()),
                    )
                }
            }
            if (hasText) Spacer(Modifier.height(12.dp))
        }

        if (hasText) {
            // Commit-frontier rendering: closed blocks parse once, tail streams raw.
            val frontier = remember(live.text) { MarkdownBlocks.splitFrontier(live.text) }
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                frontier.committed.forEach { raw ->
                    MarkdownBlocks.parseBlocks(raw).forEach { block ->
                        MarkdownBlockView(block)
                    }
                }
                if (frontier.tail.isNotBlank()) {
                    MarkdownText(frontier.tail)
                }
            }
            if (live.running) {
                StreamCursor()
            }
        }

        // Meta line + single expandable live tool capsule under the reply.
        Column(Modifier.padding(top = 8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                modelLabel?.let {
                    Text(
                        it,
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 200.dp),
                    )
                    Text(" · ", color = Piko.border, fontSize = 11.sp)
                }
                Text(statusLabel, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
            }
            if (live.tools.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                LiveToolGroupCapsule(live.tools, liveToolsExpanded, onToggle = { liveToolsExpanded = !liveToolsExpanded })
            }
        }
    }
}

/** `piko-stream-cursor`: 2dp blinking caret appended to streaming text. */
@Composable
private fun StreamCursor() {
    val alpha by rememberInfiniteTransition(label = "cursor").animateFloat(
        initialValue = 0.95f,
        targetValue = 0.15f,
        animationSpec = infiniteRepeatable(tween(500, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "cursorAlpha",
    )
    Box(
        Modifier
            .padding(top = 2.dp)
            .size(width = 2.dp, height = 14.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(Piko.foreground.copy(alpha = 0.85f * alpha))
    )
}

/** Small pulsing dot used as a lightweight spinner substitute. */
@Composable
private fun SpinnerDot() {
    PulsingDot(color = Piko.foreground.copy(alpha = 0.8f), pulsing = true, size = 6.dp)
}

/** Live tool capsule — port of `LiveToolGroupCapsule` (LiveStreamCard.tsx). */
@Composable
private fun LiveToolGroupCapsule(
    tools: List<LiveStreamToolSlot>,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    if (tools.isEmpty()) return
    val hasSleeping = tools.any { it.status == "sleeping" }
    val doneCount = tools.count { it.status == "done" }
    val allDone = doneCount == tools.size
    val single = tools.singleOrNull()
    val activeSlot = tools.firstOrNull { it.status == "sleeping" }
        ?: tools.firstOrNull { it.status == "running" }
        ?: tools.firstOrNull { it.status != "done" }
        ?: tools.last()

    val titleLabel = single?.name
        ?: if (allDone) "已调用 ${tools.size} 个工具" else "调用工具 · ${tools.size} 项"
    val statusLabel = when {
        hasSleeping -> "待审批"
        allDone -> if (single != null) "完成" else "全部完成"
        single != null -> when (activeSlot.status) {
            "waiting" -> "等待中"
            "pending" -> "排队中"
            else -> "运行中"
        }
        else -> "已完成 $doneCount/${tools.size}"
    }
    val chevron by animateFloatAsState(if (expanded) 180f else 0f, label = "chev")

    Column {
        Surface(
            onClick = onToggle,
            shape = RoundedCornerShape(999.dp),
            color = when {
                hasSleeping -> Piko.attentionBg
                allDone -> Piko.card.copy(alpha = 0.85f)
                else -> Piko.card
            },
            border = androidx.compose.foundation.BorderStroke(
                1.dp,
                if (hasSleeping) Piko.attentionBorder else Piko.border,
            ),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            ) {
                if (allDone) {
                    Icon(Icons.Outlined.Build, null, tint = Piko.textMuted, modifier = Modifier.size(12.dp))
                } else {
                    PulsingDot(
                        color = if (hasSleeping) Piko.attention else Piko.foreground.copy(alpha = 0.8f),
                        pulsing = true,
                        size = 6.dp,
                    )
                }
                Spacer(Modifier.width(6.dp))
                Text(
                    titleLabel,
                    color = when {
                        hasSleeping -> Piko.attention
                        allDone -> Piko.textSecondary
                        else -> Piko.foreground
                    },
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                    fontFamily = if (single != null) FontFamily.Monospace else FontFamily.Default,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = if (single != null) Modifier.widthIn(max = 220.dp) else Modifier,
                )
                Text(" · ", color = Piko.border, fontSize = 11.sp)
                Text(
                    statusLabel,
                    color = if (hasSleeping) Piko.attention else Piko.textMuted,
                    fontSize = 11.sp,
                )
                Icon(
                    Icons.Outlined.ExpandMore,
                    null,
                    tint = Piko.textMuted,
                    modifier = Modifier.size(12.dp).rotate(chevron),
                )
            }
        }

        AnimatedVisibility(expanded) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Piko.card.copy(alpha = 0.85f),
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            ) {
                Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    tools.forEach { slot -> LiveToolPill(slot) }
                }
            }
        }
    }
}

@Composable
private fun LiveToolPill(slot: LiveStreamToolSlot) {
    val isSleeping = slot.status == "sleeping"
    val isDone = slot.status == "done"
    val statusLabel = when (slot.status) {
        "done" -> "完成"
        "sleeping" -> "待审批"
        "waiting" -> "等待中"
        "pending" -> "排队中"
        else -> "运行中"
    }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .border(
                1.dp,
                when {
                    isSleeping -> Piko.attentionBorder
                    isDone -> Piko.hairline.copy(alpha = 0.8f)
                    else -> Piko.border
                },
                RoundedCornerShape(8.dp),
            )
            .background(
                when {
                    isSleeping -> Piko.attentionBg
                    isDone -> Piko.stage.copy(alpha = 0.7f)
                    else -> Piko.stage
                }
            )
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        if (isDone) {
            Icon(Icons.Outlined.Check, null, tint = Piko.textSecondary, modifier = Modifier.size(12.dp))
        } else {
            PulsingDot(
                color = if (isSleeping) Piko.attention else Piko.foreground.copy(alpha = 0.8f),
                pulsing = true,
                size = 6.dp,
            )
        }
        Spacer(Modifier.width(6.dp))
        Text(
            slot.name,
            color = if (isDone) Piko.textMuted else Piko.foreground,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            statusLabel,
            color = if (isSleeping) Piko.attention else Piko.textMuted,
            fontSize = 10.5.sp,
        )
    }
}

/* ============================ capsule slot ============================ */

/** Pills above the composer: reconnect state, approvals, secrets, handoff, queue. */
@Composable
private fun CapsuleSlot(
    vm: PikoViewModel,
    ui: PikoViewModel.UiState,
    compactHandoff: Boolean = false,
    onExpandBrowser: () -> Unit = {},
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        AnimatedVisibility(ui.sseState != PikoSseClient.State.OPEN && ui.connection == PikoViewModel.ConnectionState.CONNECTED) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = Piko.attentionBg,
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.attentionBorder),
            ) {
                Text(
                    "连接中断，正在重连…",
                    color = Piko.attention,
                    fontSize = 11.5.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
        ui.approvals.firstOrNull()?.let { approval ->
            Spacer(Modifier.height(6.dp))
            ApprovalCapsule(approval, vm)
        }
        ui.pendingSecrets.firstOrNull()?.let { req ->
            Spacer(Modifier.height(6.dp))
            SecretCapsule(req, vm)
        }
        ui.handoff?.takeIf { it.status == "pending" }?.let { handoff ->
            Spacer(Modifier.height(6.dp))
            HandoffCard(handoff, vm, compact = compactHandoff, onExpandBrowser = onExpandBrowser)
        }
        ui.credentialRequest?.let { req ->
            Spacer(Modifier.height(6.dp))
            CredentialCapsule(req.provider, req.tool, onDismiss = { vm.dismissCredentialRequest() })
        }
        if (ui.queue.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            QueuePanel(ui.queue, ui.promoting, running = ui.activeStatus == "running", vm)
        }
        Spacer(Modifier.height(6.dp))
    }
}

/** Small capsule button: primary=white/monochrome, outline=bordered, destructive/red, attention/amber. */
@Composable
fun PikoPillButton(
    label: String,
    style: PillStyle = PillStyle.Outline,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val (bg, fg, borderColor) = when (style) {
        PillStyle.Primary -> Triple(Piko.primary, Piko.primaryForeground, Color.Transparent)
        PillStyle.Outline -> Triple(Piko.card, Piko.foreground, Piko.border)
        PillStyle.Destructive -> Triple(Piko.stage, Piko.destructive, Piko.destructive.copy(alpha = 0.5f))
        PillStyle.Attention -> Triple(Piko.attentionBg, Piko.attention, Piko.attentionBorder)
        PillStyle.Ghost -> Triple(Color.Transparent, Piko.textSecondary, Color.Transparent)
    }
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(999.dp),
        color = bg,
        border = androidx.compose.foundation.BorderStroke(1.dp, borderColor),
    ) {
        Text(
            label,
            color = fg,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        )
    }
}

enum class PillStyle { Primary, Outline, Destructive, Attention, Ghost }

@Composable
private fun ApprovalCapsule(a: ApprovalRequestView, vm: PikoViewModel) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.attentionBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text("需要审批", color = Piko.attention, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(4.dp))
            Text(
                a.summary.ifBlank { "${a.toolName} · ${a.rule}" },
                color = Piko.foreground,
                fontSize = 13.sp,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton("允许一次", PillStyle.Primary) { vm.resolveApproval(a.id, "approve_once") }
                PikoPillButton("同类允许", PillStyle.Outline) { vm.resolveApproval(a.id, "approve_similar") }
                PikoPillButton("拒绝", PillStyle.Destructive) { vm.resolveApproval(a.id, "deny") }
            }
        }
    }
}

@Composable
private fun SecretCapsule(req: SecretInjectionRequestView, vm: PikoViewModel) {
    var open by remember { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.attentionBorder),
        onClick = { open = true },
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text("安全凭据请求", color = Piko.attention, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(4.dp))
            Text(req.purpose, color = Piko.foreground, fontSize = 13.sp,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                req.targetDomains.joinToString("  "),
                color = Piko.textMuted,
                fontSize = 11.sp,
            )
        }
    }
    if (open) {
        SecretInjectionSheet(req, onSubmit = { values, persist ->
            vm.submitSecret(req.id, values, persist); open = false
        }, onCancel = {
            vm.cancelSecret(req.id); open = false
        }, onDismiss = { open = false })
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SecretInjectionSheet(
    req: SecretInjectionRequestView,
    onSubmit: (Map<String, String>, Boolean) -> Unit,
    onCancel: () -> Unit,
    onDismiss: () -> Unit,
) {
    val values = remember { mutableStateOf(req.fields.associate { it.key to "" }) }
    var persist by remember { mutableStateOf(false) }
    var secondsLeft by remember { mutableIntStateOf(0) }
    LaunchedEffect(req.id) {
        while (true) {
            secondsLeft = ((req.expiresAt - System.currentTimeMillis()) / 1000L).toInt().coerceAtLeast(0)
            if (secondsLeft <= 0) break
            kotlinx.coroutines.delay(1_000)
        }
    }
    PikoBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.fillMaxWidth().padding(20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("安全凭据注入", color = Piko.foreground, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                Text("${secondsLeft}s", color = Piko.attention, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
            }
            Spacer(Modifier.height(4.dp))
            Text(req.purpose, color = Piko.textSecondary, fontSize = 13.sp)
            Spacer(Modifier.height(4.dp))
            Text(
                "仅注入：" + req.targetDomains.joinToString("、"),
                color = Piko.textMuted, fontSize = 12.sp,
            )
            Spacer(Modifier.height(14.dp))
            req.fields.forEach { field ->
                var visible by remember(field.key) { mutableStateOf(false) }
                OutlinedTextField(
                    value = values.value[field.key] ?: "",
                    onValueChange = { v -> values.value = values.value + (field.key to v) },
                    label = { Text(field.label.ifBlank { field.key }, fontSize = 12.sp) },
                    placeholder = { field.placeholder?.let { Text(it, fontSize = 12.sp) } },
                    singleLine = true,
                    visualTransformation = if (field.secret && !visible) {
                        PasswordVisualTransformation()
                    } else VisualTransformation.None,
                    trailingIcon = {
                        if (field.secret) {
                            TextButton(onClick = { visible = !visible }) {
                                Text(if (visible) "隐藏" else "显示", fontSize = 11.sp, color = Piko.textSecondary)
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedContainerColor = Piko.composer,
                        unfocusedContainerColor = Piko.composer,
                        focusedBorderColor = Piko.border,
                        unfocusedBorderColor = Piko.border,
                        focusedTextColor = Piko.foreground,
                        unfocusedTextColor = Piko.foreground,
                    ),
                )
            }
            if (req.allowPersist) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    androidx.compose.material3.Checkbox(checked = persist, onCheckedChange = { persist = it })
                    Text("加密保存到服务端保险箱", color = Piko.textSecondary, fontSize = 12.sp)
                }
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton("提交", PillStyle.Primary) {
                    onSubmit(values.value, persist)
                }
                PikoPillButton("拒绝", PillStyle.Destructive) { onCancel() }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

/**
 * Interactive remote-browser handoff card above the composer: a single chrome
 * row (● + domain + title + expand), a live tappable viewport (never prose or a
 * dead screenshot), the verification-code input only when asked for, and one
 * action row. While the chat IME is open (`compact`) it collapses to a single
 * status row so the composer stays fully usable.
 */
@Composable
private fun HandoffCard(
    h: BrowserHandoffView,
    vm: PikoViewModel,
    compact: Boolean = false,
    onExpandBrowser: () -> Unit = {},
) {
    var code by remember { mutableStateOf("") }
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.attentionBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        if (compact) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(Piko.attention))
                Text(
                    "浏览器等待操作",
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                PikoPillButton("展开", PillStyle.Outline) { onExpandBrowser() }
                PikoPillButton("交回 Agent", PillStyle.Primary) {
                    vm.resolveHandoff(h.id, "{\"action\":\"continue\"}")
                }
            }
            return@Surface
        }
        Column(Modifier.padding(14.dp)) {
            // Chrome row: amber dot + domain + truncated title + expand.
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(Piko.attention))
                Spacer(Modifier.width(8.dp))
                Text(
                    hostOf(h.url),
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    h.title,
                    color = Piko.foreground,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    Icons.Outlined.OpenInFull,
                    contentDescription = "展开全屏",
                    tint = Piko.textSecondary,
                    modifier = Modifier
                        .size(18.dp)
                        .clip(CircleShape)
                        .clickable(onClick = onExpandBrowser),
                )
            }
            Spacer(Modifier.height(8.dp))
            LiveStage(
                vm = vm,
                interactive = true,
                fallbackBitmap = remember(h.snapshotDataUrl) {
                    h.snapshotDataUrl?.let(::decodeDataUrl)
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .border(1.dp, Piko.border, RoundedCornerShape(8.dp))
                    .aspectRatio(16f / 10f)
                    .heightIn(max = 260.dp)
                    .background(Piko.shell),
            )
            if (h.kind == "verification_code") {
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it },
                    label = { Text("验证码", fontSize = 12.sp) },
                    placeholder = { h.codeHint?.let { Text(it, fontSize = 12.sp) } },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedContainerColor = Piko.composer,
                        unfocusedContainerColor = Piko.composer,
                        focusedBorderColor = Piko.border,
                        unfocusedBorderColor = Piko.border,
                        focusedTextColor = Piko.foreground,
                        unfocusedTextColor = Piko.foreground,
                    ),
                )
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (h.kind == "verification_code") {
                    PikoPillButton("提交并交回 Agent", PillStyle.Primary) {
                        val body = if (code.isBlank()) {
                            "{\"action\":\"continue\"}"
                        } else {
                            "{\"action\":\"submit_code\",\"code\":${quote(code)}}"
                        }
                        vm.resolveHandoff(h.id, body)
                    }
                } else {
                    PikoPillButton("交回 Agent 接管", PillStyle.Primary) {
                        vm.resolveHandoff(h.id, "{\"action\":\"continue\"}")
                    }
                }
                PikoPillButton("展开全屏", PillStyle.Outline) { onExpandBrowser() }
                PikoPillButton("中止", PillStyle.Destructive) {
                    vm.resolveHandoff(h.id, "{\"action\":\"abort\",\"reason\":\"user\"}")
                }
            }
        }
    }
}

private fun decodeDataUrl(dataUrl: String): android.graphics.Bitmap? = runCatching {
    val base64 = dataUrl.substringAfter(',', "")
    if (base64.isEmpty()) return null
    val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
    android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
}.getOrNull()

private fun quote(s: String): String = kotlinx.serialization.json.JsonPrimitive(s).toString()

@Composable
private fun CredentialCapsule(provider: String, tool: String, onDismiss: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.attentionBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("需要凭据授权（Mock）", color = Piko.attention, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Text("$provider · $tool", color = Piko.textSecondary, fontSize = 12.sp)
            }
            TextButton(onClick = onDismiss) { Text("关闭", color = Piko.textSecondary) }
        }
    }
}

@Composable
private fun QueuePanel(
    queue: List<QueuedRequest>,
    promoting: Set<String>,
    running: Boolean,
    vm: PikoViewModel,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(vertical = 4.dp)) {
            queue.forEach { item ->
                Row(
                    Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            item.text.ifBlank { "（排队消息）" },
                            color = Piko.foreground,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text("排队中", color = Piko.textMuted, fontSize = 11.sp)
                    }
                    TextButton(
                        onClick = { vm.promote(item.requestId) },
                        enabled = running && !promoting.contains(item.requestId),
                    ) {
                        Text(
                            "立即插入",
                            color = if (running) Piko.foreground else Piko.textMuted,
                            fontSize = 12.sp,
                        )
                    }
                    TextButton(onClick = { vm.abort(item.requestId) }) {
                        Text("取消", color = Piko.textSecondary, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

/* ============================ notification banner ============================ */

/** NotificationPromptBanner port — capsule pinned right above the composer. */
@Composable
private fun NotificationPromptBanner(onEnable: () -> Unit, onDismiss: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = Piko.card.copy(alpha = 0.92f),
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        ) {
            Icon(
                Icons.Outlined.Notifications,
                contentDescription = null,
                tint = Piko.primary,
                modifier = Modifier.size(14.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                NOTIFICATION_BANNER_COPY,
                color = Piko.textSecondary,
                fontSize = 11.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Surface(
                onClick = onEnable,
                shape = RoundedCornerShape(999.dp),
                color = Piko.primary,
            ) {
                Text(
                    "开启",
                    color = Piko.primaryForeground,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp),
                )
            }
            Box(
                Modifier
                    .size(24.dp)
                    .clip(CircleShape)
                    .clickable(onClick = onDismiss),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.Close, "关闭通知引导", tint = Piko.textSecondary, modifier = Modifier.size(14.dp))
            }
        }
    }
}

/* ============================ composer ============================ */

private fun readClipboardImageUri(context: Context): Uri? {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return null
    if (!cm.hasPrimaryClip()) return null
    val clip = cm.primaryClip ?: return null
    val desc = clip.description
    val count = clip.itemCount
    for (i in 0 until count) {
        val uri = clip.getItemAt(i)?.uri ?: continue
        val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        val isImageMime = mime?.startsWith("image/", ignoreCase = true) == true ||
            (desc != null && desc.hasMimeType("image/*"))
        if (isImageMime) return uri
    }
    return null
}

/**
 * Composer.tsx port — a single 24dp-rounded card (composer bg + 1dp border):
 * attachment preview chips + clipboard image paste pill + borderless multi-line
 * input on top; bottom bar holds the attach button + model pill on the left
 * and a 32dp round send/stop button on the right.
 */
@Composable
private fun Composer(
    ui: PikoViewModel.UiState,
    onSend: (String) -> Unit,
    onStop: () -> Unit,
    onModelClick: () -> Unit,
    onAttachClick: () -> Unit,
    onPasteImageUri: (Uri) -> Unit,
    onRemoveAttachment: (String) -> Unit,
) {
    var text by remember { mutableStateOf("") }
    var clipboardImageUri by remember { mutableStateOf<Uri?>(null) }
    var dismissedClipboardUri by remember { mutableStateOf<Uri?>(null) }
    val context = LocalContext.current
    val focusManager = LocalFocusManager.current
    val running = ui.activeStatus == "running"
    val hasUploading = ui.pendingAttachments.any { it.uploading }
    val hasReadyAttachment = ui.pendingAttachments.any { it.uploaded != null }
    val canSend = (text.isNotBlank() || hasReadyAttachment) && !hasUploading

    fun refreshClipboardImage() {
        val candidate = runCatching { readClipboardImageUri(context) }.getOrNull()
        clipboardImageUri = if (candidate != null && candidate != dismissedClipboardUri) candidate else null
    }

    LaunchedEffect(ui.foregroundResumeEpoch) {
        refreshClipboardImage()
    }

    fun submit() {
        if (!canSend) return
        onSend(text)
        text = ""
        focusManager.clearFocus()
    }

    Column(
        Modifier
            .fillMaxWidth()
            .background(Piko.stage)
            .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 10.dp),
    ) {
        val clipUri = clipboardImageUri
        if (clipUri != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    onClick = {
                        dismissedClipboardUri = clipUri
                        clipboardImageUri = null
                        onPasteImageUri(clipUri)
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(start = 10.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                    ) {
                        Icon(
                            Icons.Outlined.ContentPaste,
                            contentDescription = null,
                            tint = Piko.foreground,
                            modifier = Modifier.size(13.dp),
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            "粘贴剪贴板图片",
                            color = Piko.foreground,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Spacer(Modifier.width(4.dp))
                        Box(
                            Modifier
                                .size(18.dp)
                                .clip(CircleShape)
                                .clickable {
                                    dismissedClipboardUri = clipUri
                                    clipboardImageUri = null
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Outlined.Close,
                                contentDescription = "忽略剪贴板图片",
                                tint = Piko.textMuted,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                    }
                }
            }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(24.dp))
                .border(1.dp, Piko.border, RoundedCornerShape(24.dp))
                .background(Piko.composer),
        ) {
            if (ui.pendingAttachments.isNotEmpty()) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(start = 12.dp, end = 12.dp, top = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ui.pendingAttachments.forEach { att ->
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = Piko.card,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(start = 8.dp, end = 4.dp, top = 5.dp, bottom = 5.dp),
                            ) {
                                if (att.uploading) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(13.dp),
                                        strokeWidth = 1.5.dp,
                                        color = Piko.foreground,
                                    )
                                } else {
                                    Icon(
                                        if (att.isImage) Icons.Outlined.Image else Icons.Outlined.Description,
                                        contentDescription = null,
                                        tint = Piko.textSecondary,
                                        modifier = Modifier.size(14.dp),
                                    )
                                }
                                Spacer(Modifier.width(5.dp))
                                Text(
                                    att.name,
                                    color = Piko.foreground,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.widthIn(max = 120.dp),
                                )
                                Spacer(Modifier.width(2.dp))
                                Box(
                                    Modifier
                                        .size(20.dp)
                                        .clip(CircleShape)
                                        .clickable { onRemoveAttachment(att.localId) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        Icons.Outlined.Close,
                                        contentDescription = "移除附件",
                                        tint = Piko.textMuted,
                                        modifier = Modifier.size(12.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Borderless multi-line input.
            Box(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 10.dp)) {
                BasicTextField(
                    value = text,
                    onValueChange = { text = it },
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 24.dp, max = 144.dp)
                        .onFocusChanged { state ->
                            if (state.isFocused) refreshClipboardImage()
                        },
                    textStyle = TextStyle(
                        color = Piko.foreground,
                        fontSize = 14.5.sp,
                        lineHeight = 22.sp,
                    ),
                    cursorBrush = SolidColor(Piko.foreground),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submit() }),
                ) { inner ->
                    if (text.isEmpty()) {
                        Text(
                            if (running) "补充或继续发消息…" else COMPOSER_PLACEHOLDER,
                            color = Piko.textMuted,
                            fontSize = 14.5.sp,
                        )
                    }
                    inner()
                }
            }

            // Card-internal bottom bar: attach + model pill left, send/stop right.
            Row(
                Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, top = 2.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(30.dp)
                        .clip(CircleShape)
                        .border(1.dp, Piko.chipBorder, CircleShape)
                        .background(Piko.chip)
                        .clickable(onClick = onAttachClick),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Outlined.AttachFile,
                        contentDescription = "上传图片或文件",
                        tint = Piko.textSecondary,
                        modifier = Modifier.size(15.dp),
                    )
                }

                Spacer(Modifier.width(6.dp))

                Surface(
                    onClick = onModelClick,
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.chip,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                    ) {
                        Text(
                            ui.models?.current?.label ?: "模型",
                            color = Piko.textSecondary,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 140.dp),
                        )
                        Icon(
                            Icons.Outlined.ExpandMore,
                            contentDescription = "选择模型",
                            tint = Piko.textMuted,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }

                Spacer(Modifier.weight(1f))

                if (ui.activeStatus != null) {
                    // 32dp round stop button: bordered card bg + small filled square.
                    Box(
                        Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .border(1.dp, Piko.border, CircleShape)
                            .background(Piko.card)
                            .clickable(onClick = onStop),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            Modifier
                                .size(11.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(Piko.foreground)
                        )
                    }
                    Spacer(Modifier.width(6.dp))
                }

                // 32dp round send: white/monochrome when armed, send-idle when empty.
                Box(
                    Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(if (canSend) Piko.primary else Piko.sendIdle)
                        .clickable(enabled = canSend) { submit() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Outlined.ArrowUpward,
                        contentDescription = if (running) "插话" else "发送",
                        tint = if (canSend) Piko.primaryForeground else Piko.textMuted,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

/* ============================ workbench tab ============================ */

/** Section header row inside the workbench tab. */
@Composable
private fun WorkbenchSection(title: String, count: Int? = null) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(title, color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        count?.let {
            Spacer(Modifier.width(6.dp))
            Text("$it", color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
        }
    }
}

/**
 * 工作台 Tab: live browser entry, pending approvals/secrets/handoff,
 * subagents, queue, plus routines / watchers / reminders from /automations.
 */
@Composable
fun WorkbenchScreen(
    vm: PikoViewModel,
    ui: PikoViewModel.UiState,
    onBrowserFullScreenChange: (Boolean) -> Unit = {},
) {
    var showBrowserSheet by remember { mutableStateOf(false) }
    val browserActive = ui.browser?.let { it.running != false && it.connected } == true
    val pendingHandoff = ui.handoff?.takeIf { it.status == "pending" }
    val shouldStreamBrowser = browserActive || pendingHandoff != null
    val browserOverlayVisible = showBrowserSheet && shouldStreamBrowser

    LaunchedEffect(Unit) { vm.refreshAutomations() }
    LaunchedEffect(shouldStreamBrowser) {
        if (shouldStreamBrowser) vm.browserStream.start() else vm.browserStream.stop()
    }
    LaunchedEffect(browserOverlayVisible) { onBrowserFullScreenChange(browserOverlayVisible) }
    DisposableEffect(Unit) {
        onDispose {
            vm.browserStream.stop()
            onBrowserFullScreenChange(false)
        }
    }

    val onOpenBrowser: () -> Unit = {
        if (shouldStreamBrowser) showBrowserSheet = true
    }

    Box(Modifier.fillMaxSize().background(Piko.stage)) {
        Column(Modifier.fillMaxSize()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(Piko.stage)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("工作台", color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                Surface(
                    onClick = { vm.refreshAutomations() },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.chip,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                    ) {
                        Icon(
                            Icons.Outlined.Refresh,
                            contentDescription = "刷新工作台",
                            tint = Piko.textSecondary,
                            modifier = Modifier.size(13.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text("刷新", color = Piko.textSecondary, fontSize = 11.5.sp)
                    }
                }
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))

            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                var any = false

                // Live browser quick entry.
                val browser = ui.browser
                if (browser != null && browser.connected && browser.running != false) {
                    any = true
                    Surface(
                        onClick = onOpenBrowser,
                        shape = RoundedCornerShape(16.dp),
                        color = Piko.card,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            PulsingDot(color = Piko.online, pulsing = true, size = 7.dp)
                            Spacer(Modifier.width(8.dp))
                            Column(Modifier.weight(1f)) {
                                Text("实时浏览器", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                                Text(
                                    browser.title.ifBlank { browser.url.ifBlank { "任务运行中" } },
                                    color = Piko.textMuted,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text("展开", color = Piko.textSecondary, fontSize = 12.sp)
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                }

                if (ui.approvals.isNotEmpty() || ui.pendingSecrets.isNotEmpty() ||
                    ui.handoff?.status == "pending"
                ) {
                    WorkbenchSection("待处理")
                    Spacer(Modifier.height(6.dp))
                }
                ui.approvals.forEach { any = true; ApprovalCapsule(it, vm); Spacer(Modifier.height(8.dp)) }
                ui.pendingSecrets.forEach { any = true; SecretCapsule(it, vm); Spacer(Modifier.height(8.dp)) }
                ui.handoff?.takeIf { it.status == "pending" }?.let {
                    any = true
                    HandoffCard(it, vm, onExpandBrowser = onOpenBrowser)
                    Spacer(Modifier.height(8.dp))
                }

                if (ui.subagents.isNotEmpty() || ui.queue.isNotEmpty()) {
                    any = true
                    WorkbenchSection("运行中", ui.subagents.size + ui.queue.size)
                    Spacer(Modifier.height(6.dp))
                }
                if (ui.subagents.isNotEmpty()) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = Piko.card,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                            Text("子代理", color = Piko.textMuted, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                            ui.subagents.forEach { sub ->
                                Row(
                                    Modifier.fillMaxWidth().padding(vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    PulsingDot(color = Piko.online, pulsing = true, size = 6.dp)
                                    Spacer(Modifier.width(8.dp))
                                    Column(Modifier.weight(1f)) {
                                        Text(
                                            sub.task.ifBlank { sub.id },
                                            color = Piko.foreground,
                                            fontSize = 13.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        sub.currentTool?.let {
                                            Text(it, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace)
                                        }
                                    }
                                    Text(sub.status, color = Piko.textMuted, fontSize = 11.sp)
                                }
                            }
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                }
                if (ui.queue.isNotEmpty()) {
                    QueuePanel(ui.queue, ui.promoting, running = ui.activeStatus == "running", vm)
                    Spacer(Modifier.height(8.dp))
                }

                // Automations: routines / watchers / reminders.
                val automations = ui.automations
                if (automations != null) {
                    if (automations.routines.items.isNotEmpty()) {
                        any = true
                        WorkbenchSection("定时任务", automations.routines.items.size)
                        Spacer(Modifier.height(6.dp))
                        automations.routines.items.forEach { routine ->
                            RoutineRow(routine, vm)
                            Spacer(Modifier.height(8.dp))
                        }
                    }
                    if (automations.watchers.items.isNotEmpty()) {
                        any = true
                        WorkbenchSection("事件监控", automations.watchers.items.size)
                        Spacer(Modifier.height(6.dp))
                        automations.watchers.items.forEach { watcher ->
                            WatcherRow(watcher, vm)
                            Spacer(Modifier.height(8.dp))
                        }
                    }
                    if (automations.reminders.items.isNotEmpty()) {
                        any = true
                        WorkbenchSection("提醒", automations.reminders.items.size)
                        Spacer(Modifier.height(6.dp))
                        automations.reminders.items.forEach { reminder ->
                            ReminderRow(reminder, vm)
                            Spacer(Modifier.height(8.dp))
                        }
                    }
                }
                if (!any) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = Piko.card,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text("当前没有待处理事项", color = Piko.textSecondary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.height(4.dp))
                            Text("审批、定时任务、监控与子代理都会集中在这里", color = Piko.textMuted, fontSize = 12.sp)
                        }
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
        }

        if (browserOverlayVisible) {
            BrowserWindowSheet(
                vm = vm,
                status = ui.browser ?: BrowserStatusSnapshot(
                    connected = true,
                    mode = "awaiting_human",
                    url = pendingHandoff?.url.orEmpty(),
                ),
                pendingHandoff = pendingHandoff,
                onClose = { showBrowserSheet = false },
            )
        }
    }
}

@Composable
private fun RoutineRow(routine: com.aster.mobile.net.RoutineItem, vm: PikoViewModel) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        routine.title.ifBlank { routine.brief ?: "定时任务" },
                        color = Piko.foreground,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        Format.routineScheduleLabel(
                            routine.schedule?.kind ?: "",
                            routine.schedule?.spec?.at,
                            routine.schedule?.spec?.days ?: emptyList(),
                            routine.schedule?.spec?.minutes,
                        ) + " · " + (if (routine.mode == "agent") "代理执行" else "仅通知"),
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                    )
                }
                MiniChip(
                    when (routine.status) {
                        "active" -> "运行中"
                        "paused" -> "已暂停"
                        else -> "已停止"
                    },
                    color = when (routine.status) {
                        "active" -> Piko.online
                        "paused" -> Piko.attention
                        else -> Piko.textMuted
                    },
                )
            }
            routine.lastError?.let {
                Text(it, color = Piko.destructive, fontSize = 11.sp)
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (routine.status == "active") {
                    PikoPillButton("暂停", PillStyle.Outline) { vm.pauseRoutine(routine.id) }
                } else {
                    PikoPillButton("恢复", PillStyle.Outline) { vm.resumeRoutine(routine.id) }
                }
                PikoPillButton("立即执行", PillStyle.Outline) { vm.runRoutineNow(routine.id) }
                PikoPillButton("删除", PillStyle.Destructive) { vm.deleteRoutine(routine.id) }
            }
        }
    }
}

@Composable
private fun WatcherRow(watcher: com.aster.mobile.net.WatcherItem, vm: PikoViewModel) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        watcher.label.ifBlank { watcher.target },
                        color = Piko.foreground,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        "${watcher.kind} · ${watcher.target}" +
                            (watcher.source?.let { " · ${it.intervalSec}s" } ?: ""),
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                MiniChip(
                    when (watcher.status) {
                        "active" -> "监控中"
                        "paused" -> "已暂停"
                        "error" -> "异常"
                        else -> watcher.status.ifBlank { "未知" }
                    },
                    color = when (watcher.status) {
                        "active" -> Piko.online
                        "error" -> Piko.destructive
                        else -> Piko.attention
                    },
                )
            }
            watcher.source?.lastError?.let {
                Text(it, color = Piko.destructive, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton("停止", PillStyle.Destructive) { vm.stopWatcher(watcher.id) }
            }
        }
    }
}

@Composable
private fun ReminderRow(reminder: com.aster.mobile.net.ReminderItem, vm: PikoViewModel) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    reminder.content,
                    color = Piko.foreground,
                    fontSize = 13.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    "到期 ${Format.isoShort(reminder.dueAt)} · ${reminder.status}",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
            }
            PikoPillButton("取消", PillStyle.Outline) { vm.cancelReminder(reminder.id) }
        }
    }
}

/* ============================ model sheet ============================ */

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelSheet(
    ui: PikoViewModel.UiState,
    onSelect: (com.aster.mobile.net.ModelEntry) -> Unit,
    onPrimary: () -> Unit,
    onClose: () -> Unit,
) {
    PikoBottomSheet(onDismissRequest = onClose) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Text("选择模型", color = Piko.foreground, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(10.dp))
            ui.models?.let { models ->
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("当前：${models.current.label}", color = Piko.foreground, fontSize = 14.sp)
                        Text(
                            models.current.id,
                            color = Piko.textMuted,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    models.current.kind?.let {
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = Piko.chip,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                        ) {
                            Text(
                                when (it) {
                                    "primary" -> "主模型"
                                    "manual" -> "手动指定"
                                    else -> "自动降级"
                                },
                                color = Piko.textSecondary, fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                    }
                }
                if (models.canSelect) {
                    TextButton(onClick = onPrimary) {
                        Text("切回主模型", color = Piko.textSecondary, fontSize = 13.sp)
                    }
                    models.selectable.forEach { m ->
                        Row(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .clickable { onSelect(m); onClose() }
                                .padding(horizontal = 8.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(m.label, color = Piko.foreground, fontSize = 14.sp)
                                Text(
                                    "${m.provider}/${m.id}" +
                                        (m.contextWindow?.let { " · ${it / 1000}k" } ?: ""),
                                    color = Piko.textMuted,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                )
                            }
                        }
                    }
                } else {
                    Text("当前模型不可切换", color = Piko.textSecondary, fontSize = 13.sp)
                }
            } ?: Text("模型列表加载中…", color = Piko.textSecondary, fontSize = 13.sp)
            Spacer(Modifier.height(24.dp))
        }
    }
}
