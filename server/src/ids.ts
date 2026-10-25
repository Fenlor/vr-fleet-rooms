import { createHash, randomBytes } from "node:crypto";

/** Short prefixed random id, e.g. d_3fK9x2LwQ1c. Prefixes: d device, r room, a activity, s session, c command, al alert. */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("base64url")}`;
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
