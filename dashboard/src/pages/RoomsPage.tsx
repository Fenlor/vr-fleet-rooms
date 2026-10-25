import { useState } from "react";
import { RoomEditor } from "../components/RoomEditor";
import { useStore } from "../store";

export function RoomsPage() {
  const rooms = useStore((s) => s.rooms);
  const devices = useStore((s) => s.devices);
  const alerts = useStore((s) => s.alerts);
  const [creating, setCreating] = useState(false);

  return (
    <div className="pad">
      <div className="row between page-head">
        <h1>Rooms</h1>
        <button className="primary" onClick={() => setCreating(true)}>
          New room
        </button>
      </div>
      {rooms.length === 0 ? (
        <div className="empty">
          <p>No rooms yet. A room is a saved group of headsets you run a class with.</p>
          <button className="primary" onClick={() => setCreating(true)}>
            Create the first room
          </button>
        </div>
      ) : (
        <div className="cards">
          {rooms.map((r) => {
            const ds = r.deviceIds.map((id) => devices[id]).filter((d) => d !== undefined);
            const online = ds.filter((d) => d.online).length;
            const onTask = ds.filter((d) => d.onTask).length;
            const alertCount = Object.values(alerts).filter((a) => r.deviceIds.includes(a.deviceId)).length;
            return (
              <a key={r.id} className="card room-card" href={`#/rooms/${r.id}`}>
                <h2>{r.name}</h2>
                <p>
                  <strong>{online}</strong>
                  <span className="muted"> / {r.deviceIds.length} online</span>
                </p>
                <p className="muted small">
                  {onTask} on task{alertCount > 0 && <span className="warn-text"> · {alertCount} alert{alertCount === 1 ? "" : "s"}</span>}
                </p>
              </a>
            );
          })}
        </div>
      )}
      {creating && <RoomEditor onClose={() => setCreating(false)} />}
    </div>
  );
}
