import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerApi, SESSION_COOKIE, STAFF, type Access } from "./api.js";
import { Auth, type Principal } from "./auth.js";
import type { Config } from "./config.js";
import { openDb, type Db } from "./db.js";
import { Fleet } from "./fleet.js";
import { Repo } from "./repo.js";

export interface Server {
  app: FastifyInstance;
  fleet: Fleet;
  repo: Repo;
  auth: Auth;
  db: Db;
  /** Base URL once listening, e.g. http://127.0.0.1:8080 */
  url: string;
  close(): Promise<void>;
}

function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readCookie(req: FastifyRequest, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || undefined;
  }
  return undefined;
}

/**
 * Who is calling: the service token (capture host) or a user session, from the session cookie
 * (dashboard) or `Authorization: Bearer <session token>` (scripts). `viaCookie` matters for the
 * cross-site check.
 */
async function identify(req: FastifyRequest, cfg: Config, auth: Auth): Promise<{ who: Principal; viaCookie: boolean } | undefined> {
  const h = req.headers.authorization;
  const bearer = h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
  if (bearer) {
    if (tokenMatches(bearer, cfg.serviceToken)) return { who: { kind: "service" }, viaCookie: false };
    const s = await auth.session(bearer);
    return s && { who: s, viaCookie: false };
  }
  const c = readCookie(req, SESSION_COOKIE);
  const s = c ? await auth.session(c) : undefined;
  if (s) return { who: s, viaCookie: true };
  // AUTH=off: everyone without a session is the first admin. Treated like a cookie, so the
  // same-origin check still stops other sites from driving the headsets through a lab browser.
  if (cfg.auth.off) {
    const admin = (await auth.listUsers()).find((u) => u.role === "admin" && !u.disabled);
    if (admin) return { who: { kind: "user", user: admin, sessionHash: "", restricted: false }, viaCookie: true };
  }
  return undefined;
}

/**
 * Browsers attach the cookie to cross-site requests too (SameSite=Strict stops most, not other
 * hosts on the same site). So with cookie auth, writes and WebSocket upgrades must come from our
 * own origin. Requests without an Origin header are not from a browser page.
 */
function sameOrigin(req: FastifyRequest, cfg: Config): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (cfg.auth.allowedOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Content-Security-Policy for the dashboard; LiveKit's URL must be allowed to connect. */
function csp(cfg: Config): string {
  const lk = cfg.livekit ? new URL(cfg.livekit.url) : undefined;
  const lkHosts = lk ? [`ws://${lk.host}`, `wss://${lk.host}`, `http://${lk.host}`, `https://${lk.host}`] : [];
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' blob: mediastream:",
    "worker-src 'self' blob:",
    `connect-src 'self' ${lkHosts.join(" ")}`.trim(),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

export async function startServer(cfg: Config, opts: { db?: Db; logger?: boolean } = {}): Promise<Server> {
  const db = opts.db ?? (await openDb(cfg));
  const repo = new Repo(db);
  const auth = new Auth(db, cfg.auth);
  if (cfg.initialAdmin && (await auth.countUsers()) === 0) {
    await auth.createUser({ ...cfg.initialAdmin, role: "admin", name: "Admin" });
    console.log(`  created the first admin: ${cfg.initialAdmin.email}`);
  }
  const fleet = new Fleet(repo, cfg, await repo.alertRules());

  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 64 * 1024,
    ...(cfg.trustProxy ? { trustProxy: cfg.trustProxy } : {}),
    ...(cfg.tls ? { https: { cert: readFileSync(cfg.tls.certFile), key: readFileSync(cfg.tls.keyFile) } } : {}),
  });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.get("/health", async () => ({ ok: true }));

  app.addHook("onRequest", async (req, reply) => {
    const url = req.url.split("?")[0]!;
    if (!url.startsWith("/api/") && url !== "/ws/dashboard") return;
    const access: Access = req.routeOptions.config?.access ?? STAFF;
    if (access === "public") return;
    const id = await identify(req, cfg, auth);
    if (!id) return reply.status(401).send({ error: "unauthorised" });
    const writes = req.method !== "GET" && req.method !== "HEAD";
    if (id.viaCookie && (writes || url === "/ws/dashboard") && !sameOrigin(req, cfg)) {
      return reply.status(403).send({ error: "cross-site request refused" });
    }
    req.principal = id.who;
    if (access === "self") return id.who.kind === "user" ? undefined : reply.status(403).send({ error: "sign in as a user" });
    const role = id.who.kind === "service" ? "service" : id.who.user.role;
    if (!access.includes(role)) return reply.status(403).send({ error: `not allowed for ${role}s` });
    if (id.who.kind === "user" && id.who.restricted) {
      return reply.status(403).send({ error: "set up two-step sign-in first", totpSetupRequired: true });
    }
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header("content-security-policy", csp(cfg));
      reply.header("x-frame-options", "DENY");
    }
    if (req.url.startsWith("/api/")) reply.header("cache-control", "no-store");
  });

  // Devices authenticate inside the socket with their hello (device token or enrolment secret).
  app.get("/ws/device", { websocket: true }, (socket, req) => fleet.attachDevice(socket, req.ip));
  app.get("/ws/dashboard", { websocket: true }, (socket, req) => void fleet.attachDashboard(socket, req.principal));

  registerApi(app, fleet, repo, auth, cfg);

  // The built dashboard (hash routing, so plain files are enough).
  if (cfg.dashboardDir) {
    await app.register(fastifyStatic, {
      root: cfg.dashboardDir,
      wildcard: false,
      setHeaders: (reply, file) =>
        reply.header("cache-control", /[\\/]assets[\\/]/.test(file) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
  }

  const prune = setInterval(() => void auth.pruneSessions().catch(() => {}), 3_600_000);
  prune.unref();

  const address = await app.listen({ host: cfg.host, port: cfg.port });
  return {
    app,
    fleet,
    repo,
    auth,
    db,
    url: address.replace("[::1]", "127.0.0.1"),
    async close() {
      clearInterval(prune);
      await fleet.close();
      await app.close();
      await db.close();
    },
  };
}
