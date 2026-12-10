package com.example.communicationassistant

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.communicationassistant.palette.AppPalette
import com.example.communicationassistant.palette.recordingTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.min
import kotlin.math.roundToInt

private val DisplayFont = FontFamily(Font(R.font.nikumaru))
private val LabelFont = FontFamily(Font(R.font.corporate_logo_medium, FontWeight.Medium))
private const val PressedScale = 0.95f
private val PanelShape = RoundedCornerShape(20.dp)
private val EndingSheetShape = RoundedCornerShape(topStart = 40.dp, topEnd = 40.dp)
private val ConversationDate = DateTimeFormatter.ofPattern("yyyy / MM / dd  HH:mm", Locale.ROOT)

private enum class ConversationPage { Home, Review, Recording }

private data class ReviewContent(val title: String, val result: SessionResult, val feedback: List<String>)

private const val PageTransitionMillis = 300

// Figma: 画面遷移は 0.3 秒の Ease in and out。一覧→振り返りは左へ、戻りは右へ、録音終了は下へ抜ける。
private fun pageTransition(from: ConversationPage, to: ConversationPage): ContentTransform {
    val offset = tween<IntOffset>(PageTransitionMillis, easing = FastOutSlowInEasing)
    val fade = tween<Float>(PageTransitionMillis, easing = FastOutSlowInEasing)
    return when {
        from == ConversationPage.Home && to == ConversationPage.Review ->
            slideInHorizontally(offset) { it } togetherWith slideOutHorizontally(offset) { -it }
        from == ConversationPage.Review && to == ConversationPage.Home ->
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
    deleteVoiceProfile: () -> Unit,
) {
    var selectedLogId by rememberSaveable { mutableStateOf<String?>(null) }
    var reviewedSessionId by rememberSaveable { mutableStateOf<String?>(null) }
    var showVoiceProfile by rememberSaveable { mutableStateOf(false) }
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

    Scaffold(containerColor = AppPalette.Cream, contentColor = AppPalette.Navy) { insets ->
        Box(Modifier.fillMaxSize().padding(insets)) {
            val screen = when {
                recording -> ConversationPage.Recording
                reviewResult != null -> ConversationPage.Review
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
                    ConversationPage.Recording -> RecordingScreen(state, onStop = stop)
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
                                .align(Alignment.TopCenter).padding(top = 38.dp),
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
                                onClick = { if (active) stop() else start(false) },
                                enabled = state.phase != Phase.Finishing,
                                active = active,
                                showStartSymbol = !active,
                                modifier = Modifier.padding(horizontal = 14.dp),
                            )
                            Column(
                                Modifier.fillMaxWidth().weight(1f).persistentVerticalScroll(homeScroll, endInset = 19.dp)
                                    .padding(horizontal = 39.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Spacer(Modifier.height(28.dp))
                                if (active && state.enrolling) {
                                    Text("静かな場所で一人で約20秒話してください。")
                                } else if (!active) {
                                    Text("過去の会話", fontSize = 19.sp, fontFamily = DisplayFont)
                                    if (error != null) Notice(error, urgent = true)
                                    if (state.enrolling && state.phase == Phase.Complete) {
                                        Notice("自分の声を登録しました", urgent = false)
                                    }
                                    if (state.history.isEmpty()) {
                                        Text("会話の記録はまだありません。", style = MaterialTheme.typography.bodyMedium)
                                    }
                                    state.history.forEach { log ->
                                        ConversationCard(
                                            title = log.startedAt.format(ConversationDate),
                                            onClick = { selectedLogId = log.result.id },
                                        )
                                    }
                                    TextButton(onClick = { showVoiceProfile = true }) { Text("自分の声") }
                                }
                                Spacer(Modifier.height(8.dp))
                            }
                        }
                    }
                }
            }
        }
    }

    if (showVoiceProfile) {
        AlertDialog(
            onDismissRequest = { showVoiceProfile = false },
            title = { Text("自分の声") },
            text = {
                Column(
                    Modifier.persistentVerticalScroll(rememberScrollState(), endInset = 0.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(if (state.voiceRegistered) "登録済み" else "未登録")
                    Text("静かな場所で、録音開始後に一人で約20秒話してください。")
                    OutlinedButton(onClick = {
                        showVoiceProfile = false
                        start(true)
                    }) {
                        Text(if (state.voiceRegistered) "自分の声を再登録" else "自分の声を登録")
                    }
                    if (state.voiceRegistered) {
                        TextButton(onClick = deleteVoiceProfile) { Text("登録を削除") }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { showVoiceProfile = false }) { Text("閉じる") } },
        )
    }
}

@Composable
private fun ConversationCard(
    title: String,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp),
        shape = PanelShape,
        color = AppPalette.Cream,
        contentColor = AppPalette.Navy,
        border = BorderStroke(1.dp, AppPalette.Coral),
        shadowElevation = 4.dp,
    ) {
        Box(Modifier.padding(horizontal = 26.dp, vertical = 12.dp), contentAlignment = Alignment.CenterStart) {
            Text(title, fontSize = 19.sp, lineHeight = 23.sp, fontFamily = DisplayFont)
        }
    }
}

@Composable
private fun HistoryDetailScreen(
    title: String,
    result: SessionResult,
    feedback: List<String>,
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
private fun ConversationButton(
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
    // Figma: 押下で 0.18 秒の Bouncy な縮小（Smart animate）
    val pressScale by animateFloatAsState(
        targetValue = if (pressed) PressedScale else 1f,
        animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMedium),
        label = "buttonPress",
    )
    val bounce = Modifier.graphicsLayer { scaleX = pressScale; scaleY = pressScale }

    if (showStartSymbol) {
        Image(
            painterResource(R.drawable.phone_start),
            contentDescription = title,
            modifier = modifier.then(bounce).fillMaxWidth().aspectRatio(384.4f / 138.4f)
                .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick),
        )
        return
    }

    Surface(
        onClick = onClick,
        enabled = enabled,
        interactionSource = interaction,
        color = if (active) AppPalette.Peach else AppPalette.Coral,
        contentColor = if (active) AppPalette.Navy else AppPalette.Cream,
        shape = RoundedCornerShape(75.dp),
        shadowElevation = 4.dp,
        modifier = modifier.then(bounce).fillMaxWidth().heightIn(min = 127.dp)
            .semantics {
                if (elapsed != null) contentDescription = title else liveRegion = LiveRegionMode.Polite
            },
    ) {
        Column(
            Modifier.padding(horizontal = 20.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        ) {
            if (elapsed != null) {
                Box(Modifier.size(50.dp).background(AppPalette.Coral))
                Text(elapsed, fontSize = 16.sp, lineHeight = 20.sp, fontFamily = DisplayFont)
            } else {
                Text(title, fontSize = 31.sp, lineHeight = 38.sp)
            }
            hint?.let { Text(it, fontSize = 13.sp, lineHeight = 16.sp) }
        }
    }
}

@Composable
private fun RecordingScreen(state: SessionUiState, onStop: () -> Unit) {
    var confirmStop by rememberSaveable { mutableStateOf(false) }
    val canStop = state.phase != Phase.Finishing
    val elapsed = recordingTime(state.recordingStartedAtMillis)
    val phaseText = when (state.phase) {
        Phase.Connecting -> "接続中"
        Phase.Finishing -> "集計中"
        else -> "会話中"
    }

    BackHandler { if (canStop) confirmStop = true }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxSize().padding(top = 38.dp),
        ) {
            ConversationButton(
                title = phaseText,
                hint = null,
                onClick = { confirmStop = true },
                enabled = canStop,
                active = true,
                elapsed = if (state.phase == Phase.Recording) elapsed ?: "0:00" else null,
                modifier = Modifier.padding(horizontal = 20.dp),
            )
            Column(
                Modifier.weight(1f).fillMaxWidth().persistentVerticalScroll(rememberScrollState(), endInset = 19.dp)
                    .padding(horizontal = 39.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                SpeechBalance(state.result?.speakers.orEmpty())
                TranscriptPanel(state.result)
                ConversationFeedback(state.feedback, waiting = true)
            }
        }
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
        sheetGesturesEnabled = false,
        shape = EndingSheetShape,
        containerColor = AppPalette.Navy,
        contentColor = AppPalette.Cream,
        scrimColor = Color.Black.copy(alpha = 0.25f),
        properties = ModalBottomSheetProperties(shouldDismissOnClickOutside = false),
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

@Composable
private fun SpeechBalance(
    speakers: List<Speaker>,
    reviewing: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val hasSpeech = speakers.any { it.share > 0 }
    val selfShare = (speakers.firstOrNull { it.id == 0 }?.share ?: 0.0).coerceIn(0.0, 1.0)
    val otherShare = speakers.filter { it.id != 0 }.sumOf { it.share }.coerceIn(0.0, 1.0)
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
                    .semantics { contentDescription = "発話割合" },
            ) {
                drawRect(AppPalette.Peach)
                val divider = size.width * fill.value.coerceIn(0f, 1f)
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
private fun TranscriptPanel(result: SessionResult?, live: Boolean = true) {
    val partial = result?.partialTranscript?.takeIf { live }
    val transcript = remember(result?.segments, partial, result?.partialIsSelf) {
        buildList {
            result?.segments?.forEach { segment -> add("${speakerName(segment.speaker)}：${segment.text}") }
            partial?.let {
                add(if (result?.partialIsSelf == true) "自分：$it" else it)
            }
        }.joinToString("\n")
    }
    if (!live && transcript.isEmpty()) return

    Column(Modifier.fillMaxWidth()) {
        Text(
            "文字起こし",
            Modifier.padding(start = 8.dp),
            fontFamily = DisplayFont,
            fontSize = 16.sp,
            lineHeight = 19.sp,
        )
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

internal fun speakerName(id: Int) = if (id == 0) "自分" else "話者$id"

@Composable
private fun ConversationFeedback(feedback: List<String>, waiting: Boolean) {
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
            feedback.asReversed().forEach { FeedbackCard(it) }
        }
    }
}

@Composable
private fun FeedbackCard(message: String) {
    val category = feedbackCategory(message)
    val background = when (category) {
        FeedbackCategory.Discrimination -> AppPalette.AlertYellow
        FeedbackCategory.Glossary -> AppPalette.Navy
        else -> AppPalette.Cream
    }
    val foreground = when (category) {
        FeedbackCategory.Discrimination -> Color.Black
        FeedbackCategory.Glossary -> AppPalette.Cream
        else -> AppPalette.Navy
    }
    val outline = when (category) {
        FeedbackCategory.Discrimination -> BorderStroke(3.dp, Color.Black)
        FeedbackCategory.Glossary -> null
        else -> BorderStroke(1.dp, AppPalette.Wine)
    }
    Surface(
        modifier = Modifier.fillMaxWidth().heightIn(min = 88.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        shape = PanelShape,
        color = background,
        contentColor = foreground,
        border = outline,
        shadowElevation = 4.dp,
    ) {
        Box(Modifier.padding(horizontal = 24.dp, vertical = 8.dp)) {
            Text(
                category?.label ?: DefaultFeedbackLabel,
                Modifier.align(Alignment.TopStart),
                fontSize = 12.sp,
                lineHeight = 16.sp,
                fontFamily = LabelFont,
            )
            Text(
                category?.body(message) ?: message,
                Modifier.align(Alignment.CenterStart).padding(top = 16.dp),
                fontFamily = if (category == FeedbackCategory.Discrimination) FontFamily.Serif else DisplayFont,
                fontSize = 19.sp,
                lineHeight = 24.sp,
                fontWeight = if (category == FeedbackCategory.Discrimination) FontWeight.ExtraBold else FontWeight.Normal,
            )
        }
    }
}

@Composable
private fun Notice(message: String, urgent: Boolean) {
    val colors = MaterialTheme.colorScheme
    Surface(
        shape = PanelShape,
        color = if (urgent) colors.errorContainer else colors.surface,
        contentColor = if (urgent) colors.onErrorContainer else colors.onSurface,
        border = if (urgent) null else BorderStroke(1.dp, AppPalette.Coral),
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Text(message, modifier = Modifier.padding(14.dp), style = MaterialTheme.typography.bodyLarge)
    }
}

private fun percent(value: Double) = "${(value * 100).roundToInt()}%"

private const val DefaultFeedbackLabel = "警告"
private const val BalanceWarningPrefix = "発話の偏り  ·  "

private fun labeled(vararg names: String) = names.flatMap { listOf("$it：", "$it:") }

internal enum class FeedbackCategory(val label: String, val prefixes: List<String>) {
    Discrimination("差別", labeled("差別", "差別発言", "問題発言", "重大警告")),
    Balance("警告・発話の偏り", listOf(BalanceWarningPrefix)),
    Glossary("用語解説", labeled("用語解説", "専門用語解説"));

    fun body(message: String): String {
        val prefix = prefixes.firstOrNull(message::startsWith) ?: return message
        return message.removePrefix(prefix).trim().ifEmpty { message }
    }
}

internal fun feedbackCategory(message: String) =
    FeedbackCategory.entries.firstOrNull { category -> category.prefixes.any(message::startsWith) }

internal fun BalanceWarning.message() = BalanceWarningPrefix + detail()

internal fun BalanceWarning.detail() = "${speakerName(speaker)}が${percent(share)}を占めています。"
