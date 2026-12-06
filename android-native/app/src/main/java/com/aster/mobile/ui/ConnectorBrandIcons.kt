package com.aster.mobile.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import com.aster.mobile.R
import com.aster.mobile.ui.theme.LocalPikoColors
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors

/** Connector ids the app ships — order matches the flat list in ConnectorsScreen. */
val CONNECTOR_IDS: List<Pair<String, String>> = listOf(
    "github" to "GitHub",
    "gmail" to "Gmail",
    "google_calendar" to "Google Calendar",
    "google_drive" to "Google Drive",
    "outlook" to "Outlook",
    "linear" to "Linear",
    "notion" to "Notion",
    "feishu" to "飞书",
    "slack" to "Slack",
    "discord" to "Discord",
    "spotify" to "Spotify",
)

@DrawableRes
private fun connectorDrawable(provider: String): Int? = when (provider) {
    "github" -> R.drawable.ic_connector_github
    "gmail" -> R.drawable.ic_connector_gmail
    "google_calendar" -> R.drawable.ic_connector_google_calendar
    "google_drive" -> R.drawable.ic_connector_google_drive
    "outlook" -> R.drawable.ic_connector_outlook
    "linear" -> R.drawable.ic_connector_linear
    "notion" -> R.drawable.ic_connector_notion
    "feishu" -> R.drawable.ic_connector_feishu
    "slack" -> R.drawable.ic_connector_slack
    "discord" -> R.drawable.ic_connector_discord
    "spotify" -> R.drawable.ic_connector_spotify
    else -> null
}

/**
 * 36dp hairline-bordered brand tile rendering official vector brand marks.
 * Monochrome marks (GitHub, Notion) invert on obsidian so contrast stays crisp.
 */
@Composable
fun ConnectorBrandIcon(provider: String, modifier: Modifier = Modifier) {
    val dark = LocalPikoColors.current === PikoDarkColors
    val resId = connectorDrawable(provider)
    val monochromeTint = if (dark && (provider == "github" || provider == "notion")) {
        ColorFilter.tint(Color(0xFFF4F4F5))
    } else {
        null
    }
    Box(
        modifier
            .size(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .border(1.dp, Piko.border, RoundedCornerShape(10.dp))
            .background(Piko.card),
        contentAlignment = Alignment.Center,
    ) {
        if (resId != null) {
            Image(
                painter = painterResource(resId),
                contentDescription = null,
                contentScale = ContentScale.Fit,
                colorFilter = monochromeTint,
                modifier = Modifier.size(22.dp),
            )
        } else {
            Icon(
                imageVector = Icons.Outlined.Link,
                contentDescription = null,
                tint = Piko.textMuted,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}
