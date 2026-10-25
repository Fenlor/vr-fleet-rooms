/**
 * Live screen streams from LiveKit. One LiveKit room holds every headset's track, named by device
 * id (published by the capture host). The dashboard subscribes only to the headsets it is showing.
 */
import { useSyncExternalStore } from "react";
import { RemoteParticipant, RemoteTrack, RemoteTrackPublication, Room, RoomEvent, Track } from "livekit-client";
import { ApiError } from "./api";

export interface StreamStats {
  fps: number;
  kbps: number;
  framesDropped: number;
  width: number;
  height: number;
}

export interface StreamsState {
  status: "off" | "connecting" | "on" | "unavailable" | "error";
  message?: string;
  /** deviceId -> subscribed video track */
  tracks: Record<string, RemoteTrack>;
  /** deviceIds with a published stream (subscribed or not) */
  published: string[];
  /** deviceIds whose stream is already cropped to one eye on the headset (scrcpy crop). */
  deviceCropped: Record<string, boolean>;
  stats: Record<string, StreamStats>;
}

let state: StreamsState = { status: "off", tracks: {}, published: [], stats: {}, deviceCropped: {} };
const listeners = new Set<() => void>();
function set(patch: Partial<StreamsState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function useStreams<T>(select: (s: StreamsState) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => select(state),
  );
}

/** Stream quality per headset (the capture host maps it to frame rate and size). */
export type Quality = "grid" | "medium" | "large" | "full";

/**
 * Quality for a number of live screens: the fewer (and so the bigger) the screens, the higher the
 * frame rate and resolution. 40 at "grid" (15 fps) fits a laptop's decode budget.
 */
export function qualityFor(liveScreens: number): Quality {
  if (liveScreens <= 1) return "full";
  if (liveScreens <= 4) return "large";
  if (liveScreens <= 12) return "medium";
  return "grid";
}

/** This tab, so the server can replace (not add to) what it asked for last time. */
const viewer = Math.random().toString(36).slice(2, 12);

let room: Room | null = null;
let wanted = new Map<string, Quality>();
let statsTimer: number | undefined;
let lastBytes: Record<string, { bytes: number; at: number; frames: number }> = {};
let users = 0;
let watchTimer: number | undefined;

/**
 * Tell the server which headsets are on screen and how big, so the capture host streams only
 * those (on demand) at a matching quality. An empty list ends this tab's streams at once.
 */
let watchedSomething = false;
function sendWatch() {
  if (!wanted.size && !watchedSomething) return;
  watchedSomething = wanted.size > 0;
  void fetch("/api/v1/stream/watch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ viewer, deviceIds: [...wanted.keys()], quality: Object.fromEntries(wanted) }),
  }).catch(() => {});
}

async function token(): Promise<{ url: string; token: string }> {
  const res = await fetch("/api/v1/stream/token");
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? res.statusText);
  return body;
}

function publications(): RemoteTrackPublication[] {
  if (!room) return [];
  return [...room.remoteParticipants.values()].flatMap((p) =>
    [...p.trackPublications.values()].filter((t) => t.kind === Track.Kind.Video),
  ) as RemoteTrackPublication[];
}

function sync() {
  const pubs = publications();
  for (const p of pubs) {
    const want = wanted.has(p.trackName);
    if (p.isSubscribed !== want) p.setSubscribed(want);
  }
  set({ published: pubs.map((p) => p.trackName) });
}

async function connect() {
  set({ status: "connecting", message: undefined });
  let t: { url: string; token: string };
  try {
    t = await token();
  } catch (e) {
    const unavailable = e instanceof ApiError && e.status === 503;
    set({ status: unavailable ? "unavailable" : "error", message: (e as Error).message });
    return;
  }
  const r = new Room({ adaptiveStream: false, dynacast: false });
  room = r;
  r.on(RoomEvent.TrackPublished, sync)
    .on(RoomEvent.TrackUnpublished, sync)
    .on(RoomEvent.ParticipantConnected, sync)
    .on(RoomEvent.ParticipantDisconnected, sync)
    .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      let cropped = false;
      try {
        cropped = JSON.parse(p.metadata || "{}").crop === "device";
      } catch {
        /* no metadata */
      }
      set({ tracks: { ...state.tracks, [pub.trackName]: track }, deviceCropped: { ...state.deviceCropped, [pub.trackName]: cropped } });
    })
    .on(RoomEvent.TrackUnsubscribed, (_track: RemoteTrack, pub: RemoteTrackPublication) => {
      const tracks = { ...state.tracks };
      delete tracks[pub.trackName];
      set({ tracks });
    })
    .on(RoomEvent.Disconnected, () => {
      if (room !== r) return;
      room = null;
      set({ status: "connecting", tracks: {}, published: [] });
      // Tokens are short-lived: get a fresh one to rejoin.
      window.setTimeout(() => users > 0 && !room && void connect(), 2000);
    });
  try {
    await r.connect(t.url, t.token, { autoSubscribe: false });
    if (room !== r) return void r.disconnect();
    set({ status: "on" });
    sync();
  } catch (e) {
    room = null;
    set({ status: "error", message: `Can't reach the stream server: ${(e as Error).message}` });
    window.setTimeout(() => users > 0 && !room && void connect(), 5000);
  }
}

/** Start streams while a view needs them; returns a release function. */
export function acquireStreams(): () => void {
  users++;
  if (!room && state.status !== "connecting") void connect();
  if (statsTimer === undefined) statsTimer = window.setInterval(() => void collectStats(), 1000);
  if (watchTimer === undefined) watchTimer = window.setInterval(sendWatch, 10_000);
  return () => {
    users--;
    if (users === 0) {
      window.clearInterval(statsTimer);
      statsTimer = undefined;
      window.clearInterval(watchTimer);
      watchTimer = undefined;
      wanted = new Map();
      sendWatch();
      const r = room;
      room = null;
      void r?.disconnect();
      set({ status: "off", tracks: {}, published: [], stats: {} });
    }
  };
}

let watchSoon: number | undefined;

/** Which headsets to subscribe to (the ones on screen), and at what quality. */
export function setWanted(streams: Map<string, Quality>) {
  const changed =
    streams.size !== wanted.size || [...streams].some(([id, q]) => wanted.get(id) !== q);
  wanted = new Map(streams);
  sync();
  // Tiles come into view one by one: send one request once they have settled, not one per tile
  // (a burst can arrive out of order and leave the server with an old list).
  if (users > 0 && changed) {
    window.clearTimeout(watchSoon);
    watchSoon = window.setTimeout(sendWatch, 250);
  }
}

// A closed or reloaded tab releases its streams at once instead of after the server's 30 s timeout.
window.addEventListener("pagehide", () => {
  if (!watchedSomething) return;
  const body = new Blob([JSON.stringify({ viewer, deviceIds: [] })], { type: "application/json" });
  navigator.sendBeacon("/api/v1/stream/watch", body);
});

/** Per-stream fps / bitrate / drops from the browser's WebRTC stats. */
async function collectStats() {
  const stats: Record<string, StreamStats> = {};
  const now = performance.now();
  await Promise.all(
    Object.entries(state.tracks).map(async ([id, track]) => {
      const report = await track.getRTCStatsReport();
      report?.forEach((s: any) => {
        if (s.type !== "inbound-rtp" || s.kind !== "video") return;
        const prev = lastBytes[id];
        const decoded = s.framesDecoded ?? 0;
        const kbps = prev ? ((s.bytesReceived - prev.bytes) * 8) / (now - prev.at) : 0;
        const fps = prev ? ((decoded - prev.frames) * 1000) / (now - prev.at) : (s.framesPerSecond ?? 0);
        lastBytes[id] = { bytes: s.bytesReceived, at: now, frames: decoded };
        stats[id] = {
          fps,
          kbps,
          framesDropped: s.framesDropped ?? 0,
          width: s.frameWidth ?? 0,
          height: s.frameHeight ?? 0,
        };
      });
    }),
  );
  for (const id of Object.keys(lastBytes)) if (!(id in state.tracks)) delete lastBytes[id];
  set({ stats });
}

// Dev-only: inspect the stream state from the browser console (window.__vrStreams()).
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__vrStreams = () => ({
    status: state.status,
    connection: room?.state,
    wanted: Object.fromEntries(wanted),
    participants: room
      ? [...room.remoteParticipants.values()].map((p) => ({
          identity: p.identity,
          metadata: p.metadata,
          tracks: [...p.trackPublications.values()].map((t) => ({
            name: t.trackName,
            kind: t.kind,
            subscribed: t.isSubscribed,
            desired: (t as RemoteTrackPublication).isDesired,
            muted: t.isMuted,
            track: !!t.track,
          })),
        }))
      : [],
    tracks: Object.keys(state.tracks),
  });
  // Raw WebRTC receive stats per stream, for working out where frames are lost (network or decode).
  (window as unknown as Record<string, unknown>).__vrRtc = async () => {
    const out: Record<string, unknown> = {};
    for (const [id, track] of Object.entries(state.tracks)) {
      const report = await track.getRTCStatsReport();
      report?.forEach((s: any) => {
        if (s.type !== "inbound-rtp" || s.kind !== "video") return;
        out[id] = {
          framesReceived: s.framesReceived,
          framesDecoded: s.framesDecoded,
          framesDropped: s.framesDropped,
          packetsReceived: s.packetsReceived,
          packetsLost: s.packetsLost,
          nackCount: s.nackCount,
          pliCount: s.pliCount,
          firCount: s.firCount,
          freezeCount: s.freezeCount,
          totalFreezesDuration: s.totalFreezesDuration,
          jitter: s.jitter,
          jitterBufferDelayPerFrameMs: s.jitterBufferEmittedCount ? (s.jitterBufferDelay / s.jitterBufferEmittedCount) * 1000 : null,
          decodeMsPerFrame: s.framesDecoded ? (s.totalDecodeTime / s.framesDecoded) * 1000 : null,
          decoder: s.decoderImplementation,
          powerEfficientDecoder: s.powerEfficientDecoder,
          fps: s.framesPerSecond,
        };
      });
    }
    return out;
  };
}
