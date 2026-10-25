package io.github.fenlor.vrfleet.agent

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the agent on boot and after an update (both verified on Quest 3 in S2). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            AgentService.start(context, intent.action ?: "broadcast")
        } catch (e: Exception) {
            AgentService.log("could not start service from ${intent.action}: $e")
        }
    }
}
