# Security

## Reporting a vulnerability

Please don't report security problems in public issues. Use GitHub's private vulnerability reporting
instead: the **Security** tab of this repository, then **Report a vulnerability**. Include what you
found, how to reproduce it, and what an attacker could do with it.

You should get a reply within 14 days. Fixes are released as soon as they are ready, and you'll be
credited unless you prefer not to be.

## What VR Fleet Rooms is designed for

VR Fleet Rooms is designed to run on a **trusted local network**, such as a lab or classroom network
that only staff and the headsets use. Know these points before running it anywhere else.

### Traffic is not encrypted by default

The dashboard, the headsets' connection to the server, and the video streams use plain HTTP and
WebSocket unless you set up HTTPS. Anyone who can capture traffic on the network could read sign-ins
and session cookies, and take over a session.

- On any shared network (campus Wi-Fi, for example), use the HTTPS profile in
  [deploy/README.md](deploy/README.md) (Caddy).
- Headsets use an unencrypted WebSocket (`ws://`) for now. Encrypted connections from the agent
  (`wss://`) are planned.

### ADB over Wi-Fi

The capture host reaches each headset over ADB on port 5555. While it is switched on (until the
headset restarts):

- Only computers holding an **ADB key the headset has authorised** can use it. Anyone with that key
  has full control of the headset over the network. Keep the capture host's key (`adbkey`) private
  and on that machine only.
- Authorise headsets only from the capture host, and revoke old authorisations in the headset's
  developer settings when a capture host is replaced.

### Secrets

| Secret | What it protects | Where it lives |
|---|---|---|
| Enrolment secret | Lets a new headset join the fleet | Server settings and the agent build |
| Service token | Calls between the capture host and the server | Server and capture host settings |
| Database password | PostgreSQL | Server settings |
| LiveKit API key and secret | Issuing video access to dashboards | Server and LiveKit settings |
| ADB key | Full control of authorised headsets | The capture host only |

In development these are generated into `server/data/dev-secrets.json` and `.env`, both gitignored.
For a real deployment, generate new ones (`deploy/setup.sh` does this) and never commit them.

### Sign-in

- Passwords are stored with scrypt; sessions are HttpOnly, SameSite=Strict cookies, with only a hash
  stored on the server.
- Admins must use two-step sign-in (an authenticator app). Repeated failed sign-ins are slowed down.
- Requests that change things through a session cookie are refused from other origins.
- Each headset has its own token, replaced automatically every 90 days, and an admin can remove a
  headset at any time.

## Supported versions

This is pilot software. Only the latest version on the `main` branch gets security fixes.
