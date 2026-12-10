package com.example.communicationassistant

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * XREAL などの外部ディスプレイ（有線 DeX の拡張表示）に出す、グラス専用の表示。
 * スマホのアプリを開かなくても単独で起動でき、会話の開始・終了と声の登録をここから行う。
 */
class GlassActivity : ComponentActivity() {
    private val session by lazy { SessionViewModel.of(application) }
    private var enrollAfterPermission = false
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startWithNotifications(enrollAfterPermission) else session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        session.start(enroll = false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enrollAfterPermission = savedInstanceState?.getBoolean("enrollAfterPermission") ?: false
        enableEdgeToEdge()
        window.addFlags(FLAG_KEEP_SCREEN_ON)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        setContent {
            val state by session.state.collectAsState()
            GlassHudScreen(state = state, onStart = ::start, onStop = session::stop)
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("enrollAfterPermission", enrollAfterPermission)
        super.onSaveInstanceState(outState)
    }

    override fun onStart() {
        super.onStart()
        VisibleScreens.shown(this)
    }

    override fun onStop() {
        VisibleScreens.hidden(this)
        // スマホのアプリもグラス画面も見えなくなったら録音を止める。
        if (!isChangingConfigurations && !VisibleScreens.any) session.stop()
        super.onStop()
    }

    private fun start(enroll: Boolean) {
        if (session.state.value.phase.busy) return
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            startWithNotifications(enroll)
        } else {
            enrollAfterPermission = enroll
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun startWithNotifications(enroll: Boolean) {
        val needsNotificationPermission = !enroll && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        if (needsNotificationPermission) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            session.start(enroll)
        }
    }
}
