package io.github.fenlor.vrfleet.agent

import android.app.AppOpsManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.widget.Toast
import io.github.fenlor.vrfleet.agent.core.LaunchOutcome
import io.github.fenlor.vrfleet.agent.core.Platform
import io.github.fenlor.vrfleet.agent.core.Vitals
import java.io.File
import java.net.Inet4Address

/** The real headset behind the core: Android APIs only, no protocol logic. */
class AndroidPlatform(private val ctx: Context) : Platform {
    override val agentPackage: String = ctx.packageName
    override val browserPackage: String = "com.oculus.browser"

    private val main = Handler(Looper.getMainLooper())
    private val usage = ctx.getSystemService(UsageStatsManager::class.java)
    private val power = ctx.getSystemService(PowerManager::class.java)
    private val notifications = ctx.getSystemService(NotificationManager::class.java)
    private var usageSince = System.currentTimeMillis() - 60_000
    private var lastResumed: String? = null

    init {
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL_MESSAGES, "Instructor messages", NotificationManager.IMPORTANCE_HIGH),
        )
    }

    override fun vitals(): Vitals {
        val b = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = b?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = b?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
        val status = b?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        @Suppress("DEPRECATION")
        val rssi = ctx.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo?.rssi
        return Vitals(
            headsetBattery = if (level >= 0 && scale > 0) level * 100 / scale else null,
            charging = if (status < 0) null else status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL,
            // Controller battery isn't exposed to normal apps (spec C5); left unknown for now.
            controllerBattery = null,
            wifiRssi = rssi?.takeIf { it in -126..0 },
        )
    }

    fun ipAddress(): String? {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val props = cm.getLinkProperties(cm.activeNetwork) ?: return null
        return props.linkAddresses.map { it.address }.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }?.hostAddress
    }

    override fun hasUsageAccess(): Boolean {
        val aom = ctx.getSystemService(AppOpsManager::class.java)
        return aom.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName) ==
            AppOpsManager.MODE_ALLOWED
    }

    /** Last ACTIVITY_RESUMED package from UsageStats (needs the one-time appops grant over ADB). */
    override fun foregroundPackage(): String? {
        if (!hasUsageAccess()) return null
        val now = System.currentTimeMillis()
        val events = usage.queryEvents(usageSince, now) ?: return lastResumed
        val e = UsageEvents.Event()
        while (events.hasNextEvent()) {
            events.getNextEvent(e)
            if (e.eventType == UsageEvents.Event.ACTIVITY_RESUMED) lastResumed = e.packageName
        }
        usageSince = now
        return lastResumed
    }

    override fun isDisplayOn(): Boolean = power.isInteractive

    override fun launchApp(packageName: String): LaunchOutcome {
        // Null for apps that are missing or disabled by the HMS preset (S1: both look the same).
        val intent = ctx.packageManager.getLaunchIntentForPackage(packageName)
            ?: return LaunchOutcome.NotInstalled("$packageName is not installed or is disabled")
        return start(intent)
    }

    override fun openUrl(url: String): LaunchOutcome {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).setPackage(browserPackage)
        if (intent.resolveActivity(ctx.packageManager) == null) return LaunchOutcome.NotInstalled("$browserPackage not available")
        return start(intent)
    }

    override fun playVideo(path: String, label: String): LaunchOutcome {
        val uri = if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("content://")) {
            Uri.parse(path)
        } else {
            val f = File(path.removePrefix("file://"))
            // S2: files placed by `adb push` under Android/data are not readable by the app (EACCES).
            if (!f.canRead()) return LaunchOutcome.NotInstalled("video not found or not readable: ${f.path}")
            Uri.fromFile(f)
        }
        return start(Intent(ctx, PlayerActivity::class.java).setData(uri).putExtra(PlayerActivity.EXTRA_LABEL, label))
    }

    override fun stopContent() {
        ctx.sendBroadcast(Intent(PlayerActivity.ACTION_CLOSE).setPackage(ctx.packageName))
        start(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME))
    }

    override fun showMessage(text: String, seconds: Int) {
        // How these render over an immersive app on Quest is not yet verified on a headset.
        main.post { Toast.makeText(ctx, text, if (seconds > 4) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show() }
        val n = android.app.Notification.Builder(ctx, CHANNEL_MESSAGES)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("Message from your instructor")
            .setContentText(text)
            .setStyle(android.app.Notification.BigTextStyle().bigText(text))
            .setTimeoutAfter(seconds * 1000L)
            .build()
        notifications.notify(NOTIFY_MESSAGE, n)
    }

    override fun promptReboot() {
        val n = android.app.Notification.Builder(ctx, CHANNEL_MESSAGES)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("Please restart this headset")
            .setContentText("Hold the power button and choose Restart.")
            .build()
        notifications.notify(NOTIFY_REBOOT, n)
    }

    override fun labelChanged(label: String?) {
        ctx.sendBroadcast(Intent(StatusActivity.ACTION_REFRESH).setPackage(ctx.packageName))
    }

    /**
     * Start an activity from the background service. Android blocks this (BAL_BLOCK), but on Horizon
     * OS the window manager re-issues it as system and it succeeds (S2). Re-test on each firmware.
     */
    private fun start(intent: Intent): LaunchOutcome = try {
        ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        LaunchOutcome.Started
    } catch (e: Exception) {
        LaunchOutcome.Failed(e.message ?: e.javaClass.simpleName)
    }

    companion object {
        const val CHANNEL_MESSAGES = "messages"
        const val NOTIFY_MESSAGE = 10
        const val NOTIFY_REBOOT = 11
    }
}
