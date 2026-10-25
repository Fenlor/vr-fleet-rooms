import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface PublisherProc {
  stdin: Writable;
  stdout: Readable | null;
  stderr?: Readable | null;
  kill(): void;
  once(event: "exit", cb: (code: number | null) => void): unknown;
}

export interface PublisherOptions {
  identity: string;
  track: string;
  /** LiveKit participant metadata (JSON), e.g. {"crop":"device"}. */
  metadata?: string;
}

/** Starts the Go publisher (tools/publisher) that forwards H.264 from stdin to LiveKit. */
export type PublisherFactory = (o: PublisherOptions) => PublisherProc;

export function goPublisher(bin: string, env: NodeJS.ProcessEnv = process.env): PublisherFactory {
  return (o) =>
    spawn(bin, ["-identity", o.identity, "-track", o.track, "-stats", "5s", ...(o.metadata ? ["-meta", o.metadata] : [])], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    }) as PublisherProc;
}
