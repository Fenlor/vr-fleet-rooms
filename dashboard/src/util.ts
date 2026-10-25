import { useEffect, useState } from "react";
import type { Activity, Alert, CommandStatus, Device } from "./types";

/** Same rule as the server (live.ts): Horizon OS shell and system panels count as home. */
export function isHome(pkg: string | null): boolean {
  return pkg === null || pkg === "home" || pkg === "com.oculus.vrshell" || pkg.startsWith("com.oculus.panelapp.");
}

export type StatusKind = "offline" | "asleep" | "poweredoff" | "unreachable" | "removed" | "ontask" | "offtask" | "inapp" | "home";

export interface DeviceStatus {
  kind: StatusKind;
  label: string;
  /** What is in front, in words. */
  detail: string;
}

/** Unlabelled headsets go by the last 4 characters of their serial, as HMS names them. */
export function deviceName(d: Device): string {
  return d.label || (d.adbSerial ? d.adbSerial.slice(-4).toUpperCase() : d.serial);
}

export function appName(pkg: string | null, activities: Activity[]): string {
  if (isHome(pkg)) return "Home";
  if (pkg === "com.oculus.browser") return "Browser";
  const a = activities.find((x) => x.type === "app" && x.packageName === pkg);
  if (a) return a.label;
  const last = pkg!.split(".").pop()!;
  return last.length > 2 ? last : pkg!;
}

export function deviceStatus(d: Device, activities: Activity[]): DeviceStatus {
  const running = d.currentActivity ? activities.find((a) => a.id === d.currentActivity!.activityId) : undefined;
  const front = appName(d.foregroundPackage, activities);
  if (!d.online) {
    switch (d.presence) {
      case "asleep":
        return { kind: "asleep", label: "Asleep", detail: lastSeen(d) };
      case "powered_off":
        return { kind: "poweredoff", label: "Powered off", detail: `${lastSeen(d)}; press the power button to turn on` };
      case "unreachable":
        return { kind: "unreachable", label: "Off or out of range", detail: lastSeen(d) };
      default:
        return { kind: "offline", label: "Offline", detail: lastSeen(d) };
    }
  }
  if (d.proximity === "removed") return { kind: "removed", label: "Not worn", detail: front };
  if (d.onTask) return { kind: "ontask", label: "On task", detail: running?.label ?? front };
  if (d.currentActivity) return { kind: "offtask", label: "Off task", detail: `${front} (expected ${running?.label ?? "activity"})` };
  if (!isHome(d.foregroundPackage)) return { kind: "inapp", label: "In app", detail: front };
  return { kind: "home", label: "Home", detail: "Ready" };
}

/**
 * Sort key for the phone list: the headsets an instructor should look at first. Lower sorts
 * higher. Critical alerts (offline, flat battery) first, then off task, then warnings, then not
 * worn; headsets that are fine (home, in an app, on task) go last.
 */
export function attentionRank(kind: StatusKind, alerts: Alert[]): number {
  if (alerts.some((a) => a.severity === "critical")) return 0;
  if (kind === "offtask") return 1;
  if (alerts.some((a) => a.severity === "warning")) return 2;
  switch (kind) {
    case "removed":
      return 3;
    case "offline":
    case "unreachable":
    case "poweredoff":
      return 4;
    case "asleep":
      return 5;
    case "inapp":
      return 6;
    case "home":
      return 7;
    default:
      return 8; // on task
  }
}

export function lastSeen(d: Device): string {
  const t = d.lastHeartbeatAt ?? d.lastSeenAt;
  return t ? `last seen ${ago(Date.parse(t))}` : "never connected";
}

export function ago(t: number): string {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

export const RESULT_TEXT: Record<CommandStatus, string> = {
  ok: "Done",
  pending: "Waiting",
  not_installed: "Not installed",
  launch_failed: "Crashed",
  error: "Error",
  offline: "Offline",
  timeout: "No reply",
};

export function wifiBars(rssi: number | null): number {
  if (rssi === null) return 0;
  if (rssi >= -55) return 4;
  if (rssi >= -65) return 3;
  if (rssi >= -75) return 2;
  return 1;
}

/** Re-render every `ms` (for "x s ago" text and fading badges). */
export function useTick(ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
  return n;
}

export function useHashRoute(): string[] {
  const read = () => location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [parts, setParts] = useState(read);
  useEffect(() => {
    const on = () => setParts(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parts;
}

export function go(path: string): void {
  location.hash = path;
}

/** Wi-Fi ADB status in words, for the fleet table and headset panel. */
export function adbText(d: { online: boolean; adbReachable?: boolean | null }): { text: string; tone: "ok" | "warn" | "muted" } {
  if (!d.online) return { text: "–", tone: "muted" };
  if (d.adbReachable === true) return { text: "Ready", tone: "ok" };
  if (d.adbReachable === false) return { text: "Plug in to re-arm", tone: "warn" };
  return { text: "Not checked", tone: "muted" };
}

/** Narrow (phone-sized) window: the room page shows a status list and a bottom action bar. */
export function usePhone(): boolean {
  return useMediaQuery("(max-width: 640px)");
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}
