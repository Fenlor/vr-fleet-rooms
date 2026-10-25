import { execFile, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { createConnection } from "node:net";

/** What the capture host needs from ADB. RealAdb shells out to `adb`; tests use a fake. */
export interface Adb {
  /**
   * Plain TCP check of the Wi-Fi ADB port (doesn't touch ADB state):
   * open = ADB on; refused = the headset answers but ADB is off (needs re-arm); timeout = no answer
   * (powered off, out of range, or a very sleepy radio).
   */
  probe(ip: string, port: number, timeoutMs?: number): Promise<ProbeResult>;
  /** `adb connect ip:port`; true when connected. */
  connect(target: string): Promise<boolean>;
  /** Headset serial as reported over ADB, e.g. 1WMHHTEST0AB12. */
  serial(target: string): Promise<string | null>;
  forceStop(target: string, pkg: string): Promise<void>;
  reboot(target: string): Promise<void>;
  /** `adb push` a local file to the headset. */
  push(target: string, localPath: string, remotePath: string): Promise<void>;
  /** `adb forward tcp:<localPort> <remote>`, e.g. localabstract:scrcpy_1234abcd. */
  forward(target: string, localPort: number, remote: string): Promise<void>;
  removeForward(target: string, localPort: number): Promise<void>;
  /** Long-running `adb shell <args>` (e.g. the scrcpy server); kill() ends it. */
  spawnShell(target: string, args: string[]): Proc;
  /** A short read-only `adb shell <command>`; resolves with its output. */
  shell(target: string, command: string, timeoutMs?: number): Promise<string>;
}

/** The bits of a child process the capture host uses (a fake in tests). */
export interface Proc {
  stdout: Readable | null;
  stderr: Readable | null;
  kill(): void;
  once(event: "exit", cb: (code: number | null) => void): unknown;
}

export type ProbeResult = "open" | "refused" | "timeout";

export class AdbError extends Error {}

export class RealAdb implements Adb {
  constructor(private bin = "adb") {}

  private run(args: string[], timeoutMs = 10_000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new AdbError(`adb ${args.join(" ")}: ${(stderr || err.message).trim()}`));
        else resolve(`${stdout}${stderr}`.trim());
      });
    });
  }

  probe(ip: string, port: number, timeoutMs = 1500): Promise<ProbeResult> {
    return new Promise((resolve) => {
      const s = createConnection({ host: ip, port });
      const done = (r: ProbeResult) => {
        s.destroy();
        resolve(r);
      };
      s.setTimeout(timeoutMs, () => done("timeout"));
      s.once("connect", () => done("open"));
      s.once("error", (e: NodeJS.ErrnoException) => done(e.code === "ECONNREFUSED" ? "refused" : "timeout"));
    });
  }

  async connect(target: string): Promise<boolean> {
    const out = await this.run(["connect", target], 10_000).catch(() => "");
    if (out.startsWith("connected to")) return true;
    if (!out.startsWith("already connected")) return false;
    // A link from before the headset slept stays "offline" after it wakes, and adb keeps reusing it
    // ("device offline" on every command). Drop it and connect afresh.
    const state = await this.run(["-s", target, "get-state"], 5_000).catch(() => "offline");
    if (state === "device") return true;
    await this.run(["disconnect", target], 5_000).catch(() => "");
    const again = await this.run(["connect", target], 10_000).catch(() => "");
    return again.startsWith("connected to") || again.startsWith("already connected");
  }

  async serial(target: string): Promise<string | null> {
    const out = await this.run(["-s", target, "shell", "getprop ro.serialno"]).catch(() => "");
    return /^[A-Za-z0-9]{6,32}$/.test(out) ? out : null;
  }

  async forceStop(target: string, pkg: string): Promise<void> {
    if (!/^[A-Za-z0-9_.]+$/.test(pkg)) throw new AdbError(`bad package name ${pkg}`);
    await this.run(["-s", target, "shell", "am", "force-stop", pkg]);
  }

  async reboot(target: string): Promise<void> {
    await this.run(["-s", target, "reboot"], 15_000);
  }

  async push(target: string, localPath: string, remotePath: string): Promise<void> {
    await this.run(["-s", target, "push", localPath, remotePath], 60_000);
  }

  async forward(target: string, localPort: number, remote: string): Promise<void> {
    await this.run(["-s", target, "forward", `tcp:${localPort}`, remote]);
  }

  async removeForward(target: string, localPort: number): Promise<void> {
    await this.run(["-s", target, "forward", "--remove", `tcp:${localPort}`]).catch(() => {});
  }

  spawnShell(target: string, args: string[]): Proc {
    return spawn(this.bin, ["-s", target, "shell", ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  }

  shell(target: string, command: string, timeoutMs = 10_000): Promise<string> {
    return this.run(["-s", target, "shell", command], timeoutMs);
  }
}
