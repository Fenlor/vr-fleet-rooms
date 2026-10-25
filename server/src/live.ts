import type { Telemetry } from "./protocol.js";

/** What the device was last told to run, used to work out "on task". */
export interface CurrentActivity {
  activityId: string;
  /** Package expected in the foreground while on task. */
  expectPackage: string;
  since: string;
}

/** Live, in-memory device state (last heartbeat wins). Not persisted. */
export interface DeviceLive {
  deviceId: string;
  online: boolean;
  lastHeartbeatAt: number | null;
  headsetBattery: number | null;
  charging: boolean | null;
  controllerBattery: { l: number | null; r: number | null } | null;
  wifiRssi: number | null;
  foregroundPackage: string | null;
  proximity: "worn" | "removed" | "unknown";
  currentActivity: CurrentActivity | null;
  onTask: boolean;
  /** Whether the capture host can reach the headset over Wi-Fi ADB (null = not checked yet). */
  adbReachable: boolean | null;
  /**
   * Why a headset is not online, so idle headsets don't all look lost:
   *  - asleep: went quiet after being taken off (S3: the agent stops heartbeating ~2 min into sleep)
   *    and is still on the network (can be woken over ADB)
   *  - powered_off: the agent announced a shutdown (or reboot) before disconnecting
   *  - unreachable: asleep-looking but no longer answering on the network (powered off without
   *    warning, flat battery, out of range)
   *  - offline: went quiet while worn: the real alarm
   */
  presence: Presence;
  /** Capture host's network probe: does the headset still answer at its IP? null = not probed. */
  onNetwork: boolean | null;
  /** The agent said it is shutting down; set until it reconnects. */
  shutdownAnnounced: boolean;
}

export type Presence = "online" | "asleep" | "powered_off" | "unreachable" | "offline";

/**
 * Packages that count as "home" on Horizon OS. S2 found the foreground after a wake is a system
 * panel (com.oculus.panelapp.library/...SystemBarActivity), not the home activity itself.
 */
export function isHomePackage(pkg: string | null): boolean {
  return pkg === null || pkg === "home" || pkg === "com.oculus.vrshell" || pkg.startsWith("com.oculus.panelapp.");
}

export class LiveState {
  private devices = new Map<string, DeviceLive>();
  /** Devices whose controller battery currently comes from the capture host (ADB). */
  private controllerFromAdb = new Set<string>();

  get(deviceId: string): DeviceLive {
    let d = this.devices.get(deviceId);
    if (!d) {
      d = {
        deviceId,
        online: false,
        lastHeartbeatAt: null,
        headsetBattery: null,
        charging: null,
        controllerBattery: null,
        wifiRssi: null,
        foregroundPackage: null,
        proximity: "unknown",
        currentActivity: null,
        onTask: false,
        adbReachable: null,
        presence: "offline",
        onNetwork: null,
        shutdownAnnounced: false,
      };
      this.devices.set(deviceId, d);
    }
    return d;
  }

  all(): DeviceLive[] {
    return [...this.devices.values()];
  }

  forget(deviceId: string): void {
    this.devices.delete(deviceId);
    this.controllerFromAdb.delete(deviceId);
  }

  /** Controller battery read over ADB by the capture host; null clears a value it set earlier. */
  setControllerBatteryFromAdb(deviceId: string, cb: { l: number | null; r: number | null } | null): Partial<DeviceLive> {
    const d = this.get(deviceId);
    if (!cb && !this.controllerFromAdb.has(deviceId)) return {};
    if (cb) this.controllerFromAdb.add(deviceId);
    else this.controllerFromAdb.delete(deviceId);
    const value = cb ? { l: cb.l, r: cb.r } : null;
    if (JSON.stringify(d.controllerBattery) === JSON.stringify(value)) return {};
    d.controllerBattery = value;
    return { controllerBattery: value };
  }

  /** Apply telemetry; returns only the fields that changed (for dashboard deltas). */
  applyTelemetry(deviceId: string, t: Telemetry, now: number): Partial<DeviceLive> {
    const d = this.get(deviceId);
    d.lastHeartbeatAt = now;
    const changed: Partial<DeviceLive> = {};
    const set = <K extends keyof DeviceLive>(k: K, v: DeviceLive[K] | undefined) => {
      if (v === undefined) return;
      if (JSON.stringify(d[k]) !== JSON.stringify(v)) {
        d[k] = v;
        changed[k] = v;
      }
    };
    set("online", true);
    set("presence", "online");
    set("shutdownAnnounced", false);
    set("headsetBattery", t.headsetBattery);
    set("charging", t.charging);
    // The agent can't read controller battery (it sends unknown); don't let that hide the value
    // the capture host read over ADB.
    const agentKnows = t.controllerBattery != null && (t.controllerBattery.l != null || t.controllerBattery.r != null);
    if (agentKnows || !this.controllerFromAdb.has(deviceId)) set("controllerBattery", t.controllerBattery);
    set("wifiRssi", t.wifiRssi);
    set("foregroundPackage", t.foregroundPackage);
    set("proximity", t.proximity);
    Object.assign(changed, this.recomputeOnTask(d));
    return changed;
  }

  setOnline(deviceId: string, online: boolean): Partial<DeviceLive> {
    const d = this.get(deviceId);
    if (d.online === online) return {};
    d.online = online;
    const presence = online ? "online" : this.awayReason(d);
    d.presence = presence;
    return { online, presence, ...this.recomputeOnTask(d) };
  }

  private awayReason(d: DeviceLive): Presence {
    if (d.shutdownAnnounced) return "powered_off";
    if (d.proximity !== "removed") return "offline";
    return d.onNetwork === false ? "unreachable" : "asleep";
  }

  markShutdown(deviceId: string): void {
    this.get(deviceId).shutdownAnnounced = true;
  }

  /** Network probe result from the capture host; may move an asleep headset to unreachable and back. */
  setOnNetwork(deviceId: string, onNetwork: boolean): Partial<DeviceLive> {
    const d = this.get(deviceId);
    if (d.onNetwork === onNetwork) return {};
    d.onNetwork = onNetwork;
    const changed: Partial<DeviceLive> = { onNetwork };
    if (!d.online) {
      const presence = this.awayReason(d);
      if (presence !== d.presence) {
        d.presence = presence;
        changed.presence = presence;
      }
    }
    return changed;
  }

  setAdbReachable(deviceId: string, reachable: boolean): Partial<DeviceLive> {
    const d = this.get(deviceId);
    if (d.adbReachable === reachable) return {};
    d.adbReachable = reachable;
    return { adbReachable: reachable };
  }

  setActivity(deviceId: string, a: CurrentActivity | null): Partial<DeviceLive> {
    const d = this.get(deviceId);
    d.currentActivity = a;
    return { currentActivity: a, ...this.recomputeOnTask(d) };
  }

  /**
   * On task: a launch was acknowledged and the launched package is in the foreground, and the
   * headset is not reported as removed. (The agent applies the 20 s removal grace before it
   * reports `removed`.)
   */
  private recomputeOnTask(d: DeviceLive): Partial<DeviceLive> {
    const onTask =
      d.online &&
      d.currentActivity !== null &&
      d.foregroundPackage === d.currentActivity.expectPackage &&
      d.proximity !== "removed";
    if (onTask === d.onTask) return {};
    d.onTask = onTask;
    return { onTask };
  }
}
