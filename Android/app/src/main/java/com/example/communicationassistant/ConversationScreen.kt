package com.example.communicationassistant

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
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
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.communicationassistant.palette.AppPalette
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.min
import kotlin.math.roundToInt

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

    Scaffold { insets ->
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
                        hint = "タップで録音終了".takeIf { state.phase == Phase.Recording },
                        onClick = { if (active) stop() else start(false) },
                        enabled = state.phase != Phase.Finishing,
                        active = active,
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
        Modifier.fillMaxWidth().heightIn(min = 88.dp).clip(PanelShape)
            .background(AppPalette.Cream).border(1.dp, AppPalette.Coral, PanelShape)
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
            ConversationHeader(log.startedAt.format(ConversationDate), onBack)
            Column(
                Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState())
                    .padding(bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                SpeechBalance(log.result.speakers)
                Column(
                    Modifier.padding(horizontal = 19.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("要約", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    Text(log.result.summary ?: "要約はありません。", style = MaterialTheme.typography.bodyLarge)
                }
                ConversationFeedback(log.result, waiting = false)
            }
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
private fun ConversationHeader(title: String, onBack: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        IconButton(onBack, modifier = Modifier.semantics {
            contentDescription = "ホームに戻る"
        }) {
            Triangle(-90f)
        }
        Text(title, fontSize = 19.sp, lineHeight = 23.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun ConversationButton(
    title: String,
    hint: String?,
    onClick: () -> Unit,
    enabled: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    showStopSymbol: Boolean = false,
) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        color = if (active) AppPalette.Peach else AppPalette.Coral,
        contentColor = if (active) AppPalette.Navy else AppPalette.Cream,
        shape = RoundedCornerShape(75.dp),
        shadowElevation = 4.dp,
        modifier = modifier.fillMaxWidth().heightIn(min = 127.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(
            Modifier.padding(horizontal = 20.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        ) {
            if (showStopSymbol) {
                Box(Modifier.size(50.dp).background(AppPalette.Coral))
                Text(title, fontSize = 16.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold)
            } else {
                Text(title, fontSize = 31.sp, lineHeight = 38.sp)
            }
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
                active = true,
                showStopSymbol = state.phase == Phase.Recording,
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
        Text("発話割合", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        if (hasSpeech) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("自分  ${percent(selfShare)}", color = AppPalette.Wine, fontWeight = FontWeight.Bold)
                Text("${percent(otherShare)}  相手", color = AppPalette.Navy, fontWeight = FontWeight.Bold)
            }
        }
        Canvas(
            Modifier.fillMaxWidth().height(30.dp).clip(PanelShape)
                .border(1.dp, AppPalette.Wine, PanelShape),
        ) {
            drawRect(if (hasSpeech) AppPalette.Peach else AppPalette.Cream)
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
                AppPalette.Coral,
            )
        }
        if (!hasSpeech) {
            Text("集計できる発話がまだありません。", style = MaterialTheme.typography.bodyMedium)
        }
    }
}

internal fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

@Composable
private fun ConversationFeedback(result: SessionResult?, waiting: Boolean) {
    val feedback = result?.feedback ?: listOfNotNull(result?.warning?.message())
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        val title = if (waiting) "フィードバック" else "フィードバック（全${feedback.size}件）"
        Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
        if (feedback.isEmpty()) {
            Text(if (waiting) "フィードバックはまだありません。" else "フィードバックはありません。")
        }
        feedback.forEach { FeedbackCard(it) }
    }
}

@Composable
private fun FeedbackCard(message: String) {
    val warning = message.startsWith(BalanceWarningPrefix)
    Surface(
        modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        shape = PanelShape,
        color = AppPalette.Cream,
        contentColor = AppPalette.Navy,
        border = BorderStroke(1.dp, AppPalette.Wine),
        shadowElevation = 4.dp,
    ) {
        Box(Modifier.padding(horizontal = 24.dp, vertical = 8.dp)) {
            if (warning) {
                Text("警告・発話の偏り", Modifier.align(Alignment.TopStart), fontSize = 12.sp, lineHeight = 16.sp)
            }
            Text(
                if (warning) message.removePrefix(BalanceWarningPrefix) else message,
                Modifier.align(Alignment.CenterStart).padding(top = if (warning) 16.dp else 0.dp),
                fontSize = 19.sp,
                lineHeight = 24.sp,
                fontWeight = FontWeight.Bold,
            )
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

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

private const val BalanceWarningPrefix = "発話の偏り  ·  "

internal fun BalanceWarning.message() = BalanceWarningPrefix + detail()

internal fun BalanceWarning.detail() = "${speakerName(speaker)}が${percent(share)}を占めています。"
