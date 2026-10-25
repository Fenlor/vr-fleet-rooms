#!/usr/bin/env python3
"""Bulk headset setup for a lab session: plug headsets in one at a time.

For each Quest that appears over USB (and has "Allow USB debugging" accepted in the
headset), this:
  1. checks for an agent installed under another app id (any package ending in
     "vrfleet.agent", e.g. from an older build) and, with --remove-old, uninstalls it;
     otherwise the headset is skipped, since two agents would both connect
  2. installs the Fleet Agent APK if it isn't there (--reinstall to force)
  3. grants usage access and notifications
  4. warns about (or with --reset-wm-size, resets) a `wm size` override
  5. opens the agent's status screen with this laptop's server URL (and the
     enrolment secret from server/data/dev-secrets.json), which starts the agent
  6. turns on Wi-Fi ADB and connects (as dock_rearm.py does; recorded in armed.json)
  7. waits for the headset to show up online on the control server
Then unplug it and plug in the next one. Each headset is handled once per plug-in;
unplug and replug to retry. Results go to headset-setup.json; Ctrl+C prints a summary.

Run the control server with HOST=0.0.0.0 first, after joining the lab Wi-Fi.

Usage:
  python setup_headsets.py                  # watch for headsets
  python setup_headsets.py --dry-run        # show what would change, change nothing
Options:
  --server-url ws://IP:8080/ws/device   default: this laptop's IP on the headset's network
  --api http://127.0.0.1:8080           where to check that headsets came online
  --apk PATH  --reinstall  --remove-old  --reset-wm-size  --no-secret  --no-wifi-adb
"""
import argparse
import json
import socket
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

from dock_rearm import adb, booted, is_usb, list_devices, log, port_open, rearm, wifi_ip

AGENT = "io.github.fenlor.vrfleet.agent"
ROOT = Path(__file__).resolve().parent
DEFAULT_APK = ROOT / "agent/app/build/outputs/apk/debug/app-debug.apk"
DEFAULT_SECRETS = ROOT / "server/data/dev-secrets.json"


class Setup:
    def __init__(self, args):
        self.args = args
        self.secrets = {}
        if not args.no_secret:
            try:
                self.secrets = json.loads(Path(args.secrets).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                log(f"no secrets at {args.secrets}: the agent keeps the enrolment secret built into the APK, "
                    "and headsets can't be checked on the server")
        self.results_path = Path(args.results)
        try:
            self.results = json.loads(self.results_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.results = {}
        armed_path = Path(args.state)
        self.armed_path = armed_path
        try:
            self.armed = json.loads(armed_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.armed = {}
        self.warned_lan = False

    # ---- helpers ------------------------------------------------------------

    def change(self, *args, serial, timeout=30):
        """Run an adb command that changes the headset (printed only with --dry-run)."""
        if self.args.dry_run:
            shown = " ".join(args)
            if self.secrets.get("enrolmentSecret"):
                shown = shown.replace(self.secrets["enrolmentSecret"], "<enrolment secret>")
            log(f"  [dry run] adb -s {serial} {shown}")
            return 0, ""
        return adb(*args, serial=serial, timeout=timeout)

    def installed(self, serial, package):
        _, out = adb("shell", f"pm list packages {package}", serial=serial)
        return f"package:{package}" in out.split()

    def other_agents(self, serial):
        """Packages that look like this agent under another app id (e.g. an older build's)."""
        _, out = adb("shell", "pm list packages vrfleet.agent", serial=serial)
        pkgs = [l.split(":", 1)[1].strip() for l in out.splitlines() if l.startswith("package:")]
        return [p for p in pkgs if p.endswith("vrfleet.agent") and p != AGENT]

    def server_devices(self):
        token = self.secrets.get("serviceToken")
        if not token:
            return None
        req = urllib.request.Request(f"{self.args.api}/api/v1/devices", headers={"authorization": f"Bearer {token}"})
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                return json.loads(res.read().decode("utf-8"))
        except (urllib.error.URLError, OSError, ValueError):
            return None

    def server_url_for(self, headset_ip):
        if self.args.server_url:
            return self.args.server_url
        local = local_ip_towards(headset_ip)
        if not local:
            return None
        if not self.warned_lan and not port_open(local, self.args.server_port):
            log(f"WARNING: nothing answers on {local}:{self.args.server_port}. Headsets can't reach the server: "
                "start it with HOST=0.0.0.0 (and check the Windows firewall)")
            self.warned_lan = True
        return f"ws://{local}:{self.args.server_port}/ws/device"

    def record(self, serial, **fields):
        self.results[serial] = {**fields, "label": serial[-4:].upper(), "at": datetime.now().isoformat(timespec="seconds")}
        if not self.args.dry_run:
            self.results_path.write_text(json.dumps(self.results, indent=2), encoding="utf-8")

    # ---- one headset ----------------------------------------------------------

    def setup(self, serial, model):
        """Returns True when finished (ok or failed), False to try again on the next scan."""
        name = f"{serial[-4:].upper()} ({serial})"
        if not booted(serial):
            return False
        ip = wifi_ip(serial)
        if not ip:
            return False
        log(f"{name}: {model} on Wi-Fi at {ip}, setting up")

        for old in self.other_agents(serial):
            if not self.args.remove_old:
                log(f"{name}: SKIPPED, has an agent under another app id ({old}). Rerun with --remove-old to "
                    "replace it (the headset then re-enrols as a new device; remove its old entry in the dashboard)")
                self.record(serial, ip=ip, status=f"skipped: other agent {old}")
                return True
            log(f"{name}: removing the agent under the other app id {old}")
            code, out = self.change("uninstall", old, serial=serial)
            if code != 0:
                return self.fail(serial, name, ip, f"uninstall {old}: {out}")

        if self.args.reinstall or not self.installed(serial, AGENT):
            log(f"{name}: installing {Path(self.args.apk).name}")
            code, out = self.change("install", "-r", str(self.args.apk), serial=serial, timeout=180)
            if code != 0 or (out and "Success" not in out):
                return self.fail(serial, name, ip, f"install: {out}")
        else:
            log(f"{name}: agent already installed (--reinstall to replace)")

        for cmd in (f"appops set {AGENT} GET_USAGE_STATS allow",
                    f"pm grant {AGENT} android.permission.POST_NOTIFICATIONS"):
            code, out = self.change("shell", cmd, serial=serial)
            if code != 0 or "Exception" in out:
                return self.fail(serial, name, ip, f"{cmd}: {out}")

        _, size = adb("shell", "wm size", serial=serial)
        if "Override size" in size:
            if self.args.reset_wm_size:
                log(f"{name}: resetting display size override ({size.splitlines()[-1].strip()})")
                self.change("shell", "wm size reset", serial=serial)
            else:
                log(f"{name}: WARNING display size override ({size.splitlines()[-1].strip()}): its screen will look "
                    "stretched. --reset-wm-size resets it")

        url = self.server_url_for(ip)
        if not url:
            return self.fail(serial, name, ip, "can't tell this laptop's IP towards the headset; pass --server-url")
        extras = ["--es", "serverUrl", url]
        if self.secrets.get("enrolmentSecret"):
            extras += ["--es", "enrolmentSecret", self.secrets["enrolmentSecret"]]
        log(f"{name}: starting the agent, server {url}")
        code, out = self.change("shell", "am", "start", "-S", "-n", f"{AGENT}/.StatusActivity", *extras, serial=serial)
        if code != 0 or "Error" in out:
            return self.fail(serial, name, ip, f"start agent: {out}")

        if not self.args.no_wifi_adb:
            if self.args.dry_run:
                log(f"  [dry run] enable Wi-Fi ADB on {ip}:{self.args.port} and connect")
            else:
                rearm(serial, model, self.args.port, self.armed)
                self.armed_path.write_text(json.dumps(self.armed, indent=2), encoding="utf-8")
                if not port_open(ip, self.args.port):
                    log(f"{name}: WARNING Wi-Fi ADB not on yet; dock_rearm.py will keep trying")

        if self.args.dry_run:
            self.record(serial, ip=ip, status="dry run")
            return True
        device_id = self.wait_online(ip)
        if device_id is None:
            log(f"{name}: can't check the server ({self.args.api}); look for it in the dashboard")
            self.record(serial, ip=ip, status="set up, not checked")
        elif device_id:
            log(f"{name}: OK, online as {device_id}. Unplug it and plug in the next one")
            self.record(serial, ip=ip, status="ok", deviceId=device_id)
        else:
            _, pid = adb("shell", f"pidof {AGENT}", serial=serial)
            running = "agent running" if pid.strip() else "agent NOT running"
            return self.fail(serial, name, ip,
                             f"not online on the server after {self.args.wait:.0f} s ({running}). Close any prompt "
                             "in the headset, then unplug and replug it")
        return True

    def wait_online(self, ip):
        """Device id once a device with this IP is online; '' on timeout; None if the server can't be asked."""
        end = time.time() + self.args.wait
        while True:
            devices = self.server_devices()
            if devices is None:
                return None
            for d in devices:
                if d.get("ip") == ip and d.get("online"):
                    return d["id"]
            if time.time() > end:
                return ""
            time.sleep(2)

    def fail(self, serial, name, ip, why):
        log(f"{name}: FAILED: {why}")
        self.record(serial, ip=ip, status=f"failed: {why}")
        return True

    # ---- main loop ------------------------------------------------------------

    def run(self):
        apk = Path(self.args.apk)
        if not apk.exists():
            log(f"no APK at {apk}: build the agent first (agent/README.md)")
            return 1
        built = datetime.fromtimestamp(apk.stat().st_mtime)
        log(f"APK {apk.name}, built {built:%d %b %H:%M}")
        if self.server_devices() is None and self.secrets.get("serviceToken"):
            log(f"WARNING: the control server at {self.args.api} doesn't answer: start it before the headsets")
        if self.args.dry_run:
            log("DRY RUN: nothing on the headsets will change")
        log("plug in a headset (accept 'Allow USB debugging' in it, tick 'Always allow'); Ctrl+C to stop")

        handled = set()   # serials done during the current plug-in
        warned = set()
        try:
            while True:
                devices = list_devices()
                usb = {s: v for s, v in devices.items() if is_usb(s) and (self.args.any_model or v[1].startswith("Quest"))}
                handled &= set(usb)  # unplugged headsets get handled again next time
                warned &= set(usb)
                for serial, (st, model) in usb.items():
                    if serial in handled:
                        continue
                    if st == "unauthorized":
                        if serial not in warned:
                            log(f"{serial[-4:].upper()} ({serial}): put it on and accept 'Allow USB debugging' "
                                "(tick 'Always allow')")
                            warned.add(serial)
                        continue
                    if st == "device" and self.setup(serial, model):
                        handled.add(serial)
                time.sleep(self.args.interval)
        except KeyboardInterrupt:
            pass
        self.summary()
        return 0

    def summary(self):
        if not self.results:
            log("no headsets set up")
            return
        print(f"\n{'Label':6} {'Serial':16} {'IP':15} Status")
        for serial, r in sorted(self.results.items(), key=lambda kv: kv[1].get("at", "")):
            print(f"{r.get('label', ''):6} {serial:16} {r.get('ip') or '':15} {r.get('status', '')}"
                  + (f" ({r['deviceId']})" if r.get("deviceId") else ""))
        ok = sum(1 for r in self.results.values() if r.get("status") == "ok")
        print(f"\n{ok} of {len(self.results)} online. Results in {self.results_path}")


def local_ip_towards(ip):
    """This machine's address on the route to ip (no packets are sent)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect((ip, 9))
            return s.getsockname()[0]
    except OSError:
        return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--server-url", help="agent server URL (default: ws://<this laptop's IP>:<server-port>/ws/device)")
    ap.add_argument("--server-port", type=int, default=8080)
    ap.add_argument("--api", default="http://127.0.0.1:8080", help="control server, to check headsets came online")
    ap.add_argument("--apk", default=str(DEFAULT_APK))
    ap.add_argument("--secrets", default=str(DEFAULT_SECRETS), help="enrolment secret and service token")
    ap.add_argument("--no-secret", action="store_true", help="don't pass the enrolment secret or check the server")
    ap.add_argument("--reinstall", action="store_true", help="install the APK even if the agent is there")
    ap.add_argument("--remove-old", action="store_true", help="uninstall an agent found under another app id")
    ap.add_argument("--reset-wm-size", action="store_true", help="reset a display size override")
    ap.add_argument("--no-wifi-adb", action="store_true", help="don't turn on Wi-Fi ADB")
    ap.add_argument("--port", type=int, default=5555, help="Wi-Fi ADB port")
    ap.add_argument("--state", default=str(ROOT / "armed.json"), help="armed headsets, shared with dock_rearm.py")
    ap.add_argument("--results", default=str(ROOT / "headset-setup.json"))
    ap.add_argument("--wait", type=float, default=30.0, help="seconds to wait for a headset to come online")
    ap.add_argument("--interval", type=float, default=2.0, help="seconds between USB scans")
    ap.add_argument("--any-model", action="store_true", help="also set up non-Quest Android devices")
    ap.add_argument("--dry-run", action="store_true", help="read the headsets, change nothing")
    return Setup(ap.parse_args()).run()


if __name__ == "__main__":
    sys.exit(main())
