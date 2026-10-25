import { useEffect, useState } from "react";
import { api } from "../api";
import { alertText } from "../components/DeviceDetail";
import { useStore } from "../store";
import type { Session, SessionEvent } from "../types";
import { deviceName, go, RESULT_TEXT } from "../util";

export function SessionsPage({ roomId }: { roomId?: string }) {
  const rooms = useStore((s) => s.rooms);
  const room = rooms.find((r) => r.id === roomId);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    setSessions(null);
    api.sessions(roomId).then(setSessions, (e) => setError((e as Error).message));
  }, [roomId, reload]);

  async function endSession() {
    if (!roomId) return;
    await api.endSession(roomId);
    setReload((n) => n + 1);
  }

  return (
    <div className="pad narrow">
      <div className="row between page-head">
        <h1>Sessions{room ? `: ${room.name}` : ""}</h1>
        <select value={roomId ?? ""} onChange={(e) => go(e.target.value ? `/sessions/${e.target.value}` : "/sessions")} aria-label="Room">
          <option value="">All rooms</option>
          {rooms.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </div>
      <p className="muted">A session starts with the first launch in a room and runs until you end it.</p>
      {error && <p className="error">{error}</p>}
      {sessions === null && !error && <p className="muted">Loading…</p>}
      {sessions?.length === 0 && <p className="empty">No sessions yet.</p>}
      {sessions?.map((s) => (
        <SessionCard key={s.id} session={s} roomName={rooms.find((r) => r.id === s.roomId)?.name} onEnd={!s.endedAt && roomId ? endSession : undefined} />
      ))}
    </div>
  );
}

function SessionCard({ session, roomName, onEnd }: { session: Session; roomName?: string; onEnd?: () => void }) {
  const devices = useStore((s) => s.devices);
  const activities = useStore((s) => s.activities);
  const [expanded, setExpanded] = useState(false);
  const start = new Date(session.startedAt);
  const end = session.endedAt ? new Date(session.endedAt) : null;
  const launches = session.events.filter((e) => e.type === "launch").length;
  const problems = session.events.filter(
    (e) => (e.type === "ack" && e.payload?.status !== "ok") || e.type === "alert_open" || e.payload?.kind === "launch_failed",
  ).length;
  // Collapsed: the latest key events (launches, stops, problems), oldest first.
  const shown = expanded ? session.events : session.events.filter(important).slice(-8);

  const name = (id: string | null) => (id && devices[id] ? deviceName(devices[id]!) : "");
  const describe = (e: SessionEvent): string => {
    const p = e.payload ?? {};
    switch (e.type) {
      case "launch":
        return `Launched ${activities.find((a) => a.id === p.activityId)?.label ?? "an activity"} to ${p.deviceIds?.length ?? "?"} headsets`;
      case "stop":
        return `Stopped ${p.deviceIds?.length ?? "?"} headsets`;
      case "message":
        return `Sent a message to ${p.deviceIds?.length ?? "?"} headsets`;
      case "ack":
        return `${name(e.deviceId)}: ${RESULT_TEXT[p.status as keyof typeof RESULT_TEXT] ?? p.status}`;
      case "alert_open":
        return `${name(e.deviceId)}: ${alertText(p.metric, p.side, p.value)}`;
      case "alert_close":
        return `${name(e.deviceId)}: cleared, ${alertText(p.metric, p.side, p.value)}`;
      case "device_event":
        return `${name(e.deviceId)}: ${String(p.kind).replace("_", " ")}`;
      default:
        return e.type;
    }
  };

  return (
    <div className="card session">
      <div className="row between">
        <div>
          <strong>{roomName ?? "Deleted room"}</strong>{" "}
          <span className="muted">
            {start.toLocaleDateString()} {start.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            {end ? `–${end.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : " (open)"}
          </span>
          <div className="small muted">
            {launches} launch{launches === 1 ? "" : "es"} · {problems} problem{problems === 1 ? "" : "s"} · {session.events.length} events
          </div>
        </div>
        {onEnd && (
          <button className="ghost" onClick={onEnd}>
            End session
          </button>
        )}
      </div>
      <ol className="timeline">
        {shown.map((e, i) => (
          <li key={i} className={`ev-${e.type}`}>
            <span className="muted mono small">{new Date(e.at).toLocaleTimeString()}</span> {describe(e)}
          </li>
        ))}
      </ol>
      {session.events.length > shown.length || expanded ? (
        <button className="link small" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show latest key events only" : `Show all ${session.events.length} events`}
        </button>
      ) : null}
    </div>
  );
}

/** Launches, stops and problems; routine "ok" acks are hidden until expanded. */
function important(e: SessionEvent): boolean {
  if (e.type === "ack") return e.payload?.status !== "ok";
  if (e.type === "device_event") return e.payload?.kind === "launch_failed";
  return e.type !== "alert_close";
}
