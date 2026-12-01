#!/usr/bin/env bash
# Moves the lab box to another network. Run it once the box has its address on the new network
# (or its own hotspot: deploy/hotspot.sh), from anywhere:
#   sudo ./deploy/network.sh <LAN_IP> [STAFF_SUBNET]
#   sudo ./deploy/network.sh hotspot      the address of the box's own hotspot (hotspot.sh)
# e.g. sudo ./deploy/network.sh 192.168.1.20
#
# It sets LAN_IP (and LIVEKIT_PUBLIC_URL) in deploy/.env, opens the firewall to the new subnet
# instead of the old one, forgets the headsets' old Wi-Fi addresses, recreates the containers and
# runs check.sh. Needs no internet. The headsets then need the new address, once each: join them
# to the network and run ./headsets.sh with each plugged in (deploy/README.md: Moving the box).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/lib.sh"
cd "$HERE"

NEW="${1:-}"
STAFF_SUBNET="${2:-}"
if [ "$NEW" = "hotspot" ]; then
  NEW="$(nmcli -g ipv4.addresses connection show vrfleet-hotspot 2>/dev/null | sed 's/[,/].*//' | head -n 1 || true)"
  [ -n "$NEW" ] || { echo "no hotspot: sudo ./deploy/hotspot.sh on <name> [address]" >&2; exit 1; }
  echo "the hotspot's address: $NEW"
fi
if [ -z "$NEW" ]; then
  echo "usage: sudo ./deploy/network.sh <LAN_IP> [STAFF_SUBNET] | hotspot. This box's addresses:" >&2
  ip -o -f inet addr show | awk '$2 != "lo" { print "  " $2 "  " $4 }' >&2
  exit 1
fi
if [ "$(id -u)" != 0 ]; then echo "run with sudo" >&2; exit 1; fi
[ -f .env ] || { echo "no deploy/.env: run setup.sh first" >&2; exit 1; }
if ! ip -o -f inet addr show | awk '{ split($4, a, "/"); print a[1] }' | grep -qx "$NEW"; then
  echo "$NEW isn't an address of this box. Join the new network (or start the hotspot) first. Its addresses:" >&2
  ip -o -f inet addr show | awk '$2 != "lo" { print "  " $2 "  " $4 }' >&2
  exit 1
fi

get() { sed -n "s/^$1=//p" .env | tail -n 1; }
OLD="$(get LAN_IP)"
echo "== deploy/.env"
vr_set_env .env LAN_IP "$NEW"
echo "  LAN_IP: ${OLD:-unset} -> $NEW"
url="$(get LIVEKIT_PUBLIC_URL)"
if [ -z "$url" ] || [ "$url" = "ws://$OLD:7880" ] || [[ "$url" =~ ^ws://[0-9.]+:7880$ ]]; then
  vr_set_env .env LIVEKIT_PUBLIC_URL "ws://$NEW:7880"
  echo "  LIVEKIT_PUBLIC_URL: ws://$NEW:7880"
else
  echo "  LIVEKIT_PUBLIC_URL is $url: left as it is. Check that name points at $NEW on this network."
fi
host="$(get VRFLEET_HOSTNAME)"
if [ -n "$host" ] && [ "$host" = "$OLD" ]; then
  vr_set_env .env VRFLEET_HOSTNAME "$NEW"
  echo "  VRFLEET_HOSTNAME: $NEW (browsers must trust Caddy's certificate for it again)"
fi

echo "== firewall"
vr_firewall "$NEW" "$STAFF_SUBNET"

echo "== containers"
# The capture host stops first, so the re-arm loop forgets the old addresses (it rewrites
# armed.json from memory while it runs); its image clears the file without needing the internet.
docker compose stop capture
docker compose run --rm --no-deps --entrypoint rm capture -f /data/armed.json
echo "  forgot the headsets' old Wi-Fi addresses (each is re-armed when it's next plugged in)"
docker compose up -d
echo "  waiting for the control server..."
for _ in $(seq 1 30); do
  curl -fsS -m 2 http://127.0.0.1:8080/health >/dev/null 2>&1 && break
  sleep 2
done

echo
"$HERE/check.sh" || true
echo
echo "Next, for each headset: join it to this network's Wi-Fi, then plug it in and run"
echo "  ./headsets.sh"
echo "which gives it ws://$NEW:8080/ws/device. Dashboards: http://$NEW:8080 (on this network)."
