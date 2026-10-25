import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SERVICE, harness, sleep, type Harness } from "../../server/test/helpers.js";
import { LAB_APPS } from "../../server/sim/headset.js";
import { FakeAdb } from "./fakes.js";
import { startCaptureHost, type CaptureHost } from "../src/host.js";
import { httpControlServer } from "../src/linker.js";

let h: Harness;
let adb: FakeAdb;
let host: CaptureHost;

beforeEach(async () => {
  h = await harness();
  adb = new FakeAdb();
  host = await startCaptureHost(
    { host: "127.0.0.1", port: 0, token: SERVICE, adbPort: 5555, pollMs: 100 },
    adb,
    httpControlServer(h.server.url, SERVICE),
    () => {},
  );
  h.cfg.captureUrl = host.url;
});

afterEach(async () => {
  await host.close();
  await h.close();
});

const device = async (id: string) => (await h.api("GET", "/api/v1/devices")).body.find((d: any) => d.id === id);

async function until<T>(what: string, f: () => Promise<T | undefined | false>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A simulated headset, registered, with its IP as the server sees it. */
async function headset(serial: string) {
  const s = h.sim(serial);
  await s.start();
  const ip = (await device(s.deviceId!)).ip as string;
  return { sim: s, id: s.deviceId!, ip };
}

describe("linking agents to ADB", () => {
  it("reports the real serial and reachability for a headset with Wi-Fi ADB on", async () => {
    const q = await headset("aid-123");
    adb.open.set(q.ip, "1WMHHTEST0AB12");
    const d = await until("adb linked", async () => {
      const d = await device(q.id);
      return d.adbReachable === true && d;
    });
    expect(d.adbSerial).toBe("1WMHHTEST0AB12");
    expect(d.serial).toBe("aid-123"); // the agent's own id is unchanged
    expect(d.label).toBe("AB12"); // named as HMS names it
  });

  it("reports a headset with Wi-Fi ADB off as unreachable, and picks it up once re-armed", async () => {
    const q = await headset("aid-456");
    await until("reported unreachable", async () => (await device(q.id)).adbReachable === false);
    adb.open.set(q.ip, "1WMHHTEST0000X"); // plugged in and re-armed
    await until("reported reachable", async () => (await device(q.id)).adbReachable === true);
  });

  it("keeps a reachable headset through one slow probe; silence drops the link but isn't reported as needing a re-arm", async () => {
    const q = await headset("aid-slow");
    adb.open.set(q.ip, "1WMHHTESTSLOW1");
    await until("reported reachable", async () => (await device(q.id)).adbReachable === true);
    const reports: boolean[] = [];
    const watch = setInterval(() => void device(q.id).then((d) => reports.push(d.adbReachable)).catch(() => {}), 20);
    for (let i = 0; i < 3; i++) {
      adb.slowProbes.set(q.ip, 1); // one late answer, then fine again for a few polls (pollMs 100)
      await sleep(350);
    }
    clearInterval(watch);
    await sleep(50);
    expect(reports).not.toContain(false);
    adb.slowProbes.set(q.ip, 1000); // stops answering (a dozing radio): no streaming, but nothing proven
    const links = async () =>
      (await (await fetch(`${host.url}/links`, { headers: { authorization: `Bearer ${SERVICE}` } })).json()) as any[];
    await until("link down", async () => (await links()).find((l) => l.deviceId === q.id)?.reachable === false);
    await sleep(300);
    expect((await device(q.id)).adbReachable).toBe(true); // last known state kept
    adb.slowProbes.delete(q.ip);
    adb.open.delete(q.ip); // answers again, and refuses: Wi-Fi ADB really is off
    await until("reported unreachable", async () => (await device(q.id)).adbReachable === false);
  });

  it("pushes reachability changes to dashboards", async () => {
    const q = await headset("aid-789");
    const dash = await h.dashboard();
    const msg = dash.next((m) => m.type === "device_state" && m.deviceId === q.id && m.adbReachable === true);
    adb.open.set(q.ip, "1WMHHTEST0000Y");
    await msg;
  });
});

describe("ADB actions", () => {
  it("hard stop force-stops the launched app where ADB reaches; normal stop does not", async () => {
    const a = await headset("aid-a");
    const b = await headset("aid-b"); // no ADB
    adb.open.set(a.ip, "SERIALAAAA");
    await until("a linked", async () => (await device(a.id)).adbReachable === true);
    await until("b checked", async () => (await device(b.id)).adbReachable === false);

    const room = (await h.api("POST", "/api/v1/rooms", { name: "R", deviceIds: [a.id, b.id] })).body;
    const act = (await h.api("POST", "/api/v1/activities", { type: "app", label: "RB", packageName: LAB_APPS[0] })).body;

    await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id });
    const soft = (await h.api("POST", `/api/v1/rooms/${room.id}/stop`, {})).body;
    expect(soft.forceStopped).toEqual([]);
    expect(adb.calls).toEqual([]);

    await h.api("POST", `/api/v1/rooms/${room.id}/launch`, { activityId: act.id });
    const hard = (await h.api("POST", `/api/v1/rooms/${room.id}/stop`, { hard: true })).body;
    expect(hard.results.every((r: any) => r.status === "ok")).toBe(true);
    expect(hard.forceStopped).toEqual([a.id]);
    expect(adb.calls).toEqual([`force-stop ${LAB_APPS[0]} @ ${a.ip}:5555`]);
  });

  it("reboots over ADB when reachable, otherwise asks the participant", async () => {
    const a = await headset("aid-r1");
    const b = await headset("aid-r2");
    adb.open.set(a.ip, "SERIALRRR1");
    await until("a linked", async () => (await device(a.id)).adbReachable === true);
    await until("b checked", async () => (await device(b.id)).adbReachable === false);

    expect((await h.api("POST", `/api/v1/devices/${a.id}/reboot`)).body).toEqual({ method: "adb" });
    expect(adb.calls).toEqual([`reboot @ ${a.ip}:5555`]);

    const viaPrompt = (await h.api("POST", `/api/v1/devices/${b.id}/reboot`)).body;
    expect(viaPrompt.method).toBe("prompt");
    expect(viaPrompt.results[0].status).toBe("ok");
    expect(b.sim.received.map((c) => c.type)).toContain("reboot_prompt");
  });

  it("refuses requests without the token and actions on unreachable headsets", async () => {
    const q = await headset("aid-x");
    await until("checked", async () => (await device(q.id)).adbReachable === false);
    const post = (path: string, token?: string) =>
      fetch(host.url + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ package: "com.example" }),
      }).then((r) => r.status);
    expect(await post(`/devices/${q.id}/reboot`)).toBe(401);
    expect(await post(`/devices/${q.id}/reboot`, SERVICE)).toBe(409);
    expect(await post(`/devices/${q.id}/force-stop`, SERVICE)).toBe(409);
    expect(adb.calls).toEqual([]);
  });
});

describe("quiet headsets", () => {
  async function sleepingHeadset(serial: string) {
    const q = await headset(serial);
    q.sim.setWorn(false);
    await until("removed", async () => (await device(q.id)).proximity === "removed");
    q.sim.stop(); // the agent goes quiet, as in S3
    return q;
  }

  it("keeps a quiet headset that still answers on the network as asleep", async () => {
    const q = await sleepingHeadset("aid-s1");
    // Wi-Fi up, ADB off: connection refused (the fake's default without `open`)
    await until("asleep and on network", async () => {
      const d = await device(q.id);
      return d.presence === "asleep" && d.onNetwork === true;
    });
    await sleep(500);
    expect((await device(q.id)).presence).toBe("asleep");
  });

  it("marks it off or out of range once it stops answering (after two misses)", async () => {
    const q = await sleepingHeadset("aid-s2");
    await until("asleep", async () => (await device(q.id)).presence === "asleep");
    adb.silent.add(q.ip); // powered off without warning, or walked out of range
    await until("unreachable", async () => (await device(q.id)).presence === "unreachable");
    adb.silent.delete(q.ip); // back in range
    await until("asleep again", async () => (await device(q.id)).presence === "asleep");
  });
});

describe("controller battery over ADB", () => {
  it("reads it from the headset, keeps it through agent heartbeats, and clears it when ADB is lost", async () => {
    // The real agent can't read controller battery: it reports unknown.
    const sim = h.sim("CTRL1", { startController: { l: null, r: null } });
    await sim.start();
    const ip = (await device(sim.deviceId!)).ip as string;
    adb.controllerDumps.set(
      ip,
      [
        "ControllerGlue Status",
        "  Paired device: 1a2b, Type:  Right, Model: RUBY, Battery:  12%, isAttached: 0, Status: Active, ExternalStatus: CONNECTED_INACTIVE",
        "  Paired device: 3c4d, Type:  Left, Model: RUBY, Battery:  55%, isAttached: 0, Status: Active, ExternalStatus: CONNECTED_ACTIVE",
      ].join(String.fromCharCode(10)),
    );
    adb.open.set(ip, "REALCTRL1");

    await until("controller battery", async () => {
      const d = await device(sim.deviceId!);
      return d.controllerBattery?.r === 12 && d.controllerBattery;
    });
    await sleep(400); // several heartbeats with unknown controllers
    expect((await device(sim.deviceId!)).controllerBattery).toEqual({ l: 55, r: 12 });
    // 12 % is under the 15 % rule: the right controller's alert is open.
    expect(h.server.fleet.alerts.openAlerts().some((a) => a.deviceId === sim.deviceId && a.metric === "controllerBattery" && a.side === "r")).toBe(true);

    adb.open.delete(ip); // e.g. rebooted: no ADB until re-armed
    await until("cleared", async () => (await device(sim.deviceId!)).controllerBattery === null);
  });
});

