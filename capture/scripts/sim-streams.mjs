// Publish recorded footage as the "screen" of N simulated headsets, for streaming load tests.
// One publisher process per headset, track named by device id (as the capture host does).
//
//   node --env-file=../.env scripts/sim-streams.mjs --server http://127.0.0.1:8081 --count 10
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    server: { type: "string", default: "http://127.0.0.1:8080" },
    count: { type: "string", default: "4" },
    file: { type: "string", default: "../tools/footage/quest-like-1920x1024-72fps.h264" },
    fps: { type: "string", default: "72" },
    stats: { type: "string", default: "10s" },
  },
});
const dev = JSON.parse(readFileSync("../server/data/dev-secrets.json", "utf8"));
const token = process.env.SERVICE_TOKEN ?? process.env.ADMIN_TOKEN ?? dev.serviceToken ?? dev.adminToken;
const bin = path.resolve("../tools/publisher" + (process.platform === "win32" ? ".exe" : ""));

const res = await fetch(`${a.server}/api/v1/devices`, { headers: { authorization: `Bearer ${token}` } });
const devices = (await res.json())
  .filter((d) => d.online)
  .sort((x, y) => (x.label ?? x.serial).localeCompare(y.label ?? y.serial, undefined, { numeric: true }))
  .slice(0, Number(a.count));
console.log(`publishing ${a.file} as the screen of ${devices.length} headsets`);

const children = devices.map((d) => {
  const name = d.label ?? d.serial;
  const c = spawn(bin, ["-file", a.file, "-fps", a.fps, "-identity", `sim-${d.id}`, "-track", d.id, "-stats", a.stats], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  c.stdout.on("data", (b) => process.stdout.write(`${name}: ${b}`));
  c.stderr.on("data", (b) => {
    const s = String(b);
    if (/error|fatal|failed/i.test(s)) process.stderr.write(`${name}: ${s}`);
  });
  c.on("exit", (code) => console.log(`${name}: publisher exited (${code})`));
  return c;
});

const stop = () => {
  children.forEach((c) => c.kill());
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
