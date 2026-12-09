package com.example.communicationassistant

import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.communicationassistant.palette.AppPalette
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

private val SpeakerColors = listOf(AppPalette.Coral, AppPalette.Navy, AppPalette.Peach, AppPalette.Wine)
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
    var expanded by rememberSaveable { mutableStateOf<String?>(null) }
    var showRecording by rememberSaveable { mutableStateOf(false) }
    var showSettings by rememberSaveable { mutableStateOf(false) }
    val active = state.phase.busy
    val recording = active && showRecording
    val error = state.error ?: state.result?.error

    LaunchedEffect(active) {
        if (!active) showRecording = false
    }
    BackHandler(recording || (!active && expanded != null)) {
        if (recording) showRecording = false else expanded = null
    }

    Scaffold { insets ->
        Box(Modifier.fillMaxSize().padding(insets)) {
            if (recording) {
                RecordingScreen(state, onBack = { showRecording = false })
            } else {
                Column(
                    Modifier.widthIn(max = 520.dp).fillMaxSize()
                        .align(Alignment.TopCenter),
                ) {
                    val title = when (state.phase) {
                        Phase.Connecting -> "接続中"
                        Phase.Recording -> if (state.enrolling) "声を録音中" else "会話中"
                        Phase.Finishing -> if (state.enrolling) "登録中" else "集計中"
                        else -> "会話開始"
                    }
                    Surface(
                        onClick = {
                            if (active) stop() else start(false)
                        },
                        enabled = state.phase != Phase.Finishing,
                        color = if (active) AppPalette.Peach else AppPalette.Coral,
                        contentColor = if (active) AppPalette.Navy else AppPalette.Cream,
                        shape = RoundedCornerShape(75.dp),
                        modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 30.dp)
                            .fillMaxWidth().heightIn(min = 127.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Text(
                                title,
                                fontSize = 31.sp,
                                lineHeight = 38.sp,
                                modifier = if (state.phase == Phase.Recording) {
                                    Modifier.padding(bottom = 12.dp)
                                } else {
                                    Modifier
                                },
                            )
                            if (state.phase == Phase.Recording) {
                                Text(
                                    if (state.enrolling) "タップで録音終了" else "タップで会話終了", fontSize = 13.sp, lineHeight = 16.sp,
                                    modifier = Modifier.align(Alignment.TopCenter).padding(top = 83.dp),
                                )
                            }
                        }
                    }
                    Column(
                        Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                            .padding(horizontal = 39.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Spacer(Modifier.height(if (active) 64.dp else 12.dp))
                        if (active && state.enrolling) {
                            Text("静かな場所で一人で約20秒話してください。")
                        } else if (active) {
                            ConversationCard(
                                title = state.startedAt?.format(ConversationDate) ?: title,
                                onClick = { showRecording = true },
                            )
                            state.result?.let { result ->
                                if (result.realtime) LiveTranscript(result)
                                result.warning?.let { warning ->
                                    Notice(warning.message(), urgent = false)
                                }
                                result.speakers.forEach { SpeakerCard(it) }
                            }
                        } else {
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
                                val open = expanded == log.result.id
                                ConversationCard(
                                    title = log.startedAt.format(ConversationDate),
                                    expanded = open,
                                    onClick = { expanded = if (open) null else log.result.id },
                                ) { ResultDetails(log.result) }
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
    expanded: Boolean? = null,
    details: @Composable () -> Unit = {},
) {
    Column(
        Modifier.fillMaxWidth().clip(PanelShape)
            .background(MaterialTheme.colorScheme.surface)
            .border(1.dp, AppPalette.Coral, PanelShape)
            .animateContentSize(),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = if (expanded == true) 72.dp else 88.dp)
                .clickable(role = Role.Button, onClick = onClick)
                .semantics {
                    if (expanded != null) stateDescription = if (expanded) "展開済み" else "折りたたみ済み"
                }
                .padding(
                    start = 33.dp, end = 22.dp,
                    top = if (expanded == true) 20.dp else 12.dp,
                    bottom = if (expanded == true) 4.dp else 12.dp,
                ),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(title, Modifier.weight(1f), fontSize = 19.sp, lineHeight = 23.sp)
            Triangle(if (expanded == true) 180f else 90f)
        }
        if (expanded == true) {
            Column(
                Modifier.heightIn(max = 418.dp).verticalScroll(rememberScrollState())
                    .padding(horizontal = 36.dp),
            ) { details() }
            Spacer(Modifier.height(49.dp))
        }
    }
}

@Composable
private fun Triangle(rotation: Float) {
    Image(
        painterResource(R.drawable.figma_triangle),
        contentDescription = null,
        colorFilter = ColorFilter.tint(AppPalette.Wine),
        modifier = Modifier.size(width = 24.dp, height = 21.dp).rotate(rotation),
    )
}

@Composable
private fun RecordingScreen(state: SessionUiState, onBack: () -> Unit) {
    val result = state.result
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(start = 39.dp, end = 39.dp, top = 76.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onBack, modifier = Modifier.semantics {
                contentDescription = "ホームに戻る"
            }) {
                Box(Modifier.padding(start = 14.dp)) { Triangle(-90f) }
            }
            Text(state.startedAt?.format(ConversationDate).orEmpty(), fontSize = 19.sp, lineHeight = 23.sp)
        }
        Spacer(Modifier.height(0.dp))
        Row(
            Modifier.fillMaxWidth().height(30.dp).clip(PanelShape)
                .background(AppPalette.Cream).border(1.dp, AppPalette.Wine, PanelShape),
        ) {
            result?.speakers?.filter { it.share > 0 }?.forEachIndexed { index, speaker ->
                Box(Modifier.weight(speaker.share.toFloat()).fillMaxHeight().background(SpeakerColors[index % SpeakerColors.size]))
            }
        }
        val phaseText = when (state.phase) {
            Phase.Connecting -> "接続中"
            Phase.Finishing -> "送信・解析を完了中"
            else -> if (state.mode == CaptureMode.Demo) "デモ送信中" else "録音・送信中"
        }
        Text(phaseText, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        if (result != null) {
            Text("送信済み ${clock(result.receivedSeconds)}  ·  解析済み ${clock(result.analyzedSeconds)}")
            if (result.realtime) LiveTranscript(result)
            ResultDetails(result)
        }
    }
}

@Composable
private fun LiveTranscript(result: SessionResult) {
    val partial = result.partialTranscript.isNotBlank()
    val latest = result.transcript.lastOrNull()
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            when {
                partial && result.partialIsSelf -> "文字起こし中（暫定） · 自分"
                partial -> "文字起こし中（暫定）"
                latest != null -> "直近の文字起こし · ${speakerName(latest.speaker)}"
                else -> "文字起こし中"
            },
            style = MaterialTheme.typography.titleMedium,
        )
        Text(
            if (partial) result.partialTranscript else latest?.text ?: "音声を認識するとここに表示されます。",
            style = MaterialTheme.typography.bodyLarge,
        )
    }
}

internal fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

@Composable
private fun ResultDetails(result: SessionResult) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        result.warning?.let { warning ->
            Notice(warning.message(), urgent = false)
        }
        if (result.speakers.isEmpty()) {
            Text(
                when {
                    result.analyzedSeconds > 0 -> "発話を検出できませんでした。"
                    result.status == "complete" -> "集計できる発話がありません。"
                    else -> "最初の解析結果を待っています。"
                },
            )
        } else {
            Text("話者別の集計", style = MaterialTheme.typography.titleMedium)
            result.speakers.forEach { SpeakerCard(it) }
        }
        Text("文字起こし", style = MaterialTheme.typography.titleMedium)
        if (result.transcript.isEmpty()) Text("表示できる文字起こしはまだありません。")
        result.transcript.asReversed().forEach { line ->
            Text("${clock(line.start)}  ·  ${speakerName(line.speaker)}", style = MaterialTheme.typography.labelLarge)
            Text(line.text, style = MaterialTheme.typography.bodyLarge)
        }
    }
}


@Composable
private fun Notice(message: String, urgent: Boolean) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = PanelShape,
        color = if (urgent) colors.errorContainer else colors.surface,
        contentColor = if (urgent) colors.onErrorContainer else colors.onSurface,
        border = if (urgent) null else BorderStroke(1.dp, AppPalette.Coral),
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Text(message, modifier = Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
    }
}

@Composable
private fun SpeakerCard(speaker: Speaker) {
    OutlinedCard(
        shape = PanelShape,
        border = BorderStroke(1.dp, AppPalette.Coral),
        colors = CardDefaults.outlinedCardColors(
            containerColor = AppPalette.Cream,
            contentColor = AppPalette.Navy,
        ),
    ) {
        Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(speakerName(speaker.id), style = MaterialTheme.typography.titleMedium)
                Text(percent(speaker.share), style = MaterialTheme.typography.titleMedium)
            }
            LinearProgressIndicator(
                progress = { speaker.share.toFloat() },
                modifier = Modifier.fillMaxWidth(),
                color = AppPalette.Coral,
                trackColor = AppPalette.Peach,
            )
            Text("${String.format(Locale.ROOT, "%.1f", speaker.seconds)}秒  ·  ${speaker.turns}回")
        }
    }
}

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

internal fun BalanceWarning.message() = "発話の偏り  ·  ${detail()}"

internal fun BalanceWarning.detail() = "${speakerName(speaker)}が${percent(share)}を占めています。"

private fun clock(seconds: Double): String {
    val whole = seconds.toInt()
    return String.format(Locale.ROOT, "%02d:%02d", whole / 60, whole % 60)
}
