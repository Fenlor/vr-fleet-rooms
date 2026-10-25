package io.github.fenlor.vrfleet.agent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import io.github.fenlor.vrfleet.agent.core.AgentCore
import io.github.fenlor.vrfleet.agent.core.AgentRunner
import io.github.fenlor.vrfleet.agent.core.ConnectionState
import io.github.fenlor.vrfleet.agent.core.DeviceInfo

/**
 * Foreground service that keeps the agent running underneath the stock Horizon OS home.
 * Started on boot, after an update, and when the status screen is opened.
 */
class AgentService : Service() {
    private var runner: AgentRunner? = null

    private val shutdownReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            log("shutdown broadcast: announcing to the server")
            runner?.shutdownNow()
        }
    }

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Fleet agent", NotificationManager.IMPORTANCE_LOW))
        val n = Notification.Builder(this, CHANNEL)
            .setContentTitle("Fleet agent running")
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setOngoing(true)
            .build()
        startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)

        val prefs = AgentPrefs(this)
        val platform = AndroidPlatform(this)
        val r = AgentRunner(
            serverUrl = { prefs.serverUrl },
            makeCore = { transport ->
                AgentCore(
                    platform = platform,
                    transport = transport,
                    info = { DeviceInfo(prefs.serial(), BuildConfig.VERSION_NAME, Build.VERSION.INCREMENTAL, platform.ipAddress()) },
                    store = prefs,
                    enrolmentSecret = prefs.enrolmentSecret,
                    log = ::log,
                )
            },
            log = ::log,
            onState = { s ->
                status = s
                sendBroadcast(Intent(StatusActivity.ACTION_REFRESH).setPackage(packageName))
            },
        )
        runner = r
        r.start()
        // System broadcasts still reach a not-exported receiver.
        registerReceiver(shutdownReceiver, android.content.IntentFilter(Intent.ACTION_SHUTDOWN), RECEIVER_NOT_EXPORTED)
        log("service created")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        log("start: ${intent?.getStringExtra(EXTRA_REASON) ?: "sticky restart"}")
        return START_STICKY
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(shutdownReceiver)
        } catch (e: IllegalArgumentException) {
            // not registered
        }
        runner?.stop()
        runner = null
        status = ConnectionState.WAITING
        log("service destroyed")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val TAG = "FleetAgent"
        const val CHANNEL = "agent"
        const val EXTRA_REASON = "reason"

        @Volatile
        var status: ConnectionState = ConnectionState.WAITING
            private set

        fun start(ctx: Context, reason: String) {
            ctx.startForegroundService(Intent(ctx, AgentService::class.java).putExtra(EXTRA_REASON, reason))
        }

        /** Restart so new server settings take effect. */
        fun restart(ctx: Context) {
            ctx.stopService(Intent(ctx, AgentService::class.java))
            start(ctx, "settings changed")
        }

        fun log(msg: String) {
            Log.i(TAG, msg)
        }
    }
}
