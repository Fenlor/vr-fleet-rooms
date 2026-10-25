package io.github.fenlor.vrfleet.agent.core

/** Identity and versions reported in hello. */
data class DeviceInfo(
    val serial: String,
    val agentVersion: String,
    val firmware: String,
    val ip: String?,
)

/** Battery, charging, controllers and Wi-Fi as read from the OS (foreground and proximity come separately). */
data class Vitals(
    val headsetBattery: Int?,
    val charging: Boolean?,
    val controllerBattery: ControllerBattery?,
    val wifiRssi: Int?,
)

sealed interface LaunchOutcome {
    data object Started : LaunchOutcome
    data class NotInstalled(val detail: String) : LaunchOutcome
    data class Failed(val detail: String) : LaunchOutcome
}

/** Everything the core needs from the headset. The Android implementation is AndroidPlatform. */
interface Platform {
    val agentPackage: String
    val browserPackage: String

    fun vitals(): Vitals

    /** Package currently in front, or null if unknown (e.g. usage access not granted). */
    fun foregroundPackage(): String?

    fun hasUsageAccess(): Boolean

    /** Display on is the proxy for "worn": Quest turns the display off when the headset is taken off. */
    fun isDisplayOn(): Boolean

    fun launchApp(packageName: String): LaunchOutcome
    fun openUrl(url: String): LaunchOutcome
    fun playVideo(path: String, label: String): LaunchOutcome

    /** Close our own player and bring the Horizon OS home forward. Other apps can't be force-stopped from here. */
    fun stopContent()
    fun showMessage(text: String, seconds: Int)
    fun promptReboot()
    fun labelChanged(label: String?)
}

/** Persists what the server gave us (app-private storage on Android). */
interface IdentityStore {
    val deviceToken: String?
    val deviceId: String?
    val label: String?
    fun saveRegistration(deviceId: String, token: String?)
    fun saveLabel(label: String?)
    fun clearToken()
}

fun interface Transport {
    /** Returns false if the socket isn't open. */
    fun send(text: String): Boolean
}
