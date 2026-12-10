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
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.material3.Text
import com.example.communicationassistant.palette.AppPalette
import com.example.communicationassistant.palette.recordingTime
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchFeedback
import kotlin.math.roundToInt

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
        else -> WatchStartScreen(onStart)
    }
}

@Composable
private fun FeedbackScreen(feedback: WatchFeedback, stopping: Boolean, onStop: () -> Unit) {
    val speaker = feedback.displaySpeaker()
    val warning = feedback.warning
    val elapsed = recordingTime(feedback.recordingStartedAtMillis)
    val progress = if (speaker == null) {
        stringResource(R.string.waiting_for_speech)
    } else {
        val share = stringResource(R.string.speech_share_value, (speaker.share * 100).roundToInt())
        "${stringResource(R.string.speaker_share_label, speaker.name)} $share"
    }
    val stopLabel = stringResource(if (stopping) R.string.confirming_stop else R.string.end_conversation)
    val timeText = if (stopping) stopLabel else elapsed ?: stringResource(R.string.conversation_in_progress)

    BoxWithConstraints(
        Modifier.fillMaxSize().background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        val diameter = minOf(maxWidth, maxHeight)
        val unit = diameter / 480
        val density = LocalDensity.current
        fun font(designPixels: Int) = with(density) { (unit * designPixels).toSp() }

        Box(Modifier.size(diameter).clip(CircleShape)) {
            WatchRing(Modifier.align(Alignment.Center).size(unit * 464))
            if (speaker != null) {
                Canvas(Modifier.fillMaxSize()) {
                    val inset = size.width * (17.25f / 480)
                    val extent = size.width - 2 * inset
                    drawArc(
                        color = AppPalette.Coral,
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
                Modifier.align(Alignment.Center).size(unit * 248)
                    .semantics { stateDescription = progress }
                    .clickable(
                        enabled = feedback.recordingId != null && !stopping,
                        onClickLabel = stopLabel,
                        role = Role.Button,
                        onClick = onStop,
                    ),
            ) {
                Image(painterResource(R.drawable.watch_stop), stopLabel, Modifier.fillMaxSize())
                Text(
                    timeText,
                    modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 176),
                    color = Color.Black,
                    fontSize = font(if (elapsed != null && !stopping) 32 else 24),
                    lineHeight = font(38),
                )
            }

            warning?.let {
                Image(
                    painterResource(R.drawable.watch_warning_top),
                    contentDescription = null,
                    modifier = Modifier.offset(y = unit * -86).size(width = diameter, height = unit * 240),
                )
                Image(
                    painterResource(R.drawable.watch_warning_bottom),
                    contentDescription = null,
                    modifier = Modifier.offset(y = unit * 328).size(width = diameter, height = unit * 240)
                        .graphicsLayer { scaleY = -1f },
                )
                Box(Modifier.fillMaxSize().semantics { liveRegion = LiveRegionMode.Polite }) {
                    Text(
                        "!",
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 4),
                        color = Color.Black,
                        fontWeight = FontWeight.Black,
                        fontSize = font(64),
                        lineHeight = font(70),
                    )
                    Text(
                        stringResource(if (feedback.discriminationWarning) R.string.discrimination_warning else R.string.balance_warning),
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 75),
                        color = Color.Black,
                        fontFamily = FontFamily.Serif,
                        fontWeight = FontWeight.Black,
                        fontSize = font(48),
                        lineHeight = font(60),
                    )
                    Text(
                        it,
                        modifier = Modifier.align(Alignment.TopCenter).offset(y = unit * 365).width(unit * 304),
                        color = AppPalette.AlertYellow,
                        fontFamily = FontFamily.Serif,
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
private fun WatchRing(modifier: Modifier) {
    Image(
        painterResource(R.drawable.watch_ring),
        contentDescription = null,
        modifier = modifier.graphicsLayer {
            rotationZ = -94f
            scaleY = -1f
        },
    )
}

@Composable
private fun WatchStartScreen(onStart: () -> Unit) {
    BoxWithConstraints(
        Modifier.fillMaxSize().background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        val unit = minOf(maxWidth, maxHeight) / 480
        WatchRing(Modifier.size(unit * 464))
        Image(
            painterResource(R.drawable.watch_start),
            contentDescription = stringResource(R.string.start_conversation),
            modifier = Modifier.size(unit * 248).clip(CircleShape)
                .clickable(role = Role.Button, onClick = onStart),
        )
    }
}

@Composable
private fun WatchStatusScreen(
    title: Int,
    hint: Int? = null,
    needsAttention: Boolean = false,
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
                color = if (needsAttention) AppPalette.Peach else AppPalette.Cream,
                fontWeight = FontWeight.Bold,
                fontSize = font(44),
                lineHeight = font(54),
                textAlign = TextAlign.Center,
            )
            hint?.let {
                Text(
                    text = stringResource(it),
                    color = AppPalette.Cream,
                    fontSize = font(29),
                    lineHeight = font(40),
                    textAlign = TextAlign.Center,
                )
            }

        }
    }
}
