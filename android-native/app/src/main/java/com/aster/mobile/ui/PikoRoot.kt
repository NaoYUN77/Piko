package com.aster.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ViewSidebar
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko

private data class NavItem(val label: String, val icon: ImageVector)

private val NAV_ITEMS = listOf(
    NavItem("对话", Icons.Outlined.ChatBubbleOutline),
    NavItem("工作台", Icons.AutoMirrored.Outlined.ViewSidebar),
    NavItem("连接", Icons.Outlined.Link),
    NavItem("用量", Icons.Outlined.BarChart),
    NavItem("设置", Icons.Outlined.Settings),
)

/**
 * Route decision — pair form vs. main scaffold. Pure and unit-tested: a missing
 * CONNECTING branch here once dropped the UI into ChatScreen while `api` was
 * still null (the force-unwrapped api NPE crash).
 *
 * - CONNECTING without an established session (no baseUrl, no cached messages)
 *   stays on [PairScreen] so the spinner and phase text remain visible.
 * - CONNECTING with a previous session (SWR cache or a live baseUrl from an
 *   earlier connect in this process) opens chat instantly.
 */
internal fun shouldShowPairScreen(
    connection: PikoViewModel.ConnectionState,
    baseUrl: String,
    hasCachedMessages: Boolean,
): Boolean = when (connection) {
    PikoViewModel.ConnectionState.UNPAIRED,
    PikoViewModel.ConnectionState.ERROR -> true
    PikoViewModel.ConnectionState.CONNECTING -> baseUrl.isBlank() && !hasCachedMessages
    PikoViewModel.ConnectionState.CONNECTED -> false
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PikoRoot(vm: PikoViewModel, onRequestNotifications: () -> Unit = {}) {
    val ui by vm.ui.collectAsState()
    var tab by rememberSaveable { mutableStateOf(0) }
    var browserFullScreen by rememberSaveable { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    val imeVisible = WindowInsets.isImeVisible

    val workbenchAlerts = ui.approvals.size + ui.pendingSecrets.size +
        (if (ui.handoff?.status == "pending") 1 else 0)
    val workbenchActive = ui.subagents.size + ui.queue.size +
        (if (ui.browser?.let { it.running != false && it.connected } == true) 1 else 0)

    LaunchedEffect(ui.toast) {
        ui.toast?.let { snackbar.showSnackbar(it) }
    }

    if (shouldShowPairScreen(ui.connection, ui.baseUrl, ui.serverMessages.isNotEmpty())) {
        val savedTarget = remember { vm.savedPairTarget() }
        PairScreen(
            ui = ui,
            savedTarget = savedTarget,
            onPair = vm::pair,
            onDismissError = vm::clearError,
        )
        return
    }

    Scaffold(
        // Lifting the whole scaffold (content + bottom bar) above the IME keeps the
        // composer flush with the keyboard — no nav-bar-sized gap, no double padding.
        modifier = Modifier.imePadding(),
        containerColor = Piko.stage,
        snackbarHost = {
            SnackbarHost(snackbar) { data ->
                Snackbar(
                    data,
                    containerColor = Piko.card,
                    contentColor = Piko.foreground,
                )
            }
        },
        // While the soft keyboard is up the nav capsule yields its space back to the
        // composer — the scaffold already rides on imePadding, so the capsule would
        // otherwise sit on top of the IME and waste vertical space.
        bottomBar = {
            // The full-screen browser overlay owns the whole window — the nav
            // capsule yields so the remote keyboard bar can sit flush above Gboard.
            if (!imeVisible && !browserFullScreen) {
                FloatingCapsuleNavBar(
                    selected = tab,
                    workbenchAlertCount = workbenchAlerts,
                    workbenchActiveCount = workbenchActive,
                    onSelect = { tab = it },
                )
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when (tab) {
                0 -> ChatScreen(
                    vm,
                    ui,
                    onRequestNotifications,
                    onBrowserFullScreenChange = { browserFullScreen = it },
                )
                1 -> WorkbenchScreen(
                    vm,
                    ui,
                    onBrowserFullScreenChange = { browserFullScreen = it },
                )
                2 -> ConnectorsScreen(vm, ui)
                3 -> UsageScreen(vm, ui)
                else -> SettingsScreen(vm, ui)
            }
        }
    }
}

/**
 * Floating translucent capsule navigation bar matching the top floating Piko
 * capsule: rounded pill surface with inner active-tab highlight and subtle
 * badge dot on 工作台 when approvals or active tasks are present.
 */
@Composable
private fun FloatingCapsuleNavBar(
    selected: Int,
    workbenchAlertCount: Int,
    workbenchActiveCount: Int,
    onSelect: (Int) -> Unit,
) {
    Box(
        Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(start = 12.dp, end = 12.dp, top = 0.dp, bottom = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = Piko.card.copy(alpha = 0.86f),
            border = BorderStroke(1.dp, Piko.border.copy(alpha = 0.82f)),
            shadowElevation = 10.dp,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 6.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NAV_ITEMS.forEachIndexed { i, item ->
                    val active = selected == i
                    val showAlertDot = i == 1 && workbenchAlertCount > 0
                    val showActiveDot = i == 1 && !showAlertDot && workbenchActiveCount > 0
                    Column(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(999.dp))
                            .background(
                                if (active) Piko.foreground.copy(alpha = 0.11f) else Color.Transparent,
                            )
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) { onSelect(i) }
                            .padding(vertical = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(contentAlignment = Alignment.TopEnd) {
                            Icon(
                                item.icon,
                                contentDescription = item.label,
                                tint = if (active) Piko.foreground else Piko.textMuted,
                                modifier = Modifier.size(19.dp),
                            )
                            if (showAlertDot || showActiveDot) {
                                Box(
                                    Modifier
                                        .offset(x = 4.dp, y = (-2).dp)
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(if (showAlertDot) Piko.attention else Piko.online),
                                )
                            }
                        }
                        Spacer(Modifier.height(2.dp))
                        Text(
                            item.label,
                            color = if (active) Piko.foreground else Piko.textMuted,
                            fontSize = 10.5.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
        }
    }
}
