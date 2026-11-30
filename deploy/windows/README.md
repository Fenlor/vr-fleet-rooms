# Windows PC

Runs the whole system on one Windows 10 or 11 PC on the headsets' network, with no Docker: control
server (with the dashboard), capture host, LiveKit, the dock re-arm loop and an embedded database.
Each part runs as a startup task, as the Windows user who installed it, and restarts by itself if it
stops. For a Linux box with Docker, see [../README.md](../README.md).

New, and only partly tried: the parts, their restarts, `vrfleet.ps1` and the downloads have run on a
development PC, but `install.ps1` hasn't yet been run end to end as administrator on a fresh PC,
nor have the startup tasks been tried through a reboot. Expect small fixes on the first install.

Hardware: as for the Linux box (8 cores, 16 GB RAM for 40 headsets; wired network; a USB port for
re-arming). The PC shouldn't sleep, and it needs a fixed address on the headsets' network (DHCP
reservation or static IP).

## Install

In PowerShell **as administrator**:

1. Get the code (needs Git: `winget install -e --id Git.Git`, then open a new window):
   ```powershell
   git clone https://github.com/Fenlor/vr-fleet-rooms.git C:\VRFleetRooms
   ```
2. Install:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\VRFleetRooms\deploy\windows\install.ps1 -InstallTools
   ```
   With `-InstallTools` it first installs what's missing (Node.js, Python, adb, Go) with winget,
   then asks you to open a new administrator window and run it again (without `-InstallTools`).
   That second run:
   - downloads the LiveKit server and the scrcpy server (checksums pinned), builds the publisher and
     the dashboard
   - creates `deploy\windows\.env` with this PC's address and new secrets (readable only by you,
     administrators and SYSTEM). If this PC ran the development setup before, the headsets'
     enrolment secret is kept from `server\data\dev-secrets.json`.
   - opens the firewall for the local subnet (`-StaffSubnet 10.1.0.0/16` adds staff laptops elsewhere)
   - registers four startup tasks in Task Scheduler (folder "VR Fleet Rooms"), starts them and
     runs a check.
3. Open `http://<this PC>:8080`. The first admin is `admin@localhost` (or `-AdminEmail`); the
   password is `INITIAL_ADMIN_PASSWORD` in `deploy\windows\.env`. Sign in, set up two-step sign-in,
   change the password (top bar, your name), add instructors under Users, then delete the two
   `INITIAL_ADMIN` lines.

Options: `-LanIp` if the address it picks is wrong, `-AtLogon` to start when you sign in rather than
at startup (if registering the startup tasks fails, which can happen with work or school accounts),
`-NoStart`.

## Headsets

Each headset needs a one-time USB step: ADB authorisation, the agent, usage access, its server
address and ADB over Wi-Fi. With the agent APK on this PC (any build; agent/README.md):

```powershell
C:\VRFleetRooms\deploy\windows\vrfleet.ps1 headsets --apk C:\path\to\app-debug.apk
```

Plug the headsets in one at a time. Put each on when it's first plugged in and accept "Allow USB
debugging" (tick "Always allow"). It hands each headset `ws://<LAN_IP>:8080/ws/device` and the
enrolment secret from `.env`, and waits until it shows up online. The APK is kept, so next time
`vrfleet.ps1 headsets` is enough. `--dry-run` reads the headsets and changes nothing.

**One ADB key.** Headsets trust only the ADB key that authorised them, and on Windows adb keeps its
key in the user's profile (`%USERPROFILE%\.android\adbkey`). Everything here runs as the user who
installed it, so run `vrfleet.ps1 headsets` as that user too (it refuses otherwise). To keep
headsets that another computer authorised, copy that computer's `adbkey` and `adbkey.pub` into this
user's `.android` folder before installing (`adb kill-server` first if adb is running). If a
headset shows `unauthorized` and no prompt appears, `vrfleet.ps1 check` looks for an adb running as
another user.

Windows needs a USB driver for the Quest to show up in `adb devices`: the Meta Quest ADB driver
(from Meta's developer site), or the Meta Quest Developer Hub, which includes it.

## Day to day

`C:\VRFleetRooms\deploy\windows\vrfleet.ps1`, in PowerShell (as administrator for start, stop,
restart, users, backup, update and uninstall):

| Command | What it does |
| --- | --- |
| `status` | What's running, since when, and each part's last output |
| `check` | Settings, files, services, server and service token, ADB, firewall. Prints no secrets |
| `start`, `stop`, `restart` [part] | Parts: `livekit`, `server`, `capture`, `rearm` (default: all) |
| `logs` [part] [`-Follow`] | Recent output; logs are in `deploy\windows\data\logs` |
| `headsets` [options] | Headset setup over USB (above) |
| `users list` (also `add`, `password`, `reset-totp`, `disable`, `enable`) | Sign-ins from the shell; stops the server for a moment |
| `backup` | Copies the database to `deploy\windows\data\backups` (stops the server for a moment) |
| `update` | `git pull`, then `install.ps1` again (settings and data kept) |
| `uninstall` | Removes the startup tasks and firewall rules; keeps `.env` and the data |

After editing `deploy\windows\.env`: `vrfleet.ps1 restart`.

Locked out (every admin lost their phone): `vrfleet.ps1 users reset-totp <email>`.

The LiveKit log starts with "CPU monitoring unsupported on current platform" and a stack trace: that's
normal on Windows.

## Moving from a development setup

A PC running the top-level README's quick start (server, capture host and LiveKit each in its own
window) keeps its settings in the top-level `.env` and its secrets in `server\data\dev-secrets.json`.
To move it to this setup on the same PC:

1. Close those windows.
2. Run `install.ps1`. It keeps the enrolment secret from `dev-secrets.json` (so the headsets sign
   up again by themselves), and the ADB key is already in your profile, so the headsets stay
   authorised. If the address hasn't changed, the headsets need nothing else.
3. The database starts empty: make the rooms again. `AUTH=off` isn't carried over; add it to
   `deploy\windows\.env` only on a closed lab network.

On a different PC, copy the ADB key across as above and give the new PC the old one's address, or
run every headset through `vrfleet.ps1 headsets`.

## Files

| Where | What |
| --- | --- |
| `deploy\windows\.env` | Settings and secrets (gitignored) |
| `deploy\windows\data\pglite` | The database |
| `deploy\windows\data\logs` | One log per part (moved to `.log.1` past 20 MB) |
| `deploy\windows\data\armed.json` | Headsets with ADB over Wi-Fi, shared by the re-arm loop and headset setup |
| `deploy\windows\data\headset-setup.json` | Results of headset setup |
| `%USERPROFILE%\.android\adbkey` | The ADB key the headsets trust: keep it private |
