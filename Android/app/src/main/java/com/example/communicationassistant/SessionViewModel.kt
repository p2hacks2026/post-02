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

internal enum class Phase {
    Idle, Connecting, Recording, Finishing, Complete, Failed;

    val busy get() = this == Connecting || this == Recording || this == Finishing
}

internal data class SessionUiState(
    val phase: Phase = Phase.Idle,
    val result: SessionResult? = null,
    val feedback: List<String> = emptyList(),
    val error: String? = null,
    val voiceRegistered: Boolean = false,
    val enrolling: Boolean = false,
    val recordingStartedAtMillis: Long? = null,
    val history: List<ConversationLog> = emptyList(),
) {
    fun withResult(next: SessionResult): SessionUiState {
        val previous = result?.takeIf { it.id == next.id }
        val retained = if (previous != null) feedback else emptyList()
        val newWarning = next.warning?.takeUnless { it.speaker == previous?.warning?.speaker }
        val incoming = listOfNotNull(next.aiAnswer) + next.feedback.orEmpty() + listOfNotNull(newWarning?.message())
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
    private val voiceProfiles = application.getSharedPreferences("voice_profiles", Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow(
        SessionUiState(voiceRegistered = voiceProfiles.contains(DEPLOYED_SERVER_URL)),
    )
    val state = mutableState.asStateFlow()
    private var stopping: AtomicBoolean? = null

    init {
        scope.launch {
            state.collect { snapshot ->
                val recording = snapshot.phase == Phase.Recording && !snapshot.enrolling
                watch.publish(
                    recording = recording,
                    busy = snapshot.phase.busy,
                    result = snapshot.result.takeIf { recording },
                    recordingStartedAtMillis = snapshot.recordingStartedAtMillis.takeIf { recording },
                )
            }
        }
    }

    fun deleteVoiceProfile() {
        if (state.value.phase.busy) return
        voiceProfiles.edit().remove(DEPLOYED_SERVER_URL).apply()
        mutableState.update { it.copy(
                voiceRegistered = false, enrolling = false, phase = Phase.Idle, result = null,
                feedback = emptyList(), error = null,
            ) }
    }

    fun microphoneDenied() = mutableState.update {
        it.copy(error = "録音するにはマイクへのアクセスを許可してください。")
    }

    fun start(enroll: Boolean) {
        val initial = state.value
        if (initial.phase.busy) return
        val stop = AtomicBoolean(false)
        stopping = stop
        val startedAt = LocalDateTime.now()
        mutableState.value = initial.copy(
            phase = Phase.Connecting, result = null, feedback = emptyList(), error = null,
            enrolling = enroll, recordingStartedAtMillis = null,
        )
        scope.launch {
            try {
                val client = SessionClient()
                val voiceProfile = if (enroll) null else voiceProfiles.getString(DEPLOYED_SERVER_URL, null)
                val session = client.start(enroll, voiceProfile)
                if (!stop.get()) {
                    val recordingStartedAtMillis = System.currentTimeMillis()
                    mutableState.update {
                        it.withResult(session).copy(phase = Phase.Recording, recordingStartedAtMillis = recordingStartedAtMillis)
                    }
                    streamAudio(client, session, enroll, stop)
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
                    voiceProfiles.edit().putString(DEPLOYED_SERVER_URL, profile).apply()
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
                    is IOException -> "サーバーに接続できません。通信環境を確認して、もう一度お試しください。"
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
        enroll: Boolean,
        stop: AtomicBoolean,
    ) = coroutineScope {
        val pending = Channel<ByteArray>(capacity = if (session.realtime) 48 else 12)
        launch(Dispatchers.IO) {
            try {
                val enqueue: (ByteArray) -> Unit = { chunk ->
                    check(pending.trySend(chunk).isSuccess) { "音声送信が録音に追いつかないため、セッションを終了しました。" }
                }
                captureMicrophone(
                    realtime = enroll || session.realtime,
                    stopping = stop::get,
                    send = enqueue,
                    maxSeconds = if (enroll) 20 else MAX_RECORDING_SECONDS,
                )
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
            if (!enroll && !stop.get()) {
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
