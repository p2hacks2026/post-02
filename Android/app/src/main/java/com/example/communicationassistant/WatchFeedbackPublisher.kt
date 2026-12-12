package com.example.communicationassistant

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.example.communicationassistant.watchdata.WATCH_CONVERSATION_URI
import com.example.communicationassistant.watchdata.WATCH_OPEN_CONVERSATION_CAPABILITY
import com.example.communicationassistant.watchdata.WatchFeedback
import com.example.communicationassistant.watchdata.WatchSpeaker
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.ExecutionException

internal fun buildWatchFeedback(
    recording: Boolean,
    busy: Boolean,
    result: SessionResult?,
    recordingStartedAtMillis: Long?,
    notificationSettings: NotificationSettings = NotificationSettings(),
): WatchFeedback {
    val discrimination = result?.feedbackEntries()
        ?.lastOrNull { !it.pending && it.category?.isAlert == true && notificationSettings.allows(it) }
    val balance = result?.warning?.detail()
        ?.takeIf { notificationSettings.allows(FeedbackItem(FeedbackCategory.Warning, it, subcategory = SUBCATEGORY_BALANCE)) }
    return WatchFeedback(
        speakers = result?.speakers.orEmpty().map { WatchSpeaker(speakerName(it.id), it.share, isSelf = it.id == 0) },
        warning = discrimination?.displayText() ?: balance,
        discriminationWarning = discrimination != null,
        recordingStartedAtMillis = recordingStartedAtMillis,
        recording = recording,
        busy = busy,
        recordingId = result?.id,
    )
}

internal class WatchFeedbackPublisher(context: Context) {
    private val client by lazy { Wearable.getDataClient(context) }
    private val capabilities by lazy { Wearable.getCapabilityClient(context) }
    private val mainExecutor by lazy { ContextCompat.getMainExecutor(context) }
    private val remoteActivity by lazy { RemoteActivityHelper(context, mainExecutor) }
    private var lastFeedback: WatchFeedback? = null
    private var updatedAt = 0L
    private var activeRecordingId: String? = null
    private var launchRequested = false

    fun publish(
        recording: Boolean,
        busy: Boolean,
        result: SessionResult?,
        recordingStartedAtMillis: Long?,
        notificationSettings: NotificationSettings = NotificationSettings(),
    ) {
        val feedback = buildWatchFeedback(recording, busy, result, recordingStartedAtMillis, notificationSettings)
        val recordingId = feedback.recordingId.takeIf { recording }
        if (recordingId != activeRecordingId) {
            activeRecordingId = recordingId
            launchRequested = false
        }
        if (feedback == lastFeedback) return
        lastFeedback = feedback
        updatedAt = maxOf(System.currentTimeMillis(), updatedAt + 1)
        val sentAt = updatedAt
        client.putDataItem(feedback.toRequest(sentAt))
            .addOnSuccessListener {
                if (recordingId != null && recordingId == activeRecordingId && !launchRequested) {
                    launchRequested = true
                    openConversationOnWatch(recordingId)
                }
            }
            .addOnFailureListener { error ->
                if (sentAt == updatedAt) lastFeedback = null
                Log.w("WatchFeedbackPublisher", "Wear OS feedback could not be synced", error)
            }
    }

    private fun openConversationOnWatch(recordingId: String) {
        capabilities.getCapability(WATCH_OPEN_CONVERSATION_CAPABILITY, CapabilityClient.FILTER_REACHABLE)
            .addOnSuccessListener { capability ->
                if (recordingId != activeRecordingId) return@addOnSuccessListener
                val intent = Intent(Intent.ACTION_VIEW, WATCH_CONVERSATION_URI.toUri())
                    .addCategory(Intent.CATEGORY_BROWSABLE)
                val targets = capability.nodes.filter { it.isNearby }.ifEmpty { capability.nodes.toList() }
                for (node in targets) {
                    val launch = remoteActivity.startRemoteActivity(intent, node.id)
                    launch.addListener({
                        try {
                            launch.get()
                        } catch (error: ExecutionException) {
                            Log.w("WatchFeedbackPublisher", "Wear OS conversation could not be opened", error.cause)
                        }
                    }, mainExecutor)
                }
            }
            .addOnFailureListener { error ->
                Log.w("WatchFeedbackPublisher", "Wear OS launch capability could not be checked", error)
            }
    }
}
