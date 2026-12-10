package com.example.communicationassistant

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import java.util.concurrent.ConcurrentHashMap

/**
 * アプリの画面（スマホの操作画面・グラス専用画面）のうち表示中のもの。
 * 画面に同じ内容が出ている間は、Android の通知を送らない（#116）。
 */
internal object VisibleScreens {
    private val screens = ConcurrentHashMap.newKeySet<Any>()

    fun shown(screen: Any) {
        screens.add(screen)
    }

    fun hidden(screen: Any) {
        screens.remove(screen)
    }

    val any get() = screens.isNotEmpty()
}

internal class FeedbackNotifications(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    fun post(message: String): Boolean {
        val channel = NotificationChannel(
            CHANNEL_ID, "会話フィードバック", NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
        }
        manager.createNotificationChannel(channel)
        if (!manager.areNotificationsEnabled() ||
            manager.getNotificationChannel(CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE
        ) return false

        val openApp = PendingIntent.getActivity(
            context, 0,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_feedback_notification)
            .setContentTitle("会話フィードバック")
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(openApp)
            .setAutoCancel(true)
            .build()
        return try {
            manager.notify(NOTIFICATION_ID, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    private companion object {
        const val CHANNEL_ID = "conversation_feedback"
        const val NOTIFICATION_ID = 1
    }
}
