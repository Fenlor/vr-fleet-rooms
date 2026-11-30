#!/usr/bin/env bash
# First-time headset setup on the lab box. Runs setup_headsets.py inside the capture container,
# so it uses the capture host's ADB server and key: the key the headsets must trust for the
# capture host to reach them later. Secrets come from deploy/.env (through the container).
#
#   ./deploy/headsets.sh --apk path/to/app-debug.apk     # first time: copies the APK into the container
#   ./deploy/headsets.sh                                 # later: the APK copied last time is kept
#   ./deploy/headsets.sh --dry-run                       # read the headsets, change nothing
#
# Other options go to setup_headsets.py (--reinstall, --remove-old, --reset-wm-size, ...).
# Plug headsets into the box one at a time; Ctrl+C prints a summary.
set -euo pipefail

apk=""
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --apk) apk="${2:?--apk needs a path}"; shift 2 ;;
    --apk=*) apk="${1#--apk=}"; shift ;;
    *) args+=("$1"); shift ;;
  esac
done
if [ -n "$apk" ]; then
  [ -f "$apk" ] || { echo "no APK at $apk" >&2; exit 1; }
  apk="$(cd "$(dirname "$apk")" && pwd)/$(basename "$apk")"
fi

cd "$(dirname "$0")"
[ -f .env ] || { echo "no deploy/.env: run sudo ./deploy/setup.sh <LAN_IP> first" >&2; exit 1; }
LAN_IP="$(sed -n 's/^LAN_IP=//p' .env | tail -n 1)"

if ! docker compose ps --status running --services 2>/dev/null | grep -qx capture; then
  echo "the capture container isn't running: cd deploy && docker compose up -d" >&2
  exit 1
fi

# An adb server on the box itself would sit on the same port as the container's (host networking)
# and answer with its own key, so headsets show as "unauthorized".
for pid in $(pgrep -x adb || true); do
  if ! grep -q docker "/proc/$pid/cgroup" 2>/dev/null; then
    echo "an adb server is running on the box itself (pid $pid). Stop it first: adb kill-server" >&2
    exit 1
  fi
done

if [ -n "$apk" ]; then
  echo "copying $apk into the capture container"
  docker compose cp "$apk" capture:/data/agent.apk
fi

url_given=no
for a in ${args[@]+"${args[@]}"}; do
  case "$a" in --server-url*) url_given=yes ;; esac
done
if [ "$url_given" = no ] && [ -n "$LAN_IP" ]; then
  args=(--server-url "ws://$LAN_IP:8080/ws/device" ${args[@]+"${args[@]}"})
fi

exec docker compose exec capture python3 /app/setup_headsets.py \
  --apk /data/agent.apk --state /data/armed.json --results /data/headset-setup.json \
  ${args[@]+"${args[@]}"}
