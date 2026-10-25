import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { acquireStreams, qualityFor, setWanted, useStreams, type Quality } from "../streams";
import { api } from "../api";
import { alertText, DeviceDetail } from "../components/DeviceDetail";
import { DeviceRow } from "../components/DeviceRow";
import { DeviceTile } from "../components/DeviceTile";
import { FullView } from "../components/FullView";
import { MessageDialog } from "../components/MessageDialog";
import { RoomEditor } from "../components/RoomEditor";
import { useStore } from "../store";
import type { CommandOutcome, Device } from "../types";
import { attentionRank, deviceName, deviceStatus, RESULT_TEXT, usePhone, useTick } from "../util";

/**
 * The live room view: where instructors spend a session. On a phone-sized window it becomes a
 * status list with Launch / Stop / Message in a bar at the bottom; screens stream only when one
 * headset is opened full width, so a phone never pulls the whole room's video.
 */
export function RoomPage({ roomId }: { roomId: string }) {
  useTick(3000); // refresh "ago" text and fade command badges
  const phone = usePhone();
  const room = useStore((s) => s.rooms.find((r) => r.id === roomId));
  const devicesById = useStore((s) => s.devices);
  const activities = useStore((s) => s.activities);
  const alertsById = useStore((s) => s.alerts);
  const lastResult = useStore((s) => s.lastResult);
  const streamStatus = useStreams((s) => s.status);
  const streamMessage = useStreams((s) => s.message);
  const tracks = useStreams((s) => s.tracks);
  const deviceCropped = useStreams((s) => s.deviceCropped);
  const streamStats = useStreams((s) => s.stats);
  const [screens, setScreens] = useState(true);
  const [crop, setCrop] = useState(true);
  const [showStats, setShowStats] = useState(true);

  const [activityId, setActivityId] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  /** Show only the selected headsets (any number of them). */
  const [onlySelected, setOnlySelected] = useState(false);
  /** One headset's screen at full size and full quality. */
  const [fullId, setFullId] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [messageTo, setMessageTo] = useState<string[] | undefined | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ verb: string; o: CommandOutcome } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const devices = useMemo(
    () =>
      (room?.deviceIds ?? [])
        .map((id) => devicesById[id])
        .filter((d) => d !== undefined)
        .sort((a, b) => deviceName(a).localeCompare(deviceName(b), undefined, { numeric: true })),
    [room, devicesById],
  );
  const alerts = useMemo(
    () =>
      Object.values(alertsById)
        .filter((a) => room?.deviceIds.includes(a.deviceId))
        .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1)),
    [alertsById, room],
  );

  // The grid shows the whole room, or only the selected headsets.
  const showingSelected = onlySelected && selected.size > 0;
  const shown = useMemo(
    () => (showingSelected ? devices.filter((d) => selected.has(d.id)) : devices),
    [showingSelected, devices, selected],
  );
  const fullDevice = fullId ? devicesById[fullId] : undefined;

  // The phone list puts headsets that need attention first (name order within each rank). The
  // grid keeps name order so tiles don't move around as statuses change.
  const listed = useMemo(() => {
    if (!phone) return shown;
    const rank = (d: Device) =>
      attentionRank(
        deviceStatus(d, activities).kind,
        alerts.filter((a) => a.deviceId === d.id),
      );
    return [...shown].sort((a, b) => rank(a) - rank(b));
  }, [phone, shown, activities, alerts]);

  // The grid streams while Screens is on; on a phone only the full-size view streams.
  const gridScreens = screens && !phone;
  const streaming = gridScreens || fullDevice !== undefined;
  useEffect(() => (streaming ? acquireStreams() : undefined), [streaming]);

  // Live video for at most maxScreens headsets: the ones on screen, selected ones first, then grid
  // order. Rooms can be any size; tiles past the limit show their status card. With the full-size
  // view open, only that headset streams.
  const maxScreens = useStore((s) => s.maxScreens);
  const visible = useVisibleTiles(shown.map((d) => d.id).join(","));
  const liveIds = useMemo(() => {
    if (fullDevice) return fullDevice.online ? [fullDevice.id] : [];
    if (!gridScreens) return [];
    const onScreen = shown.filter((d) => d.online && visible.has(d.id));
    const ordered = [...onScreen.filter((d) => selected.has(d.id)), ...onScreen.filter((d) => !selected.has(d.id))];
    return ordered.slice(0, maxScreens).map((d) => d.id);
  }, [gridScreens, fullDevice, shown, visible, selected, maxScreens]);
  // Fewer tiles on show means bigger tiles, so each gets a higher frame rate and resolution. Count the
  // tiles, not the online headsets: tiles keep their size when a headset sleeps or wakes, and counting
  // online ones restarted every stream whenever one crossed a quality boundary.
  const tilesOnScreen = useMemo(() => shown.filter((d) => visible.has(d.id)).length, [shown, visible]);
  const quality: Quality = fullDevice ? "full" : qualityFor(Math.min(tilesOnScreen, maxScreens));
  const liveKey = `${liveIds.join(",")}@${quality}`;
  useEffect(() => setWanted(new Map(liveIds.map((id) => [id, quality]))), [liveKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = new Set(liveIds);

  // Tiles grow to fill the room view: one headset fills it, two share it, and so on, down to the
  // normal tile size (then the grid scrolls as before).
  const gridRef = useRef<HTMLDivElement>(null);
  const fit = useFitGrid(gridRef, gridScreens ? shown.length : 0, shown.length > 24 ? 165 : 200);

  if (!room) {
    return (
      <div className="pad">
        <p>This room no longer exists.</p>
        <a href="#/rooms">Back to rooms</a>
      </div>
    );
  }

  const chosenActivity = activityId || activities[0]?.id || "";
  const targetIds = selected.size ? [...selected] : undefined;
  const targetCount = selected.size || devices.length;
  const online = devices.filter((d) => d.online).length;
  const asleep = devices.filter((d) => !d.online && d.presence === "asleep").length;
  const onTask = devices.filter((d) => d.onTask).length;
  const launched = devices.filter((d) => d.currentActivity).length;

  async function command(verb: string, fn: () => Promise<CommandOutcome>) {
    setBusy(true);
    setError(null);
    try {
      setOutcome({ verb, o: await fn() });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Functional update: quick successive clicks must not overwrite each other.
  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const target = selected.size ? `${selected.size} selected` : "all";
  const activitySelect = (
    <select
      value={chosenActivity}
      onChange={(e) => setActivityId(e.target.value)}
      aria-label="Activity to launch"
      disabled={!activities.length}
    >
      {activities.length === 0 && <option>No activities yet</option>}
      {activities.map((a) => (
        <option key={a.id} value={a.id}>
          {a.label}
        </option>
      ))}
    </select>
  );

  return (
    <div className={phone ? "room phone" : "room"}>
      <div className="room-head">
        <div>
          <a href="#/rooms" className="muted small">
            ← Rooms
          </a>
          <h1>{room.name}</h1>
          <p className="muted">
            <strong className="fg">{online}</strong> of {devices.length} online{asleep ? `, ${asleep} asleep` : ""} ·{" "}
            <strong className="fg">{onTask}</strong>
            {launched ? ` of ${launched}` : ""} on task
          </p>
          {gridScreens && (
            <StreamSummary status={streamStatus} message={streamMessage} stats={streamStats} total={devices.length} max={maxScreens} />
          )}
        </div>
        <div className="row">
          <a className="button ghost" href={`#/sessions/${room.id}`}>
            History
          </a>
          <button className="ghost" onClick={() => setEditing(true)}>
            Edit room
          </button>
        </div>
      </div>

      {phone ? (
        <div className="toolbar phone-bar">
          <p className="small muted phone-target">
            {selected.size ? (
              <>
                To <strong className="fg">{selected.size} selected</strong> of {devices.length}
                <button className="link" onClick={() => setSelected(new Set())}>
                  Clear
                </button>
              </>
            ) : (
              <>
                To <strong className="fg">all {devices.length}</strong> headsets
              </>
            )}
            <span className="spacer" />
            <button className="link" onClick={() => setSelecting(!selecting)} aria-pressed={selecting}>
              {selecting ? "Done selecting" : "Select headsets"}
            </button>
          </p>
          {activitySelect}
          <div className="phone-actions">
            <button
              className="primary"
              disabled={busy || !chosenActivity || !devices.length}
              onClick={() => command("Launch", () => api.launch(room.id, chosenActivity, targetIds))}
            >
              Launch
            </button>
            <button disabled={busy || !devices.length} onClick={() => command("Stop", () => api.stop(room.id, targetIds))}>
              Stop
            </button>
            <button disabled={!devices.length} onClick={() => setMessageTo(targetIds)}>
              Message
            </button>
          </div>
        </div>
      ) : (
      <div className="toolbar">
        {activitySelect}
        <button
          className="primary"
          disabled={busy || !chosenActivity || !devices.length}
          onClick={() => command("Launch", () => api.launch(room.id, chosenActivity, targetIds))}
        >
          Launch to {target}
        </button>
        <button disabled={busy || !devices.length} onClick={() => command("Stop", () => api.stop(room.id, targetIds))}>
          Stop {target}
        </button>
        <button disabled={!devices.length} onClick={() => setMessageTo(targetIds)}>
          Message
        </button>
        <span className="spacer" />
        {selected.size > 0 && (
          <>
            <button
              className={showingSelected ? "toggle on" : "toggle"}
              onClick={() => setOnlySelected(!showingSelected)}
              aria-pressed={showingSelected}
              title="Show only the selected headsets"
            >
              Show selected only ({selected.size})
            </button>
            <button
              className="ghost"
              onClick={() => {
                setSelected(new Set());
                setOnlySelected(false);
              }}
            >
              Clear selection
            </button>
          </>
        )}
        <button className={screens ? "toggle on" : "toggle"} onClick={() => setScreens(!screens)} aria-pressed={screens}>
          Screens
        </button>
        {screens && (
          <>
            <button className={crop ? "toggle on" : "toggle"} onClick={() => setCrop(!crop)} aria-pressed={crop} title="Single-eye crop or the full captured panel">
              Crop
            </button>
            <button className={showStats ? "toggle on" : "toggle"} onClick={() => setShowStats(!showStats)} aria-pressed={showStats}>
              Stats
            </button>
          </>
        )}
        <button className={selecting ? "toggle on" : "toggle"} onClick={() => setSelecting(!selecting)} aria-pressed={selecting}>
          {selecting ? "Done selecting" : "Select headsets"}
        </button>
      </div>
      )}

      {activities.length === 0 && (
        <p className="notice">
          <span>
            Add something to launch on the <a href="#/activities">Activities</a> page.
          </span>
        </p>
      )}
      {error && <p className="notice error">{error}</p>}
      {outcome && <OutcomeBanner verb={outcome.verb} outcome={outcome.o} onClose={() => setOutcome(null)} />}

      {alerts.length > 0 && (
        <div className="alert-strip" role="status">
          {alerts.map((a) => {
            const d = devicesById[a.deviceId];
            return (
              <button key={a.alertId} className={`alert-chip sev-${a.severity}`} onClick={() => setOpen(a.deviceId)}>
                <strong>{d ? deviceName(d) : "?"}</strong> {alertText(a.metric, a.side, a.value)}
              </button>
            );
          })}
        </div>
      )}

      {showingSelected && (
        <p className="notice">
          <span>
            Showing {shown.length} selected of {devices.length} headsets.
          </span>
          <button className="ghost" onClick={() => setOnlySelected(false)}>
            Show all
          </button>
        </p>
      )}

      {devices.length === 0 ? (
        <div className="empty">
          <p>This room has no headsets.</p>
          <button className="primary" onClick={() => setEditing(true)}>
            Add headsets
          </button>
        </div>
      ) : phone ? (
        <ul className="dlist">
          {listed.map((d) => (
            <DeviceRow
              key={d.id}
              device={d}
              activities={activities}
              alerts={alerts.filter((a) => a.deviceId === d.id)}
              lastResult={lastResult[d.id]}
              selected={selected.has(d.id)}
              selecting={selecting}
              onToggle={() => toggle(d.id)}
              onOpen={() => setOpen(d.id)}
              onScreen={d.online && streamStatus !== "unavailable" ? () => setFullId(d.id) : undefined}
            />
          ))}
        </ul>
      ) : (
        <div
          ref={gridRef}
          className={`grid${shown.length > 24 ? " dense" : ""}${fit ? " fit" : ""}`}
          style={fit ? { gridTemplateColumns: `repeat(${fit.cols}, ${fit.tileWidth}px)` } : undefined}
        >
          {shown.map((d) => (
            <DeviceTile
              key={d.id}
              device={d}
              activities={activities}
              alerts={alerts.filter((a) => a.deviceId === d.id)}
              lastResult={lastResult[d.id]}
              selected={selected.has(d.id)}
              selecting={selecting}
              onToggle={() => toggle(d.id)}
              onOpen={() => setOpen(d.id)}
              track={live.has(d.id) ? tracks[d.id] : undefined}
              screenPaused={screens && d.online && visible.has(d.id) && !live.has(d.id)}
              stats={showStats ? streamStats[d.id] : undefined}
              crop={crop && !deviceCropped[d.id]}
              onFull={screens && d.online ? () => setFullId(d.id) : undefined}
            />
          ))}
        </div>
      )}

      {fullDevice && (
        <FullView
          device={fullDevice}
          track={live.has(fullDevice.id) ? tracks[fullDevice.id] : undefined}
          stats={showStats ? streamStats[fullDevice.id] : undefined}
          crop={crop && !deviceCropped[fullDevice.id]}
          onClose={() => setFullId(null)}
          onDetails={() => {
            setFullId(null);
            setOpen(fullDevice.id);
          }}
        />
      )}

      {open && (
        <DeviceDetail
          deviceId={open}
          roomId={room.id}
          onClose={() => setOpen(null)}
          onMessage={(ids) => setMessageTo(ids)}
          onScreen={devicesById[open]?.online && streamStatus !== "unavailable" ? () => setFullId(open) : undefined}
        />
      )}
      {editing && <RoomEditor room={room} onClose={() => setEditing(false)} />}
      {messageTo !== null && (
        <MessageDialog
          roomId={room.id}
          deviceIds={messageTo}
          count={messageTo?.length ?? targetCount}
          onClose={() => setMessageTo(null)}
        />
      )}
    </div>
  );
}

function OutcomeBanner({ verb, outcome, onClose }: { verb: string; outcome: CommandOutcome; onClose: () => void }) {
  const devices = useStore((s) => s.devices);
  const ok = outcome.results.filter((r) => r.status === "ok").length;
  const problems = outcome.results.filter((r) => r.status !== "ok");
  const byStatus = new Map<string, string[]>();
  for (const r of problems) {
    const d = devices[r.deviceId];
    byStatus.set(r.status, [...(byStatus.get(r.status) ?? []), d ? deviceName(d) : r.deviceId]);
  }
  return (
    <div className={`notice outcome${problems.length ? " has-problems" : ""}`} role="status">
      <span>
        <strong>{verb}:</strong> {ok} of {outcome.results.length} done.
        {[...byStatus].map(([status, names]) => (
          <span key={status} className="outcome-problem">
            {" "}
            {RESULT_TEXT[status as keyof typeof RESULT_TEXT] ?? status}: {names.join(", ")}.
          </span>
        ))}
      </span>
      <button className="ghost" onClick={onClose} aria-label="Dismiss">
        ✕
      </button>
    </div>
  );
}

/** "12 of 40 screens · 71 fps avg (min 64) · 48 Mb/s": the frame-rate test readout. */
function StreamSummary({
  status,
  message,
  stats,
  total,
  max,
}: {
  status: string;
  message?: string;
  stats: Record<string, { fps: number; kbps: number; framesDropped: number }>;
  total: number;
  max: number;
}) {
  const limitNote = total > max ? ` · up to ${max} at once (the ones on screen)` : "";
  if (status === "unavailable") return <p className="muted small stream-status">Screens: streaming isn't set up on the server.</p>;
  if (status === "error") return <p className="error small stream-status">Screens: {message}</p>;
  if (status === "connecting") return <p className="muted small stream-status">Screens: connecting…</p>;
  const s = Object.values(stats).filter((x) => x.fps > 0);
  if (!s.length) return <p className="muted small stream-status">Screens: no live screens yet.</p>;
  const avg = s.reduce((a, x) => a + x.fps, 0) / s.length;
  const min = Math.min(...s.map((x) => x.fps));
  const mbps = s.reduce((a, x) => a + x.kbps, 0) / 1000;
  return (
    <p className="muted small stream-status">
      Screens: <strong className="fg">{s.length}</strong> of {total} live · {Math.round(avg)} fps avg (min {Math.round(min)}) ·{" "}
      {mbps.toFixed(1)} Mb/s total{limitNote}
    </p>
  );
}

/** Space a tile needs around its 16:9 screen: header, footer, padding and borders (px). */
const TILE_CHROME = { width: 30, height: 80 };
const GRID_GAP = 12;

/**
 * Column count and tile width that make `count` tiles as large as possible while all of them fit
 * in the room view (the grid's width, and the window height below the grid's top). Null when even
 * the normal tile size doesn't fit: the grid then wraps at the normal size and scrolls.
 */
function useFitGrid(ref: RefObject<HTMLDivElement | null>, count: number, minWidth: number) {
  const [fit, setFit] = useState<{ cols: number; tileWidth: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || count === 0) return void setFit(null);
    const measure = () => {
      const width = el.clientWidth;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const height = Math.max(240, window.innerHeight - top - 24);
      let best: { cols: number; tileWidth: number } | null = null;
      for (let cols = 1; cols <= count; cols++) {
        const rows = Math.ceil(count / cols);
        const byWidth = (width - GRID_GAP * (cols - 1)) / cols;
        const rowHeight = (height - GRID_GAP * (rows - 1)) / rows;
        const byHeight = ((rowHeight - TILE_CHROME.height) * 16) / 9 + TILE_CHROME.width;
        const tileWidth = Math.floor(Math.min(byWidth, byHeight));
        if (!best || tileWidth > best.tileWidth) best = { cols, tileWidth };
      }
      const next = best && best.tileWidth >= minWidth ? best : null;
      setFit((prev) => (prev?.cols === next?.cols && prev?.tileWidth === next?.tileWidth ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el.parentElement ?? el);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ref, count, minWidth]);
  return fit;
}

/** Device ids of tiles currently on screen (IntersectionObserver over the grid's tiles). */
function useVisibleTiles(tileKey: string): Set<string> {
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) =>
        setVisible((prev) => {
          const next = new Set(prev);
          for (const e of entries) {
            const id = (e.target as HTMLElement).dataset.deviceId;
            if (!id) continue;
            if (e.isIntersecting) next.add(id);
            else next.delete(id);
          }
          return next;
        }),
      { rootMargin: "150px" }, // start a little before a tile scrolls into view
    );
    document.querySelectorAll<HTMLElement>(".grid [data-device-id]").forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [tileKey]);
  return visible;
}
