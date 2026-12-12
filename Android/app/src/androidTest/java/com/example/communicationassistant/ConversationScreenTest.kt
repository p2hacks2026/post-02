package com.example.communicationassistant

import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ConversationScreenTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun transcriptUpdatesFromPartialToFinal() {
        val result = SessionResult(
            id = "recording",
            status = "recording",
            receivedSeconds = 2.0,
            analyzedSeconds = 1.0,
            speakers = emptyList(),
            summary = null,
            feedback = null,
            warning = null,
            error = null,
            realtime = true,
            voiceProfile = null,
            segments = listOf(TranscriptSegment(1, "こんにちは")),
            partialTranscript = "認識中の発言",
            partialIsSelf = true,
        )
        val session = mutableStateOf(SessionUiState(phase = Phase.Recording, result = result))
        compose.setContent {
            ConversationScreen(session.value, start = {}, stop = {})
        }

        compose.onNodeWithText("文字起こし").assertIsDisplayed()
        compose.onNodeWithText("話者1：こんにちは", substring = true).assertIsDisplayed()
        compose.onNodeWithText("自分：認識中の発言", substring = true).assertIsDisplayed()

        compose.runOnIdle {
            session.value = session.value.copy(
                result = result.copy(
                    segments = result.segments + TranscriptSegment(0, "確定した発言"),
                    partialTranscript = null,
                    partialIsSelf = false,
                ),
            )
        }

        compose.onNodeWithText("自分：確定した発言", substring = true).assertIsDisplayed()
        compose.onNodeWithText("認識中の発言", substring = true).assertDoesNotExist()
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun transcriptScrollbarIsVisibleWithoutScrolling() {
        val result = SessionResult(
            id = "overflow",
            status = "recording",
            receivedSeconds = 20.0,
            analyzedSeconds = 20.0,
            speakers = emptyList(),
            summary = null,
            feedback = null,
            warning = null,
            error = null,
            realtime = true,
            voiceProfile = null,
            segments = List(25) { TranscriptSegment(1, "会話の内容を確認するためのテスト発言です。") },
        )
        compose.setContent {
            ConversationScreen(
                SessionUiState(phase = Phase.Recording, result = result),
                start = {}, stop = {},
            )
        }

        val pixels = compose.onNodeWithTag("liveTranscript").captureToImage().toPixelMap()
        val thumb = Color(0xFFD6D2BE)
        assertTrue("The scrollbar is visible before any scroll gesture", (0 until pixels.height).any { y ->
            (0 until pixels.width).any { x -> pixels[x, y] == thumb }
        })
    }

    @Test
    fun notificationsStayInTheConversationAndItsHistory() {
        val result = SessionResult(
            id = "completed",
            status = "complete",
            receivedSeconds = 5.0,
            analyzedSeconds = 5.0,
            speakers = emptyList(),
            summary = "テスト会話の要約",
            feedback = emptyList(),
            segments = listOf(TranscriptSegment(1, "保存された発話")),
            warning = null,
            error = null,
            realtime = true,
            voiceProfile = null,
        )
        val session = mutableStateOf(
            SessionUiState(phase = Phase.Recording)
                .withResult(result.copy(status = "recording", aiAnswer = "最初の通知")),
        )
        compose.setContent {
            ConversationScreen(
                state = session.value,
                start = {},
                stop = {},
            )
        }

        compose.onNodeWithText("最初の通知").performScrollTo().assertIsDisplayed()
        compose.runOnIdle {
            session.value = session.value.withResult(result.copy(status = "recording", aiAnswer = "次の通知"))
        }
        compose.onNodeWithText("最初の通知").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("次の通知").performScrollTo().assertIsDisplayed()

        compose.runOnIdle {
            val completed = session.value.withResult(result)
            val log = ConversationLog(java.time.LocalDateTime.of(2026, 12, 9, 12, 0), result, completed.feedback)
            session.value = completed.copy(phase = Phase.Complete, history = listOf(log))
        }
        compose.onNodeWithText("通知一覧（全2件）").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("最初の通知").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("次の通知").performScrollTo().assertIsDisplayed()
        compose.onNodeWithContentDescription("ホームに戻る").performClick()
        compose.onNodeWithText("過去の会話").assertIsDisplayed()
        compose.onNodeWithText("2026 / 12 / 09  12:00").performClick()
        compose.onNodeWithText("通知一覧（全2件）").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("話者1：保存された発話").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun conversationEndsOnlyAfterConfirming() {
        var stopRequests = 0
        val result = SessionResult(
            id = "end-flow",
            status = "recording",
            receivedSeconds = 4.0,
            analyzedSeconds = 4.0,
            speakers = emptyList(),
            summary = null,
            feedback = null,
            warning = null,
            error = null,
            realtime = true,
            voiceProfile = null,
        )
        val session = mutableStateOf(SessionUiState(phase = Phase.Recording, result = result))
        compose.setContent {
            ConversationScreen(
                state = session.value,
                start = {},
                stop = {
                    stopRequests++
                    session.value = session.value.copy(phase = Phase.Finishing)
                },
            )
        }

        compose.onNodeWithContentDescription("発話割合").assertIsDisplayed()
        compose.onNodeWithContentDescription("会話中").performClick()
        compose.onNodeWithText("録音を終了しますか？").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, stopRequests) }

        compose.onNodeWithText("続ける").performClick()
        compose.onNodeWithText("録音を終了しますか？").assertDoesNotExist()
        compose.onNodeWithContentDescription("発話割合").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, stopRequests) }

        compose.onNodeWithContentDescription("会話中").performClick()
        compose.onNodeWithText("終了する").performClick()
        compose.onNodeWithText("録音を終了しますか？").assertDoesNotExist()
        compose.onNodeWithText("集計中").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(1, stopRequests)
            val completed = result.copy(status = "complete", summary = "終了後の要約")
            session.value = session.value.copy(
                phase = Phase.Complete,
                result = completed,
                history = listOf(ConversationLog(java.time.LocalDateTime.of(2026, 12, 9, 12, 0), completed, session.value.feedback)),
            )
        }
        compose.onNodeWithText("終了後の要約").assertIsDisplayed()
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
                state = SessionUiState(phase = Phase.Recording)
                    .withResult(result)
                    .withResult(result.copy(aiAnswer = null)),
                start = {},
                stop = {},
            )
        }

        compose.onNodeWithText("相手の意見を尊重しましょう。").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("発話の偏り", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("話者1：確定した発話", substring = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("自分：途中の発話", substring = true).performScrollTo().assertIsDisplayed()
    }

    @Test
    fun recordButtonUsesCompactFigmaSize() {
        val session = mutableStateOf(SessionUiState(phase = Phase.Idle))
        compose.setContent {
            ConversationScreen(
                state = session.value,
                start = {},
                stop = {},
            )
        }

        val homeBounds = compose.onNodeWithContentDescription("会話開始").getUnclippedBoundsInRoot()
        assertTrue("Expected home button width <= 274.5.dp, got ${homeBounds.width}", homeBounds.width <= 274.5.dp)
        assertTrue(
            "Expected home button height in 92.dp..95.dp, got ${homeBounds.height}",
            homeBounds.height in 92.dp..95.dp,
        )

        compose.runOnIdle {
            session.value = SessionUiState(phase = Phase.Recording)
        }

        val recordingBounds = compose.onNodeWithContentDescription("会話中").getUnclippedBoundsInRoot()
        assertTrue(
            "Expected recording button width <= 274.5.dp, got ${recordingBounds.width}",
            recordingBounds.width <= 274.5.dp,
        )
        assertTrue(
            "Expected recording button height in 92.dp..95.dp, got ${recordingBounds.height}",
            recordingBounds.height in 92.dp..95.dp,
        )
    }

    @Test
    fun feedbackCardsShowExclamationIconsForSlipAndWarningOnly() {
        compose.setContent {
            Column {
                FeedbackCard(FeedbackItem(FeedbackCategory.Slip, "相手を見下す発言です。", "馬鹿だからわかんないか"))
                FeedbackCard(FeedbackItem(FeedbackCategory.Warning, "しゃべりすぎです"))
                FeedbackCard(FeedbackItem(FeedbackCategory.Glossary, "TBSのドラマです。", "VIVANT"))
                FeedbackCard(FeedbackItem(FeedbackCategory.AnswerHint, "好きな作品を答えると話が続きます。"))
            }
        }

        compose.onNodeWithTag("feedbackIconAlert").assertIsDisplayed()
        compose.onNodeWithTag("feedbackIconWarning").assertIsDisplayed()
        compose.onAllNodesWithTag("feedbackIconAlert").assertCountEquals(1)
        compose.onAllNodesWithTag("feedbackIconWarning").assertCountEquals(1)
    }
}
