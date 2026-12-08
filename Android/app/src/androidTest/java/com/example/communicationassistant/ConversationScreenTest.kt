package com.example.communicationassistant

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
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
}
