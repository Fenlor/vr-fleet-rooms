import { newId } from "./ids.js";
import type { DeviceLive } from "./live.js";
import type { AlertRule } from "./repo.js";

export interface Alert {
  alertId: string;
  deviceId: string;
  rule: string;
  metric: AlertRule["metric"];
  /** "l" / "r" for controller alerts. */
  side?: "l" | "r";
  severity: AlertRule["severity"];
  open: boolean;
  value: number | null;
  openedAt: string;
}

/** How far a battery must drop below the level it last alerted at before it alerts again. */
const REFIRE_DROP = 5;

/**
 * Rules evaluate on every heartbeat (and on the offline sweep). An alert opens when a rule first
 * matches and closes when it stops matching. Low battery re-fires only after a further 5-point drop.
 */
export class AlertEngine {
  private open = new Map<string, Alert & { firedAt: number | null }>();

  constructor(private rules: AlertRule[]) {}

  openAlerts(): Alert[] {
    return [...this.open.values()].map(strip);
  }

  /** Evaluate battery rules for an online device. Returns alerts to push (opened, re-fired, closed). */
  evaluateBattery(d: DeviceLive): Alert[] {
    const out: Alert[] = [];
    for (const rule of this.rules) {
      if (rule.metric === "headsetBattery") {
        out.push(...this.check(d.deviceId, rule, undefined, d.headsetBattery));
      } else if (rule.metric === "controllerBattery") {
        out.push(...this.check(d.deviceId, rule, "l", d.controllerBattery?.l ?? null));
        out.push(...this.check(d.deviceId, rule, "r", d.controllerBattery?.r ?? null));
      }
    }
    return out;
  }

  /** Close every open alert for a device (it was deleted). */
  forget(deviceId: string): Alert[] {
    const out: Alert[] = [];
    for (const [key, a] of this.open) {
      if (a.deviceId !== deviceId) continue;
      this.open.delete(key);
      out.push({ ...strip(a), open: false });
    }
    return out;
  }

  /** Offline rule: open when the device goes offline, close when it comes back. */
  setOffline(deviceId: string, offline: boolean): Alert[] {
    const out: Alert[] = [];
    for (const rule of this.rules.filter((r) => r.metric === "offline")) {
      const key = `${deviceId}:${rule.id}`;
      const existing = this.open.get(key);
      if (offline && !existing) {
        const a = this.make(deviceId, rule, undefined, null);
        this.open.set(key, a);
        out.push(strip(a));
      } else if (!offline && existing) {
        this.open.delete(key);
        out.push({ ...strip(existing), open: false });
      }
    }
    return out;
  }

  private check(deviceId: string, rule: AlertRule, side: "l" | "r" | undefined, value: number | null): Alert[] {
    const key = `${deviceId}:${rule.id}${side ? ":" + side : ""}`;
    const existing = this.open.get(key);
    // Unknown value (no controller paired, or not reported): leave any open alert as it is.
    if (value === null) return [];
    const matches = value < rule.threshold;
    if (matches && !existing) {
      const a = this.make(deviceId, rule, side, value);
      this.open.set(key, a);
      return [strip(a)];
    }
    if (matches && existing) {
      existing.value = value;
      if (existing.firedAt !== null && value <= existing.firedAt - REFIRE_DROP) {
        existing.firedAt = value;
        return [strip(existing)];
      }
      return [];
    }
    if (!matches && existing) {
      this.open.delete(key);
      return [{ ...strip(existing), open: false, value }];
    }
    return [];
  }

  private make(deviceId: string, rule: AlertRule, side: "l" | "r" | undefined, value: number | null) {
    return {
      alertId: newId("al"),
      deviceId,
      rule: rule.id,
      metric: rule.metric,
      ...(side ? { side } : {}),
      severity: rule.severity,
      open: true,
      value,
      openedAt: new Date().toISOString(),
      firedAt: value,
    };
  }
}

function strip(a: Alert & { firedAt?: number | null }): Alert {
  const { firedAt: _f, ...rest } = a;
  return rest;
}
