package com.example.communicationassistant.wear

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.wear.ambient.AmbientLifecycleObserver
import androidx.wear.compose.material3.MaterialTheme
import com.example.communicationassistant.watchdata.WATCH_FEEDBACK_PATH
import com.example.communicationassistant.watchdata.WATCH_PHONE_CAPABILITY
import com.example.communicationassistant.watchdata.WatchCommand
import com.example.communicationassistant.watchdata.WatchCommandReply
import com.example.communicationassistant.watchdata.WatchFeedbackUpdate
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.CapabilityInfo
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.Wearable

class MainActivity : ComponentActivity(), DataClient.OnDataChangedListener, CapabilityClient.OnCapabilityChangedListener {
    private data class PendingCommand(val node: String, val command: WatchCommand, val baseline: Long?)

    private val dataClient by lazy { Wearable.getDataClient(this) }
    private val messageClient by lazy { Wearable.getMessageClient(this) }
    private val handler = Handler(Looper.getMainLooper())
    private var pending by mutableStateOf<PendingCommand?>(null)
    private val commandTimeout = Runnable {
        pending = null
        showCommandMessage(R.string.watch_command_failed)
    }
    private val capabilityClient by lazy { Wearable.getCapabilityClient(this) }
    private val feedbackUri = Uri.parse("wear://*$WATCH_FEEDBACK_PATH")
    private var reachablePhones by mutableStateOf<Set<String>?>(null)
    private var feedbackByNode by mutableStateOf(emptyMap<String, WatchFeedbackUpdate>())
    private var observing = false
    private var capabilityRequest = 0
    private var feedbackRequest = 0
    private var ambient by mutableStateOf(false)
    private var resumed = false
    private var burnInOffset by mutableStateOf(0)
    private var shiftAmbientContent = false
    private var restoreOngoingActivity = false
    // This Activity uses ComponentActivity's registry directly and has no Fragment dependency.
    @SuppressLint("InvalidFragmentVersionForActivityResult")
    private val requestNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            restoreOngoingActivity = true
            restoreOngoingActivityIfReady()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (packageManager.hasSystemFeature(PackageManager.FEATURE_WATCH)) observeAmbientMode()
        setContent {
            MaterialTheme {
                ConversationContent()
            }
        }
        val preferences = getPreferences(MODE_PRIVATE)
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !preferences.getBoolean("askedForNotifications", false)
        ) {
            preferences.edit { putBoolean("askedForNotifications", true) }
            requestNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun observeAmbientMode() {
        lifecycle.addObserver(AmbientLifecycleObserver(this, object : AmbientLifecycleObserver.AmbientLifecycleCallback {
            override fun onEnterAmbient(ambientDetails: AmbientLifecycleObserver.AmbientDetails) {
                shiftAmbientContent = ambientDetails.burnInProtectionRequired
                ambient = true
                updateInteractiveState()
            }

            override fun onUpdateAmbient() {
                if (shiftAmbientContent) burnInOffset = (burnInOffset + 1) % 4
            }

            override fun onExitAmbient() {
                ambient = false
                burnInOffset = 0
                updateInteractiveState()
            }
        }))
    }

    @Composable
    private fun ConversationContent() {
        val phones = reachablePhones
        val node = phones.orEmpty().sorted().maxByOrNull { feedbackByNode[it]?.updatedAt ?: Long.MIN_VALUE }
        val feedback = feedbackByNode[node]?.feedback
        if (ambient) {
            AmbientConversationScreen(phones?.isNotEmpty(), feedback, burnInOffset)
        } else {
            WatchScreen(
                phoneReachable = phones?.isNotEmpty(),
                feedback = feedback,
                pendingCommand = pending?.command,
                onStart = { node?.let { sendCommand(it, WatchCommand.Start) } },
                onStop = {
                    val recordingId = feedback?.recordingId
                    if (node != null && recordingId != null) sendCommand(node, WatchCommand.Stop, recordingId)
                },
            )
        }
    }

    override fun onStart() {
        super.onStart()
        observing = true
        reachablePhones = null
        feedbackByNode = emptyMap()
        dataClient.addListener(this, feedbackUri, DataClient.FILTER_LITERAL).addOnCompleteListener {
            if (observing) refreshFeedback()
        }
        capabilityClient.addListener(this, WATCH_PHONE_CAPABILITY).addOnCompleteListener {
            if (observing) refreshPhones()
        }
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        updateInteractiveState()
    }

    override fun onPause() {
        resumed = false
        updateInteractiveState()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        updateInteractiveState(hasFocus)
    }

    private fun updateInteractiveState(windowFocused: Boolean = hasWindowFocus()) {
        interactiveConversationScreen = resumed && windowFocused && !ambient
    }

    override fun onStop() {
        observing = false
        clearPending()
        capabilityRequest++
        feedbackRequest++
        dataClient.removeListener(this)
        capabilityClient.removeListener(this, WATCH_PHONE_CAPABILITY)
        super.onStop()
    }

    override fun onCapabilityChanged(capabilityInfo: CapabilityInfo) {
        if (!observing) return
        capabilityRequest++
        updateReachablePhones(capabilityInfo.nodes.map { it.id }.toSet())
    }

    override fun onDataChanged(events: DataEventBuffer) {
        if (observing) refreshFeedback()
    }

    private fun refreshPhones() {
        val request = ++capabilityRequest
        capabilityClient.getCapability(WATCH_PHONE_CAPABILITY, CapabilityClient.FILTER_REACHABLE)
            .addOnCompleteListener { task ->
                if (!observing || request != capabilityRequest) return@addOnCompleteListener
                updateReachablePhones(if (task.isSuccessful) task.result.nodes.map { it.id }.toSet() else emptySet())
            }
    }

    private fun updateReachablePhones(phones: Set<String>) {
        reachablePhones = phones
        pending?.let { if (it.node !in phones) clearPending() }
        restoreOngoingActivityIfReady()
    }

    private fun restoreOngoingActivityIfReady() {
        if (!restoreOngoingActivity) return
        val phones = reachablePhones ?: return
        val activeUpdates = feedbackByNode.filter { (node, update) -> node in phones && update.feedback.recording }
        if (activeUpdates.isEmpty()) return
        restoreOngoingActivity = false
        val notifications = WatchConversationNotifications(this)
        activeUpdates.forEach { (node, update) -> notifications.showConversation(node, update.feedback) }
    }

    private fun sendCommand(node: String, command: WatchCommand, recordingId: String = "") {
        if (pending != null || node !in reachablePhones.orEmpty()) return
        val request = PendingCommand(node, command, feedbackByNode[node]?.updatedAt)
        pending = request
        handler.postDelayed(commandTimeout, 12_000)
        messageClient.sendRequest(node, command.path, recordingId.encodeToByteArray()).addOnCompleteListener { task ->
            if (pending !== request) return@addOnCompleteListener
            val reply = if (task.isSuccessful) task.result.decodeToString() else null
            val message = when (reply) {
                WatchCommandReply.Accepted.name -> return@addOnCompleteListener
                WatchCommandReply.OpenPhone.name -> R.string.open_phone_to_start
                WatchCommandReply.MicrophonePermission.name -> R.string.allow_phone_microphone
                WatchCommandReply.Busy.name -> R.string.phone_processing
                WatchCommandReply.ConversationChanged.name -> R.string.conversation_changed
                else -> R.string.watch_command_failed
            }
            clearPending()
            showCommandMessage(message)
            refreshFeedback()
        }
    }

    private fun clearPending() {
        handler.removeCallbacks(commandTimeout)
        pending = null
    }

    private fun showCommandMessage(message: Int) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }

    private fun refreshFeedback() {
        val request = ++feedbackRequest
        dataClient.getDataItems(feedbackUri, DataClient.FILTER_LITERAL).addOnSuccessListener { items ->
            try {
                if (!observing || request != feedbackRequest) return@addOnSuccessListener
                feedbackByNode = buildMap {
                    for (item in items) {
                        val node = item.uri.host ?: continue
                        put(node, WatchFeedbackUpdate.from(item))
                    }
                restoreOngoingActivityIfReady()
                }
                pending?.let { command ->
                    val update = feedbackByNode[command.node]
                    if (update != null && update.updatedAt != command.baseline) {
                        val confirmed = when (command.command) {
                            WatchCommand.Start -> update.feedback.recording || update.feedback.busy
                            WatchCommand.Stop -> !update.feedback.recording
                        }
                        if (confirmed) clearPending()
                    }
                }
            } finally {
                items.release()
            }
        }
    }
}
