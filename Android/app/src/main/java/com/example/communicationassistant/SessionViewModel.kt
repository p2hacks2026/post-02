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

internal enum class CaptureMode(val apiName: String) { Demo("demo"), Microphone("microphone") }

internal enum class Phase {
    Idle, Connecting, Recording, Finishing, Complete, Failed;

    val busy get() = this == Connecting || this == Recording || this == Finishing
}

internal data class SessionUiState(
    val server: String,
    val mode: CaptureMode = CaptureMode.Demo,
    val phase: Phase = Phase.Idle,
    val result: SessionResult? = null,
    val error: String? = null,
    val startedAt: LocalDateTime? = null,
    val history: List<ConversationLog> = emptyList(),
)

internal data class ConversationLog(val startedAt: LocalDateTime, val result: SessionResult)

internal class SessionViewModel(application: Application) : AndroidViewModel(application) {
    private val notifications = FeedbackNotifications(application)
    private val preferences = application.getSharedPreferences("connection", Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow(
        SessionUiState(preferences.getString("server", null) ?: "http://10.0.2.2:8765")
    )
    val state = mutableState.asStateFlow()
    private var stopping: AtomicBoolean? = null

    fun changeServer(server: String) = mutableState.update { it.copy(server = server) }

    fun changeMode(mode: CaptureMode) = mutableState.update {
        if (it.phase.busy || it.mode == mode) it else it.copy(mode = mode, phase = Phase.Idle, result = null, error = null)
    }

    fun microphoneDenied() = mutableState.update {
        it.copy(error = "録音するにはマイクへのアクセスを許可してください。")
    }

    fun sendDummyNotification() = notifications.post("ダミー通知です。会話フィードバックをここに表示します。")

    fun start() {
        val initial = state.value
        if (initial.phase.busy) return
        val stop = AtomicBoolean(false)
        stopping = stop
        val startedAt = LocalDateTime.now()
        mutableState.value = initial.copy(
            phase = Phase.Connecting, result = null, error = null, startedAt = startedAt,
        )
        scope.launch {
            try {
                val client = SessionClient(initial.server)
                val session = client.start(initial.mode)
                preferences.edit().putString("server", initial.server.trim()).apply()
                if (!stop.get()) {
                    mutableState.update { it.copy(phase = Phase.Recording, result = session) }
                    streamAudio(client, session.id, initial.mode, stop)
                }
                mutableState.update { it.copy(phase = Phase.Finishing) }
                var result = client.finish(session.id)
                mutableState.update { it.copy(result = result) }
                val deadline = SystemClock.elapsedRealtime() + 180_000
                while (result.status == "processing") {
                    check(SystemClock.elapsedRealtime() < deadline) { "最終解析の応答が時間内に届きませんでした。" }
                    delay(1_000)
                    result = client.status(session.id)
                    mutableState.update { it.copy(result = result) }
                }
                if (result.status != "complete") error(result.error ?: "最終解析を完了できませんでした。")
                val completed = result
                mutableState.update {
                    val history = if (completed.receivedSeconds > 0) {
                        listOf(ConversationLog(startedAt, completed)) + it.history
                    } else {
                        it.history
                    }
                    it.copy(phase = Phase.Complete, history = history)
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
        id: String,
        mode: CaptureMode,
        stop: AtomicBoolean,
    ) = coroutineScope {
        val pending = Channel<ByteArray>(capacity = 12)
        launch(Dispatchers.IO) {
            try {
                val enqueue: (ByteArray) -> Unit = { chunk ->
                    check(pending.trySend(chunk).isSuccess) { "音声送信が録音に追いつかないため、セッションを終了しました。" }
                }
                when (mode) {
                    CaptureMode.Demo -> captureDemo(stop::get, enqueue)
                    CaptureMode.Microphone -> captureMicrophone(stop::get, enqueue)
                }
            } finally {
                pending.close()
            }
        }
        var sequence = 0
        var notifiedSpeaker: Int? = null
        for (chunk in pending) {
            val result = client.send(id, sequence++, chunk)
            mutableState.update { it.copy(result = result) }
            if (result.status != "failed" && !stop.get()) {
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
