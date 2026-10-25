import { useEffect, useRef } from "react";
import type { RemoteTrack } from "livekit-client";
import type { StreamStats } from "../streams";

/**
 * screenrecord captures the whole panel: both eyes side by side, lens-warped. S1's single-eye crop
 * (ffmpeg crop=iw*0.375:ih*0.4:iw*0.0625:ih*0.3) is done here in the browser by scaling and
 * offsetting the video inside a clipped box, so the capture host never re-encodes.
 * Re-check per firmware.
 */
const CROP = { x: 0.0625, y: 0.3, w: 0.375, h: 0.4 };

export function ScreenView({ track, crop = true, stats }: { track: RemoteTrack; crop?: boolean; stats?: StreamStats }) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

  const style = crop
    ? {
        width: `${100 / CROP.w}%`,
        height: `${100 / CROP.h}%`,
        left: `${(-CROP.x / CROP.w) * 100}%`,
        top: `${(-CROP.y / CROP.h) * 100}%`,
      }
    : { width: "100%", height: "100%", left: 0, top: 0 };

  return (
    <span className="screen">
      <video ref={ref} muted playsInline autoPlay style={style} />
      {stats && (
        <span className="screen-stats" title={`${stats.width}×${stats.height}, ${stats.framesDropped} frames dropped`}>
          {Math.round(stats.fps)} fps · {(stats.kbps / 1000).toFixed(1)} Mb/s
        </span>
      )}
    </span>
  );
}
