import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { RealAdb } from "./adb.js";
import { startCaptureHost } from "./host.js";
import { httpControlServer } from "./linker.js";
import { goPublisher } from "./publisher.js";
import { DEFAULT_PROFILE, QUALITIES, type StreamOptions } from "./streams.js";

// The control server's service token (used both ways); dev fallback reads the server's generated
// secrets (files from before users existed call it adminToken).
const devSecrets = "../server/data/dev-secrets.json";
const dev = existsSync(devSecrets) ? JSON.parse(readFileSync(devSecrets, "utf8")) : {};
const token = process.env.SERVICE_TOKEN ?? process.env.ADMIN_TOKEN ?? dev.serviceToken ?? dev.adminToken;
if (!token) throw new Error("set SERVICE_TOKEN (the control server's service token)");

const log = (m: string) => console.log(`${new Date().toLocaleTimeString()} ${m}`);

// Screen streaming needs LiveKit keys, the Go publisher and the scrcpy server (both in tools/).
const exe = process.platform === "win32" ? ".exe" : "";
const publisherBin = path.resolve(process.env.PUBLISHER ?? `../tools/publisher${exe}`);
const scrcpyVersion = process.env.SCRCPY_VERSION ?? "4.1";
const serverJar = path.resolve(process.env.SCRCPY_SERVER ?? `../tools/scrcpy/scrcpy-server-v${scrcpyVersion}`);
const missing = [
  !process.env.LIVEKIT_API_KEY && "LIVEKIT_API_KEY",
  !existsSync(publisherBin) && publisherBin,
  !existsSync(serverJar) && serverJar,
].filter(Boolean);
let streamOptions: StreamOptions | undefined;
if (process.env.STREAMS === "off") {
  log("screen streaming off (STREAMS=off)");
} else if (missing.length) {
  log(`screen streaming off: missing ${missing.join(", ")}`);
} else {
  streamOptions = {
    serverJar,
    scrcpyVersion,
    publisher: goPublisher(publisherBin),
    profile: {
      maxFps: Number(process.env.STREAM_FPS ?? DEFAULT_PROFILE.maxFps),
      maxSize: Number(process.env.STREAM_SIZE ?? DEFAULT_PROFILE.maxSize),
      bitRate: Number(process.env.STREAM_BITRATE ?? DEFAULT_PROFILE.bitRate),
      crop: process.env.STREAM_CROP ?? DEFAULT_PROFILE.crop,
      angle: Number(process.env.STREAM_ANGLE ?? DEFAULT_PROFILE.angle),
      keyframeIntervalS: Number(process.env.STREAM_KEYFRAME_S ?? DEFAULT_PROFILE.keyframeIntervalS),
      bitrateMode: process.env.STREAM_BITRATE_MODE === "cbr" ? "cbr" : process.env.STREAM_BITRATE_MODE === "vbr" ? "vbr" : DEFAULT_PROFILE.bitrateMode,
    },
    portBase: Number(process.env.STREAM_PORT_BASE ?? 27200),
    restartDelayMs: 2000,
    dumpDir: process.env.STREAM_DUMP_DIR || undefined,
    connectTimeoutMs: 10_000,
    fixedQuality: QUALITIES.find((q) => q === process.env.STREAM_QUALITY),
    log,
  };
  log(`screen streaming on: ${JSON.stringify(streamOptions.profile)}`);
  if (streamOptions.fixedQuality) log(`every stream at quality ${streamOptions.fixedQuality} (STREAM_QUALITY)`);
}

const serverUrl = process.env.SERVER_URL ?? "http://127.0.0.1:8080";
const host = await startCaptureHost(
  {
    host: process.env.CAPTURE_HOST ?? "127.0.0.1",
    port: Number(process.env.CAPTURE_PORT ?? 8090),
    token,
    controllerPollMs: Number(process.env.CONTROLLER_POLL_S ?? 300) * 1000,
    adbPort: 5555,
    pollMs: Number(process.env.CAPTURE_POLL_MS ?? 5000),
  },
  new RealAdb(process.env.ADB ?? "adb"),
  httpControlServer(serverUrl, token),
  log,
  streamOptions,
);
log(`capture host on ${host.url}, control server ${serverUrl}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await host.close();
    process.exit(0);
  });
}
