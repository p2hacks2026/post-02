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

        assertEquals(listOf(FeedbackItem(FeedbackCategory.Warning, warning.detail(), subcategory = SUBCATEGORY_BALANCE), FeedbackItem(null, "補足")), state.feedback)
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

    @Test
    fun replacesAPendingCardWithTheSameIdInPlaceAndNeverRevertsItToPending() {
        val pending = FeedbackItem(FeedbackCategory.Glossary, "", "RAG", id = "c1", pending = true)
        val done = pending.copy(message = "検索で回答を補う手法。", pending = false)
        val other = FeedbackItem(FeedbackCategory.AnswerHint, "", "ノエル", id = "c2", pending = true)
        val state = SessionUiState()
            .withResult(response.copy(feedbackItems = listOf(pending, other)))
            .withCard("c1", done)
            // SSE より前に作られた音声送信の応答が遅れて届いても、完成したカードは保留中に戻らない
            .withResult(response.copy(feedbackItems = listOf(pending, other)))

        assertEquals(listOf(done, other), state.feedback)
    }

    @Test
    fun removesCancelledAndStalePendingCardsButKeepsCompletedOnes() {
        val done = FeedbackItem(FeedbackCategory.Glossary, "検索で回答を補う手法。", "RAG", id = "c1")
        val pending = FeedbackItem(FeedbackCategory.Glossary, "", "LangChain", id = "c2", pending = true)
        val stale = FeedbackItem(FeedbackCategory.Glossary, "", "MCP", id = "c3", pending = true)
        val state = SessionUiState().withResult(response.copy(feedbackItems = listOf(done, pending, stale)))

        assertEquals(listOf(done, stale), state.withCard("c2", null).feedback)
        // SSE の state は保留中を含む全件。そこに無い保留中カードは取り消された
        assertEquals(listOf(done, stale), state.withResult(response.copy(feedbackItems = listOf(done, stale)), complete = true).feedback)
        // 音声送信の応答（全件とは限らない）では消さない
        assertEquals(listOf(done, pending, stale), state.withResult(response.copy(feedbackItems = listOf(done))).feedback)

        val expired = state.withoutPending(setOf("c3"))
        assertEquals(listOf(done, pending), expired.feedback)
        assertEquals(listOf(done, pending), expired.withResult(response.copy(feedbackItems = listOf(done, pending, stale))).feedback)
        val filled = stale.copy(message = "AI とツールをつなぐ仕組み。", pending = false)
        assertEquals("完成したら期限切れでも出す", listOf(done, pending, filled), expired.withCard("c3", filled).feedback)
    }

    @Test
    fun readsIdAndPendingAndKeepsPendingCardsWithoutABody() {
        val result = SessionClient().parseResult(
            org.json.JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                 "feedbackItems":[
                   {"id":"c1","category":"用語解説","target":"RAG","message":"","pending":true},
                   {"id":"c2","category":"回答候補","target":"ノエル","message":"主人公の姉。","pending":false},
                   {"category":"敬語","message":""}
                 ]}
                """.trimIndent(),
            ),
        )
        assertEquals(
            listOf(
                FeedbackItem(FeedbackCategory.Glossary, "", "RAG", id = "c1", pending = true),
                FeedbackItem(FeedbackCategory.AnswerHint, "主人公の姉。", "ノエル", id = "c2"),
            ),
            result.feedbackEntries(),
        )
    }

    @Test
    fun readsSpeakerKeysWhenPresentAndAllowsOmission() {
        val result = SessionClient().parseResult(
            org.json.JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,
                 "speakers":[
                   {"speaker":0,"key":"S2","seconds":3.5,"turns":2,"share":0.7},
                   {"speaker":1,"seconds":1.5,"turns":1,"share":0.3}
                 ]}
                """.trimIndent(),
            ),
        )
        assertEquals(listOf("S2", null), result.speakers.map { it.key })
    }
}
