package io.github.fenlor.vrfleet.agent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class AgentCoreTest {
    private lateinit var platform: FakePlatform
    private lateinit var store: FakeStore
    private lateinit var wire: Wire0
    private lateinit var clock: Clock
    private lateinit var core: AgentCore

    private fun make(token: String? = null) {
        platform = FakePlatform()
        store = FakeStore(token)
        wire = Wire0()
        clock = Clock()
        core = AgentCore(
            platform = platform,
            transport = wire,
            info = { DeviceInfo("1WMHHTEST0AB12", "0.1.0", "52433670036000520", "192.168.1.20") },
            store = store,
            enrolmentSecret = "secret",
            clock = { clock.now },
        )
    }

    /** Connect and get accepted, then forget what was sent so far. */
    private fun registered(label: String? = null) {
        core.onOpen()
        core.onMessage("""{"type":"registered","deviceId":"d_1","deviceToken":"tok","label":${label?.let { "\"$it\"" } ?: "null"}}""")
        wire.clear()
        platform.calls.clear()
    }

    /** Advance time in 1 s ticks, like AgentRunner does. */
    private fun run(ms: Long) {
        var left = ms
        while (left > 0) {
            clock.advance(1000)
            core.tick()
            left -= 1000
        }
    }

    private fun launch(commandId: String, activity: String) =
        core.onMessage("""{"type":"launch","commandId":"$commandId","activityId":"a_1","activity":$activity}""")

    @Before
    fun setUp() = make()

    // ---- registration ----

    @Test
    fun `first hello uses the enrolment secret and reports usage access`() {
        core.onOpen()
        val hello = wire.sent.single()
        assertEquals("hello", hello.str("type"))
        assertEquals("1WMHHTEST0AB12", hello.str("serial"))
        assertEquals("secret", hello.str("enrolmentSecret"))
        assertNull(hello["deviceToken"])
        assertEquals("true", hello.str("usageAccess"))
    }

    @Test
    fun `registration stores the token and the next hello uses it`() {
        registered(label = "Headset 07")
        assertEquals("tok", store.deviceToken)
        assertEquals("Headset 07", store.label)
        assertTrue(core.registered)
        core.onClosed()
        core.onOpen()
        val hello = wire.ofType("hello").single()
        assertEquals("tok", hello.str("deviceToken"))
        assertNull(hello["enrolmentSecret"])
    }

    @Test
    fun `stores a rotated token sent with hello_ok, even mid-connection, and keeps it otherwise`() {
        registered()
        core.onMessage("""{"type":"hello_ok","deviceId":"d_1","label":null}""")
        assertEquals("tok", store.deviceToken)
        core.onMessage("""{"type":"hello_ok","deviceId":"d_1","label":null,"deviceToken":"tok2"}""")
        assertEquals("tok2", store.deviceToken)
        assertTrue(core.registered)
        core.onClosed()
        core.onOpen()
        assertEquals("tok2", wire.ofType("hello").last().str("deviceToken"))
    }

    @Test
    fun `sends a heartbeat on registration and then every 5 s`() {
        core.onOpen()
        core.onMessage("""{"type":"hello_ok","deviceId":"d_1","label":null}""")
        assertEquals(1, wire.ofType("heartbeat").size)
        run(4000)
        assertEquals(1, wire.ofType("heartbeat").size)
        run(1000)
        assertEquals(2, wire.ofType("heartbeat").size)
        val hb = wire.ofType("heartbeat").last()
        assertEquals("80", hb.str("headsetBattery"))
        assertEquals("com.oculus.vrshell", hb.str("foregroundPackage"))
        assertNull("unknown controller battery is left out", hb["controllerBattery"])
    }

    @Test
    fun `sends nothing but hello before the server accepts it`() {
        core.onOpen()
        run(10_000)
        assertEquals(listOf("hello"), wire.sent.map { it.str("type") })
    }

    @Test
    fun `ignores malformed frames and unknown types`() {
        registered()
        core.onMessage("not json")
        core.onMessage("""{"type":"something_new","commandId":"c_9","extra":1}""")
        assertEquals("error", wire.ofType("ack").single().str("status")) // unknown command still acked
        core.onMessage("""{"type":"something_new"}""") // no commandId: ignored
        assertEquals(1, wire.sent.size)
    }

    // ---- state changes ----

    @Test
    fun `reports a foreground change immediately as state, not waiting for the heartbeat`() {
        registered()
        platform.foreground = "com.Icosa.OpenBrush"
        run(2000)
        val state = wire.ofType("state").single()
        assertEquals("com.Icosa.OpenBrush", state.str("foregroundPackage"))
    }

    @Test
    fun `battery level alone waits for the heartbeat`() {
        registered()
        run(2000)
        platform.battery = 79
        run(2000)
        assertTrue(wire.ofType("state").isEmpty())
    }

    @Test
    fun `removed only after the display has been off for 20 s, worn again at once`() {
        registered()
        run(2000) // first sample: worn
        wire.clear()
        platform.displayOn = false
        run(19_000) // the first tick notices the display is off; 20 s from then
        assertTrue(wire.ofType("event").none { it.str("kind") == "removed" })
        run(2000)
        assertEquals("removed", wire.ofType("event").single().str("kind"))
        assertEquals("removed", wire.ofType("state").last().str("proximity"))

        wire.clear()
        platform.displayOn = true
        run(1000)
        assertEquals("worn", wire.ofType("event").single().str("kind"))
        assertEquals("worn", wire.ofType("state").last().str("proximity"))
    }

    @Test
    fun `a short display-off blip is not a removal`() {
        registered()
        run(2000)
        platform.displayOn = false
        run(10_000)
        platform.displayOn = true
        run(15_000)
        assertTrue(wire.ofType("event").isEmpty())
    }

    // ---- commands ----

    @Test
    fun `launches an app, acks ok, reports launch_started and the new foreground`() {
        registered()
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        assertEquals("launchApp com.Icosa.OpenBrush", platform.calls.last())
        val ack = wire.ofType("ack").single()
        assertEquals("c_1", ack.str("commandId"))
        assertEquals("ok", ack.str("status"))
        assertEquals("launch_started", wire.ofType("event").single().str("kind"))
        run(2000)
        val state = wire.ofType("state").last()
        assertEquals("com.Icosa.OpenBrush", state.str("foregroundPackage"))
        assertEquals("a_1", state.str("activityId"))
    }

    @Test
    fun `missing app is acked not_installed`() {
        registered()
        launch("c_1", """{"type":"app","packageName":"com.example.missing","label":"X"}""")
        val ack = wire.ofType("ack").single()
        assertEquals("not_installed", ack.str("status"))
        assertTrue(wire.ofType("event").isEmpty())
    }

    @Test
    fun `url opens in the browser and video in our own player`() {
        registered()
        launch("c_1", """{"type":"url","url":"https://example.org/xr","label":"XR"}""")
        launch("c_2", """{"type":"video","videoPath":"/sdcard/Movies/a.mp4","label":"Intro"}""")
        launch("c_3", """{"type":"video","videoPath":"/nowhere/b.mp4","label":"Gone"}""")
        assertEquals(listOf("ok", "ok", "not_installed"), wire.ofType("ack").map { it.str("status") })
        assertEquals(listOf("openUrl https://example.org/xr", "playVideo /sdcard/Movies/a.mp4", "playVideo /nowhere/b.mp4"), platform.calls)
    }

    @Test
    fun `app that leaves the foreground within 5 s is reported as launch_failed`() {
        registered()
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        run(2000) // seen in front
        platform.foreground = "com.oculus.vrshell" // crashed back to home
        run(2000)
        val failed = wire.ofType("event").single { it.str("kind") == "launch_failed" }
        assertEquals("a_1", failed.str("activityId"))
    }

    @Test
    fun `app that never reaches the foreground is reported as launch_failed after 5 s`() {
        registered()
        platform.launchesReachForeground = false
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        run(4000)
        assertTrue(wire.ofType("event").none { it.str("kind") == "launch_failed" })
        run(2000)
        assertEquals(1, wire.ofType("event").count { it.str("kind") == "launch_failed" })
    }

    @Test
    fun `leaving the app after 5 s is not a crash`() {
        registered()
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        run(6000)
        platform.foreground = "com.oculus.vrshell"
        run(4000)
        assertTrue(wire.ofType("event").none { it.str("kind") == "launch_failed" })
    }

    @Test
    fun `stop closes content, clears the activity and acks`() {
        registered()
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        run(2000)
        assertEquals("a_1", wire.ofType("state").last().str("activityId"))
        core.onMessage("""{"type":"stop","commandId":"c_2"}""")
        assertEquals("stopContent", platform.calls.last())
        assertEquals("ok", wire.ofType("ack").last().str("status"))
        run(2000)
        val state = wire.ofType("state").last()
        assertEquals("com.oculus.vrshell", state.str("foregroundPackage"))
        assertNull(state["activityId"])
        // stopping inside the crash window must not look like a crash
        run(6000)
        assertTrue(wire.ofType("event").none { it.str("kind") == "launch_failed" })
    }

    @Test
    fun `message, label and reboot prompt reach the platform and are acked`() {
        registered()
        core.onMessage("""{"type":"message","commandId":"c_1","text":"Take the headset off","seconds":120}""")
        core.onMessage("""{"type":"set_label","commandId":"c_2","label":"Headset 12"}""")
        core.onMessage("""{"type":"reboot_prompt","commandId":"c_3"}""")
        assertEquals(listOf("showMessage Take the headset off 60", "label Headset 12", "promptReboot"), platform.calls)
        assertEquals("Headset 12", store.label)
        assertEquals(listOf("ok", "ok", "ok"), wire.ofType("ack").map { it.str("status") })
    }

    @Test
    fun `platform failure is acked as error, not a crash of the agent`() {
        val throwing = object : Platform by FakePlatform() {
            override fun showMessage(text: String, seconds: Int) = throw IllegalStateException("no window")
        }
        store = FakeStore()
        wire = Wire0()
        clock = Clock()
        core = AgentCore(throwing, wire, { DeviceInfo("S", "v", "f", null) }, store, "secret", { clock.now })
        registered()
        core.onMessage("""{"type":"message","commandId":"c_1","text":"hi","seconds":5}""")
        val ack = wire.ofType("ack").single()
        assertEquals("error", ack.str("status"))
        assertEquals("no window", ack.str("detail"))
    }

    @Test
    fun `announces a shutdown with the current activity, but only once registered`() {
        core.onOpen()
        core.onShutdown()
        assertTrue("nothing before registration", wire.ofType("event").isEmpty())
        core.onMessage("""{"type":"registered","deviceId":"d_1","deviceToken":"tok","label":null}""")
        launch("c_1", """{"type":"app","packageName":"com.Icosa.OpenBrush","label":"Open Brush"}""")
        wire.clear()
        core.onShutdown()
        val e = wire.ofType("event").single()
        assertEquals("shutting_down", e.str("kind"))
        assertEquals("a_1", e.str("activityId"))
    }

    @Test
    fun `without usage access the foreground is left out rather than guessed`() {
        platform.usageAccess = false
        registered()
        run(5000)
        assertNull(wire.ofType("heartbeat").last()["foregroundPackage"])
        assertFalse(platform.hasUsageAccess())
    }
}
