import { newId } from "./ids.js";
import type { AckStatus } from "./protocol.js";

/** Per-device outcome of a command. `offline` and `timeout` are decided by the server. */
export type CommandStatus = AckStatus | "offline" | "timeout" | "pending";

export interface CommandResult {
  deviceId: string;
  status: CommandStatus;
  detail?: string;
}

interface Pending {
  commandId: string;
  results: Map<string, CommandResult>;
  timers: Map<string, NodeJS.Timeout>;
  onSettled: () => void;
  onChange: (r: CommandResult) => void;
}

/**
 * Fans one command out to many devices under a single commandId and collects acks.
 * Each device must ack within ackTimeoutMs or it is marked `timeout`. A late ack still updates the
 * result (reported through onChange) so the dashboard can correct a timeout.
 */
export class CommandTracker {
  private pending = new Map<string, Pending>();
  /** Finished commands kept briefly so late acks can still be matched. */
  private recent = new Map<string, Pending>();

  constructor(private ackTimeoutMs: number) {}

  dispatch(
    deviceIds: string[],
    send: (deviceId: string, commandId: string) => boolean,
    onChange: (r: CommandResult, commandId: string) => void = () => {},
  ): { commandId: string; settled: Promise<CommandResult[]>; snapshot: () => CommandResult[] } {
    const commandId = newId("c");
    let resolve!: () => void;
    const settledP = new Promise<void>((r) => (resolve = r));
    const p: Pending = {
      commandId,
      results: new Map(),
      timers: new Map(),
      onSettled: () => resolve(),
      onChange: (r) => onChange(r, commandId),
    };
    this.pending.set(commandId, p);

    for (const deviceId of deviceIds) {
      const sent = send(deviceId, commandId);
      if (!sent) {
        p.results.set(deviceId, { deviceId, status: "offline" });
        continue;
      }
      p.results.set(deviceId, { deviceId, status: "pending" });
      p.timers.set(
        deviceId,
        setTimeout(() => this.settle(p, { deviceId, status: "timeout" }), this.ackTimeoutMs),
      );
    }
    this.checkDone(p);
    const snapshot = () => [...p.results.values()];
    return { commandId, settled: settledP.then(snapshot), snapshot };
  }

  /** Record an ack from a device. Returns false if the commandId is unknown. */
  ack(deviceId: string, commandId: string, status: AckStatus, detail?: string): boolean {
    const p = this.pending.get(commandId) ?? this.recent.get(commandId);
    if (!p || !p.results.has(deviceId)) return false;
    this.settle(p, { deviceId, status, ...(detail ? { detail } : {}) });
    return true;
  }

  private settle(p: Pending, r: CommandResult): void {
    const t = p.timers.get(r.deviceId);
    if (t) {
      clearTimeout(t);
      p.timers.delete(r.deviceId);
    }
    const prev = p.results.get(r.deviceId);
    if (prev && prev.status === r.status && prev.detail === r.detail) return;
    p.results.set(r.deviceId, r);
    p.onChange(r);
    this.checkDone(p);
  }

  private checkDone(p: Pending): void {
    if (!this.pending.has(p.commandId)) return;
    if ([...p.results.values()].some((r) => r.status === "pending")) return;
    this.pending.delete(p.commandId);
    this.recent.set(p.commandId, p);
    setTimeout(() => this.recent.delete(p.commandId), 60_000).unref();
    p.onSettled();
  }

  shutdown(): void {
    for (const p of this.pending.values()) for (const t of p.timers.values()) clearTimeout(t);
    this.pending.clear();
    this.recent.clear();
  }
}
