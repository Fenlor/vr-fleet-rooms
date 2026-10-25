package io.github.fenlor.vrfleet.agent.core

/**
 * The agent's behaviour, independent of Android. Not thread-safe: AgentRunner calls everything from
 * one thread (socket events, and tick() once a second).
 *
 * Spec rules implemented here:
 *  - hello on connect (device token, or the enrolment secret on first registration)
 *  - heartbeat every 5 s, and a `state` message immediately when the foreground app, worn state or
 *    charging changes (foreground sampled every 2 s from UsageStats)
 *  - ack every command; a launch is acked `ok` as soon as it is started (within the 3 s ack window),
 *    and a crash is reported separately: if the launched package never reaches the foreground, or
 *    leaves it, within 5 s of the launch, send event `launch_failed`
 *  - "removed" only after the display has been off for 20 s, so a quick adjustment doesn't count
 */
class AgentCore(
    private val platform: Platform,
    private val transport: Transport,
    private val info: () -> DeviceInfo,
    private val store: IdentityStore,
    private val enrolmentSecret: String,
    private val clock: () -> Long = System::currentTimeMillis,
    private val log: (String) -> Unit = {},
) {
    companion object {
        const val HEARTBEAT_MS = 5_000L
        const val SAMPLE_MS = 2_000L
        const val CRASH_WINDOW_MS = 5_000L
        const val REMOVED_GRACE_MS = 20_000L
    }

    /** True once the server has accepted our hello. */
    var registered = false
        private set
    val deviceId: String? get() = store.deviceId
    val label: String? get() = store.label

    private var lastHeartbeat = 0L
    private var lastSample = 0L
    private var foreground: String? = null
    private var activityId: String? = null
    private var proximity = "unknown"
    private var displayOffSince: Long? = null
    private var lastSentState: StateKey? = null
    private var watch: LaunchWatch? = null

    /** What a `state` message is sent for: foreground app, worn state, charging, current activity. */
    private data class StateKey(val foreground: String?, val proximity: String, val charging: Boolean?, val activityId: String?)

    private data class LaunchWatch(val pkg: String, val activityId: String?, val startedAt: Long, var seen: Boolean)

    /** The connection is open: introduce ourselves. */
    fun onOpen() {
        registered = false
        transport.send(Wire.hello(clock(), info(), store.deviceToken, enrolmentSecret, platform.hasUsageAccess()))
    }

    fun onClosed() {
        registered = false
    }

    /** Whether our hello used a device token (so a rejection means the token is stale). */
    fun usedToken(): Boolean = store.deviceToken != null

    fun forgetToken() = store.clearToken()

    /**
     * The headset is powering off (or rebooting): tell the server so it shows "Powered off" at once
     * instead of guessing "asleep" from the silence.
     */
    fun onShutdown() {
        if (registered) event("shutting_down", activityId)
    }

    fun onMessage(text: String) {
        val m = Wire.parse(text) ?: return
        when (m.type) {
            "registered", "hello_ok" -> {
                if (m.deviceId != null) store.saveRegistration(m.deviceId, m.deviceToken)
                store.saveLabel(m.label)
                platform.labelChanged(m.label)
                registered = true
                log("registered as ${m.deviceId}${m.label?.let { " ($it)" } ?: ""}")
                updateProximity(clock(), announce = false)
                sample(clock(), force = true)
                sendTelemetry("heartbeat")
            }
            "ping" -> if (registered) sendTelemetry("heartbeat")
            else -> if (m.commandId != null) handleCommand(m)
        }
    }

    /** Call about once a second. */
    fun tick() {
        val now = clock()
        updateProximity(now)
        if (now - lastSample >= SAMPLE_MS) sample(now, force = false)
        if (registered && now - lastHeartbeat >= HEARTBEAT_MS) sendTelemetry("heartbeat")
    }

    // ---- sampling -------------------------------------------------------------

    private fun sample(now: Long, force: Boolean) {
        lastSample = now
        foreground = platform.foregroundPackage() ?: foreground
        checkLaunch(now)
        if (!registered) return
        if (force) return // the caller sends a heartbeat straight after
        val vitals = platform.vitals()
        if (StateKey(foreground, proximity, vitals.charging, activityId) != lastSentState) sendTelemetry("state", vitals)
    }

    /** announce = false updates the value silently (on registration a heartbeat follows anyway). */
    private fun updateProximity(now: Long, announce: Boolean = true) {
        val tell = announce && registered
        if (platform.isDisplayOn()) {
            displayOffSince = null
            if (proximity != "worn") {
                val wasRemoved = proximity == "removed"
                proximity = "worn"
                if (wasRemoved && tell) event("worn")
                if (tell) sendTelemetry("state")
            }
        } else {
            val since = displayOffSince ?: now.also { displayOffSince = it }
            if (proximity != "removed" && now - since >= REMOVED_GRACE_MS) {
                proximity = "removed"
                if (tell) {
                    event("removed")
                    sendTelemetry("state")
                }
            }
        }
    }

    private fun checkLaunch(now: Long) {
        val w = watch ?: return
        val inFront = foreground == w.pkg
        val elapsed = now - w.startedAt
        when {
            inFront && elapsed >= CRASH_WINDOW_MS -> watch = null // made it
            inFront -> w.seen = true
            w.seen -> {
                watch = null
                event("launch_failed", w.activityId, "left the foreground ${elapsed / 1000} s after launch")
            }
            elapsed >= CRASH_WINDOW_MS -> {
                watch = null
                event("launch_failed", w.activityId, "did not reach the foreground within 5 s")
            }
        }
    }

    // ---- commands -------------------------------------------------------------

    private fun handleCommand(m: Incoming) {
        val id = m.commandId!!
        try {
            when (m.type) {
                "launch" -> launch(id, m)
                "stop" -> {
                    platform.stopContent()
                    watch = null
                    activityId = null
                    ack(id, "ok")
                }
                "message" -> {
                    platform.showMessage(m.text.orEmpty(), (m.seconds ?: 8).coerceIn(1, 60))
                    ack(id, "ok")
                }
                "set_label" -> {
                    store.saveLabel(m.label)
                    platform.labelChanged(m.label)
                    ack(id, "ok")
                }
                "reboot_prompt" -> {
                    platform.promptReboot()
                    ack(id, "ok")
                }
                else -> ack(id, "error", "unknown command ${m.type}")
            }
        } catch (e: Exception) {
            ack(id, "error", e.message ?: e.javaClass.simpleName)
        }
    }

    private fun launch(commandId: String, m: Incoming) {
        val a = m.activity ?: return ack(commandId, "error", "launch without activity")
        val (outcome, expect) = when (a.type) {
            "app" -> a.packageName?.let { platform.launchApp(it) to it }
            "url" -> a.url?.let { platform.openUrl(it) to platform.browserPackage }
            "video" -> a.videoPath?.let { platform.playVideo(it, a.label) to platform.agentPackage }
            else -> null
        } ?: return ack(commandId, "error", "bad activity ${a.type}")

        when (outcome) {
            LaunchOutcome.Started -> {
                activityId = m.activityId
                watch = LaunchWatch(expect, m.activityId, clock(), seen = false)
                ack(commandId, "ok")
                event("launch_started", m.activityId)
            }
            is LaunchOutcome.NotInstalled -> ack(commandId, "not_installed", outcome.detail)
            is LaunchOutcome.Failed -> ack(commandId, "error", outcome.detail)
        }
    }

    // ---- sending --------------------------------------------------------------

    private fun sendTelemetry(type: String, vitals: Vitals = platform.vitals()) {
        val now = clock()
        val t = Telemetry(
            headsetBattery = vitals.headsetBattery,
            charging = vitals.charging,
            controllerBattery = vitals.controllerBattery,
            wifiRssi = vitals.wifiRssi,
            foregroundPackage = foreground,
            activityId = activityId,
            proximity = proximity,
        )
        if (transport.send(Wire.telemetry(type, now, t))) {
            lastHeartbeat = now
            lastSentState = StateKey(foreground, proximity, vitals.charging, activityId)
        }
    }

    private fun ack(commandId: String, status: String, detail: String? = null) {
        transport.send(Wire.ack(clock(), commandId, status, detail))
    }

    private fun event(kind: String, activityId: String? = this.activityId, detail: String? = null) {
        transport.send(Wire.event(clock(), kind, activityId, detail))
    }
}
