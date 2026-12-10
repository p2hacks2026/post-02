package com.example.communicationassistant

/** 見出しと配色のグループ。 */
internal enum class FeedbackTone { Alert, Info, Caution }

/** バックエンドの `feedbackItems[].category`（API.md）と対応する判定項目。 */
internal enum class FeedbackCategory(val label: String, val tone: FeedbackTone, val serverName: String? = label) {
    Glossary("専門用語解説", FeedbackTone.Info),
    TooTechnical("専門的すぎ", FeedbackTone.Info),
    Problematic("問題発言", FeedbackTone.Alert),
    Serious("重大警告", FeedbackTone.Alert),
    Slip("失言", FeedbackTone.Caution),
    Honorific("敬語", FeedbackTone.Caution),
    Reflection("注意されたことの振り返り", FeedbackTone.Caution),
    Contradiction("矛盾", FeedbackTone.Caution),
    Quarrel("口論の兆し", FeedbackTone.Caution),

    /** アプリ側で生成する警告。バックエンドの category ではない。 */
    Balance("警告・発話の偏り", FeedbackTone.Caution, serverName = null),
    ;

    val isAlert get() = tone == FeedbackTone.Alert
}

/** `category` が未知の場合は null（見出しは汎用の「警告」）。 */
internal data class FeedbackItem(val category: FeedbackCategory?, val message: String)

internal fun feedbackCategory(name: String) =
    FeedbackCategory.entries.firstOrNull { it.serverName != null && it.serverName == name.trim() }

/** `feedbackItems` を持たない旧サーバー向け。「判定項目名：説明」形式の文字列を分解する。 */
internal fun parseFeedbackText(text: String): FeedbackItem {
    val separator = text.indexOfFirst { it == '：' || it == ':' }
    val category = if (separator > 0) feedbackCategory(text.substring(0, separator)) else null
    val body = if (category != null) text.substring(separator + 1).trim() else ""
    return if (category != null && body.isNotEmpty()) FeedbackItem(category, body) else FeedbackItem(null, text)
}

/** `feedbackItems` があればそれを使い、無ければ従来の `aiAnswer` / `feedback` から作る。 */
internal fun SessionResult.feedbackEntries(): List<FeedbackItem> =
    feedbackItems ?: (listOfNotNull(aiAnswer) + feedback.orEmpty()).map(::parseFeedbackText)
