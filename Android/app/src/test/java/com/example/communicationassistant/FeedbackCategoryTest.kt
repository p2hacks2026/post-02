package com.example.communicationassistant

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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
}
