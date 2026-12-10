package com.example.communicationassistant.wear

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import androidx.core.content.edit
import androidx.wear.ongoing.OngoingActivity
import androidx.wear.ongoing.Status
import com.example.communicationassistant.watchdata.WATCH_FEEDBACK_PATH
import com.example.communicationassistant.watchdata.WatchFeedback
import com.example.communicationassistant.watchdata.WatchFeedbackUpdate
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService
import kotlin.math.roundToInt

@Volatile
internal var interactiveConversationScreen = false

class WatchFeedbackListenerService : WearableListenerService() {
    private val history by lazy { getSharedPreferences("watch_feedback_history", MODE_PRIVATE) }
    private val notifications by lazy { WatchConversationNotifications(this) }

    override fun onDataChanged(events: DataEventBuffer) {
        for (event in events) {
            val item = event.dataItem
            if (item.uri.path != WATCH_FEEDBACK_PATH) continue
            val node = item.uri.host ?: continue
            when (event.type) {
                DataEvent.TYPE_CHANGED -> onFeedback(node, WatchFeedbackUpdate.from(item))
                DataEvent.TYPE_DELETED -> notifications.clearConversation(node)
            }
        }
    }

    private fun onFeedback(node: String, update: WatchFeedbackUpdate) {
        if (update.updatedAt <= history.getLong("$node.timestamp", Long.MIN_VALUE)) return
        val feedback = update.feedback
        val warning = feedback.recording && !feedback.warning.isNullOrBlank()
        val sameWarning = history.getBoolean("$node.warning", false) &&
            history.getString("$node.recording", null) == feedback.recordingId
        history.edit {
            putLong("$node.timestamp", update.updatedAt)
            putBoolean("$node.warning", warning)
            putString("$node.recording", feedback.recordingId)
        }

        if (feedback.recording) {
            notifications.showConversation(node, feedback)
            if (warning && !sameWarning) notifications.alertWarning(node)
            if (!warning) notifications.clearWarning(node)
        } else {
            notifications.clearConversation(node)
        }
    }
}

internal class WatchConversationNotifications(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    fun showConversation(node: String, feedback: WatchFeedback) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val title = context.getString(R.string.conversation_in_progress)
        val share = feedback.displaySpeaker()?.share
        val text = if (share == null) {
            context.getString(R.string.waiting_for_speech)
        } else {
            context.getString(R.string.ambient_speech_share, (share * 100).roundToInt())
        }
        if (manager.activeNotifications.any {
                it.id == CONVERSATION && it.tag == node &&
                    it.notification.extras.getCharSequence(Notification.EXTRA_TEXT) == text
            }) return
        manager.createNotificationChannel(
            NotificationChannel(STATUS_CHANNEL, context.getString(R.string.conversation_notifications), NotificationManager.IMPORTANCE_LOW),
        )
        val builder = notification(STATUS_CHANNEL)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
        OngoingActivity.Builder(context, node, CONVERSATION, builder)
            .setStatus(Status.forPart(Status.TextPart(title)))
            .build()
            .apply(context)
        manager.notify(node, CONVERSATION, builder.build())
    }

    fun alertWarning(node: String) {
        if (interactiveConversationScreen) {
            vibrateWarning()
        } else {
            showWarning(node)
        }
    }

    @Suppress("DEPRECATION")
    private fun vibrateWarning() {
        val effect = VibrationEffect.createWaveform(warningVibrationPattern, -1)
        if (Build.VERSION.SDK_INT >= 33) {
            context.getSystemService(VibratorManager::class.java)?.defaultVibrator?.vibrate(
                effect,
                VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH),
            )
        } else {
            context.getSystemService(Vibrator::class.java)?.vibrate(
                effect,
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION).build(),
            )
        }
    }

    private fun showWarning(node: String) {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val channel = NotificationChannel(
            WARNING_CHANNEL,
            context.getString(R.string.warning_notifications),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            setSound(null, null)
            enableVibration(true)
            vibrationPattern = warningVibrationPattern
        }
        manager.createNotificationChannel(channel)
        manager.notify(
            node,
            WARNING,
            notification(WARNING_CHANNEL)
                .setContentTitle(context.getString(R.string.balance_warning))
                .setAutoCancel(true)
                .build(),
        )
    }

    fun clearConversation(node: String) {
        manager.cancel(node, CONVERSATION)
        clearWarning(node)
    }

    fun clearWarning(node: String) = manager.cancel(node, WARNING)

    private fun notification(channel: String): NotificationCompat.Builder {
        val intent = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val openWatch = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(context, channel)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentIntent(openWatch)
            .setShowWhen(false)
            .setLocalOnly(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    }

    private companion object {
        const val STATUS_CHANNEL = "conversation_status"
        const val WARNING_CHANNEL = "conversation_warning"
        const val CONVERSATION = 1
        const val WARNING = 2
        val warningVibrationPattern = longArrayOf(0L, 250L, 100L, 250L)
    }
}
