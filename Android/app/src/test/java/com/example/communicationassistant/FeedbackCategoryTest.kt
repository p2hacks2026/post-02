package com.example.communicationassistant

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FeedbackCategoryTest {
    private val serverCategories = listOf("用語解説", "回答候補", "失言", "敬語")

    @Test
    fun everyCategoryOfTheApiMapsToItsOwnHeading() {
        val categories = serverCategories.map { feedbackCategory(it) }
        assertEquals(4, categories.toSet().size)
        assertEquals(serverCategories, categories.map { it?.label })
        assertNull(feedbackCategory("未知の項目"))
        assertNull(feedbackCategory(FeedbackCategory.Balance.label))
    }

    @Test
    fun onlySlipsAreAlerts() {
        val alerts = FeedbackCategory.entries.filter { it.isAlert }
        assertEquals(listOf(FeedbackCategory.Slip), alerts)
    }

    @Test
    fun parsesFeedbackItemsWithoutLabelPrefixInTheBody() {
        val result = SessionClient().parseResult(
            JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                 "feedback":["失言：言い過ぎ"],
                 "feedbackItems":[
                   {"category":"失言","message":"言い過ぎ"},
                   {"category":"新しい項目","message":"未対応"},
                   {"category":"敬語","message":""}
                 ]}
                """.trimIndent(),
            ),
        )
        assertEquals(
            listOf(FeedbackItem(FeedbackCategory.Slip, "言い過ぎ"), FeedbackItem(null, "未対応")),
            result.feedbackEntries(),
        )
    }

    @Test
    fun emptyFeedbackItemsMeansNoFeedbackEvenIfLegacyFieldsExist() {
        val result = SessionClient().parseResult(
            JSONObject(
                """{"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                   "aiAnswer":"失言：旧","feedbackItems":[]}""",
            ),
        )
        assertEquals(emptyList<FeedbackItem>(), result.feedbackEntries())
    }

    @Test
    fun fallsBackToLabeledStringsWhenTheServerHasNoFeedbackItems() {
        assertEquals(FeedbackItem(FeedbackCategory.Glossary, "VIVANTとは"), parseFeedbackText("用語解説：VIVANTとは"))
        assertEquals(FeedbackItem(FeedbackCategory.Honorific, "例"), parseFeedbackText("敬語: 例"))
        assertEquals(FeedbackItem(null, "ラベルなしの文章"), parseFeedbackText("ラベルなしの文章"))
        assertEquals(FeedbackItem(null, "失言："), parseFeedbackText("失言："))
    }

    @Test
    fun parsesTheTargetOfEachFeedbackItem() {
        val result = SessionClient().parseResult(
            JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                 "feedbackItems":[
                   {"category":"用語解説","target":"VIVANT","message":"TBS のドラマです。"},
                   {"category":"失言","target":"馬鹿だからわかんないか","message":"相手を見下す発言です。"},
                   {"category":"回答候補","target":"","message":"好きな作品を答えると話が続きます。"}
                 ]}
                """.trimIndent(),
            ),
        )
        val (glossary, slip, hint) = result.feedbackEntries()
        assertEquals(FeedbackItem(FeedbackCategory.Glossary, "TBS のドラマです。", "VIVANT"), glossary)
        assertEquals("VIVANT：TBS のドラマです。", glossary.displayText())
        assertEquals("「馬鹿だからわかんないか」", slip.targetLabel)
        assertEquals("「馬鹿だからわかんないか」：相手を見下す発言です。", slip.displayText())
        assertNull(hint.target)
        assertEquals("好きな作品を答えると話が続きます。", hint.displayText())
    }

    @Test
    fun splitsTheTargetOutOfLegacyStrings() {
        assertEquals(
            FeedbackItem(FeedbackCategory.Glossary, "TBS のドラマです。", "VIVANT"),
            parseFeedbackText("用語解説：VIVANT:\nTBS のドラマです。"),
        )
        assertEquals(
            FeedbackItem(FeedbackCategory.Slip, "学力や頭の良さで人を見下す表現です。", "勉強できない奴"),
            parseFeedbackText("失言：勉強できない奴:\n学力や頭の良さで人を見下す表現です。"),
        )
        assertEquals(FeedbackItem(FeedbackCategory.Slip, ":\n例"), parseFeedbackText("失言：:\n例"))
        assertEquals(FeedbackItem(FeedbackCategory.Honorific, "対象:"), parseFeedbackText("敬語：対象:"))
    }

    @Test
    fun notificationSettingsFilterByGroupAndMasterSwitch() {
        val glossary = FeedbackItem(FeedbackCategory.Glossary, "説明", "用語")
        val slip = FeedbackItem(FeedbackCategory.Slip, "注意")
        val balance = FeedbackItem(FeedbackCategory.Balance, "偏り")
        val unknown = FeedbackItem(null, "未対応")
        val settings = NotificationSettings().with(NotificationGroup.Glossary, false)
        assertFalse(settings.allows(glossary))
        assertTrue(settings.allows(slip))
        assertTrue(settings.allows(balance))
        assertTrue(settings.allows(unknown))
        assertFalse(settings.with(NotificationGroup.Warning, false).allows(unknown))
        val off = NotificationSettings(enabled = false)
        assertFalse(listOf(glossary, slip, balance, unknown).any(off::allows))

        val state = SessionUiState(feedback = listOf(glossary, slip), notificationSettings = settings)
        assertEquals(listOf(slip), state.liveFeedback)
    }
}
