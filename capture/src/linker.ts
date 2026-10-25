import type { Adb } from "./adb.js";
import { CONTROLLER_DUMP_COMMAND, parseControllerBattery, type ControllerBattery } from "./controllers.js";
import type { Quality } from "./streams.js";

/** The fields the capture host reads from GET /api/v1/devices. */
export interface ServerDevice {
  id: string;
  online: boolean;
  ip: string | null;
  adbSerial: string | null;
  adbReachable: boolean | null;
  onNetwork?: boolean | null;
  /** "worn" while the display is on (the agent's proxy for being worn). */
  proximity?: string | null;
}

export interface Link {
  deviceId: string;
  ip: string;
  target: string; // "ip:port" as adb sees it
  serial: string | null;
  reachable: boolean;
  checkedAt: number;
}

export interface ControlServer {
  devices(): Promise<ServerDevice[]>;
  reportAdb(deviceId: string, reachable: boolean, adbSerial?: string, onNetwork?: boolean, controllerBattery?: ControllerBattery): Promise<void>;
  /** Headsets some dashboard is currently showing, and how good their streams should be (on demand). */
  wanted(): Promise<{ deviceId: string; quality: Quality }[]>;
}

/**
 * Links each online agent (known to the control server by its IP) to its ADB connection.
 * The agent can't read the headset serial on Horizon OS, so the serial comes from here, matched by IP.
 * A headset whose Wi-Fi ADB port is closed (after a reboot) is reported unreachable, so the
 * dashboard can say "plug in to re-arm".
 */
/** Misses in a row before a quiet headset counts as off the network (a sleeping radio can be slow). */
const MISSES_FOR_GONE = 2;

export class Linker {
  readonly links = new Map<string, Link>();
  /** Headsets put on since the previous poll (a stream started with the display off stays black). */
  readonly putOn = new Set<string>();
  private worn = new Map<string, boolean>();
  private misses = new Map<string, number>();
  /** deviceId -> when its controllers were last read, and whether neither answered. */
  private controllers = new Map<string, { at: number; blank: boolean }>();

  constructor(
    private adb: Adb,
    private server: ControlServer,
    private opts: {
      port: number;
      log?: (m: string) => void;
      now?: () => number;
      /** How often to read controller battery over ADB (0 = never). Default 5 min: battery changes slowly. */
      controllerPollMs?: number;
    },
  ) {}

  private log(m: string) {
    this.opts.log?.(m);
  }

  /** One pass over the fleet. Call every few seconds. */
  async poll(): Promise<void> {
    const devices = await this.server.devices();
    const now = this.opts.now?.() ?? Date.now();
    this.putOn.clear();
    for (const d of devices) {
      const worn = d.proximity === "worn";
      if (worn && this.worn.get(d.id) === false) this.putOn.add(d.id);
      this.worn.set(d.id, worn);
    }
    await Promise.all(
      devices.map(async (d) => {
        if (!d.ip) return void this.links.delete(d.id);
        const probe = await this.adb.probe(d.ip, this.opts.port);

        // Quiet headsets: only track whether they still answer on the network (asleep vs gone).
        if (!d.online) {
          this.links.delete(d.id);
          this.controllers.delete(d.id);
          const misses = probe === "timeout" ? (this.misses.get(d.id) ?? 0) + 1 : 0;
          this.misses.set(d.id, misses);
          const onNetwork = probe !== "timeout" ? true : misses >= MISSES_FOR_GONE ? false : undefined;
          if (onNetwork !== undefined && onNetwork !== d.onNetwork) {
            this.log(`${d.id} @ ${d.ip}: ${onNetwork ? "answers on the network" : "no longer answers (off or out of range)"}`);
            await this.server.reportAdb(d.id, probe === "open", undefined, onNetwork);
          }
          return;
        }
        const target = `${d.ip}:${this.opts.port}`;
        const prev = this.links.get(d.id);
        // A Quest's radio in power saving sometimes answers late: one slow probe of a reachable headset
        // mustn't drop it (that stopped its stream, which then stayed black until the next keyframe).
        if (probe === "timeout" && prev?.reachable && prev.ip === d.ip) {
          const misses = (this.misses.get(d.id) ?? 0) + 1;
          this.misses.set(d.id, misses);
          if (misses < MISSES_FOR_GONE) return;
        }
        this.misses.delete(d.id);

        let reachable = false;
        let serial = prev?.ip === d.ip ? prev.serial : null;
        if (probe === "open") {
          reachable = await this.adb.connect(target);
          if (reachable && !serial) serial = await this.adb.serial(target);
        }
        this.links.set(d.id, { deviceId: d.id, ip: d.ip, target, serial, reachable, checkedAt: now });
        // Silence proves nothing: a headset whose radio is dozing doesn't answer at all, while one whose
        // Wi-Fi ADB is off (after a restart) refuses the connection. So "needs re-arm" goes to the server
        // only on a refusal or a failed connect; on silence it keeps its last known state until the
        // headset answers again (streams still stop: the link above is down).
        if (probe === "timeout") {
          if (prev?.reachable) this.log(`${d.id} @ ${target}: not answering on ADB (dozing?); keeping its ADB state until it's back`);
          return;
        }
        // Report only what the server doesn't already know.
        const newSerial = serial && serial !== d.adbSerial ? serial : undefined;
        if (d.adbReachable !== reachable || newSerial || d.onNetwork !== true) {
          if (prev?.reachable !== reachable) {
            this.log(`${d.id} @ ${target}: ${reachable ? `ADB reachable${serial ? ` (${serial})` : ""}` : "ADB not reachable (needs re-arm?)"}`);
          }
          await this.server.reportAdb(d.id, reachable, newSerial, true);
        }
        if (reachable) await this.pollControllers(d.id, target, now);
        else this.controllers.delete(d.id); // the server clears its value when ADB is lost
      }),
    );
  }

  /**
   * Controller battery (the agent can't read it), every controllerPollMs, or within a minute while
   * neither controller answered (asleep controllers wake when picked up). Reported every time, not
   * only on change: a restarted server has lost the last value.
   */
  private async pollControllers(deviceId: string, target: string, now: number): Promise<void> {
    const every = this.opts.controllerPollMs ?? 300_000;
    const prev = this.controllers.get(deviceId);
    const wait = prev?.blank ? Math.min(every, 60_000) : every;
    if (every <= 0 || (prev && now - prev.at < wait)) return;
    let battery: ControllerBattery;
    try {
      battery = parseControllerBattery(await this.adb.shell(target, CONTROLLER_DUMP_COMMAND, 5000));
    } catch {
      return; // try again next poll
    }
    this.controllers.set(deviceId, { at: now, blank: battery.l === null && battery.r === null });
    await this.server.reportAdb(deviceId, true, undefined, undefined, battery);
  }

  reachableTarget(deviceId: string): string | null {
    const l = this.links.get(deviceId);
    return l?.reachable ? l.target : null;
  }
}

/** ControlServer over the server's REST API. */
export function httpControlServer(baseUrl: string, token: string): ControlServer {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    async devices() {
      const res = await fetch(`${baseUrl}/api/v1/devices`, { headers, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`GET /devices -> ${res.status}`);
      return (await res.json()) as ServerDevice[];
    },
    async wanted() {
      const res = await fetch(`${baseUrl}/api/v1/stream/wanted`, { headers, signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`GET /stream/wanted -> ${res.status}`);
      const body = (await res.json()) as { deviceIds: string[]; streams?: { deviceId: string; quality: Quality }[] };
      // Servers from before qualities existed send only deviceIds.
      return body.streams ?? body.deviceIds.map((deviceId) => ({ deviceId, quality: "grid" as const }));
    },
    async reportAdb(deviceId, reachable, adbSerial, onNetwork, controllerBattery) {
      const res = await fetch(`${baseUrl}/api/v1/devices/${deviceId}/adb`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          reachable,
          ...(adbSerial ? { adbSerial } : {}),
          ...(onNetwork === undefined ? {} : { onNetwork }),
          ...(controllerBattery ? { controllerBattery } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`POST /devices/${deviceId}/adb -> ${res.status}`);
    },
  };
}
