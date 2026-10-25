package io.github.fenlor.vrfleet.agent.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * The real AgentCore + AgentRunner (OkHttp WebSocket) against a running control server, driven
 * through the server's REST API like the dashboard does. Skipped unless these are set:
 *
 *   VRFLEET_TEST_HTTP=http://127.0.0.1:8080  VRFLEET_TEST_SECRET=<enrolment secret>
 *   VRFLEET_TEST_EMAIL=<admin email>  VRFLEET_TEST_PASSWORD=<their password>
 *
 * The admin must be able to sign in without a code: run it against a server started with
 * ADMIN_TOTP=optional (a throwaway test instance). It registers one extra device (serial
 * JVMTEST-...) in that server's database.
 */
class ServerIntegrationTest {
    private val http = System.getenv("VRFLEET_TEST_HTTP")
    private val email = System.getenv("VRFLEET_TEST_EMAIL")
    private val password = System.getenv("VRFLEET_TEST_PASSWORD")
    private val secret = System.getenv("VRFLEET_TEST_SECRET")
    private val client = OkHttpClient()

    /** Session token from signing in (sent back as a bearer, which the server also accepts). */
    private val session: String by lazy {
        val body = buildJsonObject { put("email", email); put("password", password) }
        val req = Request.Builder()
            .url("$http/api/v1/auth/login")
            .post(body.toString().toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(req).execute().use { r ->
            check(r.isSuccessful) { "sign-in -> ${r.code}: ${r.body!!.string()}" }
            Regex("vrf_session=([^;]+)").find(r.header("set-cookie").orEmpty())!!.groupValues[1]
        }
    }

    private fun api(method: String, path: String, body: JsonObject? = null): String {
        val req = Request.Builder()
            .url("$http/api/v1$path")
            .header("authorization", "Bearer $session")
            .method(method, body?.toString()?.toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(req).execute().use { r ->
            val text = r.body!!.string()
            check(r.isSuccessful) { "$method $path -> ${r.code}: $text" }
            return text
        }
    }

    private fun waitFor(what: String, timeoutMs: Long = 10_000, cond: () -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (cond()) return
            Thread.sleep(100)
        }
        throw AssertionError("timed out waiting for $what")
    }

    @Test
    fun `agent registers, reports state and handles a launch and stop from the server`() {
        assumeTrue(
            "set VRFLEET_TEST_HTTP, VRFLEET_TEST_SECRET, VRFLEET_TEST_EMAIL and VRFLEET_TEST_PASSWORD to run",
            http != null && secret != null && email != null && password != null,
        )

        val platform = FakePlatform()
        val store = FakeStore()
        val serial = "JVMTEST-${System.currentTimeMillis() % 100000}"
        val runner = AgentRunner(
            serverUrl = { http!!.replaceFirst("http", "ws") + "/ws/device" },
            makeCore = { t -> AgentCore(platform, t, { DeviceInfo(serial, "0.1.0-jvmtest", "test", "127.0.0.1") }, store, secret!!) },
            log = { println("agent: $it") },
        )
        runner.start()
        try {
            waitFor("registration") { runner.core.registered }
            val deviceId = store.deviceId!!

            val device = { wireJson.parseToJsonElement(api("GET", "/devices")).jsonArray.map { it.jsonObject }.single { it.str("id") == deviceId } }
            waitFor("server sees it online") { device().str("online") == "true" }
            assertEquals("80", device().str("headsetBattery"))

            val room = wireJson.parseToJsonElement(
                api("POST", "/rooms", buildJsonObject {
                    put("name", "JVM agent test $serial")
                    put("deviceIds", buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive(deviceId)) })
                }),
            ).jsonObject
            val activity = wireJson.parseToJsonElement(
                api("POST", "/activities", buildJsonObject {
                    put("type", "app"); put("label", "Open Brush (test)"); put("packageName", "com.Icosa.OpenBrush")
                }),
            ).jsonObject

            val launch = wireJson.parseToJsonElement(
                api("POST", "/rooms/${room.str("id")}/launch", buildJsonObject { put("activityId", activity.str("id")) }),
            ).jsonObject
            val result = (launch["results"] as JsonArray).single().jsonObject
            assertEquals("ok", result.str("status"))
            assertEquals("launchApp com.Icosa.OpenBrush", platform.calls.last())
            waitFor("server sees it on task") { device().str("onTask") == "true" }

            val stop = wireJson.parseToJsonElement(api("POST", "/rooms/${room.str("id")}/stop", buildJsonObject {})).jsonObject
            assertEquals("ok", ((stop["results"] as JsonArray).single().jsonObject).str("status"))
            waitFor("server sees it back home") { device().str("onTask") == "false" && device().str("foregroundPackage") == "com.oculus.vrshell" }

            api("DELETE", "/rooms/${room.str("id")}")
            api("DELETE", "/activities/${activity.str("id")}")
        } finally {
            runner.stop()
        }
    }
}
