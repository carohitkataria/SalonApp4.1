#!/usr/bin/env bash
# Compute Engine runs this as root at every boot (set by create-server.sh).
# It only adds what is missing, so running it again changes nothing.
set -eu

# 2 GB swap: building the apps needs more than the server's 2 GB of memory.
if ! swapon --show | grep -q '/swapfile'; then
  if [ ! -f /swapfile ]; then
    fallocate -l 2G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Docker (with the compose plugin) and git.
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
export DEBIAN_FRONTEND=noninteractive
command -v git >/dev/null 2>&1 || apt-get install -y git

# Automatic security updates.
dpkg -s unattended-upgrades >/dev/null 2>&1 || apt-get install -y unattended-upgrades

# Everyone who signs in over SSH with admin rights may run docker without sudo.
for user in $(getent group google-sudoers | cut -d: -f4 | tr ',' ' '); do
  usermod -aG docker "$user"
done
