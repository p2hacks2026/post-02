package com.example.communicationassistant

import java.io.IOException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class AudioUploadTest {
    private fun result(receivedBytes: Long, status: String = "recording", error: String? = null) = SessionResult(
        id = "session-1",
        status = status,
        receivedSeconds = receivedBytes.toDouble() / PCM_BYTES_PER_SECOND,
        analyzedSeconds = 0.0,
        speakers = emptyList(),
        summary = null,
        feedback = null,
        warning = null,
        error = error,
        realtime = true,
        voiceProfile = null,
    )

    @Test
    fun coalescesQueuedChunksUpToOneSecondAndPreservesByteOrder() = runBlocking {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        val inputChunks = listOf(
            ByteArray(8_000) { 1 },
            ByteArray(8_000) { 2 },
            ByteArray(8_000) { 3 },
            ByteArray(8_000) { 4 },
            ByteArray(8_000) { 5 },
            ByteArray(24_000) { 6 },
            ByteArray(12_000) { 7 },
            ByteArray(4_000) { 8 },
        )
        inputChunks.forEach { pending.trySend(it) }
        pending.close()

        val sent = mutableListOf<Pair<Int, ByteArray>>()
        var totalReceived = 0L
        uploadAudioStream(
            pending = pending,
            sendChunk = { seq, pcm ->
                sent.add(seq to pcm)
                totalReceived += pcm.size
                result(totalReceived)
            },
            fetchStatus = { result(totalReceived) },
            onResult = {},
            retryDelayMs = 0,
        )

        // Expected batches within 32,000-byte limit:
        // seq 0: 8k + 8k + 8k + 8k = 32,000
        // seq 1: 8k + 24k = 32,000
        // seq 2: 12k + 4k = 16,000
        assertEquals(listOf(0, 1, 2), sent.map { it.first })
        assertEquals(listOf(32_000, 32_000, 16_000), sent.map { it.second.size })

        val expectedAll = inputChunks.fold(ByteArray(0)) { acc, next -> acc + next }
        val actualAll = sent.fold(ByteArray(0)) { acc, (_, next) -> acc + next }
        assertArrayEquals(expectedAll, actualAll)
    }

    @Test
    fun carriesOverChunkThatWouldExceedMaxChunkSize() = runBlocking {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        pending.trySend(ByteArray(20_000) { 1 })
        pending.trySend(ByteArray(20_000) { 2 })
        pending.trySend(ByteArray(8_000) { 3 })
        pending.close()

        val sizes = mutableListOf<Int>()
        var total = 0L
        uploadAudioStream(
            pending = pending,
            sendChunk = { _, pcm ->
                sizes.add(pcm.size)
                total += pcm.size
                result(total)
            },
            fetchStatus = { result(total) },
            onResult = {},
            retryDelayMs = 0,
        )

        // 20k sent alone (20k + 20k > 32k), then carried 20k merged with 8k = 28k
        assertEquals(listOf(20_000, 28_000), sizes)
    }

    @Test
    fun retriesTransientIoExceptionWithSameSequence() = runBlocking {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        pending.trySend(ByteArray(8_000) { 9 })
        pending.close()

        val attempts = mutableListOf<Int>()
        uploadAudioStream(
            pending = pending,
            sendChunk = { seq, pcm ->
                attempts.add(seq)
                if (attempts.size == 1) throw IOException("connection reset")
                result(pcm.size.toLong())
            },
            fetchStatus = { result(0) },
            onResult = {},
            retryDelayMs = 0,
        )

        assertEquals(listOf(0, 0), attempts)
    }

    @Test
    fun recoversWhenRetryGetsConflictBecauseFirstAttemptAlreadySucceeded() = runBlocking {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        pending.trySend(ByteArray(8_000) { 1 })
        pending.trySend(ByteArray(8_000) { 2 })
        pending.close()

        var serverBytes = 0L
        var calls = 0
        val received = mutableListOf<SessionResult>()
        uploadAudioStream(
            pending = pending,
            maxChunkBytes = 8_000,
            sendChunk = { seq, pcm ->
                calls++
                if (seq == 0 && calls == 1) {
                    // Server accepted chunk 0, but client lost the HTTP response.
                    serverBytes += pcm.size
                    throw IOException("unexpected EOF")
                }
                if (seq == 0 && calls == 2) {
                    throw HttpStatusException(409, "音声チャンクの順序が不正です。")
                }
                serverBytes += pcm.size
                result(serverBytes)
            },
            fetchStatus = { result(serverBytes) },
            onResult = { received.add(it) },
            retryDelayMs = 0,
        )

        assertEquals(2, received.size)
        assertEquals(16_000.0 / PCM_BYTES_PER_SECOND, received.last().receivedSeconds, 1e-6)
    }

    @Test
    fun failsImmediatelyOnFirstAttemptConflictWithoutCallingStatus() {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        pending.trySend(ByteArray(8_000))
        pending.close()

        assertThrows(HttpStatusException::class.java) {
            runBlocking {
                uploadAudioStream(
                    pending = pending,
                    sendChunk = { _, _ -> throw HttpStatusException(409, "音声チャンクの順序が不正です。") },
                    fetchStatus = { error("should not fetch status on initial 409") },
                    onResult = {},
                    retryDelayMs = 0,
                )
            }
        }
    }

    @Test
    fun failsWhenServerReportsFailedSession() {
        val pending = Channel<ByteArray>(Channel.UNLIMITED)
        pending.trySend(ByteArray(8_000))
        pending.close()

        val error = assertThrows(IllegalStateException::class.java) {
            runBlocking {
                uploadAudioStream(
                    pending = pending,
                    sendChunk = { _, pcm -> result(pcm.size.toLong(), status = "failed", error = "文字起こしエラー") },
                    fetchStatus = { result(0) },
                    onResult = {},
                    retryDelayMs = 0,
                )
            }
        }
        assertEquals("文字起こしエラー", error.message)
    }
}
