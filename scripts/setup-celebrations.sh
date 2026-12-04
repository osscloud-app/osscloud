#!/usr/bin/env bash
# Set up the Celebrations chat channel that the launcher's celebrations are
# posted to (stack/launcher/celebrate.cgi). Safe to re-run.
#
#   scripts/setup-celebrations.sh     # in the workspace folder, with the chat profile running
#
# 1. Creates the public channel "celebrations" in the workspace's team, if it
#    isn't there, and adds everyone in the team to it.
# 2. Creates the "celebrations" bot (or turns it back on), adds it to the team
#    and the channel, and makes it a token when .env has none.
# 3. Writes CELEBRATE_CHAT_TOKEN and CELEBRATE_CHAT_CHANNEL_ID to .env and
#    restarts launcher-photos when they changed.
#
# Uses mmctl in Mattermost's local mode (a socket inside the container only),
# so no admin password or token is involved.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"
env_raw() { { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
set_env() {
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '
    !done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next }
    { print }
    END { if (!done) print line }' .env > "$tmp"
  cat "$tmp" > .env; rm -f "$tmp"
}
dc() { docker compose "$@"; }
running() { dc ps --status running --services 2>/dev/null | grep -x "$1" >/dev/null; }
mm() { dc exec -T mattermost mmctl --local "$@"; }
# Prints one field of each object in a JSON array (or of one object) on stdin.
field() { python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except ValueError: d = []
for x in (d if isinstance(d, list) else [d]):
    if isinstance(x, dict) and x.get(sys.argv[1]) is not None: print(x[sys.argv[1]])' "$1"; }

CHANNEL=celebrations
BOT=celebrations
TOKEN_NAME=celebrations-launcher

if ! dc config --services 2>/dev/null | grep -x mattermost >/dev/null; then
  echo "no chat in this workspace: nothing to set up"
  exit 0
fi
running mattermost || die "Mattermost isn't running: docker compose up -d mattermost"
echo "waiting for Mattermost..."
for _ in $(seq 1 40); do mm system status >/dev/null 2>&1 && break; sleep 3; done
mm system status >/dev/null 2>&1 || die "Mattermost isn't answering"

team=$(env_raw MCP_CHAT_TEAM)
[ -n "$team" ] || team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
[ -n "$team" ] || die "Chat has no team yet: run scripts/setup-provisioning.sh first"
echo "Celebrations channel in team $team..."

# 1) The channel, and everyone in the team in it.
channel_id=$(mm channel search --team "$team" "$CHANNEL" --json 2>/dev/null | field id | head -1 || true)
if [ -z "$channel_id" ]; then
  mm channel create --team "$team" --name "$CHANNEL" --display-name "Celebrations" \
    --purpose "Wins from the home page" >/dev/null
  channel_id=$(mm channel search --team "$team" "$CHANNEL" --json | field id | head -1)
  [ -n "$channel_id" ] || die "couldn't create the channel"
  note "created channel ~$CHANNEL"
  members=$(mm user list --team "$team" --all --json 2>/dev/null | python3 -c 'import json,sys
for u in json.load(sys.stdin):
    if not u.get("is_bot") and not u.get("delete_at"): print(u["username"])' || true)
  added=0
  for u in $members; do
    mm channel users add "$team:$CHANNEL" "$u" >/dev/null 2>&1 && added=$((added + 1)) || true
  done
  note "added $added people to it"
else
  note "channel ~$CHANNEL is there"
fi

# 2) The bot, in the team and the channel, with a token.
# Makes the bot as a user with a random password, then converts it to a bot.
if mm bot list --all 2>/dev/null | grep -E "^[a-z0-9]+: $BOT\\(" >/dev/null; then
  mm bot enable "$BOT" >/dev/null 2>&1 || true
else
  domain=$(env_raw DOMAIN); domain=${domain:-example.invalid}
  mm user create --email "$BOT-bot@$domain" --username "$BOT" \
    --password "$(openssl rand -hex 24)aA1!" --disable-welcome-email >/dev/null
  mm user convert "$BOT" --bot >/dev/null
  mm bot update "$BOT" --display-name "Celebrations" --description "Posts wins from the home page" >/dev/null
  note "created the $BOT bot"
fi
mm team users add "$team" "$BOT" >/dev/null 2>&1 || true
mm channel users add "$team:$CHANNEL" "$BOT" >/dev/null 2>&1 || true

token=$(env_raw CELEBRATE_CHAT_TOKEN)
if [ -z "$token" ] || ! mm token list "$BOT" 2>/dev/null | grep "$TOKEN_NAME" >/dev/null; then
  for t in $(mm token list "$BOT" 2>/dev/null | grep "$TOKEN_NAME" | cut -d: -f1); do mm token revoke "$t" >/dev/null 2>&1 || true; done
  token=$(mm token generate "$BOT" "$TOKEN_NAME" --json 2>/dev/null | field token | head -1)
  [ -n "$token" ] || die "couldn't make a token for the $BOT bot"
  note "new token for the $BOT bot"
fi

# 3) .env, and launcher-photos picks the values up.
changed=0
[ "$(env_raw CELEBRATE_CHAT_TOKEN)" = "$token" ] || { set_env CELEBRATE_CHAT_TOKEN "$token"; changed=1; }
[ "$(env_raw CELEBRATE_CHAT_CHANNEL_ID)" = "$channel_id" ] || { set_env CELEBRATE_CHAT_CHANNEL_ID "$channel_id"; changed=1; }
if [ "$changed" = 1 ] && running launcher-photos; then
  dc up -d --no-deps launcher-photos >/dev/null
  note "restarted launcher-photos with the new settings"
fi
echo "done: celebrations from the launcher post to ~$CHANNEL"
