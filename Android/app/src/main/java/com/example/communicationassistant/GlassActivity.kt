package com.example.communicationassistant

import android.os.Bundle
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.flow.MutableStateFlow

private val idleState = MutableStateFlow(SessionUiState())

/**
 * XREAL などの外部ディスプレイ（有線 DeX の拡張表示）に出す、グラス専用の表示。
 * 同じ会話状態を黒背景で表示し、会話の開始・終了と声の登録はスマホの [MainActivity] を通して行う。
 */
class GlassActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        window.addFlags(FLAG_KEEP_SCREEN_ON)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        setContent {
            val session by SessionViewModel.current.collectAsState()
            val state by (session?.state ?: idleState).collectAsState()
            GlassHudScreen(
                state = state,
                onStart = { enroll -> MainActivity.active?.startFromGlass(enroll) != null },
                onStop = { session?.stop() },
            )
        }
    }

    override fun onStart() {
        super.onStart()
        VisibleScreens.shown(this)
    }

    override fun onStop() {
        VisibleScreens.hidden(this)
        super.onStop()
    }
}
