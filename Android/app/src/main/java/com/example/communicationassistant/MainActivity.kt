package com.example.communicationassistant

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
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
        /** 時計・グラスからの操作を受け付ける、表示中の操作画面。 */
        internal var active: MainActivity? = null
            private set
    }

    private val session by lazy { ViewModelProvider(this)[SessionViewModel::class.java] }
    private var enrollAfterPermission = false
    private val glassDisplay by lazy { GlassDisplayLauncher(this) }
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startWithNotifications(enrollAfterPermission)
        if (!granted) session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        session.start(enroll = false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enrollAfterPermission = savedInstanceState?.getBoolean("enrollAfterPermission") ?: false
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        setContent {
            CommunicationAssistantTheme {
                val state by session.state.collectAsState()
                val recording = state.phase == Phase.Recording
                DisposableEffect(recording) {
                    if (recording) window.addFlags(FLAG_KEEP_SCREEN_ON)
                    onDispose { window.clearFlags(FLAG_KEEP_SCREEN_ON) }
                }
                ConversationScreen(
                    state, ::start, session::stop, session::updateNotificationSettings,
                )
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("enrollAfterPermission", enrollAfterPermission)
        super.onSaveInstanceState(outState)
    }

    private fun start(enroll: Boolean) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            enrollAfterPermission = enroll
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            startWithNotifications(enroll)
        }
    }

    private fun startWithNotifications(enroll: Boolean) {
        if (enroll || !requestNotificationPermission()) session.start(enroll)
    }

    private fun requestNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) return false

        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        return true
    }

    /** グラス専用画面からの開始。マイクや通知の許可はスマホ側で求める。 */
    internal fun startFromGlass(enroll: Boolean) {
        if (!session.state.value.phase.busy) start(enroll)
    }

    internal fun handleWatchCommand(command: WatchCommand, recordingId: String): WatchCommandReply {
        val state = session.state.value
        return when (command) {
            WatchCommand.Start -> when {
                !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) -> WatchCommandReply.OpenPhone
                state.phase.busy -> WatchCommandReply.Busy
                // 声の登録は必須。未登録ならスマホ側で登録を促す。
                !state.voiceRegistered -> WatchCommandReply.OpenPhone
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
        active = this
        VisibleScreens.shown(this)
        glassDisplay.start()
    }

    override fun onStop() {
        if (active === this) active = null
        VisibleScreens.hidden(this)
        glassDisplay.stop()
        // 外部ディスプレイの抜き差しによる再生成では録音を止めない。
        if (!isChangingConfigurations) session.stop()
        super.onStop()
    }
}
