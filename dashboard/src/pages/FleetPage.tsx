import { useMemo, useState } from "react";
import { api } from "../api";
import { Battery, Wifi } from "../components/Indicators";
import { Modal } from "../components/Modal";
import { useIsAdmin } from "../session";
import { useStore } from "../store";
import type { Device } from "../types";
import { adbText, deviceName, deviceStatus, lastSeen, useTick } from "../util";

export function FleetPage() {
  useTick(5000);
  const devicesById = useStore((s) => s.devices);
  const activities = useStore((s) => s.activities);
  const rooms = useStore((s) => s.rooms);
  const [query, setQuery] = useState("");
  const [onlyOffline, setOnlyOffline] = useState(false);
  const admin = useIsAdmin();
  const [managing, setManaging] = useState<string | null>(null);

  const devices = useMemo(
    () => Object.values(devicesById).sort((a, b) => deviceName(a).localeCompare(deviceName(b), undefined, { numeric: true })),
    [devicesById],
  );
  const q = query.trim().toLowerCase();
  const shown = devices.filter(
    (d) => (!q || `${d.label ?? ""} ${d.serial} ${d.ip ?? ""}`.toLowerCase().includes(q)) && (!onlyOffline || !d.online),
  );
  const online = devices.filter((d) => d.online).length;
  const firmwares = new Set(devices.map((d) => d.firmware).filter(Boolean));

  return (
    <div className="pad">
      <div className="row between page-head">
        <div>
          <h1>Fleet</h1>
          <p className="muted">
            {online} of {devices.length} online · {firmwares.size} firmware version{firmwares.size === 1 ? "" : "s"}
          </p>
        </div>
        <div className="row">
          <input type="search" placeholder="Search label, serial or IP" value={query} onChange={(e) => setQuery(e.target.value)} />
          <label className="row small">
            <input type="checkbox" checked={onlyOffline} onChange={(e) => setOnlyOffline(e.target.checked)} /> Offline only
          </label>
        </div>
      </div>
      {devices.length === 0 ? (
        <p className="empty">No headsets have registered yet. Headsets appear here when their agent first connects.</p>
      ) : (
        <div className="table-wrap">
          <table className="fleet">
            <thead>
              <tr>
                <th>Label</th>
                <th>Status</th>
                <th>Headset</th>
                <th>Controllers</th>
                <th>Wi-Fi</th>
                <th title="Wi-Fi ADB, needed for screen view, hard stop and remote restart">ADB</th>
                <th>Rooms</th>
                <th>Firmware</th>
                <th>Agent</th>
                <th>Serial / IP</th>
                {admin && <th />}
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => {
                const st = deviceStatus(d, activities);
                return (
                  <tr key={d.id} className={d.online ? undefined : "dim"}>
                    <td>{admin ? <LabelEditor device={d} /> : (d.label ?? <span className="muted">Unlabelled</span>)}</td>
                    <td>
                      <span className={`pill pill-${st.kind}`}>{st.label}</span>
                      <div className="muted small">{d.online ? st.detail : lastSeen(d)}</div>
                    </td>
                    <td>
                      <Battery label="" level={d.online ? d.headsetBattery : null} charging={d.charging} />
                    </td>
                    <td className="nowrap">
                      <Battery label="L" level={d.online ? (d.controllerBattery?.l ?? null) : null} />{" "}
                      <Battery label="R" level={d.online ? (d.controllerBattery?.r ?? null) : null} />
                    </td>
                    <td>
                      <Wifi rssi={d.online ? d.wifiRssi : null} />
                    </td>
                    <td className={`small adb-${adbText(d).tone}`}>{adbText(d).text}</td>
                    <td className="small">
                      {rooms
                        .filter((r) => r.deviceIds.includes(d.id))
                        .map((r) => r.name)
                        .join(", ") || <span className="muted">–</span>}
                    </td>
                    <td className="mono small">{d.firmware ?? "–"}</td>
                    <td className="mono small">{d.agentVersion ?? "–"}</td>
                    <td className="mono small">
                      {d.adbSerial ?? d.serial}
                      <div className="muted">{d.ip ?? ""}</div>
                    </td>
                    {admin && (
                      <td>
                        <button className="ghost" onClick={() => setManaging(d.id)}>
                          Manage
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {managing && devicesById[managing] && <ManageDevice device={devicesById[managing]} onClose={() => setManaging(null)} />}
    </div>
  );
}

/** Admin: replace a headset's access token, or remove it from the fleet. */
function ManageDevice({ device, onClose }: { device: Device; onClose: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function rotate() {
    setBusy(true);
    try {
      const r = await api.rotateDeviceToken(device.id);
      setNote(r.rotated === "now" ? "Replaced. The headset has its new token." : "The headset gets a new token the next time it connects.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!confirm(`Remove ${deviceName(device)} from the fleet and from its rooms?`)) return;
    setBusy(true);
    try {
      await api.deleteDevice(device.id);
      onClose();
    } catch (e) {
      setNote((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal title={deviceName(device)} onClose={onClose}>
      <div className="stack">
        <h3>Access token</h3>
        <p className="muted small">
          Each headset signs in with its own token, replaced automatically every 90 days. Replace it now if a headset may have
          been copied or tampered with.
        </p>
        <div className="row end">
          <button disabled={busy} onClick={rotate}>
            Replace token
          </button>
        </div>
        <h3>Remove from the fleet</h3>
        <p className="muted small">
          For a headset that is retired, lost or being re-imaged. If the agent is still installed it signs up again the next
          time it is switched on, so remove it from Meta HMS first.
        </p>
        <div className="row end">
          <button className="danger" disabled={busy} onClick={remove}>
            Remove headset
          </button>
        </div>
        {note && <p className="muted">{note}</p>}
      </div>
    </Modal>
  );
}

function LabelEditor({ device }: { device: Device }) {
  const [value, setValue] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const editing = value !== null;

  async function save() {
    const v = value!.trim();
    setValue(null);
    if (v === (device.label ?? "")) return;
    try {
      await api.renameDevice(device.id, v || null);
      setError(false);
    } catch {
      setError(true);
    }
  }

  if (editing) {
    return (
      <input
        className="inline-edit"
        value={value}
        maxLength={60}
        autoFocus
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
          if (e.key === "Escape") setValue(null);
        }}
        aria-label="Label"
      />
    );
  }
  return (
    <button className="link" onClick={() => setValue(device.label ?? "")} title="Rename">
      {device.label ?? <span className="muted">Unlabelled</span>}
      {error && <span className="error small"> (not saved)</span>}
    </button>
  );
}
