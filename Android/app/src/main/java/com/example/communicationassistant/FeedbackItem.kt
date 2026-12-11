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
    Glossary("用語解説", FeedbackTone.Info, NotificationGroup.Glossary),

    /** 相手からの質問への答えの候補。用語解説と同じく相手の話を理解する助けなので同じ通知グループに入れる。 */
    AnswerHint("回答候補", FeedbackTone.Info, NotificationGroup.Glossary),

    /** 差別・人格攻撃なども含むため、強い警告として扱う。 */
    Slip("失言", FeedbackTone.Alert, NotificationGroup.Inappropriate),
    Honorific("敬語", FeedbackTone.Caution, NotificationGroup.Inappropriate),

    /** アプリ側で生成する警告。バックエンドの category ではない。 */
    Balance("警告・発話の偏り", FeedbackTone.Caution, NotificationGroup.Warning, serverName = null),
    ;

    val isAlert get() = tone == FeedbackTone.Alert

    /** 対象（target）が本人の発言の抜粋か。用語解説・回答候補は語や候補そのもののため引用符を付けない。 */
    val quotesTarget get() = group == NotificationGroup.Inappropriate
}

/**
 * `category` が未知の場合は null（見出しは汎用の「警告」）。
 * `target` は用語解説なら語や話題、回答候補なら候補、失言・敬語なら対象の発言の抜粋（#113）。
 */
internal data class FeedbackItem(
    val category: FeedbackCategory?,
    val message: String,
    val target: String? = null,
    /** サーバーが付けるカードの id（#144）。同じ id のカードは後から本文が埋まる。旧サーバーでは null。 */
    val id: String? = null,
    /** 本文の生成待ち。会話画面ではスケルトンを出し、通知・ウォッチ・グラスには渡さない。 */
    val pending: Boolean = false,
) {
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
 * 「判定項目名：対象:」の後で改行して説明を続けた文字列（API.md）を分解する。
 */
internal fun parseFeedbackText(text: String): FeedbackItem {
    val separator = text.indexOfFirst { it == '：' || it == ':' }
    val category = if (separator > 0) feedbackCategory(text.substring(0, separator)) else null
    val body = if (category != null) text.substring(separator + 1).trim() else ""
    if (category == null || body.isEmpty()) return FeedbackItem(null, text)
    val firstLine = body.substringBefore('\n').trimEnd()
    val message = body.substringAfter('\n', "").trim()
    val target = firstLine.dropLast(1).trim()
    if ((firstLine.endsWith(':') || firstLine.endsWith('：')) && target.isNotEmpty() && message.isNotEmpty()) {
        return FeedbackItem(category, message, target)
    }
    return FeedbackItem(category, body)
}

/** `feedbackItems` があればそれを使い、無ければ従来の `aiAnswer` / `feedback` から作る。 */
internal fun SessionResult.feedbackEntries(): List<FeedbackItem> =
    feedbackItems ?: (listOfNotNull(aiAnswer) + feedback.orEmpty()).map(::parseFeedbackText)

/**
 * 受け取ったカードを表示中の一覧に重ねる。id のあるカードは同じ id のカードを置き換え（完成したカードを保留中には戻さない）、
 * id の無いカード（旧サーバー・発話の偏り）は内容が同じものをまとめる。
 * [complete] は保留中を含むすべてのカードがそろった一覧（SSE の state）で、そこに無い保留中カードは取り消されたものとして消す。
 * [expired] は長く保留中のままで消したカードの id で、保留中のままなら再び出さない。
 */
internal fun mergeFeedback(
    current: List<FeedbackItem>,
    incoming: List<FeedbackItem>,
    complete: Boolean = false,
    expired: Set<String> = emptySet(),
): List<FeedbackItem> {
    val byId = incoming.filter { it.id != null }.associateBy { it.id }
    val merged = current.mapNotNull { item ->
        val id = item.id ?: return@mapNotNull item
        val next = byId[id] ?: return@mapNotNull item.takeUnless { complete && it.pending }
        if (next.pending && !item.pending) item else next
    }.toMutableList()
    val known = merged.mapNotNullTo(HashSet()) { it.id }
    for (item in incoming) {
        val id = item.id
        when {
            id == null -> if (item !in merged) merged += item
            id in known || (item.pending && id in expired) -> Unit
            else -> {
                merged += item
                known += id
            }
        }
    }
    return merged
}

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
