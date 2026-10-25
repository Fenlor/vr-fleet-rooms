import type { LastResult } from "../store";
import type { Activity, Alert, Device } from "../types";
import { deviceName, deviceStatus, RESULT_TEXT } from "../util";
import type { RemoteTrack } from "livekit-client";
import type { StreamStats } from "../streams";
import { Battery, Wifi } from "./Indicators";
import { ScreenView } from "./ScreenView";

const RESULT_SHOW_MS = 15_000;

export function DeviceTile({
  device,
  activities,
  alerts,
  lastResult,
  selected,
  selecting,
  onToggle,
  onOpen,
  track,
  stats,
  crop = true,
  screenPaused = false,
  onFull,
}: {
  device: Device;
  activities: Activity[];
  alerts: Alert[];
  lastResult?: LastResult;
  selected: boolean;
  selecting: boolean;
  onToggle: () => void;
  onOpen: () => void;
  /** Live screen, when streaming. */
  track?: RemoteTrack;
  stats?: StreamStats;
  crop?: boolean;
  /** On screen, but over the live-screen limit: shows the status card instead of video. */
  screenPaused?: boolean;
  /** Open this headset's screen at full size (only when its screen can be shown). */
  onFull?: () => void;
}) {
  const st = deviceStatus(device, activities);
  const c = device.controllerBattery;
  const showResult =
    lastResult && lastResult.status !== "ok" && lastResult.status !== "pending" && Date.now() - lastResult.at < RESULT_SHOW_MS;
  const critical = alerts.some((a) => a.severity === "critical");

  return (
    <div data-device-id={device.id} className={`tile st-${st.kind}${selected ? " selected" : ""}${alerts.length ? (critical ? " alert-crit" : " alert-warn") : ""}`}>
      <button className="tile-main" onClick={selecting ? onToggle : onOpen} aria-pressed={selecting ? selected : undefined}>
        <span className="tile-head">
          {selecting && <span className={`check${selected ? " on" : ""}`} aria-hidden />}
          <span className="tile-name">{deviceName(device)}</span>
          {device.online && device.adbReachable === false && (
            <span className="no-adb" title="No Wi-Fi ADB: plug into the re-arm cable for screen view and remote restart">
              ADB
            </span>
          )}
          <Wifi rssi={device.online ? device.wifiRssi : null} />
        </span>
        {track && device.online ? (
          <span className="tile-screen has-video">
            <ScreenView track={track} crop={crop} stats={stats} />
            <span className="screen-overlay">
              <span className={`pill pill-${st.kind}`}>{st.label}</span>
              {showResult && <span className={`result r-${lastResult!.status}`}>{RESULT_TEXT[lastResult!.status]}</span>}
            </span>
          </span>
        ) : (
          <span className="tile-screen">
            <span className={`pill pill-${st.kind}`}>{st.label}</span>
            <span className="tile-detail">{st.detail}</span>
            {showResult && <span className={`result r-${lastResult!.status}`}>{RESULT_TEXT[lastResult!.status]}</span>}
            {screenPaused && <span className="screen-paused">Screen paused (live-screen limit)</span>}
          </span>
        )}
        <span className="tile-foot">
          <Battery label="H" level={device.online ? device.headsetBattery : null} charging={device.charging} />
          <Battery label="L" level={device.online ? (c?.l ?? null) : null} />
          <Battery label="R" level={device.online ? (c?.r ?? null) : null} />
        </span>
      </button>
      {!selecting && (
        <button className="tile-select" onClick={onToggle} title="Select" aria-label={`Select ${deviceName(device)}`}>
          <span className={`check${selected ? " on" : ""}`} aria-hidden />
        </button>
      )}
      {!selecting && onFull && (
        <button className="tile-full" onClick={onFull} title="Full size" aria-label={`Show ${deviceName(device)} at full size`}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </button>
      )}
    </div>
  );
}
