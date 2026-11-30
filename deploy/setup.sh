#!/usr/bin/env bash
# First-time setup of the lab box (Ubuntu Server 24.04 LTS). Safe to run again.
#   sudo ./deploy/setup.sh <LAN_IP> [STAFF_SUBNET]
# e.g. sudo ./deploy/setup.sh 10.0.0.5 10.1.0.0/16
# Installs Docker, opens the firewall for the VR network (and staff laptops if given), and creates
# deploy/.env with fresh secrets if there isn't one. It does not start anything.
set -euo pipefail

LAN_IP="${1:?usage: setup.sh <LAN_IP> [STAFF_SUBNET]}"
STAFF_SUBNET="${2:-}"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" != 0 ]; then echo "run with sudo" >&2; exit 1; fi

echo "== Docker"
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
if [ -n "${SUDO_USER:-}" ]; then usermod -aG docker "$SUDO_USER"; fi

echo "== Firewall"
apt-get install -y ufw
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
# Headsets and laptops on the VR network: control server, LiveKit signalling and media, HTTPS.
VR_NET="$(ip -o -f inet addr show | awk -v ip="$LAN_IP" '$4 ~ "^"ip"/" {print $4}')"
VR_NET="${VR_NET:-$LAN_IP/24}"
for src in "$VR_NET" ${STAFF_SUBNET:+"$STAFF_SUBNET"}; do
  ufw allow from "$src" to any port 8080 proto tcp
  ufw allow from "$src" to any port 443 proto tcp
  ufw allow from "$src" to any port 7880 proto tcp
  ufw allow from "$src" to any port 7443 proto tcp
  ufw allow from "$src" to any port 7881 proto tcp
  ufw allow from "$src" to any port 7882 proto udp
done
ufw --force enable

echo "== deploy/.env"
if [ ! -f "$HERE/.env" ]; then
  rnd() { openssl rand -base64 33 | tr -d '\n/+=' | cut -c1-40; }
  sed -e "s|^LAN_IP=.*|LAN_IP=$LAN_IP|" \
      -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(rnd)|" \
      -e "s|^SERVICE_TOKEN=.*|SERVICE_TOKEN=$(rnd)|" \
      -e "s|^ENROLMENT_SECRET=.*|ENROLMENT_SECRET=$(rnd)|" \
      -e "s|^LIVEKIT_API_SECRET=.*|LIVEKIT_API_SECRET=$(rnd)|" \
      -e "s|^LIVEKIT_PUBLIC_URL=.*|LIVEKIT_PUBLIC_URL=ws://$LAN_IP:7880|" \
      "$HERE/env.lab.example" > "$HERE/.env"
  chmod 600 "$HERE/.env"
  [ -n "${SUDO_USER:-}" ] && chown "$SUDO_USER" "$HERE/.env"
  echo "created deploy/.env. Still to fill in: INITIAL_ADMIN_EMAIL / INITIAL_ADMIN_PASSWORD,"
  echo "and ENROLMENT_SECRET if the headsets' agent was built with an existing secret."
else
  echo "deploy/.env exists; left as is"
fi

echo
echo "Next (deploy/README.md): fill in deploy/.env, copy in an ADB key if you have one, then"
echo "  cd $HERE && docker compose up -d --build && ./check.sh"
echo "and set up the headsets with ./headsets.sh --apk <agent APK>"
