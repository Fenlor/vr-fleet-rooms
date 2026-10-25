import Fastify, { type FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Adb } from "./adb.js";
import { Linker, type ControlServer } from "./linker.js";
import { StreamManager, type StreamOptions } from "./streams.js";

export interface HostConfig {
  host: string;
  port: number;
  /** Token the control server must present (its service token; the same one we use to call it). */
  token: string;
  /** How often to read each headset's controller battery over ADB; default 5 min, 0 = never. */
  controllerPollMs?: number;
  adbPort: number;
  pollMs: number;
}

export interface CaptureHost {
  app: FastifyInstance;
  linker: Linker;
  streams?: StreamManager;
  url: string;
  close(): Promise<void>;
}

const ForceStop = z.object({ package: z.string().regex(/^[A-Za-z0-9_.]+$/) });

function tokenOk(header: string | undefined, token: string): boolean {
  const given = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Capture host: keeps the ADB side of the fleet in step with the control server, and runs the
 * actions only ADB can do (force-stop, reboot). Screen capture will hang off the same links.
 */
export async function startCaptureHost(
  cfg: HostConfig,
  adb: Adb,
  server: ControlServer,
  log: (m: string) => void = console.log,
  /** Screen streaming; omit to run without it. */
  streamOptions?: StreamOptions,
): Promise<CaptureHost> {
  const linker = new Linker(adb, server, { port: cfg.adbPort, log, controllerPollMs: cfg.controllerPollMs });
  const streams = streamOptions ? new StreamManager(adb, streamOptions) : undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    try {
      await linker.poll();
      if (streams) {
        for (const id of linker.putOn) streams.restart(id, "headset put on");
        // Stream exactly the headsets a dashboard is showing and ADB can reach, at the quality asked for.
        const wanted = new Map((await server.wanted()).map((w) => [w.deviceId, w.quality]));
        streams.sync(
          [...linker.links.values()]
            .filter((l) => l.reachable && wanted.has(l.deviceId))
            .map((l) => ({ deviceId: l.deviceId, target: l.target, quality: wanted.get(l.deviceId) })),
        );
      }
    } catch (e) {
      log(`poll failed: ${(e as Error).message}`);
    }
    if (!stopped) timer = setTimeout(loop, cfg.pollMs);
  };
  void loop();

  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    if (!tokenOk(req.headers.authorization, cfg.token)) return reply.status(401).send({ error: "unauthorised" });
  });
  app.get("/health", async () => ({ ok: true }));
  app.get("/links", async () => [...linker.links.values()]);
  app.get("/streams", async () => streams?.status() ?? []);

  const target = (id: string) => {
    const t = linker.reachableTarget(id);
    if (!t) throw Object.assign(new Error("headset not reachable over ADB"), { statusCode: 409 });
    return t;
  };

  app.post<{ Params: { id: string } }>("/devices/:id/force-stop", async (req) => {
    const b = ForceStop.safeParse(req.body ?? {});
    if (!b.success) throw Object.assign(new Error("bad package"), { statusCode: 400 });
    const t = target(req.params.id);
    await adb.forceStop(t, b.data.package);
    log(`force-stopped ${b.data.package} on ${req.params.id}`);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/devices/:id/reboot", async (req) => {
    const t = target(req.params.id);
    await adb.reboot(t);
    log(`rebooted ${req.params.id} (${t})`);
    return { ok: true };
  });

  const url = await app.listen({ host: cfg.host, port: cfg.port });
  return {
    app,
    linker,
    streams,
    url: url.replace("[::1]", "127.0.0.1"),
    async close() {
      stopped = true;
      clearTimeout(timer);
      streams?.stopAll();
      await app.close();
    },
  };
}
