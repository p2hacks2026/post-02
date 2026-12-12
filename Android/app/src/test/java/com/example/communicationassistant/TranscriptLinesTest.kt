package com.example.communicationassistant

import org.junit.Assert.assertEquals
import org.junit.Test

class TranscriptLinesTest {
    private fun result(
        segments: List<TranscriptSegment>,
        partial: String?,
        speaker: Int? = null,
        continues: Boolean = false,
        isSelf: Boolean = false,
    ) = SessionResult(
        id = "id",
        status = "recording",
        receivedSeconds = 1.0,
        analyzedSeconds = 1.0,
        speakers = emptyList(),
        summary = null,
        feedback = null,
        warning = null,
        error = null,
        realtime = true,
        voiceProfile = null,
        segments = segments,
        partialTranscript = partial,
        partialIsSelf = isSelf,
        partialSpeaker = speaker,
        partialContinues = continues,
    )

    @Test
    fun appendsPartialToTheConfirmedLineOfTheSameSpeaker() {
        val lines = transcriptLines(result(listOf(TranscriptSegment(1, "こんにちは")), "皆さん", speaker = 1, continues = true))

        assertEquals(listOf("話者1：こんにちは皆さん"), lines)
    }

    @Test
    fun labelsPartialOfAnotherSpeakerOnANewLine() {
        val lines = transcriptLines(result(listOf(TranscriptSegment(1, "こんにちは。")), "はい", speaker = 0))

        assertEquals(listOf("話者1：こんにちは。", "自分：はい"), lines)
    }

    @Test
    fun marksPartialWithoutSpeakerAsPending() {
        val lines = transcriptLines(result(emptyList(), "認識中"))

        assertEquals(listOf("…：認識中"), lines)
    }

    @Test
    fun keepsOnlyConfirmedLinesWhenPartialIsHidden() {
        val lines = transcriptLines(result(listOf(TranscriptSegment(2, "確定")), "認識中", speaker = 2), includePartial = false)

        assertEquals(listOf("話者2：確定"), lines)
    }
}
