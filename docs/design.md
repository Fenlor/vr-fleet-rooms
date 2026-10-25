# VR Fleet Rooms: design

*How VR Fleet Rooms works and why, with the results of the validation tests (S1–S4) it was built on. Comments in the code refer to this document as "the spec", and to its constraints (C1–C10) and tests (S1–S4) by number.*

## Overview

A self-hosted live-classroom system for a fleet of Meta Quest headsets, running on top of a device-management service. It was designed with Meta Horizon managed services (HMS) as the enrollment and base-MDM layer.

**Fleet size.** 40 headsets is the design benchmark, and nothing assumes a fixed number.

**Core functionality:**

- Live view of every participant's headset screen in one dashboard, with a larger view of one participant
- Launch an app, WebXR link or video to every headset in a room with one click
- On-task / off-task status per participant
- Alerts: headset battery low, controller battery low, device offline, app crashed or not launched
- Rooms as saved groupings of devices, reusable across sessions

**Also:**

- No 30-device cap per room (rooms can hold any number of headsets)
- Session log per room: who launched what, when, and which devices failed
- Headset states that tell an instructor why a headset is missing: asleep, powered off, off or out of range, offline

**Success criteria:**

- An instructor can run a 40-headset session from a laptop on the same network with no in-headset interaction from participants beyond putting the headset on
- Screen view of all 40 devices with under 2 s glass-to-glass latency on the local network
- Launch-to-all completes on every online headset within 5 s

**Out of scope:** app distribution, Wi-Fi/certificate provisioning, kiosk lockdown and OS update policy. These stay with the device-management service.

## Status (5 October 2026)

All four components are built and work together end to end on a real Quest 3: the headset agent, the control server with its dashboard, the capture host, and LiveKit for video. A screen streams cropped to one eye at 15 fps, under about 0.5 s behind by eye. 40 simultaneous streams at 15 fps decoded smoothly on one laptop. Logins with admin and instructor roles, device token rotation and database migrations are in place, and a Docker Compose stack for the on-site server is written.

| Spike | Result |
|------|------------------------------------------------|
| S1 | Passed, with one caveat: Wi-Fi ADB has to be re-armed over USB after a reboot. |
| S2 | Passed on a non-enrolled Quest 3. The checks that need HMS are still open. |
| S3 | The agent sleeps with the headset; it reconnects 15–25 s after wake. Handled with headset states. |
| S4 | Frame rate passed (40 × 15 fps). Several real headsets on classroom Wi-Fi is still to do. |

Still to do before the pilot: S4 with several real headsets in the lab, the HMS checks from S2, the on-site server (hardware chosen, not yet built), and encrypted connections from the headsets (agent `wss`).

## Constraints and risks

Consent-free screen streaming was the single unresolved risk. Spike S1 (24 Sep 2026) showed it works on an HMS-enrolled Quest 3, with one caveat: Wi-Fi ADB has to be re-armed over USB after a reboot (C3). S2 and S3 added two Horizon OS behaviours to plan around (C8, C9).

| # | Constraint | Impact | Handling |
|------|------------------------------|------------------------------|------------------------------------------|
| C1 | Since Meta firmware v74 (Feb 2025), Quest devices can only be enrolled into HMS or one of five Meta-approved MDMs. A homegrown device-owner agent is not possible. | Our agent runs as a normal app, not device owner. No silent permission grants, no kiosk enforcement of its own. | HMS owns enrollment, presets and lockdown. The agent runs as a background app under the stock Horizon OS home; privileged actions go through the capture host's ADB link. |
| C2 | MediaProjection (screen capture) on Horizon OS shows a consent dialog to a non-privileged app. Newer Android versions require it per capture session. | Direct in-app capture cannot meet the "no consent" requirement. | Capture over ADB from an on-site capture host (the mechanism Meta Quest Developer Hub uses to cast). See Screen streaming. |
| C3 | ADB capture needs Developer Mode and a one-time USB authorisation per headset. | Wi-Fi ADB (`adb tcpip 5555`) is lost on every reboot and cannot be made persistent from the shell. Android's "Wireless debugging" is no alternative: its trust prompt must be approved in the headset and Horizon OS forgets the trusted network on reboot. | **S1 passed.** Developer Mode and the USB authorisation survive a reboot. After a reboot a headset is plugged into the server's re-arm cable for about 10 s; the dashboard shows "Plug in to re-arm" for headsets that need it. An HMS update window makes update reboots planned. |
| C4 | OS updates: Meta may force security patches; no MDM can pin an older version. HMS allows a scheduled update window and deferral of up to 90 days. | Fleet firmware will drift upward; agent and capture host must be re-tested per firmware release. | Set an HMS update window and deferral. Keep one headset on the newest firmware as a canary. |
| C5 | Controller battery is not exposed to a plain Android app. | The agent can't report it. | The capture host reads it over ADB (`dumpsys OVRRemoteService`: each paired controller's side, battery and status) every 5 minutes and sends it to the server; the controller-low alert works from that. Unknown when ADB can't reach the headset or a controller isn't connected. The output format is not a public API: re-check per firmware. |
| C6 | Foreground-app detection needs usage access, granted manually per device. | One extra per-headset setup step. | Granted once over ADB during the USB step (`appops set … GET_USAGE_STATS allow`). S2 confirmed it works. |
| C7 | 40 concurrent video streams on Wi-Fi. | Measured 1–3 Mb/s per headset at 15 fps: about 60 Mb/s for 40 still screens, 120 Mb/s when everyone moves. | Video stays on the LAN. Plan for about 120 Mb/s into the instructor's dashboard. |
| C8 | Horizon OS blocks activity launches from background apps. | Launching from the agent works only because Horizon OS re-issues the blocked launch as a system launch (S2). A firmware update could remove that. | Re-test launching on every firmware. Fallback: launch through the capture host's ADB (`am start`). |
| C9 | A sleeping headset suspends the agent: no wake lock is held. A powered-off headset can't be woken remotely. | A sleeping headset stops sending heartbeats about 2 minutes after sleeping and reconnects 15–25 s after it is woken. | Headset states (Asleep, Powered off, Off or out of range) instead of a false "Offline" alert. Operating rule: sleep and dock headsets, don't power them off. Open decision: hold a wake lock while docked or in a session. |
| C10 | A normal app cannot read the headset's serial number. | The agent identifies itself as `aid-<ANDROID_ID>`. | The capture host reads the real serial over ADB and the server stores it with the device. |

## System architecture

Four components: a headset agent, an on-site capture host, a control server with the dashboard, and an SFU (LiveKit). Control traffic (telemetry, commands) goes agent → server over WebSocket; video goes headset → capture host → LiveKit → dashboard and never leaves the site network.

**Data flows**

- Agent → control server: telemetry, events and command acks over WebSocket
- Control server → agent: launch, stop, message, label and reboot-prompt commands
- Headset (ADB over Wi-Fi) → capture host: H.264 screen stream
- Capture host → LiveKit → dashboard: live video tracks, one per headset
- Capture host ↔ control server: which headsets ADB can reach, their real serials, which screens are wanted; hard stop and reboot requests
- Dashboard ↔ control server: REST and WebSocket
- Control server ↔ Postgres: users, devices, rooms, activities, sessions, events
- Meta HMS → headsets: enrollment, agent install, presets, OS update policy

The agent handles state and launching; the capture host handles pixels and anything that needs ADB; the control server ties devices to rooms and fans out commands; HMS stays the source of truth for enrollment and configuration.

**Hosting.** One on-site Linux box runs the control server, capture host, LiveKit and Postgres in Docker Compose (`deploy/` in the repository), with Caddy for HTTPS as an option. Recommended hardware: an 8-core mini PC (e.g. Ryzen 7 7700), 16 GB RAM, 500 GB NVMe, wired gigabit or 2.5 GbE, one or two USB ports for re-arming. Nothing needs to be in the cloud; if remote instructors are ever needed, only LiveKit and the control server need exposing.

**Stack (as built).**

| Component | Stack |
|------------|------------------------------------------------|
| Agent | Kotlin, Android foreground service, OkHttp WebSocket, kotlinx.serialization, Media3 (ExoPlayer) for video |
| Capture host | Node 22 + TypeScript wrapping `adb`; the scrcpy 4.1 server run on the headset over ADB; a Go publisher (LiveKit Go SDK) that forwards H.264 without re-encoding |
| SFU | LiveKit 1.13 (self-hosted, single node) |
| Control server | Node 22 + TypeScript, Fastify, WebSocket, zod; Postgres 18 (PGlite embedded for development and tests) |
| Dashboard | React 19 single-page app built with Vite, LiveKit client SDK; served by the control server |

## Headset agent

The agent is a single Kotlin APK running as a background reporter; the stock Horizon OS home and UI stay visible to participants. It never captures the screen; that is the capture host's job.

**Responsibilities**

- Register with the control server on first start using the enrolment secret built into the HMS-deployed build; store the per-device token it gets back (see Security).
- Keep one WebSocket open; reconnect with exponential backoff and jitter (1 s → 30 s cap).
- Send a heartbeat every 5 s and an immediate state message on any change.
- Execute launch, stop, message, label and reboot-prompt commands.
- Announce a shutdown (`shutting_down`) so the dashboard can show "Powered off" at once.
- Offer a small status activity in the app library (device label, connection state) so staff can identify a headset; it is not a home screen and participants need never open it.

**Lifecycle**

- `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED` start the foreground service; it keeps running underneath the stock home. S2: it starts on boot and after an update without anyone opening it, once it has been opened at least once (Android doesn't deliver boot broadcasts to a never-opened app; whether HMS-installed apps are affected is an open S2 check).
- No wake lock is held (C9). When the headset sleeps the agent sleeps too, and reconnects on wake.
- The service is restarted by Android after process death (`START_STICKY`).

**Telemetry (per heartbeat)**

| Field | Source | Notes |
|------------------------|------------------------------|------------------------------|
| `headsetBattery`, `charging` | BatteryManager | percent, boolean |
| `controllerBattery` L/R | not readable by the agent (C5) | sent as unknown; the capture host supplies it over ADB every 5 min |
| `wifiRssi` | WifiManager | dBm |
| `foregroundPackage` | UsageStatsManager (usage access granted once over ADB) | Horizon OS shell and system panels count as home |
| `activityId` | last launch command | null when idle |
| `proximity` | display on/off | "removed" after the display has been off for 20 s, "worn" when it comes back on |
| `serial`, `ip`, `firmware`, `agentVersion`, `usageAccess` | sent once in `hello` | serial falls back to `aid-<ANDROID_ID>` (C10) |

Unknown values are sent as null or left out.

**On-task logic.** A device is *on task* when a launch has been acknowledged and the foreground package is the launched one (for videos, the agent's own player; for web links, the browser). It becomes *off task* when the foreground changes to home or another app. A headset that has been taken off shows *Not worn* instead. Crash detection: if the launched app leaves the foreground within 5 s of the launch, the agent reports a `launch_failed` event (the ack itself stays within the 3 s window).

**Launching content**

| Type | Mechanism |
|------------|------------------------------------------------------|
| Native app | `getLaunchIntentForPackage(pkg)` with `FLAG_ACTIVITY_NEW_TASK`, using `QUERY_ALL_PACKAGES`. S2: about 260 ms from command to app, through the background-launch re-issue (C8). An app disabled by the HMS preset fails as if it did not exist, so the agent reports `not_installed`. |
| WebXR / URL | `ACTION_VIEW` intent targeting the Meta browser. |
| Video (2D) | Built-in Media3 player inside the agent; a file path or URL readable by the app. S2: files pushed by `adb` into the app's `Android/data` folder are not readable, so videos come through HMS "Files" (location still to confirm) or a URL. |
| Stop | The agent brings the Horizon OS home forward, but on Quest that leaves apps running (S2). The dashboard's Stop therefore also asks the capture host to `am force-stop` the launched app over ADB where it can reach the headset. |

Apps must already be installed by HMS. The agent reports `not_installed` when a launch names a missing package, so the dashboard can flag the device instead of silently doing nothing.

**Instructor messages** appear as a toast and a notification. How they look over an immersive app is still to be checked in a headset.

**Permissions:** INTERNET, ACCESS_NETWORK_STATE, ACCESS_WIFI_STATE, RECEIVE_BOOT_COMPLETED, FOREGROUND_SERVICE (special use), WAKE_LOCK, QUERY_ALL_PACKAGES, PACKAGE_USAGE_STATS (granted over ADB), POST_NOTIFICATIONS (granted over ADB; needed for messages). No runtime prompts in the headset.

## Backend server

The control server is a REST + WebSocket service over Postgres. It holds live device state in memory (last heartbeat wins), persists users, devices, rooms, activities and session history, fans commands out to devices, and serves the dashboard.

**Data model**

| Table | Key columns |
|------------|------------------------------------------------|
| devices | id, serial, label, hmsDeviceId (unused so far), adbSerial (real serial from the capture host), ip, agentVersion, firmware, tokenHash, previousTokenHash, tokenIssuedAt, enrolledAt, lastSeenAt |
| rooms | id, name, createdBy, createdAt |
| room_devices | roomId, deviceId |
| activities | id, type (app / url / video), label, packageName or url or videoPath, thumbnail |
| sessions | id, roomId, startedAt, endedAt, startedBy |
| session_events | id, sessionId, deviceId, type, payload (jsonb), at |
| alert_rules | id, metric, threshold, severity (defaults: headset battery below 20 %, controller battery below 15 %, offline after 30 s) |
| users | id, email, name, role (admin / instructor), passwordHash (scrypt), totpSecret, disabled, lastLoginAt |
| auth_sessions | tokenHash, userId, createdAt, lastUsedAt, ip, userAgent |
| schema_migrations | version, name, appliedAt |

Schema changes are numbered migrations, each applied once in its own transaction at startup.

**REST API** (all under `/api/v1`, JSON). Signed-in users use a session cookie or a bearer session token; the capture host uses its own service token. *Staff* means admins and instructors.

| Method | Path | Who | Purpose |
|------------|------------------------------|------------|------------------------------------------------|
| POST | /auth/login, /auth/logout | anyone / user | Sign in (email, password, then a TOTP code when set up) and out |
| GET | /auth/me | user | Who is signed in; whether two-step set-up is still required |
| POST | /auth/password, /auth/totp/setup, /auth/totp/enable, /auth/totp/disable | user | Own password and two-step sign-in |
| GET/POST, PATCH/DELETE | /users, /users/{id} | admin | Manage users: role, disable, new temporary password, reset two-step |
| GET | /devices | staff, service | Fleet list with live state merged in |
| PATCH/DELETE | /devices/{id} | admin | Rename label; remove a headset from the fleet |
| POST | /devices/{id}/rotate-token | admin | Replace the device token now (or at next connection) |
| POST | /devices/{id}/reboot | staff | Capture host runs `adb reboot`; in-headset prompt as fallback when ADB can't reach it |
| POST | /devices/{id}/adb | service | Capture host reports ADB reachability, real serial and whether the headset still answers on the network |
| GET/POST, PATCH/DELETE | /rooms, /rooms/{id} | staff | List, create, rename, set device membership, delete |
| POST | /rooms/{id}/launch | staff | Body {activityId, deviceIds?}; omitted deviceIds = whole room. Returns a per-device result summary after 5 s or on completion |
| POST | /rooms/{id}/stop | staff | Return selected or all devices to home; `hard` also force-stops the app over ADB |
| POST | /rooms/{id}/message | staff | Show a short text message in-headset |
| POST | /rooms/{id}/end-session | staff | Close the room's session (sessions start with the first launch) |
| GET, POST/DELETE | /activities, /activities/{id} | staff, admin | Catalogue of launchable content (admins edit it) |
| GET | /sessions?roomId= | staff | History with events |
| POST | /stream/watch | staff | The dashboard is showing these headsets (repeated every 10 s) |
| GET | /stream/token | staff | LiveKit subscribe-only token for the dashboard |
| GET | /stream/wanted | service | Headsets some dashboard is watching, for the capture host |

**WebSocket hub**

- `/ws/device` — one connection per headset, authenticated in its `hello` by device token (or the enrolment secret the first time). A device is offline after 30 s without a heartbeat.
- `/ws/dashboard` — one per browser tab, authenticated by the session cookie and accepted only from the server's own origin. The server pushes a full snapshot on connect, then deltas: device state changes, alerts, command results, device events, room and catalogue changes.
- Commands carry a commandId; the device must ack within 3 s or the server marks it as no reply and the dashboard shows it.

**Headset states.** When a headset stops sending heartbeats the server decides why, from what it last knew and what the capture host sees: *Powered off* (it announced a shutdown), *Asleep* (it had been taken off and still answers on the network), *Off or out of range* (it had been taken off and no longer answers), or *Offline* (it went quiet while being worn). Only *Offline* raises the offline alert.

**Alerting.** Rules evaluate on every heartbeat. An alert opens when a rule first matches and closes when it stops matching; both are pushed to dashboards and written to session events. Low battery re-fires only when the level drops a further 5 points.

## Realtime message schema

All WebSocket messages are JSON with a `type` field and an ISO-8601 `at` timestamp. Unknown types are ignored, so agent and server can be upgraded independently.

**Device → server**

| type | Fields | When |
|------------|------------------------------------------|------------------|
| hello | serial, agentVersion, firmware, ip, usageAccess, and deviceToken or (first time) enrolmentSecret | On connect |
| heartbeat | headsetBattery, charging, controllerBattery {l, r}, wifiRssi, foregroundPackage, activityId, proximity (each may be null) | Every 5 s |
| state | same fields as heartbeat | Immediately on any change |
| ack | commandId, status (ok / not_installed / launch_failed / error), detail | Within 3 s of a command |
| event | kind (launch_started / launch_failed / returned_home / removed / worn / low_memory / shutting_down), activityId, detail | As they happen |

**Server → device**

| type | Fields | Effect |
|------------|------------------------------|------------------------------|
| registered | deviceId, deviceToken, label | First registration: store the token |
| hello_ok | deviceId, label, deviceToken (only when rotating) | Accepted; store a new token if one is included (also sent mid-connection to rotate) |
| launch | commandId, activity {type, packageName / url / videoPath, label} | Start content |
| stop | commandId | Return to Horizon OS home |
| message | commandId, text, seconds | Show text in-headset |
| set_label | commandId, label | Update the label shown in the agent's status activity |
| reboot_prompt | commandId | Ask the participant to restart the headset |
| ping | — | Keepalive; agent replies with a heartbeat |

**Server → dashboard**

| type | Fields |
|------------------|------------------------------------|
| snapshot | devices[], rooms[], activities[], openAlerts[], limits {maxScreens} |
| device_state | deviceId, changed fields only |
| device_registered, device_updated, device_removed | device (or deviceId) |
| rooms, activities | the full list after a change |
| alert | alertId, deviceId, rule, metric, severity, open (boolean), value |
| command_result | commandId, results [{deviceId, status, detail}] |
| device_event | deviceId, kind |

Example launch:

```
{"type":"launch","commandId":"c_01J9","at":"2026-09-23T10:02:11Z",
 "activity":{"type":"app","packageName":"com.example.safetytraining","label":"Safety Module 2"}}
```

Example ack:

```
{"type":"ack","commandId":"c_01J9","status":"ok","at":"2026-09-23T10:02:12Z"}
```

## Screen streaming

Consent-free streaming is achieved by capturing over ADB from an on-site capture host rather than from an app on the headset. This is the same mechanism Meta Quest Developer Hub uses for casting, and it needs no in-headset consent once a headset has been authorised once over USB.

**Why not MediaProjection.** A non-privileged app must show Android's screen-capture consent dialog, and current Android versions require it per capture session. Only device-owner MDMs with Meta-granted privileges avoid it, and C1 rules that out. MediaProjection with a one-tap-per-boot consent stays the fallback if ADB capture is ever closed off.

**Why scrcpy instead of screenrecord.** S1 used `screenrecord`, which cannot cap the frame rate: the Quest sends 72 fps, and the S4 frame-rate test showed that a browser cannot decode 40 streams at 72 fps (2,880 frames a second). The scrcpy server (an open-source tool, run on the headset with `app_process` over the same consent-free ADB path) caps the frame rate and crops on the headset, and has no 180 s limit.

**Capture pipeline (per headset)**

- The capture host pushes the scrcpy server to the headset and runs it over ADB with the single-eye crop `crop=1548:884:258:662` (the centre of the left eye on a Quest 3) turned upright with `angle=21.6` (a Quest 3's raw per-eye images are rotated about 21.6 degrees, which the lenses undo), a keyframe every 2 s requested, raw H.264 over a forwarded socket, and the frame rate, size and bitrate of the stream's quality (below).
- The Go publisher splits the H.264 into frames, adds the stream headers to every keyframe (Android sends them only once, and LiveKit starts a new viewer only at a keyframe that has them), and publishes it to LiveKit as a track named after the device, without re-encoding.
- The dashboard subscribes to the tracks it is showing.

**Capture host details**

- Links each agent to its ADB connection by IP, and reads the real serial (C10).
- Checks headsets that have gone quiet: a refused connection means the headset is on the network but ADB is off; a timeout twice in a row means it is off or out of range.
- **Streams are on demand.** The dashboard tells the server which headsets it is showing every 10 s; the capture host streams only those (and only those it can reach), and stops a stream 30 s after nobody is watching. Idle headsets are not captured.
- One stream per headset, restarted 2 s after any failure.
- A headset nobody is wearing sends black frames; the tile shows them, which is fine.
- **Passthrough.** When a participant uses passthrough, the instructor sees the real room through their headset. Acceptable in the lab; note it for privacy (see Security).

**Measured**

- First real stream (Quest 3, S4): 960 × 548 single-eye view, steady 15 fps, no dropped frames, sharp; under about 0.5 s behind by eye (not instrumented). About 1 Mb/s when still and 2.6–3.1 Mb/s when moving; 1.5 Mb/s is a target, not a cap.
- 40 × 15 fps in one browser on one laptop, with footage matching the scrcpy output: 14–15 fps on every tile, no dropped frames, 50–70 Mb/s still and 110–130 Mb/s moving, 9–17 % CPU.
- Network sizing: plan for about 120 Mb/s into the instructor's dashboard; instructor laptop on wired or 5 GHz Wi-Fi.

**Quality follows the view.** The fewer screens an instructor is looking at, the bigger each one is, so each gets a higher frame rate and resolution. The dashboard asks for a quality per headset; the capture host restarts a stream with the new settings (about 2 s), straight away when the quality goes up and only after 15 s when it goes down, so scrolling doesn't restart streams.

| Quality | When | Frame rate | Size | Bitrate |
|------------|----------------------------------------|--------|------------------------|--------|
| full | one screen, or the full-size view | 72 fps (the Quest 3 display rate) | crop's own, 1548 × 884 | 10 Mb/s, keyframe every 1 s |
| large | 2–4 screens | 60 fps | 1280 wide | 5 Mb/s |
| medium | 5–12 screens | 30 fps | 960 wide | 3 Mb/s |
| grid | 13 or more | 15 fps | 960 wide | 1.5 Mb/s |

Several dashboards watching the same headset get the best quality any of them asks for.

**Bitrate mode.** The encoder runs in variable bitrate by default: it looked best on a Quest 3 at full quality. It bursts to about twice the target when the picture changes a lot (22 Mb/s on a 10 Mb/s target), and the browser can then drop frames and stutter for up to a second, until the next keyframe. Constant bitrate (`STREAM_BITRATE_MODE=cbr` on the capture host) holds the target, for predictable bandwidth with many headsets on one Wi-Fi network; it showed a burst of lost packets on the server when a black picture turned into a full one. Both measured on one Quest 3 only. The publisher paces large frames: it sends a frame's packets in a few groups spread over about 70 % of a frame interval (at most 20 ms) instead of one burst. On the Quest 3 at full quality that cut freezes from about 9 to about 2 a minute; what remains is a short stutter when a headset is put on (the first large frame after a black picture). Answering the browser's keyframe requests (scrcpy's control channel) would shorten that further; not built.

**Live-screen limit.** Rooms can hold any number of headsets. One dashboard plays at most a set number of live screens at once (`STREAM_MAX_SCREENS`, default 40, an admin setting on the server). It plays the tiles that are on screen, selected ones first; tiles beyond the limit show their status card. The number will be set from S4 on real classroom Wi-Fi.

**Headset prerequisites (one-time, per device)**

- Developer Mode enabled on the headset.
- Plug into the server once and accept the ADB authorisation prompt in-headset ("Always allow from this computer"). The authorisation is tied to the server's ADB key: moving the capture host to another machine means copying that key or authorising every headset again.
- After every reboot, plug the headset into the server's re-arm cable for about 10 s; the server turns Wi-Fi ADB back on (about 28 s after a reboot when left plugged in). Headsets charge on ordinary chargers; the server does not charge the fleet. Small re-arm nodes near the chargers are an option if reboots turn out to be frequent. Sleep and wake do not reset Wi-Fi ADB.

**No recording.** Video is live only. Nothing is written to disk, which keeps the privacy posture simple.

## Instructor dashboard

A single-page web app served by the control server; the Room view is where instructors spend a session, everything else is setup.

**Views**

| View | Contents |
|------------|------------------------------------------------------|
| Sign in | Email and password, then a code from an authenticator app when two-step sign-in is on. Admins set it up at their first sign-in |
| Rooms list | Saved rooms with device count; create, rename, delete |
| Room setup | Pick devices by label or search; save |
| Room (live) | Grid of device tiles (any number), activity picker, Launch to all / Stop all, Message, alert strip, result banner. Screens / Crop / Stats toggles and a frame-rate readout. Tiles grow to fill the view: one headset fills it, two share it, and so on down to the normal tile size, after which the grid scrolls. "Show selected only" narrows the grid to any chosen subset |
| Full-size view | One headset's screen as large as the window (or the whole screen) allows, at full quality |
| Headset panel | Telemetry and recent events for one headset, per-device Launch / Stop / Message / Restart |
| Fleet | All devices with state, battery, Wi-Fi, ADB ("Ready" / "Plug in to re-arm"), rooms, firmware, agent version, real serial and IP. Admins rename headsets, replace their tokens or remove them |
| Activities | Catalogue: app (package name), URL or video. Admins add and remove |
| Sessions | Past sessions with a timeline of launches, alerts and failures |
| Users | Admins only: add users (a temporary password is shown once), change roles, disable, reset passwords and two-step sign-in |
| Your account | Change password; set up or turn off two-step sign-in |

**Device tile (live)**

- Live video when the screen is streaming; otherwise a status card
- Label, headset battery, controller battery, Wi-Fi bars
- Status: On task, Off task, In app, Home, Not worn, Asleep, Powered off, Off or out of range, Offline, plus the last command's result (e.g. Not installed, Crashed, No reply)
- Click → headset panel; checkbox → include in a partial launch; corner button → full-size view

**Interactions**

- Launch to all: picks an activity, sends `/rooms/{id}/launch`, shows per-device progress for 5 s, then a summary such as "38 launched, 1 not installed, 1 offline".
- Partial launch: select tiles first, then launch; used for splitting a class across two activities.
- Message: short text to one or all devices, e.g. "2 minutes left".
- Stop: returns headsets home and force-stops the app where ADB can reach the headset.
- Screens: on by default; only tiles on screen stream, up to the live-screen limit.

**Alert strip.** Open alerts listed at the top of the Room view, newest first, each linking to its tile; closed alerts stay in the session log.

**Performance.** Capping capture at 15 fps on the headset keeps 40 tiles within a laptop's decode budget (measured above), so no simulcast layers are needed at these settings.

## Security and network

The biggest exposure is ADB over Wi-Fi: any host on the headset VLAN with an authorised key can control the device, so the headsets and the server must sit on a segregated network.

**Network layout**

| Segment | Members | Rules |
|------------|------------------|------------------------------------------|
| VR VLAN | Headsets, the on-site server | Headsets reach the server and the internet (HMS, app downloads). No client-to-client traffic (AP isolation). |
| Staff VLAN | Instructor laptops | Reach the server's dashboard (8080, or 443 with HTTPS) and LiveKit (7880 or 7443 for signalling; 7881 TCP and 7882 UDP for media). |

**Authentication (as built)**

- **Devices:** the agent build carries an enrolment secret used only for first registration. The server then issues a per-device token (only its hash is stored), kept in app-private storage. Tokens are replaced when older than 90 days, or on demand by an admin; the new token rides on `hello_ok`, and the old one keeps working until the agent connects with the new one. Removing a headset deletes its token; a headset whose agent is still installed signs up again, so remove it from HMS first.
- **Users:** email and password (scrypt), admin or instructor. Two-step sign-in (TOTP) is required for admins and optional for instructors; each code works once. A sign-in creates a server-side session sent as an HttpOnly, SameSite=Strict cookie; it ends after 12 hours unused or 7 days at most. Failed sign-ins are throttled per email and per address. Requests that use the cookie to change something, and the dashboard WebSocket, must come from the server's own origin. A command-line tool on the server is the way back in if every admin is locked out. SSO (OIDC) is planned.
- **Roles:** instructors run rooms (create rooms, launch, stop, message, restart headsets, watch screens). Admins also manage the activity catalogue, headsets and users.
- **Capture host:** a separate service token that only works for the capture host's own endpoints, used in both directions.
- **Dashboard ↔ LiveKit:** subscribe-only tokens, valid for 5 minutes, minted by the control server.

**ADB hardening**

- The server's ADB private key lives only on that machine, file permissions 600, in its own Docker volume.
- Headsets accept only that key (authorised once over USB). No other machine is authorised.
- The capture host listens only on the server itself; ADB traffic goes only to headsets on 5555.

**Transport.** TLS for the dashboard and LiveKit signalling through Caddy on the server (its own certificate authority, whose root certificate instructor laptops must trust, or a certificate from the organisation's CA). Headsets still connect with plain WebSocket until the agent supports `wss` with the server's root certificate built in; until then the VR VLAN must stay segregated. ADB is unencrypted by design and confined to the VR VLAN. WebRTC media is always encrypted.

**Privacy.** No video is stored. Screens show what the participant sees, including the real room when passthrough is on. No personal data about participants is collected; devices are identified by label and serial only. Dashboard users are staff accounts.

**Data retention.** Telemetry and session events are to be kept for 90 days, then purged nightly. Not built yet.

## Deployment via HMS

HMS handles enrollment, app installs and OS update policy; VR Fleet Rooms is one more app in the preset.

**One HMS preset for the fleet** (device presets are HMS's configuration unit)

- Per-device accounts (not shared device mode). Developer Mode is enabled per headset under that account; S1 confirmed this works on an HMS-enrolled headset.
- Wi-Fi profile for the VR VLAN
- Managed apps: the agent APK plus every launchable app; the same list on every headset so launch-to-all never hits `not_installed`. Each launchable app must also be enabled in the preset: S1 found an installed app (Open Brush) disabled by policy, which makes launches fail.
- Home: stock Horizon OS UI kept; no kiosk lockdown. Browser allowed (needed for WebXR).
- OS updates: a fixed window outside class times plus deferral, so update reboots (and re-arming) are planned; a canary headset on a second preset with updates enabled. HMS has no sleep or power-off setting.

**Agent releases.** Upload a new APK version to HMS; devices pick it up on their next check-in, and the agent restarts itself after the update. The agent reports agentVersion so the Fleet view shows rollout progress. Keep releases backwards-compatible with the message schema for at least one version.

**Enrollment path for a headset**

1. Factory reset a headset enrolled elsewhere, or unbox a new one.
2. Enroll in HMS through the standard flow (QR / admin center); the preset applies and the agent installs.
3. Enable Developer Mode, plug into the server once and accept the ADB authorisation; the server turns on Wi-Fi ADB. Grant usage access and notifications over ADB and open the agent once.
4. The agent registers with the control server; the headset appears in the Fleet view, unlabelled, with its real serial.
5. An admin sets a label in the dashboard; staff stick a matching physical label on the headset.
6. Add it to a room.

Step 3 is the only manual, per-device step beyond enrollment; budget about 3 minutes per headset. After any reboot, including OS updates, a headset must be plugged in to the re-arm cable once to restore Wi-Fi ADB; no prompt appears. The grants in step 3 are run by hand over ADB today; doing them automatically when a headset is first plugged in is still to build.

## Validation spikes

Four spikes decided whether this spec holds. S1 was the gate.

| # | Question | Pass condition | If it fails |
|------|------------------------|------------------------------|------------------------------|
| S1 | Can an HMS-enrolled Quest be captured over ADB with no in-headset interaction? | Developer Mode enables under HMS; ADB authorisation persists across reboots; Wi-Fi ADB survives reboot or can be restored without USB; usable H.264 at 720p/15 fps. | Partial: USB re-arm after reboot is tolerated. Full: MediaProjection with one consent tap per boot, or license streaming from an approved MDM. |
| S2 | Can HMS deploy our APK, and does a background service launch content reliably over the stock home? | Agent starts on boot and on wake, launches a native app, a WebXR URL and a video from a foreground service, and reads the foreground app after a one-time grant over ADB. | Launch through the capture host's ADB (`am start`) instead, with the agent kept for telemetry. |
| S3 | Does the agent survive Horizon OS power management? | Heartbeats continue through sleep/wake and through a 2-hour idle period on battery. | Accept up to 60 s reconnect after wake. |
| S4 | Does 40-stream load hold up? | 40 streams through the capture host and LiveKit: dashboard renders 40 tiles under 2 s latency, server CPU under 60 %. | Lower the frame rate or size for the grid; full quality only in the headset panel. |

- ☑ **S1** passed with one caveat (Wi-Fi ADB resets on reboot). 24 Sep 2026, Quest 3, HMS-enrolled with a per-device account.
- ☑ **S2** passed on a non-enrolled Quest 3, 5 Oct 2026. HMS deployment still to check.
- ☑ **S3** fallback met: no heartbeats while asleep, reconnect 15–25 s after wake. 5 Oct 2026.
- ◐ **S4** frame rate passed (40 × 15 fps); several real headsets on classroom Wi-Fi still to do.

**S1 results (24 Sep 2026, lab Quest 3, build 52345320040100520, Android 14)**

- Developer Mode on an HMS-enrolled headset (per-device account): pass.
- Screen capture with no in-headset consent prompt: pass, over USB and Wi-Fi.
- Latency: a few frames, smooth at 72 fps pacing.
- Rectangular single-eye view: pass, via a centred crop; slight lens curvature at the edges.
- Remote app launch over Wi-Fi: pass, about 0.4 s, with the foreground app readable for on-task status.
- USB authorisation and Developer Mode after a reboot: pass, with no prompt.
- Wi-Fi ADB after a reboot: fail; needs one USB connection.

**Re-arming (5 Oct 2026)**

- Plugged in through a reboot: Wi-Fi ADB back about 28 s after the reboot. Unplugged afterwards it stays up. Rebooted unplugged, it stays off until plugged in, then re-arms at once.
- A powered-off Quest doesn't turn on when plugged in and can't be turned on remotely; a sleeping one can be woken over ADB.
- Android's "Wireless debugging" is not a cable-free alternative (C3).

**S2 results (5 Oct 2026, Quest 3, build 52433670036000520, not HMS-enrolled)**

- Foreground app via usage access after one ADB grant: pass.
- Launch from the background service (app, WebXR URL, video): pass, about 260 ms, but only because Horizon OS re-issues the blocked launch (C8). Re-test on every firmware.
- Start on boot and after an app update: pass.
- "Home" doesn't close apps on Quest; stop needs a force-stop over ADB.
- After waking, the foreground is a system panel; system panels count as home.
- The agent can't read the serial (C10); files pushed into the app's data folder aren't readable.
- Not done (needs HMS): HMS installing the APK, boot start for a never-opened HMS-installed app, where HMS "Files" puts videos.

**S3 results (5 Oct 2026, Quest 3 on battery)**

| Phase | Result |
|------------------|------------------------------------|
| Awake and idle, 40 min | every heartbeat (longest gap 3.8 s); about 30 %/h battery |
| Asleep, 21 min | heartbeats for about 2 min, then silence; about 3 %/h |
| Woken | re-registered 15–25 s after the button press, without anyone opening the app |

The pass condition is not met through sleep (the CPU sleeps); the fallback (reconnect within 60 s of wake) is. Response: headset states, so sleeping headsets show as Asleep rather than Offline.

**S4 results so far (5 Oct 2026)**

- Frame rate: at 72 fps the browser was the limit (fine at 10 streams, unstable at 20, collapsed at 40). At 15 fps, 40 streams pass on one laptop (see Screen streaming, Measured).
- One real Quest 3 through the full pipeline: 15 fps, under about 0.5 s by eye, 1–3 Mb/s.
- Still to do: several real headsets at once on lab Wi-Fi (uplink, ADB load), and the standalone Chrome browser as well as the one tested.

## Phasing and open questions

Three phases.

| Phase | Scope | Status | Exit criterion |
|------------|------------------------------|------------------------|------------------------|
| 0 – Spikes | S1–S4 | S1–S3 done; S4 partly done | S1 passes or fallback chosen (met) |
| 1 – Pilot | Agent, control server, dashboard, logins, HMS preset; 5 headsets | Software built; on-site server and HMS preset to do | Three real sessions on the pilot devices |
| 2 – Streaming + fleet | Capture host, LiveKit, video tiles; all devices | Streaming built; migration to do | 40-device session with live view, under 2 s latency |
| 3 – Hardening | SSO, session reports, data retention, firmware canary process, agent `wss` | Some done early (logins, roles, token rotation, migrations) | ongoing |

**Open design questions**

- Wake lock while docked or in a session, or accept "Asleep" (C9).
- TLS certificate: the server's own certificate authority, or one from the organisation's CA.
- Instructors running sessions off-site or from another building would need LiveKit reachable beyond the LAN.
