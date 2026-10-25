import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AuthError, type Auth, type Principal } from "./auth.js";
import type { Config } from "./config.js";
import { HttpError, STREAM_QUALITIES, type Fleet } from "./fleet.js";
import { subscribeToken } from "./livekit.js";
import type { Repo } from "./repo.js";

/**
 * Who may call a route (route config `access`). Routes under /api without one are for signed-in
 * staff (admin or instructor). "self": any signed-in user, even an admin who still has to set up
 * TOTP (the sign-in and own-account routes).
 */
export type Access = "public" | "self" | readonly ("admin" | "instructor" | "service")[];

declare module "fastify" {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    principal?: Principal;
  }
}

export const STAFF = ["admin", "instructor"] as const;
const ADMIN = { config: { access: ["admin"] as const } };
const SELF = { config: { access: "self" as const } };
const PUBLIC = { config: { access: "public" as const } };
const STAFF_OR_SERVICE = { config: { access: ["admin", "instructor", "service"] as const } };
const SERVICE = { config: { access: ["service"] as const } };

export const SESSION_COOKIE = "vrf_session";

const IdList = z.array(z.string()).max(500);

const RoomCreate = z.object({ name: z.string().trim().min(1).max(100), deviceIds: IdList.default([]) });
const RoomPatch = z.object({ name: z.string().trim().min(1).max(100).optional(), deviceIds: IdList.optional() });
const DevicePatch = z.object({ label: z.string().trim().max(60).nullable() });
const Launch = z.object({ activityId: z.string(), deviceIds: IdList.optional() });
const Stop = z.object({ deviceIds: IdList.optional(), hard: z.boolean().default(false) });
const AdbReport = z.object({
  reachable: z.boolean(),
  adbSerial: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/).optional(),
  /** Does the headset still answer at its IP (any reply, even refused)? */
  onNetwork: z.boolean().optional(),
  /** Read over ADB (the agent can't); null = that controller isn't connected. */
  controllerBattery: z.object({ l: z.number().min(0).max(100).nullable(), r: z.number().min(0).max(100).nullable() }).optional(),
});
const Message = z.object({
  text: z.string().trim().min(1).max(200),
  seconds: z.number().int().min(1).max(60).default(8),
  deviceIds: IdList.optional(),
});
// Loose on purpose: lab accounts may use local addresses such as admin@localhost.
const Email = z.string().trim().max(200).regex(/^[^\s@]+@[^\s@]+$/, "enter an email address");
const RoleEnum = z.enum(["admin", "instructor"]);
const Login = z.object({ email: z.string().trim().max(200), password: z.string().max(200), code: z.string().max(12).optional() });
const UserCreate = z.object({ email: Email, name: z.string().trim().max(100).nullish(), role: RoleEnum, password: z.string() });
const UserPatch = z.object({
  name: z.string().trim().max(100).nullish(),
  role: RoleEnum.optional(),
  disabled: z.boolean().optional(),
  password: z.string().optional(),
  resetTotp: z.literal(true).optional(),
});
const Watch = z.object({
  /** One dashboard tab; its next request replaces this list. */
  viewer: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).default("default"),
  deviceIds: IdList,
  /** Per-headset quality; unlisted ones get "grid". */
  quality: z.record(z.string(), z.enum(STREAM_QUALITIES)).default({}),
});
const PasswordChange = z.object({ current: z.string().max(200), next: z.string() });

const ActivityCreate = z.discriminatedUnion("type", [
  z.object({ type: z.literal("app"), label: z.string().trim().min(1).max(100), packageName: z.string().regex(/^[A-Za-z0-9_.]+$/), thumbnail: z.string().max(2048).optional() }),
  z.object({ type: z.literal("url"), label: z.string().trim().min(1).max(100), url: z.url({ protocol: /^https?$/ }), thumbnail: z.string().max(2048).optional() }),
  z.object({ type: z.literal("video"), label: z.string().trim().min(1).max(100), videoPath: z.string().min(1).max(1024), thumbnail: z.string().max(2048).optional() }),
]);

type Params = { id: string };

/** REST API under /api/v1 (spec: "REST API"). */
export function registerApi(app: FastifyInstance, fleet: Fleet, repo: Repo, auth: Auth, cfg: Config): void {
  const body = <T>(schema: z.ZodType<T>, req: FastifyRequest): T => {
    const r = schema.safeParse(req.body ?? {});
    if (!r.success) throw new HttpError(400, z.prettifyError(r.error));
    return r.data;
  };
  const notFound = (what: string) => new HttpError(404, `${what} not found`);

  app.setErrorHandler((err: unknown, _req, reply: FastifyReply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (err instanceof AuthError) return reply.status(err.status).send({ error: err.message, ...err.extra });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message });
    console.error(err);
    return reply.status(500).send({ error: "internal error" });
  });

  /** Who did it, for room and session history. */
  const by = (req: FastifyRequest) => (req.principal?.kind === "user" ? req.principal.user.email : "service");
  const me = (req: FastifyRequest) => {
    if (req.principal?.kind !== "user") throw new HttpError(403, "sign in as a user");
    return req.principal;
  };
  const cookie = (token: string, maxAgeS: number) =>
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${cfg.auth.cookieSecure ? "; Secure" : ""}`;

  // ---- sign-in and own account ----
  app.post("/api/v1/auth/login", PUBLIC, async (req, reply) => {
    const b = body(Login, req);
    const { token, user } = await auth.login(b.email, b.password, b.code, { ip: req.ip, userAgent: req.headers["user-agent"] });
    reply.header("set-cookie", cookie(token, Math.floor(cfg.auth.sessionMaxMs / 1000)));
    return { user, totpSetupRequired: user.role === "admin" && !user.totpEnabled && cfg.auth.adminTotp === "required" };
  });

  app.post("/api/v1/auth/logout", SELF, async (req, reply) => {
    const p = me(req);
    await auth.logout(p.sessionHash);
    fleet.closeDashboards({ sessionHash: p.sessionHash });
    reply.header("set-cookie", cookie("", 0));
    return reply.status(204).send();
  });

  app.get("/api/v1/auth/me", SELF, async (req) => {
    const p = me(req);
    return { user: p.user, totpSetupRequired: p.restricted, adminTotp: cfg.auth.adminTotp };
  });

  app.post("/api/v1/auth/password", SELF, async (req, reply) => {
    const p = me(req);
    const b = body(PasswordChange, req);
    await auth.changeOwnPassword(p.user.id, b.current, b.next, p.sessionHash);
    fleet.closeDashboards({ userId: p.user.id, exceptSessionHash: p.sessionHash });
    return reply.status(204).send();
  });

  app.post("/api/v1/auth/totp/setup", SELF, async (req) => auth.startTotp(me(req).user));

  app.post("/api/v1/auth/totp/enable", SELF, async (req, reply) => {
    await auth.confirmTotp(me(req).user.id, body(z.object({ code: z.string().max(12) }), req).code);
    return reply.status(204).send();
  });

  app.post("/api/v1/auth/totp/disable", SELF, async (req, reply) => {
    await auth.disableTotp(me(req).user, body(z.object({ password: z.string().max(200) }), req).password);
    return reply.status(204).send();
  });

  // ---- users (admin) ----
  app.get("/api/v1/users", ADMIN, async () => auth.listUsers());

  app.post("/api/v1/users", ADMIN, async (req, reply) => {
    const b = body(UserCreate, req);
    return reply.status(201).send(await auth.createUser(b));
  });

  app.patch<{ Params: Params }>("/api/v1/users/:id", ADMIN, async (req) => {
    const p = me(req);
    const b = body(UserPatch, req);
    if (req.params.id === p.user.id && (b.disabled || (b.role && b.role !== p.user.role))) {
      throw new HttpError(409, "you can't disable yourself or change your own role");
    }
    const user = await auth.updateUser(req.params.id, b, req.params.id === p.user.id ? p.sessionHash : undefined);
    if (b.role !== undefined || b.disabled || b.password !== undefined || b.resetTotp) {
      fleet.closeDashboards({ userId: user.id, exceptSessionHash: p.sessionHash });
    }
    return user;
  });

  app.delete<{ Params: Params }>("/api/v1/users/:id", ADMIN, async (req, reply) => {
    if (req.params.id === me(req).user.id) throw new HttpError(409, "you can't delete yourself");
    await auth.deleteUser(req.params.id);
    fleet.closeDashboards({ userId: req.params.id });
    return reply.status(204).send();
  });

  // ---- devices ----
  app.get("/api/v1/devices", STAFF_OR_SERVICE, async () => fleet.devicesView());

  app.patch<{ Params: Params }>("/api/v1/devices/:id", ADMIN, async (req) => {
    const { label } = body(DevicePatch, req);
    const d = await repo.renameDevice(req.params.id, label || null);
    if (!d) throw notFound("device");
    if (label) fleet.notifyLabel(d.id, label);
    await fleet.broadcastDevice(d.id);
    return fleet.deviceView(d.id);
  });

  app.post<{ Params: Params }>("/api/v1/devices/:id/reboot", async (req) => fleet.reboot(req.params.id));

  app.delete<{ Params: Params }>("/api/v1/devices/:id", ADMIN, async (req, reply) => {
    if (!(await fleet.deleteDevice(req.params.id))) throw notFound("device");
    return reply.status(204).send();
  });

  app.post<{ Params: Params }>("/api/v1/devices/:id/rotate-token", ADMIN, async (req) => fleet.rotateDeviceToken(req.params.id));

  // Reported by the capture host.
  app.post<{ Params: Params }>("/api/v1/devices/:id/adb", SERVICE, async (req, reply) => {
    const b = body(AdbReport, req);
    await fleet.reportAdb(req.params.id, b.reachable, b.adbSerial, b.onNetwork, b.controllerBattery);
    return reply.status(204).send();
  });

  // ---- rooms ----
  app.get("/api/v1/rooms", async () => repo.listRooms());

  app.get<{ Params: Params }>("/api/v1/rooms/:id", async (req) => {
    return (await repo.getRoom(req.params.id)) ?? Promise.reject(notFound("room"));
  });

  app.post("/api/v1/rooms", async (req, reply) => {
    const b = body(RoomCreate, req);
    const room = await repo.createRoom(b.name, b.deviceIds, by(req));
    await fleet.broadcastRooms();
    return reply.status(201).send(room);
  });

  app.patch<{ Params: Params }>("/api/v1/rooms/:id", async (req) => {
    const room = await repo.updateRoom(req.params.id, body(RoomPatch, req));
    if (!room) throw notFound("room");
    await fleet.broadcastRooms();
    return room;
  });

  app.delete<{ Params: Params }>("/api/v1/rooms/:id", async (req, reply) => {
    if (!(await repo.deleteRoom(req.params.id))) throw notFound("room");
    await fleet.broadcastRooms();
    return reply.status(204).send();
  });

  app.post<{ Params: Params }>("/api/v1/rooms/:id/launch", async (req) => {
    const b = body(Launch, req);
    return fleet.launch(req.params.id, b.activityId, b.deviceIds, by(req));
  });

  app.post<{ Params: Params }>("/api/v1/rooms/:id/stop", async (req) => {
    const b = body(Stop, req);
    return fleet.stop(req.params.id, b.deviceIds, b.hard);
  });

  app.post<{ Params: Params }>("/api/v1/rooms/:id/message", async (req) => {
    const b = body(Message, req);
    return fleet.message(req.params.id, b.text, b.seconds, b.deviceIds);
  });

  app.post<{ Params: Params }>("/api/v1/rooms/:id/end-session", async (req) => {
    if (!(await repo.getRoom(req.params.id))) throw notFound("room");
    return { sessionId: (await repo.endSession(req.params.id)) ?? null };
  });

  // ---- activities ----
  app.get("/api/v1/activities", async () => repo.listActivities());

  app.post("/api/v1/activities", ADMIN, async (req, reply) => {
    const b = body(ActivityCreate, req);
    const a = await repo.createActivity({
      type: b.type,
      label: b.label,
      packageName: b.type === "app" ? b.packageName : null,
      url: b.type === "url" ? b.url : null,
      videoPath: b.type === "video" ? b.videoPath : null,
      thumbnail: b.thumbnail ?? null,
    });
    await fleet.broadcastActivities();
    return reply.status(201).send(a);
  });

  app.delete<{ Params: Params }>("/api/v1/activities/:id", ADMIN, async (req, reply) => {
    if (!(await repo.deleteActivity(req.params.id))) throw notFound("activity");
    await fleet.broadcastActivities();
    return reply.status(204).send();
  });

  // ---- screen streams ----
  // LiveKit subscribe token for a dashboard. One room holds every headset's track (named by device id).
  app.post("/api/v1/stream/watch", async (req, reply) => {
    const b = body(Watch, req);
    // Viewers are per user, so one user can't replace another's list.
    const viewer = `${req.principal?.kind === "user" ? req.principal.user.id : "service"}:${b.viewer}`;
    fleet.watch(viewer, b.deviceIds.map((deviceId) => ({ deviceId, quality: b.quality[deviceId] ?? "grid" })));
    return reply.status(204).send();
  });

  app.get("/api/v1/stream/wanted", SERVICE, async () => {
    const streams = fleet.wantedStreams();
    return { deviceIds: streams.map((s) => s.deviceId), streams };
  });

  app.get("/api/v1/stream/token", async () => {
    if (!cfg.livekit) throw new HttpError(503, "screen streaming is not configured (LIVEKIT_* not set)");
    const identity = `dash-${randomBytes(4).toString("hex")}`;
    return { url: cfg.livekit.url, room: cfg.livekit.room, token: subscribeToken(cfg.livekit, identity) };
  });

  // ---- sessions ----
  app.get<{ Querystring: { roomId?: string } }>("/api/v1/sessions", async (req) => repo.listSessions(req.query.roomId));
}
