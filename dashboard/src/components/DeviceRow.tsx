import type { LastResult } from "../store";
import type { Activity, Alert, Device } from "../types";
import { deviceName, deviceStatus, RESULT_TEXT } from "../util";
import { Battery, Wifi } from "./Indicators";

const RESULT_SHOW_MS = 15_000;

/**
 * One headset as a list row, for phone-sized windows: status, what is in front, batteries and
 * Wi-Fi. Tapping it opens the screen (online headsets) or the detail panel; the ⓘ button always
 * opens the detail panel.
 */
export function DeviceRow({
  device,
  activities,
  alerts,
  lastResult,
  selected,
  selecting,
  onToggle,
  onOpen,
  onScreen,
}: {
  device: Device;
  activities: Activity[];
  alerts: Alert[];
  lastResult?: LastResult;
  selected: boolean;
  selecting: boolean;
  onToggle: () => void;
  onOpen: () => void;
  /** Show this headset's screen full width (only when it has one to show). */
  onScreen?: () => void;
}) {
  const st = deviceStatus(device, activities);
  const c = device.controllerBattery;
  const showResult =
    lastResult && lastResult.status !== "ok" && lastResult.status !== "pending" && Date.now() - lastResult.at < RESULT_SHOW_MS;
  const critical = alerts.some((a) => a.severity === "critical");
  const name = deviceName(device);

  return (
    <li
      data-device-id={device.id}
      className={`drow st-${st.kind}${selected ? " selected" : ""}${alerts.length ? (critical ? " alert-crit" : " alert-warn") : ""}`}
    >
      <button
        className="drow-main"
        onClick={selecting ? onToggle : onScreen ?? onOpen}
        aria-pressed={selecting ? selected : undefined}
        aria-label={selecting ? `Select ${name}` : onScreen ? `Show ${name}'s screen` : `${name} details`}
      >
        {selecting && <span className={`check${selected ? " on" : ""}`} aria-hidden />}
        <span className="drow-body">
          <span className="drow-line">
            <span className="drow-name">{name}</span>
            <span className={`pill pill-${st.kind}`}>{st.label}</span>
            {device.online && device.adbReachable === false && (
              <span className="no-adb" title="No Wi-Fi ADB: plug into the re-arm cable for screen view and remote restart">
                ADB
              </span>
            )}
            <Wifi rssi={device.online ? device.wifiRssi : null} />
          </span>
          <span className="drow-detail">{st.detail}</span>
          <span className="drow-foot">
            <Battery label="H" level={device.online ? device.headsetBattery : null} charging={device.charging} />
            <Battery label="L" level={device.online ? (c?.l ?? null) : null} />
            <Battery label="R" level={device.online ? (c?.r ?? null) : null} />
            {showResult && <span className={`result r-${lastResult!.status}`}>{RESULT_TEXT[lastResult!.status]}</span>}
          </span>
        </span>
      </button>
      {!selecting && (
        <button className="drow-info" onClick={onOpen} aria-label={`${name} details`} title="Details">
          <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden>
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <path d="M8 7v4.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            <circle cx="8" cy="4.8" r="0.9" fill="currentColor" />
          </svg>
        </button>
      )}
    </li>
  );
}
