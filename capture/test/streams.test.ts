import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SERVICE, harness, sleep, type Harness } from "../../server/test/helpers.js";
import { startCaptureHost, type CaptureHost } from "../src/host.js";
import { httpControlServer } from "../src/linker.js";
import { DEFAULT_PROFILE } from "../src/streams.js";
import { FakeAdb, fakePublishers, type FakePublisher } from "./fakes.js";

let h: Harness;
let adb: FakeAdb;
let pubs: { all: FakePublisher[] };
let host: CaptureHost;

beforeEach(async () => {
  h = await harness();
  adb = new FakeAdb();
  const p = fakePublishers();
  pubs = p;
  host = await startCaptureHost(
    { host: "127.0.0.1", port: 0, token: SERVICE, adbPort: 5555, pollMs: 100 },
    adb,
    httpControlServer(h.server.url, SERVICE),
    () => {},
    {
      serverJar: "C:/tools/scrcpy/scrcpy-server-v4.1",
      scrcpyVersion: "4.1",
      publisher: p.factory,
      profile: DEFAULT_PROFILE,
      portBase: 40000 + Math.floor(Math.random() * 20000),
      restartDelayMs: 100,
      connectTimeoutMs: 2000,
      downgradeAfterMs: 600,
      log: () => {},
    },
  );
});

afterEach(async () => {
  await host.close();
  adb.closeAll();
  await h.close();
});

async function until<T>(what: string, f: () => T | undefined | false | Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function linkedHeadset(serial: string) {
  const s = h.sim(serial);
  await s.start();
  const id = s.deviceId!;
  const ip = (await h.api("GET", "/api/v1/devices")).body.find((d: any) => d.id === id).ip as string;
  adb.open.set(ip, `REAL${serial}`);
  await until("ADB link", async () => (await h.api("GET", "/api/v1/devices")).body.find((d: any) => d.id === id).adbReachable);
  return { id, ip, sim: s };
}

const watch = (ids: string[]) => h.api("POST", "/api/v1/stream/watch", { deviceIds: ids });

describe("on-demand screen streams", () => {
  it("streams nothing until a dashboard watches the headset", async () => {
    await linkedHeadset("aid-1");
    await sleep(400);
    expect(adb.shells).toHaveLength(0);
    expect(pubs.all).toHaveLength(0);
  });

  it("starts scrcpy capped and cropped on the headset, and pipes its video to the publisher", async () => {
    const q = await linkedHeadset("aid-2");
    expect((await watch([q.id])).status).toBe(204);
    expect((await h.api("GET", "/api/v1/stream/wanted", undefined, SERVICE)).body.deviceIds).toEqual([q.id]);

    const pub = await until("publisher receiving video", () => pubs.all.find((p) => p.received > 0));
    expect(pub.opts).toMatchObject({ identity: `cap-${q.id}`, track: q.id });
    expect(JSON.parse(pub.opts.metadata!)).toMatchObject({ crop: "device", maxFps: 15 });

    expect(adb.calls).toContain(`push scrcpy-server-v4.1 -> /data/local/tmp/vrfleet-scrcpy.jar @ ${q.ip}:5555`);
    // Leftover scrcpy servers (they hold the encoder) are cleared before each start.
    expect(adb.shellCalls).toContain(`pkill -f 'com.genymobile.scrcpy.Serve[r]' @ ${q.ip}:5555`);
    const args = adb.shells[0]!.args.join(" ");
    expect(args).toContain(`${q.ip}:5555 CLASSPATH=/data/local/tmp/vrfleet-scrcpy.jar app_process / com.genymobile.scrcpy.Server 4.1`);
    for (const p of ["max_fps=15", "max_size=960", "video_codec_options=i-frame-interval:int=2,bitrate-mode:int=1", "video_bit_rate=1500000", "crop=1548:884:258:662", "angle=21.6", "raw_stream=true", "tunnel_forward=true", "audio=false", "control=false"]) {
      expect(args).toContain(p);
    }
    expect(args).not.toContain("stay_awake");

    const status = await until("live status", async () => {
      const r = await fetch(`${host.url}/streams`, { headers: { authorization: `Bearer ${SERVICE}` } });
      const list = (await r.json()) as any[];
      return list.find((s) => s.deviceId === q.id && s.state === "live");
    });
    expect(status.restarts).toBe(0);
  });

  it("restarts the capture after the scrcpy server dies", async () => {
    const q = await linkedHeadset("aid-3");
    await watch([q.id]);
    await until("first publisher", () => pubs.all.find((p) => p.received > 0));
    adb.shells[0]!.crash(1);
    const second = await until("second publisher receiving", () => pubs.all.length >= 2 && pubs.all[1]!.received > 0 && pubs.all[1]);
    expect(pubs.all[0]!.killed).toBe(true);
    expect(second.opts.track).toBe(q.id);
    expect(adb.shells.length).toBeGreaterThanOrEqual(2);
    // scrcpy deletes its jar when it stops (cleanup=true), so every start pushes it again.
    expect(adb.calls.filter((c) => c.startsWith("push scrcpy-server")).length).toBeGreaterThanOrEqual(2);
    expect(adb.calls.filter((c) => c.startsWith("unforward")).length).toBeGreaterThanOrEqual(1);
  });

  it("starts a new capture when the headset is put on (one begun with the display off stays black)", async () => {
    const q = await linkedHeadset("aid-worn");
    q.sim.setWorn(false);
    await until("server sees it removed", async () => (await h.api("GET", "/api/v1/devices")).body.find((d: any) => d.id === q.id).proximity === "removed");
    await watch([q.id]);
    await until("first publisher", () => pubs.all.find((p) => p.received > 0));
    await sleep(300);
    expect(pubs.all).toHaveLength(1); // nothing changes while it stays off
    q.sim.setWorn(true);
    await until("second capture after putting it on", () => pubs.all.length >= 2 && pubs.all[1]!.received > 0);
    expect(pubs.all[0]!.killed).toBe(true);
    expect(adb.shells.length).toBeGreaterThanOrEqual(2);
  });

  it("restarts a stream that connects but never sends a frame", async () => {
    const q = await linkedHeadset("aid-9");
    adb.silentConnections = 1;
    await watch([q.id]);
    const second = await until("restarted publisher receiving", () => pubs.all.length >= 2 && pubs.all[1]!.received > 0 && pubs.all[1]);
    expect(pubs.all[0]!.received).toBe(0);
    expect(second.opts.track).toBe(q.id);
  });

  it("survives a publisher dying mid-stream (broken pipe) and restarts it", async () => {
    const q = await linkedHeadset("aid-8");
    await watch([q.id]);
    const first = await until("publisher receiving", () => pubs.all.find((p) => p.received > 0));
    // Like a killed process: writes to its stdin now fail with EPIPE.
    first.stdin.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    first.kill();
    const second = await until("restarted publisher", () => pubs.all.length >= 2 && pubs.all[1]!.received > 0 && pubs.all[1]);
    expect(second.opts.track).toBe(q.id);
  });

  it("stops when the headset is no longer reachable over ADB", async () => {
    const q = await linkedHeadset("aid-4");
    await watch([q.id]);
    const pub = await until("publisher", () => pubs.all.find((p) => p.received > 0));
    adb.open.delete(q.ip); // e.g. rebooted: Wi-Fi ADB off until re-armed
    await until("publisher stopped", () => pub.killed);
    await until("scrcpy stopped", () => adb.shells.every((s) => s.killed));
    await sleep(400);
    expect(pubs.all.filter((p) => !p.killed)).toHaveLength(0);
  });

  it("restarts at a better quality at once, and back down only once the lower one has held", async () => {
    const q = await linkedHeadset("aid-7");
    const watchAt = (quality: string) => h.api("POST", "/api/v1/stream/watch", { deviceIds: [q.id], quality: { [q.id]: quality } });
    await watchAt("full");
    const first = await until("full-quality publisher", () => pubs.all.find((p) => p.received > 0));
    expect(JSON.parse(first.opts.metadata!)).toMatchObject({ maxFps: 72, quality: "full" });
    const full = adb.shells[0]!.args.join(" ");
    expect(full).toContain("max_fps=72");
    expect(full).toContain("video_bit_rate=10000000");
    expect(full).not.toContain("max_size="); // the crop's own size
    expect(full).toContain("crop=1548:884:258:662");
    expect(full).toContain("video_codec_options=i-frame-interval:int=1,bitrate-mode:int=1");

    // Lower quality: not straight away (scrolling past shouldn't restart a stream)...
    await watchAt("grid");
    await sleep(300);
    expect(pubs.all).toHaveLength(1);
    // ...but once it has held for downgradeAfterMs.
    const second = await until("grid publisher", () => pubs.all.length === 2 && pubs.all[1]!.received > 0 && pubs.all[1]);
    expect(first.killed).toBe(true);
    expect(JSON.parse(second.opts.metadata!)).toMatchObject({ maxFps: 15, quality: "grid" });
    expect(adb.shells.at(-1)!.args.join(" ")).toContain("max_fps=15");

    // Better quality again: restarts at once, and the old stream's exit isn't counted as a failure.
    await watchAt("medium");
    const third = await until("medium publisher", () => pubs.all.length === 3 && pubs.all[2]!.received > 0 && pubs.all[2]);
    expect(JSON.parse(third.opts.metadata!)).toMatchObject({ maxFps: 30, quality: "medium" });
    await sleep(300);
    expect(pubs.all).toHaveLength(3);
    const r = await fetch(`${host.url}/streams`, { headers: { authorization: `Bearer ${SERVICE}` } });
    expect(((await r.json()) as any[]).find((x) => x.deviceId === q.id)).toMatchObject({ quality: "medium", restarts: 0, state: "live" });
  });

  it("streams only watched headsets", async () => {
    const a = await linkedHeadset("aid-5");
    const b = await linkedHeadset("aid-6");
    await watch([a.id]);
    await until("a streaming", () => pubs.all.find((p) => p.opts.track === a.id && p.received > 0));
    await sleep(300);
    expect(pubs.all.some((p) => p.opts.track === b.id)).toBe(false);
  });
});
