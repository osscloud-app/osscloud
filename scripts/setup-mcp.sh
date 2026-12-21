#!/usr/bin/env bash
# Set up this workspace's AI assistant: the MCP server that Claude, ChatGPT,
# Copilot Studio and VS Code connect to (stack/mcp/, docs/ASSISTANT.md).
# Safe to re-run.
#
#   scripts/setup-mcp.sh                       # in the workspace folder, with "assistant" in COMPOSE_PROFILES
#   scripts/setup-mcp.sh --show-secret [app]   # only print one AI app's OAuth client secret; changes nothing
#                                              # app: claude (default), chatgpt, copilot or vscode
#
# 1. Authentik: picks up the AI apps' OAuth clients (stack-sso.yaml) and
#    checks that they're there.
# 2. Chat: the Assistant bot, its token, and a token of the provisioner's
#    for reading channels (MCP_CHAT_*).
# 3. Booking: the read-only database role mcp_calcom, n8n's credentials for
#    it and for the webhook secret, and the "Assistant · Bookings" workflow.
# 4. Email marketing: Mautic's API switched on (basic auth) and the
#    mautic-api user the assistant signs in as (stack/mcp/setup/mautic-api.mjs).
# 5. Starts the server and says which apps' tools are on, and for those that
#    aren't, which key to make in which app.
#
# Afterwards: give people "AI assistant" in People, and add the connector
# in each AI app (docs/ASSISTANT.md).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"
env_raw() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
# Each AI app: name, client ID, MCP path, secret in .env.
APPS="claude:mcp:mcp:MCP_OIDC_SECRET chatgpt:mcp-chatgpt:chatgpt:MCP_CHATGPT_OIDC_SECRET copilot:mcp-copilot:copilot:MCP_COPILOT_OIDC_SECRET vscode:mcp-vscode:vscode:MCP_VSCODE_OIDC_SECRET"
# --show-secret [app]: print that app's client secret and exit before any setup step.
if [ "${1:-}" = "--show-secret" ]; then
  want=${2:-claude}; key=""
  for a in $APPS; do IFS=: read -r name _ _ var <<<"$a"; [ "$name" = "$want" ] && key=$var; done
  [ -n "$key" ] || die "unknown app \"$want\": use claude, chatgpt, copilot or vscode"
  secret=$(env_raw "$key" || true)
  [ -n "$secret" ] || die "$key is missing from .env: run scripts/gen-secrets.sh --add-missing"
  printf '%s\n' "$secret"
  exit 0
fi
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
on() { case ",$(env_raw COMPOSE_PROFILES)," in *,"$1",*) return 0 ;; *) return 1 ;; esac; }

on assistant || die "add assistant to COMPOSE_PROFILES in .env first"
for k in MCP_OIDC_SECRET MCP_N8N_SECRET MCP_CALCOM_DB_PASSWORD; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done
DOMAIN=$(env_get DOMAIN)
MCP_HOST=$(env_get MCP_HOST); MCP_HOST=${MCP_HOST:-mcp.$DOMAIN}
AUTH_HOST=$(env_get AUTH_HOST)
running notify || die "notify isn't running (it runs the checks here): docker compose up -d notify"
# fetch() from inside the workspace network, in the notify container's Node.
inside() { dc exec -T notify node --input-type=module -e "$1"; }

# 1) Authentik --------------------------------------------------------------------
echo "Authentik..."
# Its blueprints read the STACK_MCP_*_OIDC_SECRET values and STACK_MCP_HOST
# from the container's environment: recreate only Authentik if one is new to it.
stale=0
for a in $APPS; do
  IFS=: read -r _ _ _ var <<<"$a"
  [ -n "$(env_raw "$var")" ] || continue
  dc exec -T authentik-worker sh -c "[ -n \"\$STACK_$var\" ]" 2>/dev/null || stale=1
done
if [ "$stale" = 1 ]; then
  dc up -d --no-deps authentik-server authentik-worker >/dev/null
  note "restarted Authentik to give it the assistant's client secrets"
fi
for a in $APPS; do
  IFS=: read -r name id _ var <<<"$a"
  [ -n "$(env_raw "$var")" ] || { note "$name: off ($var is empty)"; continue; }
  ok=0
  for _ in $(seq 1 40); do
    if inside "const r = await fetch('http://authentik-server:9000/application/o/$id/.well-known/openid-configuration', { headers: { Host: '$AUTH_HOST' } }); process.exit(r.ok ? 0 : 1)" 2>/dev/null; then ok=1; break; fi
    sleep 5
  done
  [ "$ok" = 1 ] || die "Authentik has no \"$id\" client yet. In Authentik's admin (System -> Blueprints), apply \"OSS stack - app SSO\" and then \"OSS stack - provisioning\" (check their last-applied time), and re-run this."
  note "$name: OAuth client \"$id\" is there"
done

# 2) Chat -----------------------------------------------------------------------
if running mattermost; then
  echo "Chat (Mattermost)..."
  mm() { dc exec -T mattermost mmctl --local "$@"; }
  team=$(env_get MCP_CHAT_TEAM)
  [ -n "$team" ] || team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
  [ -n "$team" ] || die "Chat has no team yet: run scripts/setup-provisioning.sh first"
  # Mattermost's API as <token>: the token and the JSON body go in on stdin,
  # never on a command line. Prints the answer; fails on an HTTP error.
  mmapi() {   # token method path [json]
    { printf '%s\n' "$1"; printf '%s' "${4:-}"; } | dc exec -T notify node --input-type=module -e "
      const { readFileSync } = await import('node:fs');
      const [t, ...rest] = readFileSync(0, 'utf8').split('\n');
      const body = rest.join('\n');
      const r = await fetch('http://mattermost:8065/api/v4' + process.argv[2], {
        method: process.argv[1], body: body || undefined,
        headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' } });
      process.stdout.write(await r.text());
      process.exit(r.ok ? 0 : 1);" "$2" "$3"
  }
  jget() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1], {"d": d}) or "")' "$1"; }
  # The provisioner's token for reading channels (made locally by mmctl).
  reader=$(env_raw MCP_CHAT_ADMIN_TOKEN)
  if [ -z "$reader" ] || ! mmapi "$reader" GET /users/me >/dev/null 2>&1; then
    mm user search provisioner 2>/dev/null | grep '^username: provisioner' >/dev/null || die "no provisioner account in Chat: run scripts/setup-provisioning.sh first"
    for t in $(mm token list provisioner 2>/dev/null | grep 'mcp-reader' | cut -d: -f1); do mm token revoke "$t" >/dev/null 2>&1 || true; done
    reader=$(mm token generate provisioner mcp-reader --json 2>/dev/null | sed -n 's/.*"token": *"\([a-z0-9]*\)".*/\1/p' | head -1)
    [ -n "$reader" ] || die "couldn't make a Mattermost token for the assistant"
    set_env MCP_CHAT_ADMIN_TOKEN "$reader"; note "new provisioner token for reading channels"
  fi
  # The Assistant bot, through the API.
  botid=$(mmapi "$reader" GET '/bots?include_deleted=true&per_page=200' | jget '[b["user_id"] for b in d if b["username"] == "assistant"][0] if any(b["username"] == "assistant" for b in d) else ""')
  if [ -z "$botid" ]; then
    botid=$(mmapi "$reader" POST /bots '{"username":"assistant","display_name":"Assistant","description":"Posts what people send from the AI assistant; each post says who it is for"}' | jget 'd["user_id"]')
    [ -n "$botid" ] || die "couldn't make the Assistant bot in Chat"
    note "created the Assistant bot"
  else
    mmapi "$reader" POST "/bots/$botid/enable" >/dev/null 2>&1 || true
  fi
  mm team users add "$team" assistant >/dev/null 2>&1 || true
  bot=$(env_raw MCP_CHAT_BOT_TOKEN)
  if [ -z "$bot" ] || ! mmapi "$bot" GET /users/me >/dev/null 2>&1; then
    for t in $(mmapi "$reader" GET "/users/$botid/tokens?per_page=200" | jget '" ".join(x["id"] for x in d if x.get("description") == "mcp-assistant")'); do
      mmapi "$reader" POST /users/tokens/revoke "{\"token_id\":\"$t\"}" >/dev/null 2>&1 || true
    done
    bot=$(mmapi "$reader" POST "/users/$botid/tokens" '{"description":"mcp-assistant"}' | jget 'd["token"]')
    [ -n "$bot" ] || die "couldn't make a token for the Assistant bot"
    set_env MCP_CHAT_BOT_TOKEN "$bot"; note "new token for the Assistant bot"
  fi
  set_env MCP_CHAT_TEAM "$team"
  note "team $team"
fi

# 3) Booking --------------------------------------------------------------------
if running calcom && running n8n; then
  echo "Booking (Cal.com through n8n)..."
  pass=$(env_raw MCP_CALCOM_DB_PASSWORD)
  [[ "$pass" =~ ^[A-Za-z0-9]+$ ]] || die "MCP_CALCOM_DB_PASSWORD must be letters and digits only"
  dc exec -T postgres psql -U postgres -d calcom -Atc "select 1 from information_schema.tables where table_name = 'Booking'" 2>/dev/null | grep 1 >/dev/null \
    || die "Cal.com hasn't made its tables yet: open Booking once, then re-run"
  # Read only, and only the columns the workflow reads.
  printf '%s\n' \
    "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mcp_calcom') THEN CREATE ROLE mcp_calcom LOGIN; END IF; END \$\$;" \
    "ALTER ROLE mcp_calcom WITH LOGIN PASSWORD '$pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;" \
    "ALTER ROLE mcp_calcom SET default_transaction_read_only = on;" \
    "GRANT CONNECT ON DATABASE calcom TO mcp_calcom;" \
    "GRANT USAGE ON SCHEMA public TO mcp_calcom;" \
    'GRANT SELECT (id, uid, title, "startTime", "endTime", status, location, metadata, "userId", "eventTypeId", "createdAt", "updatedAt", responses) ON "Booking" TO mcp_calcom;' \
    'GRANT SELECT (id, name, email, "bookingId") ON "Attendee" TO mcp_calcom;' \
    'GRANT SELECT (id, title, slug, length, hidden, "userId", "teamId", "schedulingType") ON "EventType" TO mcp_calcom;' \
    'GRANT SELECT ("userId", "eventTypeId") ON "Host" TO mcp_calcom;' \
    'GRANT SELECT (id, name, email, username, locked) ON users TO mcp_calcom;' |
    dc exec -T postgres psql -q -U postgres -d calcom -v ON_ERROR_STOP=1 >/dev/null
  note "database role mcp_calcom (read only: bookings, booking answers, guests, event types)"
  # n8n's credentials, as provisioning makes its own (import encrypts them).
  MCP_N8N_SECRET=$(env_raw MCP_N8N_SECRET) MCP_CALCOM_DB_PASSWORD=$pass python3 -c '
import json, os
print(json.dumps([
  {"id": "assistant-webhook-secret", "name": "Assistant webhook secret", "type": "httpHeaderAuth",
   "data": {"name": "X-Assistant-Secret", "value": os.environ["MCP_N8N_SECRET"]}},
  {"id": "assistant-db-calcom", "name": "Booking database (assistant, read-only)", "type": "postgres",
   "data": {"host": "postgres", "database": "calcom", "user": "mcp_calcom", "password": os.environ["MCP_CALCOM_DB_PASSWORD"],
            "port": 5432, "ssl": "disable", "allowUnauthorizedCerts": False}},
]))' | dc exec -T n8n sh -c 'umask 077; cat > /home/node/.n8n/assistant-credentials.json; n8n import:credentials --input=/home/node/.n8n/assistant-credentials.json >/dev/null 2>&1; s=$?; rm -f /home/node/.n8n/assistant-credentials.json; exit $s' \
    || die "importing n8n credentials failed"
  dc exec -T n8n n8n import:workflow --separate --input=/opt/assistant >/dev/null 2>&1 || die "importing the assistant's n8n workflows failed"
  for f in stack/n8n/assistant/*.json; do
    id=$(basename "$f" .json)
    dc exec -T n8n n8n publish:workflow --id="$id" >/dev/null 2>&1 || die "publishing $id failed"
  done
  dc restart n8n >/dev/null   # registers the published webhooks
  note "workflow \"Assistant · Bookings\" published"
fi

# 4) Email marketing ------------------------------------------------------------
mphp() { dc exec -T -u www-data mautic-web "$@"; }
if on marketing && running mautic-web && mphp php -r 'include "/var/www/html/config/local.php"; exit(empty($parameters["site_url"]) ? 1 : 0);' 2>/dev/null; then
  echo "Email marketing..."
  [ -n "$(env_raw MAUTIC_API_PASSWORD)" ] || die "MAUTIC_API_PASSWORD is missing from .env: run scripts/gen-secrets.sh --add-missing"
  mphp php -r '
    $file = "/var/www/html/config/local.php"; include $file;
    if (empty($parameters["api_enabled"]) || empty($parameters["api_enable_basic_auth"])) {
      $parameters["api_enabled"] = true; $parameters["api_enable_basic_auth"] = true;
      file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
      echo "  API switched on\n";
    }'
  mphp php /var/www/html/bin/console cache:clear >/dev/null 2>&1 || true
  printf '%s\n%s\n%s\n%s\n' "$(env_get MKT_HOST)" "$DOMAIN" "$(env_get MAUTIC_ADMIN_PASSWORD)" "$(env_get MAUTIC_API_PASSWORD)" \
    | dc exec -T notify node --input-type=module -e "$(cat stack/mcp/setup/mautic-api.mjs)" \
    | sed 's/^/  /' || die "couldn't set up Mautic's mautic-api user (Mautic's admin password in .env?)"
elif on marketing; then
  note "Email marketing isn't set up yet: run scripts/setup-mautic.sh, then this again"
fi

# 5) Start and report ----------------------------------------------------------------
echo "Starting the assistant's server..."
dc up -d --no-deps --quiet-pull mcp-init >/dev/null 2>&1 || true
dc up -d --no-deps --quiet-pull mcp >/dev/null
for _ in $(seq 1 20); do healthy mcp && break; sleep 3; done
healthy mcp || { dc logs --tail 30 mcp >&2; die "the MCP server didn't come up (logs above)"; }
note "$(dc logs --tail 20 mcp 2>/dev/null | grep -o 'apps set up: .*' | tail -1)"
# Recreates caddy and launcher-photos if they started before "assistant" was
# in COMPOSE_PROFILES, so People lists AI assistant.
for s in caddy launcher-photos; do
  running "$s" || continue
  case ",$(dc exec -T "$s" printenv COMPOSE_PROFILES 2>/dev/null)," in
    *,assistant,*) ;;
    *) dc up -d --no-deps "$s" >/dev/null && note "recreated $s so People lists AI assistant" ;;
  esac
done

missing() { [ -z "$(env_raw "$1")" ]; }
echo "Apps without tools yet (paste the key into .env, then: docker compose up -d mcp):"
any=0
if on crm && missing TWENTY_API_KEY; then note "CRM: TWENTY_API_KEY (Twenty -> Settings -> APIs & Webhooks)"; any=1; fi
if on pm && { missing PLANE_TOKEN || missing PLANE_WORKSPACE; }; then note "Projects: PLANE_TOKEN and PLANE_WORKSPACE (Plane, as a workspace admin -> Profile settings -> API tokens; the slug from the URL)"; any=1; fi
if on sign && missing DOCUMENSO_API_TOKEN; then note "Sign: DOCUMENSO_API_TOKEN (Documenso -> Team settings -> API tokens)"; any=1; fi
if on status && missing KENER_API_KEY; then note "Status page: KENER_API_KEY (Kener -> Manage -> API keys)"; any=1; fi
if on flows && missing N8N_API_KEY; then note "Automations: N8N_API_KEY (n8n -> Settings -> n8n API)"; any=1; fi
if on helpdesk && missing HELPDESK_API_TOKEN; then note "Help desk: run scripts/setup-helpdesk.sh"; any=1; fi
if on tables && { missing TABLES_API_KEY || missing TABLES_SPACE_ID; }; then note "Tables: run scripts/setup-tables.sh"; any=1; fi
if on links && missing LINKS_API_KEY; then note "Links: run scripts/setup-links.sh"; any=1; fi
[ "$any" = 1 ] || note "none"

echo
echo "Connector details for each AI app (docs/ASSISTANT.md says where they go):"
for a in $APPS; do
  IFS=: read -r name id path var <<<"$a"
  [ -n "$(env_raw "$var")" ] || continue
  note "$name: URL https://$MCP_HOST/$path  Client ID $id  Client secret: scripts/setup-mcp.sh --show-secret $name"
done
note "Sign-in (for apps that ask): https://$AUTH_HOST/application/o/authorize/  Token: https://$AUTH_HOST/application/o/token/"
echo "Then give people \"AI assistant\" in People."
