package com.bridge.mobile.app

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf

val LocalPalette = staticCompositionLocalOf { Palette.Dark }

fun Look.palette(systemDark: Boolean): Palette = when (this) {
    Look.System -> if (systemDark) Palette.Dark else Palette.Light
    Look.Light -> Palette.Light
    Look.Dark -> Palette.Dark
    Look.Midnight -> Palette.Midnight
    Look.Aurora -> Palette.Aurora
    Look.Amoled -> Palette.Amoled
    Look.Contrast -> Palette.Contrast
}

/** The colours of Bridge's themes (generated from the desktop's table), as Material's roles. */
@Composable
fun BridgeTheme(look: Look, content: @Composable () -> Unit) {
    val p = look.palette(isSystemInDarkTheme())
    val light = p == Palette.Light
    val roles = if (light) {
        lightColorScheme(
            primary = p.chosenEdge, onPrimary = p.ground, primaryContainer = p.chosen, onPrimaryContainer = p.text,
            secondaryContainer = p.marked, onSecondaryContainer = p.text,
            background = p.ground, onBackground = p.text, surface = p.ground, onSurface = p.text,
            surfaceVariant = p.raised, onSurfaceVariant = p.muted, surfaceContainer = p.panel,
            surfaceContainerHigh = p.raised, surfaceContainerHighest = p.field,
            outline = p.edge, outlineVariant = p.line, error = p.bad, onError = p.ground,
        )
    } else {
        darkColorScheme(
            primary = p.chosenEdge, onPrimary = p.ground, primaryContainer = p.chosen, onPrimaryContainer = p.text,
            secondaryContainer = p.marked, onSecondaryContainer = p.text,
            background = p.ground, onBackground = p.text, surface = p.ground, onSurface = p.text,
            surfaceVariant = p.raised, onSurfaceVariant = p.muted, surfaceContainer = p.panel,
            surfaceContainerHigh = p.raised, surfaceContainerHighest = p.field,
            outline = p.edge, outlineVariant = p.line, error = p.bad, onError = p.ground,
        )
    }
    CompositionLocalProvider(LocalPalette provides p) {
        MaterialTheme(colorScheme = roles, content = content)
    }
}
