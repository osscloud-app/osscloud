#!/usr/bin/env bash
# Install the nightly backup, the 5-minute health watch, the nightly read-only
# app checks and the weekly restore drill on this server (systemd timers).
# Run from the platform checkout, as the user that owns it; safe to re-run.
#
#   scripts/install-ops.sh
#   BACKUP_AT=09:30 scripts/install-ops.sh   back up at another time (UTC)
#
# Creates /etc/oss-backup.env (root-only) with a fresh RESTIC_PASSWORD the
# first time; fill in the bucket, its key and the Healthchecks URLs there.
# A second server backing up to the same repository needs the same
# RESTIC_PASSWORD: copy /etc/oss-backup.env over first (new Healthchecks
# URLs), and give it its own BACKUP_AT.
# Timers start right away; until the settings are filled in the backup fails
# (and says why) and the watch runs without pinging.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
[ "$(uname -s)" = Linux ] || { echo "Linux server only." >&2; exit 1; }

if sudo test -f /etc/oss-backup.env; then
  echo "keeping /etc/oss-backup.env"
else
  pw=$(openssl rand -hex 32)
  sed "s/^RESTIC_PASSWORD=__GENERATE__$/RESTIC_PASSWORD=$pw/" ops/oss-backup.env.example \
    | sudo install -m 600 -o root -g root /dev/stdin /etc/oss-backup.env
  echo "wrote /etc/oss-backup.env (new RESTIC_PASSWORD: copy it to your password manager)"
fi

OWNER=$(stat -c %U "$PLATFORM")
for unit in oss-backup.service oss-backup.timer oss-watch.service oss-watch.timer \
            oss-checks.service oss-checks.timer oss-restore-drill.service oss-restore-drill.timer; do
  sed "s#@PLATFORM@#$PLATFORM#g; s#@USER@#$OWNER#g" "ops/systemd/$unit" | sudo install -m 644 /dev/stdin "/etc/systemd/system/$unit"
done
if [ -n "${BACKUP_AT:-}" ]; then
  [[ "$BACKUP_AT" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "BACKUP_AT must be HH:MM (UTC)" >&2; exit 1; }
  sudo mkdir -p /etc/systemd/system/oss-backup.timer.d
  printf '[Timer]\nOnCalendar=\nOnCalendar=*-*-* %s:00 UTC\n' "$BACKUP_AT" \
    | sudo install -m 644 /dev/stdin /etc/systemd/system/oss-backup.timer.d/time.conf
fi
# Standby pairs: the minute file copy and the boot guard,
# once scripts/standby.sh has put a workspace in a pair.
if ls /etc/oss-standby/*.env >/dev/null 2>&1; then
  for unit in oss-standby-sync.service oss-standby-sync.timer oss-standby-guard.service; do
    sed "s#@PLATFORM@#$PLATFORM#g" "ops/systemd/$unit" | sudo install -m 644 /dev/stdin "/etc/systemd/system/$unit"
  done
  sudo systemctl daemon-reload
  sudo systemctl enable --now oss-standby-sync.timer >/dev/null
  sudo systemctl enable oss-standby-guard.service >/dev/null
fi
sudo systemctl daemon-reload
sudo systemctl enable --now oss-backup.timer oss-watch.timer oss-checks.timer oss-restore-drill.timer >/dev/null
sudo systemctl restart oss-backup.timer   # picks up a changed time
systemctl list-timers 'oss-*' --no-pager | head -6
