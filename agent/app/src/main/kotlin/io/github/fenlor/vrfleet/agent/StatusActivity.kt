package io.github.fenlor.vrfleet.agent

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.widget.TextView
import io.github.fenlor.vrfleet.agent.core.ConnectionState

/**
 * Small status screen in the app library so staff can identify a headset. Not a home screen;
 * participants never need it. Opening it once also starts the agent.
 *
 * Debug builds accept settings as extras, e.g.
 *   adb shell am start -n io.github.fenlor.vrfleet.agent/.StatusActivity --es serverUrl ws://192.168.1.10:8080/ws/device
 */
class StatusActivity : Activity() {
    private lateinit var text: TextView
    private lateinit var prefs: AgentPrefs
    private val platform by lazy { AndroidPlatform(this) }

    private val refresh = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) = render()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AgentPrefs(this)
        text = TextView(this).apply {
            textSize = 20f
            setPadding(48, 48, 48, 48)
        }
        setContentView(text)
        applyDebugExtras(intent)
        AgentService.start(this, "status screen")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        applyDebugExtras(intent)
    }

    override fun onResume() {
        super.onResume()
        registerReceiver(refresh, IntentFilter(ACTION_REFRESH), RECEIVER_NOT_EXPORTED)
        render()
    }

    override fun onPause() {
        unregisterReceiver(refresh)
        super.onPause()
    }

    private fun applyDebugExtras(i: Intent) {
        if (!BuildConfig.DEBUG) return
        var changed = false
        i.getStringExtra("serverUrl")?.let { prefs.serverUrl = it; changed = true }
        i.getStringExtra("enrolmentSecret")?.let { prefs.enrolmentSecret = it; changed = true }
        if (changed) AgentService.restart(this)
    }

    private fun render() {
        val state = when (AgentService.status) {
            ConnectionState.REGISTERED -> "Connected"
            ConnectionState.CONNECTED -> "Signing in…"
            ConnectionState.CONNECTING -> "Connecting…"
            ConnectionState.WAITING -> "Not connected (retrying)"
        }
        text.text = buildString {
            appendLine(prefs.label ?: "Unlabelled headset")
            appendLine()
            appendLine("Status: $state")
            appendLine("Server: ${prefs.serverUrl}")
            appendLine("Serial: ${prefs.serial()}")
            appendLine("Usage access: ${if (platform.hasUsageAccess()) "granted" else "NOT granted (run the ADB setup step)"}")
            appendLine("Agent: ${BuildConfig.VERSION_NAME}")
            if (prefs.enrolmentSecret.isBlank() && prefs.deviceToken == null) {
                appendLine()
                appendLine("No enrolment secret in this build: it can't register.")
            }
        }
    }

    companion object {
        const val ACTION_REFRESH = "io.github.fenlor.vrfleet.agent.REFRESH_STATUS"
    }
}
