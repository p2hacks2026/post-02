package com.example.communicationassistant

import android.Manifest
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModelProvider
import com.example.communicationassistant.ui.theme.CommunicationAssistantTheme

class MainActivity : ComponentActivity() {
    private val session by lazy { ViewModelProvider(this)[SessionViewModel::class.java] }
    private var dummyAfterPermission = false
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && session.state.value.mode == CaptureMode.Microphone) startWithNotifications()
        if (!granted) session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (dummyAfterPermission) {
            if (granted) sendDummyNotification() else showNotificationsDisabled()
        } else {
            session.start()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        dummyAfterPermission = savedInstanceState?.getBoolean("dummyAfterPermission") ?: false
        val debug = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        setContent {
            CommunicationAssistantTheme(darkTheme = false, dynamicColor = false) {
                val state by session.state.collectAsState()
                val recording = state.phase == Phase.Recording
                DisposableEffect(recording) {
                    if (recording) window.addFlags(FLAG_KEEP_SCREEN_ON)
                    onDispose { window.clearFlags(FLAG_KEEP_SCREEN_ON) }
                }
                ConversationScreen(
                    state, session::changeServer, session::changeMode, ::start, session::stop,
                    if (debug) ::requestDummyNotification else null,
                )
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("dummyAfterPermission", dummyAfterPermission)
        super.onSaveInstanceState(outState)
    }

    private fun start() {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (session.state.value.mode == CaptureMode.Microphone && !granted) {
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            startWithNotifications()
        }
    }

    private fun startWithNotifications() {
        if (!requestNotificationPermission(dummy = false)) session.start()
    }

    private fun requestDummyNotification() {
        if (!requestNotificationPermission(dummy = true)) sendDummyNotification()
    }

    private fun requestNotificationPermission(dummy: Boolean): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) return false

        dummyAfterPermission = dummy
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        return true
    }

    private fun sendDummyNotification() {
        if (!session.sendDummyNotification()) showNotificationsDisabled()
    }

    private fun showNotificationsDisabled() {
        Toast.makeText(this, "端末の設定で会話フィードバック通知を許可してください。", Toast.LENGTH_LONG).show()
    }

    override fun onStop() {
        session.stop()
        super.onStop()
    }
}
