package com.example.communicationassistant.watchdata

import com.google.android.gms.wearable.DataItem
import com.google.android.gms.wearable.DataMap
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.PutDataMapRequest

internal const val WATCH_FEEDBACK_PATH = "/conversation/feedback"
internal const val WATCH_PHONE_CAPABILITY = "conversation_feedback_phone"
internal const val WATCH_OPEN_CONVERSATION_CAPABILITY = "conversation_open_on_watch"
internal const val WATCH_CONVERSATION_URI = "communication-assistant://wear/conversation"

internal data class WatchSpeaker(val name: String, val share: Double, val isSelf: Boolean)

internal data class WatchFeedback(
    val speakers: List<WatchSpeaker> = emptyList(),
    val warning: String? = null,
    val recording: Boolean = false,
    val busy: Boolean = false,
    val recordingId: String? = null,
    val recordingStartedAtMillis: Long? = null,
    val discriminationWarning: Boolean = false,
) {
    fun toRequest(updatedAt: Long) = PutDataMapRequest.create(WATCH_FEEDBACK_PATH).apply {
        dataMap.putLong("updatedAt", updatedAt)
        dataMap.putBoolean("recording", recording)
        dataMap.putBoolean("busy", busy)
        recordingId?.let { dataMap.putString("recordingId", it) }
        recordingStartedAtMillis?.let { dataMap.putLong("recordingStartedAtMillis", it) }
        dataMap.putBoolean("discriminationWarning", discriminationWarning)
        dataMap.putDataMapArrayList("speakers", speakers.mapTo(ArrayList()) { speaker ->
            DataMap().apply {
                putString("name", speaker.name)
                putDouble("share", speaker.share)
                putBoolean("isSelf", speaker.isSelf)
            }
        })
        warning?.let { dataMap.putString("warning", it) }
    }.asPutDataRequest().setUrgent()
}

internal data class WatchFeedbackUpdate(val feedback: WatchFeedback, val updatedAt: Long) {
    companion object {
        fun from(item: DataItem) = fromDataMap(DataMapItem.fromDataItem(item).dataMap)

        fun fromDataMap(data: DataMap): WatchFeedbackUpdate {
            val speakers = data.getDataMapArrayList("speakers").orEmpty().mapNotNull { speaker ->
                val name = speaker.getString("name") ?: return@mapNotNull null
                val share = speaker.getDouble("share")
                if (share in 0.0..1.0) WatchSpeaker(name, share, speaker.getBoolean("isSelf")) else null
            }
            return WatchFeedbackUpdate(
                WatchFeedback(
                    speakers = speakers,
                    warning = data.getString("warning")?.let {
                        if (data.getBoolean("discriminationWarning")) it else it.substringAfter("·").trim()
                    },
                    recording = data.getBoolean("recording"),
                    busy = data.getBoolean("busy"),
                    recordingId = data.getString("recordingId"),
                    recordingStartedAtMillis = data.getLong("recordingStartedAtMillis").takeIf { it > 0 },
                    discriminationWarning = data.getBoolean("discriminationWarning"),
                ),
                data.getLong("updatedAt"),
            )
        }
    }
}
