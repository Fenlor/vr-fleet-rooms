#!/usr/bin/env bash
# Makes the box host its own Wi-Fi network for the headsets and dashboards, so it keeps the same
# address (10.42.0.1) wherever it goes. Needs NetworkManager managing the Wi-Fi card (Ubuntu
# Desktop has it; Ubuntu Server usually doesn't: see deploy/README.md, Moving the box). A small
# travel router on the box's Ethernet port does the same job with more range and capacity.
#
#   sudo ./deploy/hotspot.sh check          can this box's Wi-Fi host a network?
#   sudo ./deploy/hotspot.sh on <name>      create and start it (asks for a password, 8+ characters);
#                                           it starts again by itself at boot
#   sudo ./deploy/hotspot.sh off            stop and remove it
# Then, the first time: sudo ./deploy/network.sh 10.42.0.1
# WIFI_IF=wlp2s0 picks the Wi-Fi card when there's more than one.
set -euo pipefail

CON="vrfleet-hotspot"
ADDR="10.42.0.1/24"
cmd="${1:-check}"

if [ "$(id -u)" != 0 ]; then echo "run with sudo" >&2; exit 1; fi
command -v nmcli >/dev/null || {
  echo "NetworkManager (nmcli) isn't installed: use a travel router, or see deploy/README.md (Moving the box)" >&2
  exit 1
}

wifi_if() {
  if [ -n "${WIFI_IF:-}" ]; then echo "$WIFI_IF"; return; fi
  nmcli -t -f DEVICE,TYPE device | awk -F: '$2 == "wifi" { print $1; exit }'
}

check() {
  local ifc state phy modes reg ok=0
  systemctl is-active --quiet NetworkManager || { echo "  FAIL  NetworkManager isn't running"; ok=1; }
  ifc="$(wifi_if)"
  if [ -z "$ifc" ]; then echo "  FAIL  no Wi-Fi card found (nmcli device)"; return 1; fi
  state="$(nmcli -t -f DEVICE,STATE device | awk -F: -v d="$ifc" '$1 == d { print $2 }')"
  if [ "$state" = "unmanaged" ]; then
    echo "  FAIL  $ifc is unmanaged: NetworkManager doesn't control it (netplan's renderer is networkd?)"
    ok=1
  else
    echo "  ok    Wi-Fi card $ifc ($state)"
  fi
  if command -v iw >/dev/null; then
    phy="$(iw dev "$ifc" info 2>/dev/null | awk '/wiphy/ { print "phy" $2 }')"
    modes="$(iw phy "${phy:-phy0}" info 2>/dev/null | sed -n '/Supported interface modes/,/^\s*[A-Z].*:$/p')"
    if grep -q '\* AP$' <<<"$modes"; then echo "  ok    the card can host a network (AP mode)"
    else echo "  FAIL  the card doesn't list AP mode: it can't host a network. Use a travel router"; ok=1
    fi
    reg="$(iw reg get 2>/dev/null | awk '/^country/ { print $2; exit }' | tr -d :)"
    if [ "$reg" = "00" ] || [ -z "$reg" ]; then
      echo "  warn  Wi-Fi country not set ($reg): 5 GHz hosting is usually refused. sudo iw reg set AU"
    else
      echo "  ok    Wi-Fi country $reg"
    fi
  else
    echo "  warn  iw not installed (sudo apt install iw): can't check AP mode"
  fi
  if nmcli -t -f NAME,DEVICE connection show --active | grep -q "^$CON:"; then echo "  ok    $CON is on, at ${ADDR%/*}"; fi
  return $ok
}

case "$cmd" in
  check) check ;;
  on)
    ssid="${2:?usage: sudo ./deploy/hotspot.sh on <name>}"
    read -rsp "Password for '$ssid' (8 or more characters): " psk; echo
    [ "${#psk}" -ge 8 ] || { echo "too short" >&2; exit 1; }
    check || { echo "fix the above first" >&2; exit 1; }
    ifc="$(wifi_if)"
    nmcli connection delete "$CON" >/dev/null 2>&1 || true
    # 5 GHz first (less crowded, faster); many cards can only host on 2.4 GHz, so fall back.
    nmcli connection add type wifi ifname "$ifc" con-name "$CON" ssid "$ssid" autoconnect yes \
      connection.autoconnect-priority 100 802-11-wireless.mode ap 802-11-wireless.band a 802-11-wireless.channel 36 \
      ipv4.method shared ipv4.addresses "$ADDR" ipv6.method disabled \
      wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$psk" >/dev/null
    if nmcli connection up "$CON" >/dev/null 2>&1; then
      band="5 GHz (channel 36)"
    else
      echo "  5 GHz refused; trying 2.4 GHz"
      nmcli connection modify "$CON" 802-11-wireless.band bg 802-11-wireless.channel 6
      nmcli connection up "$CON" >/dev/null
      band="2.4 GHz (channel 6)"
    fi
    # The hotspot hands out addresses (DHCP) and names (DNS) itself: let those through ufw.
    if command -v ufw >/dev/null; then
      ufw allow in on "$ifc" to any port 67 proto udp comment "VR Fleet hotspot DHCP" >/dev/null
      ufw allow in on "$ifc" to any port 53 comment "VR Fleet hotspot DNS" >/dev/null
    fi
    echo "Hotspot '$ssid' on $ifc, $band, box at ${ADDR%/*}. It starts again at boot."
    echo "The first time: sudo $(dirname "$0")/network.sh ${ADDR%/*}"
    ;;
  off)
    ifc="$(wifi_if)"
    nmcli connection delete "$CON" >/dev/null 2>&1 && echo "hotspot removed" || echo "no hotspot"
    if command -v ufw >/dev/null && [ -n "$ifc" ]; then
      ufw --force delete allow in on "$ifc" to any port 67 proto udp >/dev/null 2>&1 || true
      ufw --force delete allow in on "$ifc" to any port 53 >/dev/null 2>&1 || true
    fi
    ;;
  *) echo "usage: sudo ./deploy/hotspot.sh check | on <name> | off" >&2; exit 1 ;;
esac
