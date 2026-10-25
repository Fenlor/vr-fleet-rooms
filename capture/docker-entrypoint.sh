#!/bin/sh
# Starts the ADB server (with USB access, so re-arming works), the dock re-arm loop and the
# capture host. If either long-running process exits, the container exits and Compose restarts it.
set -eu

adb start-server

if [ "${REARM:-on}" != "off" ]; then
  python3 /app/dock_rearm.py --state /data/armed.json &
  REARM_PID=$!
fi

node --import tsx /app/capture/src/main.ts &
CAPTURE_PID=$!

trap 'kill ${REARM_PID:-} $CAPTURE_PID 2>/dev/null; adb kill-server; exit 0' TERM INT
# Exit as soon as one of them stops.
while kill -0 $CAPTURE_PID 2>/dev/null && { [ -z "${REARM_PID:-}" ] || kill -0 "$REARM_PID" 2>/dev/null; }; do
  sleep 2
done
echo "a process exited; stopping" >&2
kill ${REARM_PID:-} $CAPTURE_PID 2>/dev/null || true
exit 1
