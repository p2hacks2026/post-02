package com.example.communicationassistant

import android.Manifest
import android.os.SystemClock
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchCommandReply
import com.google.android.gms.tasks.Tasks
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WatchConversationTest {
    @Test
    fun watchRequestsStartAndStopOnPhone() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        assumeTrue(
            "Pass watchLiveTest=true to record from the microphone against the deployed backend",
            InstrumentationRegistry.getArguments().getString("watchLiveTest") == "true",
        )
        instrumentation.uiAutomation.grantRuntimePermission(
            instrumentation.targetContext.packageName,
            Manifest.permission.RECORD_AUDIO,
        )

        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var session: SessionViewModel
            scenario.onActivity {
                session = ViewModelProvider(it)[SessionViewModel::class.java]
            }

            assertEquals(WatchCommandReply.Accepted.name, request(WatchCommand.Start))
            waitForPhase(session, Phase.Recording)
            assertEquals(WatchCommandReply.Busy.name, request(WatchCommand.Start))
            assertEquals(WatchCommandReply.ConversationChanged.name, request(WatchCommand.Stop, "previous-recording"))
            assertEquals(Phase.Recording, session.state.value.phase)

            waitUntil(session, timeoutMillis = 15_000) { (it.result?.receivedSeconds ?: 0.0) >= 1.0 }
            val recordingId = checkNotNull(session.state.value.result).id
            assertEquals(WatchCommandReply.Accepted.name, request(WatchCommand.Stop, recordingId))
            waitUntil(session, timeoutMillis = 60_000) { it.phase == Phase.Complete }

            scenario.moveToState(Lifecycle.State.CREATED)
            assertEquals(WatchCommandReply.OpenPhone.name, request(WatchCommand.Start))
        }
    }

    private fun request(command: WatchCommand, payload: String = ""): String {
        val response = checkNotNull(
            WatchConversationService().onRequest("watch-test", command.path, payload.encodeToByteArray()),
        )
        return Tasks.await(response, 5, TimeUnit.SECONDS).decodeToString()
    }

    private fun waitForPhase(session: SessionViewModel, phase: Phase) {
        waitUntil(session, timeoutMillis = 15_000) { it.phase == phase }
    }

    private fun waitUntil(session: SessionViewModel, timeoutMillis: Long, condition: (SessionUiState) -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (!condition(session.state.value) && session.state.value.phase != Phase.Failed &&
            SystemClock.uptimeMillis() < deadline
        ) {
            SystemClock.sleep(50)
        }
        assertTrue(session.state.value.error, condition(session.state.value))
    }
}
