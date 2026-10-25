import { describe, expect, it } from "vitest";
import { parseControllerBattery } from "../src/controllers.js";

// Shaped like `dumpsys OVRRemoteService` on a Quest 3 (Horizon OS build 52433670036000520); ids made up.
const line = (side: string, battery: number, status: string, external = "CONNECTED_INACTIVE") =>
  `  Paired device: 1a2b3c4d5e6f7081, Type:  ${side}, Model: RUBY, HardwareRev: 0x10, Firmware: 207.5.0, ImuModel: ICM42686, Battery:  ${battery}%, isAttached: 0, Serial Number: TESTSERIAL01, Status: ${status}, ExternalStatus: ${external}, TrackingStatus: POSITION, BrightnessLevel: GOOD`;

describe("controller battery from dumpsys OVRRemoteService", () => {
  it("reads each connected controller's battery by side", () => {
    const dump = ["ControllerGlue Status", line("Right", 80, "Active"), "        Disabled:  1 times", line("Left", 7, "Active", "CONNECTED_ACTIVE")].join("\n");
    expect(parseControllerBattery(dump)).toEqual({ l: 7, r: 80 });
  });

  it("reports a controller that isn't connected as unknown", () => {
    const dump = [line("Right", 80, "Active"), line("Left", 64, "Searching", "DISCONNECTED")].join("\r\n");
    expect(parseControllerBattery(dump)).toEqual({ l: null, r: 80 });
  });

  it("returns unknown for both when there is no controller section (e.g. another firmware's format)", () => {
    expect(parseControllerBattery("")).toEqual({ l: null, r: null });
    expect(parseControllerBattery("Can't find service: OVRRemoteService")).toEqual({ l: null, r: null });
  });
});
