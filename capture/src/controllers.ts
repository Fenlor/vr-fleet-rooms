/**
 * Controller battery, read over ADB. Horizon OS doesn't give an ordinary app the controllers'
 * battery (spec C5), but `dumpsys OVRRemoteService` lists each paired controller, e.g.
 *
 *   Paired device: <id>, Type:  Right, Model: RUBY, …, Battery:  80%, isAttached: 0, …, Status: Active, ExternalStatus: CONNECTED_INACTIVE, …
 *
 * "Status: Active" means connected (an idle controller lying on a desk is still Active with
 * ExternalStatus CONNECTED_INACTIVE). Anything else is reported as unknown. Re-check per firmware.
 */
export interface ControllerBattery {
  l: number | null;
  r: number | null;
}

export const CONTROLLER_DUMP_COMMAND = "dumpsys OVRRemoteService";

export function parseControllerBattery(dump: string): ControllerBattery {
  const out: ControllerBattery = { l: null, r: null };
  for (const line of dump.split(/\r?\n/)) {
    if (!line.includes("Paired device:")) continue;
    const side = /\bType:\s*(Left|Right)\b/i.exec(line)?.[1]?.toLowerCase();
    const battery = /\bBattery:\s*(\d{1,3})\s*%/i.exec(line)?.[1];
    // The first "Status:" field, not "ExternalStatus:" or "TrackingStatus:".
    const status = /(?:^|,\s*)Status:\s*(\w+)/.exec(line)?.[1];
    if (!side || battery === undefined || status !== "Active") continue;
    out[side === "left" ? "l" : "r"] = Math.min(100, Number(battery));
  }
  return out;
}
