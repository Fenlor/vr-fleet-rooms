#!/usr/bin/env bash
# Live view of a Quest screen over ADB, no in-headset consent.
# Usage: ./quest-view.sh [device-serial-or-ip:5555]
# Run from Git Bash (not PowerShell: it corrupts binary pipes).

DEVICE="${1:-}"
ADB=(adb); [ -n "$DEVICE" ] && ADB=(adb -s "$DEVICE")

FFPLAY="$(command -v ffplay || echo "$LOCALAPPDATA/Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-9.0.2-full_build/bin/ffplay.exe")"

# screenrecord stops after 180 s, so loop it on the headset to keep one continuous stream.
"${ADB[@]}" exec-out 'while true; do screenrecord --output-format=h264 --size 1920x1024 --bit-rate 4000000 -; done' \
  | "$FFPLAY" -window_title "Quest live view ${DEVICE}" \
      -fflags nobuffer -flags low_delay -probesize 1M \
      -framedrop -framerate 72 -vf "crop=iw*0.375:ih*0.4:iw*0.0625:ih*0.3,scale=960:540" -loglevel error -f h264 -
