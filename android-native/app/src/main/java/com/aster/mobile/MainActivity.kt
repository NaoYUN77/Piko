package com.aster.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.state.ThemeMode
import com.aster.mobile.ui.PikoRoot
import com.aster.mobile.ui.theme.PikoTheme

class MainActivity : ComponentActivity() {

    private val vm: PikoViewModel by viewModels()

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            vm.setNotificationsGranted(granted)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        requestNotificationPermissionIfNeeded()
        handleDeepLink(intent)

        setContent {
            val ui by vm.ui.collectAsState()
            val dark = ThemeMode.resolveDark(ui.themeMode, isSystemInDarkTheme())
            // Transparent bars melt into the palette; icon contrast follows the
            // resolved theme — dark scrim icons for daylight, light scrim for obsidian.
            androidx.compose.runtime.DisposableEffect(dark) {
                enableEdgeToEdge(
                    statusBarStyle = if (dark) SystemBarStyle.dark(Color.TRANSPARENT)
                    else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
                    navigationBarStyle = if (dark) SystemBarStyle.dark(Color.TRANSPARENT)
                    else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
                )
                onDispose {}
            }
            PikoTheme(dark = dark) {
                PikoRoot(vm, onRequestNotifications = ::requestNotificationPermissionIfNeeded)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLink(intent)
    }

    /** `aster://pair?...` opened from a browser/chat → prefill + auto-pair. */
    private fun handleDeepLink(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme == "aster" && data.host == "pair") {
            runCatching { vm.pair(data.toString()) }
            intent.data = null
        }
    }

    override fun onResume() {
        super.onResume()
        // Foreground: park the native keep-alive SSE (the UI holds its own stream).
        AsterKeepAliveService.setAppForeground(true)
        vm.setNotificationsGranted(hasNotificationPermission())
        vm.onAppForeground()
    }

    override fun onPause() {
        super.onPause()
        // Backgrounded: mark viewModel so next onResume forces fresh SSE + history sync,
        // and wake the keep-alive worker instantly so alerts resume.
        vm.onAppBackground()
        AsterKeepAliveService.setAppForeground(false)
    }

    private fun hasNotificationPermission(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
