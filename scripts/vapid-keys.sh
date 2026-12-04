#!/usr/bin/env bash
# Make sure edge/.env has the platform's Web Push key pair (PUSH_VAPID_PUBLIC,
# PUSH_VAPID_PRIVATE) and print nothing else. Made once, never
# replaced: a new key pair makes every device turn notifications on again.
# Called by edge-sync.sh and new-workspace.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f edge/.env ] || { echo "no edge/.env" >&2; exit 1; }
grep -qE '^PUSH_VAPID_PUBLIC=.+' edge/.env && grep -qE '^PUSH_VAPID_PRIVATE=.+' edge/.env && exit 0
node_img="node:$(grep -E '^NODE_VERSION=' versions.env | cut -d= -f2-)"
keys=$(docker run --rm -v "$PWD/stack/notify:/app:ro" "$node_img" node /app/notify.mjs --gen-vapid)
case "$keys" in *PUSH_VAPID_PUBLIC=*PUSH_VAPID_PRIVATE=*) ;; *) echo "could not generate the Web Push keys" >&2; exit 1 ;; esac
# Drop empty or half-set lines first.
tmp=$(mktemp)
grep -vE '^PUSH_VAPID_(PUBLIC|PRIVATE)=' edge/.env > "$tmp" || true
{ echo; echo "# Web Push key pair for notifications (scripts/vapid-keys.sh; copied into"
  echo "# each workspace by new-workspace.sh). Keep the private key secret."
  echo "$keys"; } >> "$tmp"
cat "$tmp" > edge/.env; rm -f "$tmp"
echo "generated PUSH_VAPID_PUBLIC/PRIVATE in edge/.env" >&2
