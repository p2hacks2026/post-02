package com.example.communicationassistant.wear

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.Text
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchFeedback
import kotlin.math.roundToInt

private val RatioColor = Color(0xFFFFC300)
private val CenterColor = Color(0xFFD6D6D6)

@Composable
internal fun AmbientConversationScreen(phoneReachable: Boolean?, feedback: WatchFeedback?, burnInOffset: Int) {
    val status = when {
        phoneReachable == null -> R.string.checking_phone
        !phoneReachable -> R.string.phone_disconnected
        feedback?.recording == true -> R.string.conversation_in_progress
        feedback?.busy == true -> R.string.phone_processing
        else -> R.string.before_conversation
    }
    Box(Modifier.fillMaxSize().background(Color.Black), contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.offset(
                x = if (burnInOffset < 2) (-3).dp else 3.dp,
                y = if (burnInOffset % 2 == 0) (-3).dp else 3.dp,
            ),
            verticalArrangement = Arrangement.spacedBy(4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(stringResource(status), color = Color.LightGray)
            if (status == R.string.conversation_in_progress && feedback != null) {
                Text(feedback.summary(), color = Color.LightGray)
                if (!feedback.warning.isNullOrBlank()) {
                    Text(stringResource(R.string.balance_warning), color = Color.LightGray)
                }
            }
        }
    }
}

@Composable
private fun WatchFeedback.summary(): String {
    val share = displaySpeaker()?.share
    return if (share == null) {
        stringResource(R.string.waiting_for_speech)
    } else {
        stringResource(R.string.ambient_speech_share, (share * 100).roundToInt())
    }
}

internal fun WatchFeedback.displaySpeaker() = speakers.firstOrNull { it.isSelf } ?: speakers.maxByOrNull { it.share }

@Composable
internal fun WatchScreen(
    phoneReachable: Boolean?,
    feedback: WatchFeedback?,
    pendingCommand: WatchCommand? = null,
    onStart: () -> Unit = {},
    onStop: () -> Unit = {},
) {
    when {
        phoneReachable == null -> WatchStatusScreen(R.string.checking_phone)
        !phoneReachable -> WatchStatusScreen(
            R.string.phone_disconnected,
            R.string.phone_disconnected_hint,
            needsAttention = true,
        )
        feedback?.recording == true -> FeedbackScreen(feedback, pendingCommand == WatchCommand.Stop, onStop)
        pendingCommand == WatchCommand.Start -> WatchStatusScreen(R.string.confirming_start)
        feedback?.busy == true -> WatchStatusScreen(R.string.phone_processing)
        else -> WatchStatusScreen(
            R.string.before_conversation,
            R.string.before_conversation_hint,
            onStart = onStart,
        )
    }
}

@Composable
private fun FeedbackScreen(feedback: WatchFeedback, stopping: Boolean, onStop: () -> Unit) {
    val speaker = feedback.displaySpeaker()
    val warning = feedback.warning
    BoxWithConstraints(
        modifier = Modifier.fillMaxSize().background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        val diameter = minOf(maxWidth, maxHeight)
        val unit = diameter / 480
        val density = LocalDensity.current
        fun font(designPixels: Int) = with(density) { (unit * designPixels).toSp() }

        val stopLabel = stringResource(if (stopping) R.string.confirming_stop else R.string.end_conversation)
        val canStop = feedback.recordingId != null && !stopping
        Box(Modifier.size(diameter).clip(CircleShape)) {
            Image(
                painter = painterResource(R.drawable.watch_track),
                contentDescription = null,
                modifier = Modifier.align(Alignment.Center).size(unit * 464).graphicsLayer {
                    rotationZ = -94f
                    scaleY = -1f
                },
            )
            if (speaker != null) {
                Canvas(Modifier.fillMaxSize()) {
                    val inset = size.width * (17.25f / 480)
                    val extent = size.width - 2 * inset
                    drawArc(
                        color = RatioColor,
                        startAngle = -90f,
                        sweepAngle = speaker.share.toFloat() * 360f,
                        useCenter = false,
                        topLeft = Offset(inset, inset),
                        size = Size(extent, extent),
                        style = Stroke(width = size.width * (18.5f / 480)),
                    )
                }
            }

            Box(
                modifier = Modifier.align(Alignment.Center).size(unit * 240).clip(CircleShape)
                    .background(CenterColor)
                    .clickable(enabled = canStop, onClickLabel = stopLabel, role = Role.Button, onClick = onStop),
                contentAlignment = Alignment.Center,
            ) {
                Column(Modifier.width(unit * 200), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(
                        text = stringResource(R.string.conversation_in_progress),
                        color = Color.Black,
                        fontWeight = FontWeight.Bold,
                        fontSize = font(if (warning == null) 28 else 24),
                        lineHeight = font(30),
                    )
                    if (speaker == null) {
                        Text(
                            text = stringResource(R.string.waiting_for_speech),
                            color = Color.Black,
                            fontSize = font(26),
                            lineHeight = font(38),
                            textAlign = TextAlign.Center,
                        )
                    } else {
                        Text(
                            text = stringResource(R.string.speech_share_value, (speaker.share * 100).roundToInt()),
                            color = Color.Black,
                            fontWeight = FontWeight.Bold,
                            fontSize = font(if (warning == null) 62 else 52),
                            lineHeight = font(if (warning == null) 68 else 58),
                        )
                        Text(
                            text = stringResource(R.string.speaker_share_label, speaker.name),
                            color = Color.Black,
                            fontSize = font(26),
                            lineHeight = font(if (warning == null) 34 else 30),
                            textAlign = TextAlign.Center,
                        )
                    }
                    if (feedback.recordingId != null) {
                        Text(
                            text = stopLabel,
                            color = Color.Black,
                            fontWeight = FontWeight.Bold,
                            fontSize = font(26),
                            lineHeight = font(if (warning == null) 34 else 30),
                        )
                    }
                }
            }

            if (warning != null) {
                Image(
                    painter = painterResource(R.drawable.watch_alert),
                    contentDescription = null,
                    modifier = Modifier.offset(y = unit * -86).size(width = diameter, height = unit * 240),
                )
                Image(
                    painter = painterResource(R.drawable.watch_footer),
                    contentDescription = null,
                    modifier = Modifier.offset(y = unit * 328).size(width = diameter, height = unit * 240)
                        .graphicsLayer { scaleY = -1f },
                )
                Box(
                    modifier = Modifier.fillMaxSize().semantics { liveRegion = LiveRegionMode.Polite },
                ) {
                    Text(
                        text = "!",
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 4),
                        color = Color.Black,
                        fontWeight = FontWeight.Black,
                        fontSize = font(64),
                        lineHeight = font(70),
                    )
                    Text(
                        text = stringResource(R.string.balance_warning),
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 75),
                        color = Color.Black,
                        fontWeight = FontWeight.Black,
                        fontSize = font(48),
                        lineHeight = font(60),
                    )
                    Text(
                        text = warning,
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 363).width(unit * 304),
                        color = RatioColor,
                        fontWeight = FontWeight.Bold,
                        fontSize = font(29),
                        lineHeight = font(35),
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun WatchStatusScreen(
    title: Int,
    hint: Int? = null,
    needsAttention: Boolean = false,
    onStart: (() -> Unit)? = null,
) {
    BoxWithConstraints(
        modifier = Modifier.fillMaxSize().background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        val diameter = minOf(maxWidth, maxHeight)
        val unit = diameter / 480
        val density = LocalDensity.current
        fun font(designPixels: Int) = with(density) { (unit * designPixels).toSp() }

        Column(
            modifier = Modifier.width(diameter * 0.68f).semantics { liveRegion = LiveRegionMode.Polite },
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(unit * 20),
        ) {
            Text(
                text = stringResource(title),
                color = if (needsAttention) RatioColor else Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = font(44),
                lineHeight = font(54),
                textAlign = TextAlign.Center,
            )
            hint?.let {
                Text(
                    text = stringResource(it),
                    color = CenterColor,
                    fontSize = font(29),
                    lineHeight = font(40),
                    textAlign = TextAlign.Center,
                )
            }
            if (onStart != null) {
                Button(
                    onClick = onStart,
                    colors = ButtonDefaults.buttonColors(containerColor = RatioColor, contentColor = Color.Black),
                ) {
                    Text(stringResource(R.string.start_conversation))
                }
            }
        }
    }
}
