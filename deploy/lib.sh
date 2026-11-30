# Shared by setup.sh and network.sh (sourced, as root).

# What headsets and dashboards reach on the box: control server, HTTPS (Caddy), LiveKit
# signalling (plain and TLS), LiveKit media.
VR_TCP_PORTS="8080 443 7880 7443 7881"
VR_UDP_PORTS="7882"

# The subnet of one of the box's addresses (10.42.0.1 -> 10.42.0.0/24); <ip>/24 if no interface has it.
vr_subnet() {
  local cidr
  cidr="$(ip -o -f inet addr show | awk -v ip="$1" '{ split($4, a, "/"); if (a[1] == ip) { print $4; exit } }')"
  cidr="${cidr:-$1/24}"
  python3 -c 'import ipaddress, sys; print(ipaddress.ip_interface(sys.argv[1]).network)' "$cidr" 2>/dev/null || echo "$cidr"
}

# Lets the LAN_IP's subnet (and a staff subnet, if given) reach VR Fleet, and removes the VR Fleet
# rules for any earlier network. Other rules (SSH, the hotspot's DHCP and DNS) are left alone.
vr_firewall() {
  local lan="$1" staff="${2:-}" ports line src p
  ports="$(echo $VR_TCP_PORTS $VR_UDP_PORTS | tr ' ' '|')"
  # (|| true: no earlier rules is fine, and pipefail would otherwise stop the caller)
  { ufw show added | grep -E "^ufw allow from [^ ]+ to any port ($ports) proto (tcp|udp)" || true; } | while read -r line; do
    line="${line%% comment *}"
    # shellcheck disable=SC2086  # the rule's words, split on purpose
    ufw --force delete ${line#ufw } >/dev/null
  done
  for src in "$(vr_subnet "$lan")" ${staff:+"$staff"}; do
    for p in $VR_TCP_PORTS; do ufw allow from "$src" to any port "$p" proto tcp comment "VR Fleet" >/dev/null; done
    for p in $VR_UDP_PORTS; do ufw allow from "$src" to any port "$p" proto udp comment "VR Fleet" >/dev/null; done
    echo "  firewall: VR Fleet ports open to $src"
  done
}

# Sets KEY=value in an .env file, keeping its owner and mode (sed -i as root would hand it to root).
vr_set_env() {
  local file="$1" key="$2" value="$3" owner mode
  owner="$(stat -c %u:%g "$file")"
  mode="$(stat -c %a "$file")"
  if grep -q "^$key=" "$file"; then
    sed -i "s|^$key=.*|$key=$value|" "$file"
  else
    echo "$key=$value" >>"$file"
  fi
  chown "$owner" "$file"
  chmod "$mode" "$file"
}
