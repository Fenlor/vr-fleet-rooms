import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { totpCode, TOTP_STEP_S, verifyTotp } from "../src/auth.js";
import { migrate, MIGRATIONS } from "../src/migrations.js";
import { ADMIN_EMAIL, ADMIN_PASSWORD, harness, SERVICE, sleep, type Harness } from "./helpers.js";

let h: Harness;
afterEach(async () => {
  await h?.close();
  h = undefined as never; // tests without a harness must not close the previous one again
});

const step = () => Math.floor(Date.now() / 1000 / TOTP_STEP_S);

/** Open the dashboard socket with a cookie and optional Origin; resolves "open" or the HTTP status. */
function dashSocket(url: string, token: string, origin?: string): Promise<"open" | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws/dashboard", {
      headers: { cookie: `vrf_session=${token}`, ...(origin ? { origin } : {}) },
    });
    ws.once("open", () => (ws.close(), resolve("open")));
    ws.once("unexpected-response", (_q, res) => resolve(res.statusCode!));
  });
}

async function cookieFetch(method: string, url: string, token: string, origin?: string, body?: unknown) {
  return fetch(url, {
    method,
    headers: {
      cookie: `vrf_session=${token}`,
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("migrations", () => {
  it("applies each migration once and records it", async () => {
    h = await harness();
    const db = h.server.db;
    expect(await migrate(db)).toEqual([]); // already applied at start
    const r = await db.query<{ version: number }>(`SELECT version FROM schema_migrations ORDER BY version`);
    expect(r.rows.map((x) => x.version)).toEqual(MIGRATIONS.map((m) => m.version));
  });
});

describe("sign-in", () => {
  it("signs in with email and password, sets an HttpOnly cookie, and signs out", async () => {
    h = await harness();
    expect((await h.login(ADMIN_EMAIL, "wrong-password")).status).toBe(401);
    expect((await h.login("nobody@test", ADMIN_PASSWORD)).status).toBe(401);

    const res = await fetch(h.server.url + "/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ADMIN@test", password: ADMIN_PASSWORD }), // email is case-insensitive
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const token = /vrf_session=([^;]*)/.exec(setCookie)![1]!;

    const me = await cookieFetch("GET", h.server.url + "/api/v1/auth/me", token);
    expect((await me.json()).user).toMatchObject({ email: ADMIN_EMAIL, role: "admin" });

    expect((await cookieFetch("POST", h.server.url + "/api/v1/auth/logout", token)).status).toBe(204);
    expect((await cookieFetch("GET", h.server.url + "/api/v1/rooms", token)).status).toBe(401);
  });

  it("throttles repeated failures for an email", async () => {
    h = await harness();
    for (let i = 0; i < 8; i++) expect((await h.login(ADMIN_EMAIL, "nope-nope-nope")).status).toBe(401);
    const blocked = await h.login(ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(blocked.status).toBe(429);
  });

  it("refuses cookie-authenticated writes and dashboard sockets from another origin", async () => {
    h = await harness();
    const own = h.server.url;
    expect((await cookieFetch("POST", own + "/api/v1/rooms", h.admin, "http://evil.example", { name: "x" })).status).toBe(403);
    expect((await cookieFetch("POST", own + "/api/v1/rooms", h.admin, own, { name: "x" })).status).toBe(201);
    expect(await dashSocket(own, h.admin, "http://evil.example")).toBe(403);
    expect(await dashSocket(own, h.admin, own)).toBe("open");
    // The old ?token= form no longer works.
    const ws = new WebSocket(own.replace(/^http/, "ws") + `/ws/dashboard?token=${SERVICE}`);
    expect(await new Promise((r) => ws.once("unexpected-response", (_q, res) => r(res.statusCode)))).toBe(401);
  });

  it("with AUTH=off, anyone without a session acts as the first admin, still same-origin only", async () => {
    h = await harness({ auth: { adminTotp: "required", sessionIdleMs: 3_600_000, sessionMaxMs: 86_400_000, cookieSecure: false, allowedOrigins: [], off: true } });
    const own = h.server.url;
    const me = await fetch(own + "/api/v1/auth/me");
    expect(me.status).toBe(200);
    expect((await me.json()).user).toMatchObject({ email: ADMIN_EMAIL, role: "admin" });
    expect((await fetch(own + "/api/v1/users")).status).toBe(200); // admin-only route
    const post = (origin: string) =>
      fetch(own + "/api/v1/rooms", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ name: "Lab" }) });
    expect((await post(own)).status).toBe(201);
    expect((await post("http://evil.example")).status).toBe(403);
    expect(await dashSocket(own, "no-session", own)).toBe("open");
    expect(await dashSocket(own, "no-session", "http://evil.example")).toBe(403);
  });

  it("ends sessions after the idle timeout", async () => {
    h = await harness({ auth: { adminTotp: "optional", sessionIdleMs: 1, sessionMaxMs: 86_400_000, cookieSecure: false, allowedOrigins: [], off: false } });
    // The harness's own session is already idle by now.
    await sleep(5);
    expect((await h.api("GET", "/api/v1/rooms")).status).toBe(401);
  });
});

describe("roles", () => {
  it("lets instructors run rooms but not manage activities, headsets or users", async () => {
    h = await harness();
    const created = await h.api("POST", "/api/v1/users", { email: "ins@test", role: "instructor", password: "instructor-pw-1" });
    expect(created.status).toBe(201);
    const ins = (await h.login("ins@test", "instructor-pw-1")).token!;

    const sim = h.sim("Q1");
    await sim.start();
    const act = (await h.api("POST", "/api/v1/activities", { type: "url", label: "Site", url: "https://example.com" })).body;

    const room = await h.api("POST", "/api/v1/rooms", { name: "Lab", deviceIds: [sim.deviceId] }, ins);
    expect(room.status).toBe(201);
    expect(room.body.createdBy).toBe("ins@test");
    expect((await h.api("POST", `/api/v1/rooms/${room.body.id}/launch`, { activityId: act.id }, ins)).status).toBe(200);
    expect((await h.api("GET", "/api/v1/stream/token", undefined, ins)).status).toBe(503); // allowed, just not configured
    expect(await dashSocket(h.server.url, ins)).toBe("open");

    expect((await h.api("POST", "/api/v1/activities", { type: "url", label: "X", url: "https://x.org" }, ins)).status).toBe(403);
    expect((await h.api("DELETE", `/api/v1/activities/${act.id}`, undefined, ins)).status).toBe(403);
    expect((await h.api("PATCH", `/api/v1/devices/${sim.deviceId}`, { label: "A" }, ins)).status).toBe(403);
    expect((await h.api("DELETE", `/api/v1/devices/${sim.deviceId}`, undefined, ins)).status).toBe(403);
    expect((await h.api("GET", "/api/v1/users", undefined, ins)).status).toBe(403);
    expect((await h.api("GET", "/api/v1/stream/wanted", undefined, ins)).status).toBe(403);
  });

  it("limits the service token to the capture host's endpoints", async () => {
    h = await harness();
    const sim = h.sim("Q1");
    await sim.start();
    expect((await h.api("GET", "/api/v1/devices", undefined, SERVICE)).status).toBe(200);
    expect((await h.api("GET", "/api/v1/stream/wanted", undefined, SERVICE)).status).toBe(200);
    expect((await h.api("POST", `/api/v1/devices/${sim.deviceId}/adb`, { reachable: true }, SERVICE)).status).toBe(204);
    expect((await h.api("GET", "/api/v1/rooms", undefined, SERVICE)).status).toBe(403);
    expect((await h.api("POST", "/api/v1/rooms", { name: "x" }, SERVICE)).status).toBe(403);
    expect((await h.api("GET", "/api/v1/auth/me", undefined, SERVICE)).status).toBe(403);
  });

  it("keeps at least one active admin, and signs out a user who is disabled", async () => {
    h = await harness();
    const me = (await h.api("GET", "/api/v1/auth/me")).body.user;
    expect((await h.api("PATCH", `/api/v1/users/${me.id}`, { role: "instructor" })).status).toBe(409);
    expect((await h.api("DELETE", `/api/v1/users/${me.id}`)).status).toBe(409);

    const u = (await h.api("POST", "/api/v1/users", { email: "b@test", role: "admin", password: "second-admin-1" })).body;
    const b = (await h.login("b@test", "second-admin-1")).token!;
    // b can't remove the last *other* admin once a is gone... a can disable b, which ends b's session.
    const sock = new WebSocket(h.server.url.replace(/^http/, "ws") + "/ws/dashboard", { headers: { cookie: `vrf_session=${b}` } });
    await new Promise((r) => sock.once("open", r));
    const closed = new Promise<number>((r) => sock.once("close", (code) => r(code)));
    expect((await h.api("PATCH", `/api/v1/users/${u.id}`, { disabled: true })).status).toBe(200);
    expect(await closed).toBe(4401);
    expect((await h.api("GET", "/api/v1/rooms", undefined, b)).status).toBe(401);
    expect((await h.login("b@test", "second-admin-1")).status).toBe(401);
  });

  it("rejects short passwords and duplicate emails", async () => {
    h = await harness();
    expect((await h.api("POST", "/api/v1/users", { email: "c@test", role: "instructor", password: "short" })).status).toBe(400);
    expect((await h.api("POST", "/api/v1/users", { email: ADMIN_EMAIL.toUpperCase(), role: "instructor", password: "long-enough-1" })).status).toBe(409);
  });
});

describe("two-step sign-in (TOTP)", () => {
  it("computes RFC 6238 codes", () => {
    // RFC 6238 appendix B, SHA-1 secret "12345678901234567890" at T=59 s -> 94287082 (8 digits; we use 6).
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(totpCode(secret, Math.floor(59 / 30))).toBe("287082");
    expect(verifyTotp(secret, "287082", 59_000)).toBe(1);
    expect(verifyTotp(secret, "000000", 59_000)).toBe(null);
  });

  it("makes admins set it up first, then asks for a code at every sign-in, each code once", async () => {
    h = await harness({ auth: { adminTotp: "required", sessionIdleMs: 3_600_000, sessionMaxMs: 86_400_000, cookieSecure: false, allowedOrigins: [], off: false } });
    // Signed in, but restricted until set up.
    expect((await h.api("GET", "/api/v1/rooms")).body).toMatchObject({ totpSetupRequired: true });
    expect((await h.api("GET", "/api/v1/auth/me")).body.totpSetupRequired).toBe(true);

    const { secret, uri } = (await h.api("POST", "/api/v1/auth/totp/setup")).body;
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    // Asking again (page reload, double render) gives the same secret.
    expect((await h.api("POST", "/api/v1/auth/totp/setup")).body.secret).toBe(secret);
    expect((await h.api("POST", "/api/v1/auth/totp/enable", { code: "000000" })).status).toBe(400);
    expect((await h.api("POST", "/api/v1/auth/totp/enable", { code: totpCode(secret, step()) })).status).toBe(204);
    expect((await h.api("GET", "/api/v1/rooms")).status).toBe(200);

    const noCode = await h.login(ADMIN_EMAIL, ADMIN_PASSWORD);
    expect(noCode.status).toBe(401);
    expect(noCode.body.needCode).toBe(true);
    expect(noCode.token).toBeUndefined();
    // The code used to enable it can't be used again; the next step's code works once.
    expect((await h.login(ADMIN_EMAIL, ADMIN_PASSWORD, totpCode(secret, step()))).status).toBe(401);
    const next = totpCode(secret, step() + 1);
    expect((await h.login(ADMIN_EMAIL, ADMIN_PASSWORD, next)).status).toBe(200);
    expect((await h.login(ADMIN_EMAIL, ADMIN_PASSWORD, next)).status).toBe(401);

    // Admins can't turn it off themselves while it is required.
    expect((await h.api("POST", "/api/v1/auth/totp/disable", { password: ADMIN_PASSWORD })).status).toBe(403);
  });
});

describe("device tokens", () => {
  it("rotates an old token at connect; the old one works until the new one is used", async () => {
    h = await harness();
    const a = h.sim("Q1");
    await a.start();
    const first = a.token!;
    a.stop();

    h.cfg.deviceTokenMaxAgeMs = 0; // every token is now due
    const b = h.sim("Q1", { deviceToken: first });
    await b.start();
    const second = b.token!;
    expect(second).not.toBe(first);
    b.stop();
    h.cfg.deviceTokenMaxAgeMs = 90 * 86_400_000;

    // Reply lost (agent kept the first token): still accepted, and it gets a fresh one.
    const c = h.sim("Q1", { deviceToken: first });
    await c.start();
    const third = c.token!;
    expect(third).not.toBe(first);
    expect(c.deviceId).toBe(a.deviceId);
    c.stop();

    // Using the newest token retires the old one.
    const d = h.sim("Q1", { deviceToken: third });
    await d.start();
    expect(d.token).toBe(third);
    d.stop();
    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(h.server.url.replace(/^http/, "ws") + "/ws/device");
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", serial: "Q1", agentVersion: "1", firmware: "1", deviceToken: first })));
      ws.on("close", (code) => resolve(code));
    });
    expect(closeCode).toBe(4003);
  });

  it("rotates a connected device's token on request", async () => {
    h = await harness();
    const a = h.sim("Q1");
    await a.start();
    const before = a.token;
    expect((await h.api("POST", `/api/v1/devices/${a.deviceId}/rotate-token`)).body).toEqual({ rotated: "now" });
    for (let i = 0; i < 50 && a.token === before; i++) await sleep(20);
    expect(a.token).not.toBe(before);
    expect(a.connected).toBe(true);
  });
});

describe("deleting a device", () => {
  it("removes it from the fleet and its rooms and disconnects it", async () => {
    h = await harness();
    const dash = await h.dashboard();
    const a = h.sim("Q1");
    await a.start();
    const room = (await h.api("POST", "/api/v1/rooms", { name: "Lab", deviceIds: [a.deviceId] })).body;

    expect((await h.api("DELETE", `/api/v1/devices/${a.deviceId}`)).status).toBe(204);
    await dash.waitFor((m) => m.type === "device_removed" && m.deviceId === a.deviceId);
    expect((await h.api("GET", "/api/v1/devices")).body).toHaveLength(0);
    expect((await h.api("GET", `/api/v1/rooms/${room.id}`)).body.deviceIds).toEqual([]);
    expect((await h.api("DELETE", `/api/v1/devices/${a.deviceId}`)).status).toBe(404);
  });
});

describe("dashboard files", () => {
  it("serves the built dashboard with security headers, and not the API's auth on it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vrf-dash-"));
    writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>t</title>");
    h = await harness({ dashboardDir: dir });
    const res = await fetch(h.server.url + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'self'/);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });
});
