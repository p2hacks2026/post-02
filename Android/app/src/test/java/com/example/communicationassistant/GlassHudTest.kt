package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
    fun showsOnlyTheLatestThreeTranscriptLines() {
        val content = glassHudContent(SessionUiState(phase = Phase.Recording, voiceRegistered = true).withResult(result))

        assertEquals(listOf("話者1：二つ目", "自分：三つ目", "途中"), content.transcript)
    }

    @Test
    fun gathersWarningAndFeedbackIntoTheNotificationCards() {
        val state = SessionUiState(phase = Phase.Recording, voiceRegistered = true)
            .withResult(result.copy(aiAnswer = "用語解説：量子とは最小の単位"))
        val content = glassHudContent(state)

        assertTrue(content.live)
        assertEquals("会話中", content.status)
        assertEquals(result.speakers, content.speakers)
        assertEquals(
            listOf(
                FeedbackItem(FeedbackCategory.Glossary, "量子とは最小の単位"),
                FeedbackItem(FeedbackCategory.Balance, "自分が70%を占めています。"),
            ),
            content.cards.map { it.item },
        )
        assertEquals(listOf("conversation#0", "conversation#1"), content.cards.map { it.key })
    }

    @Test
    fun leavesOutCardsTurnedOffInSettingsButKeepsTheirKeys() {
        val state = SessionUiState(
            phase = Phase.Recording,
            voiceRegistered = true,
            notificationSettings = NotificationSettings(glossary = false),
        ).withResult(result.copy(aiAnswer = "用語解説：量子とは最小の単位"))

        assertEquals(listOf("conversation#1"), glassHudContent(state).cards.map { it.key })
    }

    @Test
    fun keepsTheNewestCardsAndFadesOutExpiredOnes() {
        val cards = (0 until 5).map { GlassCard("c#$it", FeedbackItem(FeedbackCategory.Glossary, "説明$it")) }
        val seen = mapOf("c#0" to 0L, "c#1" to 0L, "c#2" to 0L, "c#3" to 20_000L)

        assertEquals(listOf("c#2", "c#3", "c#4"), visibleGlassCards(cards, seen, now = 25_000L).map { it.key })
        assertEquals(listOf("c#3", "c#4"), visibleGlassCards(cards, seen, now = GLASS_CARD_LIFETIME_MS).map { it.key })
        assertTrue(glassCardAlpha(0) > glassCardAlpha(1))
        assertTrue(glassCardAlpha(1) > glassCardAlpha(2))
    }

    @Test
    fun showsTheStartNoticesOutsideARecording() {
        val idle = glassHudContent(SessionUiState())
        assertFalse(idle.live)
        assertEquals("待機中", idle.status)
        assertEquals("会話を始める前に、自分の声を登録してください。", idle.notice)
        assertEquals(emptyList<GlassCard>(), idle.cards)
        assertEquals(emptyList<String>(), idle.transcript)

        val ready = glassHudContent(SessionUiState(voiceRegistered = true))
        assertNull(ready.notice)

        val failed = glassHudContent(SessionUiState(phase = Phase.Failed, voiceRegistered = true, error = "接続できません"))
        assertEquals("接続できません", failed.notice)
        assertTrue(failed.urgentNotice)

        val enrolling = glassHudContent(SessionUiState(phase = Phase.Recording, enrolling = true).withResult(result))
        assertFalse(enrolling.live)
        assertEquals(emptyList<String>(), enrolling.transcript)
    }
}
