import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import type { Adb, Proc } from "./adb.js";
import type { PublisherFactory, PublisherProc } from "./publisher.js";

/**
 * How each headset is captured. scrcpy's server (pushed over ADB, run with app_process: the same
 * consent-free path as screenrecord) is used instead of screenrecord because it can cap the frame
 * rate and crop on the headset. The frame-rate test (S4, docs/design.md) showed the dashboard can't decode
 * 40 x 72 fps, and screenrecord has no fps option.
 */
export interface CaptureProfile {
  maxFps: number;
  /** Longest side after cropping, in pixels. */
  maxSize: number;
  bitRate: number;
  /** "w:h:x:y" on the native panel, or "" for the whole panel. Quest 3 single-eye default from S1. */
  crop: string;
  /**
   * Clockwise rotation of the cropped picture about its centre, in degrees (scrcpy `angle`; 0 = none).
   * A Quest 3's raw per-eye images are rotated (the lenses undo it): measured 16 Oct, the two eyes sit
   * 43.1 deg apart, so the left eye needs 21.6 deg clockwise to stand upright. scrcpy applies crop and
   * angle as one transform over the whole display, so the rotated window's corners show the picture
   * just outside the crop rather than black (the window stays inside the left eye's half).
   */
  angle: number;
  /**
   * Seconds between keyframes. A dashboard that starts watching mid-stream shows nothing until the
   * next keyframe (the publisher can't request one), and the encoder default is 10 s.
   */
  keyframeIntervalS: number;
  /**
   * Encoder rate control. "vbr" (variable, the default) looks best but bursts to about twice the
   * target when the picture changes a lot (5 Oct: 22 Mb/s on a 10 Mb/s target); the browser can
   * drop those big frames and stutter until the next keyframe. "cbr" (constant) holds the target,
   * for predictable bandwidth with many headsets on one Wi-Fi network. Tested on one Quest 3 at
   * full quality; VBR's picture looked better.
   */
  bitrateMode: "cbr" | "vbr";
}

export const DEFAULT_PROFILE: CaptureProfile = {
  maxFps: 15,
  maxSize: 960,
  bitRate: 1_500_000,
  crop: "1548:884:258:662",
  angle: 21.6,
  keyframeIntervalS: 2,
  bitrateMode: "vbr",
};

/**
 * How good a headset's stream is, chosen by the dashboard from how many screens it shows: the
 * fewer and bigger the screens, the higher the frame rate and resolution. "grid" is the base
 * profile above (40 x 15 fps fits a laptop's decode budget).
 */
export type Quality = "grid" | "medium" | "large" | "full";
export const QUALITIES: readonly Quality[] = ["grid", "medium", "large", "full"];
export const qualityRank = (q: Quality) => QUALITIES.indexOf(q);

/** Per-quality overrides of the base profile. maxSize 0 = no limit (the crop's own size). */
export type QualityProfiles = Record<Quality, Pick<CaptureProfile, "maxFps" | "maxSize" | "bitRate"> & Partial<Pick<CaptureProfile, "keyframeIntervalS">>>;

export function qualityProfiles(base: CaptureProfile): QualityProfiles {
  return {
    grid: { maxFps: base.maxFps, maxSize: base.maxSize, bitRate: base.bitRate },
    medium: { maxFps: 30, maxSize: 960, bitRate: 3_000_000 },
    large: { maxFps: 60, maxSize: 1280, bitRate: 5_000_000 },
    // One screen: the Quest 3 display rate and the crop at its own size.
    // A keyframe every second: a dashboard that loses a frame recovers sooner (scrcpy can't send one on request).
    full: { maxFps: 72, maxSize: 0, bitRate: 10_000_000, keyframeIntervalS: 1 },
  };
}

export interface StreamTarget {
  deviceId: string;
  /** adb target, "ip:port" */
  target: string;
  quality?: Quality;
}

export interface StreamStatus {
  deviceId: string;
  target: string;
  quality: Quality;
  state: "starting" | "live" | "waiting";
  restarts: number;
  since: number;
  lastStats?: { fps: number; kbps: number; keyframes: number };
  lastError?: string;
}

export interface StreamOptions {
  serverJar: string;
  scrcpyVersion: string;
  publisher: PublisherFactory;
  /** Base profile; also the "grid" quality. */
  profile: CaptureProfile;
  /** Frame rate / size / bitrate per quality; default qualityProfiles(profile). */
  qualities?: QualityProfiles;
  /** A lower quality must be wanted this long before a stream is restarted down to it. */
  downgradeAfterMs?: number;
  /** Stream every headset at this quality whatever the dashboards ask (env STREAM_QUALITY): no restarts as tiles come and go. */
  fixedQuality?: Quality;
  /** First local port for adb forwards; one per device. */
  portBase: number;
  restartDelayMs: number;
  /** How long to keep retrying the video socket while the scrcpy server starts. */
  connectTimeoutMs: number;
  log: (m: string) => void;
  /** Debug: also append each headset's raw H.264 to <dumpDir>/<deviceId>.h264. */
  dumpDir?: string;
}

const REMOTE_JAR = "/data/local/tmp/vrfleet-scrcpy.jar";

/** One headset's capture: scrcpy server -> adb forward -> socket -> publisher -> LiveKit. Restarts on failure. */
class Stream {
  status: StreamStatus;
  private server?: Proc;
  private publisher?: PublisherProc;
  private socket?: Socket;
  private port: number;
  private stopped = false;
  private retry?: NodeJS.Timeout;
  /** Bumped on every (re)start, so the old processes' exit events don't count as failures. */
  private gen = 0;

  constructor(
    private adb: Adb,
    private opts: StreamOptions,
    t: StreamTarget,
    port: number,
  ) {
    this.port = port;
    this.status = { deviceId: t.deviceId, target: t.target, quality: t.quality ?? "grid", state: "starting", restarts: 0, since: Date.now() };
  }

  get target() {
    return this.status.target;
  }

  get quality() {
    return this.status.quality;
  }

  start(): void {
    const gen = ++this.gen;
    void this.run(gen).catch((e) => this.failed(String(e?.message ?? e), gen));
  }

  /** Restart with other frame rate / size settings (scrcpy takes them only at start). */
  async changeQuality(q: Quality): Promise<void> {
    if (this.stopped || q === this.status.quality) return;
    this.opts.log(`${this.status.deviceId}: quality ${this.status.quality} -> ${q}`);
    this.status.quality = q;
    this.gen++;
    clearTimeout(this.retry);
    await this.teardown();
    if (!this.stopped) this.start();
  }

  private async run(gen: number): Promise<void> {
    const { deviceId, target } = this.status;
    const o = this.opts;
    this.status.state = "starting";
    // Ending our `adb shell` doesn't always end the scrcpy server on the headset (seen over Wi-Fi on
    // 16 Oct: three left running on one headset). Leftovers hold the video encoder and every new
    // capture then fails (CodecException), so clear them first. The [r] keeps pkill off its own shell.
    await this.adb.shell(target, "pkill -f 'com.genymobile.scrcpy.Serve[r]'", 5000).catch(() => "");
    // Push before every start: with cleanup=true the scrcpy server deletes its jar when it stops,
    // so a restart without a push finds no jar and app_process aborts (exit 134), every 2 s.
    await this.adb.push(target, o.serverJar, REMOTE_JAR);
    // The crop assumes the Quest 3's own screen size. A `wm size` override (8 Oct: a lab headset at
    // 12384x2208) makes scrcpy capture at that size, and the crop then shows a stretched slice.
    const size = await this.adb.shell(target, "wm size", 5000).catch(() => "");
    const override = /Override size:\s*(\d+x\d+)/.exec(size)?.[1];
    if (override) this.opts.log(`${deviceId}: screen size overridden to ${override}; the picture will look stretched (fix: adb shell wm size reset)`);
    const scid = randomBytes(4).readUInt32BE(0) & 0x7fffffff;
    const socketName = `scrcpy_${scid.toString(16).padStart(8, "0")}`;
    await this.adb.forward(target, this.port, `localabstract:${socketName}`);
    // Stopped while setting up: stop() has already torn down, so remove the forward made just now.
    if (this.stopped) return void (await this.adb.removeForward(target, this.port).catch(() => {}));
    if (gen !== this.gen) return; // superseded by a quality change, which starts its own run

    const p = { ...o.profile, ...(o.qualities ?? qualityProfiles(o.profile))[this.status.quality] };
    const params = [
      `scid=${scid.toString(16).padStart(8, "0")}`, "log_level=warn", "tunnel_forward=true", "audio=false",
      "control=false", "cleanup=true", "raw_stream=true", "video_codec=h264",
      `max_fps=${p.maxFps}`, `video_bit_rate=${p.bitRate}`, ...(p.maxSize ? [`max_size=${p.maxSize}`] : []), ...(p.crop ? [`crop=${p.crop}`] : []), ...(p.angle ? [`angle=${p.angle}`] : []),
      // MediaFormat key passed through scrcpy's video_codec_options (key:type=value).
      // MediaFormat keys: KEY_I_FRAME_INTERVAL, KEY_BITRATE_MODE (1 = VBR, 2 = CBR).
      `video_codec_options=i-frame-interval:int=${p.keyframeIntervalS},bitrate-mode:int=${p.bitrateMode === "cbr" ? 2 : 1}`,
    ];
    const server = this.adb.spawnShell(target, [`CLASSPATH=${REMOTE_JAR}`, "app_process", "/", "com.genymobile.scrcpy.Server", o.scrcpyVersion, ...params]);
    this.server = server;
    // Keep the end of scrcpy's own output: it says why it stopped (the exit code alone doesn't).
    let serverOutput = "";
    const keep = (b: Buffer) => (serverOutput = (serverOutput + String(b)).slice(-1500));
    server.stderr?.on("data", keep);
    server.stdout?.on("data", keep);
    server.once("exit", (code) => {
      const why = serverOutput
        .trim()
        .split(/\r?\n/)
        .filter((l) => /error|exception|caused by|abort|fail/i.test(l))
        .slice(-4)
        .join(" | ");
      this.failed(`scrcpy server exited (${code})${why ? `: ${why.slice(0, 600)}` : ""}`, gen);
    });

    const pub = o.publisher({
      identity: `cap-${deviceId}`,
      track: deviceId,
      metadata: JSON.stringify({ crop: p.crop ? "device" : "none", maxFps: p.maxFps, quality: this.status.quality }),
    });
    this.publisher = pub;
    pub.stdout?.on("data", (b: Buffer) => {
      for (const line of String(b).split("\n")) {
        try {
          const s = JSON.parse(line);
          if (typeof s.fps === "number") this.status.lastStats = { fps: s.fps, kbps: s.kbps, keyframes: s.keyframes };
        } catch {
          /* not a stats line */
        }
      }
    });
    pub.once("exit", (code) => this.failed(`publisher exited (${code})`, gen));
    // Video already on its way when a publisher dies fails with EPIPE. Unhandled, that error event
    // crashed the whole capture host (every stream); the exit handler above restarts this one.
    pub.stdin.on("error", () => {});
    // Keep the publisher's own messages that matter (profile, publish, errors); drop WebRTC chatter.
    pub.stderr?.on("data", (b: Buffer) => {
      for (const line of String(b).split("\n")) {
        if (/profile-level-id|publishing|error|fatal|failed to (connect|publish)/i.test(line) && !/pion\.ice/.test(line)) {
          this.opts.log(`${this.status.deviceId} publisher: ${line.replace(/^\S+ \S+ /, "").trim()}`);
        }
      }
    });

    this.connectVideo(Date.now(), gen);
  }

  /** With tunnel_forward the headset listens; until the server is up, connects get an immediate EOF. */
  private connectVideo(startedAt: number, gen: number): void {
    if (this.stopped || gen !== this.gen) return;
    const s = createConnection({ host: "127.0.0.1", port: this.port });
    this.socket = s;
    let gotData = false;
    s.on("data", (b: Buffer) => {
      if (!gotData) {
        gotData = true;
        this.status.state = "live";
        this.status.since = Date.now();
        this.opts.log(`${this.status.deviceId}: streaming`);
      }
      this.publisher?.stdin.write(b);
      if (this.opts.dumpDir) appendFileSync(path.join(this.opts.dumpDir, `${this.status.deviceId}.h264`), b);
    });
    s.on("error", () => {});
    // Connected but silent: scrcpy started while the headset slept (display off) can sit on an open
    // socket and never send a frame, even after the headset wakes (8 Oct, lab Quest 3). Close it so
    // the close handler below restarts the stream.
    const silent = setTimeout(() => {
      if (!gotData) s.destroy();
    }, Math.max(0, startedAt + this.opts.connectTimeoutMs - Date.now()));
    s.once("data", () => clearTimeout(silent));
    s.on("close", () => {
      clearTimeout(silent);
      if (this.stopped || this.socket !== s) return;
      if (!gotData && Date.now() - startedAt < this.opts.connectTimeoutMs) {
        setTimeout(() => this.connectVideo(startedAt, gen), 200);
      } else {
        this.failed(gotData ? "video socket closed" : "no video from scrcpy server", gen);
      }
    });
  }

  private failed(why: string, gen: number): void {
    if (this.stopped || gen !== this.gen || this.status.state === "waiting") return;
    this.status.lastError = why;
    this.status.state = "waiting";
    this.status.restarts++;
    this.opts.log(`${this.status.deviceId}: ${why}; restarting in ${this.opts.restartDelayMs} ms`);
    void this.teardown();
    this.retry = setTimeout(() => {
      if (!this.stopped) this.start();
    }, this.opts.restartDelayMs);
  }

  /** Resolves once the adb forward is gone, so a restart can reuse the port. */
  private async teardown(): Promise<void> {
    const sock = this.socket;
    this.socket = undefined;
    sock?.destroy();
    this.server?.kill();
    this.server = undefined;
    this.publisher?.kill();
    this.publisher = undefined;
    await this.adb.removeForward(this.status.target, this.port).catch(() => {});
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    clearTimeout(this.retry);
    void this.teardown();
  }
}

/** Keeps one Stream per wanted, reachable headset (spec: on demand, restart with 2 s backoff). */
export class StreamManager {
  private streams = new Map<string, Stream>();
  private ports = new Map<string, number>();
  private nextPort: number;
  /** deviceId -> a lower quality wanted since (restart down only once it has held a while). */
  private lowerSince = new Map<string, { quality: Quality; since: number }>();

  constructor(
    private adb: Adb,
    private opts: StreamOptions,
  ) {
    this.nextPort = opts.portBase;
  }

  /**
   * Make the running streams match `targets`. A better quality restarts a stream at once; a lower
   * one only after it has been wanted for downgradeAfterMs (scrolling past shouldn't restart it).
   */
  sync(targets: StreamTarget[], now = Date.now()): void {
    const fixed = this.opts.fixedQuality;
    if (fixed) targets = targets.map((t) => ({ ...t, quality: fixed }));
    const want = new Map(targets.map((t) => [t.deviceId, t]));
    for (const [id, s] of this.streams) {
      const t = want.get(id);
      if (!t || t.target !== s.target) {
        s.stop();
        this.streams.delete(id);
        this.lowerSince.delete(id);
        this.opts.log(`${id}: stream stopped`);
        continue;
      }
      const q = t.quality ?? "grid";
      if (qualityRank(q) > qualityRank(s.quality)) {
        this.lowerSince.delete(id);
        void s.changeQuality(q);
      } else if (qualityRank(q) < qualityRank(s.quality)) {
        const prev = this.lowerSince.get(id);
        const since = prev?.quality === q ? prev.since : now;
        if (now - since >= (this.opts.downgradeAfterMs ?? 15_000)) {
          this.lowerSince.delete(id);
          void s.changeQuality(q);
        } else this.lowerSince.set(id, { quality: q, since });
      } else this.lowerSince.delete(id);
    }
    for (const t of targets) {
      if (this.streams.has(t.deviceId)) continue;
      let port = this.ports.get(t.deviceId);
      if (port === undefined) {
        port = this.nextPort++;
        this.ports.set(t.deviceId, port);
      }
      const s = new Stream(this.adb, this.opts, t, port);
      this.streams.set(t.deviceId, s);
      this.opts.log(`${t.deviceId}: starting stream (${t.target}, ${t.quality ?? "grid"})`);
      s.start();
    }
  }

  /**
   * Drop a running stream so the next sync starts it afresh. A capture started while the headset's
   * display was off keeps sending black frames after it comes on, so a headset put on gets a new one.
   */
  restart(deviceId: string, why: string): void {
    const s = this.streams.get(deviceId);
    if (!s) return;
    s.stop();
    this.streams.delete(deviceId);
    this.lowerSince.delete(deviceId);
    this.opts.log(`${deviceId}: ${why}, restarting its stream`);
  }

  status(): StreamStatus[] {
    return [...this.streams.values()].map((s) => ({ ...s.status }));
  }

  stopAll(): void {
    this.sync([]);
  }
}
