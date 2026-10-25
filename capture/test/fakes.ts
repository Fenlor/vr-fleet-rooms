import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:net";
import { PassThrough } from "node:stream";
import type { Adb, Proc } from "../src/adb.js";
import type { PublisherFactory, PublisherOptions, PublisherProc } from "../src/publisher.js";

/** A child process stand-in: kill() (or crash()) emits exit. */
export class FakeProc extends EventEmitter implements Proc {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  constructor(readonly args: string[]) {
    super();
  }
  kill() {
    if (this.killed) return;
    this.killed = true;
    this.emit("exit", null);
  }
  /** Simulate the process dying on its own. */
  crash(code = 1) {
    this.killed = true;
    this.emit("exit", code);
  }
}

/**
 * ADB stand-in. `open` = IPs with Wi-Fi ADB on (ip -> serial). forward() opens a real local TCP
 * port that streams fake video bytes, like scrcpy's server behind an adb forward.
 */
export class FakeAdb implements Adb {
  /** ip -> serial for headsets with Wi-Fi ADB on. */
  open = new Map<string, string>();
  /** ips that don't answer at all (powered off, out of range, dozing radio). Others without ADB on refuse. */
  silent = new Set<string>();
  calls: string[] = [];
  shells: FakeProc[] = [];
  forwards = new Map<number, Server>();
  /** This many video connections are accepted but never sent anything. */
  silentConnections = 0;
  /** ip -> probes still to time out although ADB is on (a slow, power-saving radio). */
  slowProbes = new Map<string, number>();

  async probe(ip: string) {
    const slow = this.slowProbes.get(ip) ?? 0;
    if (slow > 0) {
      this.slowProbes.set(ip, slow - 1);
      return "timeout" as const;
    }
    return this.silent.has(ip) ? ("timeout" as const) : this.open.has(ip) ? ("open" as const) : ("refused" as const);
  }
  async connect(target: string) {
    return this.open.has(target.split(":")[0]!);
  }
  async serial(target: string) {
    return this.open.get(target.split(":")[0]!) ?? null;
  }
  async forceStop(target: string, pkg: string) {
    this.calls.push(`force-stop ${pkg} @ ${target}`);
  }
  async reboot(target: string) {
    this.calls.push(`reboot @ ${target}`);
  }
  async push(target: string, local: string, remote: string) {
    this.calls.push(`push ${local.split(/[\\/]/).pop()} -> ${remote} @ ${target}`);
  }
  async forward(target: string, port: number, remote: string) {
    this.calls.push(`forward ${port} -> ${remote} @ ${target}`);
    this.forwards.get(port)?.close();
    const srv = createServer((sock) => {
      if (this.silentConnections > 0) {
        this.silentConnections--;
        return; // accepts, never sends (a headset that was asleep when scrcpy started)
      }
      const t = setInterval(() => sock.write(Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3])), 20);
      sock.on("close", () => clearInterval(t));
      sock.on("error", () => clearInterval(t));
    });
    await new Promise<void>((r) => srv.listen(port, "127.0.0.1", () => r()));
    this.forwards.set(port, srv);
  }
  async removeForward(target: string, port: number) {
    this.calls.push(`unforward ${port} @ ${target}`);
    const srv = this.forwards.get(port);
    this.forwards.delete(port);
    if (srv) {
      srv.close();
      (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    }
  }
  spawnShell(target: string, args: string[]) {
    const p = new FakeProc([target, ...args]);
    this.shells.push(p);
    return p;
  }
  /** Read-only shell commands run (kept out of `calls`, which tests compare exactly). */
  shellCalls: string[] = [];
  /** ip -> output of `dumpsys OVRRemoteService` (controller status). */
  controllerDumps = new Map<string, string>();
  async shell(target: string, command: string) {
    this.shellCalls.push(`${command} @ ${target}`);
    return command.startsWith("dumpsys OVRRemoteService") ? (this.controllerDumps.get(target.split(":")[0]!) ?? "") : "";
  }
  closeAll() {
    for (const s of this.forwards.values()) s.close();
  }
}

export interface FakePublisher extends PublisherProc {
  opts: PublisherOptions;
  received: number;
  killed: boolean;
}

/** Publisher stand-in: counts bytes written to stdin; can emit a stats line. */
export function fakePublishers(): { factory: PublisherFactory; all: FakePublisher[] } {
  const all: FakePublisher[] = [];
  const factory: PublisherFactory = (opts) => {
    const ee = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const p: FakePublisher = Object.assign(ee, {
      opts,
      stdin,
      stdout,
      received: 0,
      killed: false,
      kill() {
        if (p.killed) return;
        p.killed = true;
        ee.emit("exit", null);
      },
    }) as unknown as FakePublisher;
    stdin.on("data", (b: Buffer) => {
      p.received += b.length;
    });
    all.push(p);
    return p;
  };
  return { factory, all };
}
