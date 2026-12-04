#!/usr/bin/env bash
# Set up this workspace's status page (Kener). Safe to re-run.
#
#   scripts/setup-status.sh     # in the workspace folder, with "status" in COMPOSE_PROFILES
#
# 1. Postgres: the "kener" role and database (made by initdb, or here when
#    missing).
# 2. Chat alerts: a public "Status alerts" channel in the workspace's team
#    and an incoming webhook into it, owned by the provisioner account (made
#    by setup-provisioning.sh). Saved as STATUS_MATTERMOST_WEBHOOK; use it as
#    a Slack-type trigger in Kener (Manage -> Triggers).
# 3. Starts Kener and its Redis, then (stack/status/setup.mjs, inside the
#    container): the break-glass local admin status-admin@<DOMAIN>, branding,
#    removes Kener's demo checks, the "Status editor" role, and sign-in
#    through Authentik.
#
# Checks, alerts and incidents are then managed in Kener itself: the
# "Status page" icon in the hub (admins only).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"

# .env values, with ${OTHER} references expanded (e.g. status.${DOMAIN}).
env_raw() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
env_get() {
  local v; v=$(env_raw "$1")
  local i=0
  while [[ "$v" =~ \$\{([A-Z0-9_]+)\} ]] && [ $i -lt 5 ]; do
    v=${v//"\${${BASH_REMATCH[1]}}"/$(env_raw "${BASH_REMATCH[1]}")}
    i=$((i + 1))
  done
  printf '%s' "$v"
}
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

case ",$(env_raw COMPOSE_PROFILES)," in
  *,status,*) ;;
  *) die "add status to COMPOSE_PROFILES in .env first" ;;
esac
for k in KENER_SECRET_KEY KENER_DB_PASSWORD KENER_OIDC_SECRET KENER_ADMIN_PASSWORD; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done
STATUS_HOST=$(env_get STATUS_HOST); STATUS_HOST=${STATUS_HOST:-status.$(env_get DOMAIN)}

echo "Database..."
running postgres || die "Postgres isn't running"
# The password goes in on stdin, never on a command line. gen-secrets makes
# it hex, so it needs no quoting.
db_pass=$(env_raw KENER_DB_PASSWORD)
[[ "$db_pass" =~ ^[A-Za-z0-9]+$ ]] || die "KENER_DB_PASSWORD must be letters and digits only"
printf '%s\n' \
  "SELECT 'CREATE ROLE kener LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kener') \\gexec" \
  "ALTER ROLE kener PASSWORD '$db_pass';" \
  "SELECT 'CREATE DATABASE kener OWNER kener' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'kener') \\gexec" |
  dc exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null
note "role and database \"kener\" ready"

echo "Chat alerts..."
if [ -n "$(env_raw STATUS_MATTERMOST_WEBHOOK)" ]; then
  note "STATUS_MATTERMOST_WEBHOOK is set, left as is"
elif ! running mattermost; then
  note "Chat isn't running here: no Chat alerts (email alerts can still be set up in Kener)"
else
  mm() { dc exec -T mattermost /mattermost/bin/mmctl --local "$@"; }
  for _ in $(seq 1 40); do mm system status >/dev/null 2>&1 && break; sleep 3; done
  mm system status >/dev/null 2>&1 || die "Mattermost isn't answering"
  team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
  [ -n "$team" ] || die "Chat has no team yet: run scripts/setup-provisioning.sh first"
  mm user search provisioner 2>/dev/null | grep '^username: provisioner' >/dev/null \
    || die "Chat has no provisioner account yet: run scripts/setup-provisioning.sh first"
  if ! mm channel search --team "$team" status-alerts >/dev/null 2>&1; then
    mm channel create --team "$team" --name status-alerts --display-name "Status alerts" \
      --purpose "Alerts from the status page when a check fails or recovers" >/dev/null
    note "created channel Status alerts in team $team"
  fi
  mm channel users add "$team:status-alerts" provisioner >/dev/null 2>&1 || true
  json_id() { sed -n 's/^ *"id": *"\([a-z0-9]*\)".*/\1/p' | head -1; }
  channel_id=$(mm channel search --team "$team" status-alerts --json 2>/dev/null | json_id)
  user_id=$(mm user search provisioner --json 2>/dev/null | json_id)
  [ -n "$channel_id" ] && [ -n "$user_id" ] || die "couldn't look up the channel or the provisioner account"
  id=$(mm webhook create-incoming --channel "$channel_id" --user "$user_id" \
         --display-name "Status page" --description "Kener (scripts/setup-status.sh)" \
         --lock-to-channel --json 2>/dev/null | sed -n 's/.*"id": *"\([a-z0-9]*\)".*/\1/p' | head -1)
  [ -n "$id" ] || die "couldn't make the Chat webhook"
  set_env STATUS_MATTERMOST_WEBHOOK "http://mattermost:8065/hooks/$id"
  note "webhook saved as STATUS_MATTERMOST_WEBHOOK"
fi

echo "Starting Kener..."
# --no-deps: start only these two, not their dependencies.
dc up -d --no-deps --quiet-pull status-redis
for _ in $(seq 1 20); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q status-redis)" 2>/dev/null)" = healthy ] && break
  sleep 2
done
dc up -d --no-deps --quiet-pull status
ok=0
for _ in $(seq 1 60); do
  if dc exec -T status curl -fsS http://localhost:3000/healthcheck 2>/dev/null | grep '"db":true,"redis":true' >/dev/null; then ok=1; break; fi
  sleep 3
done
[ "$ok" = 1 ] || { dc logs --tail 30 status >&2; die "Kener didn't come up (logs above)"; }
note "Kener is up"

echo "Kener settings..."
# Settings as JSON on stdin (secrets through the environment of python3
# only, never a command line).
KA_EMAIL="status-admin@$(env_get DOMAIN)" KA_PASS=$(env_raw KENER_ADMIN_PASSWORD) \
KA_COMPANY=$(env_get COMPANY_NAME) KA_HOST=$STATUS_HOST KA_AUTH=$(env_get AUTH_HOST) \
KA_OIDC=$(env_raw KENER_OIDC_SECRET) python3 -c '
import json, os
e = os.environ
print(json.dumps({"adminEmail": e["KA_EMAIL"], "adminPassword": e["KA_PASS"],
  "companyName": e["KA_COMPANY"] or "Our", "statusHost": e["KA_HOST"],
  "authHost": e["KA_AUTH"], "oidcSecret": e["KA_OIDC"]}))' |
  dc exec -T status node --input-type=module -e "$(cat stack/status/setup.mjs)" && rc=0 || rc=$?
case "$rc" in
  0) ;;
  3) note "already set up: Kener only takes sign-in through Authentik, so its settings were left as they are"
     note "(to redo them: KENER_FORCE_LOCAL_LOGIN=true in .env, docker compose up -d status, re-run, then remove it)" ;;
  *) die "Kener's settings didn't finish (above)" ;;
esac

echo
echo "Done. Public page: https://$STATUS_HOST   Admin: the \"Status page\" icon in the hub,"
echo "or https://$STATUS_HOST/manage. Add checks there (Monitors), then a Slack-type trigger"
echo "with the STATUS_MATTERMOST_WEBHOOK address (Triggers) and alerts on the checks (Alerts)."
echo "If $STATUS_HOST is new: 'docker compose up -d caddy' (Caddy reads STATUS_HOST at start),"
echo "and in the platform checkout add it to edge/workspaces.list and run scripts/edge-sync.sh."
