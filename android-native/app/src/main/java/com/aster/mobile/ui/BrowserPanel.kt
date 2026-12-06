package com.aster.mobile.ui

import android.annotation.SuppressLint
import android.graphics.Color as AndroidColor
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowForward
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Mouse
import androidx.compose.material.icons.outlined.OpenInFull
import androidx.compose.material.icons.outlined.PowerSettingsNew
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.BrowserHandoffView
import com.aster.mobile.net.BrowserStatusSnapshot
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.browser.ContainBox
import com.aster.mobile.ui.theme.Piko

internal fun hostOf(url: String): String = runCatching {
    java.net.URI(url.ifBlank { "about:blank" }).host ?: url
}.getOrDefault(url)

/** Primary pill action for browser surfaces — pure state machine, unit-tested. */
internal enum class BrowserPrimaryAction {
    /** Pending handoff: hand the page back to the agent via handoff continue. */
    HAND_BACK_HANDOFF,
    /** Human currently holds the page: release takeover back to the agent. */
    HAND_BACK_TAKEOVER,
    /** Agent holds the page: take manual control. */
    TAKE_OVER,
}

internal fun resolveBrowserPrimaryAction(
    mode: String,
    hasPendingHandoff: Boolean,
): BrowserPrimaryAction = when {
    hasPendingHandoff -> BrowserPrimaryAction.HAND_BACK_HANDOFF
    mode == "human_takeover" -> BrowserPrimaryAction.HAND_BACK_TAKEOVER
    else -> BrowserPrimaryAction.TAKE_OVER
}

internal fun browserPrimaryActionLabel(action: BrowserPrimaryAction): String = when (action) {
    BrowserPrimaryAction.HAND_BACK_HANDOFF,
    BrowserPrimaryAction.HAND_BACK_TAKEOVER -> "交回 Agent 接管"
    BrowserPrimaryAction.TAKE_OVER -> "人工接管"
}

/**
 * While a handoff is pending the inline handoff card alone owns the browser
 * surface — showing the docked strip too would render a duplicated top bar
 * with a duplicated 交回 Agent 接管 button. The strip returns once the handoff
 * resolves. Pure and unit-tested.
 */
internal fun shouldShowDockedBrowserStrip(browserActive: Boolean, hasPendingHandoff: Boolean): Boolean =
    browserActive && !hasPendingHandoff

private fun modeLabel(connected: Boolean, mode: String): String =
    if (!connected) "启动中" else when (mode) {
        "agent_running" -> "运行中"
        "awaiting_human" -> "等待人工验证"
        "human_takeover" -> "人工接管中"
        else -> "待机中"
    }

/**
 * Docked live-browser strip pinned under the floating header, outside the scroll
 * region — a 1:1 port of `BrowserDockedStrip.tsx` (PR #136): composer bg + 1dp
 * border, row 1 = status, row 2 = 接管/收起/放大/关闭, expanded area = nav row +
 * live frame. 放大 opens the full-screen sheet.
 */
@Composable
fun BrowserDockedStrip(
    vm: PikoViewModel,
    status: BrowserStatusSnapshot,
    pendingHandoff: BrowserHandoffView? = null,
    onExpand: () -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val connected = status.connected
    val mode = status.mode.ifBlank { "idle" }
    val attention = mode == "awaiting_human"
    val interactive = attention || mode == "human_takeover" || pendingHandoff != null
    val primaryAction = resolveBrowserPrimaryAction(mode, pendingHandoff != null)
    val domain = if (connected) hostOf(status.url).ifBlank { "about:blank" } else "正在启动…"

    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        shape = RoundedCornerShape(12.dp),
        color = Piko.composer,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
    ) {
        Column {
            // Row 1: ● 实时浏览器 + domain pill + status.
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(if (attention) Piko.attention else Piko.online),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    "实时浏览器",
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                )
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Text(
                        domain,
                        color = Piko.textSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .widthIn(max = 140.dp)
                            .padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    modeLabel(connected, mode),
                    color = if (attention) Piko.attention else Piko.textSecondary,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                )
            }

            // Row 2: 接管控制 pill + 收起 + 放大 pill + ⏻ 关闭.
            Row(
                Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (connected || pendingHandoff != null) {
                    val handBack = primaryAction != BrowserPrimaryAction.TAKE_OVER
                    Surface(
                        onClick = {
                            when (primaryAction) {
                                BrowserPrimaryAction.HAND_BACK_HANDOFF -> pendingHandoff?.let {
                                    vm.resolveHandoff(it.id, "{\"action\":\"continue\"}")
                                }
                                BrowserPrimaryAction.HAND_BACK_TAKEOVER -> vm.browserTakeover(false)
                                BrowserPrimaryAction.TAKE_OVER -> vm.browserTakeover(true)
                            }
                        },
                        shape = RoundedCornerShape(999.dp),
                        color = if (handBack) Piko.primary else Piko.card,
                        border = androidx.compose.foundation.BorderStroke(
                            1.dp,
                            if (handBack) Piko.primary else Piko.border,
                        ),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Icon(
                                Icons.Outlined.Mouse,
                                null,
                                tint = if (handBack) Piko.primaryForeground else Piko.foreground,
                                modifier = Modifier.size(12.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                browserPrimaryActionLabel(primaryAction),
                                color = if (handBack) Piko.primaryForeground else Piko.foreground,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable { expanded = !expanded }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Text(
                        if (expanded) "收起" else "展开画面",
                        color = Piko.textSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Icon(
                        if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        null,
                        tint = Piko.textSecondary,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Surface(
                    onClick = onExpand,
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Icon(Icons.Outlined.OpenInFull, null, tint = Piko.textSecondary, modifier = Modifier.size(12.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("放大", color = Piko.textSecondary, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                    }
                }
                Spacer(Modifier.weight(1f))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable { vm.browserClose() }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Icon(Icons.Outlined.PowerSettingsNew, null, tint = Piko.textMuted, modifier = Modifier.size(12.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("关闭", color = Piko.textMuted, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                }
            }

            if (expanded) {
                Column(Modifier.border(1.dp, Piko.border).background(Piko.stage)) {
                    // Row 3: ← → ↻ nav + 🔒 url pill.
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        NavButton(Icons.Outlined.ArrowBack, "后退") { vm.browserNavigate("back") }
                        NavButton(Icons.Outlined.ArrowForward, "前进") { vm.browserNavigate("forward") }
                        NavButton(Icons.Outlined.Refresh, "刷新") { vm.browserNavigate("reload") }
                        Spacer(Modifier.width(6.dp))
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = Piko.card,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                            modifier = Modifier.weight(1f),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            ) {
                                Icon(Icons.Outlined.Lock, null, tint = Piko.textMuted, modifier = Modifier.size(11.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    status.url.ifBlank { "about:blank" },
                                    color = Piko.textSecondary,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    LiveStage(
                        vm = vm,
                        interactive = interactive,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 8.dp, end = 8.dp, bottom = 8.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .border(1.dp, Piko.border, RoundedCornerShape(8.dp))
                            .aspectRatio(16f / 9f)
                            .heightIn(max = 210.dp)
                            .background(Piko.shell),
                    )
                }
            }
        }
    }
}

@Composable
private fun NavButton(icon: androidx.compose.ui.graphics.vector.ImageVector, desc: String, onClick: () -> Unit) {
    Box(
        Modifier
            .size(28.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, desc, tint = Piko.textSecondary, modifier = Modifier.size(15.dp))
    }
}

/**
 * Shared live stage: latest decoded frame drawn contain-fit (falling back to a
 * still snapshot before the stream lands); taps and drags map to remote viewport
 * coordinates via ContainBox (only while interactive), and each forwarded tap
 * flashes a small ring so the user sees the click registered.
 */
@Composable
fun LiveStage(
    vm: PikoViewModel,
    interactive: Boolean,
    fallbackBitmap: android.graphics.Bitmap? = null,
    modifier: Modifier = Modifier,
) {
    val frame by vm.browserStream.frame.collectAsState()
    val frameSize by vm.browserStream.frameSize.collectAsState()
    val cursor by vm.browserStream.cursor.collectAsState()
    var stageSize by remember { mutableStateOf(IntSize.Zero) }
    var lastMoveSent by remember { mutableStateOf(0L) }
    var tapMark by remember { mutableStateOf<Offset?>(null) }
    LaunchedEffect(tapMark) {
        if (tapMark != null) {
            kotlinx.coroutines.delay(350)
            tapMark = null
        }
    }

    Box(
        modifier
            .onSizeChanged { stageSize = it }
            .pointerInput(interactive, frameSize) {
                if (!interactive) return@pointerInput
                detectTapGestures { pos: Offset ->
                    ContainBox.toRemote(
                        pos.x, pos.y,
                        stageSize.width.toFloat(), stageSize.height.toFloat(),
                        frameSize.width.toFloat(), frameSize.height.toFloat(),
                    )?.let { (x, y) ->
                        vm.browserClick(x, y)
                        tapMark = pos
                    }
                }
            }
            .pointerInput(interactive, frameSize) {
                if (!interactive) return@pointerInput
                detectDragGestures(
                    onDragStart = { pos ->
                        ContainBox.toRemote(
                            pos.x, pos.y,
                            stageSize.width.toFloat(), stageSize.height.toFloat(),
                            frameSize.width.toFloat(), frameSize.height.toFloat(),
                        )?.let { (x, y) -> vm.browserMove(x, y) }
                    },
                ) { change, dragAmount ->
                    change.consume()
                    val now = System.currentTimeMillis()
                    if (now - lastMoveSent < 33) return@detectDragGestures
                    lastMoveSent = now
                    ContainBox.toRemote(
                        change.position.x, change.position.y,
                        stageSize.width.toFloat(), stageSize.height.toFloat(),
                        frameSize.width.toFloat(), frameSize.height.toFloat(),
                    )?.let { (x, y) ->
                        // Drag scroll → wheel deltas (touch move ≈ scroll intent).
                        vm.browserWheel(x, y, (-dragAmount.x).toInt(), (-dragAmount.y).toInt())
                    }
                }
            },
    ) {
        val bmp = frame ?: fallbackBitmap
        if (bmp != null) {
            Image(
                bitmap = bmp.asImageBitmap(),
                contentDescription = "远程浏览器画面",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Fit,
            )
        } else {
            Box(Modifier.fillMaxSize()) {
                Text(
                    "等待画面…",
                    color = Piko.textMuted,
                    fontSize = 12.sp,
                    modifier = Modifier.align(Alignment.Center),
                )
            }
        }

        // Tap feedback: a crisp 22dp ring at the touched point for ~350ms.
        val tap = tapMark
        if (tap != null) {
            Box(
                Modifier
                    .size(22.dp)
                    .align(Alignment.TopStart)
                    .offset {
                        androidx.compose.ui.unit.IntOffset(
                            (tap.x - 11.dp.toPx()).toInt(),
                            (tap.y - 11.dp.toPx()).toInt(),
                        )
                    }
                    .border(2.dp, Piko.primary, CircleShape),
            )
        }

        // AI cursor overlay — normalized coordinates over the contain box.
        val c = cursor
        if (c != null && c.visible && !interactive && frameSize.width > 0) {
            val box = ContainBox.compute(
                stageSize.width.toFloat(), stageSize.height.toFloat(),
                frameSize.width.toFloat(), frameSize.height.toFloat(),
            )
            Box(
                Modifier
                    .size(if (c.clicking) 16.dp else 10.dp)
                    .align(Alignment.TopStart)
                    .offset { androidx.compose.ui.unit.IntOffset(
                        (box.left + c.x * box.width).toInt() - 5,
                        (box.top + c.y * box.height).toInt() - 5,
                    ) }
                    .clip(CircleShape)
                    .background(
                        if (c.clicking) Piko.attention.copy(alpha = 0.5f) else Piko.foreground.copy(alpha = 0.8f)
                    )
            )
        }
    }
}

/**
 * `BrowserWindowModal` port — true full-screen in-window overlay, NOT a
 * `ModalBottomSheet`: on Android 15 the Dialog-window sheet opened at a 55%
 * half-detent, ignored the root Scaffold's `imePadding()` so Gboard buried the
 * remote keyboard bar, and collapsed back to half-detent when the IME closed.
 * Rendered inside ChatScreen's root Box it rides the scaffold's imePadding, so
 * the outer Column shrinks cleanly above Gboard and [RemoteKeyboardBar] sits
 * pixel-flush on top of it. System Back closes via [BackHandler].
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BrowserWindowSheet(
    vm: PikoViewModel,
    status: BrowserStatusSnapshot,
    pendingHandoff: BrowserHandoffView? = null,
    onClose: () -> Unit,
) {
    val connected = status.connected
    val mode = when {
        pendingHandoff != null && (!connected || status.mode.isBlank() || status.mode == "idle") ->
            "awaiting_human"
        connected -> status.mode.ifBlank { "idle" }
        else -> "starting"
    }
    val interactive = pendingHandoff != null || mode == "awaiting_human" || mode == "human_takeover"
    val vncInteractive = mode != "agent_running"
    val agentBusy = mode == "agent_running" || mode == "awaiting_human"
    val primaryAction = resolveBrowserPrimaryAction(mode, pendingHandoff != null)
    val imeVisible = WindowInsets.isImeVisible
    val uiState by vm.ui.collectAsState()
    val canUseVnc = status.vncAvailable && uiState.baseUrl.isNotBlank()
    var useVnc by remember(status.vncAvailable) { mutableStateOf(canUseVnc) }

    BackHandler(onBack = onClose)

    Surface(Modifier.fillMaxSize(), color = Piko.stage) {
        Column(Modifier.fillMaxSize().background(Piko.stage).statusBarsPadding()) {
            // Minimalist top control bar.
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 4.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "实时浏览器",
                    color = Piko.foreground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 2.dp),
                    ) {
                        Box(
                            Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(if (mode == "awaiting_human" || mode == "starting") Piko.attention else Piko.online),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            when (mode) {
                                "agent_running" -> "Sub-Agent 运行中"
                                "awaiting_human" -> "等待人工介入"
                                "human_takeover" -> "人工接管中"
                                "starting" -> "正在启动"
                                else -> "待机中"
                            },
                            color = Piko.textSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                if (canUseVnc) {
                    SegmentedCapsule(
                        options = listOf("VNC", "截帧"),
                        selected = if (useVnc) 0 else 1,
                        onSelect = { useVnc = it == 0 },
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Box(
                    Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .border(1.dp, Piko.border, CircleShape)
                        .background(Piko.card)
                        .clickable(onClick = onClose),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Close, "收起窗口回到对话", tint = Piko.textSecondary, modifier = Modifier.size(16.dp))
                }
            }

            // Action row — horizontally scrollable so a pill can never wrap into
            // a vertical 关/闭/浏/览/器 stack; every label is pinned to one line.
            Row(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    onClick = {
                        when (primaryAction) {
                            BrowserPrimaryAction.HAND_BACK_HANDOFF -> pendingHandoff?.let {
                                vm.resolveHandoff(it.id, "{\"action\":\"continue\"}")
                                onClose()
                            }
                            BrowserPrimaryAction.HAND_BACK_TAKEOVER -> vm.browserTakeover(false)
                            BrowserPrimaryAction.TAKE_OVER -> if (connected) vm.browserTakeover(true)
                        }
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.primary,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.primary),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.Mouse, null, tint = Piko.primaryForeground, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            browserPrimaryActionLabel(primaryAction),
                            color = Piko.primaryForeground,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                if (pendingHandoff != null) {
                    Surface(
                        onClick = {
                            vm.resolveHandoff(pendingHandoff.id, "{\"action\":\"abort\",\"reason\":\"user\"}")
                            onClose()
                        },
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.stage,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.destructive.copy(alpha = 0.5f)),
                    ) {
                        Text(
                            "中止",
                            color = Piko.destructive,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        )
                    }
                }
                Surface(
                    onClick = { if (connected) vm.browserScreenshot() },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.CameraAlt, null, tint = Piko.foreground, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            "截图",
                            color = Piko.foreground,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                // 清空 is omitted while a handoff is pending — the agent owns the
                // page then and a dead disabled button is pure clutter.
                if (pendingHandoff == null) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .clickable(enabled = connected && !agentBusy) {
                                vm.browserReset()
                            }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                    ) {
                        Icon(
                            Icons.Outlined.DeleteOutline,
                            null,
                            tint = if (connected && !agentBusy) Piko.textMuted else Piko.textMuted.copy(alpha = 0.4f),
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            "清空",
                            color = if (connected && !agentBusy) Piko.textMuted else Piko.textMuted.copy(alpha = 0.4f),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                Surface(
                    onClick = { vm.browserClose(); onClose() },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.stage,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.destructive.copy(alpha = 0.5f)),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.PowerSettingsNew, null, tint = Piko.destructive, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            "关闭",
                            color = Piko.destructive,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }

            // Compact browser nav bar: ← → ↻ + 🔒 URL pill (only needed in screencast fallback; VNC shows Chromium's native tabs & address bar).
            if (!(useVnc && canUseVnc)) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    NavButton(Icons.Outlined.ArrowBack, "后退") { vm.browserNavigate("back") }
                    NavButton(Icons.Outlined.ArrowForward, "前进") { vm.browserNavigate("forward") }
                    NavButton(Icons.Outlined.Refresh, "刷新") { vm.browserNavigate("reload") }
                    Spacer(Modifier.width(6.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.card,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                        modifier = Modifier.weight(1f),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                        ) {
                            Icon(Icons.Outlined.Lock, null, tint = Piko.textMuted, modifier = Modifier.size(11.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(
                                status.url.ifBlank { pendingHandoff?.url.orEmpty().ifBlank { "about:blank" } },
                                color = Piko.textSecondary,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            // Full-width live viewport (VNC WebView when available, or native CDP screencast).
            if (useVnc && canUseVnc) {
                VncWebViewStage(
                    baseUrl = uiState.baseUrl,
                    interactive = vncInteractive,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(horizontal = 8.dp, vertical = 6.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .border(1.dp, Piko.border, RoundedCornerShape(10.dp))
                        .background(Piko.shell),
                )
            } else {
                LiveStage(
                    vm = vm,
                    interactive = interactive,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(12.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .border(1.dp, Piko.border, RoundedCornerShape(10.dp))
                        .background(Piko.shell),
                )
            }

            // Remote keyboard bar — lets mobile users send IME/Chinese text, Backspace, Enter in both VNC and screencast modes.
            if (interactive) {
                RemoteKeyboardBar(vm)
            } else {
                Spacer(
                    if (imeVisible) {
                        Modifier.height(12.dp)
                    } else {
                        Modifier.navigationBarsPadding().height(12.dp)
                    },
                )
            }
        }
    }
}

/**
 * Single-line remote keyboard row pinned above the IME inside the window sheet.
 * The root Scaffold already applies `imePadding()`, so the bar only clears the
 * gesture-nav strip while the IME is hidden — no wasted gap above Gboard.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RemoteKeyboardBar(vm: PikoViewModel) {
    var input by remember { mutableStateOf("") }
    val sendText = {
        if (input.isNotBlank()) {
            vm.browserType(input)
            input = ""
        }
    }
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (WindowInsets.isImeVisible) Modifier else Modifier.navigationBarsPadding())
            .padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = Piko.composer,
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
            modifier = Modifier.weight(1f),
        ) {
            BasicTextField(
                value = input,
                onValueChange = { input = it },
                singleLine = true,
                textStyle = TextStyle(color = Piko.foreground, fontSize = 12.sp),
                cursorBrush = SolidColor(Piko.primary),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { sendText() }),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                decorationBox = { inner ->
                    Box {
                        if (input.isEmpty()) {
                            Text("向页面输入文字…", color = Piko.textMuted, fontSize = 12.sp)
                        }
                        inner()
                    }
                },
            )
        }
        SheetPill("发送") { sendText() }
        SheetPill("退格") { vm.browserKey("Backspace", "Backspace") }
        SheetPill("回车") { vm.browserKey("Enter", "Enter") }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun VncWebViewStage(
    baseUrl: String,
    interactive: Boolean,
    modifier: Modifier = Modifier,
) {
    val cleanBase = remember(baseUrl) { baseUrl.trimEnd('/') }
    val initialUrl = remember(cleanBase) {
        "$cleanBase/vnc?viewOnly=${if (interactive) 0 else 1}&resize=1"
    }
    AndroidView(
        modifier = modifier,
        factory = { context ->
            WebView(context).apply {
                layoutParams = ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                )
                setBackgroundColor(AndroidColor.parseColor("#0B0B0D"))
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.builtInZoomControls = false
                settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                webViewClient = WebViewClient()
                webChromeClient = object : WebChromeClient() {
                    override fun onConsoleMessage(msg: ConsoleMessage): Boolean {
                        Log.d("PikoVnc", "[${msg.messageLevel()}] ${msg.message()} (${msg.sourceId()}:${msg.lineNumber()})")
                        return true
                    }
                }
                isFocusable = true
                isFocusableInTouchMode = true
                tag = cleanBase
                loadUrl(initialUrl)
            }
        },
        update = { webView ->
            if (webView.tag != cleanBase) {
                webView.tag = cleanBase
                webView.loadUrl("$cleanBase/vnc?viewOnly=${if (interactive) 0 else 1}&resize=1")
            } else {
                webView.evaluateJavascript(
                    "window.__pikoSetVncInteractive && window.__pikoSetVncInteractive($interactive);",
                    null,
                )
            }
        },
        onRelease = { webView ->
            webView.stopLoading()
            webView.loadUrl("about:blank")
            webView.destroy()
        },
    )
}

@Composable
private fun SheetPill(label: String, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(999.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
    ) {
        Text(
            label,
            color = Piko.foreground,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
        )
    }
}
