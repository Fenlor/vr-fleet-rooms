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
  5. opens the agent's status screen with this machine's server URL and the
     enrolment secret, which starts the agent
  6. turns on Wi-Fi ADB and connects (as dock_rearm.py does; recorded in armed.json)
  7. waits for the headset to show up online on the control server
Then unplug it and plug in the next one. Each headset is handled once per plug-in;
unplug and replug to retry. Results go to headset-setup.json; Ctrl+C prints a summary.
While it runs, dock_rearm.py (same --state folder) leaves USB headsets alone.

On a lab box, run it through deploy/headsets.sh (Docker: inside the capture container, with its
ADB server and key) or deploy/windows/vrfleet.ps1 headsets (Windows: as the user the services
run as). On a laptop, run the control
server with HOST=0.0.0.0 first, after joining the lab Wi-Fi.

The service token and enrolment secret come from --secrets (a JSON file with serviceToken and
enrolmentSecret, or a .env file), otherwise each from the first of: SERVICE_TOKEN and
ENROLMENT_SECRET in the environment, deploy/.env, deploy/windows/.env, .env,
server/data/dev-secrets.json.

Usage:
  python setup_headsets.py                  # watch for headsets
  python setup_headsets.py --dry-run        # show what would change, change nothing
Options:
  --server-url ws://IP:8080/ws/device   default: this machine's IP on the headset's network
  --api http://127.0.0.1:8080           where to check that headsets came online
  --secrets FILE                        JSON or .env file with the service token and enrolment secret
  --apk PATH  --reinstall  --remove-old  --reset-wm-size  --no-secret  --no-wifi-adb
"""
import argparse
import json
import os
import socket
import threading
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
DEV_SECRETS = ROOT / "server/data/dev-secrets.json"
# Where the secrets are looked for, in order: (label, path) or (label, None) for the environment.
SECRET_SOURCES = [("the environment", None), ("deploy/.env", ROOT / "deploy/.env"),
                  ("deploy/windows/.env", ROOT / "deploy/windows/.env"), (".env", ROOT / ".env"),
                  ("server/data/dev-secrets.json", DEV_SECRETS)]
ENV_NAMES = {"serviceToken": ("SERVICE_TOKEN", "ADMIN_TOKEN"), "enrolmentSecret": ("ENROLMENT_SECRET",)}


def read_env_file(path):
    """KEY=value lines of a .env file (comments and blank lines skipped, surrounding quotes removed)."""
    values = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        values[key.strip()] = value
    return values


def read_secrets_file(path):
    """{serviceToken, enrolmentSecret} from a JSON file (dev-secrets.json style) or a .env file."""
    text = Path(path).read_text(encoding="utf-8")
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            return {k: data.get(k) or (data.get("adminToken") if k == "serviceToken" else None) for k in ENV_NAMES}
    except ValueError:
        pass
    env = read_env_file(path)
    return {k: next((env[n] for n in names if env.get(n)), None) for k, names in ENV_NAMES.items()}


def load_secrets(path=None):
    """Returns (secrets, sources): each secret from --secrets, or from the first source that has it."""
    if path:
        found = read_secrets_file(path)
        return {k: v for k, v in found.items() if v}, {k: str(path) for k, v in found.items() if v}
    secrets, sources = {}, {}
    for label, file in SECRET_SOURCES:
        if file is None:
            found = {k: next((os.environ[n] for n in names if os.environ.get(n)), None) for k, names in ENV_NAMES.items()}
        else:
            try:
                found = read_secrets_file(file)
            except OSError:
                continue
        for k, v in found.items():
            if v and k not in secrets:
                secrets[k], sources[k] = v, label
    return secrets, sources


class Setup:
    def __init__(self, args):
        self.args = args
        self.secrets, self.sources = {}, {}
        self.server_problem = None
        if not args.no_secret:
            try:
                self.secrets, self.sources = load_secrets(args.secrets)
            except (OSError, ValueError) as e:
                raise SystemExit(f"can't read --secrets {args.secrets}: {e}")
            for key, what in (("serviceToken", "service token"), ("enrolmentSecret", "enrolment secret")):
                if key in self.secrets:
                    log(f"{what} from {self.sources[key]}")
            if "enrolmentSecret" not in self.secrets:
                log("no enrolment secret found: the agent keeps the one built into the APK")
            if "serviceToken" not in self.secrets:
                log("no service token found: headsets can't be checked on the server")
        self.pause_path = Path(args.state).with_name("rearm.pause")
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
        """The server's device list, or None if it can't be asked (self.server_problem says why)."""
        token = self.secrets.get("serviceToken")
        if not token:
            self.server_problem = "no service token"
            return None
        api = self.args.api
        req = urllib.request.Request(f"{api}/api/v1/devices", headers={"authorization": f"Bearer {token}"})
        try:
            with urllib.request.urlopen(req, timeout=5) as res:
                devices = json.loads(res.read().decode("utf-8"))
            self.server_problem = None
            return devices
        except urllib.error.HTTPError as e:  # before URLError: it is one
            if e.code in (401, 403):
                self.server_problem = (
                    f"the control server at {api} answers but rejects the service token from "
                    f"{self.sources.get('serviceToken')} (HTTP {e.code}). It isn't the server's SERVICE_TOKEN, so "
                    "the enrolment secret from there is probably wrong too: pass the server's with --secrets")
            else:
                self.server_problem = f"the control server at {api} answered HTTP {e.code}"
        except (urllib.error.URLError, OSError) as e:
            self.server_problem = (f"the control server at {api} doesn't answer ({getattr(e, 'reason', e)}): "
                                   "start it before the headsets")
        except ValueError:
            self.server_problem = f"the control server at {api} sent something that isn't JSON"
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
            if not Path(self.args.apk).exists():
                return self.fail(serial, name, ip, f"agent not installed and no APK at {self.args.apk}")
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
            log(f"{name}: can't check the server ({self.server_problem}); look for it in the dashboard")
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
        if apk.exists():
            built = datetime.fromtimestamp(apk.stat().st_mtime)
            log(f"APK {apk.name}, built {built:%d %b %H:%M}")
        elif self.args.reinstall:
            log(f"no APK at {apk}, and --reinstall needs one: build the agent first (agent/README.md)")
            return 1
        else:
            log(f"no APK at {apk}: headsets that don't have the agent yet will fail (build it: agent/README.md)")
        if self.server_devices() is None and self.secrets.get("serviceToken"):
            log(f"WARNING: {self.server_problem}")
        if self.args.dry_run:
            log("DRY RUN: nothing on the headsets will change")
        else:
            self.pause_rearm()
        log("plug in a headset (accept 'Allow USB debugging' in it, tick 'Always allow'); Ctrl+C to stop")

        handled = set()   # serials done during the current plug-in
        warned = set()
        noticed = {}      # what the USB bus shows vs what adb shows, so a silent plug-in gets explained
        try:
            while True:
                devices = list_devices()
                self.explain_silence(devices, noticed)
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
        finally:
            self.pausing = False
            self.pause_path.unlink(missing_ok=True)
        self.summary()
        return 0

    def explain_silence(self, devices, noticed):
        """Say something when a headset is on the USB bus but adb doesn't list it, or lists it in a state
        this script ignores. Otherwise a plug-in that goes wrong looks the same as no plug-in at all."""
        on_bus = quest_usb_count()
        listed_usb = [s for s in devices if is_usb(s)]
        for serial, (st, model) in devices.items():
            if is_usb(serial) and st not in ("device", "unauthorized") and noticed.get(serial) != st:
                noticed[serial] = st
                hint = {"offline": "unplug and replug it, and put it on to wake it",
                        "no permissions": "adb can't open the USB device (udev rules, or the container's USB access)"}.get(st, "")
                log(f"{serial[-4:].upper()} ({serial}): adb lists it as '{st}', skipping it" + (f": {hint}" if hint else ""))
            elif is_usb(serial) and st == "device" and not (self.args.any_model or model.startswith("Quest")) \
                    and noticed.get(serial) != model:
                noticed[serial] = model
                log(f"{serial}: model '{model}' isn't a Quest, skipping it (--any-model to include it)")
        missing = on_bus is not None and on_bus > len(listed_usb)
        if not missing:
            noticed.pop("bus", None)
            return
        since = noticed.setdefault("bus", time.time())
        if time.time() - since < 6 or noticed.get("bus-warned"):
            return
        noticed["bus-warned"] = True
        log(f"the USB bus shows {on_bus} Meta headset(s) but adb sees {len(listed_usb)}. Restarting adb to rescan "
            "(inside Docker, adb often misses hot-plugged devices)")
        adb("kill-server")
        time.sleep(1)
        adb("start-server")
        if len([s for s in list_devices() if is_usb(s)]) <= len(listed_usb):
            log("still not listed. Check: a data cable (not charge-only), the headset is on, and Developer Mode "
                "is on for it in the Meta Horizon phone app (without it the headset never asks 'Allow USB "
                "debugging'). On the box: lsusb | grep 2833; docker compose exec capture adb devices -l")

    def pause_rearm(self):
        """Keep rearm.pause (next to armed.json) fresh, so dock_rearm.py doesn't restart a headset's ADB
        (adb tcpip) in the middle of an install. A stale file (we crashed) stops counting after 20 s."""
        self.pausing = True

        def beat():
            while self.pausing:
                try:
                    self.pause_path.touch()
                except OSError:
                    pass
                time.sleep(5)

        threading.Thread(target=beat, daemon=True).start()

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


def quest_usb_count():
    """Number of Meta/Oculus (vendor 2833) USB devices the kernel sees, or None if /sys can't say."""
    base = Path("/sys/bus/usb/devices")
    try:
        return sum(1 for d in base.iterdir()
                   if (d / "idVendor").exists() and (d / "idVendor").read_text().strip() == "2833")
    except OSError:
        return None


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
    ap.add_argument("--secrets", help="JSON or .env file with the service token and enrolment secret "
                                      "(default: environment, deploy/.env, deploy/windows/.env, .env, server/data/dev-secrets.json)")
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
