/**
 * Realtime message schema (spec: "Realtime message schema").
 * Every message is JSON with `type` and an ISO-8601 `at`. Unknown types are ignored so agent and
 * server can be upgraded independently.
 *
 * Additions to the spec, to be folded back into it:
 *  - hello may carry `enrolmentSecret` instead of `deviceToken` (first registration); the server
 *    replies `registered` with the new token, or `hello_ok` for a known token.
 *  - token rotation: `hello_ok` may carry a new `deviceToken`, at connect or mid-connection; the
 *    agent stores it. The old token keeps working until the agent has used the new one.
 *  - event kind `launch_failed`: the agent acks a launch as soon as it has started it (within the
 *    3 s ack window) and reports a crash within 5 s as this event (resolves the 3 s vs 5 s issue).
 */
import { z } from "zod";

const at = z.string().optional();
const battery = z.number().min(0).max(100);

// Unknown values may be left out or sent as null; both mean "unknown".
export const Telemetry = z.object({
  headsetBattery: battery.nullish(),
  charging: z.boolean().nullish(),
  controllerBattery: z.object({ l: battery.nullish().default(null), r: battery.nullish().default(null) }).nullish(),
  wifiRssi: z.number().nullish(),
  foregroundPackage: z.string().nullish(),
  activityId: z.string().nullish(),
  proximity: z.enum(["worn", "removed", "unknown"]).optional(),
});
export type Telemetry = z.infer<typeof Telemetry>;

export const Hello = z.object({
  type: z.literal("hello"),
  at,
  serial: z.string().min(1).max(64),
  agentVersion: z.string().max(64),
  firmware: z.string().max(64),
  ip: z.string().max(64).optional(),
  deviceToken: z.string().optional(),
  enrolmentSecret: z.string().optional(),
});
export type Hello = z.infer<typeof Hello>;

export const AckStatus = z.enum(["ok", "not_installed", "launch_failed", "error"]);
export type AckStatus = z.infer<typeof AckStatus>;

export const DeviceMessage = z.discriminatedUnion("type", [
  Telemetry.extend({ type: z.literal("heartbeat"), at }),
  Telemetry.extend({ type: z.literal("state"), at }),
  z.object({
    type: z.literal("ack"),
    at,
    commandId: z.string(),
    status: AckStatus,
    detail: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("event"),
    at,
    kind: z.enum(["launch_started", "returned_home", "removed", "worn", "low_memory", "launch_failed", "shutting_down"]),
    activityId: z.string().nullable().optional(),
    detail: z.string().max(500).optional(),
  }),
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;

const KNOWN_DEVICE_TYPES = new Set(["hello", "heartbeat", "state", "ack", "event"]);

/** Parse a device frame. Returns null for unknown types (ignored); throws on malformed known types. */
export function parseDeviceMessage(raw: string): DeviceMessage | Hello | null {
  const obj = JSON.parse(raw) as { type?: unknown };
  if (typeof obj?.type !== "string" || !KNOWN_DEVICE_TYPES.has(obj.type)) return null;
  return obj.type === "hello" ? Hello.parse(obj) : DeviceMessage.parse(obj);
}

// ---- server -> device ------------------------------------------------------

export type ActivityPayload =
  | { type: "app"; packageName: string; label: string }
  | { type: "url"; url: string; label: string }
  | { type: "video"; videoPath: string; label: string };

export type ServerToDevice =
  | { type: "registered"; deviceId: string; deviceToken: string; label: string | null }
  | { type: "hello_ok"; deviceId: string; label: string | null; deviceToken?: string }
  | { type: "launch"; commandId: string; activityId: string; activity: ActivityPayload }
  | { type: "stop"; commandId: string }
  | { type: "message"; commandId: string; text: string; seconds: number }
  | { type: "set_label"; commandId: string; label: string }
  | { type: "reboot_prompt"; commandId: string }
  | { type: "ping" };

export type CommandType = "launch" | "stop" | "message" | "set_label" | "reboot_prompt";

export function stamp<T extends object>(msg: T): T & { at: string } {
  return { ...msg, at: new Date().toISOString() };
}
