package com.example.communicationassistant

import android.app.Application
import android.content.Context
import android.os.SystemClock
import androidx.lifecycle.AndroidViewModel
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.LocalDateTime
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONException

internal enum class CaptureMode(val apiName: String) { Demo("demo"), Microphone("microphone"), Enroll("enroll") }

internal enum class Phase {
    Idle, Connecting, Recording, Finishing, Complete, Failed;

    val busy get() = this == Connecting || this == Recording || this == Finishing
}

internal data class SessionUiState(
    val server: String,
    val mode: CaptureMode = CaptureMode.Microphone,
    val phase: Phase = Phase.Idle,
    val result: SessionResult? = null,
    val feedback: List<String> = emptyList(),
    val error: String? = null,
    val voiceRegistered: Boolean = false,
    val enrolling: Boolean = false,
    val startedAt: LocalDateTime? = null,
    val history: List<ConversationLog> = emptyList(),
) {
    fun withResult(next: SessionResult): SessionUiState {
        val previous = result?.takeIf { it.id == next.id }
        val retained = if (previous == null) emptyList() else feedback
        val newWarning = next.warning?.takeUnless { it.speaker == previous?.warning?.speaker }
        val incoming = listOfNotNull(next.aiAnswer) + (next.feedback ?: listOfNotNull(newWarning?.message()))
        return copy(result = next, feedback = (retained + incoming).distinct())
    }
}

internal data class ConversationLog(
    val startedAt: LocalDateTime,
    val result: SessionResult,
    val feedback: List<String>,
)

internal class SessionViewModel(application: Application) : AndroidViewModel(application) {
    private val notifications = FeedbackNotifications(application)
    private val watch = WatchFeedbackPublisher(application)
    private val preferences = application.getSharedPreferences("connection", Context.MODE_PRIVATE)
    private val voiceProfiles = application.getSharedPreferences("voice_profiles", Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow(
        SessionUiState(preferences.getString("server", null) ?: DEPLOYED_SERVER_URL).let {
            it.copy(voiceRegistered = voiceProfiles.contains(profileKey(it.server)))
        }
    )
    val state = mutableState.asStateFlow()
    private var stopping: AtomicBoolean? = null

    init {
        scope.launch {
            state.collect { snapshot ->
                val recording = snapshot.phase == Phase.Recording && !snapshot.enrolling
                watch.publish(recording, snapshot.phase.busy, snapshot.result.takeIf { recording })
            }
        }
    }

    private fun profileKey(server: String) = server.trim().trimEnd('/')

    fun changeServer(server: String) = mutableState.update {
        it.copy(server = server, voiceRegistered = voiceProfiles.contains(profileKey(server)))
    }

    fun deleteVoiceProfile() {
        if (state.value.phase.busy) return
        voiceProfiles.edit().remove(profileKey(state.value.server)).apply()
        mutableState.update { it.copy(voiceRegistered = false, enrolling = false, phase = Phase.Idle, result = null, error = null) }
    }

    fun changeMode(mode: CaptureMode) = mutableState.update {
        if (it.phase.busy || it.mode == mode) it else it.copy(mode = mode, phase = Phase.Idle, result = null, error = null, enrolling = false)
    }

    fun microphoneDenied() = mutableState.update {
        it.copy(error = "録音するにはマイクへのアクセスを許可してください。")
    }

    fun sendDummyNotification() = notifications.post("ダミー通知です。会話フィードバックをここに表示します。")

    fun start(enroll: Boolean) {
        val initial = state.value
        if (initial.phase.busy) return
        val mode = if (enroll) CaptureMode.Enroll else initial.mode
        val profileKey = profileKey(initial.server)
        val stop = AtomicBoolean(false)
        stopping = stop
        val startedAt = LocalDateTime.now()
        mutableState.value = initial.copy(
            phase = Phase.Connecting, result = null, feedback = emptyList(), error = null,
            enrolling = enroll, startedAt = startedAt,
        )
        scope.launch {
            try {
                val client = SessionClient(initial.server)
                val voiceProfile = if (mode == CaptureMode.Microphone) voiceProfiles.getString(profileKey, null) else null
                val session = client.start(mode, voiceProfile)
                preferences.edit().putString("server", initial.server.trim()).apply()
                if (!stop.get()) {
                    mutableState.update { it.withResult(session).copy(phase = Phase.Recording) }
                    streamAudio(client, session, mode, stop)
                }
                mutableState.update { it.copy(phase = Phase.Finishing) }
                var result = client.finish(session.id)
                mutableState.update { it.withResult(result) }
                val deadline = SystemClock.elapsedRealtime() + 250_000
                while (result.status == "processing") {
                    check(SystemClock.elapsedRealtime() < deadline) { "最終解析の応答が時間内に届きませんでした。" }
                    delay(1_000)
                    result = client.status(session.id)
                    mutableState.update { it.withResult(result) }
                }
                if (result.status != "complete") error(result.error ?: "最終解析を完了できませんでした。")
                if (enroll) {
                    val profile = checkNotNull(result.voiceProfile) { "声の登録データを取得できませんでした。" }
                    voiceProfiles.edit().putString(profileKey, profile).apply()
                }
                val completed = result
                mutableState.update {
                    val history = if (!enroll && completed.receivedSeconds > 0) {
                        listOf(ConversationLog(startedAt, completed, it.feedback)) + it.history
                    } else {
                        it.history
                    }
                    it.copy(phase = Phase.Complete, voiceRegistered = enroll || it.voiceRegistered, history = history)
                }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                val message = when (error) {
                    is SocketTimeoutException -> "サーバーから応答がありません。URLと接続を確認してください。"
                    is IOException -> "サーバーに接続できません。URLとサーバーの起動状態を確認してください。"
                    is JSONException -> "サーバーの応答形式が不正です。"
                    is SecurityException -> "マイクの権限を確認してください。"
                    else -> error.message ?: "セッションが中断されました。"
                }
                mutableState.update { it.copy(phase = Phase.Failed, error = message) }
            } finally {
                stopping = null
            }
        }
    }

    private suspend fun streamAudio(
        client: SessionClient,
        session: SessionResult,
        mode: CaptureMode,
        stop: AtomicBoolean,
    ) = coroutineScope {
        val pending = Channel<ByteArray>(capacity = if (session.realtime) 48 else 12)
        launch(Dispatchers.IO) {
            try {
                val enqueue: (ByteArray) -> Unit = { chunk ->
                    check(pending.trySend(chunk).isSuccess) { "音声送信が録音に追いつかないため、セッションを終了しました。" }
                }
                when (mode) {
                    CaptureMode.Demo -> captureDemo(stop::get, enqueue)
                    CaptureMode.Microphone -> captureMicrophone(session.realtime, stop::get, enqueue)
                    CaptureMode.Enroll -> captureMicrophone(true, stop::get, enqueue, maxSeconds = 20)
                }
            } finally {
                pending.close()
            }
        }
        var sequence = 0
        var notifiedSpeaker: Int? = null
        for (chunk in pending) {
            val result = client.send(session.id, sequence++, chunk)
            mutableState.update { it.withResult(result) }
            check(result.status != "failed") { result.error ?: "文字起こしが中断されました。" }
            if (mode != CaptureMode.Enroll && !stop.get()) {
                val warning = result.warning
                if (warning == null) {
                    notifiedSpeaker = null
                } else if (warning.speaker != notifiedSpeaker && notifications.post(warning.message())) {
                    notifiedSpeaker = warning.speaker
                }
            }
        }
    }

    fun stop() {
        stopping?.set(true)
        mutableState.update {
            if (it.phase == Phase.Connecting || it.phase == Phase.Recording) it.copy(phase = Phase.Finishing) else it
        }
    }

    override fun onCleared() {
        stopping?.set(true)
        scope.cancel()
        super.onCleared()
    }
}
