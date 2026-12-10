package com.example.communicationassistant

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FeedbackCategoryTest {
    private val serverCategories = listOf(
        "専門用語解説", "専門的すぎ", "問題発言", "重大警告", "失言",
        "敬語", "注意されたことの振り返り", "矛盾", "口論の兆し",
    )

    @Test
    fun everyCategoryOfTheApiMapsToItsOwnHeading() {
        val categories = serverCategories.map { feedbackCategory(it) }
        assertEquals(9, categories.toSet().size)
        assertEquals(serverCategories, categories.map { it?.label })
        assertNull(feedbackCategory("未知の項目"))
        assertNull(feedbackCategory(FeedbackCategory.Balance.label))
    }

    @Test
    fun onlyProblematicAndSeriousRemarksAreAlerts() {
        val alerts = FeedbackCategory.entries.filter { it.isAlert }
        assertEquals(listOf(FeedbackCategory.Problematic, FeedbackCategory.Serious), alerts)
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
        assertEquals(FeedbackItem(FeedbackCategory.Glossary, "VIVANTとは"), parseFeedbackText("専門用語解説：VIVANTとは"))
        assertEquals(FeedbackItem(FeedbackCategory.Quarrel, "例"), parseFeedbackText("口論の兆し: 例"))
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
                   {"category":"専門用語解説","target":"VIVANT","message":"TBS のドラマです。"},
                   {"category":"失言","target":"馬鹿だからわかんないか","message":"相手を見下す発言です。"},
                   {"category":"矛盾","target":"","message":"以前の発言と食い違っています。"}
                 ]}
                """.trimIndent(),
            ),
        )
        val (glossary, slip, contradiction) = result.feedbackEntries()
        assertEquals(FeedbackItem(FeedbackCategory.Glossary, "TBS のドラマです。", "VIVANT"), glossary)
        assertEquals("VIVANT：TBS のドラマです。", glossary.displayText())
        assertEquals("「馬鹿だからわかんないか」", slip.targetLabel)
        assertEquals("「馬鹿だからわかんないか」：相手を見下す発言です。", slip.displayText())
        assertNull(contradiction.target)
        assertEquals("以前の発言と食い違っています。", contradiction.displayText())
    }

    @Test
    fun splitsTheTargetOutOfLegacyStrings() {
        assertEquals(
            FeedbackItem(FeedbackCategory.Glossary, "TBS のドラマです。", "VIVANT"),
            parseFeedbackText("専門用語解説：[VIVANT]: TBS のドラマです。"),
        )
        assertEquals(FeedbackItem(FeedbackCategory.Slip, "[]: 例"), parseFeedbackText("失言：[]: 例"))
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
