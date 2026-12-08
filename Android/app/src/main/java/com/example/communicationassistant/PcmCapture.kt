package com.example.communicationassistant

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive

internal const val MAX_RECORDING_SECONDS = 300
private const val SAMPLE_RATE = 16_000
private const val READ_SAMPLES = SAMPLE_RATE / 10
private const val BYTES_PER_CHUNK = SAMPLE_RATE * 2

internal suspend fun captureDemo(stopping: () -> Boolean, send: (ByteArray) -> Unit) {
    val silence = ByteArray(BYTES_PER_CHUNK)
    repeat(MAX_RECORDING_SECONDS) {
        if (stopping()) return
        delay(1_000)
        if (stopping()) return
        send(silence)
    }
}

@SuppressLint("MissingPermission") // The activity requests RECORD_AUDIO before starting this path.
internal suspend fun captureMicrophone(
    realtime: Boolean, stopping: () -> Boolean, send: (ByteArray) -> Unit,
    maxSeconds: Int = MAX_RECORDING_SECONDS,
) {
    if (stopping()) return
    val channel = AudioFormat.CHANNEL_IN_MONO
    val encoding = AudioFormat.ENCODING_PCM_16BIT
    val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, channel, encoding)
    check(minimum > 0) { "この端末では録音形式を初期化できませんでした。" }
    val recorder = AudioRecord(
        MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE, channel, encoding,
        maxOf(minimum * 2, READ_SAMPLES * 2),
    )
    try {
        check(recorder.state == AudioRecord.STATE_INITIALIZED) { "マイクを初期化できませんでした。" }
        if (stopping()) return
        recorder.startRecording()
        check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "マイクを開始できませんでした。" }

        val samples = ShortArray(READ_SAMPLES)
        val chunkBytes = if (realtime) BYTES_PER_CHUNK / 4 else BYTES_PER_CHUNK
        var chunk = ByteArray(chunkBytes)
        var used = 0
        var completedBytes = 0
        while (!stopping() && completedBytes < maxSeconds * BYTES_PER_CHUNK) {
            currentCoroutineContext().ensureActive()
            val count = recorder.read(samples, 0, minOf(samples.size, (chunk.size - used) / 2), AudioRecord.READ_BLOCKING)
            check(count > 0) { "マイクの読み取りが中断されました ($count)。" }
            for (index in 0 until count) {
                val value = samples[index].toInt()
                chunk[used++] = value.toByte()
                chunk[used++] = (value shr 8).toByte()
            }
            if (used == chunk.size) {
                send(chunk)
                completedBytes += chunk.size
                used = 0
                chunk = ByteArray(chunkBytes)
            }
        }
        if (used > 0) send(chunk.copyOf(used))
    } finally {
        try {
            if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) recorder.stop()
        } finally {
            recorder.release()
        }
    }
}
