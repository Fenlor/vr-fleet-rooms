// Mirrors the control server's views (server/src/fleet.ts, repo.ts, alerts.ts).

export interface Device {
  id: string;
  serial: string;
  label: string | null;
  ip: string | null;
  agentVersion: string | null;
  firmware: string | null;
  enrolledAt: string;
  lastSeenAt: string | null;
  online: boolean;
  lastHeartbeatAt: string | null;
  headsetBattery: number | null;
  charging: boolean | null;
  controllerBattery: { l: number | null; r: number | null } | null;
  wifiRssi: number | null;
  foregroundPackage: string | null;
  proximity: "worn" | "removed" | "unknown";
  currentActivity: { activityId: string; expectPackage: string; since: string } | null;
  onTask: boolean;
  /** Real serial as seen over ADB by the capture host. */
  adbSerial?: string | null;
  /** Capture host can reach it over Wi-Fi ADB (screen view, hard stop, reboot); null = not checked. */
  adbReachable?: boolean | null;
  /** Why it isn't online (server live.ts): asleep / powered off / off or out of range / offline. */
  presence?: "online" | "asleep" | "powered_off" | "unreachable" | "offline";
  /** Capture host's probe: still answers at its IP. */
  onNetwork?: boolean | null;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: "admin" | "instructor";
  totpEnabled: boolean;
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Me {
  user: User;
  /** Admin who must set up two-step sign-in before anything else. */
  totpSetupRequired: boolean;
  adminTotp: "required" | "optional";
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

export interface Alert {
  alertId: string;
  deviceId: string;
  rule: string;
  metric: "headsetBattery" | "controllerBattery" | "offline";
  side?: "l" | "r";
  severity: "info" | "warning" | "critical";
  open: boolean;
  value: number | null;
  openedAt: string;
}

export type CommandStatus = "ok" | "not_installed" | "launch_failed" | "error" | "offline" | "timeout" | "pending";

export interface CommandResult {
  deviceId: string;
  status: CommandStatus;
  detail?: string;
}

export interface CommandOutcome {
  commandId: string;
  sessionId: string | null;
  results: CommandResult[];
}

export interface SessionEvent {
  deviceId: string | null;
  type: string;
  payload: any;
  at: string;
}

export interface Session {
  id: string;
  roomId: string | null;
  startedAt: string;
  endedAt: string | null;
  startedBy: string | null;
  events: SessionEvent[];
}
