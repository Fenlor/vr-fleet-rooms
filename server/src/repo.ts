import type { Db } from "./db.js";
import { hashToken, newId, newToken } from "./ids.js";
import type { ActivityPayload } from "./protocol.js";

export interface DeviceRow {
  id: string;
  serial: string;
  label: string | null;
  ip: string | null;
  agentVersion: string | null;
  firmware: string | null;
  enrolledAt: string;
  lastSeenAt: string | null;
  /** Real headset serial as seen over ADB by the capture host (the agent can't read it). */
  adbSerial: string | null;
}

export interface Room {
  id: string;
  name: string;
  createdBy: string | null;
  createdAt: string;
  deviceIds: string[];
}

export interface Activity {
  id: string;
  type: "app" | "url" | "video";
  label: string;
  packageName: string | null;
  url: string | null;
  videoPath: string | null;
  thumbnail: string | null;
}

export interface AlertRule {
  id: string;
  metric: "headsetBattery" | "controllerBattery" | "offline";
  threshold: number;
  severity: "info" | "warning" | "critical";
}

const DEVICE_COLS = `id, serial, label, ip, agent_version AS "agentVersion", firmware,
  enrolled_at AS "enrolledAt", last_seen_at AS "lastSeenAt", adb_serial AS "adbSerial"`;
const ACTIVITY_COLS = `id, type, label, package_name AS "packageName", url, video_path AS "videoPath", thumbnail`;

export class Repo {
  constructor(private db: Db) {}

  // ---- devices ----

  async listDevices(): Promise<DeviceRow[]> {
    const r = await this.db.query<DeviceRow>(`SELECT ${DEVICE_COLS} FROM devices ORDER BY label NULLS LAST, serial`);
    return r.rows;
  }

  async getDevice(id: string): Promise<DeviceRow | undefined> {
    const r = await this.db.query<DeviceRow>(`SELECT ${DEVICE_COLS} FROM devices WHERE id = $1`, [id]);
    return r.rows[0];
  }

  /**
   * The device a token belongs to. `previous` means it is the token replaced at the last rotation
   * (the agent has not stored the new one yet); `ageMs` is the current token's age.
   */
  async deviceByToken(token: string): Promise<{ device: DeviceRow; previous: boolean; ageMs: number } | undefined> {
    const h = hashToken(token);
    const r = await this.db.query<DeviceRow & { previous: boolean; ageMs: number }>(
      `SELECT ${DEVICE_COLS}, token_hash <> $1 AS previous,
              extract(epoch FROM now() - token_issued_at) * 1000 AS "ageMs"
       FROM devices WHERE token_hash = $1 OR prev_token_hash = $1`,
      [h],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    const { previous, ageMs, ...device } = row;
    return { device, previous, ageMs: Number(ageMs) };
  }

  /**
   * First registration with the enrolment secret. A known serial (agent reinstalled, app data
   * cleared) keeps its id and label but gets a new token; the old tokens stop working.
   */
  async registerDevice(serial: string): Promise<{ device: DeviceRow; token: string }> {
    const token = newToken();
    const r = await this.db.query<DeviceRow>(
      `INSERT INTO devices (id, serial, token_hash) VALUES ($1, $2, $3)
       ON CONFLICT (serial) DO UPDATE SET token_hash = EXCLUDED.token_hash, token_issued_at = now(), prev_token_hash = NULL
       RETURNING ${DEVICE_COLS}`,
      [newId("d"), serial, hashToken(token)],
    );
    return { device: r.rows[0]!, token };
  }

  /**
   * Issue a new token. The current one stays valid as the previous token until the agent connects
   * with the new one (so a lost reply can't lock a headset out). If the agent presented the
   * previous token it never stored the last new one, so that one is simply replaced.
   */
  async rotateDeviceToken(id: string, presentedPrevious: boolean): Promise<string> {
    const token = newToken();
    await this.db.query(
      presentedPrevious
        ? `UPDATE devices SET token_hash = $2, token_issued_at = now() WHERE id = $1`
        : `UPDATE devices SET prev_token_hash = token_hash, token_hash = $2, token_issued_at = now() WHERE id = $1`,
      [id, hashToken(token)],
    );
    return token;
  }

  /** The agent connected with its current token, so the previous one is no longer needed. */
  async dropPreviousToken(id: string): Promise<void> {
    await this.db.query(`UPDATE devices SET prev_token_hash = NULL WHERE id = $1 AND prev_token_hash IS NOT NULL`, [id]);
  }

  /** Make the token due for rotation at the device's next connection. */
  async expireDeviceToken(id: string): Promise<boolean> {
    const r = await this.db.query(`UPDATE devices SET token_issued_at = 'epoch' WHERE id = $1 RETURNING id`, [id]);
    return r.rows.length > 0;
  }

  /** Forget a device (room memberships go with it; session history keeps its id). */
  async deleteDevice(id: string): Promise<boolean> {
    return (await this.db.query(`DELETE FROM devices WHERE id = $1 RETURNING id`, [id])).rows.length > 0;
  }

  async touchDevice(id: string, fields: { ip?: string; agentVersion?: string; firmware?: string }): Promise<void> {
    await this.db.query(
      `UPDATE devices SET last_seen_at = now(),
         ip = COALESCE($2, ip), agent_version = COALESCE($3, agent_version), firmware = COALESCE($4, firmware)
       WHERE id = $1`,
      [id, fields.ip ?? null, fields.agentVersion ?? null, fields.firmware ?? null],
    );
  }

  async setLastSeen(ids: string[]): Promise<void> {
    if (ids.length) await this.db.query(`UPDATE devices SET last_seen_at = now() WHERE id = ANY($1)`, [ids]);
  }

  async setAdbSerial(id: string, adbSerial: string): Promise<void> {
    await this.db.query(`UPDATE devices SET adb_serial = $2 WHERE id = $1`, [id, adbSerial]);
  }

  async renameDevice(id: string, label: string | null): Promise<DeviceRow | undefined> {
    const r = await this.db.query<DeviceRow>(`UPDATE devices SET label = $2 WHERE id = $1 RETURNING ${DEVICE_COLS}`, [
      id,
      label,
    ]);
    return r.rows[0];
  }

  // ---- rooms ----

  async listRooms(): Promise<Room[]> {
    const r = await this.db.query<Room>(
      `SELECT r.id, r.name, r.created_by AS "createdBy", r.created_at AS "createdAt",
              COALESCE(array_agg(rd.device_id) FILTER (WHERE rd.device_id IS NOT NULL), '{}') AS "deviceIds"
       FROM rooms r LEFT JOIN room_devices rd ON rd.room_id = r.id
       GROUP BY r.id ORDER BY r.name`,
    );
    return r.rows;
  }

  async getRoom(id: string): Promise<Room | undefined> {
    return (await this.listRooms()).find((r) => r.id === id);
  }

  async createRoom(name: string, deviceIds: string[], createdBy: string | null): Promise<Room> {
    const id = newId("r");
    await this.db.query(`INSERT INTO rooms (id, name, created_by) VALUES ($1, $2, $3)`, [id, name, createdBy]);
    await this.setRoomDevices(id, deviceIds);
    return (await this.getRoom(id))!;
  }

  async updateRoom(id: string, patch: { name?: string; deviceIds?: string[] }): Promise<Room | undefined> {
    if (patch.name !== undefined) await this.db.query(`UPDATE rooms SET name = $2 WHERE id = $1`, [id, patch.name]);
    if (patch.deviceIds !== undefined) await this.setRoomDevices(id, patch.deviceIds);
    return this.getRoom(id);
  }

  private async setRoomDevices(roomId: string, deviceIds: string[]): Promise<void> {
    await this.db.query(`DELETE FROM room_devices WHERE room_id = $1`, [roomId]);
    if (deviceIds.length) {
      // Unknown device ids are skipped rather than failing the whole update.
      await this.db.query(
        `INSERT INTO room_devices (room_id, device_id)
         SELECT $1, d.id FROM devices d WHERE d.id = ANY($2) ON CONFLICT DO NOTHING`,
        [roomId, deviceIds],
      );
    }
  }

  async deleteRoom(id: string): Promise<boolean> {
    const r = await this.db.query(`DELETE FROM rooms WHERE id = $1 RETURNING id`, [id]);
    return r.rows.length > 0;
  }

  async roomsForDevice(deviceId: string): Promise<string[]> {
    const r = await this.db.query<{ roomId: string }>(
      `SELECT room_id AS "roomId" FROM room_devices WHERE device_id = $1`,
      [deviceId],
    );
    return r.rows.map((x) => x.roomId);
  }

  // ---- activities ----

  async listActivities(): Promise<Activity[]> {
    return (await this.db.query<Activity>(`SELECT ${ACTIVITY_COLS} FROM activities ORDER BY label`)).rows;
  }

  async getActivity(id: string): Promise<Activity | undefined> {
    return (await this.db.query<Activity>(`SELECT ${ACTIVITY_COLS} FROM activities WHERE id = $1`, [id])).rows[0];
  }

  async createActivity(a: Omit<Activity, "id">): Promise<Activity> {
    const r = await this.db.query<Activity>(
      `INSERT INTO activities (id, type, label, package_name, url, video_path, thumbnail)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${ACTIVITY_COLS}`,
      [newId("a"), a.type, a.label, a.packageName, a.url, a.videoPath, a.thumbnail],
    );
    return r.rows[0]!;
  }

  async deleteActivity(id: string): Promise<boolean> {
    return (await this.db.query(`DELETE FROM activities WHERE id = $1 RETURNING id`, [id])).rows.length > 0;
  }

  // ---- sessions ----

  async openSession(roomId: string): Promise<string | undefined> {
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE room_id = $1 AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`,
      [roomId],
    );
    return r.rows[0]?.id;
  }

  /** The room's open session, starting one if there is none. */
  async ensureSession(roomId: string, startedBy: string | null): Promise<string> {
    const open = await this.openSession(roomId);
    if (open) return open;
    const id = newId("s");
    await this.db.query(`INSERT INTO sessions (id, room_id, started_by) VALUES ($1, $2, $3)`, [id, roomId, startedBy]);
    return id;
  }

  async endSession(roomId: string): Promise<string | undefined> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE sessions SET ended_at = now() WHERE room_id = $1 AND ended_at IS NULL RETURNING id`,
      [roomId],
    );
    return r.rows[0]?.id;
  }

  /** Open sessions for every room this device belongs to. */
  async openSessionsForDevice(deviceId: string): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `SELECT s.id FROM sessions s JOIN room_devices rd ON rd.room_id = s.room_id
       WHERE rd.device_id = $1 AND s.ended_at IS NULL`,
      [deviceId],
    );
    return r.rows.map((x) => x.id);
  }

  async addSessionEvent(sessionId: string, deviceId: string | null, type: string, payload: unknown): Promise<void> {
    await this.db.query(`INSERT INTO session_events (session_id, device_id, type, payload) VALUES ($1, $2, $3, $4)`, [
      sessionId,
      deviceId,
      type,
      JSON.stringify(payload ?? null),
    ]);
  }

  async listSessions(roomId?: string): Promise<unknown[]> {
    const r = await this.db.query(
      `SELECT s.id, s.room_id AS "roomId", s.started_at AS "startedAt", s.ended_at AS "endedAt",
              s.started_by AS "startedBy",
              COALESCE(json_agg(json_build_object('deviceId', e.device_id, 'type', e.type,
                       'payload', e.payload, 'at', e.at) ORDER BY e.at) FILTER (WHERE e.id IS NOT NULL), '[]') AS events
       FROM sessions s LEFT JOIN session_events e ON e.session_id = s.id
       WHERE ($1::text IS NULL OR s.room_id = $1)
       GROUP BY s.id ORDER BY s.started_at DESC LIMIT 100`,
      [roomId ?? null],
    );
    return r.rows;
  }

  // ---- alert rules ----

  async alertRules(): Promise<AlertRule[]> {
    const r = await this.db.query<AlertRule>(`SELECT id, metric, threshold::float8 AS threshold, severity FROM alert_rules`);
    return r.rows;
  }
}

export function activityPayload(a: Activity): ActivityPayload {
  switch (a.type) {
    case "app":
      return { type: "app", packageName: a.packageName!, label: a.label };
    case "url":
      return { type: "url", url: a.url!, label: a.label };
    case "video":
      return { type: "video", videoPath: a.videoPath!, label: a.label };
  }
}
