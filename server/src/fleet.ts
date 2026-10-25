import { timingSafeEqual } from "node:crypto";
import type { WebSocket } from "ws";
import { AlertEngine, type Alert } from "./alerts.js";
import { CommandTracker, type CommandResult } from "./commands.js";
import type { Principal } from "./auth.js";
import type { Config } from "./config.js";
import { isHomePackage, LiveState, type DeviceLive } from "./live.js";
import {
  parseDeviceMessage,
  stamp,
  type DeviceMessage,
  type Hello,
  type ServerToDevice,
} from "./protocol.js";
import { activityPayload, type Activity, type AlertRule, type DeviceRow, type Repo } from "./repo.js";

/** Screen stream qualities, lowest first (the capture host maps them to frame rate and size). */
export const STREAM_QUALITIES = ["grid", "medium", "large", "full"] as const;
export type StreamQuality = (typeof STREAM_QUALITIES)[number];

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

interface CommandMeta {
  type: ServerToDevice["type"];
  roomId: string | null;
  sessionId: string | null;
  activity?: Activity;
}

export interface CommandOutcome {
  commandId: string;
  sessionId: string | null;
  results: CommandResult[];
}

/**
 * The control server's core: live device state, the device and dashboard WebSocket hubs, command
 * fan-out with acks, alerting and session history.
 */
export class Fleet {
  readonly live = new LiveState();
  readonly alerts: AlertEngine;
  private commands: CommandTracker;
  private deviceSockets = new Map<string, WebSocket>();
  /** Dashboard socket -> who signed in (to close it when their session ends). */
  private dashboards = new Map<WebSocket, { userId: string | null; sessionHash: string | null }>();
  /** Snapshots still being built for newly attached dashboards; close() waits for them. */
  private attaching = new Set<Promise<void>>();
  private commandMeta = new Map<string, CommandMeta>();
  private seen = new Set<string>();
  private sweeper: NodeJS.Timeout;
  private lastSeenFlush = 0;

  constructor(
    private repo: Repo,
    private cfg: Config,
    rules: AlertRule[],
  ) {
    this.alerts = new AlertEngine(rules);
    this.commands = new CommandTracker(cfg.timings.ackTimeoutMs);
    this.sweeper = setInterval(() => void this.sweep(), cfg.timings.sweepMs);
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    this.commands.shutdown();
    for (const ws of [...this.deviceSockets.values(), ...this.dashboards.keys()]) ws.close(1001, "server shutting down");
    // Let in-flight snapshot queries finish while the database is still there.
    await Promise.allSettled([...this.attaching]);
    await this.flushLastSeen();
  }

  // ---- device hub -----------------------------------------------------------

  attachDevice(ws: WebSocket, remoteIp: string | undefined): void {
    let deviceId: string | null = null;
    // Handle frames strictly in order (hello is async and must finish before anything else).
    let queue = Promise.resolve();
    const helloTimer = setTimeout(() => ws.close(4001, "hello timeout"), this.cfg.timings.helloTimeoutMs);

    ws.on("message", (data) => {
      queue = queue.then(async () => {
        let msg: DeviceMessage | Hello | null;
        try {
          msg = parseDeviceMessage(String(data));
        } catch {
          return; // malformed frame: ignore, as for unknown types
        }
        if (!msg) return;
        if (deviceId === null) {
          if (msg.type !== "hello") return void ws.close(4002, "hello required");
          deviceId = await this.handleHello(ws, msg, remoteIp);
          if (deviceId) clearTimeout(helloTimer);
          return;
        }
        if (msg.type === "hello") return; // duplicate hello: ignore
        await this.handleDeviceMessage(deviceId, msg);
      }).catch((err) => console.error("device message error", err));
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      // Offline is decided by the heartbeat sweep (30 s), not the socket, so Wi-Fi blips don't flap,
      // except after an announced shutdown: then it is powered off now.
      if (deviceId && this.deviceSockets.get(deviceId) === ws) {
        this.deviceSockets.delete(deviceId);
        if (this.live.get(deviceId).shutdownAnnounced) this.pushState(deviceId, this.live.setOnline(deviceId, false));
      }
    });
  }

  private async handleHello(ws: WebSocket, hello: Hello, remoteIp: string | undefined): Promise<string | null> {
    let device: DeviceRow | undefined;
    let reply: ServerToDevice;
    if (hello.deviceToken) {
      const found = await this.repo.deviceByToken(hello.deviceToken);
      if (!found || found.device.serial !== hello.serial) {
        ws.close(4003, "unknown device token");
        return null;
      }
      device = found.device;
      reply = { type: "hello_ok", deviceId: device.id, label: device.label };
      // Rotation (spec: every 90 days): the agent stores a deviceToken that comes with hello_ok.
      if (found.previous || found.ageMs >= this.cfg.deviceTokenMaxAgeMs) {
        reply.deviceToken = await this.repo.rotateDeviceToken(device.id, found.previous);
      } else {
        await this.repo.dropPreviousToken(device.id);
      }
    } else if (hello.enrolmentSecret && safeEqual(hello.enrolmentSecret, this.cfg.enrolmentSecret)) {
      const reg = await this.repo.registerDevice(hello.serial);
      device = reg.device;
      reply = { type: "registered", deviceId: device.id, deviceToken: reg.token, label: device.label };
    } else {
      ws.close(4003, "not authorised");
      return null;
    }

    const old = this.deviceSockets.get(device.id);
    if (old && old !== ws) old.close(4000, "replaced by a newer connection");
    this.deviceSockets.set(device.id, ws);

    await this.repo.touchDevice(device.id, {
      ip: hello.ip ?? remoteIp,
      agentVersion: hello.agentVersion,
      firmware: hello.firmware,
    });
    ws.send(JSON.stringify(stamp(reply)));
    // hello counts as a heartbeat
    this.onTelemetry(device.id, {});
    this.broadcast({ type: "device_registered", device: await this.deviceView(device.id) });
    return device.id;
  }

  private async handleDeviceMessage(deviceId: string, msg: DeviceMessage): Promise<void> {
    switch (msg.type) {
      case "heartbeat":
      case "state": {
        const { type: _t, at: _a, ...telemetry } = msg;
        this.onTelemetry(deviceId, telemetry);
        return;
      }
      case "ack":
        this.onAck(deviceId, msg.commandId, msg.status, msg.detail);
        return;
      case "event":
        if (msg.kind === "shutting_down") this.live.markShutdown(deviceId);
        await this.recordForDevice(deviceId, "device_event", { kind: msg.kind, activityId: msg.activityId, detail: msg.detail });
        this.broadcast({ type: "device_event", deviceId, kind: msg.kind, activityId: msg.activityId ?? null });
        return;
    }
  }

  private onTelemetry(deviceId: string, t: Parameters<LiveState["applyTelemetry"]>[1]): void {
    const changed = this.live.applyTelemetry(deviceId, t, Date.now());
    this.seen.add(deviceId);
    this.pushState(deviceId, changed);
    if (changed.online) this.pushAlerts(this.alerts.setOffline(deviceId, false));
    this.pushAlerts(this.alerts.evaluateBattery(this.live.get(deviceId)));
  }

  private onAck(deviceId: string, commandId: string, status: CommandResult["status"], detail?: string): void {
    if (status === "pending" || status === "offline" || status === "timeout") return;
    if (!this.commands.ack(deviceId, commandId, status, detail)) return;
    const meta = this.commandMeta.get(commandId);
    if (!meta) return;
    if (meta.type === "launch" && status === "ok" && meta.activity) {
      this.pushState(
        deviceId,
        this.live.setActivity(deviceId, {
          activityId: meta.activity.id,
          expectPackage: this.expectedPackage(meta.activity),
          since: new Date().toISOString(),
        }),
      );
    } else if (meta.type === "stop" && status === "ok") {
      this.pushState(deviceId, this.live.setActivity(deviceId, null));
    }
  }

  private expectedPackage(a: Activity): string {
    if (a.type === "app") return a.packageName!;
    if (a.type === "url") return this.cfg.browserPackage;
    return this.cfg.agentPackage;
  }

  private send(deviceId: string, msg: ServerToDevice): boolean {
    const ws = this.deviceSockets.get(deviceId);
    if (!ws || ws.readyState !== ws.OPEN || !this.live.get(deviceId).online) return false;
    ws.send(JSON.stringify(stamp(msg)));
    return true;
  }

  // ---- offline sweep --------------------------------------------------------

  private async sweep(): Promise<void> {
    const cutoff = Date.now() - this.cfg.timings.offlineMs;
    for (const d of this.live.all()) {
      if (d.online && d.lastHeartbeatAt !== null && d.lastHeartbeatAt < cutoff) {
        this.pushState(d.deviceId, this.live.setOnline(d.deviceId, false));
        // Only a headset that went quiet while worn is an alarm; asleep / powered off are expected.
        if (this.live.get(d.deviceId).presence === "offline") this.pushAlerts(this.alerts.setOffline(d.deviceId, true));
      }
    }
    if (Date.now() - this.lastSeenFlush > 10_000) await this.flushLastSeen();
  }

  private async flushLastSeen(): Promise<void> {
    this.lastSeenFlush = Date.now();
    const ids = [...this.seen];
    this.seen.clear();
    await this.repo.setLastSeen(ids).catch((err) => console.error("lastSeen flush failed", err));
  }

  // ---- dashboard hub --------------------------------------------------------

  /**
   * Register a dashboard socket and send it the snapshot. The snapshot's queries run after the
   * upgrade, so the socket may already be gone (or the server closing) by the time they finish:
   * a failure then is dropped, never thrown into the route handler.
   */
  attachDashboard(ws: WebSocket, who?: Principal): Promise<void> {
    this.dashboards.set(ws, who?.kind === "user" ? { userId: who.user.id, sessionHash: who.sessionHash } : { userId: null, sessionHash: null });
    ws.on("close", () => this.dashboards.delete(ws));
    const p = this.snapshot()
      .then((snap) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(stamp(snap)));
      })
      .catch((err) => {
        if (ws.readyState !== ws.OPEN) return; // closed meanwhile; nothing to tell
        console.error("dashboard snapshot failed", err);
        ws.close(1011, "snapshot failed");
      })
      .finally(() => this.attaching.delete(p));
    this.attaching.add(p);
    return p;
  }

  async snapshot() {
    const [devices, rooms, activities] = await Promise.all([
      this.devicesView(),
      this.repo.listRooms(),
      this.repo.listActivities(),
    ]);
    return {
      type: "snapshot" as const,
      devices,
      rooms,
      activities,
      openAlerts: this.alerts.openAlerts(),
      limits: { maxScreens: this.cfg.maxScreens },
    };
  }

  private broadcast(msg: object): void {
    const frame = JSON.stringify(stamp(msg));
    for (const ws of this.dashboards.keys()) if (ws.readyState === ws.OPEN) ws.send(frame);
  }

  private pushState(deviceId: string, changed: Partial<DeviceLive>): void {
    if (Object.keys(changed).length) this.broadcast({ type: "device_state", deviceId, ...changed });
  }

  private pushAlerts(alerts: Alert[]): void {
    for (const a of alerts) {
      this.broadcast({ type: "alert", ...a });
      void this.recordForDevice(a.deviceId, a.open ? "alert_open" : "alert_close", a);
    }
  }

  /** Write an event to every open session of the rooms this device is in. */
  private async recordForDevice(deviceId: string, type: string, payload: unknown): Promise<void> {
    try {
      for (const s of await this.repo.openSessionsForDevice(deviceId)) {
        await this.repo.addSessionEvent(s, deviceId, type, payload);
      }
    } catch (err) {
      console.error("session event failed", err);
    }
  }

  // ---- views ----------------------------------------------------------------

  /** Device rows with live state merged in (GET /devices and the dashboard snapshot). */
  async devicesView() {
    const rows = await this.repo.listDevices();
    return rows.map((r) => this.merge(r));
  }

  async deviceView(id: string) {
    const r = await this.repo.getDevice(id);
    return r ? this.merge(r) : undefined;
  }

  private merge(r: DeviceRow) {
    const { deviceId: _d, lastHeartbeatAt, ...live } = this.live.get(r.id);
    return {
      ...r,
      ...live,
      lastHeartbeatAt: lastHeartbeatAt ? new Date(lastHeartbeatAt).toISOString() : null,
      atHome: isHomePackage(live.foregroundPackage),
    };
  }

  // ---- commands -------------------------------------------------------------

  private async targets(roomId: string, deviceIds?: string[]): Promise<string[]> {
    const room = await this.repo.getRoom(roomId);
    if (!room) throw new HttpError(404, "room not found");
    if (!deviceIds) return room.deviceIds;
    const notInRoom = deviceIds.filter((id) => !room.deviceIds.includes(id));
    if (notInRoom.length) throw new HttpError(400, `devices not in room: ${notInRoom.join(", ")}`);
    return deviceIds;
  }

  /** Fan a command out, wait for acks (or launchSummaryMs at most), push results to dashboards. */
  private async run(
    deviceIds: string[],
    meta: CommandMeta,
    build: (commandId: string) => ServerToDevice,
  ): Promise<CommandOutcome> {
    let snapshot: () => CommandResult[] = () => [];
    const handle = this.commands.dispatch(
      deviceIds,
      (deviceId, commandId) => {
        this.commandMeta.set(commandId, meta);
        return this.send(deviceId, build(commandId));
      },
      (r, commandId) => {
        this.broadcast({ type: "command_result", commandId, results: snapshot() });
        if (meta.sessionId) void this.repo.addSessionEvent(meta.sessionId, r.deviceId, "ack", { commandId, ...r });
      },
    );
    snapshot = handle.snapshot;
    const { commandId } = handle;
    setTimeout(() => this.commandMeta.delete(commandId), 120_000).unref();
    if (meta.sessionId) {
      await this.repo.addSessionEvent(meta.sessionId, null, meta.type, {
        commandId,
        activityId: meta.activity?.id,
        deviceIds,
      });
    }
    const results = await Promise.race([
      handle.settled,
      new Promise<CommandResult[]>((r) => setTimeout(() => r(handle.snapshot()), this.cfg.timings.launchSummaryMs)),
    ]);
    this.broadcast({ type: "command_result", commandId, results });
    return { commandId, sessionId: meta.sessionId, results };
  }

  async launch(roomId: string, activityId: string, deviceIds: string[] | undefined, by: string | null) {
    const activity = await this.repo.getActivity(activityId);
    if (!activity) throw new HttpError(404, "activity not found");
    const targets = await this.targets(roomId, deviceIds);
    const sessionId = await this.repo.ensureSession(roomId, by);
    const payload = activityPayload(activity);
    return this.run(targets, { type: "launch", roomId, sessionId, activity }, (commandId) => ({
      type: "launch",
      commandId,
      activityId: activity.id,
      activity: payload,
    }));
  }

  /**
   * Stop: the agent closes its own player and brings home forward. Other apps keep running behind
   * home (S2), so `hard` also force-stops the launched app over ADB where the capture host can reach
   * the headset.
   */
  async stop(roomId: string, deviceIds: string[] | undefined, hard = false) {
    const targets = await this.targets(roomId, deviceIds);
    const sessionId = (await this.repo.openSession(roomId)) ?? null;
    // Read what was running before the stop acks clear it.
    const toKill = hard
      ? targets
          .map((id) => ({ id, live: this.live.get(id) }))
          .filter((x) => x.live.adbReachable && x.live.currentActivity && !isHomePackage(x.live.currentActivity.expectPackage))
          .map((x) => ({ id: x.id, pkg: x.live.currentActivity!.expectPackage }))
      : [];
    const outcome = await this.run(targets, { type: "stop", roomId, sessionId }, (commandId) => ({ type: "stop", commandId }));
    const forceStopped: string[] = [];
    for (const k of toKill) {
      if (k.pkg === this.cfg.agentPackage) continue; // never kill the agent itself
      if (await this.capture(`/devices/${k.id}/force-stop`, { package: k.pkg })) forceStopped.push(k.id);
    }
    return { ...outcome, forceStopped };
  }

  async message(roomId: string, text: string, seconds: number, deviceIds: string[] | undefined) {
    const targets = await this.targets(roomId, deviceIds);
    const sessionId = (await this.repo.openSession(roomId)) ?? null;
    return this.run(targets, { type: "message", roomId, sessionId }, (commandId) => ({
      type: "message",
      commandId,
      text,
      seconds,
    }));
  }

  /**
   * Reboot: over ADB via the capture host when it can reach the headset; otherwise ask the
   * participant through the agent (spec fallback).
   */
  async reboot(deviceId: string) {
    if (!(await this.repo.getDevice(deviceId))) throw new HttpError(404, "device not found");
    if (this.live.get(deviceId).adbReachable && (await this.capture(`/devices/${deviceId}/reboot`, {}))) {
      return { method: "adb" as const };
    }
    const outcome = await this.run([deviceId], { type: "reboot_prompt", roomId: null, sessionId: null }, (commandId) => ({
      type: "reboot_prompt",
      commandId,
    }));
    return { method: "prompt" as const, ...outcome };
  }

  // ---- screen streams (on demand) -------------------------------------------

  /**
   * viewer (one dashboard tab) -> what it is showing and at what quality, until when. Each request
   * replaces that viewer's list, so a tab that shows fewer screens lowers their quality at once.
   */
  private watched = new Map<string, { until: number; streams: Map<string, StreamQuality> }>();
  static readonly WATCH_TTL_MS = 30_000;

  /** A dashboard is showing these headsets; it repeats this while it does (every ~10 s, and on change). */
  watch(viewer: string, streams: { deviceId: string; quality: StreamQuality }[]): void {
    // Dashboards already keep to the limit; this guards against a client that doesn't.
    const kept = streams.slice(0, this.cfg.maxScreens);
    if (!kept.length) return void this.watched.delete(viewer);
    this.watched.set(viewer, { until: Date.now() + Fleet.WATCH_TTL_MS, streams: new Map(kept.map((s) => [s.deviceId, s.quality])) });
  }

  /** Headsets the capture host should stream, each at the best quality any dashboard wants. */
  wantedStreams(): { deviceId: string; quality: StreamQuality }[] {
    const now = Date.now();
    const best = new Map<string, StreamQuality>();
    for (const [viewer, w] of this.watched) {
      if (w.until < now) {
        this.watched.delete(viewer);
        continue;
      }
      for (const [id, q] of w.streams) {
        const cur = best.get(id);
        if (!cur || STREAM_QUALITIES.indexOf(q) > STREAM_QUALITIES.indexOf(cur)) best.set(id, q);
      }
    }
    return [...best].map(([deviceId, quality]) => ({ deviceId, quality }));
  }

  // ---- capture host ---------------------------------------------------------

  /** The capture host reports whether it can reach a headset over Wi-Fi ADB, and its real serial. */
  async reportAdb(
    deviceId: string,
    reachable: boolean,
    adbSerial: string | undefined,
    onNetwork?: boolean,
    controllerBattery?: { l: number | null; r: number | null },
  ): Promise<void> {
    const d = await this.repo.getDevice(deviceId);
    if (!d) throw new HttpError(404, "device not found");
    if (adbSerial && adbSerial !== d.adbSerial) {
      await this.repo.setAdbSerial(deviceId, adbSerial);
      // Unlabelled headsets take the name HMS gives them: the serial's last 4 characters, in capitals.
      if (!d.label) await this.repo.renameDevice(deviceId, adbSerial.slice(-4).toUpperCase());
      await this.broadcastDevice(deviceId);
    }
    this.pushState(deviceId, {
      ...this.live.setAdbReachable(deviceId, reachable),
      ...(onNetwork === undefined ? {} : this.live.setOnNetwork(deviceId, onNetwork)),
      // Controller battery comes from the capture host; it's stale once ADB can't reach the headset.
      ...(controllerBattery ? this.live.setControllerBatteryFromAdb(deviceId, controllerBattery) : {}),
      ...(!reachable ? this.live.setControllerBatteryFromAdb(deviceId, null) : {}),
    });
    const live = this.live.get(deviceId);
    if (controllerBattery && live.online) this.pushAlerts(this.alerts.evaluateBattery(live));
  }

  /** POST to the capture host; false if it isn't configured, unreachable or refuses. */
  private async capture(path: string, body: object): Promise<boolean> {
    if (!this.cfg.captureUrl) return false;
    try {
      const res = await fetch(this.cfg.captureUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.cfg.serviceToken}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Tell a connected agent its new label; fire and forget. */
  notifyLabel(deviceId: string, label: string): void {
    void this.run([deviceId], { type: "set_label", roomId: null, sessionId: null }, (commandId) => ({
      type: "set_label",
      commandId,
      label,
    }));
  }

  /** Close dashboards of a user (all their sessions, or one session) after sign-out or a change. */
  closeDashboards(match: { userId?: string; sessionHash?: string; exceptSessionHash?: string }): void {
    for (const [ws, who] of this.dashboards) {
      const hit =
        (match.userId !== undefined && who.userId === match.userId && who.sessionHash !== match.exceptSessionHash) ||
        (match.sessionHash !== undefined && who.sessionHash === match.sessionHash);
      if (hit) ws.close(4401, "signed out");
    }
  }

  // ---- device admin -----------------------------------------------------------

  /**
   * Forget a headset. If its agent is still installed it will enrol again with the enrolment
   * secret the next time it connects (remove it from HMS first to retire it for good).
   */
  async deleteDevice(id: string): Promise<boolean> {
    const ws = this.deviceSockets.get(id);
    this.deviceSockets.delete(id);
    if (!(await this.repo.deleteDevice(id))) return false;
    ws?.close(4003, "device removed");
    this.live.forget(id);
    for (const w of this.watched.values()) w.streams.delete(id);
    this.seen.delete(id);
    this.pushAlerts(this.alerts.forget(id));
    this.broadcast({ type: "device_removed", deviceId: id });
    await this.broadcastRooms();
    return true;
  }

  /** Replace a device's token now if it is connected, otherwise at its next connection. */
  async rotateDeviceToken(id: string): Promise<{ rotated: "now" | "next_connect" }> {
    const d = await this.repo.getDevice(id);
    if (!d) throw new HttpError(404, "device not found");
    const ws = this.deviceSockets.get(id);
    if (ws && ws.readyState === ws.OPEN) {
      const token = await this.repo.rotateDeviceToken(id, false);
      ws.send(JSON.stringify(stamp({ type: "hello_ok", deviceId: id, label: d.label, deviceToken: token } satisfies ServerToDevice)));
      return { rotated: "now" };
    }
    await this.repo.expireDeviceToken(id);
    return { rotated: "next_connect" };
  }

  broadcastRooms = async () => this.broadcast({ type: "rooms", rooms: await this.repo.listRooms() });
  broadcastActivities = async () => this.broadcast({ type: "activities", activities: await this.repo.listActivities() });
  broadcastDevice = async (id: string) => this.broadcast({ type: "device_updated", device: await this.deviceView(id) });
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
