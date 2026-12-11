package com.example.communicationassistant

import java.net.HttpURLConnection
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal data class TranscriptSegment(val speaker: Int, val text: String)

internal data class Speaker(val id: Int, val seconds: Double, val turns: Int, val share: Double)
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
)

internal class HttpStatusException(val code: Int, message: String) : IllegalStateException(message)

internal class SessionClient(private val baseUrl: String = DEFAULT_SERVER_URL) {
    suspend fun start(enroll: Boolean, voiceProfile: String?) = request(
        "POST", "/sessions?mode=${if (enroll) "enroll" else "microphone"}",
        voiceProfile?.let { JSONObject().put("voiceProfile", JSONArray(it)).toString().toByteArray() },
        contentType = "application/json",
    )

    suspend fun send(id: String, sequence: Int, pcm: ByteArray) =
        request("PUT", "/sessions/$id/audio/$sequence", pcm)

    suspend fun finish(id: String) = request("POST", "/sessions/$id/finish")

    suspend fun status(id: String) = request("GET", "/sessions/$id")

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
                Speaker(speaker.getInt("speaker"), speaker.getDouble("seconds"), speaker.getInt("turns"), speaker.getDouble("share"))
            },
            summary = (json.opt("summary") as? String)?.trim()?.takeIf { it.isNotEmpty() },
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
                (0 until entries.length()).mapNotNull { index ->
                    val entry = entries.optJSONObject(index) ?: return@mapNotNull null
                    val message = entry.optionalText("message") ?: return@mapNotNull null
                    FeedbackItem(
                        entry.optionalText("category")?.let(::feedbackCategory),
                        message,
                        target = entry.optionalText("target"),
                    )
                }
            },
        )
    }
}
