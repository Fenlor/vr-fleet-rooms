// Stream one headset to LiveKit through scrcpy's server instead of screenrecord, so the headset
// itself caps the frame rate and crops to one eye (screenrecord can do neither; see docs/design.md, Screen streaming).
// Same consent-free capture path (app_process over ADB). Prototype before folding into the capture host.
//
//   node --env-file=../.env scripts/scrcpy-stream.mjs --target 192.168.1.20:5555 --device d_example
//   options: --fps 15 --size 960 --bitrate 1500000 --crop 1548:884:258:662 (empty = full panel)
import { spawn, execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    target: { type: "string" },
    device: { type: "string" },
    fps: { type: "string", default: "15" },
    size: { type: "string", default: "960" },
    bitrate: { type: "string", default: "1500000" },
    // S1 single-eye crop (x 6.25 %, y 30 %, w 37.5 %, h 40 %) on the 4128x2208 Quest 3 panel.
    crop: { type: "string", default: "1548:884:258:662" },
    port: { type: "string", default: "27183" },
    adb: { type: "string", default: "adb" },
  },
});
if (!a.target || !a.device) throw new Error("--target ip:port and --device <server device id> are required");

const VERSION = "4.1";
const local = path.resolve(`../tools/scrcpy/scrcpy-server-v${VERSION}`);
const remote = "/data/local/tmp/vrfleet-scrcpy.jar";
const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, "0");
const adb = (...args) => execFileSync(a.adb, ["-s", a.target, ...args], { encoding: "utf8" }).trim();
const log = (m) => console.error(`${new Date().toLocaleTimeString()} ${m}`);

log(`pushing scrcpy server ${VERSION}`);
adb("push", local, remote);
adb("forward", `tcp:${a.port}`, `localabstract:scrcpy_${scid}`);

const params = [
  `scid=${scid}`, "log_level=info", "tunnel_forward=true", "audio=false", "control=false", "cleanup=true",
  "raw_stream=true", "video_codec=h264", `max_fps=${a.fps}`, `video_bit_rate=${a.bitrate}`, `max_size=${a.size}`,
  ...(a.crop ? [`crop=${a.crop}`] : []),
];
log(`starting: ${params.join(" ")}`);
const server = spawn(a.adb, ["-s", a.target, "shell", `CLASSPATH=${remote}`, "app_process", "/", "com.genymobile.scrcpy.Server", VERSION, ...params], {
  stdio: ["ignore", "inherit", "inherit"],
});

const publisher = spawn(path.resolve("../tools/publisher" + (process.platform === "win32" ? ".exe" : "")),
  ["-identity", `cap-${a.device}`, "-track", a.device, "-stats", "5s"], { stdio: ["pipe", "inherit", "inherit"] });

// With tunnel_forward the headset listens; connecting too early gets an immediate EOF, so retry.
let bytes = 0;
function connect(tries = 0) {
  const s = createConnection({ host: "127.0.0.1", port: Number(a.port) });
  let got = false;
  s.on("data", (b) => {
    if (!got) log("video connected");
    got = true;
    bytes += b.length;
    publisher.stdin.write(b);
  });
  s.on("close", () => {
    if (!got && tries < 50) return setTimeout(() => connect(tries + 1), 200);
    log(`video socket closed after ${(bytes / 1e6).toFixed(1)} MB`);
    shutdown();
  });
  s.on("error", () => {});
}
setTimeout(() => connect(), 500);

function shutdown() {
  try {
    adb("forward", "--remove", `tcp:${a.port}`);
  } catch {}
  server.kill();
  publisher.kill();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
server.on("exit", (code) => {
  log(`scrcpy server exited (${code})`);
  shutdown();
});
