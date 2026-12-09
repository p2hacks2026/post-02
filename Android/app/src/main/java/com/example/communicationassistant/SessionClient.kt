package com.example.communicationassistant

import java.net.HttpURLConnection
import java.net.URI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal const val DEPLOYED_SERVER_URL = "https://communicationassistant.fly.dev"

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
    val aiAnswer: String?,
    val segments: List<TranscriptSegment>,
    val partialTranscript: String?,
    val partialIsSelf: Boolean,
    val warning: BalanceWarning?,
    val error: String?,
    val realtime: Boolean,
    val voiceProfile: String?,
)

internal class SessionClient(server: String) {
    private val root = try {
        URI(server.trim()).also {
            require(it.scheme in setOf("http", "https") && it.host != null &&
                it.rawUserInfo == null && it.rawQuery == null && it.rawFragment == null &&
                it.rawPath in setOf("", "/") && it.port in -1..65535 && it.port != 0)
        }.toString().trimEnd('/')
    } catch (_: Exception) {
        throw IllegalArgumentException("サーバーURLを確認してください。例 $DEPLOYED_SERVER_URL")
    }

    suspend fun start(mode: CaptureMode, voiceProfile: String?) = request(
        "POST", "/sessions?mode=${mode.apiName}",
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
            val connection = URI(root + path).toURL().openConnection() as HttpURLConnection
            try {
                connection.requestMethod = method
                connection.connectTimeout = 5_000
                connection.readTimeout = 5_000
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
                    throw IllegalStateException(message?.takeIf { it.isNotBlank() } ?: "サーバーエラー (HTTP $code)")
                }
                val json = connection.inputStream.bufferedReader(Charsets.UTF_8).use { JSONObject(it.readText()) }
                parseResult(json)
            } finally {
                connection.disconnect()
            }
        }

    private fun JSONObject.optionalText(key: String): String? =
        (opt(key) as? String)?.trim()?.takeIf(String::isNotEmpty)

    private fun parseResult(json: JSONObject): SessionResult {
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
            summary = json.optionalText("summary"),
            feedback = json.optJSONArray("feedback")?.let { entries ->
                List(entries.length()) { entries.opt(it) as? String }
                    .mapNotNull { it?.trim()?.takeIf(String::isNotEmpty) }
            },
            aiAnswer = json.optionalText("aiAnswer"),
            segments = json.optJSONArray("segments")?.let { entries ->
                List(entries.length()) { index ->
                    val segment = entries.getJSONObject(index)
                    TranscriptSegment(segment.getInt("speaker"), segment.getString("text"))
                }
            }.orEmpty(),
            partialTranscript = json.optionalText("partialTranscript"),
            partialIsSelf = json.optBoolean("partialIsSelf"),
            warning = json.optJSONObject("warning")?.let {
                BalanceWarning(it.getInt("speaker"), it.getDouble("share"))
            },
            error = if (json.isNull("error")) null else json.getString("error"),
            realtime = json.optBoolean("realtime"),
            voiceProfile = json.optJSONArray("voiceProfile")?.toString(),
        )
    }
}
