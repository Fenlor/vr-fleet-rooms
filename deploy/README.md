# Lab box

One Linux machine on the VR network runs the whole system in Docker Compose: control server (with
the dashboard), capture host, LiveKit and Postgres, plus Caddy for HTTPS if wanted (docs/design.md: Hosting).
Nothing needs the cloud.

Not yet tried on real hardware: the files here are written but have only been checked for syntax
(the development laptop has no Docker). Expect small fixes on the first run.

## Hardware

What the box does is light: the headsets encode their own video, so the box only relays it. The
40-headset test on the development laptop (40 x 15 fps through LiveKit) used 9-17 % CPU and
50-130 Mb/s.

| Part | Recommendation | Why |
| --- | --- | --- |
| CPU | 8 cores (e.g. Ryzen 7 / Core i7 mini PC) | 40 publishers + LiveKit + server, with headroom |
| RAM | 16 GB (32 GB if cheap) | Postgres, LiveKit, 40 capture processes |
| Disk | 512 GB NVMe | OS, images, database, logs |
| Network | Wired gigabit (2.5 GbE is nice) to the VR network | ~60-130 Mb/s in and the same out per dashboard |
| USB | 1-2 ports, or a small powered USB hub | Re-arming Wi-Fi ADB after a headset reboots (plug in briefly); it does not charge the fleet |

A mini PC is enough. Avoid low-power 4-core chips (N100 class) for 40 headsets.

## Install

1. **Ubuntu Server 24.04 LTS**, with OpenSSH. Give the box a fixed address on the VR network
   (DHCP reservation or static IP) and, ideally, a DNS name.
2. Get the repository onto the box:
   `git clone https://github.com/Fenlor/vr-fleet-rooms.git && cd vr-fleet-rooms`
3. `sudo ./deploy/setup.sh <box LAN IP> [staff subnet]`: installs Docker, sets the firewall and
   creates `deploy/.env` with new secrets. Log out and in again (docker group).
4. Edit `deploy/.env`:
   - `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD` for the first admin.
   - `ENROLMENT_SECRET`: the value the agent on the headsets was built with
     (`vrfleet.enrolmentSecret` in `agent/local.properties`), or build a new agent with the new one.
5. **ADB key.** Headsets only trust the computer that authorised them over USB. Either copy the
   current capture host's key in (no re-authorising), or plug every headset in once and accept the
   prompt. To copy it from the Windows laptop (`%USERPROFILE%\.android\adbkey` and `adbkey.pub`):
   ```bash
   docker volume create vrfleet_adb-keys
   docker run --rm -v vrfleet_adb-keys:/k -v "$PWD":/src alpine \
     sh -c 'cp /src/adbkey /src/adbkey.pub /k/ && chmod 600 /k/adbkey'
   rm adbkey adbkey.pub
   ```
   Afterwards the key should exist only on the box (docs/design.md: Security and network).
6. Start: `cd deploy && docker compose up -d --build`. Check: `docker compose ps`,
   `docker compose logs -f server`.
7. Browse to `http://<box>:8080`, sign in as the first admin, set up two-step sign-in, change the
   password (top bar, your name), add instructors under Users. Remove the `INITIAL_ADMIN_*` lines.
8. Point the agents at the box: build the agent with `vrfleet.serverUrl=ws://<box>:8080/ws/device`
   and push it through HMS. Headsets enrolled with another server sign up again automatically with
   the enrolment secret. Each headset still needs its one-time USB step (ADB authorisation, usage
   access, ADB over Wi-Fi); `setup_headsets.py` does it, skipping the install when HMS already
   installed the agent (`--server-url ws://<box>:8080/ws/device`).

## HTTPS

`docker compose --profile tls up -d` adds Caddy with its own certificate authority. Set
`VRFLEET_HOSTNAME`, `COOKIE_SECURE=1`, `TRUST_PROXY=127.0.0.1` and
`LIVEKIT_PUBLIC_URL=wss://<hostname>:7443` in `deploy/.env` first. Then:

- Instructor laptops must trust Caddy's root certificate:
  `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt vrfleet-root.crt`, then
  install it as a trusted root (IT can push it to managed laptops). A certificate from the
  organisation's own CA for the box's DNS name avoids this (see `Caddyfile`).
- Headsets still connect with plain `ws://` on 8080: the agent doesn't do `wss` yet (it needs the
  root certificate built in). Until then the VR network must stay segregated, as
  [docs/design.md](../docs/design.md) already requires for ADB.

## Day to day

| Task | Command (in `deploy/`) |
| --- | --- |
| Status | `docker compose ps` |
| Logs | `docker compose logs -f server` (or `capture`, `livekit`) |
| Update | `git pull && docker compose up -d --build` (database migrations run on start) |
| Users from the shell | `docker compose exec server npm run users -- list` (also `add`, `password`, `reset-totp`, `disable`, `enable`) |
| Back up the database | `docker compose exec db pg_dump -U vrfleet vrfleet > vrfleet-$(date +%F).sql` |
| Stop | `docker compose down` (data stays in the volumes) |

Locked out (every admin lost their phone): `docker compose exec server npm run users -- reset-totp <email>`.
