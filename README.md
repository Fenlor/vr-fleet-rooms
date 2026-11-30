# VR Fleet Rooms

Run a class of Meta Quest headsets from one browser page: see every headset's screen live, launch the
same app, website or video on all of them at once, and get alerts when something needs attention.
Everything runs on your own network. There is no cloud service and no subscription.

VR Fleet Rooms is the live-classroom layer. Enrolling headsets, installing apps and OS updates stay
with your device-management service (for example Meta Horizon managed services).

> **Status: pilot.** It works end to end on real Quest 3 headsets, and 40 simultaneous screens have
> been tested on one laptop. A full classroom of real headsets on one Wi-Fi network has not been
> tested yet. Expect rough edges.

## Features

- **Live screens.** Every headset's view in a grid that grows to fill the page: one headset fills it,
  two share it, and so on down to small tiles. Open any headset full size. Show only a chosen subset.
- **Launch to all.** Start an app, a website or a video on every headset in a room, or on a chosen few,
  and see which ones succeeded. Stop all.
- **Live status.** Headset and controller battery, charging, Wi-Fi signal, worn or not, which app is
  open, and whether each headset is on the activity it was sent.
- **Alerts.** Low battery, gone offline, left the activity.
- **Rooms and history.** Saved groups of headsets, and a log of what was launched and how each headset
  responded.
- **Remote actions.** Force-close apps and restart headsets.
- **Sign-in with roles.** Instructors run rooms; admins also manage headsets, activities and users.
  Admins use two-step sign-in (an authenticator app).

## How it works

```
 Quest headsets ── status, commands ──▶ Control server ◀── status, commands ── Dashboard (browser)
   (agent app)                               ▲                                        ▲
        │                                    │ which screens, what quality            │ live screens
        └── screen video over ADB ──▶  Capture host ── video streams ──▶  LiveKit video relay
```

| Part | What it does | Built with |
|---|---|---|
| **Agent** (`agent/`) | Small app on each headset. Reports status every 5 s, runs launch and stop commands, starts on boot. | Kotlin, Android |
| **Control server** (`server/`) | Headsets, rooms, users, alerts and history. Passes commands to headsets and serves the dashboard. | Node.js, TypeScript, Fastify, PostgreSQL (or embedded PGlite) |
| **Capture host** (`capture/`) | Captures each headset's screen over ADB with the scrcpy server, at 15 to 72 fps depending on how large it is shown. Also reads controller battery and does force-close and restart. | Node.js, TypeScript, Go (`capture/publisher`) |
| **LiveKit** | Relays each video stream to every dashboard watching it. Runs on your own machine. | [LiveKit](https://livekit.io) server (separate download) |
| **Dashboard** (`dashboard/`) | The web page instructors use. | React, Vite, LiveKit client |

The full design, with the measurements behind it, is in [docs/design.md](docs/design.md).

### Why ADB

ADB (Android Debug Bridge) over Wi-Fi is used only for what an ordinary app on the headset is not
allowed to do:

- capture the screen without a prompt in the headset each time
- read controller battery
- close apps and restart headsets
- read the headset's serial number

Launching, stopping, status and alerts all go through the agent.

**The catch:** Quest headsets switch ADB over Wi-Fi off on every restart. Plugging a headset into the
capture host by USB for about 10 seconds switches it back on (`dock_rearm.py` does this
automatically), and the dashboard shows which headsets need it. Each headset also has to be authorised
for ADB once, over USB (accept the prompt in the headset); `setup_headsets.py` does the rest of the
first-time setup in the same step.

## Requirements

- **Headsets:** Meta Quest 3 (tested), with developer mode and USB debugging allowed by your
  device-management policy.
- **One computer on the same network as the headsets,** to run the server, capture host and LiveKit:
  Windows or Linux. For 40 headsets, roughly 8 cores and 16 GB of RAM; see
  [deploy/README.md](deploy/README.md).
- **Network:** headsets and that computer must be able to reach each other (no client isolation).
  Plan for about 60 to 130 Mb/s into each dashboard when 40 headsets stream.
- **To build:** Node.js 22, Go (for the publisher), JDK 17 and the Android SDK (for the agent), and
  `adb`.

## Quick start (development)

1. **Settings.** Copy `.env.example` to `.env` and fill it in. Leave `DATABASE_URL` out to use the
   embedded database.
2. **Downloads** (into `tools/`, which is gitignored):
   - the LiveKit server binary into `tools/livekit/`
   - `scrcpy-server-v4.1` from the [scrcpy releases](https://github.com/Genymobile/scrcpy/releases)
     into `tools/scrcpy/`
3. **Build the publisher:** in `capture/publisher`, run `go build -o ../../tools/publisher.exe .`
4. **Install dependencies:** `npm install` in `server/`, `capture/` and `dashboard/`.
5. **Start each part** (each in its own terminal):

   | Part | Folder | Command |
   |---|---|---|
   | Control server | `server` | `node --env-file=../.env --import tsx src/main.ts` (add `HOST=0.0.0.0` so headsets can reach it) |
   | LiveKit | `capture` | `node --env-file=../.env scripts/livekit.mjs` |
   | Capture host | `capture` | `node --env-file=../.env --import tsx src/main.ts` |
   | Dashboard | repo root | `npm --prefix dashboard run dev`, then open http://localhost:5173 |

   The first admin's sign-in is generated into `server/data/dev-secrets.json`.
6. **Agent:** build it as described in [agent/README.md](agent/README.md). Then run
   `python setup_headsets.py` and plug the headsets in by USB one at a time: it installs the agent,
   grants its permissions, points it at `ws://<this computer's IP>:8080/ws/device`, switches on ADB
   over Wi-Fi and waits until the headset shows up on the server.

No headsets yet? `server/sim/simulate.ts` runs simulated headsets, and `capture/scripts/sim-streams.mjs`
gives them fake screens.

## Running it for real

[deploy/README.md](deploy/README.md) sets up a dedicated Linux machine with Docker Compose: control
server, capture host, LiveKit, PostgreSQL, and optionally Caddy for HTTPS. There, headsets are set up
with `deploy/headsets.sh` (it runs `setup_headsets.py` inside the capture container, with its ADB key),
and `deploy/check.sh` checks the whole box. On a Windows PC, [deploy/windows/README.md](deploy/windows/README.md)
installs it without Docker, as startup tasks, with `deploy/windows/vrfleet.ps1` for everything day to day.

## Security

Designed for a trusted local network. Before using it anywhere else, read [SECURITY.md](SECURITY.md).
In short:

- **Traffic is not encrypted by default.** Use the HTTPS profile in `deploy/` on any shared network.
- **ADB over Wi-Fi is open on each headset** until it restarts. Only computers holding an authorised
  ADB key can use it, so keep the capture host's key private.

## Tests

| Part | Command |
|---|---|
| Server | `npm test` in `server/` (PostgreSQL), or `npm run test:pglite` |
| Capture host | `npx vitest run` in `capture/` |
| Publisher | `go test ./...` in `capture/publisher/` |
| Agent | `./gradlew :app:testDebugUnitTest` in `agent/` |

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first: contributors sign a
contributor licence agreement ([CLA.md](CLA.md)).

## Licence

Copyright (C) 2026 Andrew Fenn

VR Fleet Rooms is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, either version 3 of
the License, or (at your option) any later version (see [LICENSE](LICENSE)). In short, if you run a
modified version as a service that other people use, you must offer them its source code.

For use under other terms, such as in a closed-source product, contact the copyright holder at
afenn.dev@gmail.com.

Third-party components and their licences are listed in [NOTICE](NOTICE).

Meta, Meta Quest and Horizon are trademarks of Meta Platforms, Inc. This project is not affiliated
with or endorsed by Meta.
