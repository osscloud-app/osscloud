#!/usr/bin/env bash
# Booking's shared pages in Chat (workflows "Booking · shared pages in Chat"
# and "Booking · Take it / Give to"): each new booking on a page shared by
# several people is posted to the channel BOOKING_CHAT_CHANNEL with Take it and
# Give to buttons. Safe to re-run.
#
#   scripts/setup-booking-chat.sh        set up or update (off while BOOKING_CHAT_CHANNEL is empty)
#   scripts/setup-booking-chat.sh --off  switch it off
#
# Run it in the workspace folder after scripts/setup-provisioning.sh and
# scripts/setup-mcp.sh (it reads bookings through the assistant's workflow).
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
settings() { dc exec -T n8n node /opt/provisioning/setup/settings.js "$@"; }
psql_cal() { dc exec -T postgres psql -U postgres -d calcom -v ON_ERROR_STOP=1 -q "$@"; }
WF=(booking-chat booking-chat-action)

off() {
  for id in "${WF[@]}"; do dc exec -T n8n n8n unpublish:workflow --id="$id" >/dev/null 2>&1 || true; done
  running postgres && psql_cal -c "update \"Webhook\" set active = false where id = 'booking-chat'" >/dev/null 2>&1 || true
  running n8n && settings set '{"bookingChat": {"enabled": false}}' >/dev/null 2>&1 || true
  echo "Booking in Chat is off. Posts already in the channel stay."
}

channel=$(env_raw BOOKING_CHAT_CHANNEL)
case "${1:-}" in
  "") [ -n "$channel" ] || { off; note "set BOOKING_CHAT_CHANNEL in .env to switch it on"; exit 0; } ;;
  --off) off; exit 0 ;;
  *) die "unknown option: $1" ;;
esac

profiles=",$(env_raw COMPOSE_PROFILES),"
for p in booking chat flows assistant; do
  case "$profiles" in *,"$p",*) ;; *) die "add $p to COMPOSE_PROFILES in .env first" ;; esac
done
for s in n8n mattermost calcom postgres; do running "$s" || die "$s isn't running"; done
settings status >/dev/null 2>&1 || die "no provisioning settings: run scripts/setup-provisioning.sh first"
bookings_secret=$(env_raw MCP_N8N_SECRET)
[ -n "$bookings_secret" ] || die "no MCP_N8N_SECRET: run scripts/setup-mcp.sh first"
owner_secret=$(env_raw BOOKING_OWNER_API_SECRET)
[ -n "$owner_secret" ] || die "no BOOKING_OWNER_API_SECRET in .env (scripts/gen-secrets.sh --add-missing, then docker compose up -d calcom)"

echo "Chat..."
mm() { dc exec -T mattermost mmctl --local "$@"; }
field() { python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except ValueError: d = []
for x in (d if isinstance(d, list) else [d]):
    if isinstance(x, dict) and x.get(sys.argv[1]) is not None: print(x[sys.argv[1]])' "$1"; }
team=$(env_raw MCP_CHAT_TEAM)
[ -n "$team" ] || team=$(mm team list --json 2>/dev/null | field name | head -1 || true)
[ -n "$team" ] || die "chat has no team yet: run scripts/setup-provisioning.sh first"
channel_id=$(mm channel search --team "$team" "$channel" --json 2>/dev/null | field id | head -1 || true)
if [ -z "$channel_id" ]; then
  mm channel create --team "$team" --name "$channel" --display-name "$channel" >/dev/null || die "couldn't make the chat channel $channel"
  channel_id=$(mm channel search --team "$team" "$channel" --json | field id | head -1)
  note "made the chat channel ~$channel"
fi
if mm bot list --all 2>/dev/null | grep -E '^[a-z0-9]+: booking\(' >/dev/null; then
  mm bot enable booking >/dev/null 2>&1 || true
else
  mm user create --email "booking-bot@$(env_raw DOMAIN)" --username booking \
    --password "$(head -c 24 /dev/urandom | base64 | tr -d '/+=')Aa1!" >/dev/null || die "couldn't make the booking bot"
  mm user convert booking --bot >/dev/null
  mm bot update booking --display-name "Booking" --description "New bookings on shared pages" >/dev/null
  note "made the booking bot"
fi
mm team users add "$team" booking >/dev/null 2>&1 || true
mm channel users add "$team:$channel" booking >/dev/null 2>&1 || true
token=$(env_raw BOOKING_CHAT_TOKEN)
if [ -z "$token" ] || ! mm token list booking 2>/dev/null | grep booking-chat >/dev/null; then
  token=$(mm token generate booking booking-chat --json 2>/dev/null | field token | head -1)
  [ -n "$token" ] || die "couldn't make a token for the booking bot"
  set_env BOOKING_CHAT_TOKEN "$token"
fi
note "new bookings on shared pages go to ~$channel"

echo "Booking..."
cal_secret=$(env_raw BOOKING_CHAT_CAL_SECRET)
[[ "$cal_secret" =~ ^[0-9a-f]{32,}$ ]] || { cal_secret=$(openssl rand -hex 32); set_env BOOKING_CHAT_CAL_SECRET "$cal_secret"; }
action_secret=$(env_raw BOOKING_CHAT_ACTION_SECRET)
[[ "$action_secret" =~ ^[0-9a-f]{32,}$ ]] || { action_secret=$(openssl rand -hex 32); set_env BOOKING_CHAT_ACTION_SECRET "$action_secret"; }
# One instance-wide webhook to n8n inside the workspace, signed with its own secret.
psql_cal >/dev/null <<SQL || die "couldn't add Booking's webhook (open Booking once, then re-run)"
insert into "Webhook" (id, "subscriberUrl", active, "eventTriggers", secret, platform, "createdAt")
values ('booking-chat', 'http://n8n:5678/webhook/booking-chat', true,
        array(select t::"WebhookTriggerEvents" from unnest(array['BOOKING_CREATED','BOOKING_RESCHEDULED','BOOKING_CANCELLED','BOOKING_REASSIGNED']) t
              where t = any (enum_range(null::"WebhookTriggerEvents")::text[])), '$cal_secret', true, now())
on conflict (id) do update set "subscriberUrl" = excluded."subscriberUrl", active = true,
  "eventTriggers" = excluded."eventTriggers", secret = excluded.secret, platform = true;
SQL
note "Booking sends its bookings to n8n"

echo "Settings..."
json=$(python3 -c 'import json,sys; k=sys.argv[1:]; print(json.dumps({"bookingChat": {
  "enabled": True, "channelId": k[0], "token": k[1], "chatUrl": "http://mattermost:8065", "chatHost": k[2],
  "calSecret": k[3], "actionSecret": k[4], "actionUrl": "http://n8n:5678/webhook/booking-chat-action",
  "ownerApiSecret": k[5], "bookUrl": "http://calcom:3000", "bookHost": k[6],
  "flowsUrl": "http://n8n:5678", "bookingsSecret": k[7], "timeZone": k[8] or "UTC"}}))' \
  "$channel_id" "$token" "$(env_raw CHAT_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")" "$cal_secret" "$action_secret" \
  "$owner_secret" "$(env_raw BOOK_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")" "$bookings_secret" "$(env_raw TIME_ZONE)")
settings set "$json"

echo "Workflows..."
dc exec -T n8n n8n import:workflow --separate --input=/opt/provisioning/bookingchat/workflows >/dev/null 2>&1 || die "importing the workflows failed"
for id in "${WF[@]}"; do
  if ! out=$(dc exec -T n8n n8n publish:workflow --id="$id" 2>&1); then
    printf '%s\n' "$out" | grep -iv 'license' | tail -3 >&2
    die "publishing $id failed"
  fi
done
dc restart n8n >/dev/null   # registers the published webhooks
note "on"

cat <<EOF

Done. The next booking on a shared page (a personal page with people added
under People on this page) is posted to ~$channel.
EOF
