package com.example.communicationassistant

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * 会話中だけ動くマイク用のフォアグラウンドサービス。
 * スマホの画面が消えても、グラス画面が表示されている間は録音を続けられるようにする。
 * 録音そのものは [SessionViewModel] が行い、ここは OS にマイクの継続利用を示すだけ。
 */
class ConversationService : Service() {
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val manager = getSystemService(NotificationManager::class.java)
        // 常駐通知は消せないため、音も振動もない最小限の重要度にする。
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "録音中の表示", NotificationManager.IMPORTANCE_LOW),
        )
        val openApp = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_feedback_notification)
            .setContentTitle(getString(R.string.recording_notification_title))
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openApp)
            .build()
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val CHANNEL_ID = "conversation_recording"
        private const val NOTIFICATION_ID = 2

        fun start(context: Context) =
            ContextCompat.startForegroundService(context, Intent(context, ConversationService::class.java))

        fun stop(context: Context) {
            context.stopService(Intent(context, ConversationService::class.java))
        }
    }
}
