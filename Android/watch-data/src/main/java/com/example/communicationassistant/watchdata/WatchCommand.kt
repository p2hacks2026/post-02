package com.example.communicationassistant.watchdata

internal enum class WatchCommand(val path: String) {
    Start("/conversation/control/start"),
    Stop("/conversation/control/stop"),
}

internal enum class WatchCommandReply {
    Accepted, OpenPhone, MicrophonePermission, Busy, ConversationChanged
}
