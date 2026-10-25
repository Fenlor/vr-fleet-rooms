package io.github.fenlor.vrfleet.agent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.time.Instant

/**
 * Wire format shared with the control server (server/src/protocol.ts). Every message is JSON with a
 * `type` and an ISO-8601 `at`. Unknown fields and types are ignored, so agent and server can be
 * upgraded independently. Unknown telemetry values are left out rather than sent as null.
 */
val wireJson = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
}

@Serializable
data class ControllerBattery(val l: Int?, val r: Int?)

@Serializable
data class Telemetry(
    val headsetBattery: Int? = null,
    val charging: Boolean? = null,
    val controllerBattery: ControllerBattery? = null,
    val wifiRssi: Int? = null,
    val foregroundPackage: String? = null,
    val activityId: String? = null,
    val proximity: String = "unknown",
)

@Serializable
data class ActivityPayload(
    val type: String,
    val label: String = "",
    val packageName: String? = null,
    val url: String? = null,
    val videoPath: String? = null,
)

/** Any server -> device message; fields not used by a type are null. */
@Serializable
data class Incoming(
    val type: String,
    val commandId: String? = null,
    val activityId: String? = null,
    val activity: ActivityPayload? = null,
    val text: String? = null,
    val seconds: Int? = null,
    val label: String? = null,
    val deviceId: String? = null,
    val deviceToken: String? = null,
)

object Wire {
    fun now(clockMs: Long): String = Instant.ofEpochMilli(clockMs).toString()

    fun parse(text: String): Incoming? = try {
        wireJson.decodeFromString(Incoming.serializer(), text)
    } catch (e: Exception) {
        null // malformed: ignore, like an unknown type
    }

    fun hello(at: Long, info: DeviceInfo, token: String?, enrolmentSecret: String, usageAccess: Boolean): String =
        buildJsonObject {
            put("type", "hello")
            put("at", now(at))
            put("serial", info.serial)
            put("agentVersion", info.agentVersion)
            put("firmware", info.firmware)
            info.ip?.let { put("ip", it) }
            if (token != null) put("deviceToken", token) else put("enrolmentSecret", enrolmentSecret)
            put("usageAccess", usageAccess)
        }.toString()

    fun telemetry(type: String, at: Long, t: Telemetry): String {
        val body = wireJson.encodeToJsonElement(t).jsonObject
        return JsonObject(mapOf("type" to JsonPrimitive(type), "at" to JsonPrimitive(now(at))) + body).toString()
    }

    fun ack(at: Long, commandId: String, status: String, detail: String? = null): String = buildJsonObject {
        put("type", "ack")
        put("at", now(at))
        put("commandId", commandId)
        put("status", status)
        detail?.let { put("detail", it.take(500)) }
    }.toString()

    fun event(at: Long, kind: String, activityId: String?, detail: String? = null): String = buildJsonObject {
        put("type", "event")
        put("at", now(at))
        put("kind", kind)
        activityId?.let { put("activityId", it) }
        detail?.let { put("detail", it.take(500)) }
    }.toString()
}
