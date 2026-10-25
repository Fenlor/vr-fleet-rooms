import type { Activity, CommandOutcome, Device, Me, Room, Session, User } from "./types";

// Signed in with an HttpOnly session cookie set by the server; the page never sees the token.

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The server's JSON error body (e.g. needCode, totpSetupRequired). */
    public data: any = {},
  ) {
    super(message);
  }
}

/** Called when a request finds the session gone (401), so the app can show the sign-in page. */
let onSignedOut: () => void = () => {};
export function setSignedOutHandler(fn: () => void): void {
  onSignedOut = fn;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/")) onSignedOut();
    throw new ApiError(res.status, data?.error ?? res.statusText, data);
  }
  return data as T;
}

export const auth = {
  /** Who is signed in, or null. */
  async me(): Promise<Me | null> {
    try {
      return await call<Me>("GET", "/auth/me");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null;
      throw e;
    }
  },
  login: (email: string, password: string, code?: string) =>
    call<{ user: User; totpSetupRequired: boolean }>("POST", "/auth/login", { email, password, ...(code ? { code } : {}) }),
  logout: () => call<void>("POST", "/auth/logout"),
  changePassword: (current: string, next: string) => call<void>("POST", "/auth/password", { current, next }),
  totpSetup: () => call<{ secret: string; uri: string }>("POST", "/auth/totp/setup"),
  totpEnable: (code: string) => call<void>("POST", "/auth/totp/enable", { code }),
  totpDisable: (password: string) => call<void>("POST", "/auth/totp/disable", { password }),
};

export const api = {
  renameDevice: (id: string, label: string | null) => call<Device>("PATCH", `/devices/${id}`, { label }),
  deleteDevice: (id: string) => call<void>("DELETE", `/devices/${id}`),
  rotateDeviceToken: (id: string) => call<{ rotated: "now" | "next_connect" }>("POST", `/devices/${id}/rotate-token`),
  rebootDevice: (id: string) => call<{ method: "adb" | "prompt" } & Partial<CommandOutcome>>("POST", `/devices/${id}/reboot`),

  createRoom: (name: string, deviceIds: string[]) => call<Room>("POST", "/rooms", { name, deviceIds }),
  updateRoom: (id: string, patch: { name?: string; deviceIds?: string[] }) => call<Room>("PATCH", `/rooms/${id}`, patch),
  deleteRoom: (id: string) => call<void>("DELETE", `/rooms/${id}`),
  launch: (roomId: string, activityId: string, deviceIds?: string[]) =>
    call<CommandOutcome>("POST", `/rooms/${roomId}/launch`, { activityId, deviceIds }),
  /** hard: also force-stop the launched app over ADB where possible (Home alone leaves apps running). */
  stop: (roomId: string, deviceIds?: string[], hard = true) =>
    call<CommandOutcome & { forceStopped?: string[] }>("POST", `/rooms/${roomId}/stop`, { deviceIds, hard }),
  message: (roomId: string, text: string, seconds: number, deviceIds?: string[]) =>
    call<CommandOutcome>("POST", `/rooms/${roomId}/message`, { text, seconds, deviceIds }),
  endSession: (roomId: string) => call<{ sessionId: string | null }>("POST", `/rooms/${roomId}/end-session`),

  createActivity: (a: { type: Activity["type"]; label: string; packageName?: string; url?: string; videoPath?: string }) =>
    call<Activity>("POST", "/activities", a),
  deleteActivity: (id: string) => call<void>("DELETE", `/activities/${id}`),

  users: () => call<User[]>("GET", "/users"),
  createUser: (u: { email: string; name?: string | null; role: User["role"]; password: string }) => call<User>("POST", "/users", u),
  updateUser: (id: string, patch: { name?: string | null; role?: User["role"]; disabled?: boolean; password?: string; resetTotp?: true }) =>
    call<User>("PATCH", `/users/${id}`, patch),
  deleteUser: (id: string) => call<void>("DELETE", `/users/${id}`),

  sessions: (roomId?: string) => call<Session[]>("GET", `/sessions${roomId ? `?roomId=${encodeURIComponent(roomId)}` : ""}`),
};
