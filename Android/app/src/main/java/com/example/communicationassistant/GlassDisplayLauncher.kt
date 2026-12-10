package com.example.communicationassistant

import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.view.Display

/**
 * 外部ディスプレイ（XREAL One Pro を有線 DeX で接続した拡張表示）が見えている間、
 * そこに [GlassActivity] を出す。接続中・再接続時のどちらでも同じ会話状態を表示する。
 */
internal class GlassDisplayLauncher(private val context: Context) : DisplayManager.DisplayListener {
    private val displays = context.getSystemService(DisplayManager::class.java)

    fun start() {
        displays.registerDisplayListener(this, null)
        launchOnExternalDisplay()
    }

    fun stop() = displays.unregisterDisplayListener(this)

    override fun onDisplayAdded(displayId: Int) = launchOnExternalDisplay()
    override fun onDisplayChanged(displayId: Int) = Unit
    override fun onDisplayRemoved(displayId: Int) = Unit

    private fun launchOnExternalDisplay() {
        val target = displays.displays.firstOrNull(::isExternal) ?: return
        val intent = Intent(context, GlassActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val options = ActivityOptions.makeBasic().setLaunchDisplayId(target.displayId)
        runCatching { context.startActivity(intent, options.toBundle()) }
    }

    private fun isExternal(display: Display) =
        display.displayId != Display.DEFAULT_DISPLAY &&
            display.state != Display.STATE_OFF &&
            (display.flags and Display.FLAG_PRIVATE) == 0
}
