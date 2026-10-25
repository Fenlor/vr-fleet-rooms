import { useMemo, useState, type FormEvent } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Room } from "../types";
import { deviceName, go } from "../util";
import { Modal } from "./Modal";

/** Create a room, or rename / change devices / delete an existing one. */
export function RoomEditor({ room, onClose }: { room?: Room; onClose: () => void }) {
  const devicesById = useStore((s) => s.devices);
  const rooms = useStore((s) => s.rooms);
  const maxScreens = useStore((s) => s.maxScreens);
  const [name, setName] = useState(room?.name ?? "");
  const [picked, setPicked] = useState<Set<string>>(new Set(room?.deviceIds ?? []));
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const devices = useMemo(
    () => Object.values(devicesById).sort((a, b) => deviceName(a).localeCompare(deviceName(b), undefined, { numeric: true })),
    [devicesById],
  );
  const q = query.trim().toLowerCase();
  const shown = q ? devices.filter((d) => `${d.label ?? ""} ${d.serial}`.toLowerCase().includes(q)) : devices;
  const otherRooms = (id: string) => rooms.filter((r) => r.id !== room?.id && r.deviceIds.includes(id)).map((r) => r.name);

  function toggle(id: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (room) await api.updateRoom(room.id, { name: name.trim(), deviceIds: [...picked] });
      else go(`/rooms/${(await api.createRoom(name.trim(), [...picked])).id}`);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function remove() {
    if (!room || !confirm(`Delete the room "${room.name}"? Its session history is kept.`)) return;
    await api.deleteRoom(room.id);
    go("/rooms");
    onClose();
  }

  return (
    <Modal title={room ? "Edit room" : "New room"} onClose={onClose} wide>
      <form onSubmit={save} className="stack">
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoFocus required />
        </label>
        <div className="row between">
          <strong>
            Headsets <span className="muted">({picked.size} selected)</span>
          </strong>
          <span className="row">
            <button type="button" className="ghost" onClick={() => setPicked(new Set([...picked, ...shown.map((d) => d.id)]))}>
              Select {q ? "shown" : "all"}
            </button>
            <button type="button" className="ghost" onClick={() => setPicked(new Set())}>
              Clear
            </button>
          </span>
        </div>
        {picked.size > maxScreens && (
          <p className="muted small">
            Rooms can hold any number of headsets. Live screens play for up to {maxScreens} at a time: the ones on screen
            in the room view.
          </p>
        )}
        <input type="search" placeholder="Search by label or serial" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="picker">
          {shown.map((d) => {
            const others = otherRooms(d.id);
            return (
              <label key={d.id} className={`pick${picked.has(d.id) ? " on" : ""}`}>
                <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
                <span className={`dot ${d.online ? "dot-on" : "dot-off"}`} aria-label={d.online ? "online" : "offline"} />
                <span className="pick-name">{deviceName(d)}</span>
                {d.label && <span className="muted small">{d.serial}</span>}
                {others.length > 0 && <span className="muted small">also in {others.join(", ")}</span>}
              </label>
            );
          })}
          {shown.length === 0 && <p className="muted">No headsets match.</p>}
        </div>
        {error && <p className="error">{error}</p>}
        <div className="row between">
          {room ? (
            <button type="button" className="danger ghost" onClick={remove}>
              Delete room
            </button>
          ) : (
            <span />
          )}
          <span className="row">
            <button type="button" className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy || !name.trim()}>
              {room ? "Save" : "Create room"}
            </button>
          </span>
        </div>
      </form>
    </Modal>
  );
}
