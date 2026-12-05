#!/usr/bin/env bash
# Prepare a fresh Ubuntu server to run workspaces. Run it on
# the new server as the `ubuntu` user (sudo), in two steps, streamed from a
# checkout on your workstation:
#
#   ssh ubuntu@<public IP> 'bash -s -- base server.example.com' < scripts/server-setup.sh
#       packages, Docker, auto-updates, swap, SSH hardening, Tailscale.
#       Ends by printing a Tailscale login link: open it and approve the
#       server in your tailnet, then turn off its key expiry in the
#       Tailscale admin console. Says so when the updates need a restart.
#       REBOOT_AT=HH:MM (server time, UTC on a fresh server; default 04:00)
#       sets when automatic security updates may restart it, e.g.
#       ssh ubuntu@<public IP> 'REBOOT_AT=03:00 bash -s -- base ...' < scripts/server-setup.sh
#
#   ssh ubuntu@<tailscale IP> 'bash -s -- lock 8443' < scripts/server-setup.sh
#       the firewall: 80/443 TCP and 443 UDP public, SSH only over
#       Tailscale, plus each Chat calls port given (one per workspace).
#       Run it over Tailscale: from then on public SSH is closed.
#
# Safe to re-run. It changes nothing that's already set the same way.
set -euo pipefail
step=${1:-}; shift || true
[ "$(id -un)" = ubuntu ] || { echo "Run as the ubuntu user." >&2; exit 1; }
. /etc/os-release

base() {
  local fqdn=${1:?usage: base <hostname, e.g. server.example.com>}
  local reboot_at=${REBOOT_AT:-04:00}
  [[ "$reboot_at" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "REBOOT_AT must be HH:MM" >&2; exit 1; }
  echo "== packages"
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get -y -qq upgrade
  sudo DEBIAN_FRONTEND=noninteractive apt-get -y -qq install ca-certificates curl git ufw unattended-upgrades jq

  echo "== hostname: $fqdn"
  sudo hostnamectl set-hostname "${fqdn%%.*}"
  # Keeps the hostname across boots (cloud images reset it from the
  # provider's metadata) and turns off the provider's vendor data, which can
  # set manage_etc_hosts and re-add its own hostname to /etc/hosts.
  printf '# OSS stack: keep the hostname set by server-setup.sh; /etc/hosts is ours.\npreserve_hostname: true\nmanage_etc_hosts: false\nvendor_data:\n  enabled: false\n' \
    | sudo tee /etc/cloud/cloud.cfg.d/99-oss-hostname.cfg >/dev/null
  if grep -q '^127\.0\.1\.1[[:space:]]' /etc/hosts; then
    sudo sed -i -E "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1\t$fqdn\t${fqdn%%.*}/" /etc/hosts
  else
    printf '127.0.1.1\t%s\t%s\n' "$fqdn" "${fqdn%%.*}" | sudo tee -a /etc/hosts >/dev/null
  fi

  echo "== Docker (Docker's own repository)"
  if ! command -v docker >/dev/null; then
    sudo install -m 0755 -d /etc/apt/keyrings
    sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    sudo chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
      | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
    sudo apt-get update -qq
    sudo DEBIAN_FRONTEND=noninteractive apt-get -y -qq install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi
  echo '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"},"live-restore":true}' \
    | sudo tee /etc/docker/daemon.json >/dev/null
  sudo usermod -aG docker ubuntu
  sudo systemctl restart docker

  echo "== automatic security updates (reboot at $reboot_at server time when needed)"
  sudo tee /etc/apt/apt.conf.d/52oss-unattended >/dev/null <<EOF
// OSS stack: install security updates daily and restart at a quiet hour if needed.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "$reboot_at";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF
  echo 'unattended-upgrades unattended-upgrades/enable_auto_updates boolean true' | sudo debconf-set-selections
  sudo dpkg-reconfigure -f noninteractive unattended-upgrades

  echo "== 8 GB swap, swappiness 10"
  if ! swapon --show=NAME --noheadings | grep -x /swapfile >/dev/null; then
    [ -f /swapfile ] || { sudo fallocate -l 8G /swapfile; sudo chmod 600 /swapfile; sudo mkswap /swapfile >/dev/null; }
    sudo swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  fi
  echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swap.conf >/dev/null
  sudo sysctl -q -p /etc/sysctl.d/99-swap.conf

  echo "== SSH: keys only, no root, only ubuntu"
  [ -s ~/.ssh/authorized_keys ] || { echo "No SSH key in ~/.ssh/authorized_keys: not turning passwords off." >&2; exit 1; }
  sudo tee /etc/ssh/sshd_config.d/10-hardening.conf >/dev/null <<'EOF'
# OSS stack hardening. Read before 50-cloud-init.conf, so these win
# (sshd uses the first value it finds for each setting).
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers ubuntu
MaxAuthTries 3
X11Forwarding no
EOF
  sudo sshd -t
  sudo systemctl reload ssh

  echo "== Tailscale"
  command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
  # No subnet-router SNAT, so Caddy sees real tailnet addresses.
  sudo tailscale up --hostname="oss-${fqdn%%.*}" --snat-subnet-routes=false
  tailscale ip
  echo "Done. Turn off key expiry for oss-${fqdn%%.*} in the Tailscale admin console, then run 'lock' over Tailscale."
  if [ -f /var/run/reboot-required ]; then
    echo "The package updates need a restart: run 'sudo reboot' over Tailscale, wait a minute, then run 'lock'."
  fi
}

lock() {
  ip link show tailscale0 >/dev/null 2>&1 && tailscale status >/dev/null \
    || { echo "Tailscale isn't up: run 'base' first." >&2; exit 1; }
  case "${SSH_CONNECTION:-}" in
    100.*|fd7a:115c:a1e0:*) ;;
    *) echo "Connect over Tailscale first (ssh ubuntu@<tailscale IP>): this closes public SSH." >&2; exit 1 ;;
  esac
  sudo ufw default deny incoming >/dev/null
  sudo ufw default allow outgoing >/dev/null
  sudo ufw allow 80/tcp comment 'HTTP (Caddy, redirects to HTTPS)' >/dev/null
  sudo ufw allow 443/tcp comment 'HTTPS (Caddy)' >/dev/null
  sudo ufw allow 443/udp comment 'HTTP/3 (Caddy)' >/dev/null
  sudo ufw allow in on tailscale0 to any port 22 proto tcp comment 'SSH over Tailscale only' >/dev/null
  for port in "$@"; do
    [[ "$port" =~ ^[0-9]+$ ]] || { echo "Bad port: $port" >&2; exit 1; }
    sudo ufw allow "$port/udp" comment 'Chat calls' >/dev/null
    sudo ufw allow "$port/tcp" comment 'Chat calls' >/dev/null
  done
  sudo ufw --force enable >/dev/null
  sudo ufw status numbered
}

case "$step" in
  base) base "$@" ;;
  lock) lock "$@" ;;
  *) echo "usage: server-setup.sh base <hostname> | lock [calls port ...]" >&2; exit 1 ;;
esac
