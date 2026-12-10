package com.example.communicationassistant

/** 見出しと配色のグループ。 */
internal enum class FeedbackTone { Alert, Info, Caution }

/** 設定画面の「通知」で表示を切り替える単位（Figma 設定画面 267:339）。 */
internal enum class NotificationGroup(val label: String) {
    Inappropriate("不適切な発言"),
    Glossary("用語解説"),
    Warning("警告"),
}

/** バックエンドの `feedbackItems[].category`（API.md）と対応する判定項目。 */
internal enum class FeedbackCategory(
    val label: String,
    val tone: FeedbackTone,
    val group: NotificationGroup,
    val serverName: String? = label,
) {
    Glossary("専門用語解説", FeedbackTone.Info, NotificationGroup.Glossary),
    TooTechnical("専門的すぎ", FeedbackTone.Info, NotificationGroup.Warning),
    Problematic("問題発言", FeedbackTone.Alert, NotificationGroup.Inappropriate),
    Serious("重大警告", FeedbackTone.Alert, NotificationGroup.Inappropriate),
    Slip("失言", FeedbackTone.Caution, NotificationGroup.Inappropriate),
    Honorific("敬語", FeedbackTone.Caution, NotificationGroup.Inappropriate),
    Reflection("注意されたことの振り返り", FeedbackTone.Caution, NotificationGroup.Warning),
    Contradiction("矛盾", FeedbackTone.Caution, NotificationGroup.Warning),
    Quarrel("口論の兆し", FeedbackTone.Caution, NotificationGroup.Warning),

    /** アプリ側で生成する警告。バックエンドの category ではない。 */
    Balance("警告・発話の偏り", FeedbackTone.Caution, NotificationGroup.Warning, serverName = null),
    ;

    val isAlert get() = tone == FeedbackTone.Alert

    /** 対象（target）が発言の引用か。用語解説は用語そのもののため引用符を付けない。 */
    val quotesTarget get() = group == NotificationGroup.Inappropriate
}

/**
 * `category` が未知の場合は null（見出しは汎用の「警告」）。
 * `target` は専門用語解説なら用語、問題発言・重大警告・失言・敬語なら対象の発言（#113）。
 */
internal data class FeedbackItem(val category: FeedbackCategory?, val message: String, val target: String? = null) {
    val group get() = category?.group ?: NotificationGroup.Warning

    /** カードの「[対象]: message」のうち対象部分。発言は「」で囲む。 */
    val targetLabel: String?
        get() = target?.trim()?.takeIf(String::isNotEmpty)?.let { if (category?.quotesTarget == true) "「$it」" else it }

    /** 通知・時計・グラスなど1行で出す場合の表記。 */
    fun displayText() = targetLabel?.let { "$it：$message" } ?: message
}

internal fun feedbackCategory(name: String) =
    FeedbackCategory.entries.firstOrNull { it.serverName != null && it.serverName == name.trim() }

/**
 * `feedbackItems` を持たない旧サーバー向け。「判定項目名：説明」または
 * 「判定項目名：[対象]: 説明」形式の文字列を分解する。
 */
internal fun parseFeedbackText(text: String): FeedbackItem {
    val separator = text.indexOfFirst { it == '：' || it == ':' }
    val category = if (separator > 0) feedbackCategory(text.substring(0, separator)) else null
    val body = if (category != null) text.substring(separator + 1).trim() else ""
    if (category == null || body.isEmpty()) return FeedbackItem(null, text)
    val targetEnd = body.indexOf("]:").takeIf { body.startsWith("[") && it > 1 }
        ?: body.indexOf("]：").takeIf { body.startsWith("[") && it > 1 }
    if (targetEnd != null) {
        val message = body.substring(targetEnd + 2).trim()
        if (message.isNotEmpty()) return FeedbackItem(category, message, body.substring(1, targetEnd).trim())
    }
    return FeedbackItem(category, body)
}

/** `feedbackItems` があればそれを使い、無ければ従来の `aiAnswer` / `feedback` から作る。 */
internal fun SessionResult.feedbackEntries(): List<FeedbackItem> =
    feedbackItems ?: (listOfNotNull(aiAnswer) + feedback.orEmpty()).map(::parseFeedbackText)

/** 設定画面の通知のオン・オフ。全体がオフなら会話中の通知を出さない。 */
internal data class NotificationSettings(
    val enabled: Boolean = true,
    val inappropriate: Boolean = true,
    val glossary: Boolean = true,
    val warning: Boolean = true,
) {
    fun isOn(group: NotificationGroup) = when (group) {
        NotificationGroup.Inappropriate -> inappropriate
        NotificationGroup.Glossary -> glossary
        NotificationGroup.Warning -> warning
    }

    fun with(group: NotificationGroup, on: Boolean) = when (group) {
        NotificationGroup.Inappropriate -> copy(inappropriate = on)
        NotificationGroup.Glossary -> copy(glossary = on)
        NotificationGroup.Warning -> copy(warning = on)
    }

    fun allows(item: FeedbackItem) = enabled && isOn(item.group)
}
