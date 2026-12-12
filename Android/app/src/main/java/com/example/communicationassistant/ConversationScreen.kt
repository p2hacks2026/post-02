package com.example.communicationassistant

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.communicationassistant.palette.AppPalette
import com.example.communicationassistant.palette.recordingTime
import com.kyant.backdrop.backdrops.rememberCanvasBackdrop
import com.kyant.backdrop.drawBackdrop
import com.kyant.backdrop.shadow.InnerShadow
import com.kyant.backdrop.shadow.Shadow
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.min
import kotlin.math.roundToInt

internal val DisplayFont = FontFamily(Font(R.font.nikumaru))
internal val LabelFont = FontFamily(Font(R.font.corporate_logo_medium, FontWeight.Medium))
internal const val PressedScale = 0.95f
private const val JellyDamping = 0.28f
private const val JellySpreadX = 1.04f
private const val JellySquashY = 0.92f
// Figma Component 1 (73:230) / Component 2 (155:21): 412dp 画面上に 274×93dp で中央配置。
private val RecordButtonMaxWidth = 274.dp
private val RecordButtonMinHeight = 93.dp
private val RecordButtonTopPadding = 55.dp
internal val PanelShape = RoundedCornerShape(20.dp)
private val EndingSheetShape = RoundedCornerShape(topStart = 40.dp, topEnd = 40.dp)
private val ConversationDate = DateTimeFormatter.ofPattern("yyyy / MM / dd  HH:mm", Locale.ROOT)

private enum class ConversationPage { Home, Review, Recording, Settings }

private data class ReviewContent(val title: String, val result: SessionResult, val feedback: List<FeedbackItem>)

private const val PageTransitionMillis = 300

// Figma: 画面遷移は 0.3 秒の Ease in and out。一覧→振り返りは左へ、戻りは右へ、録音終了は下へ抜ける。
private fun pageTransition(from: ConversationPage, to: ConversationPage): ContentTransform {
    val offset = tween<IntOffset>(PageTransitionMillis, easing = FastOutSlowInEasing)
    val fade = tween<Float>(PageTransitionMillis, easing = FastOutSlowInEasing)
    return when {
        from == ConversationPage.Home && (to == ConversationPage.Review || to == ConversationPage.Settings) ->
            slideInHorizontally(offset) { it } togetherWith slideOutHorizontally(offset) { -it }
        (from == ConversationPage.Review || from == ConversationPage.Settings) && to == ConversationPage.Home ->
            slideInHorizontally(offset) { -it } togetherWith slideOutHorizontally(offset) { it }
        from == ConversationPage.Recording && to == ConversationPage.Review ->
            (fadeIn(fade) togetherWith slideOutVertically(offset) { it }).apply { targetContentZIndex = -1f }
        else -> fadeIn(fade) togetherWith fadeOut(fade)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ConversationScreen(
    state: SessionUiState,
    start: (Boolean) -> Unit,
    stop: () -> Unit,
    updateNotificationSettings: (NotificationSettings) -> Unit = {},
    updateServerUrl: (String) -> String? = { null },
    appendVoice: () -> Unit = { start(true) },
    deleteVoice: () -> Unit = {},
    selectSelfSpeaker: (String) -> Unit = {},
) {
    var selectedLogId by rememberSaveable { mutableStateOf<String?>(null) }
    var reviewedSessionId by rememberSaveable { mutableStateOf<String?>(null) }
    var showSettings by rememberSaveable { mutableStateOf(false) }
    var showVoiceSheet by rememberSaveable { mutableStateOf(false) }
    // 声の登録は必須。未登録で会話を始めようとしたら登録シートを開く。
    val startConversation: () -> Unit = { if (state.voiceRegistered) start(false) else showVoiceSheet = true }
    val active = state.phase.busy
    val recording = active && !state.enrolling
    val completedResult = state.result?.takeIf {
        state.phase == Phase.Complete && !state.enrolling && it.id != reviewedSessionId
    }
    val reviewId = completedResult?.id ?: selectedLogId
    val reviewLog = state.history.firstOrNull { it.result.id == reviewId }
    val reviewResult = completedResult ?: reviewLog?.result
    val closeReview: () -> Unit = {
        completedResult?.let { reviewedSessionId = it.id }
        selectedLogId = null
    }
    val homeScroll = rememberScrollState()
    val error = state.error ?: state.result?.error

    BackHandler(enabled = !recording && reviewResult != null, onBack = closeReview)
    BackHandler(enabled = !recording && reviewResult == null && showSettings) { showSettings = false }

    Scaffold(containerColor = AppPalette.Cream, contentColor = AppPalette.Navy) { insets ->
        Box(Modifier.fillMaxSize().padding(insets)) {
            val screen = when {
                recording -> ConversationPage.Recording
                reviewResult != null -> ConversationPage.Review
                showSettings -> ConversationPage.Settings
                else -> ConversationPage.Home
            }
            val currentReview = reviewResult?.let {
                ReviewContent(
                    title = reviewLog?.startedAt?.format(ConversationDate) ?: "会話の振り返り",
                    result = it,
                    feedback = if (completedResult != null) state.feedback else reviewLog?.feedback.orEmpty(),
                )
            }
            // 退場アニメーション中も直前の振り返り内容を表示し続ける
            val lastReview = remember { arrayOfNulls<ReviewContent>(1) }
            if (currentReview != null) lastReview[0] = currentReview

            AnimatedContent(
                targetState = screen,
                modifier = Modifier.fillMaxSize(),
                transitionSpec = { pageTransition(initialState, targetState) },
                label = "conversationPage",
            ) { page ->
                when (page) {
                    ConversationPage.Recording -> RecordingScreen(state, onStop = stop, onSelectSelfSpeaker = selectSelfSpeaker)
                    ConversationPage.Settings -> SettingsScreen(
                        voiceRegistered = state.voiceRegistered,
                        voiceClipCount = if (state.voiceRegistered) maxOf(1, state.voiceClipCount) else 0,
                        settings = state.notificationSettings,
                        onBack = { showSettings = false },
                        onVoiceRegistration = { showVoiceSheet = true },
                        onSettingsChange = updateNotificationSettings,
                        serverUrl = state.serverUrl.takeIf { state.serverUrlEditable },
                        onServerUrlChange = updateServerUrl,
                    )
                    ConversationPage.Review -> (currentReview ?: lastReview[0])?.let { review ->
                        key(review.result.id) {
                            HistoryDetailScreen(
                                title = review.title,
                                result = review.result,
                                feedback = review.feedback,
                                onBack = closeReview,
                            )
                        }
                    }
                    ConversationPage.Home -> Box(Modifier.fillMaxSize()) {
                        Column(
                            Modifier.widthIn(max = 520.dp).fillMaxSize()
                                .align(Alignment.TopCenter).padding(top = RecordButtonTopPadding),
                        ) {
                            val title = when (state.phase) {
                                Phase.Connecting -> "接続中"
                                Phase.Recording -> "声を録音中"
                                Phase.Finishing -> "登録中"
                                else -> "会話開始"
                            }
                            ConversationButton(
                                title = title,
                                hint = "タップで録音終了".takeIf { state.phase == Phase.Recording },
                                onClick = { if (active) stop() else startConversation() },
                                enabled = state.phase != Phase.Finishing,
                                active = active,
                                showStartSymbol = !active,
                                modifier = Modifier.align(Alignment.CenterHorizontally)
                                    .padding(horizontal = 24.dp).widthIn(max = RecordButtonMaxWidth),
                            )
                            Column(
                                Modifier.fillMaxWidth().weight(1f).persistentVerticalScroll(homeScroll, endInset = 19.dp)
                                    .padding(horizontal = 39.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Spacer(Modifier.height(45.dp))
                                if (active && state.enrolling) {
                                    Text("静かな場所で一人で普段通り話してください（最大30秒）。")
                                } else if (!active) {
                                    Text("過去の会話", fontSize = 19.sp, fontFamily = DisplayFont)
                                    if (!state.voiceRegistered) {
                                        Notice(
                                            "会話を始める前に、自分の声を登録してください。",
                                            urgent = false,
                                            onClick = { showVoiceSheet = true },
                                        )
                                    }
                                    if (error != null) Notice(error, urgent = true)
                                    if (state.enrolling && state.phase == Phase.Complete) {
                                        Notice("自分の声を登録しました", urgent = false)
                                    }
                                    if (state.history.isEmpty()) {
                                        Text("会話の記録はまだありません。", style = MaterialTheme.typography.bodyMedium)
                                    }
                                    state.history.forEach { log ->
                                        ConversationCard(
                                            date = log.startedAt.format(ConversationDate),
                                            title = log.result.title,
                                            onClick = { selectedLogId = log.result.id },
                                        )
                                    }
                                }
                                Spacer(Modifier.height(8.dp))
                            }
                        }
                        // Figma 1:5: 右上の歯車で設定画面（267:339）へ。
                        if (!active) {
                            Box(
                                Modifier.align(Alignment.TopEnd).padding(end = 14.dp).size(48.dp)
                                    .clip(RoundedCornerShape(24.dp))
                                    .clickable(role = Role.Button) { showSettings = true }
                                    .semantics { contentDescription = "設定" },
                                contentAlignment = Alignment.Center,
                            ) {
                                Image(
                                    painterResource(R.drawable.ic_settings),
                                    contentDescription = null,
                                    modifier = Modifier.size(width = 30.84.dp, height = 33.5.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (showVoiceSheet || (state.enrolling && active)) {
        VoiceRegistrationSheet(
            state = state,
            onRecord = { start(true) },
            onAppendVoice = appendVoice,
            onDelete = deleteVoice,
            onStop = stop,
            onDismiss = { showVoiceSheet = false },
        )
    }
}

@Composable
private fun ConversationCard(
    date: String,
    title: String?,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 96.dp),
        shape = PanelShape,
        color = AppPalette.Cream,
        contentColor = AppPalette.Navy,
        border = BorderStroke(1.dp, AppPalette.Coral),
        shadowElevation = 4.dp,
    ) {
        // 左上に小さく日時、その下に要約 AI が付けた短いタイトル（無ければ日時だけ）
        // タイトルは日時の下の残りの高さで縦中央に置き、カードの上下の余白をそろえる
        Column(Modifier.padding(start = 26.dp, end = 26.dp, top = 12.dp, bottom = 16.dp)) {
            Text(date, fontSize = 12.sp, lineHeight = 15.sp, fontFamily = LabelFont)
            Box(
                Modifier.fillMaxWidth().weight(1f).padding(top = 6.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Text(
                    title ?: "会話の記録",
                    fontSize = 19.sp,
                    lineHeight = 24.sp,
                    fontFamily = DisplayFont,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun HistoryDetailScreen(
    title: String,
    result: SessionResult,
    feedback: List<FeedbackItem>,
    onBack: () -> Unit,
) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxSize()
                .padding(top = 38.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            ConversationHeader(title, onBack, Modifier.padding(horizontal = 39.dp))
            Column(
                Modifier.fillMaxWidth().weight(1f).persistentVerticalScroll(rememberScrollState(), endInset = 19.dp)
                    .padding(start = 39.dp, end = 39.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                SpeechBalance(result.speakers, reviewing = true, modifier = Modifier.padding(horizontal = 19.dp))
                Column(
                    Modifier.padding(horizontal = 19.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("要約", style = MaterialTheme.typography.titleMedium, fontFamily = DisplayFont)
                    Text(result.summary ?: "要約はありません。", style = MaterialTheme.typography.bodyLarge, fontFamily = LabelFont)
                }
                ConversationFeedback(feedback, waiting = false)
                TranscriptPanel(result, live = false)
            }
        }
    }
}

@Composable
private fun HistoryArrow() {
    Image(
        painterResource(R.drawable.history_arrow),
        contentDescription = null,
        modifier = Modifier.size(width = 19.dp, height = 14.73.dp).rotate(180f),
    )
}

@Composable
private fun ConversationHeader(title: String, onBack: () -> Unit, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        IconButton(
            onClick = onBack,
            modifier = Modifier.size(40.dp).semantics { contentDescription = "ホームに戻る" },
        ) { HistoryArrow() }
        Text(title, fontSize = 19.sp, lineHeight = 23.sp, fontFamily = DisplayFont)
    }
}

@Composable
internal fun ConversationButton(
    title: String,
    hint: String?,
    onClick: () -> Unit,
    enabled: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    showStartSymbol: Boolean = false,
    elapsed: String? = null,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    // リキッドグラス: 押すと少し潰れて横に広がり、離すとぷるんと戻る。
    val jelly = spring<Float>(dampingRatio = JellyDamping, stiffness = Spring.StiffnessMediumLow)
    val squashX by animateFloatAsState(if (pressed) JellySpreadX else 1f, jelly, label = "jellyX")
    val squashY by animateFloatAsState(if (pressed) JellySquashY else 1f, jelly, label = "jellyY")
    val shape = RoundedCornerShape(percent = 50)
    val body = if (active) AppPalette.Peach else AppPalette.Coral
    val content = if (active) AppPalette.Navy else AppPalette.Cream
    // ガラスの下地もボタンと同じ単色にする。
    val backdrop = rememberCanvasBackdrop { drawRect(body) }

    Box(
        modifier = modifier.fillMaxWidth().heightIn(min = RecordButtonMinHeight)
            .graphicsLayer { scaleX = squashX; scaleY = squashY },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.matchParentSize()
                .drawBackdrop(
                    backdrop = backdrop,
                    shape = { shape },
                    effects = {},
                    shadow = {
                        Shadow(radius = 8.dp, offset = DpOffset(0.dp, 4.dp), color = Color.Black.copy(alpha = 0.22f))
                    },
                    innerShadow = { InnerShadow(radius = 8.dp, alpha = if (pressed) 1f else 0.4f) },
                    onDrawSurface = {
                        // 上半分のごく薄い光沢でガラスらしさを出す。
                        drawRect(Brush.verticalGradient(0f to Color.White.copy(alpha = 0.18f), 0.5f to Color.Transparent))
                    },
                ),
        )
        Box(
            Modifier.matchParentSize()
                .clip(shape)
                .clickable(
                    interactionSource = interaction,
                    indication = null,
                    enabled = enabled,
                    role = Role.Button,
                    onClick = onClick,
                )
                .semantics {
                    if (showStartSymbol || elapsed != null) contentDescription = title else liveRegion = LiveRegionMode.Polite
                },
        )
        CompositionLocalProvider(LocalContentColor provides content) {
            Column(
                Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
            ) {
                when {
                    showStartSymbol -> Canvas(Modifier.size(width = 35.dp, height = 41.dp)) {
                        val triangle = Path().apply {
                            moveTo(0f, 0f); lineTo(size.width, size.height / 2f); lineTo(0f, size.height); close()
                        }
                        drawPath(triangle, AppPalette.Peach)
                    }
                    elapsed != null -> {
                        Box(Modifier.size(47.dp).background(AppPalette.Coral))
                        Text(elapsed, fontSize = 16.sp, lineHeight = 20.sp, fontFamily = DisplayFont)
                    }
                    else -> Text(title, fontSize = 26.sp, lineHeight = 32.sp)
                }
                hint?.let { Text(it, fontSize = 13.sp, lineHeight = 16.sp) }
            }
        }
    }
}

@Composable
private fun RecordingScreen(
    state: SessionUiState,
    onStop: () -> Unit,
    onSelectSelfSpeaker: (String) -> Unit = {},
) {
    var confirmStop by rememberSaveable { mutableStateOf(false) }
    var showSelfSpeakerSheet by rememberSaveable { mutableStateOf(false) }
    val canStop = state.phase != Phase.Finishing
    val elapsed = recordingTime(state.recordingStartedAtMillis)
    val phaseText = when (state.phase) {
        Phase.Connecting -> "接続中"
        Phase.Finishing -> "集計中"
        else -> "会話中"
    }
    val selectableSpeakers = state.result?.speakers.orEmpty()
        .filter { !it.key.isNullOrEmpty() && it.key != "UU" }
        .sortedBy { it.id }

    BackHandler { if (canStop) confirmStop = true }

    if (!canStop) {
        LoadingScreen()
        return
    }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxSize().padding(top = RecordButtonTopPadding),
        ) {
            ConversationButton(
                title = phaseText,
                hint = null,
                onClick = { confirmStop = true },
                enabled = canStop,
                active = true,
                elapsed = if (state.phase == Phase.Recording) elapsed ?: "0:00" else null,
                modifier = Modifier.align(Alignment.CenterHorizontally)
                    .padding(horizontal = 24.dp).widthIn(max = RecordButtonMaxWidth),
            )
            Column(
                Modifier.weight(1f).fillMaxWidth().persistentVerticalScroll(rememberScrollState(), endInset = 19.dp)
                    .padding(horizontal = 39.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                SpeechBalance(state.result?.speakers.orEmpty())
                state.error?.let { Notice(it, urgent = true) }
                TranscriptPanel(
                    state.result,
                    onSelectSelfSpeakerClick = if (selectableSpeakers.isNotEmpty()) {
                        { showSelfSpeakerSheet = true }
                    } else {
                        null
                    },
                )
                ConversationFeedback(state.liveFeedback, waiting = true)
            }
        }
    }

    if (showSelfSpeakerSheet && selectableSpeakers.isNotEmpty()) {
        SelfSpeakerSheet(
            speakers = selectableSpeakers,
            segments = state.result?.segments.orEmpty(),
            onSelect = { key ->
                showSelfSpeakerSheet = false
                onSelectSelfSpeaker(key)
            },
            onDismiss = { showSelfSpeakerSheet = false },
        )
    }

    if (confirmStop && canStop) {
        EndConversationSheet(
            onContinue = { confirmStop = false },
            onFinish = {
                confirmStop = false
                onStop()
            },
        )
    }
}

// Figma 読み込み画面（398:1046）。録音終了後の集計中は青灰色の全面に文言だけを出す。
@Composable
private fun LoadingScreen() {
    Box(
        Modifier.fillMaxSize().background(AppPalette.Loading).semantics { liveRegion = LiveRegionMode.Polite },
        contentAlignment = Alignment.Center,
    ) {
        Text("集計中", color = AppPalette.Cream, fontSize = 26.sp, lineHeight = 32.sp, fontFamily = DisplayFont)
    }
}

// Figma 起動画面（325:668）。コーラル地にロゴを出し、0.3 秒のフェードでホームへ移る。
@Composable
internal fun LaunchScreen(modifier: Modifier = Modifier) {
    Box(modifier.fillMaxSize().background(AppPalette.Coral), contentAlignment = Alignment.Center) {
        Image(
            painterResource(R.drawable.app_logo),
            contentDescription = "muuun",
            modifier = Modifier.padding(horizontal = 28.dp).fillMaxWidth().aspectRatio(3f),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EndConversationSheet(onContinue: () -> Unit, onFinish: () -> Unit) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var closing by remember { mutableStateOf(false) }
    val sheetHeight = LocalConfiguration.current.screenHeightDp.dp * 0.625f
    val buttonShape = RoundedCornerShape(75.dp)

    fun close(action: () -> Unit) {
        if (closing) return
        closing = true
        scope.launch {
            sheetState.hide()
            action()
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!closing) onContinue() },
        sheetState = sheetState,
        shape = EndingSheetShape,
        containerColor = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        scrimColor = Color.Black.copy(alpha = 0.25f),
        dragHandle = null,
    ) {
        Column(
            Modifier.fillMaxWidth().heightIn(min = sheetHeight)
                .persistentVerticalScroll(rememberScrollState(), thumbColor = AppPalette.Cream.copy(alpha = 0.60f))
                .padding(start = 16.dp, end = 16.dp, top = 56.dp, bottom = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(
                "録音を終了しますか？",
                fontSize = 32.sp,
                lineHeight = 40.sp,
                fontFamily = DisplayFont,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(124.dp))
            Button(
                onClick = { close(onFinish) },
                enabled = !closing,
                modifier = Modifier.widthIn(min = 236.dp).heightIn(min = 52.dp),
                shape = buttonShape,
                elevation = ButtonDefaults.buttonElevation(defaultElevation = 4.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = AppPalette.Cream,
                    contentColor = AppPalette.Navy,
                ),
            ) { Text("終了する", fontSize = 19.sp, fontFamily = DisplayFont) }

            Spacer(Modifier.height(26.dp))
            Surface(
                onClick = { close(onContinue) },
                enabled = !closing,
                modifier = Modifier.widthIn(min = 140.dp),
                shape = buttonShape,
                color = AppPalette.Navy,
                contentColor = AppPalette.Cream,
                border = BorderStroke(1.dp, AppPalette.Cream),
            ) {
                Box(
                    Modifier.heightIn(min = 31.dp).padding(horizontal = 12.dp),
                    contentAlignment = Alignment.Center,
                ) { Text("続ける", fontSize = 13.sp, fontFamily = DisplayFont) }
            }
        }
    }
}

// Figma 設定画面（267:339）。声の登録と通知の種類ごとのオン・オフ。下部の空欄は今後の設定項目の枠。
@Composable
private fun SettingsScreen(
    voiceRegistered: Boolean,
    settings: NotificationSettings,
    onBack: () -> Unit,
    onVoiceRegistration: () -> Unit,
    onSettingsChange: (NotificationSettings) -> Unit,
    serverUrl: String? = null,
    onServerUrlChange: (String) -> String? = { null },
    voiceClipCount: Int = if (voiceRegistered) 1 else 0,
) {
    var editingServerUrl by rememberSaveable { mutableStateOf(false) }
    if (editingServerUrl && serverUrl != null) {
        ServerUrlDialog(serverUrl, onServerUrlChange, onDismiss = { editingServerUrl = false })
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(Modifier.widthIn(max = 520.dp).fillMaxSize().padding(top = 38.dp)) {
            ConversationHeader("設定", onBack, Modifier.padding(horizontal = 39.dp))
            Column(
                Modifier.fillMaxWidth().weight(1f).persistentVerticalScroll(rememberScrollState(), endInset = 19.dp)
                    .padding(horizontal = 39.dp),
            ) {
                Spacer(Modifier.height(42.dp))
                SettingsCard(onClick = onVoiceRegistration) {
                    Row(
                        Modifier.fillMaxSize().padding(start = 46.dp, end = 26.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("声の登録", Modifier.weight(1f), fontSize = 19.sp, fontFamily = DisplayFont)
                        Text(
                            if (voiceRegistered) "登録済み（${voiceClipCount}件）" else "未登録",
                            color = if (voiceRegistered) AppPalette.Navy.copy(alpha = 0.6f) else AppPalette.Coral,
                            fontSize = 13.sp,
                            fontFamily = LabelFont,
                        )
                    }
                }
                Spacer(Modifier.height(30.dp))
                NotificationSettingsCard(settings, onSettingsChange)
                Spacer(Modifier.height(29.dp))
                if (serverUrl != null) {
                    ServerUrlCard(serverUrl, onClick = { editingServerUrl = true })
                } else {
                    SettingsCard {}
                }
                Spacer(Modifier.height(11.dp))
                DemoModeCard(settings.demoMode) { onSettingsChange(settings.copy(demoMode = it)) }
                Spacer(Modifier.height(11.dp))
                SettingsCard {}
                Spacer(Modifier.height(24.dp))
            }
        }
    }
}

// 発表デモ用。オンにすると、自分の声かどうかを問わず全員の発言に通知する（次の録音から有効）。
@Composable
private fun DemoModeCard(checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    SettingsCard {
        Row(Modifier.fillMaxSize().padding(start = 46.dp, end = 35.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("デモモード", fontSize = 19.sp, fontFamily = DisplayFont)
                Text("全員の声に通知（次の録音から）", fontSize = 12.sp, fontFamily = LabelFont, color = AppPalette.Navy.copy(alpha = 0.6f))
            }
            Box(Modifier.toggleable(value = checked, role = Role.Switch, onValueChange = onCheckedChange)) { SettingsSwitch(checked) }
        }
    }
}

// debug ビルド専用。接続先（ローカルサーバーやトンネルの URL）を表示・変更する。
@Composable
private fun ServerUrlCard(serverUrl: String, onClick: () -> Unit) {
    SettingsCard(onClick = onClick) {
        Column(
            Modifier.fillMaxSize().padding(start = 46.dp, end = 26.dp),
            verticalArrangement = Arrangement.Center,
        ) {
            Text("接続先", fontSize = 19.sp, fontFamily = DisplayFont)
            Text(
                serverUrl,
                color = AppPalette.Navy.copy(alpha = 0.6f),
                fontSize = 13.sp,
                fontFamily = LabelFont,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ServerUrlDialog(serverUrl: String, onSave: (String) -> String?, onDismiss: () -> Unit) {
    var input by rememberSaveable { mutableStateOf(serverUrl) }
    var error by rememberSaveable { mutableStateOf<String?>(null) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("接続先") },
        text = {
            Column {
                OutlinedTextField(
                    value = input,
                    onValueChange = { input = it; error = null },
                    singleLine = true,
                    isError = error != null,
                    placeholder = { Text("http://127.0.0.1:8765") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    error ?: "空欄で保存すると既定（${DEFAULT_SERVER_URL}）に戻ります。",
                    color = if (error != null) MaterialTheme.colorScheme.error else Color.Unspecified,
                    fontSize = 13.sp,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = {
                error = onSave(input)
                if (error == null) onDismiss()
            }) { Text("保存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("キャンセル") } },
    )
}

@Composable
private fun SettingsCard(
    modifier: Modifier = Modifier,
    height: Dp? = 88.dp,
    onClick: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    val cardModifier = modifier.fillMaxWidth().let { if (height != null) it.height(height) else it }
    val border = BorderStroke(1.dp, AppPalette.Coral)
    if (onClick != null) {
        Surface(onClick, cardModifier, shape = PanelShape, color = AppPalette.Cream, contentColor = AppPalette.Navy, border = border) {
            content()
        }
    } else {
        Surface(cardModifier, shape = PanelShape, color = AppPalette.Cream, contentColor = AppPalette.Navy, border = border) {
            content()
        }
    }
}

// Figma 通知（274:455）。全体をオフにすると各項目は 40% の不透明度でオフ表示になる。
@Composable
private fun NotificationSettingsCard(settings: NotificationSettings, onChange: (NotificationSettings) -> Unit) {
    SettingsCard(height = null) {
        Column(Modifier.fillMaxWidth().padding(top = 25.dp, bottom = 20.dp)) {
            SettingRow(
                label = "通知",
                checked = settings.enabled,
                onCheckedChange = { onChange(settings.copy(enabled = it)) },
                labelStart = 46.dp,
            )
            Spacer(Modifier.height(11.dp))
            Box(Modifier.padding(start = 36.dp, end = 35.dp).fillMaxWidth().height(1.dp).background(AppPalette.Coral))
            Spacer(Modifier.height(8.dp))
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                FeedbackCategory.entries.forEach { group ->
                    SettingRow(
                        label = group.label,
                        checked = settings.enabled && settings.isOn(group),
                        onCheckedChange = { onChange(settings.with(group, it)) },
                        labelStart = 65.dp,
                        enabled = settings.enabled,
                    )
                    if (group.subcategories.isNotEmpty()) {
                        var expanded by rememberSaveable(group.name) { mutableStateOf(false) }
                        val categoryActive = settings.enabled && settings.isOn(group)
                        val enabledCount = group.subcategories.count { settings.isOn(group, it) }
                        val summary = if (categoryActive) {
                            "サブジャンル（$enabledCount/${group.subcategories.size}）"
                        } else {
                            "サブジャンル（オフ）"
                        }
                        SubcategoryToggleRow(
                            summary = summary,
                            expanded = expanded,
                            active = categoryActive,
                            onToggle = { expanded = !expanded },
                        )
                        AnimatedVisibility(
                            visible = expanded,
                            enter = expandVertically() + fadeIn(),
                            exit = shrinkVertically() + fadeOut(),
                        ) {
                            Column(
                                Modifier.padding(top = 2.dp, bottom = 6.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                group.subcategories.forEach { sub ->
                                    SubcategorySettingRow(
                                        label = sub,
                                        checked = categoryActive && settings.isOn(group, sub),
                                        enabled = categoryActive,
                                        onCheckedChange = { onChange(settings.with(group, sub, it)) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SubcategoryToggleRow(
    summary: String,
    expanded: Boolean,
    active: Boolean,
    onToggle: () -> Unit,
) {
    val chevronRotation by animateFloatAsState(
        targetValue = if (expanded) 90f else 0f,
        animationSpec = tween(durationMillis = 180),
        label = "subcategoryChevron",
    )
    val tint = AppPalette.Navy.copy(alpha = 0.7f)
    Row(
        Modifier.fillMaxWidth().heightIn(min = 28.dp)
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(start = 72.dp, end = 35.dp, top = 2.dp, bottom = 4.dp)
            .alpha(if (active) 1f else 0.4f),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Canvas(Modifier.size(10.dp).rotate(chevronRotation)) {
            val path = Path().apply {
                moveTo(size.width * 0.3f, size.height * 0.15f)
                lineTo(size.width * 0.75f, size.height * 0.5f)
                lineTo(size.width * 0.3f, size.height * 0.85f)
            }
            drawPath(
                path = path,
                color = tint,
                style = Stroke(width = 1.6.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
        }
        Spacer(Modifier.width(8.dp))
        Text(summary, color = tint, fontSize = 13.sp, fontFamily = LabelFont)
    }
}

@Composable
private fun SubcategorySettingRow(
    label: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 36.dp)
            .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange)
            .padding(start = 72.dp, end = 35.dp, top = 2.dp, bottom = 2.dp)
            .alpha(if (enabled) 1f else 0.4f),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            Modifier.weight(1f).padding(end = 8.dp),
            fontSize = 14.sp,
            lineHeight = 18.sp,
            fontFamily = LabelFont,
        )
        SettingsSwitch(checked, width = 56.dp, height = 28.dp, trackHeight = 20.dp)
    }
}

@Composable
private fun SettingRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    labelStart: Dp,
    enabled: Boolean = true,
) {
    Row(
        Modifier.fillMaxWidth().height(40.dp)
            .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onCheckedChange)
            .padding(start = labelStart, end = 35.dp)
            .alpha(if (enabled) 1f else 0.4f),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), fontSize = 19.sp, fontFamily = DisplayFont)
        SettingsSwitch(checked)
    }
}

// Figma スイッチ（274:411）。On は Coral の溝に Wine のつまみ、Off は灰色の溝に白いつまみ。
@Composable
private fun SettingsSwitch(
    checked: Boolean,
    width: Dp = 80.dp,
    height: Dp = 40.dp,
    trackHeight: Dp = 28.dp,
) {
    val position by animateFloatAsState(
        targetValue = if (checked) 1f else 0f,
        animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMedium),
        label = "switchHandle",
    )
    val track by animateColorAsState(if (checked) AppPalette.Coral else SwitchOffTrack, label = "switchTrack")
    val handle by animateColorAsState(if (checked) AppPalette.Wine else Color.White, label = "switchHandleColor")
    val travel = width - height
    Box(Modifier.size(width = width, height = height)) {
        Box(
            Modifier.align(Alignment.Center).fillMaxWidth().height(trackHeight)
                .background(track, RoundedCornerShape(height)),
        )
        Box(
            Modifier.offset { IntOffset((travel.toPx() * position).roundToInt(), 0) }
                .size(height).shadow(2.dp, CircleShape).background(handle, CircleShape),
        )
    }
}

// Figma 音声登録ボトムアップ（284:603）。マイクを押すと録音し、読み終えて再度押すか最大30秒で登録する。
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VoiceRegistrationSheet(
    state: SessionUiState,
    onRecord: () -> Unit,
    onAppendVoice: () -> Unit,
    onDelete: () -> Unit,
    onStop: () -> Unit,
    onDismiss: () -> Unit,
) {
    var confirmDelete by rememberSaveable { mutableStateOf(false) }
    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("登録した声を削除しますか？") },
            text = { Text("削除すると、会話を始める前に声の登録が必要になります。") },
            confirmButton = {
                TextButton(onClick = { confirmDelete = false; onDelete() }) { Text("削除する") }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("キャンセル") } },
        )
    }
    val enrolling = state.enrolling && state.phase.busy
    val busy by rememberUpdatedState(state.phase.busy)
    val sheetState = rememberModalBottomSheetState(
        skipPartiallyExpanded = true,
        confirmValueChange = { it != SheetValue.Hidden || !busy },
    )
    var started by rememberSaveable { mutableStateOf(false) }
    val clipCount = if (state.voiceRegistered) maxOf(1, state.voiceClipCount) else 0
    LaunchedEffect(enrolling, state.phase, clipCount) {
        if (enrolling) {
            started = true
        } else if (started && state.enrolling && state.phase == Phase.Complete && clipCount >= 2) {
            // 2回目以降の追加登録まで完了したらシートを閉じる。1回目は続けて2回目の追加登録を案内する。
            sheetState.hide()
            onDismiss()
        }
    }
    val sheetHeight = LocalConfiguration.current.screenHeightDp.dp * 0.625f
    val recording = enrolling && state.phase == Phase.Recording
    val elapsed = recordingTime(state.recordingStartedAtMillis.takeIf { recording })
    val prompt = EnrollmentPrompts[minOf(clipCount, EnrollmentPrompts.lastIndex)]
    val status = when {
        enrolling && state.phase == Phase.Connecting -> "接続中…"
        recording -> "録音中 ${elapsed ?: "0:00"}　読み終えたらマイクを押してください。"
        enrolling -> "登録中…"
        started && state.enrolling && state.phase == Phase.Failed -> state.error ?: "登録できませんでした。もう一度お試しください。"
        started && state.enrolling && state.phase == Phase.Complete && clipCount == 1 ->
            "1回目の声を登録しました。スマホを少し離して2回目を追加すると、似た声との判別精度が上がります。"
        !state.voiceRegistered -> "会話を始めるには、自分の声の登録が必要です。"
        else -> "登録済み（${clipCount}件）です。マイクを押すと別の環境・話し方を追加登録できます。"
    }

    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = sheetState,
        shape = EndingSheetShape,
        containerColor = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        scrimColor = Color.Black.copy(alpha = 0.25f),
        dragHandle = {
            Box(
                Modifier.padding(top = 12.dp).size(width = 140.dp, height = 6.dp)
                    .background(AppPalette.Cream.copy(alpha = 0.4f), RoundedCornerShape(75.dp)),
            )
        },
    ) {
        Column(
            Modifier.fillMaxWidth().height(sheetHeight - 18.dp)
                .padding(start = 50.dp, end = 50.dp, top = 37.dp, bottom = 10.dp),
        ) {
            Text(prompt.title, fontSize = 20.sp, lineHeight = 25.sp, fontFamily = DisplayFont)
            Spacer(Modifier.height(12.dp))
            Column(
                Modifier.weight(1f).fillMaxWidth().persistentVerticalScroll(
                    rememberScrollState(), endInset = 0.dp, thumbColor = AppPalette.Cream.copy(alpha = 0.60f),
                ).padding(horizontal = 7.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    prompt.guidance,
                    color = AppPalette.Cream.copy(alpha = 0.8f),
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    fontFamily = LabelFont,
                )
                Text(prompt.script, fontSize = 16.sp, lineHeight = 22.sp, fontFamily = LabelFont)
                Text(
                    status,
                    Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    color = AppPalette.Peach,
                    fontSize = 13.sp,
                    lineHeight = 18.sp,
                    fontFamily = LabelFont,
                )
            }
            val canTap = !enrolling || recording
            Image(
                painterResource(if (enrolling) R.drawable.voice_mic_active else R.drawable.voice_mic_idle),
                contentDescription = if (recording) "録音を終了して登録" else if (state.voiceRegistered) "追加の声を録音開始" else "録音開始",
                modifier = Modifier.align(Alignment.CenterHorizontally)
                    .offset(y = if (enrolling) 10.dp else 0.dp)
                    .size(88.dp).clip(CircleShape)
                    .clickable(enabled = canTap, role = Role.Button) {
                        when {
                            recording -> onStop()
                            state.voiceRegistered -> onAppendVoice()
                            else -> onRecord()
                        }
                    },
            )
            if (state.voiceRegistered && !enrolling) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        TextButton(onClick = onRecord) {
                            Text("最初から登録し直す", color = AppPalette.Cream.copy(alpha = 0.8f), fontSize = 12.sp, fontFamily = LabelFont)
                        }
                        TextButton(onClick = { confirmDelete = true }) {
                            Text("削除", color = AppPalette.Coral, fontSize = 12.sp, fontFamily = LabelFont)
                        }
                    }
                    TextButton(onClick = onDismiss) {
                        Text("完了", color = AppPalette.Peach, fontSize = 13.sp, fontFamily = DisplayFont)
                    }
                }
            }
        }
    }
}

private data class EnrollmentPrompt(
    val title: String,
    val guidance: String,
    val script: String,
)

internal const val EnrollmentScript =
    "「えーっと、昨日友達と話してたんだけどさ、最近ちょっと気になっているお店があるんだよね。" +
        "コーヒーも美味しいらしいし、今度よかったら一緒に行ってみない？ あ、そういえば週末って何か予定入ってる？ もし空いてたら教えてね。」"

private val EnrollmentPrompts = listOf(
    EnrollmentPrompt(
        title = "マイクボタンを押して次の文章を声に出して読んでください",
        guidance = "1回目: 普段会話するときと同じ距離・話し方で読んでください。",
        script = EnrollmentScript,
    ),
    EnrollmentPrompt(
        title = "2回目の声を追加すると判別精度が上がります",
        guidance = "2回目: スマホを机に置くなど、少し離した状態で話すと似た声と区別しやすくなります。",
        script = "「なるほどね、たしかにそれは面白そうかも。個人的にはもう少し落ち着いた感じの方が好きなんだけど、" +
            "みんなはどう思う？ うんうん、わかるよ。じゃあとりあえず行ってみてから決めようか。楽しみだなあ。」",
    ),
    EnrollmentPrompt(
        title = "別の話し方でさらに精度を高められます",
        guidance = "3回目以降: 少し早口や落ち着いた声など、別のトーンで追加するとさらに安定します。",
        script = "「あー、それ前に聞いたことある気がするな。名前なんだっけ、えーと、すぐ出てこないや。" +
            "まあいいや、あとで調べておくよ。それよりさ、最近ハマってることとか何かある？ おすすめあったら聞いてみたいな。」",
    ),
)

@Composable
internal fun SpeechBalance(
    speakers: List<Speaker>,
    reviewing: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val hasSpeech = speakers.any { it.share > 0 }
    val selfShare = (speakers.firstOrNull { it.id == 0 }?.share ?: 0.0).coerceIn(0.0, 1.0)
    // 相手が複数いる場合は、相手側の帯を話者ごとに区切って色を変える。数値は本人と相手の合計のみ表示する。
    val others = speakers.filter { it.id != 0 && it.share > 0 }.sortedBy { it.id }
    val otherShare = others.sumOf { it.share }.coerceIn(0.0, 1.0)
    val balanceDescription = buildList {
        add("あなた ${percent(selfShare)}")
        if (others.size > 1) others.forEach { add("${speakerName(it.id)} ${percent(it.share)}") } else add("相手 ${percent(otherShare)}")
    }.joinToString("、", prefix = "発話割合 ")
    val barHeight = if (reviewing) 26.dp else 30.dp
    // Figma: 0.1 秒後に Ease out 0.4 秒で伸び、Bouncy に最終値へ戻る。以降の更新はバウンスで追従する。
    val fill = remember { Animatable(0f) }
    LaunchedEffect(hasSpeech, selfShare) {
        if (!hasSpeech) return@LaunchedEffect
        val target = selfShare.toFloat()
        if (fill.value == 0f && target > 0f) {
            delay(100)
            fill.animateTo((target * 1.15f).coerceAtMost(1f), tween(400, easing = LinearOutSlowInEasing))
        }
        fill.animateTo(target, spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMediumLow))
    }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (reviewing) {
            Text("会話比率", style = MaterialTheme.typography.titleMedium, fontFamily = DisplayFont)
        }
        if (hasSpeech) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("あなた  ${percent(selfShare)}", color = AppPalette.Coral, fontFamily = DisplayFont)
                Text("${percent(otherShare)}  相手", color = AppPalette.Navy, fontFamily = DisplayFont)
            }
            Canvas(
                Modifier.fillMaxWidth().height(barHeight).clip(PanelShape)
                    .border(1.dp, AppPalette.Coral, PanelShape)
                    .semantics { contentDescription = balanceDescription },
            ) {
                drawRect(AppPalette.Peach)
                val divider = size.width * fill.value.coerceIn(0f, 1f)
                var segmentStart = divider
                others.forEachIndexed { index, speaker ->
                    val width = if (otherShare > 0) (size.width - divider) * (speaker.share / otherShare).toFloat() else 0f
                    if (index % 2 == 1) {
                        drawRect(OtherSpeakerAlternate, topLeft = Offset(segmentStart, 0f), size = Size(width, size.height))
                    }
                    if (index > 0) {
                        drawLine(
                            AppPalette.Cream, Offset(segmentStart, 0f), Offset(segmentStart, size.height),
                            strokeWidth = 2.dp.toPx(),
                        )
                    }
                    segmentStart += width
                }
                val wave = min(4.dp.toPx(), min(divider, size.width - divider))
                drawPath(
                    Path().apply {
                        moveTo(0f, 0f)
                        lineTo(divider, 0f)
                        cubicTo(divider + wave, size.height / 3f, divider - wave, size.height * 2f / 3f, divider, size.height)
                        lineTo(0f, size.height)
                        close()
                    },
                    AppPalette.Coral,
                )
            }
        } else {
            Image(
                painterResource(R.drawable.speech_balance_empty),
                contentDescription = "発話割合",
                modifier = Modifier.fillMaxWidth().height(barHeight),
                contentScale = ContentScale.FillBounds,
            )
            Text("集計できる発話がまだありません。", style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun TranscriptPanel(
    result: SessionResult?,
    live: Boolean = true,
    onSelectSelfSpeakerClick: (() -> Unit)? = null,
) {
    val partial = result?.partialTranscript?.takeIf { live }
    val transcript = remember(result?.segments, partial, result?.partialSpeaker, result?.partialContinues, result?.partialIsSelf) {
        transcriptLines(result, includePartial = live).joinToString("\n")
    }
    if (!live && transcript.isEmpty()) return

    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "文字起こし",
                Modifier.padding(start = 8.dp),
                fontFamily = DisplayFont,
                fontSize = 16.sp,
                lineHeight = 19.sp,
            )
            if (live && onSelectSelfSpeakerClick != null) {
                TextButton(
                    onClick = onSelectSelfSpeakerClick,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                ) {
                    Text(
                        "自分の声を選択",
                        color = AppPalette.Coral,
                        fontSize = 13.sp,
                        fontFamily = DisplayFont,
                    )
                }
            }
        }
        if (!live) {
            Text(
                transcript,
                Modifier.padding(start = 8.dp, end = 8.dp, top = 6.dp),
                fontFamily = LabelFont,
                fontSize = 16.sp,
                lineHeight = 22.sp,
            )
            return@Column
        }
        Surface(
            modifier = Modifier.fillMaxWidth().height(129.dp).testTag("liveTranscript"),
            shape = PanelShape,
            color = AppPalette.Cream,
            contentColor = AppPalette.Navy,
            border = BorderStroke(1.dp, AppPalette.Peach),
        ) {
            val scroll = rememberScrollState()
            Box(Modifier.padding(vertical = 13.dp)) {
                Column(
                    Modifier.fillMaxSize().persistentVerticalScroll(
                        scroll, endInset = 6.dp, thumbWidth = 6.dp, reverseScrolling = true,
                    ).padding(horizontal = 18.dp),
                ) {
                    Text(
                        transcript.ifEmpty { "文字起こしを待っています。" },
                        fontFamily = LabelFont,
                        fontSize = 16.sp,
                        lineHeight = 22.sp,
                    )
                }
            }
        }
    }
}

/**
 * 確定済みの発言を「話者：本文」の行にし、暫定の発言を続ける。
 * 暫定は話者が確定していれば同じラベルを付け、確定済みの行の続きなら同じ行へ足す。
 * 話者が未確定の間は「…」を付ける。
 */
internal fun transcriptLines(result: SessionResult?, includePartial: Boolean = true): List<String> {
    if (result == null) return emptyList()
    val segments = result.segments
    val lines = segments.map { "${speakerName(it.speaker)}：${it.text}" }.toMutableList()
    val partial = result.partialTranscript?.takeIf { includePartial && it.isNotEmpty() } ?: return lines
    val speaker = result.partialSpeaker ?: if (result.partialIsSelf) 0 else null
    val last = segments.lastOrNull()
    if (result.partialContinues && last != null && (speaker == null || speaker == last.speaker)) {
        lines[lines.lastIndex] = lines.last() + partial
    } else {
        lines += "${speaker?.let(::speakerName) ?: "…"}：$partial"
    }
    return lines
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SelfSpeakerSheet(
    speakers: List<Speaker>,
    segments: List<TranscriptSegment>,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        shape = EndingSheetShape,
        containerColor = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        scrimColor = Color.Black.copy(alpha = 0.25f),
        dragHandle = {
            Box(
                Modifier.padding(top = 12.dp).size(width = 140.dp, height = 6.dp)
                    .background(AppPalette.Cream.copy(alpha = 0.4f), RoundedCornerShape(75.dp)),
            )
        },
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 28.dp, vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("自分の声を選択", fontSize = 20.sp, lineHeight = 25.sp, fontFamily = DisplayFont)
            Text(
                "自分の発言に割り振られている話者を選ぶと、発話割合と以降の判定に反映されます。",
                color = AppPalette.Cream.copy(alpha = 0.8f),
                fontSize = 13.sp,
                lineHeight = 18.sp,
                fontFamily = LabelFont,
            )
            Column(
                Modifier.fillMaxWidth().heightIn(max = 320.dp).persistentVerticalScroll(
                    rememberScrollState(), endInset = 0.dp, thumbColor = AppPalette.Cream.copy(alpha = 0.60f),
                ),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                speakers.forEach { speaker ->
                    val key = speaker.key ?: return@forEach
                    val preview = segments.asSequence()
                        .filter { it.speaker == speaker.id }
                        .toList()
                        .takeLast(2)
                        .joinToString("\n") { it.text }
                        .ifEmpty { "（発話テキストなし）" }
                    val isCurrentSelf = speaker.id == 0
                    Surface(
                        onClick = { onSelect(key) },
                        modifier = Modifier.fillMaxWidth(),
                        shape = PanelShape,
                        color = if (isCurrentSelf) AppPalette.Coral.copy(alpha = 0.2f) else Color.White.copy(alpha = 0.08f),
                        contentColor = AppPalette.Cream,
                        border = BorderStroke(1.dp, if (isCurrentSelf) AppPalette.Peach else AppPalette.Cream.copy(alpha = 0.25f)),
                    ) {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    "${speakerName(speaker.id)}  (${percent(speaker.share)})",
                                    fontSize = 16.sp,
                                    fontFamily = DisplayFont,
                                )
                                if (isCurrentSelf) {
                                    Text(
                                        "現在の自分",
                                        color = AppPalette.Peach,
                                        fontSize = 12.sp,
                                        fontFamily = DisplayFont,
                                    )
                                }
                            }
                            Text(
                                preview,
                                color = AppPalette.Cream.copy(alpha = 0.85f),
                                fontSize = 13.sp,
                                lineHeight = 18.sp,
                                fontFamily = LabelFont,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDismiss) {
                    Text("閉じる", color = AppPalette.Peach, fontSize = 13.sp, fontFamily = DisplayFont)
                }
            }
        }
    }
}

internal fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

@Composable
private fun ConversationFeedback(feedback: List<FeedbackItem>, waiting: Boolean) {
    Column {
        Text(
            if (waiting) "通知" else "通知一覧（全${feedback.size}件）",
            Modifier.padding(start = if (waiting) 8.dp else 19.dp),
            style = MaterialTheme.typography.titleMedium,
            fontFamily = DisplayFont,
        )
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (feedback.isEmpty()) {
                Text(if (waiting) "通知はまだありません。" else "通知はありません。")
            }
            // id のあるカードは、保留中から完成に変わっても同じ位置のまま置き換える
            feedback.asReversed().forEach { item -> key(item.id ?: item) { FeedbackCard(item) } }
        }
    }
}

internal fun feedbackCardIconRes(tone: FeedbackTone?): Int? = when (tone) {
    FeedbackTone.Alert -> R.drawable.ic_feedback_alert
    FeedbackTone.Info -> null
    FeedbackTone.Caution, null -> R.drawable.ic_feedback_warning
}

@Composable
internal fun FeedbackCard(item: FeedbackItem) {
    val category = item.category
    val alert = category?.isAlert == true
    val background = when (category?.tone) {
        FeedbackTone.Alert -> AppPalette.AlertYellow
        FeedbackTone.Info -> AppPalette.Navy
        else -> AppPalette.Cream
    }
    val foreground = when (category?.tone) {
        FeedbackTone.Alert -> Color.Black
        FeedbackTone.Info -> AppPalette.Cream
        else -> AppPalette.Navy
    }
    val outline = when (category?.tone) {
        FeedbackTone.Alert -> BorderStroke(3.dp, Color.Black)
        FeedbackTone.Info -> null
        else -> BorderStroke(1.dp, AppPalette.Wine)
    }
    val iconRes = feedbackCardIconRes(category?.tone)
    Surface(
        modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        shape = PanelShape,
        color = background,
        contentColor = foreground,
        border = outline,
        shadowElevation = 4.dp,
    ) {
        if (iconRes != null) {
            Column(
                Modifier.fillMaxWidth().padding(start = 14.dp, end = 20.dp, top = 6.dp, bottom = 12.dp),
            ) {
                Text(
                    item.heading,
                    Modifier.padding(start = 10.dp),
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    fontFamily = LabelFont,
                )
                Spacer(Modifier.height(2.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    val iconSize = if (alert) Modifier.size(width = 48.dp, height = 44.dp) else Modifier.size(45.dp)
                    val iconTag = if (alert) "feedbackIconAlert" else "feedbackIconWarning"
                    Box(Modifier.size(width = 48.dp, height = 45.dp), contentAlignment = Alignment.Center) {
                        Image(
                            painterResource(iconRes),
                            contentDescription = null,
                            modifier = iconSize.testTag(iconTag),
                        )
                    }
                    FeedbackCardBody(item, alert, Modifier.weight(1f))
                }
            }
        } else {
            Box(Modifier.padding(horizontal = 24.dp, vertical = 8.dp)) {
                Text(
                    item.heading,
                    Modifier.align(Alignment.TopStart),
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    fontFamily = LabelFont,
                )
                FeedbackCardBody(item, alert = false, Modifier.align(Alignment.CenterStart).padding(top = 16.dp))
            }
        }
    }
}

@Composable
private fun FeedbackCardBody(item: FeedbackItem, alert: Boolean, modifier: Modifier = Modifier) {
    // #112: 用語解説・回答候補は「対象：説明」、失言・敬語は「「発言」：説明」の形で示す。
    val target = item.targetLabel
    if (item.pending) {
        PendingFeedbackBody(target, modifier)
    } else {
        Text(
            buildAnnotatedString {
                if (target != null) {
                    withStyle(SpanStyle(fontSize = 19.sp)) { append(target) }
                    append(if (item.message.contains('\n')) "：\n" else "：")
                }
                append(item.message)
            },
            modifier = modifier,
            fontFamily = if (alert) FontFamily.Serif else DisplayFont,
            fontSize = if (target != null) 16.sp else 19.sp,
            lineHeight = 24.sp,
            fontWeight = if (alert) FontWeight.ExtraBold else FontWeight.Normal,
        )
    }
}

/** 本文の生成待ちのカード（#145）。対象は先に出し、本文の位置に明滅するスケルトンを置く。 */
@Composable
private fun PendingFeedbackBody(target: String?, modifier: Modifier) {
    val transition = rememberInfiniteTransition(label = "skeleton")
    val alpha by transition.animateFloat(
        initialValue = 0.2f,
        targetValue = 0.5f,
        animationSpec = infiniteRepeatable(tween(700), RepeatMode.Reverse),
        label = "skeletonAlpha",
    )
    val color = LocalContentColor.current
    Column(
        modifier.fillMaxWidth().semantics { contentDescription = "${target.orEmpty()}の説明を準備中" }.testTag("pendingFeedback"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (target != null) Text(target, fontFamily = DisplayFont, fontSize = 19.sp, lineHeight = 24.sp)
        listOf(0.9f, 0.6f).forEach { width ->
            Box(Modifier.fillMaxWidth(width).height(12.dp).clip(RoundedCornerShape(6.dp)).background(color.copy(alpha = alpha)))
        }
    }
}

@Composable
private fun Notice(message: String, urgent: Boolean, onClick: (() -> Unit)? = null) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = PanelShape,
        color = if (urgent) colors.errorContainer else colors.surface,
        contentColor = if (urgent) colors.onErrorContainer else colors.onSurface,
        border = if (urgent) null else BorderStroke(1.dp, AppPalette.Coral),
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite }
            .then(if (onClick != null) Modifier.clip(PanelShape).clickable(role = Role.Button, onClick = onClick) else Modifier),
    ) {
        Text(message, modifier = Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
    }
}

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

/** 相手が複数いるときに、隣り合う話者を見分けるための2色目。 */
private val OtherSpeakerAlternate = lerp(AppPalette.Peach, AppPalette.Cream, 0.5f)
private val SwitchOffTrack = Color(0xFF9E9E9E)

private const val BalanceWarningPrefix = "発話の偏り  ·  "

internal fun BalanceWarning.message() = BalanceWarningPrefix + detail()

internal fun BalanceWarning.detail() = "${speakerName(speaker)}が${percent(share)}を占めています。"
