# Lab box

One Linux machine on the VR network runs the whole system in Docker Compose: control server (with
the dashboard), capture host, LiveKit and Postgres, plus Caddy for HTTPS if wanted (docs/design.md: Hosting).
Nothing needs the cloud. For a Windows PC instead (no Docker), see [windows/README.md](windows/README.md).

How far this has been tried: the images build, and the whole stack has run under Docker Desktop
with `check.sh`, `headsets.sh` (dry run) and `network.sh` against it. Not yet tried there: real
headsets over the box's USB and Wi-Fi, and the firewall. `hotspot.sh` has only run against
stand-ins for NetworkManager. Expect small fixes on a first real run.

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
   - `ENROLMENT_SECRET`: headsets use it once to sign up. `deploy/headsets.sh` (step 8) hands it to
     every headset it sets up, so the generated one is fine for a new deployment. Put the old value
     here only for headsets you won't run through `headsets.sh`, such as an agent pushed through HMS
     with the secret built in (`vrfleet.enrolmentSecret` in `agent/local.properties`).

   The stack reads only `deploy/.env`. A `.env` at the top of the repository is for development
   (see "Moving from a development install" below).
5. **ADB key.** Headsets only trust the ADB key that authorised them over USB. On the box that key
   lives in the Docker volume `vrfleet_adb-keys`, which is the capture container's `~/.android`. It
   is not the `~/.android` of your user on the box, and `adb` doesn't need installing on the box:
   it comes inside the capture image. Pick one:
   - **New deployment:** do nothing. The capture container makes a key on first start, and each
     headset accepts it once in step 8.
   - **Keep headsets already authorised by another computer:** copy that computer's key in before
     the first start, so they don't need accepting again. From Windows it's
     `%USERPROFILE%\.android\adbkey` and `adbkey.pub`; copy both into the current folder on the box,
     then:
     ```bash
     docker volume create vrfleet_adb-keys
     docker run --rm -v vrfleet_adb-keys:/k -v "$PWD":/src alpine \
       sh -c 'cp /src/adbkey /src/adbkey.pub /k/ && chmod 600 /k/adbkey'
     rm adbkey adbkey.pub
     ```
     Afterwards the key should exist only on the box (docs/design.md: Security and network).

   Don't run `adb` on the box itself. The capture container uses the host's network, so a second
   ADB server would take the same port (5037) and answer with a different key: headsets then show
   as `unauthorized` and no prompt appears. `adb kill-server` stops one.
6. Start: `cd deploy && docker compose up -d --build`, then `./check.sh`. It checks the settings,
   the containers, that the server accepts the service token, the ADB key and LiveKit, and prints
   no secrets. Logs: `docker compose logs -f server`.
7. Browse to `http://<box>:8080`, sign in as the first admin, set up two-step sign-in, change the
   password (top bar, your name), add instructors under Users. Remove the `INITIAL_ADMIN_*` lines.
8. **Headsets.** Each one needs a one-time USB step: ADB authorisation, the agent, usage access, its
   server address and ADB over Wi-Fi. Build the agent (agent/README.md; any build will do, since the
   server address and enrolment secret are set here) and copy the APK to the box. Then:
   ```bash
   ./headsets.sh --apk ~/app-debug.apk        # in deploy/
   ```
   and plug the headsets into the box one at a time. Put each on when it's first plugged in and
   accept "Allow USB debugging" (tick "Always allow"). It runs `setup_headsets.py` inside the capture
   container, with that container's ADB server and key, the server's secrets from `deploy/.env`
   and `ws://<LAN_IP>:8080/ws/device`. It waits until each headset shows up online. The APK is
   kept, so next time `./headsets.sh` is enough. If HMS already installed the agent, the
   install is skipped. `--dry-run` reads the headsets and changes nothing. If nothing happens when a headset is
   plugged in, see Headset setup troubleshooting below.

   Headsets set up for another server sign up again by themselves once they get this server's
   address and enrolment secret; remove their old entries in the dashboard.

## Headset setup troubleshooting

`./headsets.sh` prints nothing until adb lists a headset, so most problems look like "I plugged it in
and nothing happened". Work down this list. Two commands show what is going on:

```bash
lsusb | grep 2833                              # on the box: does the kernel see a Meta headset?
docker compose exec capture adb devices -l     # in deploy/: what does adb inside the container see?
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `lsusb` shows no `2833` device | Charge-only cable, bad port or hub, headset off or asleep | Use a data cable (the one that came with the headset), try another port without a hub, put the headset on to wake it |
| `lsusb` shows it, the headset never asks "Allow USB debugging" | Developer Mode is off for that headset | In the Meta Horizon phone app: Menu, Devices, the headset, Headset settings, Developer Mode on (needs a Meta developer account). Reboot the headset, replug |
| `lsusb` shows it, `adb devices -l` is empty | adb in Docker misses hot-plugged devices (no udev events in the container) | The script now restarts adb itself after 6 s. By hand: `docker compose exec capture adb kill-server`, then `adb devices -l` again. If that is the fix every time, plug the headset in before starting `headsets.sh` |
| Script says `unauthorized` | Prompt not accepted, or the headset trusts another ADB key | Put the headset on, accept "Allow USB debugging", tick "Always allow". If no prompt comes: headset Settings, System, Developer, Revoke USB debugging authorisations, then replug |
| `unauthorized` even after accepting | An adb server on the box itself is answering with its own key (it shares the port, host networking) | `adb kill-server` on the box, and `sudo apt remove adb` if it isn't needed. `headsets.sh` refuses to start when it finds one |
| `offline` | Stale connection or the headset is asleep | Unplug, put the headset on, replug. `docker compose exec capture adb kill-server` |
| `no permissions` | Container can't open the USB device | Check `docker compose exec capture ls -l /dev/bus/usb/*/`. Recreate the container (`docker compose up -d --force-recreate capture`) so the USB mount and cgroup rule apply. As a last resort add `privileged: true` to `capture` |
| "the capture container isn't running" | Stack not started | `cd deploy && docker compose up -d`, then `./check.sh` |
| "no deploy/.env" | Setup not run | `sudo ./deploy/setup.sh <LAN_IP>` |
| "an adb server is running on the box itself" | A host adb process | `adb kill-server` on the box |
| "skipped, has an agent under another app id" | An older build of the agent is installed | Rerun with `--remove-old`; remove the old entry in the dashboard afterwards |
| "agent not installed and no APK" | First run without an APK | `./headsets.sh --apk ~/app-debug.apk` |
| "can't check the server" or "rejects the service token" | Server down, or `deploy/.env` secrets differ from the running server's | `./check.sh`, `docker compose logs server`; recreate the containers after editing `.env` |
| "not online on the server after 30 s" | Headset can't reach `ws://<LAN_IP>:8080/ws/device` (wrong Wi-Fi, wrong `LAN_IP`, firewall), or a prompt is open in the headset | Join the headset to the VR network's Wi-Fi, check `LAN_IP` in `.env`, `sudo ufw status` (allow 8080), close any dialog in the headset, replug |
| "WARNING Wi-Fi ADB not on yet" | `adb tcpip` didn't take | Leave the script running: `dock_rearm.py` keeps trying. Check the headset and box are on the same network |
| A headset is skipped on a second run | Each headset is handled once per plug-in | Unplug and replug it |
| `sudo` needed for docker | User not in the `docker` group | Run with `sudo`, or `sudo usermod -aG docker $USER` and log in again |

If none of this explains it, send the output of `lsusb | grep 2833`, `docker compose exec capture adb devices -l`
and `docker compose logs --tail 50 capture`.

## Moving the box

The box's address is in four places, and all of them must change when it joins another network:
`LAN_IP` and `LIVEKIT_PUBLIC_URL` in `deploy/.env` (LiveKit tells dashboards where to fetch video),
the firewall (open only to the box's own subnet), the server address each headset stores, and the
headsets' Wi-Fi addresses that the re-arm loop remembers. Until they change, headsets don't connect
and dashboards show no video.

**Best: take the network with you,** so the address never changes. Set it up once, before the
first move, and the box works the same anywhere. Nothing needs the internet.

- **A travel router** (any small Wi-Fi 6 router) plugged into the box's Ethernet port, with the box
  on a fixed address (a DHCP reservation in the router). It has more range and capacity than the
  box's own Wi-Fi, and 5 GHz. Turn off "client isolation" or "AP isolation" if it has it.
- **The box's own Wi-Fi as a hotspot:** `sudo ./deploy/hotspot.sh check`, then
  `sudo ./deploy/hotspot.sh on <name> [address]`. The box takes the address you give
  (`192.168.50.1`, say; `10.42.0.1` if you leave it out) and hands out addresses on that subnet
  itself. `sudo ./deploy/hotspot.sh address` shows it later. It needs NetworkManager managing the Wi-Fi card. Ubuntu Desktop has that; Ubuntu Server
  usually doesn't, and changing how the box's networking is set up can cut off SSH, so do it with
  a screen and keyboard attached, well before an event. Many built-in cards can only host on
  2.4 GHz (the script tries 5 GHz first), which is crowded at events, and the one radio carries the
  headsets' video in and the dashboards' video out: fine for a few headsets and one or two
  dashboards, not for a full fleet.

Then, once:

1. `sudo ./deploy/network.sh <the box's new address>` (`sudo ./deploy/network.sh hotspot` for the
   hotspot: it looks the address up). It updates
   `deploy/.env`, opens the firewall to the new subnet instead of the old one, makes the re-arm loop
   forget the old headset addresses, recreates the containers and runs `check.sh`.
2. Join each headset to the new Wi-Fi network. Headsets managed through HMS may only join networks
   HMS pushes to them: check that before the day.
3. Plug each headset in and run `./headsets.sh`: it gives the agent the new server address and turns
   ADB over Wi-Fi back on.
4. Dashboards (laptops, phones) join the same network and open `http://<new address>:8080`. Phones
   may warn that the network has no internet and switch to mobile data: tell them to stay connected.

Two-step sign-in codes don't need the internet, only the box's clock and the phone's, which keep
time for days. `AUTH=off` in `deploy/.env` (then `docker compose up -d`) turns sign-in off for a
closed demo network.

When the box is on someone else's network instead, run step 1 with its address there, and steps 2
to 4 again. Ask for a fixed address (DHCP reservation), and check the network lets devices reach
each other (no client isolation).

## Moving from a development install

A computer set up as in the top-level README's quick start (no Docker, often Windows) keeps its
settings in the top-level `.env`, its secrets in `server/data/dev-secrets.json`, its ADB key in the
user's `.android` folder (`%USERPROFILE%\.android` on Windows), and its database in
`server/data/pglite` (embedded) or a local Postgres. The stack here reads none of these. To move to a
lab box:

1. On the old computer, stop the server, capture host and LiveKit, so only one server is on the
   network.
2. **ADB key:** copy the old computer's `adbkey` and `adbkey.pub` to the box and into the volume as
   in step 5, before the first start. The headsets then stay authorised.
3. **Enrolment secret:** set `ENROLMENT_SECRET` in `deploy/.env` to `enrolmentSecret` from the old
   computer's `server/data/dev-secrets.json`. That's the secret the headsets already hold, so they
   can sign up to the new server by themselves. (Or keep the new one and run every headset through
   `headsets.sh`, which hands it over.)
4. **Server address:** the headsets point at `ws://<old computer>:8080/ws/device`. Either give the
   box the old computer's address, and they find it without any change, or run each through
   `headsets.sh`.
5. **What isn't carried over:** the database (make the rooms again; headsets show up by themselves
   once they connect) and `AUTH=off`. The box always has sign-in: the first admin comes from
   `INITIAL_ADMIN_*` in step 4.

Nothing else from the top-level `.env` is needed: `deploy/.env` has its own LiveKit and database
settings.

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
| Status | `docker compose ps`, or `./check.sh` for everything |
| Logs | `docker compose logs -f server` (or `capture`, `livekit`) |
| Moved to another network | `sudo ./network.sh <new address>`, then each headset through `./headsets.sh` (Moving the box) |
| Set up headsets | `./headsets.sh` (results in the capture container's `/data/headset-setup.json`) |
| Headsets ADB sees | `docker compose exec capture adb devices -l` |
| Update | `git pull && docker compose up -d --build` (database migrations run on start) |
| Users from the shell | `docker compose exec server npm run users -- list` (also `add`, `password`, `reset-totp`, `disable`, `enable`) |
| Back up the database | `docker compose exec db pg_dump -U vrfleet vrfleet > vrfleet-$(date +%F).sql` |
| Stop | `docker compose down` (data stays in the volumes) |

Locked out (every admin lost their phone): `docker compose exec server npm run users -- reset-totp <email>`.
