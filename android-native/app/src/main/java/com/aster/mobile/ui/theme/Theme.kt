package com.aster.mobile.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * "Piko Radical Calm" palette — a 1:1 port of `web/src/index.css`.
 * Obsidian monochrome dark (default) + daylight monochrome light, both built on
 * 1px hairline borders and capsule radii instead of elevation.
 */
class PikoColors(
    val background: Color,
    val foreground: Color,
    val card: Color,
    val cardForeground: Color,
    val popover: Color,
    val popoverForeground: Color,
    val primary: Color,
    val primaryForeground: Color,
    val secondary: Color,
    val secondaryForeground: Color,
    val muted: Color,
    val mutedForeground: Color,
    val accent: Color,
    val accentForeground: Color,
    val destructive: Color,
    val destructiveForeground: Color,
    val success: Color,
    val warning: Color,
    val border: Color,
    val input: Color,
    val ring: Color,
    val bubbleUser: Color,
    val bubbleUserForeground: Color,
    val codeBg: Color,
    val shell: Color,
    val stage: Color,
    val textSecondary: Color,
    val textMuted: Color,
    val online: Color,
    val attention: Color,
    val attentionBg: Color,
    val attentionBorder: Color,
    val attentionBadge: Color,
    val selected: Color,
    val composer: Color,
    val sendIdle: Color,
    val chip: Color,
    val chipBorder: Color,
    val systemCard: Color,
    val neutralBlock: Color,
    val inset: Color,
    val hairline: Color,
    /** Derived (no CSS token): readable hyperlink blue per palette. */
    val link: Color,
)

/** `.dark` — Monolithic Obsidian (default). */
val PikoDarkColors = PikoColors(
    background = Color(0xFF0B0B0D),
    foreground = Color(0xFFF4F4F5),
    card = Color(0xFF16161A),
    cardForeground = Color(0xFFF4F4F5),
    popover = Color(0xFF16161A),
    popoverForeground = Color(0xFFF4F4F5),
    primary = Color(0xFFFFFFFF),
    primaryForeground = Color(0xFF0B0B0D),
    secondary = Color(0xFF16161A),
    secondaryForeground = Color(0xFFF4F4F5),
    muted = Color(0xFF111114),
    mutedForeground = Color(0xFF8B8B94),
    accent = Color(0xFF1C1C21),
    accentForeground = Color(0xFFF4F4F5),
    destructive = Color(0xFFEF4444),
    destructiveForeground = Color(0xFFFFFFFF),
    success = Color(0xFF22C55E),
    warning = Color(0xFFF59E0B),
    border = Color(0xFF25252B),
    input = Color(0xFF25252B),
    ring = Color(0x38FFFFFF),
    bubbleUser = Color(0xFF3C3C3C),
    bubbleUserForeground = Color(0xFFF4F4F5),
    codeBg = Color(0xFF111114),
    shell = Color(0xFF111114),
    stage = Color(0xFF0B0B0D),
    textSecondary = Color(0xFFA1A1AA),
    textMuted = Color(0xFF8B8B94),
    online = Color(0xFF22C55E),
    attention = Color(0xFFF59E0B),
    attentionBg = Color(0xFF1D170D),
    attentionBorder = Color(0xFF423215),
    attentionBadge = Color(0x29F59E0B),
    selected = Color(0xFF1C1C21),
    composer = Color(0xFF141418),
    sendIdle = Color(0xFF25252B),
    chip = Color(0xFF16161A),
    chipBorder = Color(0xFF25252B),
    systemCard = Color(0xFF1B1B1B),
    neutralBlock = Color(0xFF52525B),
    inset = Color(0xFF141418),
    hairline = Color(0xFF1E1E24),
    link = Color(0xFF7EB8FF),
)

/** `:root` — Daylight Monochrome. */
val PikoLightColors = PikoColors(
    background = Color(0xFFFFFFFF),
    foreground = Color(0xFF111113),
    card = Color(0xFFFFFFFF),
    cardForeground = Color(0xFF111113),
    popover = Color(0xFFFFFFFF),
    popoverForeground = Color(0xFF111113),
    primary = Color(0xFF111113),
    primaryForeground = Color(0xFFFFFFFF),
    secondary = Color(0xFFF4F4F6),
    secondaryForeground = Color(0xFF111113),
    muted = Color(0xFFF7F7F9),
    mutedForeground = Color(0xFF71717A),
    accent = Color(0xFFEAEAEF),
    accentForeground = Color(0xFF111113),
    destructive = Color(0xFFDC2626),
    destructiveForeground = Color(0xFFFFFFFF),
    success = Color(0xFF16A34A),
    warning = Color(0xFFD97706),
    border = Color(0xFFE5E5EA),
    input = Color(0xFFDFDFE5),
    ring = Color(0x38111113),
    bubbleUser = Color(0xFFEAEAEF),
    bubbleUserForeground = Color(0xFF111113),
    codeBg = Color(0xFFF4F4F6),
    shell = Color(0xFFF7F7F9),
    stage = Color(0xFFFFFFFF),
    textSecondary = Color(0xFF52525B),
    textMuted = Color(0xFF71717A),
    online = Color(0xFF16A34A),
    attention = Color(0xFFD97706),
    attentionBg = Color(0xFFFEF7EC),
    attentionBorder = Color(0xFFF5DFB8),
    attentionBadge = Color(0xFFFEF3C7),
    selected = Color(0xFFEAEAEF),
    composer = Color(0xFFF5F5F7),
    sendIdle = Color(0xFFDFDFE5),
    chip = Color(0xFFF4F4F6),
    chipBorder = Color(0xFFDFDFE5),
    systemCard = Color(0xFFF4F4F6),
    neutralBlock = Color(0xFFA1A1AA),
    inset = Color(0xFFF4F4F6),
    hairline = Color(0xFFE5E5EA),
    link = Color(0xFF2563EB),
)

val LocalPikoColors = compositionLocalOf { PikoDarkColors }

/** Shorthand accessor: `Piko.border` inside composables. */
val Piko: PikoColors
    @Composable get() = LocalPikoColors.current

private fun materialScheme(dark: Boolean, c: PikoColors) =
    if (!dark) lightColorScheme(
        primary = c.primary,
        onPrimary = c.primaryForeground,
        secondary = c.secondary,
        onSecondary = c.secondaryForeground,
        background = c.background,
        onBackground = c.foreground,
        surface = c.card,
        onSurface = c.foreground,
        surfaceVariant = c.accent,
        onSurfaceVariant = c.textSecondary,
        outline = c.border,
        error = c.destructive,
        onError = c.destructiveForeground,
    ) else darkColorScheme(
        primary = c.primary,
        onPrimary = c.primaryForeground,
        secondary = c.secondary,
        onSecondary = c.secondaryForeground,
        background = c.background,
        onBackground = c.foreground,
        surface = c.card,
        onSurface = c.foreground,
        surfaceVariant = c.accent,
        onSurfaceVariant = c.textSecondary,
        outline = c.border,
        error = c.destructive,
        onError = c.destructiveForeground,
    )

@Composable
fun PikoTheme(dark: Boolean = true, content: @Composable () -> Unit) {
    val colors = if (dark) PikoDarkColors else PikoLightColors
    CompositionLocalProvider(LocalPikoColors provides colors) {
        MaterialTheme(colorScheme = materialScheme(dark, colors), content = content)
    }
}
