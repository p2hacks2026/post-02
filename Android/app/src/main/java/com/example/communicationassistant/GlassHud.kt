package com.example.communicationassistant

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import com.example.communicationassistant.palette.AppPalette
import com.example.communicationassistant.palette.recordingTime
import kotlinx.coroutines.delay
import kotlin.math.min

private const val TRANSCRIPT_LINES = 3
private const val TRANSCRIPT_LINE_CHARS = 60

/** 右下に同時に出す通知カードの上限。超えた分は最も古いものから消える。 */
internal const val GLASS_MAX_CARDS = 3

/** 通知カードを出しておく時間。過ぎたものは古い順にフェードアウトする。 */
internal const val GLASS_CARD_LIFETIME_MS = 30_000L

/** 右下の通知カード。[key] は会話内で一意で、同じ通知の再表示や並べ替えのアニメーションに使う。 */
internal data class GlassCard(val key: String, val item: FeedbackItem)

internal data class GlassHudContent(
    /** 会話中（声の登録を除く）なら true。 */
    val live: Boolean,
    val status: String,
    val speakers: List<Speaker>,
    val transcript: List<String>,
    /** 会話中に出す通知。古い順で、設定画面でオフにした種類は含まない。 */
    val cards: List<GlassCard>,
    /** 会話前に右上へ出す案内。 */
    val notice: String?,
    val urgentNotice: Boolean,
)

/** グラス専用画面に出す内容。視界の中央を空け、四隅に必要な最小限だけを選ぶ。 */
internal fun glassHudContent(state: SessionUiState): GlassHudContent {
    val live = state.phase.busy && !state.enrolling
    val status = when (state.phase) {
        Phase.Connecting -> "接続中"
        Phase.Finishing -> "集計中"
        else -> if (live) "会話中" else "待機中"
    }
    if (!live) {
        val error = state.error ?: state.result?.error?.takeIf { state.phase == Phase.Failed }
        val notice = when {
            error != null -> error
            !state.voiceRegistered -> "会話を始める前に、自分の声を登録してください。"
            state.phase == Phase.Complete && state.enrolling -> "自分の声を登録しました"
            state.phase == Phase.Complete -> "会話を終了しました。振り返りはスマホで確認できます。"
            else -> null
        }
        return GlassHudContent(false, status, emptyList(), emptyList(), emptyList(), notice, urgentNotice = error != null)
    }

    val result = state.result
    val transcript = buildList {
        result?.segments?.forEach { add("${speakerName(it.speaker)}：${it.text}") }
        result?.partialTranscript?.let { add(if (result.partialIsSelf) "自分：$it" else it) }
    }.takeLast(TRANSCRIPT_LINES).map { it.takeLast(TRANSCRIPT_LINE_CHARS) }
    val conversation = result?.id.orEmpty()
    val cards = state.feedback.mapIndexedNotNull { index, item ->
        GlassCard("$conversation#$index", item).takeIf { state.notificationSettings.allows(item) }
    }
    return GlassHudContent(true, status, result?.speakers.orEmpty(), transcript, cards, null, false)
}

/**
 * 右下に残すカード。出てから [GLASS_CARD_LIFETIME_MS] を過ぎたものと、
 * 新しい順に [GLASS_MAX_CARDS] 件を超えたものを除く。[firstSeen] に無いカードは今出たものとみなす。
 */
internal fun visibleGlassCards(cards: List<GlassCard>, firstSeen: Map<String, Long>, now: Long): List<GlassCard> =
    cards.filter { now - (firstSeen[it.key] ?: now) < GLASS_CARD_LIFETIME_MS }.takeLast(GLASS_MAX_CARDS)

/** 新しいカードほど濃く、古いカードほど薄くする。[rankFromNewest] は最新が 0。 */
internal fun glassCardAlpha(rankFromNewest: Int) = when (rankFromNewest) {
    0 -> 1f
    1 -> 0.75f
    else -> 0.45f
}

// 設計時の画面寸法（dp）。実際のウィンドウに合わせて全体を拡大縮小し、縦横比が変わっても端で欠けないようにする。
private const val DesignWidth = 1100f
private const val DesignHeight = 620f
private val CornerWidth = 300.dp
private const val TransitionMillis = 300
private const val CardFadeOutMillis = 1_000
private val PillShape = RoundedCornerShape(75.dp)

/**
 * 純黒の背景に、視界の中央を空けて四隅だけを使う。カードの配色・発話割合・アニメーションはスマホに揃える。
 * 会話前は右上に開始ボタン、会話中は左上に発話割合、右上に録音時間と停止ボタン、左下に文字起こし、右下に通知。
 *
 * @param onStart 会話（enroll が true なら声の登録）を始める。スマホの操作画面が開いていなければ false。
 */
@Composable
internal fun GlassHudScreen(
    state: SessionUiState,
    onStart: (enroll: Boolean) -> Boolean,
    onStop: () -> Unit,
) {
    val content = glassHudContent(state)
    BoxWithConstraints(Modifier.fillMaxSize().background(Color.Black)) {
        val scale = min(maxWidth.value / DesignWidth, maxHeight.value / DesignHeight).coerceIn(0.75f, 2.5f)
        val density = LocalDensity.current
        CompositionLocalProvider(LocalDensity provides Density(density.density * scale, density.fontScale)) {
            AnimatedContent(
                targetState = content.live,
                modifier = Modifier.fillMaxSize().padding(horizontal = 40.dp, vertical = 32.dp),
                transitionSpec = { glassTransition(leavingConversation = initialState && !targetState) },
                label = "glassPage",
            ) { live ->
                if (live) {
                    LiveLayer(content, state.recordingStartedAtMillis, state.phase, onStop)
                } else {
                    IdleLayer(content, state, onStart, onStop)
                }
            }
        }
    }
}

// スマホと同じく 0.3 秒の Ease in and out。会話の終了時は録音画面と同じく下へ抜ける。
private fun glassTransition(leavingConversation: Boolean): ContentTransform {
    val fade = tween<Float>(TransitionMillis, easing = FastOutSlowInEasing)
    val offset = tween<IntOffset>(TransitionMillis, easing = FastOutSlowInEasing)
    return if (leavingConversation) {
        (fadeIn(fade) togetherWith slideOutVertically(offset) { it }).apply { targetContentZIndex = -1f }
    } else {
        fadeIn(fade) togetherWith fadeOut(fade)
    }
}

@Composable
private fun LiveLayer(content: GlassHudContent, recordingStartedAtMillis: Long?, phase: Phase, onStop: () -> Unit) {
    var confirmStop by remember { mutableStateOf(false) }
    val canStop = phase != Phase.Finishing
    Box(Modifier.fillMaxSize()) {
        GlassPanel(Modifier.align(Alignment.TopStart).width(CornerWidth)) {
            SpeechBalance(content.speakers)
        }
        Column(
            Modifier.align(Alignment.TopEnd).width(CornerWidth).zIndex(1f),
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            RecordingPill(
                status = content.status,
                elapsed = recordingTime(recordingStartedAtMillis).takeIf { phase == Phase.Recording },
                enabled = canStop,
                onClick = { confirmStop = true },
            )
            AnimatedVisibility(
                visible = confirmStop && canStop,
                enter = slideInVertically(tween(TransitionMillis, easing = FastOutSlowInEasing)) { -it / 2 } +
                    fadeIn(tween(TransitionMillis, easing = FastOutSlowInEasing)),
                exit = fadeOut(tween(TransitionMillis, easing = FastOutSlowInEasing)),
            ) {
                EndConversationPanel(
                    onContinue = { confirmStop = false },
                    onFinish = {
                        confirmStop = false
                        onStop()
                    },
                )
            }
        }
        if (content.transcript.isNotEmpty()) {
            GlassPanel(Modifier.align(Alignment.BottomStart).width(CornerWidth), border = AppPalette.Peach) {
                Text("文字起こし", fontFamily = DisplayFont, fontSize = 16.sp, lineHeight = 19.sp)
                Spacer(Modifier.height(4.dp))
                content.transcript.forEach {
                    Text(it, fontFamily = LabelFont, fontSize = 16.sp, lineHeight = 22.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        NotificationStack(content.cards, Modifier.align(Alignment.BottomEnd).width(CornerWidth))
    }
}

/** 新しい通知は下から加わり、古いものは上へ押し上げられ、最も古いものから薄れて消える。 */
@Composable
private fun NotificationStack(cards: List<GlassCard>, modifier: Modifier = Modifier) {
    val firstSeen = remember { mutableStateMapOf<String, Long>() }
    val now by produceState(System.currentTimeMillis()) {
        while (true) {
            delay(1_000)
            value = System.currentTimeMillis()
        }
    }
    SideEffect {
        val seenAt = System.currentTimeMillis()
        cards.forEach { if (it.key !in firstSeen) firstSeen[it.key] = seenAt }
    }
    val visible = visibleGlassCards(cards, firstSeen, now).map { it.key }
    // 下端を基準に積み、入り切らないときは古い（上の）カードからはみ出させる。
    Box(modifier.heightIn(max = 380.dp).clipToBounds(), contentAlignment = Alignment.BottomEnd) {
        Column(Modifier.fillMaxWidth().wrapContentHeight(Alignment.Bottom, unbounded = true)) {
            // 消えたカードも退場アニメーションのために残し、見えている間だけ場所を取る。
            cards.forEach { card ->
                key(card.key) {
                    val rank = visible.size - 1 - visible.indexOf(card.key)
                    val alpha by animateFloatAsState(
                        if (card.key in visible) glassCardAlpha(rank) else glassCardAlpha(GLASS_MAX_CARDS - 1),
                        tween(TransitionMillis, easing = FastOutSlowInEasing),
                        label = "cardAlpha",
                    )
                    AnimatedVisibility(
                        visible = card.key in visible,
                        enter = expandVertically(tween(TransitionMillis, easing = FastOutSlowInEasing), expandFrom = Alignment.Top) +
                            fadeIn(tween(TransitionMillis, easing = FastOutSlowInEasing)),
                        exit = fadeOut(tween(CardFadeOutMillis, easing = LinearEasing)) +
                            shrinkVertically(tween(TransitionMillis, delayMillis = CardFadeOutMillis, easing = FastOutSlowInEasing)),
                    ) {
                        Box(Modifier.padding(top = 12.dp).graphicsLayer { this.alpha = alpha }) {
                            FeedbackCard(card.item)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun IdleLayer(
    content: GlassHudContent,
    state: SessionUiState,
    onStart: (enroll: Boolean) -> Boolean,
    onStop: () -> Unit,
) {
    var showEnrollment by remember { mutableStateOf(false) }
    var phoneClosed by remember { mutableStateOf(false) }
    val enrolling = state.enrolling && state.phase.busy
    LaunchedEffect(state.enrolling, state.phase) {
        // 登録できたらパネルを閉じる。スマホの登録シートと同じ動き。
        if (state.enrolling && state.phase == Phase.Complete) showEnrollment = false
    }
    LaunchedEffect(phoneClosed) {
        if (phoneClosed) {
            delay(5_000)
            phoneClosed = false
        }
    }
    val request: (Boolean) -> Unit = { enroll -> phoneClosed = !onStart(enroll) }

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier.align(Alignment.TopEnd).width(CornerWidth),
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!enrolling) {
                StartButton(
                    enabled = !state.phase.busy,
                    // 声の登録は必須。未登録なら登録パネルを開く。
                    onClick = { if (state.voiceRegistered) request(false) else showEnrollment = true },
                )
            }
            val notice = if (phoneClosed) "スマホでアプリを開いてから操作してください。" else content.notice
            AnimatedVisibility(notice != null && !enrolling && !showEnrollment, enter = fadeIn(), exit = fadeOut()) {
                GlassNotice(
                    notice.orEmpty(),
                    urgent = content.urgentNotice || phoneClosed,
                    onClick = { showEnrollment = true }.takeIf { !state.voiceRegistered },
                )
            }
            AnimatedVisibility(
                visible = showEnrollment || enrolling,
                enter = slideInVertically(tween(TransitionMillis, easing = FastOutSlowInEasing)) { -it / 2 } +
                    fadeIn(tween(TransitionMillis, easing = FastOutSlowInEasing)),
                exit = fadeOut(tween(TransitionMillis, easing = FastOutSlowInEasing)),
            ) {
                VoiceRegistrationPanel(
                    state = state,
                    phoneClosed = phoneClosed,
                    onRecord = { request(true) },
                    onStop = onStop,
                    onClose = { showEnrollment = false },
                )
            }
        }
    }
}

/** スマホのホーム画面と同じ開始ボタン。押下で 0.18 秒の Bouncy な縮小。 */
@Composable
private fun StartButton(enabled: Boolean, onClick: () -> Unit) {
    Image(
        painterResource(R.drawable.phone_start),
        contentDescription = "会話開始",
        modifier = Modifier.width(220.dp).aspectRatio(384.4f / 138.4f)
            .pressBounce(enabled = enabled, onClick = onClick),
    )
}

/** スマホの会話中ボタンを小さくしたもの。停止の印と録音時間を出し、押すと終了確認を開く。 */
@Composable
private fun RecordingPill(status: String, elapsed: String?, enabled: Boolean, onClick: () -> Unit) {
    Surface(
        shape = PillShape,
        color = AppPalette.Peach,
        contentColor = AppPalette.Navy,
        shadowElevation = 4.dp,
        modifier = Modifier.pressBounce(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = "$status。押すと録音を終了します" },
    ) {
        Row(
            Modifier.heightIn(min = 56.dp).padding(horizontal = 24.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(Modifier.size(22.dp).background(AppPalette.Coral))
            Text(
                listOfNotNull(status, elapsed).joinToString("  "),
                fontFamily = DisplayFont,
                fontSize = 19.sp,
                lineHeight = 23.sp,
            )
        }
    }
}

/** スマホの「録音を終了しますか？」シートと同じ配色・文言。 */
@Composable
private fun EndConversationPanel(onContinue: () -> Unit, onFinish: () -> Unit) {
    Surface(
        shape = PanelShape,
        color = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        shadowElevation = 4.dp,
        modifier = Modifier.width(CornerWidth),
    ) {
        Column(
            Modifier.padding(horizontal = 16.dp, vertical = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text("録音を終了しますか？", fontFamily = DisplayFont, fontSize = 22.sp, lineHeight = 28.sp, textAlign = TextAlign.Center)
            GlassButton("終了する", filled = true, onClick = onFinish)
            GlassButton("続ける", filled = false, onClick = onContinue)
        }
    }
}

/** スマホの声の登録シート（Figma 284:603）を右上に収めたもの。 */
@Composable
private fun VoiceRegistrationPanel(
    state: SessionUiState,
    phoneClosed: Boolean,
    onRecord: () -> Unit,
    onStop: () -> Unit,
    onClose: () -> Unit,
) {
    val enrolling = state.enrolling && state.phase.busy
    val recording = enrolling && state.phase == Phase.Recording
    val elapsed = recordingTime(state.recordingStartedAtMillis.takeIf { recording })
    val status = when {
        phoneClosed -> "スマホでアプリを開いてから操作してください。"
        enrolling && state.phase == Phase.Connecting -> "接続中…"
        recording -> "録音中 ${elapsed ?: "0:00"}　読み終えたらマイクを押してください。"
        enrolling -> "登録中…"
        state.enrolling && state.phase == Phase.Failed -> state.error ?: "登録できませんでした。もう一度お試しください。"
        !state.voiceRegistered -> "会話を始めるには、自分の声の登録が必要です。"
        else -> "登録済みです。マイクを押すと登録し直せます。"
    }
    Surface(
        shape = PanelShape,
        color = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        shadowElevation = 4.dp,
        modifier = Modifier.width(CornerWidth),
    ) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("マイクボタンを押して次の文章を声に出して読んでください", fontFamily = DisplayFont, fontSize = 16.sp, lineHeight = 21.sp)
            Text(EnrollmentScript, fontFamily = LabelFont, fontSize = 14.sp, lineHeight = 20.sp)
            Text(
                status,
                Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = AppPalette.Peach,
                fontFamily = LabelFont,
                fontSize = 13.sp,
                lineHeight = 18.sp,
            )
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                if (!enrolling) {
                    GlassButton("閉じる", filled = false, onClick = onClose)
                }
                Spacer(Modifier.weight(1f))
                Image(
                    painterResource(if (enrolling) R.drawable.voice_mic_active else R.drawable.voice_mic_idle),
                    contentDescription = if (recording) "録音を終了して登録" else "録音開始",
                    modifier = Modifier.size(64.dp).clip(CircleShape)
                        .clickable(enabled = !enrolling || recording, role = Role.Button) {
                            if (recording) onStop() else onRecord()
                        },
                )
            }
        }
    }
}

@Composable
private fun GlassButton(label: String, filled: Boolean, onClick: () -> Unit) {
    Surface(
        shape = PillShape,
        color = if (filled) AppPalette.Cream else AppPalette.Navy,
        contentColor = if (filled) AppPalette.Navy else AppPalette.Cream,
        border = if (filled) null else BorderStroke(1.dp, AppPalette.Cream),
        shadowElevation = if (filled) 4.dp else 0.dp,
        modifier = Modifier.pressBounce(onClick = onClick),
    ) {
        Box(
            Modifier.widthIn(min = if (filled) 180.dp else 110.dp).heightIn(min = if (filled) 46.dp else 34.dp)
                .padding(horizontal = 16.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, fontFamily = DisplayFont, fontSize = if (filled) 19.sp else 14.sp)
        }
    }
}

/** スマホのホーム画面の案内と同じ見た目。黒背景でも読めるよう背景を付ける。 */
@Composable
private fun GlassNotice(message: String, urgent: Boolean, onClick: (() -> Unit)?) {
    Surface(
        shape = PanelShape,
        color = if (urgent) AppPalette.AlertYellow else AppPalette.Cream,
        contentColor = if (urgent) Color.Black else AppPalette.Navy,
        border = if (urgent) null else BorderStroke(1.dp, AppPalette.Coral),
        modifier = Modifier.width(CornerWidth).semantics { liveRegion = LiveRegionMode.Polite }
            .then(if (onClick != null) Modifier.clip(PanelShape).clickable(role = Role.Button, onClick = onClick) else Modifier),
    ) {
        Text(message, Modifier.padding(14.dp), fontFamily = LabelFont, fontSize = 16.sp, lineHeight = 22.sp)
    }
}

/** 黒背景の上で、スマホの画面と同じクリーム色の面にまとめる。 */
@Composable
private fun GlassPanel(
    modifier: Modifier = Modifier,
    border: Color = AppPalette.Coral,
    content: @Composable () -> Unit,
) {
    Surface(
        modifier = modifier,
        shape = PanelShape,
        color = AppPalette.Cream,
        contentColor = AppPalette.Navy,
        border = BorderStroke(1.dp, border),
        shadowElevation = 4.dp,
    ) {
        Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp)) { content() }
    }
}

/** スマホのボタンと同じ、押下時の Bouncy な縮小（0.95 倍）。 */
@Composable
private fun Modifier.pressBounce(enabled: Boolean = true, onClick: () -> Unit): Modifier {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) PressedScale else 1f,
        animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMedium),
        label = "glassPress",
    )
    return graphicsLayer { scaleX = scale; scaleY = scale }
        .alpha(if (enabled) 1f else 0.5f)
        .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
}
