package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FeedbackCategoryTest {
    @Test
    fun classifiesLabelsEmittedByTheBackend() {
        assertEquals(FeedbackCategory.Glossary, feedbackCategory("専門用語解説：VIVANTとは"))
        assertEquals(FeedbackCategory.Discrimination, feedbackCategory("問題発言：不適切な冗談"))
        assertEquals(FeedbackCategory.Discrimination, feedbackCategory("重大警告：差別的な発言"))
        assertEquals(FeedbackCategory.Discrimination, feedbackCategory("差別発言: 例"))
        assertNull(feedbackCategory("敬語：言い回しの誤り"))
    }

    @Test
    fun stripsTheLabelFromTheBody() {
        assertEquals("VIVANTとは", FeedbackCategory.Glossary.body("専門用語解説：VIVANTとは"))
    }
}
