package com.example.communicationassistant

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp

internal fun Modifier.persistentVerticalScroll(
    state: ScrollState,
    endInset: Dp = 6.dp,
    thumbWidth: Dp = 9.dp,
    thumbColor: Color = Color(0xFFD6D2BE),
    reverseScrolling: Boolean = false,
): Modifier = drawWithContent {
    drawContent()
    val range = state.maxValue
    if (range == 0 || range == Int.MAX_VALUE || size.height <= 0f) return@drawWithContent

    val width = thumbWidth.toPx()
    val inset = endInset.toPx()
    val thumbHeight = (size.height * (size.height / (size.height + range)))
        .coerceIn(24.dp.toPx().coerceAtMost(size.height), size.height)
    val fraction = state.value.toFloat() / range
    val progress = if (reverseScrolling) 1f - fraction else fraction
    val x = if (layoutDirection == LayoutDirection.Ltr) size.width - inset - width else inset
    drawRoundRect(
        color = thumbColor,
        topLeft = Offset(x, (size.height - thumbHeight) * progress),
        size = Size(width, thumbHeight),
        cornerRadius = CornerRadius(width / 2),
    )
}.verticalScroll(state, reverseScrolling = reverseScrolling)
