package com.example.communicationassistant

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FeedbackCategoryTest {
    private val serverCategories = listOf("用語解説", "回答候補", "失言", "警告")

    @Test
    fun everyCategoryOfTheApiMapsToItsOwnHeading() {
        val categories = serverCategories.map { feedbackCategory(it) }
        assertEquals(4, categories.toSet().size)
        assertEquals(serverCategories, categories.map { it?.label })
        assertNull(feedbackCategory("未知の項目"))
        assertEquals(FeedbackCategory.Warning, feedbackCategory("敬語"))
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
                   {"category":"警告","message":""}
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
        assertEquals(FeedbackItem(FeedbackCategory.Warning, "例", subcategory = "敬語"), parseFeedbackText("敬語: 例"))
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
        assertEquals(FeedbackItem(FeedbackCategory.Warning, "対象:", subcategory = "敬語"), parseFeedbackText("敬語：対象:"))
    }

    @Test
    fun notificationSettingsFilterByGroupAndMasterSwitch() {
        val glossary = FeedbackItem(FeedbackCategory.Glossary, "説明", "用語")
        val slip = FeedbackItem(FeedbackCategory.Slip, "注意")
        val balance = FeedbackItem(FeedbackCategory.Warning, "偏り", subcategory = SUBCATEGORY_BALANCE)
        val unknown = FeedbackItem(null, "未対応")
        val settings = NotificationSettings().with(FeedbackCategory.Glossary, false)
        assertFalse(settings.allows(glossary))
        assertTrue(settings.allows(slip))
        assertTrue(settings.allows(balance))
        assertTrue(settings.allows(unknown))
        assertFalse(settings.with(FeedbackCategory.Warning, false).allows(unknown))
        val off = NotificationSettings(enabled = false)
        assertFalse(listOf(glossary, slip, balance, unknown).any(off::allows))

        val state = SessionUiState(feedback = listOf(glossary, slip), notificationSettings = settings)
        assertEquals(listOf(slip), state.liveFeedback)
    }

    @Test
    fun parsesSubcategoryAndFallsBackToTheParentForUnknownValues() {
        val result = SessionClient().parseResult(
            JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                 "feedbackItems":[
                   {"category":"失言","subcategory":"暴言","target":"死ね","message":"攻撃的です。"},
                   {"category":"警告","subcategory":"自慢","message":"自慢に聞こえます。"},
                   {"category":"警告","subcategory":"新しい種類","message":"未知のサブジャンル"},
                   {"category":"失言","subcategory":"自慢","message":"別カテゴリのサブジャンル"},
                   {"category":"用語解説","subcategory":"暴言","target":"RAG","message":"手法。"},
                   {"category":"新カテゴリ","subcategory":"暴言","message":"未知のカテゴリ"},
                   {"category":"敬語","target":"ですます","message":"旧サーバー"}
                 ]}
                """.trimIndent(),
            ),
        )
        val items = result.feedbackEntries()
        assertEquals(
            listOf("失言・暴言", "警告・自慢", "警告", "失言", "用語解説", "警告", "警告・敬語"),
            items.map { it.heading },
        )
        assertEquals("「死ね」：攻撃的です。", items[0].displayText())
        assertEquals("「ですます」：旧サーバー", items[6].displayText())
        assertEquals(FeedbackCategory.Warning, items[5].group)
    }

    @Test
    fun parsesDelicacySubcategoryAndQuotesTarget() {
        val result = SessionClient().parseResult(
            JSONObject(
                """
                {"id":"s","status":"recording","receivedSeconds":1,"analyzedSeconds":1,"speakers":[],
                 "feedbackItems":[
                   {"category":"警告","subcategory":"デリカシー不足","target":"メイク濃い","message":"外見への否定的な指摘は控えましょう。"}
                 ]}
                """.trimIndent(),
            ),
        )
        val item = result.feedbackEntries().single()
        assertEquals("警告・デリカシー不足", item.heading)
        assertEquals("「メイク濃い」：外見への否定的な指摘は控えましょう。", item.displayText())

        val off = NotificationSettings().with(FeedbackCategory.Warning, SUBCATEGORY_DELICACY, false)
        assertFalse(off.allows(item))
        assertTrue(off.with(FeedbackCategory.Warning, SUBCATEGORY_DELICACY, true).allows(item))
    }

    @Test
    fun migratesLegacyNotificationGroupsToCategories() {
        val legacy = mapOf(
            "notifications" to true,
            "notify_inappropriate" to false,
            "notify_glossary" to false,
            "notify_warning" to true,
        )
        assertEquals(
            NotificationSettings(enabled = true, glossary = false, answerHint = false, slip = false, warning = false),
            NotificationSettings.fromStored(legacy),
        )
        assertEquals(NotificationSettings(), NotificationSettings.fromStored(emptyMap<String, Boolean>()))
        val saved = NotificationSettings(enabled = false, glossary = true, answerHint = false, slip = true, warning = false)
        assertEquals(saved, NotificationSettings.fromStored(saved.toStored() + ("notify_inappropriate" to true)))
    }

    @Test
    fun demoModeIsOffByDefaultAndSurvivesStorage() {
        assertEquals(false, NotificationSettings().demoMode)
        assertEquals(false, NotificationSettings.fromStored(emptyMap<String, Boolean>()).demoMode)
        val demo = NotificationSettings(demoMode = true)
        assertEquals(demo, NotificationSettings.fromStored(demo.toStored()))
    }

    @Test
    fun filtersBySubcategoryAndRespectsParentCategorySwitch() {
        val abusive = FeedbackItem(FeedbackCategory.Slip, "攻撃的です。", "死ね", subcategory = "暴言")
        val discrimination = FeedbackItem(FeedbackCategory.Slip, "差別的です。", "表現", subcategory = "差別・偏見")
        val unknownSlip = FeedbackItem(FeedbackCategory.Slip, "不適切です。", "発言", subcategory = null)
        val boast = FeedbackItem(FeedbackCategory.Warning, "自慢に聞こえます。", subcategory = "自慢")
        val honorific = FeedbackItem(FeedbackCategory.Warning, "敬語が崩れています。", "ですます", subcategory = SUBCATEGORY_HONORIFIC)
        val balance = FeedbackItem(FeedbackCategory.Warning, "自分が70%を占めています。", subcategory = SUBCATEGORY_BALANCE)
        val unknownWarning = FeedbackItem(FeedbackCategory.Warning, "注意が必要です。", subcategory = null)
        val unknownCategory = FeedbackItem(null, "未対応")

        // 失言・警告の特定のサブジャンルだけをオフにする
        val partialOff = NotificationSettings()
            .with(FeedbackCategory.Slip, "暴言", false)
            .with(FeedbackCategory.Warning, "自慢", false)
            .with(FeedbackCategory.Warning, SUBCATEGORY_BALANCE, false)
        assertFalse(partialOff.allows(abusive))
        assertTrue(partialOff.allows(discrimination))
        assertTrue(partialOff.allows(unknownSlip))
        assertFalse(partialOff.allows(boast))
        assertTrue(partialOff.allows(honorific))
        assertFalse(partialOff.allows(balance))
        assertTrue(partialOff.allows(unknownWarning))
        assertTrue(partialOff.allows(unknownCategory))

        // アプリの会話画面 (liveFeedback) にもサブジャンル設定が反映される
        val state = SessionUiState(
            feedback = listOf(abusive, discrimination, unknownSlip, boast, honorific, balance, unknownWarning),
            notificationSettings = partialOff,
        )
        assertEquals(listOf(discrimination, unknownSlip, honorific, unknownWarning), state.liveFeedback)

        // 親カテゴリをオフにするとサブジャンル設定に関わらずすべて出なくなり、オンに戻すとサブジャンル設定が維持される
        val slipCategoryOff = partialOff.with(FeedbackCategory.Slip, false)
        assertFalse(slipCategoryOff.allows(abusive))
        assertFalse(slipCategoryOff.allows(discrimination))
        assertFalse(slipCategoryOff.allows(unknownSlip))
        assertTrue(slipCategoryOff.allows(honorific))

        val slipCategoryRestored = slipCategoryOff.with(FeedbackCategory.Slip, true)
        assertFalse(slipCategoryRestored.allows(abusive))
        assertTrue(slipCategoryRestored.allows(discrimination))

        val warningCategoryOff = partialOff.with(FeedbackCategory.Warning, false)
        assertFalse(warningCategoryOff.allows(honorific))
        assertFalse(warningCategoryOff.allows(balance))
        assertFalse(warningCategoryOff.allows(unknownWarning))
        assertFalse(warningCategoryOff.allows(unknownCategory))

        // 未知サブジャンル・別カテゴリのサブジャンルに対する with は無視される
        assertEquals(partialOff, partialOff.with(FeedbackCategory.Warning, "未知", false))
        assertEquals(partialOff, partialOff.with(FeedbackCategory.Slip, "自慢", false))
        assertTrue(partialOff.isOn(FeedbackCategory.Warning, "未知"))
    }

    @Test
    fun storesAndRestoresDisabledSubcategoriesWithCompatibility() {
        val settings = NotificationSettings(
            enabled = true,
            glossary = true,
            answerHint = false,
            slip = true,
            warning = true,
            disabledSubcategories = setOf("暴言", "自慢", SUBCATEGORY_BALANCE),
        )
        val stored = settings.toStored()
        assertEquals(settings, NotificationSettings.fromStored(stored))

        // 空に戻したときも KEY_DISABLED_SUBCATEGORIES が含まれ、再読み込みで空集合になる
        val cleared = settings.with(FeedbackCategory.Slip, "暴言", true)
            .with(FeedbackCategory.Warning, "自慢", true)
            .with(FeedbackCategory.Warning, SUBCATEGORY_BALANCE, true)
        val clearedStored = cleared.toStored()
        assertTrue(NotificationSettings.KEY_DISABLED_SUBCATEGORIES in clearedStored)
        assertEquals(emptySet<String>(), clearedStored[NotificationSettings.KEY_DISABLED_SUBCATEGORIES])
        assertEquals(cleared, NotificationSettings.fromStored(clearedStored))

        // #148 形式（notify_disabled_subcategories なし）および未知・非文字列値の混入に対応
        val v148Stored = mapOf(
            "notifications" to true,
            "notify_glossary" to true,
            "notify_answer_hint" to true,
            "notify_slip" to true,
            "notify_warning" to false,
        )
        assertEquals(
            NotificationSettings(warning = false),
            NotificationSettings.fromStored(v148Stored),
        )
        val noisyStored = stored + (NotificationSettings.KEY_DISABLED_SUBCATEGORIES to setOf("暴言", "未知サブジャンル", 123))
        assertEquals(
            settings.copy(disabledSubcategories = setOf("暴言")),
            NotificationSettings.fromStored(noisyStored),
        )
    }

    @Test
    fun assignsExclamationIconsOnlyToSlipAndWarningCards() {
        assertEquals(R.drawable.ic_feedback_alert, feedbackCardIconRes(FeedbackCategory.Slip.tone))
        assertEquals(R.drawable.ic_feedback_warning, feedbackCardIconRes(FeedbackCategory.Warning.tone))
        assertEquals(R.drawable.ic_feedback_warning, feedbackCardIconRes(null))
        assertNull(feedbackCardIconRes(FeedbackCategory.Glossary.tone))
        assertNull(feedbackCardIconRes(FeedbackCategory.AnswerHint.tone))
    }
}
