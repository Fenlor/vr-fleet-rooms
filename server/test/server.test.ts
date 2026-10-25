import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOME, LAB_APPS } from "../sim/headset.js";
import { harness, SERVICE, sleep, type Harness } from "./helpers.js";

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

async function appActivity(packageName = LAB_APPS[0]!) {
  return (await h.api("POST", "/api/v1/activities", { type: "app", label: "VR Tour", packageName })).body;
}

describe("auth", () => {
  it("rejects the API and dashboard socket without the admin token", async () => {
    expect((await h.api("GET", "/health", undefined, null)).status).toBe(200);
    expect((await h.api("GET", "/api/v1/devices", undefined, null)).status).toBe(401);
    expect((await h.api("GET", "/api/v1/devices", undefined, "wrong")).status).toBe(401);
    const ws = new WebSocket(h.server.url.replace("http", "ws") + "/ws/dashboard?token=wrong");
    const code = await new Promise((r) => ws.once("unexpected-response", (_q, res) => r(res.statusCode)));
    expect(code).toBe(401);
  });

  it("registers with the enrolment secret, then reconnects with its token as the same device", async () => {
    const a = h.sim("Q1");
    await a.start();
    expect(a.token).toBeTruthy();
    const firstId = a.deviceId;
    a.stop();

    const again = h.sim("Q1", { deviceToken: a.token });
    await again.start();
    expect(again.deviceId).toBe(firstId);
    expect((await h.api("GET", "/api/v1/devices")).body).toHaveLength(1);
  });

  it("refuses a wrong enrolment secret and a token used with another serial", async () => {
    const closeCode = (opts: object) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(h.server.url.replace("http", "ws") + "/ws/device");
        ws.on("open", () => ws.send(JSON.stringify({ type: "hello", serial: "X", agentVersion: "1", firmware: "1", ...opts })));
        ws.on("close", (code) => resolve(code));
      });
    expect(await closeCode({ enrolmentSecret: "nope" })).toBe(4003);

    const a = h.sim("Q1");
    await a.start();
    expect(await closeCode({ deviceToken: a.token })).toBe(4003); // serial "X" != "Q1"
  });
});

describe("launch", () => {
  it("fans out to a room and reports ok / not_installed / timeout / offline per device", async () => {
    const ok1 = h.sim("OK1");
    const ok2 = h.sim("OK2");
    const missing = h.sim("MISSING", { installed: [] });
    const silent = h.sim("SILENT", { silent: true });
    const gone = h.sim("GONE");
    await Promise.all([ok1, ok2, missing, silent, gone].map((s) => s.start()));
    gone.stop();
    await sleep(800); // past offlineMs, so GONE is offline

    const ids = [ok1, ok2, missing, silent, gone].map((s) => s.deviceId!);
    const room = (await h.api("POST", "/api/v1/rooms", { name: "Lab A", deviceIds: ids })).body;
    const act = await appActivity();

    const t0 = Date.now();
    const res = await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id });
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(1500); // returns once all settle (ack timeout 300 ms), not at the 1.5 s cap
    const byId = Object.fromEntries(res.body.results.map((r: any) => [r.deviceId, r.status]));
    expect(byId).toEqual({
      [ok1.deviceId!]: "ok",
      [ok2.deviceId!]: "ok",
      [missing.deviceId!]: "not_installed",
      [silent.deviceId!]: "timeout",
      [gone.deviceId!]: "offline",
    });
    expect(ok1.foreground).toBe(LAB_APPS[0]);

    // The session records the launch and every ack.
    const sessions = (await h.api("GET", `/api/v1/sessions?roomId=${room.id}`)).body;
    expect(sessions).toHaveLength(1);
    const types = sessions[0].events.map((e: any) => e.type);
    expect(types.filter((t: string) => t === "launch")).toHaveLength(1);
    expect(types.filter((t: string) => t === "ack").length).toBeGreaterThanOrEqual(4);
  });

  it("targets only the chosen devices and rejects devices outside the room", async () => {
    const a = h.sim("A");
    const b = h.sim("B");
    await Promise.all([a.start(), b.start()]);
    const room = (await h.api("POST", "/api/v1/rooms", { name: "R", deviceIds: [a.deviceId] })).body;
    const act = await appActivity();

    const res = await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id, deviceIds: [a.deviceId] });
    expect(res.body.results).toEqual([{ deviceId: a.deviceId, status: "ok" }]);
    expect(b.received).toHaveLength(0);

    const bad = await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id, deviceIds: [b.deviceId] });
    expect(bad.status).toBe(400);
  });

  it("tracks on task: launched app in front, off task when the user leaves, cleared by stop", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    const room = (await h.api("POST", "/api/v1/rooms", { name: "R", deviceIds: [a.deviceId] })).body;
    const act = await appActivity();

    const onTask = dash.next((m) => m.type === "device_state" && m.deviceId === a.deviceId && m.onTask === true);
    await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id });
    await onTask;

    const offTask = dash.next((m) => m.type === "device_state" && m.onTask === false);
    a.setForeground(HOME); // participant pressed the system button
    await offTask;

    a.setForeground(LAB_APPS[0]!);
    await dash.next((m) => m.type === "device_state" && m.onTask === true);
    const cleared = dash.next((m) => m.type === "device_state" && m.currentActivity === null);
    const stop = await h.api("POST", `/api/v1/rooms/${room.id}/stop`, {});
    expect(stop.body.results[0].status).toBe("ok");
    await cleared;
    expect(a.foreground).toBe(HOME);
  });
});

describe("dashboard and alerts", () => {
  it("sends a snapshot, then deltas with only the changed fields", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    const snap = await dash.waitFor((m) => m.type === "snapshot");
    expect(snap.devices).toHaveLength(1);
    expect(snap.devices[0]).toMatchObject({ serial: "A", online: true, headsetBattery: 80, atHome: true });

    const delta = dash.next((m) => m.type === "device_state" && "foregroundPackage" in m);
    a.setForeground(LAB_APPS[1]!);
    const d = await delta;
    expect(d.foregroundPackage).toBe(LAB_APPS[1]);
    expect(d).not.toHaveProperty("headsetBattery"); // unchanged
  });

  it("marks a silent device offline after the timeout and opens/closes an offline alert", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    const token = a.token;

    const offline = dash.next((m) => m.type === "device_state" && m.online === false, 3000);
    const alertOpen = dash.next((m) => m.type === "alert" && m.metric === "offline" && m.open, 3000);
    a.stop();
    await Promise.all([offline, alertOpen]);

    const alertClose = dash.next((m) => m.type === "alert" && m.metric === "offline" && !m.open);
    await h.sim("A", { deviceToken: token }).start();
    await alertClose;
  });

  it("treats a headset that goes quiet after being taken off as asleep, without an offline alert", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    a.setWorn(false); // participant took it off; the agent then sleeps and stops heartbeating
    await dash.next((m) => m.type === "device_state" && m.proximity === "removed");
    const asleep = dash.next((m) => m.type === "device_state" && m.online === false, 3000);
    a.stop();
    expect(await asleep).toMatchObject({ online: false, presence: "asleep" });
    await sleep(300);
    expect(dash.messages.some((m) => m.type === "alert" && m.metric === "offline")).toBe(false);

    const back = dash.next((m) => m.type === "device_state" && m.online === true);
    await h.sim("A", { deviceToken: a.token }).start();
    expect(await back).toMatchObject({ presence: "online" });
  });

  it("shows powered off at once when the agent announces a shutdown", async () => {
    const a = h.sim("P");
    await a.start();
    const dash = await h.dashboard();
    a.setWorn(false);
    await dash.next((m) => m.type === "device_state" && m.proximity === "removed");
    const t0 = Date.now();
    const off = dash.next((m) => m.type === "device_state" && m.online === false, 2000);
    a.powerOff();
    expect(await off).toMatchObject({ presence: "powered_off" });
    expect(Date.now() - t0).toBeLessThan(500); // not the 30 s heartbeat timeout
    await sleep(300);
    expect(dash.messages.some((m) => m.type === "alert" && m.metric === "offline")).toBe(false);
  });

  it("moves an asleep headset to unreachable when it stops answering on the network, and back", async () => {
    const a = h.sim("U");
    await a.start();
    const dash = await h.dashboard();
    a.setWorn(false);
    await dash.next((m) => m.type === "device_state" && m.proximity === "removed");
    const asleep = dash.next((m) => m.type === "device_state" && m.presence === "asleep", 3000);
    a.stop();
    await asleep;
    // The capture host reports the headset no longer answers at its IP (powered off unannounced / out of range).
    const gone = dash.next((m) => m.type === "device_state" && m.presence === "unreachable");
    expect((await h.api("POST", `/api/v1/devices/${a.deviceId}/adb`, { reachable: false, onNetwork: false }, SERVICE)).status).toBe(204);
    await gone;
    const answering = dash.next((m) => m.type === "device_state" && m.presence === "asleep");
    await h.api("POST", `/api/v1/devices/${a.deviceId}/adb`, { reachable: false, onNetwork: true }, SERVICE);
    await answering;
  });

  it("still alerts when a worn headset goes quiet", async () => {
    const a = h.sim("B");
    await a.start();
    const dash = await h.dashboard();
    const offline = dash.next((m) => m.type === "device_state" && m.online === false, 3000);
    a.stop();
    expect(await offline).toMatchObject({ presence: "offline" });
    await dash.waitFor((m) => m.type === "alert" && m.metric === "offline" && m.open);
  });

  it("does not flap offline on a short Wi-Fi drop", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    a.dropNetwork(200); // shorter than offlineMs (600 ms)
    await sleep(1500);
    expect(dash.messages.some((m) => m.type === "device_state" && m.online === false)).toBe(false);
    expect(a.connected).toBe(true);
  });

  it("opens a low battery alert, re-fires only after a further 5 points, closes when charged", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    const isBatt = (m: any) => m.type === "alert" && m.metric === "headsetBattery";

    a.setBattery(18);
    const opened = await dash.next(isBatt);
    expect(opened).toMatchObject({ open: true, value: 18, severity: "warning" });

    a.setBattery(14); // only 4 below 18: no re-fire
    await sleep(300);
    expect(dash.messages.filter(isBatt)).toHaveLength(1);

    a.setBattery(13);
    const refired = await dash.next(isBatt);
    expect(refired).toMatchObject({ open: true, value: 13, alertId: opened.alertId });

    a.setBattery(50);
    expect(await dash.next(isBatt)).toMatchObject({ open: false, alertId: opened.alertId });
  });

  it("alerts per controller side and ignores a controller that reports no level", async () => {
    const a = h.sim("A");
    await a.start();
    const dash = await h.dashboard();
    a.setBattery(80, { l: 10, r: null });
    const al = await dash.next((m) => m.type === "alert" && m.metric === "controllerBattery");
    expect(al).toMatchObject({ side: "l", open: true, value: 10 });
    await sleep(300);
    expect(dash.messages.filter((m) => m.type === "alert" && m.side === "r")).toHaveLength(0);
  });
});

describe("rooms and devices", () => {
  it("renames a device and pushes the new label to the headset", async () => {
    const a = h.sim("A");
    await a.start();
    const res = await h.api("PATCH", `/api/v1/devices/${a.deviceId}`, { label: "Headset 07" });
    expect(res.body.label).toBe("Headset 07");
    await sleep(200);
    expect(a.label).toBe("Headset 07");
  });

  it("validates request bodies", async () => {
    expect((await h.api("POST", "/api/v1/rooms", { name: "" })).status).toBe(400);
    expect((await h.api("POST", "/api/v1/activities", { type: "url", label: "x", url: "javascript:alert(1)" })).status).toBe(400);
    expect((await h.api("POST", "/api/v1/activities", { type: "app", label: "x", packageName: "bad name" })).status).toBe(400);
    expect((await h.api("POST", "/api/v1/rooms/r_nope/launch", { activityId: "a_nope" })).status).toBe(404);
  });

  it("creates, edits and deletes a room", async () => {
    const a = h.sim("A");
    await a.start();
    const room = (await h.api("POST", "/api/v1/rooms", { name: "Lab A" })).body;
    expect(room.deviceIds).toEqual([]);
    const patched = (await h.api("PATCH", `/api/v1/rooms/${room.id}`, { name: "Lab B", deviceIds: [a.deviceId, "d_unknown"] })).body;
    expect(patched).toMatchObject({ name: "Lab B", deviceIds: [a.deviceId] });
    expect((await h.api("DELETE", `/api/v1/rooms/${room.id}`)).status).toBe(204);
    expect((await h.api("GET", "/api/v1/rooms")).body).toEqual([]);
  });
});

describe("screen limit", () => {
  it("tells dashboards the live-screen limit and only honours that many watched headsets", async () => {
    h.cfg.maxScreens = 2;
    const dash = await h.dashboard();
    expect((await dash.waitFor((m) => m.type === "snapshot")).limits).toEqual({ maxScreens: 2 });
    await h.api("POST", "/api/v1/stream/watch", { deviceIds: ["d_a", "d_b", "d_c"] });
    expect((await h.api("GET", "/api/v1/stream/wanted", undefined, SERVICE)).body.deviceIds).toEqual(["d_a", "d_b"]);
  });

  it("streams each headset at the best quality any dashboard asks for, and drops what a tab stops showing", async () => {
    const wanted = async () => (await h.api("GET", "/api/v1/stream/wanted", undefined, SERVICE)).body.streams;
    await h.api("POST", "/api/v1/stream/watch", { viewer: "tab1", deviceIds: ["d_a", "d_b"], quality: { d_a: "full" } });
    await h.api("POST", "/api/v1/stream/watch", { viewer: "tab2", deviceIds: ["d_b"], quality: { d_b: "medium" } });
    expect(await wanted()).toEqual([
      { deviceId: "d_a", quality: "full" },
      { deviceId: "d_b", quality: "medium" },
    ]);
    // tab1 now shows only d_b: d_a is no longer wanted at all.
    await h.api("POST", "/api/v1/stream/watch", { viewer: "tab1", deviceIds: ["d_b"], quality: { d_b: "large" } });
    expect(await wanted()).toEqual([{ deviceId: "d_b", quality: "large" }]);
    // An empty list stops that tab's streams.
    await h.api("POST", "/api/v1/stream/watch", { viewer: "tab1", deviceIds: [] });
    await h.api("POST", "/api/v1/stream/watch", { viewer: "tab2", deviceIds: [] });
    expect(await wanted()).toEqual([]);
    expect((await h.api("POST", "/api/v1/stream/watch", { deviceIds: ["d_a"], quality: { d_a: "ultra" } })).status).toBe(400);
  });

  it("puts no limit on how many headsets a room holds", async () => {
    h.cfg.maxScreens = 2;
    const sims = ["R1", "R2", "R3"].map((s) => h.sim(s));
    await Promise.all(sims.map((s) => s.start()));
    const room = (await h.api("POST", "/api/v1/rooms", { name: "Big", deviceIds: sims.map((s) => s.deviceId) })).body;
    expect(room.deviceIds).toHaveLength(3);
  });
});

describe("screen stream tokens", () => {
  it("is off without LiveKit settings", async () => {
    expect((await h.api("GET", "/api/v1/stream/token")).status).toBe(503);
  });

  it("issues a short-lived, subscribe-only LiveKit token signed with the API secret", async () => {
    const { createHmac } = await import("node:crypto");
    h.cfg.livekit = { url: "ws://127.0.0.1:7880", apiKey: "APItest", apiSecret: "s".repeat(40), room: "fleet" };
    const res = await h.api("GET", "/api/v1/stream/token");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ url: "ws://127.0.0.1:7880", room: "fleet" });
    const [header, payload, sig] = res.body.token.split(".");
    expect(createHmac("sha256", "s".repeat(40)).update(`${header}.${payload}`).digest("base64url")).toBe(sig);
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims.iss).toBe("APItest");
    expect(claims.video).toMatchObject({ room: "fleet", roomJoin: true, canSubscribe: true, canPublish: false });
    expect(claims.exp - claims.nbf).toBeLessThanOrEqual(310);
    expect((await h.api("GET", "/api/v1/stream/token", undefined, null)).status).toBe(401);
  });
});
