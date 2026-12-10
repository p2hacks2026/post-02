package com.example.communicationassistant.palette

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import kotlinx.coroutines.delay

@Composable
internal fun recordingTime(startedAtMillis: Long?): String? {
    val elapsedSeconds by produceState(0L, startedAtMillis) {
        value = 0
        if (startedAtMillis == null) return@produceState

        while (true) {
            val milliseconds = (System.currentTimeMillis() - startedAtMillis).coerceAtLeast(0)
            value = milliseconds / 1000
            delay(1000 - milliseconds % 1000)
        }
    }
    return startedAtMillis?.let {
        "${elapsedSeconds / 60}:${(elapsedSeconds % 60).toString().padStart(2, '0')}"
    }
}
