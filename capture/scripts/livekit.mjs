// Runs the local LiveKit dev server (tools/livekit/livekit-server.exe) with keys from ../.env.
// Signalling/API is bound to 127.0.0.1 only. Media (UDP 7882 / TCP 7881) must advertise the LAN
// address: browsers don't offer loopback ICE candidates, and Windows won't send from the Wi-Fi
// interface to 127.0.0.1. LIVEKIT_NODE_IP overrides the detected address.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";

const bin = path.resolve("../tools/livekit/livekit-server" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(bin)) throw new Error(`LiveKit server not found at ${bin} (download it into tools/livekit)`);
const { LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
if (!key || !secret) throw new Error("set LIVEKIT_API_KEY and LIVEKIT_API_SECRET in ../.env");

function lanIp() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, addrs]) =>
    (addrs ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => ({ name, address: a.address })),
  );
  // Prefer Wi-Fi / Ethernet over virtual adapters (Hyper-V, VPNs).
  const pick = all.find((a) => /wi-?fi|wlan|ethernet|^en|^eth/i.test(a.name) && !/vethernet|virtual/i.test(a.name)) ?? all[0];
  return pick?.address ?? "127.0.0.1";
}
const nodeIp = process.env.LIVEKIT_NODE_IP ?? lanIp();
// LIVEKIT_BIND=0.0.0.0 lets dashboards on other computers connect (then set LIVEKIT_PUBLIC_URL on the server).
const bind = process.env.LIVEKIT_BIND ?? "127.0.0.1";
console.log(`LiveKit: API on ${bind}:7880, media advertised on ${nodeIp}`);

const config = `
port: 7880
bind_addresses: ["${bind}"]
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: false
  node_ip: ${nodeIp}
keys:
  ${key}: ${secret}
logging:
  # info logs ICE stats per connection: hundreds of MB during a 40-stream test.
  level: warn
`;
const child = spawn(bin, [], { stdio: "inherit", env: { ...process.env, LIVEKIT_CONFIG: config } });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill());
