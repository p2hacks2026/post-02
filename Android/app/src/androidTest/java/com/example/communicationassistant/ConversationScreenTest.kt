package com.example.communicationassistant

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConversationScreenTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun conversationEndsOnlyAfterConfirming() {
        var stopRequests = 0
        compose.setContent {
            ConversationScreen(
                state = SessionUiState(server = "http://localhost", phase = Phase.Recording),
                changeServer = {},
                changeMode = {},
                start = {},
                stop = { stopRequests++ },
                deleteVoiceProfile = {},
                sendDummyNotification = null,
            )
        }

        compose.onNodeWithText("発話割合").assertIsDisplayed()
        compose.onNodeWithText("会話中").performClick()
        compose.onNodeWithText("会話を終了しますか？").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, stopRequests) }

        compose.onNodeWithText("続ける").performClick()
        compose.onNodeWithText("会話を終了しますか？").assertDoesNotExist()
        compose.onNodeWithText("発話割合").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, stopRequests) }

        compose.onNodeWithText("会話中").performClick()
        compose.onNodeWithText("終了する").performClick()
        compose.onNodeWithText("会話を終了しますか？").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, stopRequests) }
    }

    @Test
    fun showsServerAnswerAlongsideBalanceWarningAndTranscript() {
        val result = SessionResult(
            id = "session",
            status = "recording",
            receivedSeconds = 12.0,
            analyzedSeconds = 11.0,
            speakers = emptyList(),
            summary = null,
            feedback = null,
            aiAnswer = "相手の意見を尊重しましょう。",
            segments = listOf(TranscriptSegment(1, "確定した発話")),
            partialTranscript = "途中の発話",
            partialIsSelf = true,
            warning = BalanceWarning(0, 0.8),
            error = null,
            realtime = true,
            voiceProfile = null,
        )
        compose.setContent {
            ConversationScreen(
                state = SessionUiState(server = DEPLOYED_SERVER_URL, phase = Phase.Recording)
                    .withResult(result)
                    .withResult(result.copy(aiAnswer = null)),
                changeServer = {},
                changeMode = {},
                start = {},
                stop = {},
                deleteVoiceProfile = {},
                sendDummyNotification = null,
            )
        }

        compose.onNodeWithText("相手の意見を尊重しましょう。").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("発話の偏り", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("話者1  確定した発話").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("自分・認識中  途中の発話").performScrollTo().assertIsDisplayed()
    }
}
