package com.example.communicationassistant

import java.net.HttpURLConnection
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal data class TranscriptSegment(val speaker: Int, val text: String)

internal data class Speaker(
    val id: Int,
    val seconds: Double,
    val turns: Int,
    val share: Double,
    val key: String? = null,
)
internal data class BalanceWarning(val speaker: Int, val share: Double)
internal data class SessionResult(
    val id: String,
    val status: String,
    val receivedSeconds: Double,
    val analyzedSeconds: Double,
    val speakers: List<Speaker>,
    val summary: String?,
    val feedback: List<String>?,
    val warning: BalanceWarning?,
    val error: String?,
    val realtime: Boolean,
    val voiceProfile: String?,
    val segments: List<TranscriptSegment> = emptyList(),
    val partialTranscript: String? = null,
    val partialIsSelf: Boolean = false,
    /** 暫定の話者番号。話者が未確定の間は null。 */
    val partialSpeaker: Int? = null,
    /** 暫定が、確定済みの最後の行の続きであるか。 */
    val partialContinues: Boolean = false,
    val aiAnswer: String? = null,
    /** `feedbackItems`。旧サーバーなど項目が無い応答では null。 */
    val feedbackItems: List<FeedbackItem>? = null,
    /** 要約 AI が付けた会話の短いタイトル。まだ無いときは null。 */
    val title: String? = null,
)

/** 保留中のカードも feedbackItems に入れて返してもらう（#144。旧サーバーは無視する）。 */
private const val PENDING_QUERY = "pending=1"

/** SSE はサーバーが1秒ごとに送るため、これだけ届かなければ切れたとみなして繋ぎ直す。 */
private const val EVENTS_READ_TIMEOUT_MS = 10_000

internal class HttpStatusException(val code: Int, message: String) : IllegalStateException(message)

internal class SessionClient(private val baseUrl: String = DEFAULT_SERVER_URL) {
    suspend fun start(enroll: Boolean, voiceProfile: String?, allSpeakers: Boolean = false) = request(
        "POST", "/sessions?mode=${if (enroll) "enroll" else "microphone"}&$PENDING_QUERY${if (allSpeakers && !enroll) "&allSpeakers=1" else ""}",
        voiceProfile?.let { JSONObject().put("voiceProfile", JSONArray(it)).toString().toByteArray() },
        contentType = "application/json",
    )

    suspend fun send(id: String, sequence: Int, pcm: ByteArray) =
        request("PUT", "/sessions/$id/audio/$sequence?$PENDING_QUERY", pcm)

    suspend fun finish(id: String) = request("POST", "/sessions/$id/finish?$PENDING_QUERY")

    suspend fun status(id: String) = request("GET", "/sessions/$id?$PENDING_QUERY")

    suspend fun setSelfSpeaker(id: String, speakerKey: String) = request(
        "PUT",
        "/sessions/$id/self-speaker?$PENDING_QUERY",
        JSONObject().put("speakerKey", speakerKey).toString().toByteArray(),
        contentType = "application/json",
    )

    /**
     * `GET /sessions/{id}/events`（SSE, #144）。`state` は状態の全体（保留中のカードを含む）、
     * `card` は1枚のカードの追加・更新・取り消し（取り消しは item が null）。接続が切れたら戻る。
     * 旧サーバーでは [HttpStatusException]（404）を投げる。
     */
    suspend fun events(id: String, onState: (SessionResult) -> Unit, onCard: (id: String, item: FeedbackItem?) -> Unit) =
        withContext(Dispatchers.IO) {
            val connection = URI("$baseUrl/sessions/$id/events").toURL().openConnection() as HttpURLConnection
            // 読み込み中の取り消しは、接続を閉じて止める
            val closer = coroutineContext.job.invokeOnCompletion { connection.disconnect() }
            try {
                connection.connectTimeout = 10_000
                connection.readTimeout = EVENTS_READ_TIMEOUT_MS
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("Accept", "text/event-stream")
                val code = connection.responseCode
                if (code !in 200..299) throw HttpStatusException(code, "即時通知に接続できません (HTTP $code)")
                connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    var event = ""
                    val data = StringBuilder()
                    while (true) {
                        coroutineContext.ensureActive()
                        val line = reader.readLine() ?: break
                        when {
                            line.isEmpty() -> {
                                if (data.isNotEmpty()) {
                                    val json = JSONObject(data.toString())
                                    when (event) {
                                        "state" -> onState(parseResult(json))
                                        "card" -> json.optionalText("id")?.let { cardId ->
                                            onCard(cardId, if (json.optBoolean("removed")) null else parseFeedbackItem(json))
                                        }
                                    }
                                }
                                event = ""
                                data.clear()
                            }
                            line.startsWith(":") -> Unit
                            line.startsWith("event:") -> event = line.substringAfter(':').trim()
                            line.startsWith("data:") -> {
                                if (data.isNotEmpty()) data.append('\n')
                                data.append(line.substringAfter(':').removePrefix(" "))
                            }
                        }
                    }
                }
            } finally {
                closer.dispose()
                connection.disconnect()
            }
        }

    private suspend fun request(
        method: String, path: String, body: ByteArray? = null,
        contentType: String = "application/octet-stream",
    ): SessionResult =
        withContext(Dispatchers.IO) {
            val connection = URI(baseUrl + path).toURL().openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = 10_000
                connection.readTimeout = 10_000
                connection.instanceFollowRedirects = false
                connection.setRequestProperty("Accept", "application/json")
                if (body != null) {
                    connection.doOutput = true
                    connection.setFixedLengthStreamingMode(body.size)
                    connection.setRequestProperty("Content-Type", contentType)
                    connection.outputStream.use { it.write(body) }
                }
                val code = connection.responseCode
                if (code !in 200..299) {
                    val error = connection.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
                    val message = error?.let { runCatching { JSONObject(it).optString("error") }.getOrNull() }
                    throw HttpStatusException(code, message?.takeIf { it.isNotBlank() } ?: "サーバーエラー (HTTP $code)")
                }
                val json = connection.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
                parseResult(json)
            } catch (error: HttpStatusException) {
                throw error
            } catch (error: Throwable) {
                connection.disconnect()
                throw error
            }
        }

    private fun JSONObject.optionalText(key: String): String? =
        (opt(key) as? String)?.trim()?.takeIf(String::isNotEmpty)

    internal fun parseResult(json: JSONObject): SessionResult {
        val speakers = json.getJSONArray("speakers")
        return SessionResult(
            id = json.getString("id"),
            status = json.getString("status"),
            receivedSeconds = json.getDouble("receivedSeconds"),
            analyzedSeconds = json.getDouble("analyzedSeconds"),
            speakers = List(speakers.length()) { index ->
                val speaker = speakers.getJSONObject(index)
                Speaker(
                    speaker.getInt("speaker"),
                    speaker.getDouble("seconds"),
                    speaker.getInt("turns"),
                    speaker.getDouble("share"),
                    key = speaker.optionalText("key"),
                )
            },
            summary = (json.opt("summary") as? String)?.trim()?.takeIf { it.isNotEmpty() },
            title = json.optionalText("title"),
            feedback = json.optJSONArray("feedback")?.let { entries ->
                List(entries.length()) { entries.opt(it) as? String }
                    .mapNotNull { it?.trim()?.takeIf(String::isNotEmpty) }
            },
            warning = json.optJSONObject("warning")?.let {
                BalanceWarning(it.getInt("speaker"), it.getDouble("share"))
            },
            error = if (json.isNull("error")) null else json.getString("error"),
            realtime = json.optBoolean("realtime"),
            voiceProfile = json.optJSONArray("voiceProfile")?.toString(),
            segments = json.optJSONArray("segments")?.let { entries ->
                (0 until entries.length()).mapNotNull { index ->
                    val segment = entries.optJSONObject(index) ?: return@mapNotNull null
                    val text = segment.optionalText("text") ?: return@mapNotNull null
                    val speaker = segment.optInt("speaker", -1)
                    if (speaker >= 0) TranscriptSegment(speaker, text) else null
                }
            }.orEmpty(),
            partialTranscript = json.optionalText("partialTranscript"),
            partialIsSelf = json.optBoolean("partialIsSelf"),
            partialSpeaker = if (json.has("partialSpeaker") && !json.isNull("partialSpeaker")) json.optInt("partialSpeaker") else null,
            partialContinues = json.optBoolean("partialContinues"),
            aiAnswer = json.optionalText("aiAnswer"),
            feedbackItems = json.optJSONArray("feedbackItems")?.let { entries ->
                (0 until entries.length()).mapNotNull { index -> entries.optJSONObject(index)?.let(::parseFeedbackItem) }
            },
        )
    }

    /** `feedbackItems[]` の1件。本文の無いカードは、保留中（`pending`）のときだけ受け取る。 */
    internal fun parseFeedbackItem(entry: JSONObject): FeedbackItem? {
        val pending = entry.optBoolean("pending")
        val message = entry.optionalText("message") ?: if (pending) "" else return null
        val rawCategory = entry.optionalText("category")
        val category = rawCategory?.let(::feedbackCategory)
        return FeedbackItem(
            category,
            message,
            target = entry.optionalText("target"),
            subcategory = feedbackSubcategory(rawCategory, category, entry.optionalText("subcategory")),
            id = entry.optionalText("id"),
            pending = pending,
        )
    }
}
