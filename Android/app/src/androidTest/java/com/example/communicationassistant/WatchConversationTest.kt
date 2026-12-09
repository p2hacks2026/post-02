package com.example.communicationassistant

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
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WatchConversationTest {
    @Test
    fun watchRequestsStartAndStopOnPhone() {
        val server = InstrumentationRegistry.getArguments().getString("watchDemoServer")
        assumeTrue("Pass watchDemoServer pointing to the local demo backend", !server.isNullOrEmpty())

        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            lateinit var session: SessionViewModel
            scenario.onActivity {
                session = ViewModelProvider(it)[SessionViewModel::class.java]
                session.changeMode(CaptureMode.Demo)
                session.changeServer(checkNotNull(server))
            }

            assertEquals(WatchCommandReply.Accepted.name, request(WatchCommand.Start))
            waitForPhase(session, Phase.Recording)
            assertEquals(WatchCommandReply.Busy.name, request(WatchCommand.Start))
            assertEquals(WatchCommandReply.ConversationChanged.name, request(WatchCommand.Stop, "previous-recording"))
            assertEquals(Phase.Recording, session.state.value.phase)

            val recordingId = checkNotNull(session.state.value.result).id
            assertEquals(WatchCommandReply.Accepted.name, request(WatchCommand.Stop, recordingId))
            waitForPhase(session, Phase.Complete)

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
        val deadline = SystemClock.uptimeMillis() + 8_000
        while (session.state.value.phase != phase && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(50)
        }
        assertEquals(session.state.value.error, phase, session.state.value.phase)
    }
}
