package io.github.fenlor.vrfleet.agent.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** A headset in a test: set its state directly, see what the core asked it to do. */
class FakePlatform : Platform {
    override val agentPackage = "io.github.fenlor.vrfleet.agent"
    override val browserPackage = "com.oculus.browser"

    var installed = mutableSetOf("com.example.vrtour", "com.Icosa.OpenBrush")
    var foreground: String? = "com.oculus.vrshell"
    var displayOn = true
    var usageAccess = true
    var battery = 80
    var charging = false
    /** When true, a launched app becomes the foreground immediately. */
    var launchesReachForeground = true
    val calls = mutableListOf<String>()

    override fun vitals() = Vitals(battery, charging, null, -50)
    override fun foregroundPackage() = if (usageAccess) foreground else null
    override fun hasUsageAccess() = usageAccess
    override fun isDisplayOn() = displayOn

    override fun launchApp(packageName: String): LaunchOutcome {
        calls += "launchApp $packageName"
        if (packageName !in installed) return LaunchOutcome.NotInstalled("$packageName missing")
        if (launchesReachForeground) foreground = packageName
        return LaunchOutcome.Started
    }

    override fun openUrl(url: String): LaunchOutcome {
        calls += "openUrl $url"
        if (launchesReachForeground) foreground = browserPackage
        return LaunchOutcome.Started
    }

    override fun playVideo(path: String, label: String): LaunchOutcome {
        calls += "playVideo $path"
        if (!path.startsWith("/sdcard/")) return LaunchOutcome.NotInstalled("no file $path")
        if (launchesReachForeground) foreground = agentPackage
        return LaunchOutcome.Started
    }

    override fun stopContent() {
        calls += "stopContent"
        foreground = "com.oculus.vrshell"
    }

    override fun showMessage(text: String, seconds: Int) {
        calls += "showMessage $text $seconds"
    }

    override fun promptReboot() {
        calls += "promptReboot"
    }

    override fun labelChanged(label: String?) {
        calls += "label $label"
    }
}

class FakeStore(override var deviceToken: String? = null) : IdentityStore {
    override var deviceId: String? = null
    override var label: String? = null
    override fun saveRegistration(deviceId: String, token: String?) {
        this.deviceId = deviceId
        if (token != null) deviceToken = token
    }
    override fun saveLabel(label: String?) {
        this.label = label
    }
    override fun clearToken() {
        deviceToken = null
        deviceId = null
    }
}

/** Records what the core sent; parsed for assertions. */
class Wire0 : Transport {
    val sent = mutableListOf<JsonObject>()
    var open = true
    override fun send(text: String): Boolean {
        if (!open) return false
        sent += wireJson.parseToJsonElement(text).jsonObject
        return true
    }
    fun ofType(type: String) = sent.filter { it.str("type") == type }
    fun clear() = sent.clear()
}

fun JsonObject.str(key: String): String? = this[key]?.jsonPrimitive?.let { if (it.isString) it.content else it.toString().takeIf { s -> s != "null" } }

class Clock(var now: Long = 1_700_000_000_000) {
    fun advance(ms: Long) {
        now += ms
    }
}
