/**
 * A simulated Quest headset that speaks the agent protocol, for developing the server and
 * dashboard away from the lab. Behaviour follows what the S1/S2 spikes measured on a real Quest 3:
 * launches reach the foreground in about 0.3 s, "home" is com.oculus.vrshell, an unworn headset
 * stays connected, and Wi-Fi blips reconnect with backoff (1 s -> 30 s cap).
 */
import WebSocket from "ws";

export const HOME = "com.oculus.vrshell";
export const BROWSER = "com.oculus.browser";
export const AGENT = "io.github.fenlor.vrfleet.agent";
export const LAB_APPS = [
  "com.example.vrtour",
  "com.example.chemistrylab",
  "com.Icosa.OpenBrush",
];

export interface SimOptions {
  url: string;
  serial: string;
  enrolmentSecret: string;
  deviceToken?: string;
  installed?: string[];
  heartbeatMs?: number;
  /** Battery drain multiplier (1 = real time, 60 = a minute per second). */
  speed?: number;
  startBattery?: number;
  startController?: { l: number | null; r: number | null };
  /** Chance a launched app "crashes" back to home within 2 s. */
  crashRate?: number;
  ackDelayMs?: [number, number];
  /** Never ack commands (to exercise server timeouts). */
  silent?: boolean;
  /** Random removals, user exits and Wi-Fi drops. */
  chaos?: boolean;
  firmware?: string;
  agentVersion?: string;
  onToken?: (serial: string, token: string) => void;
  log?: (msg: string) => void;
}

type Cmd = { type: string; commandId?: string; activityId?: string; activity?: any; label?: string; text?: string };

export class SimHeadset {
  readonly serial: string;
  deviceId: string | null = null;
  label: string | null = null;
  token: string | undefined;
  battery: number;
  controller: { l: number | null; r: number | null };
  charging = false;
  foreground = HOME;
  proximity: "worn" | "removed" = "worn";
  activityId: string | null = null;
  received: Cmd[] = [];
  connected = false;

  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private timers = new Set<NodeJS.Timeout>();
  private hb: NodeJS.Timeout | null = null;
  private readyResolvers: Array<() => void> = [];

  constructor(private o: SimOptions) {
    this.serial = o.serial;
    this.token = o.deviceToken;
    this.battery = o.startBattery ?? 60 + Math.round(Math.random() * 40);
    this.controller = o.startController ?? {
      l: 50 + Math.round(Math.random() * 50),
      r: 50 + Math.round(Math.random() * 50),
    };
  }

  /** Connect and resolve once the server has accepted the hello. */
  start(): Promise<void> {
    this.stopped = false;
    const ready = this.ready();
    this.connect();
    return ready;
  }

  ready(): Promise<void> {
    if (this.connected && this.deviceId) return Promise.resolve();
    return new Promise((r) => this.readyResolvers.push(r));
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.hb) clearInterval(this.hb);
    this.ws?.close();
  }

  /** Power off like the real agent: announce the shutdown, then the connection drops. */
  powerOff(): void {
    this.send({ type: "event", kind: "shutting_down", activityId: this.activityId });
    // Let the frame go out before the socket closes.
    setTimeout(() => this.stop(), 50);
  }

  /** Simulate a Wi-Fi drop: close the socket and reconnect after `downMs`. */
  dropNetwork(downMs: number): void {
    this.log(`wifi drop for ${downMs} ms`);
    const ws = this.ws;
    this.ws = null; // so its close handler doesn't schedule a second reconnect
    this.connected = false;
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    ws?.terminate();
    this.later(downMs, () => this.connect());
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.o.url);
    this.ws = ws;
    ws.on("open", () => {
      this.backoff = 1000;
      this.send({
        type: "hello",
        serial: this.serial,
        agentVersion: this.o.agentVersion ?? "0.1.0-sim",
        firmware: this.o.firmware ?? "52433670036000520",
        ip: `10.0.0.${(hashCode(this.serial) % 200) + 20}`,
        ...(this.token ? { deviceToken: this.token } : { enrolmentSecret: this.o.enrolmentSecret }),
      });
    });
    ws.on("message", (data) => this.onMessage(JSON.parse(String(data))));
    ws.on("close", (code, reason) => {
      if (ws !== this.ws) return; // an older socket we already replaced
      const wasConnected = this.connected;
      this.connected = false;
      if (this.hb) clearInterval(this.hb);
      this.hb = null;
      if (this.stopped) return;
      if (code === 4003 || code === 4000) {
        this.log(code === 4003 ? `rejected: ${reason}` : "replaced by another connection");
        return;
      }
      // Reconnect with exponential backoff and jitter (spec: 1 s -> 30 s cap).
      const delay = wasConnected ? 1000 : this.backoff;
      this.backoff = Math.min(this.backoff * 2, 30_000);
      this.later(delay * (0.75 + Math.random() * 0.5), () => this.connect());
    });
    ws.on("error", () => {}); // close follows
  }

  private onMessage(m: Cmd & { deviceId?: string; deviceToken?: string; label?: string | null }): void {
    switch (m.type) {
      case "registered":
        this.token = m.deviceToken!;
        this.o.onToken?.(this.serial, this.token);
      // fall through
      case "hello_ok":
        // hello_ok carries a new token when the server rotates it.
        if (m.type === "hello_ok" && m.deviceToken) {
          this.token = m.deviceToken;
          this.o.onToken?.(this.serial, this.token);
        }
        if (this.connected && m.type === "hello_ok") return; // mid-connection rotation
        this.deviceId = m.deviceId!;
        this.label = m.label ?? null;
        this.connected = true;
        this.startHeartbeat();
        this.sendState("heartbeat");
        for (const r of this.readyResolvers.splice(0)) r();
        return;
      case "ping":
        this.sendState("heartbeat");
        return;
    }
    if (!m.commandId) return;
    this.received.push(m);
    if (this.o.silent) return;
    const [lo, hi] = this.o.ackDelayMs ?? [150, 400];
    this.later(lo + Math.random() * (hi - lo), () => this.handleCommand(m));
  }

  private handleCommand(m: Cmd): void {
    const ack = (status: string, detail?: string) =>
      this.send({ type: "ack", commandId: m.commandId, status, ...(detail ? { detail } : {}) });
    switch (m.type) {
      case "launch": {
        const a = m.activity;
        const pkg = a.type === "app" ? a.packageName : a.type === "url" ? BROWSER : AGENT;
        const installed = this.o.installed ?? LAB_APPS;
        if (a.type === "app" && !installed.includes(pkg)) return ack("not_installed", pkg);
        ack("ok");
        this.activityId = m.activityId ?? null;
        this.setForeground(pkg);
        this.send({ type: "event", kind: "launch_started", activityId: this.activityId });
        if (Math.random() < (this.o.crashRate ?? 0)) {
          this.later(800 + Math.random() * 1200, () => {
            this.send({ type: "event", kind: "launch_failed", activityId: this.activityId, detail: "left foreground within 5 s" });
            this.setForeground(HOME);
          });
        }
        return;
      }
      case "stop":
        ack("ok");
        this.activityId = null;
        if (this.foreground !== HOME) {
          this.setForeground(HOME);
          this.send({ type: "event", kind: "returned_home", activityId: null });
        }
        return;
      case "set_label":
        this.label = m.label ?? null;
        return ack("ok");
      case "message":
      case "reboot_prompt":
        return ack("ok");
      default:
        return ack("error", `unknown command ${m.type}`);
    }
  }

  setForeground(pkg: string): void {
    if (this.foreground === pkg) return;
    this.foreground = pkg;
    this.sendState("state");
  }

  setWorn(worn: boolean): void {
    const p = worn ? "worn" : "removed";
    if (this.proximity === p) return;
    this.proximity = p;
    this.send({ type: "event", kind: p, activityId: this.activityId });
    this.sendState("state");
  }

  setBattery(level: number, controller?: { l: number | null; r: number | null }): void {
    this.battery = level;
    if (controller) this.controller = controller;
    this.sendState("state");
  }

  private startHeartbeat(): void {
    if (this.hb) clearInterval(this.hb);
    const ms = this.o.heartbeatMs ?? 5000;
    this.hb = setInterval(() => {
      this.tickBattery(ms);
      if (this.o.chaos) this.chaos(ms);
      this.sendState("heartbeat");
    }, ms);
  }

  private tickBattery(ms: number): void {
    const speed = this.o.speed ?? 1;
    const minutes = (ms / 60_000) * speed;
    if (this.charging) {
      this.battery = Math.min(100, this.battery + 1.5 * minutes);
    } else {
      // Quest 3 lasts roughly 2-2.5 h in an app: ~0.7 %/min in use, ~0.15 %/min idle.
      const inUse = this.foreground !== HOME && this.proximity === "worn";
      this.battery = Math.max(0, this.battery - (inUse ? 0.7 : 0.15) * minutes);
      for (const side of ["l", "r"] as const) {
        const v = this.controller[side];
        if (v !== null) this.controller[side] = Math.max(0, v - 0.05 * minutes);
      }
    }
  }

  private chaos(ms: number): void {
    // Rates per headset per minute: taken off ~1 in 20 min, exits the app ~1 in 30 min,
    // Wi-Fi drop ~1 in 100 min.
    const perTick = ms / 60_000;
    if (this.proximity === "worn" && Math.random() < 0.05 * perTick) {
      this.setWorn(false);
      this.later(20_000 + Math.random() * 70_000, () => this.setWorn(true));
    }
    if (this.foreground !== HOME && Math.random() < 0.033 * perTick) {
      this.setForeground(HOME);
      this.send({ type: "event", kind: "returned_home", activityId: this.activityId });
    }
    if (Math.random() < 0.01 * perTick) this.dropNetwork(2_000 + Math.random() * 18_000);
  }

  private sendState(type: "heartbeat" | "state"): void {
    if (!this.connected) return;
    this.send({
      type,
      headsetBattery: Math.round(this.battery),
      charging: this.charging,
      controllerBattery: {
        l: this.controller.l === null ? null : Math.round(this.controller.l),
        r: this.controller.r === null ? null : Math.round(this.controller.r),
      },
      wifiRssi: -45 - (hashCode(this.serial) % 25),
      foregroundPackage: this.foreground,
      activityId: this.activityId,
      proximity: this.proximity,
    });
  }

  private send(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ ...msg, at: new Date().toISOString() }));
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(t);
  }

  private log(msg: string): void {
    this.o.log?.(`${this.serial}: ${msg}`);
  }
}

function hashCode(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}
