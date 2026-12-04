#!/usr/bin/env bash
# Set up this workspace's Help desk (Libredesk). Safe to re-run.
#
#   scripts/setup-helpdesk.sh     # in the workspace folder, with "helpdesk" in COMPOSE_PROFILES
#
# 1. Postgres: the "helpdesk" role and database (made by initdb, or here if
#    missing).
# 2. Starts Libredesk and its Redis, and makes new tickets' references short
#    random codes like K7Q2MX (stack/helpdesk/reference-number.sql). Re-run
#    this after a Libredesk upgrade.
# 3. Then (stack/helpdesk/setup.mjs, run in the notify container):
#    - n8n's API key, saved as HELPDESK_API_TOKEN;
#    - the address, name and time zone;
#    - agent notification mail through SES;
#    - sign-in through Authentik;
#    - the help center;
#    - the chat inboxes: the website's, and the web app's when
#      HELPDESK_APP_EMBED_ORIGINS is set (UUIDs saved as
#      HELPDESK_WEBSITE_INBOX / HELPDESK_APP_INBOX);
#    - the "we got your message" reply;
#    - AI through Claude, if HELPDESK_ANTHROPIC_API_KEY is set.
#
# Afterwards: scripts/setup-provisioning.sh (so People can give the Help
# desk), connect the support mailbox in Libredesk (Admin -> Inboxes), and
# paste the widget snippets this prints into the website and app.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"

# .env values, with ${OTHER} references expanded (e.g. support.${DOMAIN}).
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
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q "$1")" 2>/dev/null)" = healthy ]; }

case ",$(env_raw COMPOSE_PROFILES)," in
  *,helpdesk,*) ;;
  *) die "add helpdesk to COMPOSE_PROFILES in .env first" ;;
esac
for k in HELPDESK_DB_PASSWORD HELPDESK_ENCRYPTION_KEY HELPDESK_OIDC_SECRET HELPDESK_ADMIN_PASSWORD; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done
[ "$(env_raw HELPDESK_ENCRYPTION_KEY | tr -d '\n' | wc -c | tr -d ' ')" = 32 ] || die "HELPDESK_ENCRYPTION_KEY must be exactly 32 characters"
HELPDESK_HOST=$(env_get HELPDESK_HOST); HELPDESK_HOST=${HELPDESK_HOST:-support.$(env_get DOMAIN)}

echo "Database..."
running postgres || die "Postgres isn't running"
# The password goes in on stdin, never on a command line. gen-secrets makes
# it hex, so it needs no quoting.
db_pass=$(env_raw HELPDESK_DB_PASSWORD)
[[ "$db_pass" =~ ^[A-Za-z0-9]+$ ]] || die "HELPDESK_DB_PASSWORD must be letters and digits only"
printf '%s\n' \
  "SELECT 'CREATE ROLE helpdesk LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk') \\gexec" \
  "ALTER ROLE helpdesk PASSWORD '$db_pass';" \
  "SELECT 'CREATE DATABASE helpdesk OWNER helpdesk' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'helpdesk') \\gexec" |
  dc exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null
note "role and database \"helpdesk\" ready"

echo "Starting Libredesk..."
# --no-deps: start only these two, without recreating their dependencies.
dc up -d --no-deps --quiet-pull helpdesk-redis
for _ in $(seq 1 20); do healthy helpdesk-redis && break; sleep 2; done
dc up -d --no-deps --quiet-pull helpdesk
for _ in $(seq 1 60); do healthy helpdesk && break; sleep 3; done
healthy helpdesk || { dc logs --tail 30 helpdesk >&2; die "Libredesk didn't come up (logs above)"; }
note "Libredesk is up"
# Ticket references: random codes. Runs after Libredesk has made (or
# upgraded) its schema, and replaces its function; the owner stays "helpdesk".
dc exec -T postgres psql -q -U postgres -d helpdesk -v ON_ERROR_STOP=1 < stack/helpdesk/reference-number.sql >/dev/null
note "ticket references: random codes like K7Q2MX"
running notify || die "notify isn't running (it runs the setup steps): docker compose up -d notify"

echo "Libredesk settings..."
# Settings as JSON on stdin (secrets through python3's environment only,
# never a command line).
out=$(
  HD_HOST=$HELPDESK_HOST HD_AUTH=$(env_get AUTH_HOST) HD_COMPANY=$(env_get COMPANY_NAME) \
  HD_ADMIN=$(env_raw HELPDESK_ADMIN_PASSWORD) HD_TOKEN=$(env_raw HELPDESK_API_TOKEN) HD_OIDC=$(env_raw HELPDESK_OIDC_SECRET) \
  HD_SMTP_HOST=$(env_get SMTP_HOST) HD_SMTP_PORT=$(env_get SMTP_PORT) HD_SMTP_USER=$(env_raw SMTP_USER) \
  HD_SMTP_PASS=$(env_raw SMTP_PASSWORD) HD_SMTP_FROM=$(env_get SMTP_FROM) HD_SMTP_NAME=$(env_get SMTP_FROM_NAME) \
  HD_AI=$(env_raw HELPDESK_ANTHROPIC_API_KEY) HD_EMBED=$(env_get HELPDESK_EMBED_ORIGINS) \
  HD_APP_EMBED=$(env_get HELPDESK_APP_EMBED_ORIGINS) HD_SITE_INBOX=$(env_get HELPDESK_WEBSITE_INBOX) \
  HD_APP_INBOX=$(env_get HELPDESK_APP_INBOX) HD_TZ=$(env_get TIME_ZONE) python3 -c '
import json, os
e = os.environ
embed = e["HD_EMBED"].split()
print(json.dumps({
  "host": e["HD_HOST"], "authHost": e["HD_AUTH"], "company": e["HD_COMPANY"] or "Our company",
  "adminPassword": "Helpdesk-" + e["HD_ADMIN"], "token": e["HD_TOKEN"], "oidcSecret": e["HD_OIDC"],
  "smtp": {"host": e["HD_SMTP_HOST"], "port": e["HD_SMTP_PORT"], "user": e["HD_SMTP_USER"],
           "password": e["HD_SMTP_PASS"], "from": e["HD_SMTP_FROM"], "fromName": e["HD_SMTP_NAME"]},
  "timezone": e["HD_TZ"] or "UTC", "anthropicKey": e["HD_AI"],
  "website": embed[0] if embed else "", "embedOrigins": embed,
  "appEmbedOrigins": e["HD_APP_EMBED"].split(),
  "websiteInbox": e["HD_SITE_INBOX"], "appInbox": e["HD_APP_INBOX"],
  "chatTemplate": json.load(open("stack/helpdesk/chat-inbox.json")),
}))' | dc exec -T notify node --input-type=module -e "$(cat stack/helpdesk/setup.mjs)"
) && rc=0 || rc=$?

# Save n8n's new key even if a later step failed.
token=$(printf '%s' "$out" | python3 -c 'import json,sys
try: print(json.loads(sys.stdin.read().strip().splitlines()[-1]).get("token", ""))
except Exception: print("")')
if [ -n "$token" ]; then
  set_env HELPDESK_API_TOKEN "$token"
  note "n8n's API key saved as HELPDESK_API_TOKEN"
fi
result() { printf '%s' "$out" | python3 -c 'import json,sys
try:
  v = json.loads(sys.stdin.read().strip().splitlines()[-1])
  for k in sys.argv[1].split("."): v = v.get(k, "")
  print(v)
except Exception: print("")' "$1"; }
widget=$(result widget)
app_widget=$(result appWidget)
# Remember which chat inbox is which (by UUID: names change in the admin).
for pair in website:HELPDESK_WEBSITE_INBOX app:HELPDESK_APP_INBOX; do
  uuid=$(result "inboxes.${pair%%:*}")
  if [ -n "$uuid" ] && [ "$uuid" != "$(env_get "${pair#*:}")" ]; then
    set_env "${pair#*:}" "$uuid"
    note "${pair#*:} saved"
  fi
done

case "$rc" in
  0) ;;
  3) die "no API key, and Libredesk only takes sign-in through Authentik now. To redo the settings:
  HELPDESK_FORCE_LOCAL_LOGIN=true in .env, docker compose up -d --no-deps helpdesk, re-run this, then remove it" ;;
  4) echo
     echo "Sign-in through Authentik isn't on yet: Libredesk couldn't reach Authentik's \"Help desk\" client."
     echo "Check that Authentik is up and its \"OSS stack - app SSO\" blueprint applied (last-applied time after"
     echo "its restart), and that https://$(env_get AUTH_HOST) answers from this server; then re-run this." ;;
  *) die "Libredesk's settings didn't finish (above)" ;;
esac

echo
echo "Done. Agents: the \"Help desk\" icon in the hub (People: give them the Help desk; run"
echo "scripts/setup-provisioning.sh first if HELPDESK_API_TOKEN was just saved)."
echo "Customers: https://$HELPDESK_HOST (help center). Website chat: paste this before </body>"
echo "on the company's website:"
echo
printf '%s\n' "${widget:-  (no chat inbox found)}"
echo
if [ -n "$app_widget" ]; then
  echo "App chat: paste this before </body> in the web app's signed-in and sign-in pages:"
  echo
  printf '%s\n' "$app_widget"
  echo
fi
echo "Email: in the Help desk, Admin -> Inboxes -> New -> Email, connect the support mailbox; then"
echo "open each chat inbox and pick it as the conversation continuity email inbox."
echo "If $HELPDESK_HOST is new: 'docker compose up -d caddy authentik-server authentik-worker --no-deps',"
echo "and in the platform checkout add it to edge/workspaces.list and run scripts/edge-sync.sh."
