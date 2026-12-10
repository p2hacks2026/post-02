package com.example.communicationassistant

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class LiveAudioUploadTest {
    @Test
    fun streamsRealtimeAudioOverOneMinuteWithoutLagOrForcedTermination() {
        val args = InstrumentationRegistry.getArguments()
        assumeTrue(
            "Pass liveUploadTest=true to run a live streaming check against the deployed backend",
            args.getString("liveUploadTest") == "true",
        )
        val durationSeconds = args.getString("durationSeconds")?.toIntOrNull() ?: 70
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val voiceProfile = context.getSharedPreferences("voice_profiles", Context.MODE_PRIVATE)
            .getString(DEPLOYED_SERVER_URL, null)
        val sampleFile = File(context.cacheDir, "test_ja.pcm")
        val samplePcm = sampleFile.takeIf { it.isFile && it.length() >= 8_000 }?.readBytes()

        runBlocking {
            val client = SessionClient()
            val startT0 = SystemClock.elapsedRealtime()
            val session = client.start(enroll = false, voiceProfile = voiceProfile)
            val startMs = SystemClock.elapsedRealtime() - startT0
            Log.i(
                TAG,
                "session started id=${session.id} realtime=${session.realtime} " +
                    "voiceProfile=${voiceProfile != null} startMs=$startMs sampleBytes=${samplePcm?.size ?: 0}",
            )
            assertTrue("Expected realtime session", session.realtime)

            val chunkBytes = PCM_BYTES_PER_SECOND / 4 // 8,000 bytes = 250ms
            val totalChunks = durationSeconds * 4
            val pending = Channel<ByteArray>(capacity = REALTIME_PENDING_CHUNKS)
            val streamStartMs = SystemClock.elapsedRealtime()
            var putCount = 0
            var totalRttMs = 0L
            var minRttMs = Long.MAX_VALUE
            var maxRttMs = 0L
            var maxUploadLagSec = 0.0
            var firstPartialMs: Long? = null
            var firstFinalMs: Long? = null
            var lastLogBucket = 0
            var latestResult = session

            coroutineScope {
                launch(Dispatchers.IO) {
                    try {
                        var offset = 0
                        for (index in 0 until totalChunks) {
                            val targetMs = streamStartMs + (index + 1) * 250L
                            val waitMs = targetMs - SystemClock.elapsedRealtime()
                            if (waitMs > 0) delay(waitMs)
                            val chunk = ByteArray(chunkBytes)
                            if (samplePcm != null) {
                                var copied = 0
                                while (copied < chunkBytes) {
                                    val available = minOf(chunkBytes - copied, samplePcm.size - offset)
                                    samplePcm.copyInto(chunk, destinationOffset = copied, startIndex = offset, endIndex = offset + available)
                                    copied += available
                                    offset = (offset + available) % samplePcm.size
                                }
                            }
                            check(pending.trySend(chunk).isSuccess) {
                                "音声送信が録音に追いつかないため、セッションを終了しました。"
                            }
                        }
                    } finally {
                        pending.close()
                    }
                }

                withContext(Dispatchers.IO) {
                    uploadAudioStream(
                        pending = pending,
                        sendChunk = { seq, pcm ->
                            val t0 = SystemClock.elapsedRealtime()
                            val res = client.send(session.id, seq, pcm)
                            val rtt = SystemClock.elapsedRealtime() - t0
                            putCount++
                            totalRttMs += rtt
                            if (rtt < minRttMs) minRttMs = rtt
                            if (rtt > maxRttMs) maxRttMs = rtt
                            res
                        },
                        fetchStatus = { client.status(session.id) },
                        onResult = { res ->
                            latestResult = res
                            val elapsedMs = SystemClock.elapsedRealtime() - streamStartMs
                            val elapsedSec = elapsedMs / 1000.0
                            val uploadLag = elapsedSec - res.receivedSeconds
                            if (uploadLag > maxUploadLagSec) maxUploadLagSec = uploadLag
                            if (firstPartialMs == null && !res.partialTranscript.isNullOrEmpty()) {
                                firstPartialMs = elapsedMs
                            }
                            if (firstFinalMs == null && res.segments.isNotEmpty()) {
                                firstFinalMs = elapsedMs
                            }
                            val bucket = (elapsedMs / 10_000L).toInt()
                            if (bucket > lastLogBucket) {
                                lastLogBucket = bucket
                                Log.i(
                                    TAG,
                                    "t=${bucket * 10}s puts=$putCount avgRtt=${totalRttMs / putCount}ms " +
                                        "maxRtt=${maxRttMs}ms recv=${"%.2f".format(res.receivedSeconds)}s " +
                                        "analyzed=${"%.2f".format(res.analyzedSeconds)}s " +
                                        "lag=${"%.2f".format(uploadLag)}s segments=${res.segments.size} " +
                                        "partial=${res.partialTranscript.orEmpty().take(20)}",
                                )
                            }
                        },
                    )
                }
            }

            var finalResult = client.finish(session.id)
            val finishDeadline = SystemClock.elapsedRealtime() + 60_000
            while (finalResult.status == "processing") {
                assertTrue("Timed out waiting for final result", SystemClock.elapsedRealtime() < finishDeadline)
                delay(1_000)
                finalResult = client.status(session.id)
            }

            val avgRttMs = if (putCount > 0) totalRttMs / putCount else 0L
            Log.i(
                TAG,
                "SUMMARY status=${finalResult.status} error=${finalResult.error} " +
                    "chunks=$totalChunks puts=$putCount rttMs(min/avg/max)=$minRttMs/$avgRttMs/$maxRttMs " +
                    "maxUploadLag=${"%.2f".format(maxUploadLagSec)}s " +
                    "recv=${"%.2f".format(finalResult.receivedSeconds)}s " +
                    "analyzed=${"%.2f".format(finalResult.analyzedSeconds)}s " +
                    "firstPartialMs=$firstPartialMs firstFinalMs=$firstFinalMs " +
                    "segments=${finalResult.segments.size}",
            )

            assertEquals("Expected complete status, got error=${finalResult.error}", "complete", finalResult.status)
            assertTrue("receivedSeconds=${finalResult.receivedSeconds} < ${durationSeconds - 1}", finalResult.receivedSeconds >= durationSeconds - 1.0)
            assertTrue("Upload lag exceeded 3.0s: $maxUploadLagSec", maxUploadLagSec < 3.0)
            if (samplePcm != null) {
                assertTrue("Expected real Japanese transcription segments", finalResult.segments.isNotEmpty())
            }
        }
    }

    private companion object {
        const val TAG = "LiveAudioUploadTest"
    }
}
