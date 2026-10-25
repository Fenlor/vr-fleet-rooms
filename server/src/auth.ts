import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.js";
import { hashToken, newId, newToken } from "./ids.js";

/**
 * Dashboard users (spec: Security, Authentication): email + password, admin or instructor, TOTP
 * for admins. A login creates a server-side session whose random token is sent as an HttpOnly
 * cookie (only its hash is stored). The capture host uses a separate static service token.
 */

export type Role = "admin" | "instructor";

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  totpEnabled: boolean;
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export type Principal =
  | {
      kind: "user";
      user: User;
      sessionHash: string;
      /** Admin without TOTP while TOTP is required: may only set it up (and sign out). */
      restricted: boolean;
    }
  | { kind: "service" };

export interface AuthOptions {
  /** "required": admins must set up TOTP before doing anything else. */
  adminTotp: "required" | "optional";
  /** A session ends after this long unused. */
  sessionIdleMs: number;
  /** ...and this long after sign-in regardless. */
  sessionMaxMs: number;
}

export class AuthError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const userCols = (t = "") => `${t}id, ${t}email, ${t}name, ${t}role, ${t}totp_secret IS NOT NULL AS "totpEnabled",
  ${t}disabled, ${t}created_at AS "createdAt", ${t}last_login_at AS "lastLoginAt"`;
const USER_COLS = userCols();

export const MIN_PASSWORD = 10;

// ---- passwords (scrypt) -----------------------------------------------------

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 };

function scryptAsync(pw: string, salt: Buffer, o: typeof SCRYPT): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pw.normalize("NFKC"), salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: 128 * o.N * o.r * 2 }, (e, k) =>
      e ? reject(e) : resolve(k),
    ),
  );
}

/** "scrypt$N$r$p$salt$hash", base64url parts. */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, N, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scryptAsync(pw, Buffer.from(salt, "base64url"), { N: +N!, r: +r!, p: +p!, keylen: want.length });
  return timingSafeEqual(got, want);
}

/** Used when the email is unknown, so a miss takes as long as a wrong password. */
let dummyHash: Promise<string> | undefined;

// ---- TOTP (RFC 6238: SHA-1, 30 s, 6 digits) --------------------------------

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const TOTP_STEP_S = 30;

export function totpCode(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", base32Decode(secret)).update(msg).digest();
  const off = h[h.length - 1]! & 15;
  const n = (h.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, "0");
}

/** The time step `code` matches (allowing one step of clock drift), or null. */
export function verifyTotp(secret: string, code: string, now = Date.now()): number | null {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const step = Math.floor(now / 1000 / TOTP_STEP_S);
  for (const s of [step, step - 1, step + 1]) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, s)), Buffer.from(c))) return s;
  }
  return null;
}

export function totpUri(secret: string, email: string): string {
  const label = encodeURIComponent(`VR Fleet Rooms:${email}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("VR Fleet Rooms")}&algorithm=SHA1&digits=6&period=${TOTP_STEP_S}`;
}

// ---- failed sign-in throttling ---------------------------------------------

/** Per key (IP, email): after `limit` failures in `windowMs`, refuse until the window passes. */
class Throttle {
  private fails = new Map<string, number[]>();
  constructor(
    private limit: number,
    private windowMs: number,
  ) {}

  blockedFor(key: string, now = Date.now()): number {
    const list = (this.fails.get(key) ?? []).filter((t) => t > now - this.windowMs);
    this.fails.set(key, list);
    return list.length >= this.limit ? list[0]! + this.windowMs - now : 0;
  }

  fail(key: string, now = Date.now()): void {
    const list = this.fails.get(key) ?? [];
    list.push(now);
    this.fails.set(key, list);
    if (this.fails.size > 10_000) this.fails.clear(); // memory guard
  }

  clear(key: string): void {
    this.fails.delete(key);
  }
}

// ---- users and sessions ----------------------------------------------------

export class Auth {
  private ipThrottle = new Throttle(20, 15 * 60_000);
  private emailThrottle = new Throttle(8, 15 * 60_000);
  /** userId -> secret being set up (not active until confirmed with a code). */
  private pendingTotp = new Map<string, { secret: string; until: number }>();

  constructor(
    private db: Db,
    private opts: AuthOptions,
  ) {}

  // users

  async listUsers(): Promise<User[]> {
    return (await this.db.query<User>(`SELECT ${USER_COLS} FROM users ORDER BY lower(email)`)).rows;
  }

  async getUser(id: string): Promise<User | undefined> {
    return (await this.db.query<User>(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [id])).rows[0];
  }

  async userByEmail(email: string): Promise<User | undefined> {
    return (await this.db.query<User>(`SELECT ${USER_COLS} FROM users WHERE lower(email) = lower($1)`, [email])).rows[0];
  }

  async countUsers(): Promise<number> {
    return Number((await this.db.query<{ n: string }>(`SELECT count(*) AS n FROM users`)).rows[0]!.n);
  }

  async createUser(u: { email: string; name?: string | null; role: Role; password: string }): Promise<User> {
    checkPassword(u.password);
    if (await this.userByEmail(u.email)) throw new AuthError(409, "a user with that email already exists");
    const r = await this.db.query<User>(
      `INSERT INTO users (id, email, name, role, password_hash) VALUES ($1, $2, $3, $4, $5) RETURNING ${USER_COLS}`,
      [newId("u"), u.email.trim(), u.name?.trim() || null, u.role, await hashPassword(u.password)],
    );
    return r.rows[0]!;
  }

  /**
   * Change a user. Role changes, disabling, a new password and a TOTP reset end the user's other
   * sessions (`keepSession` is the caller's own, kept when they change their own password).
   */
  async updateUser(
    id: string,
    patch: { name?: string | null; role?: Role; disabled?: boolean; password?: string; resetTotp?: boolean },
    keepSession?: string,
  ): Promise<User> {
    const before = await this.getUser(id);
    if (!before) throw new AuthError(404, "user not found");
    const losesAdmin =
      before.role === "admin" && !before.disabled && ((patch.role && patch.role !== "admin") || patch.disabled === true);
    if (losesAdmin) await this.assertAnotherAdmin(id);
    if (patch.password !== undefined) checkPassword(patch.password);

    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => (vals.push(v), sets.push(`${col} = $${vals.length}`));
    if (patch.name !== undefined) set("name", patch.name?.trim() || null);
    if (patch.role !== undefined) set("role", patch.role);
    if (patch.disabled !== undefined) set("disabled", patch.disabled);
    if (patch.password !== undefined) set("password_hash", await hashPassword(patch.password));
    if (patch.resetTotp) (set("totp_secret", null), set("totp_last_step", null));
    if (sets.length) await this.db.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, vals);

    if (patch.role !== undefined || patch.disabled || patch.password !== undefined || patch.resetTotp) {
      await this.endSessions(id, keepSession);
    }
    return (await this.getUser(id))!;
  }

  async deleteUser(id: string): Promise<void> {
    const u = await this.getUser(id);
    if (!u) throw new AuthError(404, "user not found");
    if (u.role === "admin" && !u.disabled) await this.assertAnotherAdmin(id);
    await this.db.query(`DELETE FROM users WHERE id = $1`, [id]);
  }

  private async assertAnotherAdmin(exceptId: string): Promise<void> {
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM users WHERE role = 'admin' AND NOT disabled AND id <> $1`,
      [exceptId],
    );
    if (Number(r.rows[0]!.n) === 0) throw new AuthError(409, "there must be at least one active admin");
  }

  // sign-in

  /**
   * Check credentials and start a session. Throws 401 (with needCode when the password was right
   * but a TOTP code is needed) or 429 when throttled.
   */
  async login(
    email: string,
    password: string,
    code: string | undefined,
    meta: { ip?: string; userAgent?: string } = {},
  ): Promise<{ token: string; user: User }> {
    const ipKey = `ip:${meta.ip ?? "?"}`;
    const emailKey = `email:${email.trim().toLowerCase()}`;
    const wait = Math.max(this.ipThrottle.blockedFor(ipKey), this.emailThrottle.blockedFor(emailKey));
    if (wait > 0) throw new AuthError(429, `too many failed sign-ins; try again in ${Math.ceil(wait / 60_000)} min`);
    const fail = (msg = "wrong email or password", extra = {}) => {
      this.ipThrottle.fail(ipKey);
      this.emailThrottle.fail(emailKey);
      return new AuthError(401, msg, extra);
    };

    const row = (
      await this.db.query<{ id: string; password_hash: string; totp_secret: string | null; totp_last_step: string | null; disabled: boolean }>(
        `SELECT id, password_hash, totp_secret, totp_last_step, disabled FROM users WHERE lower(email) = lower($1)`,
        [email.trim()],
      )
    ).rows[0];
    if (!row) {
      await verifyPassword(password, await (dummyHash ??= hashPassword(randomBytes(12).toString("hex"))));
      throw fail();
    }
    if (!(await verifyPassword(password, row.password_hash)) || row.disabled) throw fail();

    if (row.totp_secret) {
      // A missing code is not a failure: the dashboard asks for it after the password.
      if (!code) throw new AuthError(401, "enter the code from your authenticator app", { needCode: true });
      const step = verifyTotp(row.totp_secret, code);
      // Each code works once (replay guard).
      if (step === null || (row.totp_last_step !== null && step <= Number(row.totp_last_step))) {
        throw fail("that code is not right; check your authenticator app", { needCode: true });
      }
      await this.db.query(`UPDATE users SET totp_last_step = $2 WHERE id = $1`, [row.id, step]);
    }

    this.emailThrottle.clear(emailKey);
    const token = newToken();
    await this.db.query(`INSERT INTO auth_sessions (token_hash, user_id, ip, user_agent) VALUES ($1, $2, $3, $4)`, [
      hashToken(token),
      row.id,
      meta.ip ?? null,
      meta.userAgent?.slice(0, 300) ?? null,
    ]);
    await this.db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [row.id]);
    return { token, user: (await this.getUser(row.id))! };
  }

  /** The signed-in user for a session token, or undefined (unknown, expired or disabled). */
  async session(token: string): Promise<Principal | undefined> {
    const r = await this.db.query<User & { sessionHash: string; idleMs: number; ageMs: number }>(
      `SELECT ${userCols("u.")}, s.token_hash AS "sessionHash",
              extract(epoch FROM now() - s.last_used_at) * 1000 AS "idleMs",
              extract(epoch FROM now() - s.created_at) * 1000 AS "ageMs"
       FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1`,
      [hashToken(token)],
    );
    const row = r.rows[0];
    if (!row) return undefined;
    if (row.disabled || Number(row.idleMs) > this.opts.sessionIdleMs || Number(row.ageMs) > this.opts.sessionMaxMs) {
      await this.db.query(`DELETE FROM auth_sessions WHERE token_hash = $1`, [row.sessionHash]);
      return undefined;
    }
    // Sliding expiry; at most one write a minute per session.
    if (Number(row.idleMs) > 60_000) {
      await this.db.query(`UPDATE auth_sessions SET last_used_at = now() WHERE token_hash = $1`, [row.sessionHash]);
    }
    const { sessionHash, idleMs: _i, ageMs: _a, ...user } = row;
    return {
      kind: "user",
      user,
      sessionHash,
      restricted: user.role === "admin" && !user.totpEnabled && this.opts.adminTotp === "required",
    };
  }

  async logout(sessionHash: string): Promise<void> {
    await this.db.query(`DELETE FROM auth_sessions WHERE token_hash = $1`, [sessionHash]);
  }

  async endSessions(userId: string, keepSessionHash?: string): Promise<void> {
    await this.db.query(`DELETE FROM auth_sessions WHERE user_id = $1 AND token_hash <> $2`, [userId, keepSessionHash ?? ""]);
  }

  async changeOwnPassword(userId: string, current: string, next: string, sessionHash: string): Promise<void> {
    const row = (await this.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [userId])).rows[0];
    if (!row || !(await verifyPassword(current, row.password_hash))) throw new AuthError(400, "the current password is wrong");
    await this.updateUser(userId, { password: next }, sessionHash);
  }

  // TOTP set-up

  /**
   * The secret being set up. Repeated calls within the set-up window return the same one, so a page
   * that asks twice (a reload, React's dev double render) can't show one secret while the server
   * waits for codes from another.
   */
  startTotp(user: User): { secret: string; uri: string } {
    const now = Date.now();
    const pending = this.pendingTotp.get(user.id);
    const secret = pending && pending.until > now ? pending.secret : base32Encode(randomBytes(20));
    this.pendingTotp.set(user.id, { secret, until: now + 10 * 60_000 });
    return { secret, uri: totpUri(secret, user.email) };
  }

  async confirmTotp(userId: string, code: string): Promise<void> {
    const p = this.pendingTotp.get(userId);
    if (!p || p.until < Date.now()) throw new AuthError(400, "set-up expired; start again");
    const step = verifyTotp(p.secret, code);
    if (step === null) throw new AuthError(400, "that code is not right; check the time on your phone and try again");
    this.pendingTotp.delete(userId);
    await this.db.query(`UPDATE users SET totp_secret = $2, totp_last_step = $3 WHERE id = $1`, [userId, p.secret, step]);
  }

  async disableTotp(user: User, password: string): Promise<void> {
    if (user.role === "admin" && this.opts.adminTotp === "required") {
      throw new AuthError(403, "admins must keep two-step sign-in; another admin can reset it");
    }
    const row = (await this.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [user.id])).rows[0];
    if (!row || !(await verifyPassword(password, row.password_hash))) throw new AuthError(400, "the password is wrong");
    await this.db.query(`UPDATE users SET totp_secret = NULL, totp_last_step = NULL WHERE id = $1`, [user.id]);
  }

  /** Remove sessions past their expiry (housekeeping). */
  async pruneSessions(): Promise<void> {
    await this.db.query(
      `DELETE FROM auth_sessions WHERE last_used_at < now() - $1 * interval '1 millisecond'
         OR created_at < now() - $2 * interval '1 millisecond'`,
      [this.opts.sessionIdleMs, this.opts.sessionMaxMs],
    );
  }
}

export function checkPassword(pw: string): void {
  if (pw.length < MIN_PASSWORD) throw new AuthError(400, `passwords need at least ${MIN_PASSWORD} characters`);
  if (pw.length > 200) throw new AuthError(400, "that password is too long");
}
