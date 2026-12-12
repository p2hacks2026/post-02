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
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToLong
import org.json.JSONException

private const val KEY_NOTIFICATIONS = "notifications"
private const val KEY_INAPPROPRIATE = "notify_inappropriate"
private const val KEY_GLOSSARY = "notify_glossary"
private const val KEY_WARNING = "notify_warning"

internal const val REALTIME_PENDING_CHUNKS = 120
internal const val BATCH_PENDING_CHUNKS = 30
private const val MAX_SEND_RETRIES = 2
private const val RETRY_BACKOFF_MS = 200L
/** 保留中のカードがこれだけ埋まらなければ消す（サーバーの取り消しが届かなかった場合など）。 */
internal const val PENDING_TIMEOUT_MS = 10_000L
private const val EVENTS_RETRY_MS = 1_000L

internal enum class Phase {
    Idle, Connecting, Recording, Finishing, Complete, Failed;

    val busy get() = this == Connecting || this == Recording || this == Finishing
}

internal data class SessionUiState(
    val phase: Phase = Phase.Idle,
    val result: SessionResult? = null,
    val feedback: List<FeedbackItem> = emptyList(),
    val error: String? = null,
    val voiceRegistered: Boolean = false,
    val enrolling: Boolean = false,
    val recordingStartedAtMillis: Long? = null,
    val history: List<ConversationLog> = emptyList(),
    val notificationSettings: NotificationSettings = NotificationSettings(),
    val serverUrl: String = DEFAULT_SERVER_URL,
    /** debug ビルドだけ設定画面で接続先を変更できる。 */
    val serverUrlEditable: Boolean = false,
    /** 長く保留中のままで消したカードの id。保留中のまま再び届いても出さない。 */
    val expiredPending: Set<String> = emptySet(),
) {
    /** 会話中に表示する通知。設定画面でオフにした種類は出さない（振り返りでは全件を表示）。 */
    val liveFeedback get() = feedback.filter(notificationSettings::allows)

    /** [complete] は、保留中を含むすべてのカードがそろった状態（SSE の state）か。 */
    fun withResult(next: SessionResult, complete: Boolean = false): SessionUiState {
        val previous = result?.takeIf { it.id == next.id }
        val retained = if (previous != null) feedback else emptyList()
        val expired = if (previous != null) expiredPending else emptySet()
        val newWarning = next.warning?.takeUnless { it.speaker == previous?.warning?.speaker }
        val incoming = next.feedbackEntries() + listOfNotNull(newWarning?.let { FeedbackItem(FeedbackCategory.Balance, it.detail()) })
        return copy(result = next, feedback = mergeFeedback(retained, incoming, complete, expired), expiredPending = expired)
    }

    /** SSE の card（1枚の追加・更新）。item が null なら保留中のカードの取り消し。 */
    fun withCard(id: String, item: FeedbackItem?): SessionUiState = copy(
        feedback = if (item == null) feedback.filterNot { it.id == id && it.pending }
        else mergeFeedback(feedback, listOf(item.copy(id = id)), expired = expiredPending),
    )

    /** 長く保留中のままのカードを消す。 */
    fun withoutPending(ids: Set<String>): SessionUiState = copy(
        feedback = feedback.filterNot { it.pending && it.id in ids },
        expiredPending = expiredPending + ids,
    )
}

internal data class ConversationLog(
    val startedAt: LocalDateTime,
    val result: SessionResult,
    val feedback: List<FeedbackItem>,
)

internal class SessionViewModel(application: Application) : AndroidViewModel(application) {
    companion object {
        private var shared: SessionViewModel? = null

        /**
         * スマホの画面にもグラス画面にも属さない、プロセスで1つの会話状態。
         * どちらの画面が閉じても録音を続けられるよう、画面の ViewModel ストアには置かない。
         */
        fun of(application: Application): SessionViewModel =
            synchronized(this) { shared ?: SessionViewModel(application).also { shared = it } }
    }

    private val notifications = FeedbackNotifications(application)
    private val watch = WatchFeedbackPublisher(application)
    private var serviceRunning = false
    private val voiceProfiles = application.getSharedPreferences("voice_profiles", Context.MODE_PRIVATE)
    private val settings = application.getSharedPreferences("settings", Context.MODE_PRIVATE)
    private val serverUrls = ServerUrlStore(settings)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableState = MutableStateFlow(
        SessionUiState(
            serverUrl = serverUrls.current,
            serverUrlEditable = SERVER_URL_EDITABLE,
            voiceRegistered = voiceProfiles.contains(serverUrls.current),
            notificationSettings = NotificationSettings(
                enabled = settings.getBoolean(KEY_NOTIFICATIONS, true),
                inappropriate = settings.getBoolean(KEY_INAPPROPRIATE, true),
                glossary = settings.getBoolean(KEY_GLOSSARY, true),
                warning = settings.getBoolean(KEY_WARNING, true),
            ),
        ),
    )
    val state = mutableState.asStateFlow()
    private var stopping: AtomicBoolean? = null
    /** 保留中のカードを最初に見た時刻（[PENDING_TIMEOUT_MS] で消すため） */
    private val pendingSeen = HashMap<String, Long>()

    init {
        scope.launch {
            while (true) {
                delay(1_000)
                expireStalePending()
            }
        }
        scope.launch {
            state.collect { snapshot ->
                updateRecordingService(application, snapshot.phase.busy)
                val recording = snapshot.phase == Phase.Recording && !snapshot.enrolling
                watch.publish(
                    recording = recording,
                    busy = snapshot.phase.busy,
                    result = snapshot.result.takeIf { recording },
                    recordingStartedAtMillis = snapshot.recordingStartedAtMillis.takeIf { recording },
                    notificationSettings = snapshot.notificationSettings,
                )
            }
        }
    }

    /** 会話中だけマイク用のフォアグラウンドサービスを動かし、画面が消えても録音を続ける。 */
    private fun updateRecordingService(application: Application, busy: Boolean) {
        if (busy == serviceRunning) return
        serviceRunning = busy
        runCatching {
            if (busy) ConversationService.start(application) else ConversationService.stop(application)
        }
    }

    fun updateNotificationSettings(next: NotificationSettings) {
        settings.edit()
            .putBoolean(KEY_NOTIFICATIONS, next.enabled)
            .putBoolean(KEY_INAPPROPRIATE, next.inappropriate)
            .putBoolean(KEY_GLOSSARY, next.glossary)
            .putBoolean(KEY_WARNING, next.warning)
            .apply()
        mutableState.update { it.copy(notificationSettings = next) }
    }

    /**
     * 接続先を変更する（debug ビルドのみ）。空欄は既定に戻す。成功時は null、失敗時は表示用のメッセージを返す。
     * 声の登録データは接続先ごとに保存しているため、登録状態も切り替える。
     */
    fun updateServerUrl(input: String): String? {
        if (state.value.phase.busy) return "録音中は接続先を変更できません。"
        val next = serverUrls.update(input) ?: return "http:// または https:// で始まる URL を入力してください。"
        mutableState.update { it.copy(serverUrl = next, voiceRegistered = voiceProfiles.contains(next)) }
        return null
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
                val serverUrl = initial.serverUrl
                val client = SessionClient(serverUrl)
                val voiceProfile = if (enroll) null else voiceProfiles.getString(serverUrl, null)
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
                    voiceProfiles.edit().putString(serverUrl, profile).apply()
                }
                val completed = result
                mutableState.update {
                    val history = if (!enroll && completed.receivedSeconds > 0) {
                        listOf(ConversationLog(startedAt, completed, it.feedback.filterNot(FeedbackItem::pending))) + it.history
                    } else {
                        it.history
                    }
                    it.copy(
                        phase = Phase.Complete, voiceRegistered = enroll || it.voiceRegistered, history = history,
                        feedback = it.feedback.filterNot(FeedbackItem::pending),
                    )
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
        val pending = Channel<ByteArray>(
            capacity = if (session.realtime) REALTIME_PENDING_CHUNKS else BATCH_PENDING_CHUNKS,
        )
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
        // サーバーからの即時通知（SSE）。旧サーバーや接続できない間は、音声送信の応答だけで更新する
        val events = if (session.realtime && !enroll) launch(Dispatchers.IO) { listenEvents(client, session.id) } else null
        withContext(Dispatchers.IO) {
            var notifiedSpeaker: Int? = null
            uploadAudioStream(
                pending = pending,
                sendChunk = { sequence, pcm -> client.send(session.id, sequence, pcm) },
                fetchStatus = { client.status(session.id) },
                onResult = { result ->
                    mutableState.update { it.withResult(result) }
                    if (!enroll && !stop.get() && result.status != "failed") {
                        val warning = result.warning?.takeIf {
                            state.value.notificationSettings.allows(FeedbackItem(FeedbackCategory.Balance, it.detail()))
                        }
                        if (warning == null) {
                            notifiedSpeaker = null
                        } else if (warning.speaker != notifiedSpeaker &&
                            // 画面に警告が出ている間は通知を送らず、表示済みとして扱う。
                            (VisibleScreens.any || notifications.post(warning.message()))
                        ) {
                            notifiedSpeaker = warning.speaker
                        }
                    }
                },
            )
        }
        events?.cancel()
    }

    /** SSE で状態とカードを受け取る。切れたら繋ぎ直し、旧サーバー（404）なら諦める。 */
    private suspend fun listenEvents(client: SessionClient, sessionId: String) {
        while (true) {
            try {
                client.events(
                    sessionId,
                    onState = { result ->
                        mutableState.update { if (it.result?.id == result.id) it.withResult(result, complete = true) else it }
                    },
                    onCard = { id, item ->
                        mutableState.update { if (it.result?.id == sessionId) it.withCard(id, item) else it }
                    },
                )
            } catch (error: CancellationException) {
                throw error
            } catch (error: HttpStatusException) {
                if (error.code == 404 || error.code == 405) return
            } catch (error: IOException) {
                // 通信が切れた。少し待って繋ぎ直す
            } catch (error: JSONException) {
                // 形式の不正な通知。繋ぎ直して state から読み直す
            }
            delay(EVENTS_RETRY_MS)
        }
    }

    private fun expireStalePending() {
        val now = SystemClock.elapsedRealtime()
        val pendingIds = state.value.feedback.filter(FeedbackItem::pending).mapNotNullTo(HashSet()) { it.id }
        pendingSeen.keys.retainAll(pendingIds)
        pendingIds.forEach { pendingSeen.putIfAbsent(it, now) }
        val stale = pendingSeen.filterValues { now - it >= PENDING_TIMEOUT_MS }.keys.toSet()
        if (stale.isNotEmpty()) mutableState.update { it.withoutPending(stale) }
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

internal suspend fun uploadAudioStream(
    pending: ReceiveChannel<ByteArray>,
    maxChunkBytes: Int = PCM_BYTES_PER_SECOND,
    sendChunk: suspend (sequence: Int, pcm: ByteArray) -> SessionResult,
    fetchStatus: suspend () -> SessionResult,
    onResult: (SessionResult) -> Unit,
    retryDelayMs: Long = RETRY_BACKOFF_MS,
) {
    var sequence = 0
    var sentBytes = 0L
    var carry: ByteArray? = null
    while (true) {
        val first = carry?.also { carry = null } ?: pending.receiveCatching().getOrNull() ?: break
        val payload = drainUpTo(first, pending, maxChunkBytes) { leftover -> carry = leftover }
        val expectedBytes = sentBytes + payload.size
        val result = sendWithRetry(
            sequence = sequence,
            payload = payload,
            expectedBytes = expectedBytes,
            sendChunk = sendChunk,
            fetchStatus = fetchStatus,
            retryDelayMs = retryDelayMs,
        )
        sequence++
        sentBytes = expectedBytes
        onResult(result)
        check(result.status != "failed") { result.error ?: "文字起こしが中断されました。" }
    }
}

private fun drainUpTo(
    first: ByteArray,
    pending: ReceiveChannel<ByteArray>,
    maxChunkBytes: Int,
    onLeftover: (ByteArray) -> Unit,
): ByteArray {
    if (first.size >= maxChunkBytes) return first
    val batch = ArrayList<ByteArray>(4)
    batch.add(first)
    var totalBytes = first.size
    while (totalBytes < maxChunkBytes) {
        val next = pending.tryReceive().getOrNull() ?: break
        if (totalBytes + next.size > maxChunkBytes) {
            onLeftover(next)
            break
        }
        batch.add(next)
        totalBytes += next.size
    }
    if (batch.size == 1) return first
    val merged = ByteArray(totalBytes)
    var offset = 0
    for (part in batch) {
        part.copyInto(merged, destinationOffset = offset)
        offset += part.size
    }
    return merged
}

private suspend fun sendWithRetry(
    sequence: Int,
    payload: ByteArray,
    expectedBytes: Long,
    sendChunk: suspend (sequence: Int, pcm: ByteArray) -> SessionResult,
    fetchStatus: suspend () -> SessionResult,
    retryDelayMs: Long,
): SessionResult {
    var attempt = 0
    while (true) {
        try {
            return sendChunk(sequence, payload)
        } catch (conflict: HttpStatusException) {
            if (conflict.code == 409 && attempt > 0) {
                val status = fetchStatus()
                val receivedBytes = (status.receivedSeconds * PCM_BYTES_PER_SECOND).roundToLong()
                if (receivedBytes == expectedBytes) return status
            }
            throw conflict
        } catch (error: IOException) {
            if (attempt >= MAX_SEND_RETRIES) throw error
            attempt++
            if (retryDelayMs > 0) delay(retryDelayMs * attempt)
        }
    }
}
