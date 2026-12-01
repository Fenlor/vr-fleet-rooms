#!/usr/bin/env bash
# Checks the lab box: settings, containers, control server and service token, ADB, LiveKit.
# Run it after setup, after an update, or when something looks wrong. Prints no secrets.
#   ./deploy/check.sh
set -uo pipefail
cd "$(dirname "$0")"

fails=0
ok()   { echo "  ok    $*"; }
warn() { echo "  warn  $*"; }
bad()  { echo "  FAIL  $*"; fails=$((fails + 1)); }
get()  { sed -n "s/^$1=//p" .env | tail -n 1; }
hash() { printf '%s' "$1" | sha256sum | cut -c1-16; }

echo "== settings (deploy/.env)"
if [ ! -f .env ]; then
  bad "no deploy/.env: run sudo ./deploy/setup.sh <LAN_IP>"
  exit 1
fi
for k in LAN_IP POSTGRES_PASSWORD SERVICE_TOKEN ENROLMENT_SECRET LIVEKIT_API_KEY LIVEKIT_API_SECRET LIVEKIT_PUBLIC_URL; do
  v="$(get "$k")"
  if [ -z "$v" ]; then bad "$k is empty"
  elif [[ "$v" == *'$'* ]]; then bad "$k contains '\$' (Compose reads it as a variable): make a new one"
  else ok "$k set"
  fi
done
lan="$(get LAN_IP)"
if [ -n "$lan" ]; then
  if ip -o -f inet addr show | grep -q " $lan/"; then ok "LAN_IP $lan is one of this box's addresses"
  else bad "LAN_IP $lan isn't an address of this box. Moved to another network? sudo ./network.sh <new address> (ip -br addr lists them)"
  fi
fi
[ -f ../.env ] && warn "there is also a .env at the top of the repository: the lab stack reads only deploy/.env"
[ -n "$(get INITIAL_ADMIN_PASSWORD)" ] && warn "INITIAL_ADMIN_PASSWORD is still in deploy/.env: remove it once the first admin can sign in"

echo "== containers"
for s in db server capture livekit; do
  state="$(docker compose ps --format '{{.State}} {{.Health}}' "$s" 2>/dev/null | head -n 1)"
  case "$state" in
    "running healthy"|"running ") ok "$s running" ;;
    running*) warn "$s $state" ;;
    "") bad "$s not running: docker compose up -d" ;;
    *) bad "$s $state: docker compose logs $s" ;;
  esac
done

echo "== control server"
if curl -fsS -m 5 http://127.0.0.1:8080/health >/dev/null 2>&1; then
  ok "answers on http://127.0.0.1:8080"
else
  bad "no answer on http://127.0.0.1:8080/health: docker compose logs server"
fi
token="$(get SERVICE_TOKEN)"
if [ -n "$token" ]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 5 -H @<(printf 'authorization: Bearer %s\n' "$token") \
    http://127.0.0.1:8080/api/v1/devices)"
  case "$code" in
    200) ok "accepts SERVICE_TOKEN from deploy/.env" ;;
    401|403) bad "rejects SERVICE_TOKEN from deploy/.env (HTTP $code): the server was started with other settings; docker compose up -d" ;;
    *) bad "devices list answered HTTP $code" ;;
  esac
fi
# The running containers must have what deploy/.env says (they keep old values until recreated).
for pair in server:SERVICE_TOKEN server:ENROLMENT_SECRET capture:SERVICE_TOKEN capture:ENROLMENT_SECRET; do
  svc="${pair%%:*}" key="${pair#*:}"
  running="$(docker compose exec -T "$svc" printenv "$key" 2>/dev/null)"
  if [ -z "$running" ]; then warn "$svc has no $key (older image or not running): docker compose up -d --build"
  elif [ "$(hash "$running")" != "$(hash "$(get "$key")")" ]; then bad "$svc runs with a different $key from deploy/.env: docker compose up -d"
  else ok "$svc has the $key from deploy/.env"
  fi
done

echo "== ADB (capture container)"
for pid in $(pgrep -x adb || true); do
  grep -q docker "/proc/$pid/cgroup" 2>/dev/null ||
    bad "an adb server runs on the box itself (pid $pid): it takes the capture host's port with another key. adb kill-server"
done
if docker compose exec -T capture test -s /root/.android/adbkey 2>/dev/null; then
  ok "ADB key present (vrfleet_adb-keys volume)"
else
  warn "no ADB key yet: adb makes one on first use, and every headset must accept it once over USB"
fi
devices="$(docker compose exec -T capture adb devices 2>/dev/null | tail -n +2 | grep -v '^\s*$' || true)"
n_ok="$(grep -c $'\tdevice$' <<<"$devices" || true)"
n_unauth="$(grep -c $'\tunauthorized$' <<<"$devices" || true)"
ok "$n_ok headset link(s) up"
[ "${n_unauth:-0}" -gt 0 ] && warn "$n_unauth headset(s) unauthorized: put each on and accept 'Allow USB debugging' (tick 'Always allow')"

echo "== network"
if [ "$(id -u)" = 0 ] && command -v ufw >/dev/null; then
  . ./lib.sh
  fw="$(ufw status 2>/dev/null || true)"
  if ! grep -q "^Status: active" <<<"$fw"; then
    warn "the firewall (ufw) is off"
  elif [ -n "$lan" ]; then
    net="$(vr_subnet "$lan")"
    if grep -E "^8080/tcp +ALLOW( IN)? +" <<<"$fw" | grep -qF "$net"; then ok "firewall lets $net in"
    else bad "the firewall doesn't let $net in (headsets and dashboards are blocked): sudo ./network.sh $lan"
    fi
  fi
else
  echo "  (run with sudo to check the firewall)"
fi
if command -v nmcli >/dev/null && nmcli -t -f NAME connection show --active 2>/dev/null | grep -qx vrfleet-hotspot; then
  hs="$(nmcli -g ipv4.addresses connection show vrfleet-hotspot 2>/dev/null | sed 's/[,/].*//' | head -n 1)"
  ok "hotspot vrfleet-hotspot is on, at $hs"
  [ "$lan" = "$hs" ] || warn "the hotspot is on but LAN_IP is $lan (headsets on the hotspot won't find the box): sudo ./network.sh hotspot"
fi

echo "== LiveKit"
if curl -fsS -m 5 http://127.0.0.1:7880 >/dev/null 2>&1; then ok "answers on :7880"
else bad "no answer on http://127.0.0.1:7880: docker compose logs livekit"
fi

echo
if [ "$fails" -eq 0 ]; then echo "all good"; else echo "$fails problem(s)"; fi
exit $((fails > 0))
