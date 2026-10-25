import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { DEFAULT_TIMINGS, type Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { startServer, type Server } from "../src/server.js";
import { SimHeadset, type SimOptions } from "../sim/headset.js";

export const SERVICE = "test-service-token";
export const SECRET = "test-enrolment-secret";
export const ADMIN_EMAIL = "admin@test";
export const ADMIN_PASSWORD = "admin-password-1";

export function testConfig(): Config {
  return {
    host: "127.0.0.1",
    port: 0,
    pgliteDir: undefined, // in-memory
    serviceToken: SERVICE,
    enrolmentSecret: SECRET,
    auth: { adminTotp: "optional", sessionIdleMs: 3_600_000, sessionMaxMs: 86_400_000, cookieSecure: false, allowedOrigins: [], off: false },
    initialAdmin: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    deviceTokenMaxAgeMs: 90 * 86_400_000,
    agentPackage: "io.github.fenlor.vrfleet.agent",
    browserPackage: "com.oculus.browser",
    maxScreens: 40,
    timings: { ...DEFAULT_TIMINGS, offlineMs: 600, ackTimeoutMs: 300, launchSummaryMs: 1500, sweepMs: 50, helloTimeoutMs: 1000 },
  };
}

export interface Harness {
  server: Server;
  /** The live config object; tests may set fields after start (e.g. captureUrl). */
  cfg: Config;
  /** Session token of the first admin (sent as a bearer by default). */
  admin: string;
  /**
   * Call the API as the first admin, or with `token` (a session token or the service token; null
   * for none).
   */
  api<T = any>(method: string, path: string, body?: unknown, token?: string | null): Promise<{ status: number; body: T }>;
  /** Sign in; returns the session token from the cookie (or the failed response). */
  login(email: string, password: string, code?: string): Promise<{ status: number; token?: string; body: any }>;
  sim(serial: string, opts?: Partial<SimOptions>): SimHeadset;
  dashboard(): Promise<Dashboard>;
  close(): Promise<void>;
}

/**
 * Tests run on in-memory PGlite by default. Set TEST_DATABASE_URL to run them against real Postgres;
 * each harness then gets its own schema, dropped afterwards.
 */
export async function harness(patch: Partial<Config> = {}): Promise<Harness> {
  const cfg = { ...testConfig(), ...patch };
  const url = process.env.TEST_DATABASE_URL;
  const db = url
    ? await openDb({ databaseUrl: url, scratchSchema: `test_${randomBytes(6).toString("hex")}` })
    : undefined;
  const server = await startServer(cfg, { db });
  const sims: SimHeadset[] = [];
  const dashes: Dashboard[] = [];
  const wsBase = server.url.replace(/^http/, "ws");
  const login: Harness["login"] = async (email, password, code) => {
    const res = await fetch(server.url + "/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, ...(code ? { code } : {}) }),
    });
    const token = /vrf_session=([^;]*)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    return { status: res.status, token: token || undefined, body: await res.json() };
  };
  const admin = (await login(ADMIN_EMAIL, ADMIN_PASSWORD)).token!;
  return {
    server,
    cfg,
    admin,
    login,
    async api(method, path, body, token = admin) {
      const res = await fetch(server.url + path, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    },
    sim(serial, opts = {}) {
      const s = new SimHeadset({
        url: `${wsBase}/ws/device`,
        serial,
        enrolmentSecret: SECRET,
        heartbeatMs: 100,
        ackDelayMs: [10, 30],
        startBattery: 80,
        startController: { l: 80, r: 80 },
        ...opts,
      });
      sims.push(s);
      return s;
    },
    async dashboard() {
      const d = await Dashboard.connect(`${wsBase}/ws/dashboard`, { cookie: `vrf_session=${admin}` });
      dashes.push(d);
      return d;
    },
    async close() {
      sims.forEach((s) => s.stop());
      dashes.forEach((d) => d.ws.close());
      await server.close();
    },
  };
}

export class Dashboard {
  messages: any[] = [];
  private waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const m = JSON.parse(String(data));
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.resolve(m), false) : true));
    });
  }

  static connect(url: string, headers: Record<string, string> = {}): Promise<Dashboard> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const d = new Dashboard(ws);
      ws.once("open", () => resolve(d));
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
  }

  /** Resolve with the first message (already received or future) matching pred. */
  waitFor(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
    const seen = this.messages.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for dashboard message")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  }

  /** Like waitFor, but only for messages arriving after this call. */
  next(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for dashboard message")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
