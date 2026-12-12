package com.example.communicationassistant

/** 見出しと配色のグループ。 */
internal enum class FeedbackTone { Alert, Info, Caution }

/** バックエンドの `feedbackItems[].category`（API.md）と対応する判定項目。 */
internal enum class FeedbackCategory(
    val label: String,
    val tone: FeedbackTone,
    /** API.md の `subcategory` の値。ここに無い値は親カテゴリの汎用表示にする。 */
    val subcategories: Set<String> = emptySet(),
) {
    Glossary("用語解説", FeedbackTone.Info),

    /** 相手からの質問への答えの候補。 */
    AnswerHint("回答候補", FeedbackTone.Info),

    /** 差別・人格攻撃なども含むため、強い警告として扱う。 */
    Slip("失言", FeedbackTone.Alert, setOf("暴言", "差別・偏見", "違法行為の推奨", "強い下ネタ")),

    /** 旧サーバーの `敬語` は警告のサブジャンル。アプリ側で作る発話の偏りも含む。 */
    Warning(
        "警告",
        FeedbackTone.Caution,
        setOf("敬語", "自慢", "愚痴", "軽い下ネタ", SUBCATEGORY_DELICACY, "興味がなさそうな話題", "質問なし", "沈黙", "一人語り", SUBCATEGORY_BALANCE),
    ),
    ;

    val isAlert get() = tone == FeedbackTone.Alert
}

internal const val SUBCATEGORY_HONORIFIC = "敬語"
internal const val SUBCATEGORY_DELICACY = "デリカシー不足"
internal const val SUBCATEGORY_BALANCE = "発話の偏り"

/**
 * `category` が未知の場合は null（見出しは汎用の「警告」）。
 * `target` は用語解説なら語や話題、回答候補なら候補、失言・警告なら対象の発言の抜粋や話題（#113）。
 * `subcategory` は [FeedbackCategory.subcategories] にある値だけを持ち、未知の値は null（親カテゴリの表示）。
 */
internal data class FeedbackItem(
    val category: FeedbackCategory?,
    val message: String,
    val target: String? = null,
    val subcategory: String? = null,
    /** サーバーが付けるカードの id（#144）。同じ id のカードは後から本文が埋まる。旧サーバーでは null。 */
    val id: String? = null,
    /** 本文の生成待ち。会話画面ではスケルトンを出し、通知・ウォッチ・グラスには渡さない。 */
    val pending: Boolean = false,
) {
    /** 通知の切り替え単位。未知のカテゴリは警告として扱う。 */
    val group get() = category ?: FeedbackCategory.Warning

    /** 見出し。「失言・暴言」のようにサブジャンルを続ける。未知のカテゴリは汎用の「警告」。 */
    val heading: String
        get() = category?.let { c -> listOfNotNull(c.label, subcategory).joinToString("・") } ?: FeedbackCategory.Warning.label

    /** 対象が本人の発言の抜粋のとき引用符を付ける。用語解説・回答候補は語や候補そのものなので付けない。 */
    private val quotesTarget
        get() = category == FeedbackCategory.Slip ||
            subcategory == SUBCATEGORY_HONORIFIC ||
            subcategory == SUBCATEGORY_DELICACY

    /** カードの「[対象]: message」のうち対象部分。発言は「」で囲む。 */
    val targetLabel: String?
        get() = target?.trim()?.takeIf(String::isNotEmpty)?.let { if (quotesTarget) "「$it」" else it }

    /** 通知・時計・グラスなど1行で出す場合の表記。 */
    fun displayText() = targetLabel?.let { "$it：$message" } ?: message
}

/** 旧サーバーの `敬語` は警告のサブジャンルに読み替える。 */
internal fun feedbackCategory(name: String) = when (val trimmed = name.trim()) {
    SUBCATEGORY_HONORIFIC -> FeedbackCategory.Warning
    else -> FeedbackCategory.entries.firstOrNull { it.label == trimmed }
}

/** 未知のサブジャンルは null（親カテゴリの表示）。旧サーバーの `敬語` カテゴリは警告・敬語。 */
internal fun feedbackSubcategory(rawCategory: String?, category: FeedbackCategory?, subcategory: String?): String? =
    subcategory?.trim()?.takeIf { category != null && it in category.subcategories }
        ?: SUBCATEGORY_HONORIFIC.takeIf { rawCategory?.trim() == SUBCATEGORY_HONORIFIC }

/**
 * `feedbackItems` を持たない旧サーバー向け。「判定項目名：説明」または
 * 「判定項目名：対象:」の後で改行して説明を続けた文字列（API.md）を分解する。
 */
internal fun parseFeedbackText(text: String): FeedbackItem {
    val separator = text.indexOfFirst { it == '：' || it == ':' }
    val rawCategory = if (separator > 0) text.substring(0, separator) else null
    val category = rawCategory?.let(::feedbackCategory)
    val subcategory = feedbackSubcategory(rawCategory, category, null)
    val body = if (category != null) text.substring(separator + 1).trim() else ""
    if (category == null || body.isEmpty()) return FeedbackItem(null, text)
    val firstLine = body.substringBefore('\n').trimEnd()
    val message = body.substringAfter('\n', "").trim()
    val target = firstLine.dropLast(1).trim()
    if ((firstLine.endsWith(':') || firstLine.endsWith('：')) && target.isNotEmpty() && message.isNotEmpty()) {
        return FeedbackItem(category, message, target, subcategory)
    }
    return FeedbackItem(category, body, subcategory = subcategory)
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

/** 設定画面の通知のオン・オフ。全体がオフなら会話中の通知を出さない。カテゴリごとに4つと、オフにしたサブジャンル。 */
internal data class NotificationSettings(
    val enabled: Boolean = true,
    val glossary: Boolean = true,
    val answerHint: Boolean = true,
    val slip: Boolean = true,
    val warning: Boolean = true,
    val disabledSubcategories: Set<String> = emptySet(),
    /** デモモード。声の登録にかかわらず、自分の声かどうかを問わず全員の発言を通知の対象にする（録音開始時にサーバーへ伝える）。 */
    val demoMode: Boolean = false,
) {
    fun isOn(group: FeedbackCategory) = when (group) {
        FeedbackCategory.Glossary -> glossary
        FeedbackCategory.AnswerHint -> answerHint
        FeedbackCategory.Slip -> slip
        FeedbackCategory.Warning -> warning
    }

    fun isOn(group: FeedbackCategory, subcategory: String): Boolean =
        subcategory !in group.subcategories || subcategory !in disabledSubcategories

    fun with(group: FeedbackCategory, on: Boolean) = when (group) {
        FeedbackCategory.Glossary -> copy(glossary = on)
        FeedbackCategory.AnswerHint -> copy(answerHint = on)
        FeedbackCategory.Slip -> copy(slip = on)
        FeedbackCategory.Warning -> copy(warning = on)
    }

    fun with(group: FeedbackCategory, subcategory: String, on: Boolean): NotificationSettings {
        if (subcategory !in group.subcategories) return this
        val next = if (on) disabledSubcategories - subcategory else disabledSubcategories + subcategory
        return copy(disabledSubcategories = next)
    }

    fun allows(item: FeedbackItem): Boolean {
        if (!enabled || !isOn(item.group)) return false
        val category = item.category ?: return true
        val sub = item.subcategory ?: return true
        return isOn(category, sub)
    }

    /** 保存する値。旧形式のキー（[KEY_INAPPROPRIATE]）は含めない。 */
    fun toStored(): Map<String, Any> = mapOf(
        KEY_NOTIFICATIONS to enabled,
        KEY_GLOSSARY to glossary,
        KEY_ANSWER_HINT to answerHint,
        KEY_SLIP to slip,
        KEY_WARNING to warning,
        KEY_DISABLED_SUBCATEGORIES to disabledSubcategories,
        KEY_DEMO_MODE to demoMode,
    )

    companion object {
        const val KEY_NOTIFICATIONS = "notifications"
        const val KEY_GLOSSARY = "notify_glossary"
        const val KEY_ANSWER_HINT = "notify_answer_hint"
        const val KEY_SLIP = "notify_slip"
        const val KEY_WARNING = "notify_warning"
        const val KEY_DISABLED_SUBCATEGORIES = "notify_disabled_subcategories"
        const val KEY_DEMO_MODE = "demo_mode"

        /** 旧グループ「不適切な発言」（失言・敬語）。 */
        const val KEY_INAPPROPRIATE = "notify_inappropriate"

        /**
         * 保存済みの値から作る。`notify_slip` が無ければ旧グループ（不適切な発言 / 用語解説 / 警告）の保存とみなし、
         * 失言は不適切な発言、回答候補は用語解説（旧は同じグループ）、警告は旧の警告と不適切な発言（敬語を含んでいた）の両方がオンのときだけオンにする。
         */
        fun fromStored(stored: Map<String, *>): NotificationSettings {
            fun flag(key: String, default: Boolean = true) = stored[key] as? Boolean ?: default
            val legacy = KEY_SLIP !in stored
            val inappropriate = flag(KEY_INAPPROPRIATE)
            val knownSubcategories = FeedbackCategory.entries.flatMapTo(HashSet()) { it.subcategories }
            val disabledSubcategories = (stored[KEY_DISABLED_SUBCATEGORIES] as? Set<*>)
                ?.filterIsInstance<String>()
                ?.filterTo(HashSet()) { it in knownSubcategories }
                ?: emptySet()
            return NotificationSettings(
                enabled = flag(KEY_NOTIFICATIONS),
                glossary = flag(KEY_GLOSSARY),
                answerHint = if (legacy) flag(KEY_GLOSSARY) else flag(KEY_ANSWER_HINT),
                slip = if (legacy) inappropriate else flag(KEY_SLIP),
                warning = if (legacy) flag(KEY_WARNING) && inappropriate else flag(KEY_WARNING),
                disabledSubcategories = disabledSubcategories,
                demoMode = flag(KEY_DEMO_MODE, default = false),
            )
        }
    }
}
