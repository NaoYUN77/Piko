package com.aster.mobile.ui

import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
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
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Science
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.Tune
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.EvalCaptureRecord
import com.aster.mobile.net.ReplyStylePresetDto
import com.aster.mobile.net.evalTagLabel
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.state.ThemeMode
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.launch

/**
 * SettingsPage.tsx port — segmented `[常规设置 | 模型与厂商]` capsule in the
 * header switches between the pairing/appearance card group and the fully
 * native ModelsConfigScreen. Zero WebView anywhere in settings.
 */
@Composable
fun SettingsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var subPage by remember { mutableStateOf(0) }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        // Header: title left + segmented sub-page capsule right, single hairline below.
        Row(
            Modifier
                .fillMaxWidth()
                .background(Piko.stage)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("设置", color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.weight(1f))
            SegmentedCapsule(
                options = listOf("常规", "模型", "记忆"),
                selected = subPage,
                onSelect = { subPage = it },
            )
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))

        if (subPage == 1) {
            // 100% native provider & role-routing page — no WebView.
            Box(Modifier.weight(1f).fillMaxWidth()) {
                ModelsConfigScreen(vm, ui)
            }
            return@Column
        }
        if (subPage == 2) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                MemoryScreen(vm, ui)
            }
            return@Column
        }

        Column(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PairingCard(vm, ui)
            ReplyStyleCard(vm, ui)
            AppearanceAndAlertsCard(vm, ui)
            EvalCapturesCard(vm, ui)
            Spacer(Modifier.height(20.dp))
        }
    }
}

/* ---------------- section shell ---------------- */

@Composable
private fun SectionCard(
    icon: ImageVector,
    title: String,
    badge: String? = null,
    right: (@Composable () -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(icon, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text(title, color = Piko.foreground, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                badge?.let {
                    Spacer(Modifier.width(8.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.shell,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                    ) {
                        Text(
                            it,
                            color = Piko.textMuted,
                            fontSize = 10.5.sp,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                right?.invoke()
            }
            Spacer(Modifier.height(14.dp))
            content()
        }
    }
}

/* ---------------- appearance & system alerts ---------------- */

/** 「外观与提示音」card: theme + cue sounds + haptics + keep-alive + channel. */
@Composable
private fun AppearanceAndAlertsCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    val ctx = LocalContext.current
    SectionCard(icon = Icons.Outlined.Palette, title = "外观与提示音") {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "界面主题",
                color = Piko.foreground,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(10.dp))
            SegmentedCapsule(
                options = listOf("深色", "浅色", "系统"),
                selected = when (ui.themeMode) {
                    ThemeMode.DARK -> 0
                    ThemeMode.LIGHT -> 1
                    ThemeMode.SYSTEM -> 2
                },
                onSelect = {
                    vm.setThemeMode(
                        when (it) {
                            0 -> ThemeMode.DARK
                            1 -> ThemeMode.LIGHT
                            else -> ThemeMode.SYSTEM
                        }
                    )
                },
            )
        }
        Spacer(Modifier.height(12.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("提示音", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "回复完成与审批提醒",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.soundEnabled, onToggle = { vm.setSoundEnabled(!ui.soundEnabled) })
        }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("触觉震动反馈", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "审批与告警事件附带震动",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.hapticsEnabled, onToggle = { vm.setHapticsEnabled(!ui.hapticsEnabled) })
        }
        Spacer(Modifier.height(12.dp))

        // Nested preview card — one-tap audition for each synthesized cue.
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = Piko.shell,
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(12.dp)) {
                SoundPreviewRow(
                    dot = Piko.online,
                    title = "回复完成",
                    subtitle = "清脆上升双音叮咚",
                    cue = com.aster.mobile.PikoSynthesis.SoundCue.REPLY_DONE,
                    vm = vm,
                )
                Spacer(Modifier.height(10.dp))
                SoundPreviewRow(
                    dot = Piko.attention,
                    title = "审批 / 提醒",
                    subtitle = "三连清脆铃音 + 震动",
                    cue = com.aster.mobile.PikoSynthesis.SoundCue.ATTENTION,
                    vm = vm,
                )
            }
        }
        Spacer(Modifier.height(12.dp))

        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .clickable {
                    if (android.os.Build.VERSION.SDK_INT >= 26) {
                        runCatching {
                            ctx.startActivity(
                                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                                    .putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                                    .putExtra(
                                        Settings.EXTRA_CHANNEL_ID,
                                        com.aster.mobile.AsterKeepAliveService.CHANNEL_ALERTS_V2,
                                    )
                            )
                        }
                    }
                },
        ) {
            Column(Modifier.weight(1f)) {
                Text("后台通知铃声通道", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "高优先级渠道，显式系统铃声与震动节奏",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            MiniChip("已启用")
        }
        Spacer(Modifier.height(12.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(12.dp))

        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("后台常驻保活", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "保持 EasyTier 内网与 SSE 24/7 实时在线，提醒秒级送达",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.keepAliveEnabled, onToggle = { vm.setKeepAliveEnabled(!ui.keepAliveEnabled) })
        }
        Spacer(Modifier.height(12.dp))
        val ignoringBatteryOpt = remember(ui.foregroundResumeEpoch) {
            runCatching {
                val pm = ctx.getSystemService(PowerManager::class.java)
                pm?.isIgnoringBatteryOptimizations(ctx.packageName) == true
            }.getOrDefault(false)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("忽略电池优化", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    Spacer(Modifier.width(8.dp))
                    MiniChip(if (ignoringBatteryOpt) "已忽略" else "未开启")
                }
                Text(
                    "防止系统休眠冻结 EasyTier 隧道与后台通知",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            Spacer(Modifier.width(8.dp))
            PikoPillButton(
                if (ignoringBatteryOpt) "已配置" else "去开启",
                PillStyle.Outline,
            ) {
                runCatching {
                    val pm = ctx.getSystemService(PowerManager::class.java)
                    if (pm?.isIgnoringBatteryOptimizations(ctx.packageName) != true) {
                        ctx.startActivity(
                            Intent(
                                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                Uri.parse("package:${ctx.packageName}"),
                            )
                        )
                    } else {
                        vm.toast("已在电池白名单中")
                    }
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.weight(1f)) {
                Text("系统通知权限", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Spacer(Modifier.width(8.dp))
                MiniChip(if (ui.notificationsGranted) "已开启" else "未授权")
            }
        }
    }
}

/** One cue row inside the preview card: colored dot + label + ▶ 试听. */
@Composable
private fun SoundPreviewRow(
    dot: androidx.compose.ui.graphics.Color,
    title: String,
    subtitle: String,
    cue: com.aster.mobile.PikoSynthesis.SoundCue,
    vm: PikoViewModel,
) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(dot))
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = Piko.foreground, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
            Text(subtitle, color = Piko.textMuted, fontSize = 11.sp)
        }
        PikoPillButton("▶ 试听", PillStyle.Outline) { vm.previewSound(cue) }
    }
}

/* ---------------- pairing ---------------- */

@Composable
private fun PairingCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var pairInput by remember { mutableStateOf("") }
    var testing by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<PikoViewModel.ConnTestResult?>(null) }
    var copied by remember { mutableStateOf(false) }
    var changeNode by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current

    val connected = ui.connection == PikoViewModel.ConnectionState.CONNECTED
    val pairExpanded = !connected || changeNode
    val sseLabel = when (ui.connection) {
        PikoViewModel.ConnectionState.CONNECTED -> "已连接"
        PikoViewModel.ConnectionState.CONNECTING -> "连接中"
        else -> "未连接"
    }
    val sseDot = if (connected) Piko.online else Piko.warning
    val preview = com.aster.mobile.net.PairLink.previewLine(pairInput)
    val pairIsDirectUrl = runCatching {
        com.aster.mobile.net.PairLink.parse(pairInput) is com.aster.mobile.net.PairLink.Parsed.Direct
    }.getOrDefault(false)

    SectionCard(
        icon = Icons.Outlined.Storage,
        title = "节点连接",
        right = {
            Box(Modifier.size(6.dp).clip(CircleShape).background(sseDot))
            Spacer(Modifier.width(5.dp))
            Text(
                sseLabel,
                color = if (sseDot == Piko.online) Piko.online else Piko.warning,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
            )
        },
    ) {

        // Real mesh node (EasyTier peer / direct host) — the local 127.0.0.1
        // forwarder port is never shown or copied.
        val savedTarget = remember(ui.baseUrl) { vm.savedPairTarget() }
        val node = remember(savedTarget, ui.baseUrl) {
            com.aster.mobile.net.PairLink.displayNode(
                savedTarget.takeIf { it.startsWith("aster://") },
                ui.baseUrl.ifBlank { savedTarget },
            )
        }

        Text("当前节点", color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        Spacer(Modifier.height(6.dp))
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .border(1.dp, Piko.border, RoundedCornerShape(12.dp))
                .background(Piko.shell)
                .padding(start = 10.dp, top = 4.dp, bottom = 4.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    node.primary.ifBlank { "未配置" },
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                node.network?.let {
                    Text(
                        "网络 $it",
                        color = Piko.textMuted,
                        fontSize = 10.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (node.primary.isNotBlank()) {
                Box(
                    Modifier
                        .size(28.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .border(1.dp, Piko.hairline, RoundedCornerShape(8.dp))
                        .background(Piko.card)
                        .clickable {
                            clipboard.setText(androidx.compose.ui.text.AnnotatedString(node.primary))
                            copied = true
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                        "复制节点地址",
                        tint = if (copied) Piko.online else Piko.textMuted,
                        modifier = Modifier.size(13.dp),
                    )
                }
                Spacer(Modifier.width(4.dp))
            }
            PikoPillButton(if (testing) "测速中…" else "测速", PillStyle.Outline) {
                if (!testing) {
                    testing = true
                    testResult = null
                    vm.testConnection(null) {
                        testResult = it
                        testing = false
                    }
                }
            }
        }

        testResult?.let { result ->
            Spacer(Modifier.height(8.dp))
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .border(
                        1.dp,
                        if (result.ok) Piko.online.copy(alpha = 0.3f) else Piko.destructive.copy(alpha = 0.3f),
                        RoundedCornerShape(12.dp),
                    )
                    .background(
                        if (result.ok) Piko.online.copy(alpha = 0.1f) else Piko.destructive.copy(alpha = 0.1f)
                    )
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    if (result.ok) "连接成功 · 版本 ${result.version} · ${result.latencyMs} ms"
                    else "连接失败：${result.message}",
                    color = if (result.ok) Piko.online else Piko.destructive,
                    fontSize = 12.sp,
                )
            }
        }

        Spacer(Modifier.height(14.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(14.dp))

        if (!pairExpanded) {
            // Connected: the pair form stays folded until 更换节点 is tapped.
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                PikoPillButton("更换节点", PillStyle.Outline) { changeNode = true }
                PikoPillButton("断开", PillStyle.Destructive) { vm.disconnect() }
            }
        } else {
            Text("配对新节点", color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(6.dp))
            OutlinedTextField(
                value = pairInput,
                onValueChange = { pairInput = it },
                placeholder = {
                    Text("aster://pair?net=… 或 http://localhost:8787", color = Piko.textMuted, fontSize = 12.sp)
                },
                minLines = 2,
                shape = RoundedCornerShape(12.dp),
                textStyle = androidx.compose.ui.text.TextStyle(
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                ),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = Piko.composer,
                    unfocusedContainerColor = Piko.composer,
                    focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
                    unfocusedBorderColor = Piko.border,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            // Live green parse preview — mirrors the web ServerAddressForm line.
            preview?.let {
                Spacer(Modifier.height(6.dp))
                Text(
                    it,
                    color = Piko.online,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    lineHeight = 16.sp,
                )
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                PikoPillButton("粘贴", PillStyle.Outline) {
                    val clip = runCatching { clipboard.getText()?.text?.trim() }
                        .getOrNull().orEmpty()
                    if (clip.isNotEmpty()) pairInput = clip
                }
                PikoPillButton("测试", PillStyle.Outline, enabled = pairIsDirectUrl && !testing) {
                    testing = true
                    testResult = null
                    vm.testConnection(pairInput) {
                        testResult = it
                        testing = false
                    }
                }
                PikoPillButton("保存并连接", PillStyle.Primary, enabled = pairInput.isNotBlank()) {
                    if (pairInput.isNotBlank()) {
                        vm.pair(pairInput)
                        changeNode = false
                    }
                }
                if (savedTarget.isNotBlank()) {
                    PikoPillButton("断开", PillStyle.Destructive) { vm.disconnect() }
                }
            }
        }
    }
}

/** Radical Calm switch: 36×20dp track, 16dp thumb — monochrome, no M3 colors. */
@Composable
private fun PikoSwitch(checked: Boolean, onToggle: () -> Unit) {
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

/* ---------------- reply style ---------------- */

/**
 * 「回复风格」card — 2×2 equal-width preset grid + optional custom
 * supplement input + save. Mirrors web's ReplyStyleCard.
 */
@Composable
private fun ReplyStyleCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var loaded by remember { mutableStateOf(false) }
    var presets by remember { mutableStateOf<List<ReplyStylePresetDto>>(emptyList()) }
    var selected by remember { mutableStateOf("crisp") }
    var custom by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var savedFlash by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(ui.baseUrl) {
        val api = vm.apiClient() ?: return@LaunchedEffect
        try {
            val res = api.getReplyStyle()
            presets = res.presets
            selected = res.preset
            custom = res.customInstructions
            loaded = true
            error = null
        } catch (e: Exception) {
            error = (e as? ApiException)?.message ?: "加载失败"
        }
    }

    SectionCard(icon = Icons.Outlined.Tune, title = "回复风格") {
        if (presets.isNotEmpty()) {
            presets.chunked(2).forEach { row ->
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    row.forEach { preset ->
                        val active = preset.id == selected
                        Column(
                            Modifier
                                .weight(1f)
                                .heightIn(min = 68.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .border(
                                    1.dp,
                                    if (active) Piko.foreground.copy(alpha = 0.5f) else Piko.border,
                                    RoundedCornerShape(12.dp),
                                )
                                .background(
                                    if (active) Piko.foreground.copy(alpha = 0.08f) else Piko.shell
                                )
                                .clickable { selected = preset.id }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Text(
                                preset.label,
                                color = Piko.foreground,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            if (preset.summary.isNotBlank()) {
                                Text(
                                    preset.summary,
                                    color = Piko.textMuted,
                                    fontSize = 10.5.sp,
                                    lineHeight = 14.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    if (row.size == 1) Spacer(Modifier.weight(1f))
                }
                Spacer(Modifier.height(8.dp))
            }
        }
        if (!loaded && error == null) {
            Text("加载中…", color = Piko.textMuted, fontSize = 11.5.sp)
            Spacer(Modifier.height(8.dp))
        }
        error?.let {
            Text(it, color = Piko.textMuted, fontSize = 11.sp)
            Spacer(Modifier.height(8.dp))
        }
        OutlinedTextField(
            value = custom,
            onValueChange = { if (it.length <= 600) custom = it },
            placeholder = {
                Text(
                    "自定义风格补充（可选，如：技术问题直接给命令）",
                    color = Piko.textMuted,
                    fontSize = 12.sp,
                )
            },
            minLines = 2,
            shape = RoundedCornerShape(12.dp),
            textStyle = androidx.compose.ui.text.TextStyle(color = Piko.foreground, fontSize = 12.sp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = Piko.composer,
                unfocusedContainerColor = Piko.composer,
                focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
                unfocusedBorderColor = Piko.border,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(8.dp))
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Spacer(Modifier.weight(1f))
            if (savedFlash) {
                Text("已保存", color = Piko.online, fontSize = 11.sp)
            }
            PikoPillButton(
                if (saving) "保存中…" else "保存",
                PillStyle.Outline,
                enabled = loaded && !saving,
            ) {
                val api = vm.apiClient() ?: return@PikoPillButton
                saving = true
                savedFlash = false
                scope.launch {
                    try {
                        val res = api.updateReplyStyle(selected, custom)
                        presets = res.presets
                        selected = res.preset
                        custom = res.customInstructions
                        savedFlash = true
                    } catch (e: Exception) {
                        vm.toast((e as? ApiException)?.message ?: "保存失败")
                    }
                    saving = false
                }
            }
        }
    }
}

/* ---------------- eval captures ---------------- */

/**
 * 「评测样本」card — collapsed one-liner `Bad Case X · Golden Y`, 「查看」expands
 * a deletable recent-capture list. Mirrors web's EvalCapturesCard.
 */
@Composable
private fun EvalCapturesCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var items by remember { mutableStateOf<List<EvalCaptureRecord>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var expanded by remember { mutableStateOf(false) }
    var busyId by remember { mutableStateOf<String?>(null) }
    var tick by remember { mutableStateOf(0) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(ui.baseUrl, tick) {
        val api = vm.apiClient()
        if (api == null) {
            items = emptyList()
            return@LaunchedEffect
        }
        try {
            items = api.listEvalCaptures().items
            error = null
        } catch (e: Exception) {
            error = (e as? ApiException)?.message ?: "加载失败"
            items = emptyList()
        }
    }

    val list = items.orEmpty()
    val bad = list.count { it.verdict == "bad" }
    val good = list.count { it.verdict == "good" }

    SectionCard(icon = Icons.Outlined.Science, title = "评测样本") {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                "Bad Case $bad · Golden $good",
                color = Piko.textSecondary,
                fontSize = 12.5.sp,
                modifier = Modifier.weight(1f),
            )
            PikoPillButton(
                if (expanded) "收起" else "查看",
                PillStyle.Ghost,
                enabled = items != null,
            ) { expanded = !expanded }
        }
        if (error != null) {
            Spacer(Modifier.height(6.dp))
            Text(error.orEmpty(), color = Piko.textMuted, fontSize = 11.sp)
        }
        if (expanded) {
            Spacer(Modifier.height(10.dp))
            if (list.isEmpty() && error == null) {
                Text(
                    if (items == null) "加载中…" else "还没有样本——聊天里点 👎 或 ⭐",
                    color = Piko.textMuted,
                    fontSize = 11.5.sp,
                )
            }
            list.take(20).forEach { cap ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(vertical = 5.dp),
                ) {
                    MiniChip(
                        if (cap.verdict == "good") "Golden" else "Bad",
                        color = if (cap.verdict == "good") Piko.foreground else Piko.textSecondary,
                    )
                    Column(
                        Modifier.weight(1f).padding(horizontal = 8.dp),
                    ) {
                        val label = cap.tags.joinToString(" ") { evalTagLabel(it) }
                        val note = cap.note.orEmpty()
                        val preview = note.ifBlank {
                            label.ifBlank { cap.assistantOutput.orEmpty().take(40) }
                        }
                        Text(
                            preview,
                            color = Piko.foreground,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (note.isNotBlank() && label.isNotBlank()) {
                            Text(
                                label,
                                color = Piko.textMuted,
                                fontSize = 10.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    Icon(
                        Icons.Outlined.Delete,
                        contentDescription = "删除",
                        tint = Piko.textMuted,
                        modifier = Modifier
                            .size(24.dp)
                            .clip(CircleShape)
                            .clickable(enabled = busyId != cap.id) {
                                val api = vm.apiClient() ?: return@clickable
                                busyId = cap.id
                                scope.launch {
                                    try {
                                        api.deleteEvalCapture(cap.id)
                                        items = items.orEmpty().filterNot { it.id == cap.id }
                                    } catch (e: Exception) {
                                        vm.toast((e as? ApiException)?.message ?: "删除失败")
                                    }
                                    busyId = null
                                }
                            }
                            .padding(4.dp),
                    )
                }
            }
        }
    }
}
