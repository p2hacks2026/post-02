package com.example.communicationassistant.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import com.example.communicationassistant.palette.AppPalette

private val FigmaColorScheme = lightColorScheme(
    primary = AppPalette.Navy,
    onPrimary = AppPalette.Cream,
    primaryContainer = AppPalette.Peach,
    onPrimaryContainer = AppPalette.Navy,
    inversePrimary = AppPalette.Peach,
    secondary = AppPalette.Wine,
    onSecondary = AppPalette.Cream,
    secondaryContainer = AppPalette.Peach,
    onSecondaryContainer = AppPalette.Navy,
    tertiary = AppPalette.Wine,
    onTertiary = AppPalette.Cream,
    tertiaryContainer = AppPalette.Peach,
    onTertiaryContainer = AppPalette.Navy,
    background = AppPalette.Cream,
    onBackground = AppPalette.Navy,
    surface = AppPalette.Cream,
    onSurface = AppPalette.Navy,
    surfaceVariant = AppPalette.Cream,
    onSurfaceVariant = AppPalette.Navy,
    surfaceTint = AppPalette.Navy,
    inverseSurface = AppPalette.Navy,
    inverseOnSurface = AppPalette.Cream,
    error = AppPalette.Wine,
    onError = AppPalette.Cream,
    errorContainer = AppPalette.Wine,
    onErrorContainer = AppPalette.Cream,
    outline = AppPalette.Navy,
    outlineVariant = AppPalette.Coral,
    surfaceBright = AppPalette.Cream,
    surfaceDim = AppPalette.Cream,
    surfaceContainerLowest = AppPalette.Cream,
    surfaceContainerLow = AppPalette.Cream,
    surfaceContainer = AppPalette.Cream,
    surfaceContainerHigh = AppPalette.Cream,
    surfaceContainerHighest = AppPalette.Cream,
)

@Composable
fun CommunicationAssistantTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = FigmaColorScheme,
        typography = Typography,
        content = content,
    )
}
