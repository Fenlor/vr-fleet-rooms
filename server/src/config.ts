import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LiveKitConfig } from "./livekit.js";

export interface Timings {
  /** A device is offline after this long without a heartbeat (spec: 30 s). */
  offlineMs: number;
  /** A device must ack a command within this (spec: 3 s). */
  ackTimeoutMs: number;
  /** POST /rooms/{id}/launch returns after this at the latest (spec: 5 s). */
  launchSummaryMs: number;
  /** How often the offline sweeper runs. */
  sweepMs: number;
  /** A device socket must send hello within this. */
  helloTimeoutMs: number;
}

export interface Config {
  host: string;
  port: number;
  /** Postgres connection string; when unset, an embedded PGlite database is used. */
  databaseUrl?: string;
  /** Directory for PGlite data; undefined = in-memory. */
  pgliteDir?: string;
  /**
   * Static bearer token for the capture host (machine to machine; it can only use the capture
   * endpoints). People sign in with users instead. Env SERVICE_TOKEN (ADMIN_TOKEN still accepted).
   */
  serviceToken: string;
  auth: {
    /** "required" (spec): admins must set up TOTP before they can do anything else. */
    adminTotp: "required" | "optional";
    sessionIdleMs: number;
    sessionMaxMs: number;
    /** Mark the session cookie Secure (on when TLS is on, or set COOKIE_SECURE=1 behind a TLS proxy). */
    cookieSecure: boolean;
    /** Extra origins allowed to use the session cookie besides the server's own host (e.g. the dev Vite). */
    allowedOrigins: string[];
    /**
     * AUTH=off: no sign-in. Anyone who can reach the server acts as the first admin. For a closed lab
     * network only (anyone on it gets full control of the headsets).
     */
    off: boolean;
  };
  /** Created at startup when there are no users yet. */
  initialAdmin?: { email: string; password: string };
  /** Device tokens are replaced when a headset connects with one older than this (spec: 90 days). */
  deviceTokenMaxAgeMs: number;
  /** Built dashboard (dashboard/dist) to serve at /; unset or missing = API only. */
  dashboardDir?: string;
  /** PEM files; when both are set the server speaks HTTPS / WSS. */
  tls?: { certFile: string; keyFile: string };
  /**
   * Behind a TLS reverse proxy (e.g. Caddy on the same box): trust X-Forwarded-For from these
   * addresses so sign-in throttling and logs see the real client. TRUST_PROXY=127.0.0.1
   */
  trustProxy?: string;
  /** Baked into the agent build; only used for a device's first registration. */
  enrolmentSecret: string;
  /** Package name of our agent (its own video player counts as on task for video activities). */
  agentPackage: string;
  /** Package that opens URL activities. */
  browserPackage: string;
  /** Capture host base URL (force-stop, reboot over ADB); unset = no capture host. */
  captureUrl?: string;
  /** LiveKit for screen streams; unset = streaming off. */
  livekit?: LiveKitConfig;
  /**
   * Most live screens one dashboard shows at once (rooms themselves have no size limit). 40 x 15 fps
   * decoded fine on a laptop (docs/design.md, Screen streaming); revisit after S4 on real classroom Wi-Fi.
   */
  maxScreens: number;
  timings: Timings;
}

export const DEFAULT_TIMINGS: Timings = {
  offlineMs: 30_000,
  ackTimeoutMs: 3_000,
  launchSummaryMs: 5_000,
  sweepMs: 1_000,
  helloTimeoutMs: 10_000,
};

const DEV_SECRETS = path.resolve("data/dev-secrets.json");

export interface DevSecrets {
  serviceToken: string;
  enrolmentSecret: string;
  adminEmail: string;
  adminPassword: string;
}

/**
 * Dev convenience: secrets not set in the environment are generated once and kept in
 * data/dev-secrets.json (gitignored) so the simulator, capture host and you can read them.
 * Files from before users existed have `adminToken`; it carries on as the service token.
 */
export function devSecrets(): DevSecrets {
  const old = existsSync(DEV_SECRETS) ? (JSON.parse(readFileSync(DEV_SECRETS, "utf8")) as Partial<DevSecrets> & { adminToken?: string }) : {};
  const rnd = () => randomBytes(24).toString("base64url");
  const s: DevSecrets = {
    serviceToken: old.serviceToken ?? old.adminToken ?? rnd(),
    enrolmentSecret: old.enrolmentSecret ?? rnd(),
    adminEmail: old.adminEmail ?? "admin@localhost",
    adminPassword: old.adminPassword ?? rnd().slice(0, 20),
  };
  if (JSON.stringify(old) !== JSON.stringify(s)) {
    mkdirSync(path.dirname(DEV_SECRETS), { recursive: true });
    writeFileSync(DEV_SECRETS, JSON.stringify(s, null, 2));
  }
  return s;
}

const HOUR = 3_600_000;

export function loadConfig(env = process.env): Config {
  const serviceToken = env.SERVICE_TOKEN ?? env.ADMIN_TOKEN;
  const production = env.NODE_ENV === "production";
  // Production gets nothing generated: missing secrets are an error, and the first admin comes
  // from INITIAL_ADMIN_* or the users CLI.
  const dev = production ? undefined : devSecrets();
  const need = (v: string | undefined, name: string) => {
    if (!v) throw new Error(`${name} must be set (NODE_ENV=production)`);
    return v;
  };
  const tls = env.TLS_CERT_FILE && env.TLS_KEY_FILE ? { certFile: env.TLS_CERT_FILE, keyFile: env.TLS_KEY_FILE } : undefined;
  const dashboardDir = env.DASHBOARD_DIR ?? path.resolve("../dashboard/dist");
  const initialAdmin =
    env.INITIAL_ADMIN_EMAIL && env.INITIAL_ADMIN_PASSWORD
      ? { email: env.INITIAL_ADMIN_EMAIL, password: env.INITIAL_ADMIN_PASSWORD }
      : dev && { email: dev.adminEmail, password: dev.adminPassword };
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 8080),
    // DATABASE_URL=pglite forces the embedded database even when .env has a Postgres URL;
    // PGLITE_DIR=memory keeps it in memory (test instances).
    databaseUrl: env.DATABASE_URL && env.DATABASE_URL !== "pglite" ? env.DATABASE_URL : undefined,
    pgliteDir: env.PGLITE_DIR === "memory" ? undefined : (env.PGLITE_DIR ?? "data/pglite"),
    serviceToken: serviceToken ?? dev?.serviceToken ?? need(undefined, "SERVICE_TOKEN"),
    enrolmentSecret: env.ENROLMENT_SECRET ?? dev?.enrolmentSecret ?? need(undefined, "ENROLMENT_SECRET"),
    auth: {
      adminTotp: env.ADMIN_TOTP === "optional" ? "optional" : "required",
      off: env.AUTH === "off",
      sessionIdleMs: Number(env.SESSION_IDLE_HOURS ?? 12) * HOUR,
      sessionMaxMs: Number(env.SESSION_MAX_DAYS ?? 7) * 24 * HOUR,
      cookieSecure: !!tls || env.COOKIE_SECURE === "1",
      allowedOrigins: (env.ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean),
    },
    initialAdmin: initialAdmin || undefined,
    deviceTokenMaxAgeMs: Number(env.DEVICE_TOKEN_DAYS ?? 90) * 24 * HOUR,
    dashboardDir: existsSync(path.join(dashboardDir, "index.html")) ? dashboardDir : undefined,
    tls,
    trustProxy: env.TRUST_PROXY || undefined,
    agentPackage: env.AGENT_PACKAGE ?? "io.github.fenlor.vrfleet.agent",
    browserPackage: env.BROWSER_PACKAGE ?? "com.oculus.browser",
    captureUrl: env.CAPTURE_URL || undefined,
    maxScreens: Math.max(1, Number(env.STREAM_MAX_SCREENS ?? 40)),
    livekit:
      env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET
        ? {
            url: env.LIVEKIT_PUBLIC_URL ?? env.LIVEKIT_URL ?? "ws://127.0.0.1:7880",
            apiKey: env.LIVEKIT_API_KEY,
            apiSecret: env.LIVEKIT_API_SECRET,
            room: env.LIVEKIT_ROOM ?? "fleet",
          }
        : undefined,
    timings: DEFAULT_TIMINGS,
  };
}
