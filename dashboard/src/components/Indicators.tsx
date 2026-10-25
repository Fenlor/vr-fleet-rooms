import { wifiBars } from "../util";

export function Battery({ level, charging, label }: { level: number | null; charging?: boolean | null; label: string }) {
  if (level === null) {
    return (
      <span className="batt unknown" title={`${label}: not reported`}>
        <span className="batt-label">{label}</span> –
      </span>
    );
  }
  const tone = level < 15 ? "crit" : level < 25 ? "warn" : "ok";
  return (
    <span className={`batt ${tone}`} title={`${label}: ${level}%${charging ? ", charging" : ""}`}>
      <span className="batt-label">{label}</span>
      <span className="batt-body" aria-hidden>
        <span className="batt-fill" style={{ width: `${Math.max(4, level)}%` }} />
      </span>
      {level}%{charging ? " ⚡" : ""}
    </span>
  );
}

export function Wifi({ rssi }: { rssi: number | null }) {
  const bars = wifiBars(rssi);
  return (
    <span className="wifi" title={rssi === null ? "Wi-Fi: unknown" : `Wi-Fi: ${rssi} dBm`} aria-label={`Wi-Fi ${bars} of 4`}>
      {[1, 2, 3, 4].map((b) => (
        <span key={b} className={b <= bars ? "on" : ""} style={{ height: `${b * 25}%` }} />
      ))}
    </span>
  );
}
