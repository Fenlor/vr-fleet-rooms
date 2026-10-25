import { useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import { adbText, ago, appName, deviceName, deviceStatus, lastSeen, RESULT_TEXT, useTick } from "../util";
import { Battery, Wifi } from "./Indicators";

/** Side panel for one headset: telemetry and per-device Launch / Stop / Message / Reboot. */
export function DeviceDetail({
  deviceId,
  roomId,
  onClose,
  onMessage,
  onScreen,
}: {
  deviceId: string;
  roomId: string;
  onClose: () => void;
  onMessage: (deviceIds: string[]) => void;
  /** Show this headset's screen at full size (only when it has one to show). */
  onScreen?: () => void;
}) {
  useTick(5000);
  const device = useStore((s) => s.devices[deviceId]);
  const activities = useStore((s) => s.activities);
  const alertsById = useStore((s) => s.alerts);
  const lastResult = useStore((s) => s.lastResult[deviceId]);
  const events = useStore((s) => s.events[deviceId]);
  const [activityId, setActivityId] = useState(activities[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  if (!device) return null;
  const st = deviceStatus(device, activities);
  const alerts = Object.values(alertsById).filter((a) => a.deviceId === deviceId);

  async function run<T>(fn: () => Promise<T>, done: string | ((result: T) => string)) {
    setBusy(true);
    setNote(null);
    try {
      const result = await fn();
      setNote(typeof done === "string" ? done : done(result));
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="drawer" aria-label={`Headset ${deviceName(device)}`}>
      <div className="modal-head">
        <h2>{deviceName(device)}</h2>
        <button className="ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>

      <div className="drawer-screen">
        <span className={`pill pill-${st.kind}`}>{st.label}</span>
        <p>{st.detail}</p>
        {onScreen ? (
          <button className="drawer-show-screen" onClick={onScreen}>
            Show screen
          </button>
        ) : (
          <p className="muted small">{device.online ? "Screen view isn't available." : "No screen to show."}</p>
        )}
      </div>

      {alerts.length > 0 && (
        <ul className="alerts-inline">
          {alerts.map((a) => (
            <li key={a.alertId} className={`sev-${a.severity}`}>
              {alertText(a.metric, a.side, a.value)}
            </li>
          ))}
        </ul>
      )}

      <dl className="facts">
        <dt>Headset</dt>
        <dd>
          <Battery label="" level={device.online ? device.headsetBattery : null} charging={device.charging} />
        </dd>
        <dt>Controllers</dt>
        <dd className="row">
          <Battery label="L" level={device.online ? (device.controllerBattery?.l ?? null) : null} />
          <Battery label="R" level={device.online ? (device.controllerBattery?.r ?? null) : null} />
        </dd>
        <dt>Wi-Fi</dt>
        <dd className="row">
          <Wifi rssi={device.online ? device.wifiRssi : null} /> {device.online && device.wifiRssi !== null ? `${device.wifiRssi} dBm` : "–"}
        </dd>
        <dt>In front</dt>
        <dd>{device.online ? `${appName(device.foregroundPackage, activities)}` : "–"}</dd>
        <dt>Worn</dt>
        <dd>{device.proximity === "worn" ? "Yes" : device.proximity === "removed" ? "No" : "Unknown"}</dd>
        <dt>Last command</dt>
        <dd>{lastResult ? `${RESULT_TEXT[lastResult.status]}, ${ago(lastResult.at)}` : "–"}</dd>
        <dt>Seen</dt>
        <dd>{device.online ? "Now" : lastSeen(device)}</dd>
        <dt>Wi-Fi ADB</dt>
        <dd className={`adb-${adbText(device).tone}`}>{adbText(device).text}</dd>
        <dt>Serial</dt>
        <dd className="mono">
          {device.adbSerial ?? device.serial}
          {device.adbSerial && <div className="muted small">agent id {device.serial}</div>}
        </dd>
        <dt>IP</dt>
        <dd className="mono">{device.ip ?? "–"}</dd>
        <dt>Firmware</dt>
        <dd className="mono">{device.firmware ?? "–"}</dd>
        <dt>Agent</dt>
        <dd className="mono">{device.agentVersion ?? "–"}</dd>
      </dl>

      <div className="stack">
        <div className="row">
          <select value={activityId} onChange={(e) => setActivityId(e.target.value)} aria-label="Activity">
            {activities.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
          <button
            className="primary"
            disabled={busy || !activityId || !device.online}
            onClick={() => run(() => api.launch(roomId, activityId, [deviceId]), "Launch sent.")}
          >
            Launch
          </button>
        </div>
        <div className="row">
          <button disabled={busy || !device.online} onClick={() => run(() => api.stop(roomId, [deviceId]), "Stopped.")}>
            Stop
          </button>
          <button disabled={!device.online} onClick={() => onMessage([deviceId])}>
            Message
          </button>
          <button
            className="ghost"
            disabled={busy || !device.online}
            onClick={() =>
              confirm(
                device.adbReachable
                  ? "Restart this headset now?"
                  : "This headset can't be restarted remotely (no Wi-Fi ADB). Ask the participant to restart it?",
              ) &&
              run(
                () => api.rebootDevice(deviceId),
                (r) => (r.method === "adb" ? "Restarting." : "Restart prompt shown in the headset."),
              )
            }
          >
            {device.adbReachable ? "Restart" : "Ask to restart"}
          </button>
        </div>
        {note && <p className="muted small">{note}</p>}
      </div>

      {events && events.length > 0 && (
        <>
          <h3>Recent events</h3>
          <ul className="events">
            {events.map((e, i) => (
              <li key={i}>
                <span>{EVENT_TEXT[e.kind] ?? e.kind}</span> <span className="muted">{ago(e.at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}

const EVENT_TEXT: Record<string, string> = {
  launch_started: "Activity started",
  launch_failed: "Activity crashed",
  returned_home: "Returned home",
  removed: "Headset taken off",
  worn: "Headset put on",
  low_memory: "Low memory",
};

export function alertText(metric: string, side: string | undefined, value: number | null): string {
  if (metric === "offline") return "Offline";
  if (metric === "headsetBattery") return `Headset battery ${value}%`;
  return `${side === "l" ? "Left" : "Right"} controller ${value}%`;
}
