#!/usr/bin/env bash
# Install (or update) the launcher bridge plugin in this workspace's
# Mattermost (stack/mattermost/bridge/). It lets Mattermost
# inside the launcher send notifications to the hub, show unread badges and
# open a post from a notification. Safe to re-run.
#
#   scripts/setup-chat-notify.sh     # needs the stack running with the chat profile
#
# Uses mmctl in Mattermost's local mode (a socket inside the container only;
# MM_SERVICESETTINGS_ENABLELOCALMODE in stack/mattermost.yaml), so no admin
# password or token is involved.
set -euo pipefail
cd "$(dirname "$0")/.."

ID=$(sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' stack/mattermost/bridge/plugin.json | head -1)
[ -n "$ID" ] || { echo "can't read the plugin id from stack/mattermost/bridge/plugin.json" >&2; exit 1; }
mm() { docker compose exec -T mattermost /mattermost/bin/mmctl --local "$@"; }

echo "waiting for Mattermost..."
for _ in $(seq 1 60); do mm system status >/dev/null 2>&1 && break; sleep 5; done
mm system status >/dev/null || { echo "Mattermost isn't answering (is the chat profile on?)" >&2; exit 1; }

# The bundle: one folder named after the plugin. The image has no shell or
# tar, so the bundle goes to mmctl on stdin. COPYFILE_DISABLE keeps macOS's
# ._ files out.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R stack/mattermost/bridge "$work/$ID"
COPYFILE_DISABLE=1 tar -czf "$work/bundle.tar.gz" -C "$work" "$ID"
# Mattermost only takes a plugin while uploads are allowed. Allows them for
# this install only.
trap 'mm config set PluginSettings.EnableUploads false >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
mm config set PluginSettings.EnableUploads true >/dev/null
mm plugin add --force /dev/stdin < "$work/bundle.tar.gz"
mm plugin enable "$ID"
echo "plugin $ID installed and enabled"
