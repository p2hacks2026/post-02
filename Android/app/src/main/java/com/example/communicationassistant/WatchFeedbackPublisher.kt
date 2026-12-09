package com.example.communicationassistant

import android.content.Context
import android.util.Log
import com.example.communicationassistant.watchdata.WatchFeedback
import com.example.communicationassistant.watchdata.WatchSpeaker
import com.google.android.gms.wearable.Wearable

internal class WatchFeedbackPublisher(context: Context) {
    private val client by lazy { Wearable.getDataClient(context) }
    private var lastFeedback: WatchFeedback? = null
    private var updatedAt = 0L

    fun publish(recording: Boolean, busy: Boolean, result: SessionResult?) {
        val feedback = WatchFeedback(
            speakers = result?.speakers.orEmpty().map { WatchSpeaker(speakerName(it.id), it.share, isSelf = it.id == 0) },
            warning = result?.warning?.detail(),
            recording = recording,
            busy = busy,
            recordingId = result?.id,
        )
        if (feedback == lastFeedback) return
        lastFeedback = feedback
        updatedAt = maxOf(System.currentTimeMillis(), updatedAt + 1)
        val sentAt = updatedAt
        client.putDataItem(feedback.toRequest(sentAt)).addOnFailureListener { error ->
            if (sentAt == updatedAt) lastFeedback = null
            Log.w("WatchFeedbackPublisher", "Wear OS feedback could not be synced", error)
        }
    }
}
