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
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.delay
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchCommandReply
import com.example.communicationassistant.ui.theme.CommunicationAssistantTheme

class MainActivity : ComponentActivity() {
    companion object {
        private const val LAUNCH_SCREEN_MILLIS = 1500L
        /** 時計・グラスからの操作を受け付ける、表示中の操作画面。 */
        internal var active: MainActivity? = null
            private set
    }

    private val session by lazy { SessionViewModel.of(application) }
    private var enrollAfterPermission = false
    private var appendVoiceAfterPermission = false
    private val glassDisplay by lazy { GlassDisplayLauncher(this) }
    private val microphonePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startWithNotifications(enrollAfterPermission, appendVoiceAfterPermission)
        if (!granted) session.microphoneDenied()
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        session.start(enroll = false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enrollAfterPermission = savedInstanceState?.getBoolean("enrollAfterPermission") ?: false
        appendVoiceAfterPermission = savedInstanceState?.getBoolean("appendVoiceAfterPermission") ?: false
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
                var launching by rememberSaveable { mutableStateOf(true) }
                LaunchedEffect(Unit) {
                    delay(LAUNCH_SCREEN_MILLIS)
                    launching = false
                }
                Box(Modifier.fillMaxSize()) {
                    ConversationScreen(
                        state,
                        start = { enroll -> start(enroll, appendVoice = false) },
                        stop = session::stop,
                        updateNotificationSettings = session::updateNotificationSettings,
                        updateServerUrl = session::updateServerUrl,
                        appendVoice = { start(enroll = true, appendVoice = true) },
                        deleteVoice = { session.deleteVoice() },
                        selectSelfSpeaker = session::selectSelfSpeaker,
                    )
                    AnimatedVisibility(visible = launching, enter = EnterTransition.None, exit = fadeOut(tween(300))) {
                        LaunchScreen()
                    }
                }
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("enrollAfterPermission", enrollAfterPermission)
        outState.putBoolean("appendVoiceAfterPermission", appendVoiceAfterPermission)
        super.onSaveInstanceState(outState)
    }

    private fun start(enroll: Boolean, appendVoice: Boolean = false) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            enrollAfterPermission = enroll
            appendVoiceAfterPermission = appendVoice
            microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            startWithNotifications(enroll, appendVoice)
        }
    }

    private fun startWithNotifications(enroll: Boolean, appendVoice: Boolean = false) {
        if (enroll || !requestNotificationPermission()) session.start(enroll, appendVoice)
    }

    private fun requestNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        ) return false

        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        return true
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
        // 外部ディスプレイの抜き差しによる再生成と、グラス画面が表示されている間は録音を止めない。
        if (!isChangingConfigurations && !VisibleScreens.any) session.stop()
        super.onStop()
    }
}
