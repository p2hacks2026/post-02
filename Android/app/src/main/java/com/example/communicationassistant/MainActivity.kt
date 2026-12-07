package com.example.communicationassistant

import android.Manifest
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextButton
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModelProvider
import com.example.communicationassistant.ui.theme.CommunicationAssistantTheme
import java.util.Locale
import kotlin.math.roundToInt

class MainActivity : ComponentActivity() {
    private val session by lazy { ViewModelProvider(this)[SessionViewModel::class.java] }
    private var enrollAfterPermission = false
    private var dummyAfterPermission = false
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && session.state.value.mode == CaptureMode.Microphone) startWithNotifications(enrollAfterPermission)
        if (!granted) session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (dummyAfterPermission) {
            if (granted) sendDummyNotification() else showNotificationsDisabled()
        } else {
            session.start(enroll = false)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enrollAfterPermission = savedInstanceState?.getBoolean("enrollAfterPermission") ?: false
        dummyAfterPermission = savedInstanceState?.getBoolean("dummyAfterPermission") ?: false
        val debug = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        enableEdgeToEdge()
        setContent {
            CommunicationAssistantTheme {
                val state by session.state.collectAsState()
                val recording = state.phase == Phase.Recording
                DisposableEffect(recording) {
                    if (recording) window.addFlags(FLAG_KEEP_SCREEN_ON)
                    onDispose { window.clearFlags(FLAG_KEEP_SCREEN_ON) }
                }
                ConversationScreen(
                    state, session::changeServer, session::changeMode, ::start, session::stop,
                    session::deleteVoiceProfile, if (debug) ::requestDummyNotification else null,
                )
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("enrollAfterPermission", enrollAfterPermission)
        outState.putBoolean("dummyAfterPermission", dummyAfterPermission)
        super.onSaveInstanceState(outState)
    }

    private fun start(enroll: Boolean) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (session.state.value.mode == CaptureMode.Microphone && !granted) {
            enrollAfterPermission = enroll
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            startWithNotifications(enroll)
        }
    }

    private fun startWithNotifications(enroll: Boolean) {
        if (enroll || !requestNotificationPermission(dummy = false)) session.start(enroll)
    }

    private fun requestDummyNotification() {
        if (!requestNotificationPermission(dummy = true)) sendDummyNotification()
    }

    private fun requestNotificationPermission(dummy: Boolean): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) return false

        dummyAfterPermission = dummy
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        return true
    }

    private fun sendDummyNotification() {
        if (!session.sendDummyNotification()) showNotificationsDisabled()
    }

    private fun showNotificationsDisabled() {
        Toast.makeText(this, "端末の設定で会話フィードバック通知を許可してください。", Toast.LENGTH_LONG).show()
    }

    override fun onStop() {
        session.stop()
        super.onStop()
    }
}

@Composable
private fun ConversationScreen(
    state: SessionUiState,
    changeServer: (String) -> Unit,
    changeMode: (CaptureMode) -> Unit,
    start: (Boolean) -> Unit,
    stop: () -> Unit,
    deleteVoiceProfile: () -> Unit,
    sendDummyNotification: (() -> Unit)?,
) {
    val focus = LocalFocusManager.current
    val result = state.result
    val demo = state.mode == CaptureMode.Demo
    val phaseText = when (state.phase) {
        Phase.Idle -> "待機中"
        Phase.Connecting -> "接続中"
        Phase.Recording -> when {
            state.enrolling -> "自分の声を録音中"
            demo -> "デモ送信中"
            else -> "録音・送信中"
        }
        Phase.Finishing -> "送信・解析を完了中"
        Phase.Complete -> if (state.enrolling) "自分の声を登録しました" else "解析完了"
        Phase.Failed -> "中断"
    }
    val action = when (state.phase) {
        Phase.Connecting -> "中止"
        Phase.Recording -> if (state.enrolling) "録音を終えて登録" else "停止して集計"
        Phase.Finishing -> "完了を待っています"
        else -> if (demo) "デモを開始" else "録音を開始"
    }

    Scaffold(modifier = Modifier.fillMaxSize()) { insets ->
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(insets).imePadding(),
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item {
                Text("CommunicationAssistant", style = MaterialTheme.typography.headlineSmall)
            }
            item {
                Card {
                    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = state.server,
                            onValueChange = changeServer,
                            label = { Text("サーバーURL") },
                            enabled = !state.phase.busy,
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            FilterChip(demo, { changeMode(CaptureMode.Demo) }, { Text("デモ") }, enabled = !state.phase.busy)
                            FilterChip(!demo, { changeMode(CaptureMode.Microphone) }, { Text("マイク") }, enabled = !state.phase.busy)
                        }
                        Text(
                            if (demo) "マイクを使わず、会話サンプルを解析します。"
                            else "録音中の音声をサーバー経由で文字起こしサービスに送信します。",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Button(
                            onClick = {
                                focus.clearFocus()
                                if (state.phase.busy) stop() else start(false)
                            },
                            enabled = state.phase != Phase.Finishing,
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(action) }
                        if (sendDummyNotification != null) {
                            OutlinedButton(onClick = sendDummyNotification, enabled = !state.phase.busy) {
                                Text("ダミー通知を送信")
                            }
                        }
                        if (!demo) {
                            Text(
                                if (state.voiceRegistered) "自分の声を登録済み"
                                else "自分の声は未登録",
                                style = MaterialTheme.typography.titleSmall,
                            )
                            Text("Speechmaticsで声を登録できます。静かな場所で、録音開始後に一人で約20秒話してください。")
                            OutlinedButton(
                                onClick = {
                                    focus.clearFocus()
                                    start(true)
                                },
                                enabled = !state.phase.busy,
                            ) { Text(if (state.voiceRegistered) "自分の声を再登録" else "自分の声を登録") }
                            if (state.voiceRegistered) {
                                TextButton(
                                    onClick = deleteVoiceProfile, enabled = !state.phase.busy,
                                ) { Text("登録を削除") }
                            }
                        }
                    }
                }
            }
            item {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(phaseText, style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    if (result != null || state.phase.busy) {
                        Text(
                            "送信済み ${clock(result?.receivedSeconds ?: 0.0)}  ·  解析済み ${clock(result?.analyzedSeconds ?: 0.0)}",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (state.phase == Phase.Connecting || state.phase == Phase.Finishing) {
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                }
            }
            val error = state.error ?: result?.error
            if (error != null) item { Notice(error, urgent = true) }
            if (!state.enrolling && result?.realtime == true && state.phase.busy) {
                item {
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
                            result.partialTranscript.takeIf { partial } ?: latest?.text ?: "音声を認識するとここに表示されます。",
                            style = MaterialTheme.typography.bodyLarge,
                        )
                    }
                }
            }
            result?.warning?.let { warning ->
                item {
                    Notice(warning.message(), urgent = false)
                }
            }
            if (result != null && !state.enrolling) {
                item { Text("話者別の集計", style = MaterialTheme.typography.titleLarge) }
                if (result.speakers.isEmpty()) {
                    item {
                        Text(
                            when {
                                result.analyzedSeconds > 0 -> "発話を検出できませんでした。"
                                state.phase.busy -> "最初の解析結果を待っています。"
                                else -> "集計できる発話がありません。"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
                items(result.speakers, key = { it.id }) { speaker -> SpeakerCard(speaker) }
                item { Text("文字起こし", style = MaterialTheme.typography.titleLarge) }
                if (result.transcript.isEmpty()) item { Text("表示できる文字起こしはまだありません。") }
                items(result.transcript.asReversed()) { line ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("${clock(line.start)}  ·  ${speakerName(line.speaker)}", style = MaterialTheme.typography.labelLarge,
                            color = MaterialTheme.colorScheme.primary)
                        Text(line.text, style = MaterialTheme.typography.bodyLarge)
                    }
                }
            }
        }
    }
}

@Composable
private fun Notice(message: String, urgent: Boolean) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = if (urgent) colors.errorContainer else colors.tertiaryContainer,
        contentColor = if (urgent) colors.onErrorContainer else colors.onTertiaryContainer,
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Text(message, modifier = Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
    }
}

@Composable
private fun SpeakerCard(speaker: Speaker) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
        Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(speakerName(speaker.id), style = MaterialTheme.typography.titleMedium)
                Text(percent(speaker.share), style = MaterialTheme.typography.titleMedium)
            }
            LinearProgressIndicator(progress = { speaker.share.toFloat() }, modifier = Modifier.fillMaxWidth())
            Text("${String.format(Locale.ROOT, "%.1f", speaker.seconds)}秒  ·  ${speaker.turns}回")
        }
    }
}

private fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

internal fun BalanceWarning.message() = "発話の偏り  ·  ${speakerName(speaker)}が${percent(share)}を占めています。"

private fun clock(seconds: Double): String {
    val whole = seconds.toInt()
    return String.format(Locale.ROOT, "%02d:%02d", whole / 60, whole % 60)
}
