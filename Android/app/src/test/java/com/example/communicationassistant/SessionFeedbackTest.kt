package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionFeedbackTest {
    private val response = SessionResult(
        id = "conversation",
        status = "recording",
        receivedSeconds = 1.0,
        analyzedSeconds = 1.0,
        speakers = emptyList(),
        summary = null,
        feedback = null,
        aiAnswer = null,
        segments = emptyList(),
        partialTranscript = null,
        partialIsSelf = false,
        warning = null,
        error = null,
        realtime = true,
        voiceProfile = null,
    )

    @Test
    fun retainsEarlierFeedbackInArrivalOrderThroughTheFinalResponse() {
        val state = SessionUiState()
            .withResult(response.copy(aiAnswer = "最初の回答"))
            .withResult(response.copy(aiAnswer = "次の回答", feedback = listOf("補足", "最初の回答")))
            .withResult(response.copy(status = "complete", feedback = emptyList()))

        assertEquals(listOf("最初の回答", "次の回答", "補足"), state.feedback.map { it.message })
        assertEquals("complete", state.result?.status)
        assertEquals(
            listOf("新しい会話の回答"),
            state.withResult(response.copy(id = "other", aiAnswer = "新しい会話の回答")).feedback.map { it.message },
        )
    }

    @Test
    fun keepsWarningAfterItClearsWithoutAddingEveryPercentageUpdate() {
        val warning = BalanceWarning(speaker = 1, share = 0.74)
        val state = SessionUiState()
            .withResult(response.copy(warning = warning, feedback = emptyList()))
            .withResult(response.copy(warning = warning.copy(share = 0.80), feedback = listOf("補足")))
            .withResult(response)

        assertEquals(listOf(FeedbackItem(FeedbackCategory.Balance, warning.detail()), FeedbackItem(null, "補足")), state.feedback)
        assertEquals(null, state.result?.warning)
    }

    @Test
    fun prefersFeedbackItemsAndDoesNotDuplicateTheLatestAnswer() {
        val item = FeedbackItem(FeedbackCategory.Slip, "言い過ぎです")
        val state = SessionUiState()
            .withResult(response.copy(aiAnswer = "失言：言い過ぎです", feedbackItems = listOf(item)))
            .withResult(response.copy(aiAnswer = "失言：言い過ぎです", feedbackItems = listOf(item)))

        assertEquals(listOf(item), state.feedback)
    }
}
