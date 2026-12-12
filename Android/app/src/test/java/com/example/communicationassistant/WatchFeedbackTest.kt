package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchFeedbackTest {
    private val baseResult = SessionResult(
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
    )

    @Test
    fun filtersSlipAndBalanceBySubcategoryOnWatch() {
        val discrimination = FeedbackItem(FeedbackCategory.Slip, "差別的です。", "表現", subcategory = "差別・偏見")
        val abusive = FeedbackItem(FeedbackCategory.Slip, "攻撃的です。", "死ね", subcategory = "暴言")
        val withSlips = baseResult.copy(feedbackItems = listOf(discrimination, abusive))

        // 「暴言」だけをオフにすると手前のオンな「差別・偏見」にフォールバックする
        val abusiveOff = NotificationSettings().with(FeedbackCategory.Slip, "暴言", false)
        val first = buildWatchFeedback(true, true, withSlips, 1_000L, abusiveOff)
        assertTrue(first.discriminationWarning)
        assertEquals("「表現」：差別的です。", first.warning)

        // 両方オフにすると「発話の偏り」にフォールバックする
        val bothSlipsOff = abusiveOff.with(FeedbackCategory.Slip, "差別・偏見", false)
        val second = buildWatchFeedback(true, true, withSlips, 1_000L, bothSlipsOff)
        assertFalse(second.discriminationWarning)
        assertEquals("自分が70%を占めています。", second.warning)

        // 「発話の偏り」をオフにすると警告が出なくなる（Warning カテゴリ自体はオンのまま、失言にも影響しない）
        val balanceOff = bothSlipsOff.with(FeedbackCategory.Warning, SUBCATEGORY_BALANCE, false)
        val third = buildWatchFeedback(true, true, withSlips, 1_000L, balanceOff)
        assertFalse(third.discriminationWarning)
        assertNull(third.warning)

        val onlyBalanceOff = NotificationSettings().with(FeedbackCategory.Warning, SUBCATEGORY_BALANCE, false)
        val fourth = buildWatchFeedback(true, true, withSlips, 1_000L, onlyBalanceOff)
        assertTrue(fourth.discriminationWarning)
        assertEquals("「死ね」：攻撃的です。", fourth.warning)
    }

    @Test
    fun respectsParentCategoryAndUnknownSubcategoryOnWatch() {
        val unknownSlip = FeedbackItem(FeedbackCategory.Slip, "不適切です。", "発言", subcategory = null)
        val withUnknown = baseResult.copy(warning = null, feedbackItems = listOf(unknownSlip))

        // 未知のサブジャンルは親カテゴリ（失言）がオンなら通知される
        val subOff = NotificationSettings().with(FeedbackCategory.Slip, "暴言", false)
        val allowed = buildWatchFeedback(true, true, withUnknown, 1_000L, subOff)
        assertTrue(allowed.discriminationWarning)
        assertEquals("「発言」：不適切です。", allowed.warning)

        // 失言カテゴリをオフにするとサブジャンル設定や未知サブジャンルに関わらず出ない
        val slipOff = subOff.with(FeedbackCategory.Slip, false)
        val blocked = buildWatchFeedback(true, true, withUnknown, 1_000L, slipOff)
        assertFalse(blocked.discriminationWarning)
        assertNull(blocked.warning)
    }
}
