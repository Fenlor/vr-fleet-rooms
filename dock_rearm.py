#!/usr/bin/env python3
"""Charging-dock re-arm for Quest headsets.

Wi-Fi ADB (adb tcpip 5555) is lost on every reboot, but the USB authorisation
survives. Run this on the capture host with the charging hub attached: whenever
a headset appears over USB, it makes sure Wi-Fi ADB is on and connects to it.
It also reconnects known headsets over Wi-Fi if their ADB link drops.
While setup_headsets.py runs (it keeps rearm.pause next to the state file fresh), USB
headsets are left to it, so their ADB isn't restarted in the middle of an install.

Usage:
  python dock_rearm.py            # watch forever
  python dock_rearm.py --once     # single pass, then exit
Options:
  --port 5555  --interval 3  --state armed.json  --any-model
  --arm-only   enable Wi-Fi ADB but don't connect; for a re-arm node (e.g. a Pi
               on a charging cart) when the server connects over Wi-Fi itself
"""
import argparse
import json
import re
import socket
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path


def log(msg):
    print(f"{datetime.now():%H:%M:%S} {msg}", flush=True)


def adb(*args, serial=None, timeout=15):
    cmd = ["adb"] + (["-s", serial] if serial else []) + list(args)
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout + r.stderr).strip()
    except subprocess.TimeoutExpired:
        return 1, "timeout"


def list_devices():
    """Return {serial: (state, model)} from `adb devices -l`."""
    _, out = adb("devices", "-l")
    devices = {}
    for line in out.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 2:
            continue
        model = next((p.split(":", 1)[1] for p in parts[2:] if p.startswith("model:")), "")
        devices[parts[0]] = (parts[1], model)
    return devices


def is_usb(serial):
    return ":" not in serial and not serial.startswith("emulator-")


def wifi_ip(serial):
    _, out = adb("shell", "ip -f inet addr show wlan0", serial=serial)
    m = re.search(r"inet (\d+\.\d+\.\d+\.\d+)", out)
    return m.group(1) if m else None


def port_open(ip, port, timeout=1.0):
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


def wait_port(ip, port, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        if port_open(ip, port):
            return True
        time.sleep(0.5)
    return False


def connect(ip, port):
    _, out = adb("connect", f"{ip}:{port}", timeout=10)
    return out.startswith(("connected to", "already connected"))


_noticed = set()


def notice(serial, key, msg):
    """Log a waiting state once per headset, not on every scan."""
    if (serial, key) not in _noticed:
        _noticed.add((serial, key))
        log(msg)


def booted(serial):
    _, out = adb("shell", "getprop sys.boot_completed", serial=serial)
    return out.strip() == "1"


def rearm(serial, model, port, armed, arm_only=False):
    """Make sure a USB-attached headset has Wi-Fi ADB on and is connected.

    With arm_only, stop once the port is open and leave connecting to the server.
    """
    if not booted(serial):
        notice(serial, "boot", f"{serial} ({model}): docked, still booting, waiting")
        return
    ip = wifi_ip(serial)
    if not ip:
        notice(serial, "wifi", f"{serial} ({model}): docked but not on Wi-Fi yet, waiting")
        return
    enabled = False
    if not port_open(ip, port):
        enabled = True
        log(f"{serial} ({model}): Wi-Fi ADB off at {ip}, enabling")
        adb("tcpip", str(port), serial=serial)
        if not wait_port(ip, port):
            log(f"{serial}: port {port} did not open on {ip}, will retry")
            return
    if arm_only or connect(ip, port):
        _noticed.difference_update({(serial, "boot"), (serial, "wifi")})
        if enabled or armed.get(serial, {}).get("ip") != ip:
            log(f"{serial} ({model}): armed, Wi-Fi ADB at {ip}:{port}")
        armed[serial] = {"ip": ip, "model": model, "armedAt": datetime.now().isoformat(timespec="seconds")}
    else:
        log(f"{serial}: adb connect {ip}:{port} failed, will retry")


def paused(pause_path, fresh=20):
    """True while setup_headsets.py is running (it touches the file every 5 s)."""
    try:
        return time.time() - pause_path.stat().st_mtime < fresh
    except OSError:
        return False


def load_state(state_path):
    try:
        return json.loads(state_path.read_text())
    except (OSError, ValueError):
        return {}


def merge_state(armed, state_path):
    """Take in headsets another process (setup_headsets.py) armed since we last looked."""
    for serial, info in load_state(state_path).items():
        if info.get("armedAt", "") > armed.get(serial, {}).get("armedAt", ""):
            armed[serial] = info


def reconnect_known(devices, port, armed, docked):
    """Reconnect headsets that were armed before but whose Wi-Fi link dropped."""
    for serial, info in armed.items():
        if serial in docked:
            continue  # rearm() already handled it this pass
        addr = f"{info['ip']}:{port}"
        if devices.get(addr, ("",))[0] == "device":
            continue
        if port_open(info["ip"], port, timeout=0.5) and connect(info["ip"], port):
            log(f"{serial}: reconnected over Wi-Fi at {addr}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true", help="single pass, then exit")
    ap.add_argument("--port", type=int, default=5555)
    ap.add_argument("--interval", type=float, default=3.0, help="seconds between USB scans")
    ap.add_argument("--state", default="armed.json", help="file recording armed headsets (serial -> ip)")
    ap.add_argument("--any-model", action="store_true", help="also arm non-Quest Android devices")
    ap.add_argument("--arm-only", action="store_true",
                    help="only enable Wi-Fi ADB; don't connect from this machine (for re-arm nodes)")
    args = ap.parse_args()

    state_path = Path(args.state)
    pause_path = state_path.with_name("rearm.pause")
    armed = load_state(state_path)

    warned = set()
    log(f"watching for docked headsets (port {args.port}); Ctrl+C to stop")
    try:
        while True:
            devices = list_devices()
            docked = set()
            merge_state(armed, state_path)
            hold = paused(pause_path)
            if hold:
                notice("", "pause", "setup_headsets.py is running: leaving USB headsets to it")
            else:
                _noticed.discard(("", "pause"))
            for serial, (st, model) in devices.items():
                if not is_usb(serial):
                    continue
                if not args.any_model and not model.startswith("Quest"):
                    continue
                if st == "unauthorized":
                    if serial not in warned:
                        log(f"{serial}: needs one-time 'Allow USB debugging' in the headset")
                        warned.add(serial)
                    continue
                if st == "device" and not hold:
                    warned.discard(serial)
                    docked.add(serial)
                    rearm(serial, model, args.port, armed, args.arm_only)
            if not args.arm_only:
                reconnect_known(devices, args.port, armed, docked)
            state_path.write_text(json.dumps(armed, indent=2))
            if args.once:
                break
            time.sleep(args.interval)
    except KeyboardInterrupt:
        log("stopped")


if __name__ == "__main__":
    sys.exit(main())
