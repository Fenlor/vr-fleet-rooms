import type { RemoteTrack } from "livekit-client";
import { useEffect, useRef, useState } from "react";
import { useStreams, type StreamStats } from "../streams";
import { useStore } from "../store";
import type { Device } from "../types";
import { deviceName, deviceStatus } from "../util";
import { ScreenView } from "./ScreenView";

/**
 * One headset's screen as large as the window allows, streamed at full quality (60 fps, the
 * single-eye crop at its own resolution). Opening it restarts that headset's stream, so the
 * picture takes a couple of seconds to appear.
 */
export function FullView({
  device,
  track,
  stats,
  crop,
  onClose,
  onDetails,
}: {
  device: Device;
  track?: RemoteTrack;
  stats?: StreamStats;
  crop: boolean;
  onClose: () => void;
  /** Open this headset's detail panel instead. */
  onDetails?: () => void;
}) {
  const activities = useStore((s) => s.activities);
  const streamStatus = useStreams((s) => s.status);
  const streamMessage = useStreams((s) => s.message);
  const ref = useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const st = deviceStatus(device, activities);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !document.fullscreenElement && onClose();
    const onFs = () => setIsFullscreen(document.fullscreenElement === ref.current);
    window.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", onFs);
    };
  }, [onClose]);

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void ref.current?.requestFullscreen().catch(() => {});
  }

  return (
    <div className="fullview" ref={ref} role="dialog" aria-modal="true" aria-label={`${deviceName(device)} at full size`}>
      <div className="fullview-head">
        <strong>{deviceName(device)}</strong>
        <span className={`pill pill-${st.kind}`}>{st.label}</span>
        <span className="muted small fullview-detail">{st.detail}</span>
        <span className="spacer" />
        {stats && stats.fps > 0 && (
          <span className="muted small fullview-stats">
            {stats.width}×{stats.height} · {Math.round(stats.fps)} fps · {(stats.kbps / 1000).toFixed(1)} Mb/s
          </span>
        )}
        {onDetails && (
          <button className="ghost" onClick={onDetails}>
            Details
          </button>
        )}
        <button className="ghost fullview-fs" onClick={toggleFullscreen}>
          {isFullscreen ? "Exit full screen" : "Full screen"}
        </button>
        <button className="ghost" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="fullview-body">
        <div className="fullview-screen">
          {track && device.online ? (
            <ScreenView track={track} crop={crop} />
          ) : (
            <span className="fullview-wait">
              {!device.online
                ? `${st.label}: no screen to show`
                : streamStatus === "unavailable"
                  ? "Screen streaming isn't set up on the server."
                  : streamStatus === "error"
                    ? `Screens: ${streamMessage}`
                    : "Starting the full-quality stream…"}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
