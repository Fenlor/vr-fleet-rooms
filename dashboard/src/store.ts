/**
 * Live fleet state fed by /ws/dashboard: a full snapshot on connect, then deltas.
 * Exposed to React through useSyncExternalStore.
 */
import { useSyncExternalStore } from "react";
import type { Activity, Alert, CommandResult, Device, Room } from "./types";

export interface LastResult {
  commandId: string;
  status: CommandResult["status"];
  detail?: string;
  at: number;
}

export interface State {
  connection: "connecting" | "open" | "closed" | "unauthorised";
  loaded: boolean;
  devices: Record<string, Device>;
  rooms: Room[];
  activities: Activity[];
  alerts: Record<string, Alert>;
  /** Most recent command outcome per device (for tile badges). */
  lastResult: Record<string, LastResult>;
  /** Recent device events per device, newest first (max 20). */
  events: Record<string, { kind: string; at: number }[]>;
  /** Most live screens to show at once (server STREAM_MAX_SCREENS). */
  maxScreens: number;
}

let state: State = {
  connection: "connecting",
  loaded: false,
  devices: {},
  rooms: [],
  activities: [],
  alerts: {},
  lastResult: {},
  events: {},
  maxScreens: 40,
};

const listeners = new Set<() => void>();
function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => select(state),
  );
}

export const getState = () => state;

// ---- socket -----------------------------------------------------------------

let ws: WebSocket | null = null;
let retry = 1000;
let stopped = false;

export function connect(): void {
  stopped = false;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  // The session cookie goes with the upgrade request.
  const sock = new WebSocket(`${proto}://${location.host}/ws/dashboard`);
  ws = sock;
  set({ connection: "connecting" });
  let opened = false;
  sock.onopen = () => {
    opened = true;
    retry = 1000;
    set({ connection: "open" });
  };
  sock.onmessage = (e) => handle(JSON.parse(e.data));
  sock.onclose = (e) => {
    if (sock !== ws || stopped) return;
    if (e.code === 4401) return set({ connection: "unauthorised" }); // signed out elsewhere
    // A refused upgrade (session gone) closes before open; check before retrying forever.
    if (!opened) {
      void fetch("/api/v1/auth/me").then((r) => {
        if (r.status === 401) set({ connection: "unauthorised" });
        else schedule();
      }, schedule);
    } else schedule();
  };
}

function schedule() {
  set({ connection: "closed" });
  setTimeout(() => !stopped && connect(), retry);
  retry = Math.min(retry * 2, 15_000);
}

export function disconnect(): void {
  stopped = true;
  ws?.close();
  ws = null;
}

function handle(m: any): void {
  switch (m.type) {
    case "snapshot":
      set({
        loaded: true,
        devices: Object.fromEntries((m.devices as Device[]).map((d) => [d.id, d])),
        rooms: m.rooms,
        activities: m.activities,
        alerts: Object.fromEntries((m.openAlerts as Alert[]).map((a) => [a.alertId, a])),
        maxScreens: m.limits?.maxScreens ?? 40,
      });
      return;
    case "device_state": {
      const { type: _t, at: _a, deviceId, ...changed } = m;
      const d = state.devices[deviceId];
      if (d) set({ devices: { ...state.devices, [deviceId]: { ...d, ...changed } } });
      return;
    }
    case "device_removed": {
      const { [m.deviceId]: _gone, ...devices } = state.devices;
      set({ devices });
      return;
    }
    case "device_registered":
    case "device_updated":
      if (m.device) set({ devices: { ...state.devices, [m.device.id]: m.device } });
      return;
    case "rooms":
      set({ rooms: m.rooms });
      return;
    case "activities":
      set({ activities: m.activities });
      return;
    case "alert": {
      const { type: _t, at: _a, ...alert } = m as Alert & { type: string; at: string };
      const alerts = { ...state.alerts };
      if (alert.open) alerts[alert.alertId] = alert;
      else delete alerts[alert.alertId];
      set({ alerts });
      return;
    }
    case "command_result": {
      const lastResult = { ...state.lastResult };
      const now = Date.now();
      for (const r of m.results as CommandResult[]) {
        lastResult[r.deviceId] = { commandId: m.commandId, status: r.status, detail: r.detail, at: now };
      }
      set({ lastResult });
      return;
    }
    case "device_event": {
      const list = [{ kind: m.kind as string, at: Date.now() }, ...(state.events[m.deviceId] ?? [])].slice(0, 20);
      const patch: Partial<State> = { events: { ...state.events, [m.deviceId]: list } };
      if (m.kind === "launch_failed") {
        patch.lastResult = {
          ...state.lastResult,
          [m.deviceId]: { commandId: "", status: "launch_failed", at: Date.now() },
        };
      }
      set(patch);
      return;
    }
  }
}
