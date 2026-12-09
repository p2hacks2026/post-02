package com.example.communicationassistant

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.min
import kotlin.math.roundToInt

private val PanelColor = Color(0xFFF0F0F0)
private val SelfSpeechColor = Color(0xFFFFC400)
private val OtherSpeechColor = Color(0xFFB3B3B3)
private val PanelShape = RoundedCornerShape(20.dp)
private val ConversationDate = DateTimeFormatter.ofPattern("yyyy / MM / dd  HH:mm", Locale.ROOT)

@Composable
internal fun ConversationScreen(
    state: SessionUiState,
    changeServer: (String) -> Unit,
    changeMode: (CaptureMode) -> Unit,
    start: (Boolean) -> Unit,
    stop: () -> Unit,
    deleteVoiceProfile: () -> Unit,
    sendDummyNotification: (() -> Unit)?,
) {
    var selectedLogId by rememberSaveable { mutableStateOf<String?>(null) }
    var showSettings by rememberSaveable { mutableStateOf(false) }
    val active = state.phase.busy
    val recording = active && !state.enrolling
    val selectedLog = state.history.firstOrNull { it.result.id == selectedLogId }
    val homeScroll = rememberScrollState()
    val error = state.error ?: state.result?.error

    BackHandler(!recording && selectedLog != null) { selectedLogId = null }

    Scaffold(containerColor = Color.White, contentColor = Color.Black) { insets ->
        Box(Modifier.fillMaxSize().padding(insets)) {
            if (recording) {
                RecordingScreen(state, onStop = stop)
            } else if (selectedLog != null) {
                HistoryDetailScreen(selectedLog, onBack = { selectedLogId = null })
            } else {
                Column(
                    Modifier.widthIn(max = 520.dp).fillMaxSize()
                        .align(Alignment.TopCenter),
                ) {
                    val title = when (state.phase) {
                        Phase.Connecting -> "接続中"
                        Phase.Recording -> "声を録音中"
                        Phase.Finishing -> "登録中"
                        else -> "会話開始"
                    }
                    ConversationButton(
                        title = title,
                        hint = when {
                            state.phase == Phase.Recording -> "タップで録音終了"
                            !active && state.mode == CaptureMode.Microphone -> "録音音声をサーバーへ送信"
                            else -> null
                        },
                        onClick = { if (active) stop() else start(false) },
                        enabled = state.phase != Phase.Finishing,
                        color = if (active) PanelColor else Color(0xFFE6E6E6),
                        modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 30.dp),
                    )
                    Column(
                        Modifier.fillMaxWidth().weight(1f).verticalScroll(homeScroll)
                            .padding(horizontal = 39.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Spacer(Modifier.height(12.dp))
                        if (active && state.enrolling) {
                            Text("静かな場所で一人で約20秒話してください。")
                        } else if (!active) {
                            Text("過去の会話", fontSize = 19.sp, lineHeight = 23.sp)
                            Spacer(Modifier.height(7.dp))
                            if (error != null) Notice(error, urgent = true)
                            if (state.enrolling && state.phase == Phase.Complete) {
                                Notice("自分の声を登録しました", urgent = false)
                            }
                            if (state.history.isEmpty()) {
                                Text("会話の記録はまだありません。", style = MaterialTheme.typography.bodyMedium)
                            }
                            state.history.forEach { log ->
                                ConversationCard(
                                    title = log.startedAt.format(ConversationDate),
                                    onClick = { selectedLogId = log.result.id },
                                )
                            }
                            TextButton(onClick = { showSettings = true }) { Text("接続設定") }
                            if (sendDummyNotification != null) {
                                OutlinedButton(onClick = sendDummyNotification) {
                                    Text("ダミー通知を送信")
                                }
                            }
                        }
                        Spacer(Modifier.height(8.dp))
                    }
                }
            }
        }
    }

    if (showSettings) {
        val demo = state.mode == CaptureMode.Demo
        AlertDialog(
            onDismissRequest = { showSettings = false },
            title = { Text("接続設定") },
            text = {
                Column(
                    Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedTextField(
                        state.server, changeServer,
                        label = { Text("サーバーURL") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (state.server != DEPLOYED_SERVER_URL) {
                        TextButton(onClick = { changeServer(DEPLOYED_SERVER_URL) }) { Text("既定の接続先に戻す") }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        FilterChip(demo, { changeMode(CaptureMode.Demo) }, { Text("デモ") })
                        FilterChip(!demo, { changeMode(CaptureMode.Microphone) }, { Text("マイク") })
                    }
                    Text(
                        if (demo) "マイクを使わず、会話サンプルを解析します。"
                        else "録音中の音声をサーバー経由で文字起こしサービスに送信します。",
                    )
                    if (!demo) {
                        Text(if (state.voiceRegistered) "自分の声を登録済み" else "自分の声は未登録")
                        Text("静かな場所で、録音開始後に一人で約20秒話してください。")
                        OutlinedButton(onClick = {
                            showSettings = false
                            start(true)
                        }) {
                            Text(if (state.voiceRegistered) "自分の声を再登録" else "自分の声を登録")
                        }
                        if (state.voiceRegistered) {
                            TextButton(onClick = deleteVoiceProfile) { Text("登録を削除") }
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { showSettings = false }) { Text("閉じる") } },
        )
    }
}

@Composable
private fun ConversationCard(
    title: String,
    onClick: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 88.dp).clip(PanelShape).background(PanelColor)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 33.dp, end = 22.dp, top = 12.dp, bottom = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, Modifier.weight(1f), fontSize = 19.sp, lineHeight = 23.sp)
        Triangle(90f)
    }
}

@Composable
private fun HistoryDetailScreen(log: ConversationLog, onBack: () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxSize()
                .padding(horizontal = 39.dp, vertical = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            ConversationHeader("過去の会話", onBack)
            Column(
                Modifier.fillMaxWidth().clip(PanelShape).background(PanelColor)
                    .verticalScroll(rememberScrollState()).padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(log.startedAt.format(ConversationDate), fontSize = 19.sp, lineHeight = 23.sp)
                SpeechBalance(log.result.speakers)
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("要約", style = MaterialTheme.typography.titleMedium)
                    Text(log.result.summary ?: "要約はありません。")
                }
                ConversationFeedback(log.result, waiting = false)
                ConversationTranscript(log.result, live = false)
            }
        }
    }
}

@Composable
private fun Triangle(rotation: Float) {
    Image(
        painterResource(R.drawable.figma_triangle),
        contentDescription = null,
        modifier = Modifier.size(width = 24.dp, height = 21.dp).rotate(rotation),
    )
}

@Composable
private fun ConversationHeader(title: String, onBack: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        IconButton(onBack, modifier = Modifier.semantics {
            contentDescription = "ホームに戻る"
        }) {
            Triangle(-90f)
        }
        Text(title, fontSize = 19.sp, lineHeight = 23.sp)
    }
}

@Composable
private fun ConversationButton(
    title: String,
    hint: String?,
    onClick: () -> Unit,
    enabled: Boolean,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        color = color,
        contentColor = Color.Black,
        shape = RoundedCornerShape(75.dp),
        modifier = modifier.fillMaxWidth().heightIn(min = 127.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(
            Modifier.padding(horizontal = 20.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        ) {
            Text(title, fontSize = 31.sp, lineHeight = 38.sp)
            hint?.let { Text(it, fontSize = 13.sp, lineHeight = 16.sp) }
        }
    }
}

@Composable
private fun RecordingScreen(state: SessionUiState, onStop: () -> Unit) {
    var confirmStop by rememberSaveable { mutableStateOf(false) }
    val canStop = state.phase != Phase.Finishing
    val phaseText = when (state.phase) {
        Phase.Connecting -> "接続中"
        Phase.Finishing -> "集計中"
        else -> "会話中"
    }

    BackHandler { if (canStop) confirmStop = true }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxSize(),
        ) {
            ConversationButton(
                title = phaseText,
                hint = "タップで会話終了".takeIf { state.phase == Phase.Recording },
                onClick = { confirmStop = true },
                enabled = canStop,
                color = PanelColor,
                modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 30.dp),
            )
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                    .padding(horizontal = 39.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                state.startedAt?.let {
                    Text(it.format(ConversationDate), fontSize = 19.sp, lineHeight = 23.sp)
                }
                SpeechBalance(state.result?.speakers.orEmpty())
                ConversationFeedback(state.result, waiting = true)
                state.result?.let { ConversationTranscript(it, live = true) }
            }
        }
    }

    if (confirmStop && canStop) {
        AlertDialog(
            onDismissRequest = { confirmStop = false },
            title = { Text("会話を終了しますか？") },
            dismissButton = { TextButton(onClick = { confirmStop = false }) { Text("続ける") } },
            confirmButton = {
                TextButton(onClick = {
                    confirmStop = false
                    onStop()
                }) { Text("終了する") }
            },
        )
    }
}

@Composable
private fun SpeechBalance(speakers: List<Speaker>) {
    val hasSpeech = speakers.any { it.share > 0 }
    val selfShare = (speakers.firstOrNull { it.id == 0 }?.share ?: 0.0).coerceIn(0.0, 1.0)
    val otherShare = speakers.filter { it.id != 0 }.sumOf { it.share }.coerceIn(0.0, 1.0)
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("発話割合", style = MaterialTheme.typography.titleMedium)
        Canvas(Modifier.fillMaxWidth().height(30.dp).clip(PanelShape)) {
            drawRect(if (hasSpeech) OtherSpeechColor else PanelColor)
            val divider = size.width * selfShare.toFloat()
            val wave = min(4.dp.toPx(), min(divider, size.width - divider))
            drawPath(
                Path().apply {
                    moveTo(0f, 0f)
                    lineTo(divider, 0f)
                    cubicTo(divider + wave, size.height / 3f, divider - wave, size.height * 2f / 3f, divider, size.height)
                    lineTo(0f, size.height)
                    close()
                },
                SelfSpeechColor,
            )
        }
        Text(
            if (hasSpeech) "自分 ${percent(selfShare)}  ·  その他 ${percent(otherShare)}"
            else "集計できる発話がまだありません。",
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

internal fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

@Composable
private fun ConversationFeedback(result: SessionResult?, waiting: Boolean) {
    val feedback = (listOfNotNull(result?.aiAnswer) +
        (result?.feedback ?: listOfNotNull(result?.warning?.message()))).distinct()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("フィードバック", style = MaterialTheme.typography.titleMedium)
        if (feedback.isEmpty()) {
            Text(
                if (waiting) "フィードバックはまだありません。" else "フィードバックはありません。",
            )
        }
        feedback.forEach { Notice(it, urgent = false) }
    }
}


@Composable
private fun ConversationTranscript(result: SessionResult, live: Boolean) {
    val segments = if (live) result.segments.takeLast(3) else result.segments
    val partial = result.partialTranscript.takeIf { live }
    if (segments.isEmpty() && partial == null) return

    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("文字起こし", style = MaterialTheme.typography.titleMedium)
        if (segments.isNotEmpty()) {
            Text(
                segments.joinToString("\n") { "${speakerName(it.speaker)}  ${it.text}" },
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        partial?.let {
            val label = if (result.partialIsSelf) "自分・認識中" else "認識中"
            Text("$label  $it", style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun Notice(message: String, urgent: Boolean) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = PanelShape,
        color = if (urgent) colors.errorContainer else PanelColor,
        contentColor = if (urgent) colors.onErrorContainer else Color.Black,
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Text(message, modifier = Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
    }
}

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

internal fun BalanceWarning.message() = "発話の偏り  ·  ${detail()}"

internal fun BalanceWarning.detail() = "${speakerName(speaker)}が${percent(share)}を占めています。"
