package com.example.communicationassistant.wear

import android.Manifest
import android.app.NotificationManager
import android.graphics.Bitmap
import android.os.Build
import android.os.SystemClock
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.wear.compose.material3.MaterialTheme
import com.example.communicationassistant.watchdata.WatchFeedback
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchFeedbackUpdate
import com.example.communicationassistant.watchdata.WatchSpeaker
import com.google.android.gms.wearable.DataMap
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class FeedbackScreenTest {
    @get:Rule
    val compose = createEmptyComposeRule()

    @Before
    fun grantWatchNotifications() {
        if (Build.VERSION.SDK_INT >= 33) {
            val instrumentation = InstrumentationRegistry.getInstrumentation()
            instrumentation.uiAutomation.grantRuntimePermission(
                instrumentation.targetContext.packageName,
                Manifest.permission.POST_NOTIFICATIONS,
            )
        }
    }

    @Test
    fun postsWarningNotificationOnlyOutsideInteractiveScreen() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = context.getSystemService(NotificationManager::class.java)
        val notifications = WatchConversationNotifications(context)
        val testNode = "alert-visibility-test"
        fun hasWarning() = manager.activeNotifications.any { it.tag == testNode }

        notifications.clearWarning(testNode)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                compose.waitUntil(timeoutMillis = 10_000) { interactiveConversationScreen }
                notifications.alertWarning(testNode)
                // NotificationManager posts asynchronously.
                SystemClock.sleep(500)
                assertFalse(hasWarning())

                scenario.moveToState(Lifecycle.State.CREATED)
                assertFalse(interactiveConversationScreen)
                notifications.alertWarning(testNode)
                compose.waitUntil(timeoutMillis = 5_000) { hasWarning() }
            }
        } finally {
            notifications.clearWarning(testNode)
        }
    }

    @Test
    fun ambientScreenShowsLiveSummaryWithoutConversationControls() {
        val feedback = mutableStateOf(WatchFeedback(recording = true))
        ActivityScenario.launch(MainActivity::class.java).use { activity ->
            activity.onActivity {
                it.setContent { MaterialTheme { AmbientConversationScreen(true, feedback.value, 0) } }
            }
            awaitText("会話中", "発話の集計待ち")
            compose.runOnIdle {
                feedback.value = feedback.value.copy(
                    speakers = listOf(WatchSpeaker("自分", 0.28, true), WatchSpeaker("話者1", 0.72, false)),
                    warning = "話者1が72%を占めています。",
                )
            }
            capture("ambient", "会話中", "発話割合 28%", "発話の偏り")
            compose.onNodeWithText("会話終了").assertDoesNotExist()
            compose.onNodeWithText("話者1が72%を占めています。").assertDoesNotExist()
            compose.runOnIdle { feedback.value = WatchFeedback() }
            awaitText("会話前")
            compose.onNodeWithText("発話の偏り").assertDoesNotExist()
        }
    }

    @Test
    fun showsDisconnectedWhenNoPhoneAppIsReachable() {
        ActivityScenario.launch(MainActivity::class.java).use {
            capture("disconnected", "スマホ未接続")
        }
    }

    @Test
    fun switchesScreensAsPhoneAvailabilityAndConversationChange() {
        val reachable = mutableStateOf<Boolean?>(null)
        val feedback = mutableStateOf<WatchFeedback?>(null)
        val pending = mutableStateOf<WatchCommand?>(null)
        ActivityScenario.launch(MainActivity::class.java).use { activity ->
            activity.onActivity {
                it.setContent {
                    MaterialTheme {
                        WatchScreen(
                            reachable.value,
                            feedback.value,
                            pending.value,
                            onStart = { pending.value = WatchCommand.Start },
                            onStop = { pending.value = WatchCommand.Stop },
                        )
                    }
                }
            }
            awaitText("接続を確認中")

            compose.runOnIdle { reachable.value = true }
            capture("before", "会話開始")
            compose.onNodeWithContentDescription("会話開始").performClick()
            awaitText("開始を確認中")
            compose.onNodeWithContentDescription("会話開始").assertDoesNotExist()

            compose.runOnIdle {
                feedback.value = WatchFeedback(recording = true, busy = true, recordingId = "demo")
                pending.value = null
            }
            capture("waiting", "会話中", "会話終了")
            assertProgress("発話の集計待ち")

            val speakers = listOf(WatchSpeaker("自分", 0.35, true), WatchSpeaker("話者1", 0.65, false))
            compose.runOnIdle { feedback.value = WatchFeedback(speakers = speakers, recording = true, busy = true, recordingId = "demo") }
            capture("ratio", "会話中")
            assertProgress("自分の発話割合 35%")

            val warning = "話者1が72%を占めています。"
            val unbalanced = listOf(WatchSpeaker("自分", 0.28, true), WatchSpeaker("話者1", 0.72, false))
            compose.runOnIdle {
                feedback.value = WatchFeedback(speakers = unbalanced, warning = warning, recording = true, busy = true, recordingId = "demo")
            }
            capture("warning", "会話中", "発話の偏り", warning)
            assertProgress("自分の発話割合 28%")

            compose.runOnIdle { reachable.value = false }
            awaitText("スマホ未接続")
            compose.onNodeWithContentDescription("会話終了").assertDoesNotExist()

            compose.runOnIdle { reachable.value = true }
            awaitText("会話中")
            assertProgress("自分の発話割合 28%")
            compose.onNodeWithContentDescription("会話終了").performClick()
            awaitText("終了を確認中")
            compose.runOnIdle {
                feedback.value = WatchFeedback(busy = true)
                pending.value = null
            }
            awaitText("スマホで処理中")
            compose.runOnIdle { feedback.value = WatchFeedback() }
            awaitText("会話開始")
            compose.onNodeWithText("発話の偏り").assertDoesNotExist()
        }
    }

    @Test
    fun preservesRecordingStateInDataLayerPayload() {
        val active = WatchFeedback(
            speakers = listOf(WatchSpeaker("自分", 0.35, true)),
            recording = true,
            busy = true,
            recordingId = "demo",
            recordingStartedAtMillis = 1_765_000_000_000L,
            warning = "例 · 発言",
            discriminationWarning = true,
        )
        val updatedAt = 1_765_000_001_000L
        val activeRequest = active.toRequest(updatedAt)
        val activeUpdate = WatchFeedbackUpdate.fromDataMap(
            DataMap.fromByteArray(checkNotNull(activeRequest.data)),
        )
        assertEquals(WatchFeedbackUpdate(active, updatedAt), activeUpdate)

        val stopped = WatchFeedback()
        val stoppedRequest = stopped.toRequest(updatedAt + 1)
        val stoppedUpdate = WatchFeedbackUpdate.fromDataMap(
            DataMap.fromByteArray(checkNotNull(stoppedRequest.data)),
        )
        assertEquals(WatchFeedbackUpdate(stopped, updatedAt + 1), stoppedUpdate)
    }

    private fun capture(name: String, vararg expected: String) {
        awaitText(*expected)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val screenshot = compose.onRoot().captureToImage().asAndroidBitmap()
        val destination = File(instrumentation.targetContext.cacheDir, "watch-$name.png")
        destination.outputStream().use { assertTrue(screenshot.compress(Bitmap.CompressFormat.PNG, 100, it)) }
    }

    private fun assertProgress(expected: String) {
        compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, expected)).assertExists()
    }

    private fun awaitText(vararg expected: String) {
        for (text in expected) {
            compose.waitUntilAtLeastOneExists(hasText(text) or hasContentDescription(text), timeoutMillis = 15_000)
        }
    }
}
