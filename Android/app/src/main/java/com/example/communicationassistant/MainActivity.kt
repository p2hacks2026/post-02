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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchCommandReply
import com.example.communicationassistant.ui.theme.CommunicationAssistantTheme

class MainActivity : ComponentActivity() {
    companion object {
        internal var activeForWatch: MainActivity? = null
            private set
    }

    private val session by lazy { ViewModelProvider(this)[SessionViewModel::class.java] }
    private var enrollAfterPermission = false
    private var dummyAfterPermission = false
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted && session.state.value.mode == CaptureMode.Microphone) startWithNotifications(enrollAfterPermission)
        if (!granted) session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (dummyAfterPermission) {
            if (granted) sendDummyNotification() else showNotificationsDisabled()
        } else {
            session.start(enroll = false)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enrollAfterPermission = savedInstanceState?.getBoolean("enrollAfterPermission") ?: false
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
                    session::deleteVoiceProfile, if (debug) ::requestDummyNotification else null,
                )
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("enrollAfterPermission", enrollAfterPermission)
        outState.putBoolean("dummyAfterPermission", dummyAfterPermission)
        super.onSaveInstanceState(outState)
    }

    private fun start(enroll: Boolean) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (session.state.value.mode == CaptureMode.Microphone && !granted) {
            enrollAfterPermission = enroll
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            startWithNotifications(enroll)
        }
    }

    private fun startWithNotifications(enroll: Boolean) {
        if (enroll || !requestNotificationPermission(dummy = false)) session.start(enroll)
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

    internal fun handleWatchCommand(command: WatchCommand, recordingId: String): WatchCommandReply {
        val state = session.state.value
        return when (command) {
            WatchCommand.Start -> when {
                !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) -> WatchCommandReply.OpenPhone
                state.phase.busy -> WatchCommandReply.Busy
                state.mode == CaptureMode.Microphone &&
                    ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED -> {
                    start(enroll = false)
                    WatchCommandReply.MicrophonePermission
                }
                else -> {
                    session.start(enroll = false)
                    WatchCommandReply.Accepted
                }
            }
            WatchCommand.Stop -> when {
                recordingId.isEmpty() || state.enrolling || state.result?.id != recordingId -> WatchCommandReply.ConversationChanged
                else -> {
                    session.stop()
                    WatchCommandReply.Accepted
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        activeForWatch = this
    }

    override fun onStop() {
        if (activeForWatch === this) activeForWatch = null
        session.stop()
        super.onStop()
    }
}
