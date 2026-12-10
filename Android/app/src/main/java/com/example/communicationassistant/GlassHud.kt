package com.example.communicationassistant

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt

private const val TRANSCRIPT_LINES = 2
private const val TRANSCRIPT_LINE_CHARS = 60

internal data class GlassHudContent(
    val status: String,
    /** 自分の発話割合。集計できる発話がなければ null。 */
    val selfShare: Double?,
    val warning: String?,
    val transcript: List<String>,
    val feedbackLabel: String?,
    val feedback: String?,
    val urgentFeedback: Boolean,
)

/** グラス専用画面に出す内容。四隅それぞれに必要な最小限だけを選ぶ。 */
internal fun glassHudContent(state: SessionUiState): GlassHudContent {
    val live = state.phase.busy && !state.enrolling
    val status = when {
        state.phase == Phase.Connecting -> "接続中"
        state.phase == Phase.Finishing -> "集計中"
        live -> "会話中"
        else -> "待機中"
    }
    if (!live) return GlassHudContent(status, null, null, emptyList(), null, null, false)

    val result = state.result
    val speakers = result?.speakers.orEmpty()
    val selfShare = if (speakers.any { it.share > 0 }) {
        (speakers.firstOrNull { it.id == 0 }?.share ?: 0.0).coerceIn(0.0, 1.0)
    } else {
        null
    }
    val lines = buildList {
        result?.segments?.forEach { add("${speakerName(it.speaker)}：${it.text}") }
        result?.partialTranscript?.let { add(if (result.partialIsSelf) "自分：$it" else it) }
    }.takeLast(TRANSCRIPT_LINES).map { it.takeLast(TRANSCRIPT_LINE_CHARS) }
    val latest = state.liveFeedback.lastOrNull { it.category != FeedbackCategory.Balance }
    val category = latest?.category
    return GlassHudContent(
        status = status,
        selfShare = selfShare,
        warning = result?.warning?.detail()
            ?.takeIf { state.notificationSettings.allows(FeedbackItem(FeedbackCategory.Balance, it)) },
        transcript = lines,
        feedbackLabel = latest?.let { category?.label ?: "警告" },
        feedback = latest?.displayText(),
        urgentFeedback = category?.isAlert == true,
    )
}

private val HudWhite = Color.White
private val HudAccent = Color(0xFFFFC300)
private val HudMuted = Color(0xFFB8B8B8)

/**
 * 純黒の背景に、視界中央を空けて四隅だけを使う。
 * 余白と幅はウィンドウ寸法の比率で決め、縦横比が変わっても端で欠けないようにする。
 */
@Composable
internal fun GlassHudScreen(state: SessionUiState) {
    val content = glassHudContent(state)
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black)) {
        val horizontalMargin = maxWidth * 0.07f
        val verticalMargin = maxHeight * 0.10f
        val cornerWidth = maxWidth * 0.34f
        val bodySize = (maxHeight.value / 22f).coerceIn(14f, 40f).sp
        val labelSize = bodySize * 0.7f
        val corner = Modifier.width(cornerWidth)
        val insets = Modifier.padding(horizontal = horizontalMargin, vertical = verticalMargin)

        Box(Modifier.fillMaxSize().then(insets)) {
            Column(corner.align(Alignment.TopStart), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(content.status, color = HudMuted, fontSize = labelSize)
                content.selfShare?.let { share ->
                    SpeechShare(share, bodySize)
                }
            }
            if (content.warning != null) {
                Column(corner.align(Alignment.TopEnd), horizontalAlignment = Alignment.End) {
                    Text("警告", color = HudAccent, fontSize = labelSize)
                    Text(
                        content.warning, color = HudWhite, fontSize = bodySize, fontWeight = FontWeight.Bold,
                        maxLines = 3, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (content.transcript.isNotEmpty()) {
                Column(corner.align(Alignment.BottomStart)) {
                    Text("文字起こし", color = HudMuted, fontSize = labelSize)
                    content.transcript.forEach {
                        Text(it, color = HudWhite, fontSize = bodySize, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            if (content.feedback != null) {
                Column(corner.align(Alignment.BottomEnd), horizontalAlignment = Alignment.End) {
                    Text(
                        content.feedbackLabel.orEmpty(),
                        color = if (content.urgentFeedback) HudAccent else HudMuted,
                        fontSize = labelSize,
                    )
                    Text(
                        content.feedback, color = HudWhite, fontSize = bodySize,
                        maxLines = 4, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun SpeechShare(selfShare: Double, textSize: TextUnit) {
    val self = selfShare.coerceIn(0.0, 1.0)
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            "あなた ${percent(self)}  相手 ${percent(1 - self)}",
            color = HudWhite, fontSize = textSize, maxLines = 1, overflow = TextOverflow.Clip,
        )
        Row(Modifier.fillMaxWidth().height(6.dp)) {
            if (self > 0) Box(Modifier.weight(self.toFloat()).fillMaxSize().background(HudAccent))
            if (self < 1) Box(Modifier.weight((1 - self).toFloat()).fillMaxSize().background(HudMuted))
        }
    }
}

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"
