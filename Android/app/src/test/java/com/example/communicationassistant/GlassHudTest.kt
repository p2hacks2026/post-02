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

        assertEquals(listOf("話者1：二つ目", "自分：三つ目", "…：途中"), content.transcript)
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
                FeedbackItem(FeedbackCategory.Warning, "自分が70%を占めています。", subcategory = SUBCATEGORY_BALANCE),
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
    fun filtersGlassCardsBySubcategoryWhileKeepingKeysAndParentFallback() {
        val items = listOf(
            FeedbackItem(FeedbackCategory.Slip, "攻撃的です。", "死ね", subcategory = "暴言"),
            FeedbackItem(FeedbackCategory.Slip, "差別的です。", "表現", subcategory = "差別・偏見"),
            FeedbackItem(FeedbackCategory.Slip, "不適切です。", "発言", subcategory = null),
            FeedbackItem(FeedbackCategory.Warning, "自慢に聞こえます。", subcategory = "自慢"),
            FeedbackItem(FeedbackCategory.Warning, "敬語が崩れています。", "ですます", subcategory = SUBCATEGORY_HONORIFIC),
            FeedbackItem(FeedbackCategory.Warning, "注意が必要です。", subcategory = null),
        )
        val base = SessionUiState(
            phase = Phase.Recording,
            voiceRegistered = true,
            notificationSettings = NotificationSettings(
                disabledSubcategories = setOf("暴言", "自慢", SUBCATEGORY_BALANCE),
            ),
        ).withResult(result.copy(feedbackItems = items))

        val cards = glassHudContent(base).cards
        assertEquals(
            listOf("conversation#1", "conversation#2", "conversation#4", "conversation#5"),
            cards.map { it.key },
        )

        // 親カテゴリをオフにすると、サブジャンル設定や未知サブジャンルに関わらず除外される
        val slipOff = base.copy(notificationSettings = base.notificationSettings.with(FeedbackCategory.Slip, false))
        assertEquals(listOf("conversation#4", "conversation#5"), glassHudContent(slipOff).cards.map { it.key })
    }

    @Test
    fun stacksCardsOldestFirstUpToTheLimit() {
        val cards = (0 until GLASS_STACK_LIMIT + 5).map { GlassCard("c#$it", FeedbackItem(FeedbackCategory.Glossary, "説明$it")) }

        val stacked = stackedGlassCards(cards)
        assertEquals(GLASS_STACK_LIMIT, stacked.size)
        assertEquals("c#5", stacked.first().key)
        assertEquals("c#${GLASS_STACK_LIMIT + 4}", stacked.last().key)
        assertEquals(cards.take(3), stackedGlassCards(cards.take(3)))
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
