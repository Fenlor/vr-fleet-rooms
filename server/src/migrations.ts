import type { Db } from "./db.js";

/**
 * Numbered schema migrations, applied in order at startup, one transaction each. Never edit a
 * migration that has shipped; add a new one. Migration 1 is the schema from before migrations
 * existed (every statement idempotent), so databases created then adopt it unchanged.
 */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "initial schema",
    sql: `
CREATE TABLE IF NOT EXISTS devices (
  id             text PRIMARY KEY,
  serial         text NOT NULL UNIQUE,
  label          text,
  hms_device_id  text,
  ip             text,
  agent_version  text,
  firmware       text,
  token_hash     text,
  enrolled_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz
);

ALTER TABLE devices ADD COLUMN IF NOT EXISTS adb_serial text;

CREATE TABLE IF NOT EXISTS rooms (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS room_devices (
  room_id    text NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  device_id  text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  PRIMARY KEY (room_id, device_id)
);

CREATE TABLE IF NOT EXISTS activities (
  id            text PRIMARY KEY,
  type          text NOT NULL CHECK (type IN ('app', 'url', 'video')),
  label         text NOT NULL,
  package_name  text,
  url           text,
  video_path    text,
  thumbnail     text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id          text PRIMARY KEY,
  room_id     text REFERENCES rooms(id) ON DELETE SET NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,
  started_by  text
);

CREATE TABLE IF NOT EXISTS session_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id  text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  device_id   text,
  type        text NOT NULL,
  payload     jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_events_session ON session_events(session_id, at);

CREATE TABLE IF NOT EXISTS alert_rules (
  id         text PRIMARY KEY,
  metric     text NOT NULL CHECK (metric IN ('headsetBattery', 'controllerBattery', 'offline')),
  threshold  numeric NOT NULL,
  severity   text NOT NULL CHECK (severity IN ('info', 'warning', 'critical'))
);
INSERT INTO alert_rules (id, metric, threshold, severity) VALUES
  ('rule_headset_battery', 'headsetBattery', 20, 'warning'),
  ('rule_controller_battery', 'controllerBattery', 15, 'warning'),
  ('rule_offline', 'offline', 30, 'critical')
ON CONFLICT (id) DO NOTHING;
`,
  },
  {
    version: 2,
    name: "users, login sessions, device token rotation",
    sql: `
CREATE TABLE users (
  id             text PRIMARY KEY,
  email          text NOT NULL,
  name           text,
  role           text NOT NULL CHECK (role IN ('admin', 'instructor')),
  password_hash  text NOT NULL,
  totp_secret    text,
  totp_last_step bigint,
  disabled       boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz
);
CREATE UNIQUE INDEX users_email ON users (lower(email));

CREATE TABLE auth_sessions (
  token_hash    text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  ip            text,
  user_agent    text
);
CREATE INDEX auth_sessions_user ON auth_sessions (user_id);

ALTER TABLE devices ADD COLUMN token_issued_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE devices ADD COLUMN prev_token_hash text;
CREATE INDEX devices_token ON devices (token_hash);
CREATE INDEX devices_prev_token ON devices (prev_token_hash);
`,
  },
];

/** Bring the database up to the latest migration. Safe when several processes start at once. */
export async function migrate(db: Db): Promise<number[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version     integer PRIMARY KEY,
    name        text NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now()
  )`);
  const applied: number[] = [];
  for (const m of MIGRATIONS) {
    const did = await db.tx(async (q) => {
      // Serialise concurrent starters; the lock is released at commit.
      await q.query(`SELECT pg_advisory_xact_lock(727274)`);
      const done = await q.query(`SELECT 1 FROM schema_migrations WHERE version = $1`, [m.version]);
      if (done.rows.length) return false;
      await q.exec(m.sql);
      await q.query(`INSERT INTO schema_migrations (version, name) VALUES ($1, $2)`, [m.version, m.name]);
      return true;
    });
    if (did) applied.push(m.version);
  }
  return applied;
}
