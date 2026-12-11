package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GlassHudTest {
    private val result = SessionResult(
        id = "conversation",
        status = "recording",
        receivedSeconds = 10.0,
        analyzedSeconds = 10.0,
        speakers = listOf(Speaker(0, 7.0, 2, 0.7), Speaker(1, 3.0, 1, 0.3)),
        summary = null,
        feedback = null,
        warning = BalanceWarning(0, 0.7),
        error = null,
        realtime = true,
        voiceProfile = null,
        segments = listOf(
            TranscriptSegment(0, "一つ目"),
            TranscriptSegment(1, "二つ目"),
            TranscriptSegment(0, "三つ目"),
        ),
        partialTranscript = "途中",
    )

    @Test
    fun showsOnlyTheLatestTwoTranscriptLines() {
        val content = glassHudContent(SessionUiState(phase = Phase.Recording).withResult(result))

        assertEquals(listOf("自分：三つ目", "…：途中"), content.transcript)
    }

    @Test
    fun placesShareWarningAndLatestFeedbackInSeparateCorners() {
        val state = SessionUiState(phase = Phase.Recording)
            .withResult(result.copy(aiAnswer = "用語解説：量子とは最小の単位"))
        val content = glassHudContent(state)

        assertEquals("会話中", content.status)
        assertEquals(0.7, content.selfShare!!, 0.0)
        assertEquals("自分が70%を占めています。", content.warning)
        assertEquals("用語解説", content.feedbackLabel)
        assertEquals("量子とは最小の単位", content.feedback)
    }

    @Test
    fun hidesConversationDetailsOutsideARecording() {
        val idle = glassHudContent(SessionUiState())
        assertEquals("待機中", idle.status)
        assertNull(idle.warning)
        assertNull(idle.selfShare)
        assertEquals(emptyList<String>(), idle.transcript)

        val enrolling = glassHudContent(SessionUiState(phase = Phase.Recording, enrolling = true).withResult(result))
        assertEquals(emptyList<String>(), enrolling.transcript)
    }
}
