#!/usr/bin/env bash
# Marketing -> CRM sync for this workspace (workflows "CRM sync", "CRM sync
# · help desk replies" and "CRM sync · outstanding tasks email"). Safe to re-run.
#
#   scripts/setup-crm-sync.sh            set up or update (a new setup starts in dry run)
#   scripts/setup-crm-sync.sh --live     write to the apps
#   scripts/setup-crm-sync.sh --dry-run  only report what it would do
#   scripts/setup-crm-sync.sh --report   print the last pass's report
#   scripts/setup-crm-sync.sh --off      switch both workflows off
#
# Run it in the workspace folder after scripts/setup-provisioning.sh. Settings:
# CRM_SYNC_* in .env (docs/apps/marketing.md, .env.example).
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
WF=(crm-sync crm-sync-helpdesk crm-sync-reminders)

mode=""
case "${1:-}" in
  "") ;;
  --live) mode=live ;;
  --dry-run) mode=dry ;;
  --report) mode=report ;;
  --off) mode=off ;;
  *) die "unknown option: $1" ;;
esac

profiles=",$(env_raw COMPOSE_PROFILES),"
for p in crm marketing flows; do
  case "$profiles" in *,"$p",*) ;; *) die "add $p to COMPOSE_PROFILES in .env first" ;; esac
done
running n8n || die "n8n isn't running"
settings status >/dev/null 2>&1 || die "no provisioning settings: run scripts/setup-provisioning.sh first"

if [ "$mode" = report ]; then
  dc exec -T n8n sh -c 'cat /home/node/.n8n/provisioning/cache/crmsync-report.json 2>/dev/null' || echo "no report yet: the first pass runs within 5 minutes of setup"
  exit 0
fi
if [ "$mode" = off ]; then
  for id in "${WF[@]}"; do dc exec -T n8n n8n unpublish:workflow --id="$id" >/dev/null 2>&1 || true; done
  dc restart n8n >/dev/null   # drops the unpublished triggers
  settings crm '{"enabled": false}'
  echo "CRM sync is off. Contacts and notes already in the CRM stay."
  exit 0
fi

echo "Settings..."
was=$(settings get crmSync.dryRun)
dry=true
case "$mode" in live) dry=false ;; dry) dry=true ;; *) [ "$was" = false ] && dry=false ;; esac
envs=()
for k in FORMS SEGMENTS MIN_STAGE TAG ASSIGNEE TASK_STAGE HOT_CLICKS HOT_OPENS STOP_CAMPAIGNS STOP_CATEGORIES STOP_IGNORE_FORMS EMAILED_CATEGORIES CLICK_CALLS SCANNER_SECONDS WON_STAGE WON_CRM_STAGE BATCH DEAL_BOOKINGS DEAL_STAGE LOST_CRM_STAGE DEMO_STAGE TYPES TYPE_FIELD SEGMENT_TYPES ANTHROPIC_API_KEY ENRICH_DAYS PHONE_CALLING_CODE REMIND_TO REMIND_HOURS; do
  envs+=(-e "CS_$k=$(env_raw "CRM_SYNC_$k")")
done
# A chat post per task: the channel CRM_SYNC_CHAT_CHANNEL (public, made if
# missing), the "crm" bot in it, and the assignee's chat name to mention.
chat_channel=$(env_raw CRM_SYNC_CHAT_CHANNEL)
chat_id="" chat_token="" chat_mention="" chat_host=""
if [ -n "$chat_channel" ]; then
  if running mattermost; then
    mm() { dc exec -T mattermost mmctl --local "$@"; }
    field() { python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except ValueError: d = []
for x in (d if isinstance(d, list) else [d]):
    if isinstance(x, dict) and x.get(sys.argv[1]) is not None: print(x[sys.argv[1]])' "$1"; }
    team=$(env_raw MCP_CHAT_TEAM)
    [ -n "$team" ] || team=$(mm team list --json 2>/dev/null | field name | head -1 || true)
    [ -n "$team" ] || die "chat has no team yet: run scripts/setup-provisioning.sh first"
    chat_id=$(mm channel search --team "$team" "$chat_channel" --json 2>/dev/null | field id | head -1 || true)
    if [ -z "$chat_id" ]; then
      mm channel create --team "$team" --name "$chat_channel" --display-name "$chat_channel" >/dev/null || die "couldn't make the chat channel $chat_channel"
      chat_id=$(mm channel search --team "$team" "$chat_channel" --json | field id | head -1)
      note "made the chat channel ~$chat_channel"
    fi
    if mm bot list --all 2>/dev/null | grep -E '^[a-z0-9]+: crm\(' >/dev/null; then
      mm bot enable crm >/dev/null 2>&1 || true
    else
      mm user create --email "crm-bot@$(env_raw DOMAIN)" --username crm \
        --password "$(head -c 24 /dev/urandom | base64 | tr -d '/+=')Aa1!" >/dev/null || die "couldn't make the crm bot"
      mm user convert crm --bot >/dev/null
      mm bot update crm --display-name "CRM" --description "New CRM tasks" >/dev/null
      note "made the crm bot"
    fi
    mm team users add "$team" crm >/dev/null 2>&1 || true
    mm channel users add "$team:$chat_channel" crm >/dev/null 2>&1 || true
    chat_token=$(env_raw CRM_SYNC_CHAT_TOKEN)
    if [ -z "$chat_token" ] || ! mm token list crm 2>/dev/null | grep crm-sync >/dev/null; then
      chat_token=$(mm token generate crm crm-sync --json 2>/dev/null | field token | head -1)
      [ -n "$chat_token" ] || die "couldn't make a token for the crm bot"
      set_env CRM_SYNC_CHAT_TOKEN "$chat_token"
    fi
    assignee=$(env_raw CRM_SYNC_ASSIGNEE)
    [ -n "$assignee" ] && chat_mention=$(mm user search "$assignee" --json 2>/dev/null | field username | head -1 || true)
    chat_host=$(env_raw CHAT_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")
    note "tasks are posted to ~$chat_channel${chat_mention:+, mentioning @$chat_mention}"
  else
    note "CRM_SYNC_CHAT_CHANNEL is set, but chat isn't running: no chat posts"
  fi
fi
# Bookings are read through the assistant's booking workflow, with its secret.
booking_secret=""
case "$profiles" in *,assistant,*) booking_secret=$(env_raw MCP_N8N_SECRET) ;; esac
[ -n "$(env_raw CRM_SYNC_DEAL_BOOKINGS)" ] && [ -z "$booking_secret" ] && note "CRM_SYNC_DEAL_BOOKINGS is set, but bookings need the assistant (assistant in COMPOSE_PROFILES, scripts/setup-mcp.sh)"
json=$(dc exec -T "${envs[@]}" -e "CS_DRY=$dry" -e "CS_CHAT_ID=$chat_id" -e "CS_CHAT_TOKEN=$chat_token" -e "CS_CHAT_MENTION=$chat_mention" -e "CS_CHAT_HOST=$chat_host" -e "CS_TIME_ZONE=$(env_raw TIME_ZONE)" -e "CS_BOOKINGS_SECRET=$booking_secret" n8n node -e '
  const e = (k) => process.env["CS_" + k] || "";
  const o = {
    enabled: true, dryRun: e("DRY") !== "false",
    forms: e("FORMS"), segments: e("SEGMENTS"), minStage: e("MIN_STAGE"), tag: e("TAG"),
    assignee: e("ASSIGNEE"), taskStage: e("TASK_STAGE"), hotClicks: e("HOT_CLICKS"), hotOpens: e("HOT_OPENS"),
    stopCampaigns: e("STOP_CAMPAIGNS"), stopCategories: e("STOP_CATEGORIES"), stopIgnoreForms: e("STOP_IGNORE_FORMS"), emailedCategories: e("EMAILED_CATEGORIES"), clickCalls: e("CLICK_CALLS"), scannerSeconds: e("SCANNER_SECONDS"),
    wonStage: e("WON_STAGE"), wonCrmStage: e("WON_CRM_STAGE"), batch: e("BATCH"),
    dealBookings: e("DEAL_BOOKINGS"), dealStage: e("DEAL_STAGE"), lostCrmStage: e("LOST_CRM_STAGE"), demoStage: e("DEMO_STAGE"), bookingsSecret: e("BOOKINGS_SECRET"),
    types: e("TYPES"), typeField: e("TYPE_FIELD"), segmentTypes: e("SEGMENT_TYPES"),
    anthropicKey: e("ANTHROPIC_API_KEY"), enrichDays: e("ENRICH_DAYS"), phoneCallingCode: e("PHONE_CALLING_CODE"),
    chatChannelId: e("CHAT_ID"), chatToken: e("CHAT_TOKEN"), chatMention: e("CHAT_MENTION"), chatHost: e("CHAT_HOST"),
    remindTo: e("REMIND_TO"), remindHours: e("REMIND_HOURS"), timeZone: e("TIME_ZONE"),
  };
  console.log(JSON.stringify(o));')
settings crm "$json"
note "$([ "$dry" = true ] && echo 'dry run: nothing is written, see --report' || echo 'live')"
remind_to=$(env_raw CRM_SYNC_REMIND_TO)
remind_hours=$(env_raw CRM_SYNC_REMIND_HOURS)
if [ -n "$remind_to" ]; then
  note "outstanding tasks email: weekdays at 8:00 to $remind_to (tasks To do after ${remind_hours:-48} hours)"
  [ -n "$(env_raw SMTP_PASSWORD)" ] || note "no SMTP_PASSWORD: the email can't be sent"
else
  note "outstanding tasks email: off (CRM_SYNC_REMIND_TO)"
fi

echo "Apps..."
dc exec -T n8n node /opt/provisioning/crmsync/setup.js | sed 's/^/  /' || die "app setup failed"

echo "Workflows..."
dc exec -T n8n n8n import:workflow --separate --input=/opt/provisioning/crmsync/workflows >/dev/null 2>&1 || die "importing the workflows failed"
for id in "${WF[@]}"; do
  if ! out=$(dc exec -T n8n n8n publish:workflow --id="$id" 2>&1); then
    printf '%s\n' "$out" | grep -iv 'license' | tail -3 >&2
    die "publishing $id failed"
  fi
done
dc restart n8n >/dev/null   # registers the published schedule and webhook
note "running every 5 minutes"

cat <<EOF

Done. The first pass runs within 5 minutes. See what it did (or would do):
  scripts/setup-crm-sync.sh --report
EOF
