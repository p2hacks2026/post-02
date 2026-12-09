package com.example.communicationassistant

import android.os.Handler
import android.os.Looper
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchCommandReply
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.wearable.WearableListenerService

class WatchConversationService : WearableListenerService() {
    override fun onRequest(nodeId: String, path: String, request: ByteArray): Task<ByteArray>? {
        val command = WatchCommand.entries.firstOrNull { it.path == path } ?: return null
        val response = TaskCompletionSource<ByteArray>()
        Handler(Looper.getMainLooper()).post {
            val reply = MainActivity.activeForWatch?.handleWatchCommand(command, request.decodeToString())
                ?: WatchCommandReply.OpenPhone
            response.setResult(reply.name.encodeToByteArray())
        }
        return response.task
    }
}
