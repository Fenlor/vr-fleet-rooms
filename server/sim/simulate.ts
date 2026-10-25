/**
 * Run a fleet of simulated headsets against a control server.
 *
 *   npm run sim                       # 40 headsets, chaos on, real-time battery
 *   npm run sim -- --count 10 --speed 60 --no-chaos
 *   npm run sim -- --url ws://192.168.1.10:8080/ws/device --secret <enrolment secret>
 *
 * Device tokens are kept in sim/.tokens.json so restarting the simulator reuses the same devices.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { devSecrets } from "../src/config.js";
import { LAB_APPS, SimHeadset } from "./headset.js";

const { values: a } = parseArgs({
  options: {
    count: { type: "string", default: "40" },
    url: { type: "string", default: "ws://127.0.0.1:8080/ws/device" },
    secret: { type: "string" },
    speed: { type: "string", default: "1" },
    "crash-rate": { type: "string", default: "0.05" },
    "no-chaos": { type: "boolean", default: false },
    tokens: { type: "string", default: "sim/.tokens.json" },
  },
});

const count = Number(a.count);
const secret = a.secret ?? process.env.ENROLMENT_SECRET ?? devSecrets().enrolmentSecret;
const tokens: Record<string, string> = existsSync(a.tokens!) ? JSON.parse(readFileSync(a.tokens!, "utf8")) : {};
const saveTokens = () => writeFileSync(a.tokens!, JSON.stringify(tokens, null, 2));

const headsets: SimHeadset[] = [];
for (let i = 1; i <= count; i++) {
  const serial = `SIM${String(i).padStart(4, "0")}`;
  // A few headsets are missing one app, as happens when HMS hasn't installed it yet.
  const installed = i % 13 === 0 ? LAB_APPS.slice(1) : LAB_APPS;
  headsets.push(
    new SimHeadset({
      url: a.url!,
      serial,
      enrolmentSecret: secret,
      deviceToken: tokens[serial],
      installed,
      speed: Number(a.speed),
      crashRate: Number(a["crash-rate"]),
      chaos: !a["no-chaos"],
      // ~1 in 10 has a dead controller, so controller alerts show up.
      startController: i % 10 === 0 ? { l: 12, r: 80 } : undefined,
      startBattery: i % 9 === 0 ? 22 : undefined,
      onToken: (s, t) => {
        tokens[s] = t;
        saveTokens();
      },
      log: (m) => console.log(m),
    }),
  );
}

console.log(`starting ${count} simulated headsets -> ${a.url}`);
// Stagger connections like a fleet waking up.
await Promise.all(
  headsets.map((h, i) => new Promise<void>((r) => setTimeout(() => void h.start().then(r), i * 50))),
);
console.log(`all ${count} connected`);

setInterval(() => {
  const online = headsets.filter((h) => h.connected).length;
  const inApp = headsets.filter((h) => h.foreground !== "com.oculus.vrshell").length;
  const removed = headsets.filter((h) => h.proximity === "removed").length;
  console.log(`[status] connected ${online}/${count}, in app ${inApp}, removed ${removed}`);
}, 30_000);

process.on("SIGINT", () => {
  headsets.forEach((h) => h.stop());
  process.exit(0);
});
