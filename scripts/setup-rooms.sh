#!/usr/bin/env bash
# Set up Deal rooms' links to the workspace's other apps. Safe to re-run.
#
#   scripts/setup-rooms.sh      # in the workspace folder, with "rooms" in COMPOSE_PROFILES
#
# Chat: the "Deal rooms" bot and its token (ROOMS_CHAT_BOT_TOKEN, ROOMS_CHAT_TEAM),
#   a team admin, so it can bring archived room channels back. The bot makes
#   a channel per room, adds people, posts the customer's messages there and
#   relays the team's replies back to the room. A token of the
#   provisioner's (ROOMS_CHAT_ADMIN_TOKEN, a system admin) sets this up; rooms
#   gets it as ROOMS_CHAT_SECTIONS_TOKEN only to put room channels in people's
#   "Deal Rooms" and "Customers" sidebar sections, and not at all with
#   ROOMS_CHAT_SECTIONS=off. Also the /room command in Chat (won,
#   lost, close, reopen: ROOMS_CHAT_COMMAND_TOKEN); stack/mattermost.yaml
#   lets Chat call the rooms service for it.
# Help desk: support questions from rooms' Support tabs go to its email
#   inbox (ROOMS_HELPDESK_INBOX, the first email inbox unless set) through a
#   "Deal rooms" user whose role only reads and writes conversations,
#   messages (as the customer too) and contacts (ROOMS_HELPDESK_TOKEN); its
#   webhook brings the team's answers back (ROOMS_HELPDESK_WEBHOOK_SECRET).
#   Uses HELPDESK_API_TOKEN from setup-helpdesk.sh to set these up.
# Booking: a read-only database role (rooms_calcom, ROOMS_CALCOM_DB_PASSWORD)
#   that can read people's emails, time zones and availability schedules,
#   for sellers' working hours.
# Sign-in: Authentik's gate for the staff pages (/manage) on ROOMS_HOST,
#   which may be on the company's own domain.
# Then restarts rooms and says which links are on.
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
on() { case ",$(env_raw COMPOSE_PROFILES)," in *,"$1",*) return 0 ;; *) return 1 ;; esac; }

on rooms || die "add rooms to COMPOSE_PROFILES in .env first"

if running mattermost; then
  echo "Chat (Mattermost)..."
  running notify || die "notify isn't running (it makes the API calls): docker compose up -d notify"
  mm() { dc exec -T mattermost mmctl --local "$@"; }
  team=$(env_raw ROOMS_CHAT_TEAM)
  [ -n "$team" ] || team=$(env_raw MCP_CHAT_TEAM)
  [ -n "$team" ] || team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
  [ -n "$team" ] || die "Chat has no team yet: run scripts/setup-provisioning.sh first"
  # Mattermost's API as <token>; the token and body go in on stdin.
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
  # The provisioner's token (made locally by mmctl).
  admin=$(env_raw ROOMS_CHAT_ADMIN_TOKEN)
  if [ -z "$admin" ] || ! mmapi "$admin" GET /users/me >/dev/null 2>&1; then
    mm user search provisioner 2>/dev/null | grep '^username: provisioner' >/dev/null || die "no provisioner account in Chat: run scripts/setup-provisioning.sh first"
    for t in $(mm token list provisioner 2>/dev/null | grep 'rooms-admin' | cut -d: -f1); do mm token revoke "$t" >/dev/null 2>&1 || true; done
    admin=$(mm token generate provisioner rooms-admin --json 2>/dev/null | sed -n 's/.*"token": *"\([a-z0-9]*\)".*/\1/p' | head -1)
    [ -n "$admin" ] || die "couldn't make a Mattermost token for Deal rooms"
    set_env ROOMS_CHAT_ADMIN_TOKEN "$admin"; note "new provisioner token for Deal rooms"
  fi
  botid=$(mmapi "$admin" GET '/bots?include_deleted=true&per_page=200' | jget '[b["user_id"] for b in d if b["username"] == "deal-rooms"][0] if any(b["username"] == "deal-rooms" for b in d) else ""')
  if [ -z "$botid" ]; then
    botid=$(mmapi "$admin" POST /bots '{"username":"deal-rooms","display_name":"Deal rooms","description":"Relays messages between deal rooms and their Chat channels"}' | jget 'd["user_id"]')
    [ -n "$botid" ] || die "couldn't make the Deal rooms bot in Chat"
    note "created the Deal rooms bot"
  else
    mmapi "$admin" POST "/bots/$botid/enable" >/dev/null 2>&1 || true
  fi
  mm team users add "$team" deal-rooms >/dev/null 2>&1 || true
  bot=$(env_raw ROOMS_CHAT_BOT_TOKEN)
  if [ -z "$bot" ] || ! mmapi "$bot" GET /users/me >/dev/null 2>&1; then
    for t in $(mmapi "$admin" GET "/users/$botid/tokens?per_page=200" | jget '" ".join(x["id"] for x in d if x.get("description") == "deal-rooms")'); do
      mmapi "$admin" POST /users/tokens/revoke "{\"token_id\":\"$t\"}" >/dev/null 2>&1 || true
    done
    bot=$(mmapi "$admin" POST "/users/$botid/tokens" '{"description":"deal-rooms"}' | jget 'd["token"]')
    [ -n "$bot" ] || die "couldn't make a token for the Deal rooms bot"
    set_env ROOMS_CHAT_BOT_TOKEN "$bot"; note "new token for the Deal rooms bot"
  fi
  set_env ROOMS_CHAT_TEAM "$team"
  if [ "$(env_raw ROOMS_CHAT_SECTIONS | tr 'A-Z' 'a-z')" = "off" ]; then
    set_env ROOMS_CHAT_SECTIONS_TOKEN ""; note "sidebar sections off: rooms gets no admin token"
  else
    set_env ROOMS_CHAT_SECTIONS_TOKEN "$admin"; note "sidebar sections on: rooms uses the admin token for them only"
  fi
  teamid=$(mmapi "$admin" GET "/teams/name/$team" | jget 'd["id"]')
  mmapi "$admin" PUT "/teams/$teamid/members/$botid/roles" '{"roles":"team_user team_admin"}' >/dev/null || die "couldn't make the Deal rooms bot a team admin"
  # /room: Chat posts it to the rooms service, which checks the token.
  cmdid=$(mmapi "$admin" GET "/commands?team_id=$teamid&custom_only=true" | jget '[c["id"] for c in d if c["trigger"] == "room"][0] if any(c["trigger"] == "room" for c in d) else ""')
  if [ -z "$cmdid" ]; then
    out=$(mmapi "$admin" POST /commands "{\"team_id\":\"$teamid\",\"trigger\":\"room\",\"method\":\"P\",\"url\":\"http://rooms:8080/hooks/chat\",\"display_name\":\"Deal room\",\"description\":\"Won, lost, close or reopen this channel's deal room\",\"auto_complete\":true,\"auto_complete_desc\":\"won, lost, close or reopen this deal room\",\"auto_complete_hint\":\"[won|lost|close|reopen]\",\"username\":\"deal-rooms\"}")
    set_env ROOMS_CHAT_COMMAND_TOKEN "$(printf '%s' "$out" | jget 'd["token"]')"; note "made the /room command"
  elif [ -z "$(env_raw ROOMS_CHAT_COMMAND_TOKEN)" ]; then
    set_env ROOMS_CHAT_COMMAND_TOKEN "$(mmapi "$admin" PUT "/commands/$cmdid/regen_token" | jget 'd["token"]')"; note "new token for the /room command"
  fi
  note "team $team"
fi

if running calcom && running postgres; then
  echo "Booking (working hours)..."
  pass=$(env_raw ROOMS_CALCOM_DB_PASSWORD)
  if [ -z "$pass" ]; then pass=$(openssl rand -hex 24); set_env ROOMS_CALCOM_DB_PASSWORD "$pass"; note "new password for rooms_calcom"; fi
  [[ "$pass" =~ ^[A-Za-z0-9]+$ ]] || die "ROOMS_CALCOM_DB_PASSWORD must be letters and digits only"
  dc exec -T postgres psql -U postgres -d calcom -Atc "select 1 from information_schema.tables where table_name = 'Availability'" 2>/dev/null | grep 1 >/dev/null \
    || die "Booking hasn't made its tables yet: open Booking once, then re-run"
  # Read only, and only the columns working hours need.
  printf '%s\n' \
    "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rooms_calcom') THEN CREATE ROLE rooms_calcom LOGIN; END IF; END \$\$;" \
    "ALTER ROLE rooms_calcom WITH LOGIN PASSWORD '$pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;" \
    "ALTER ROLE rooms_calcom SET default_transaction_read_only = on;" \
    "GRANT CONNECT ON DATABASE calcom TO rooms_calcom;" \
    "GRANT USAGE ON SCHEMA public TO rooms_calcom;" \
    'GRANT SELECT (id, email, "timeZone", "defaultScheduleId") ON users TO rooms_calcom;' \
    'GRANT SELECT (id, "userId", "timeZone") ON "Schedule" TO rooms_calcom;' \
    'GRANT SELECT (id, "scheduleId", days, "startTime", "endTime", date) ON "Availability" TO rooms_calcom;' |
    dc exec -T postgres psql -q -U postgres -d calcom -v ON_ERROR_STOP=1 >/dev/null
  note "database role rooms_calcom (read only: emails, time zones, availability)"
fi

if running helpdesk && [ -n "$(env_raw HELPDESK_API_TOKEN)" ]; then
  echo "Help desk (support questions)..."
  running notify || die "notify isn't running (it makes the API calls): docker compose up -d notify"
  hdapi() {   # method path [json]; the token and body go in on stdin
    { env_raw HELPDESK_API_TOKEN; printf '%s' "${3:-}"; } | dc exec -T notify node --input-type=module -e "
      const { readFileSync } = await import('node:fs');
      const [t, ...rest] = readFileSync(0, 'utf8').split('\n');
      const body = rest.join('\n');
      const r = await fetch('http://helpdesk:9000' + process.argv[2], {
        method: process.argv[1], body: body || undefined,
        headers: { Authorization: 'token ' + t, 'Content-Type': 'application/json' } });
      process.stdout.write(await r.text());
      process.exit(r.ok ? 0 : 1);" "$1" "$2"
  }
  hjget() { python3 -c 'import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1], {"d": d}) or "")' "$1"; }
  perms='["conversations:read","conversations:read_all","conversations:write","messages:read","messages:write","messages:write_as_contact","contacts:read","contacts:write"]'
  roleid=$(hdapi GET /api/v1/roles | hjget '[r["id"] for r in d["data"] if r["name"] == "Deal rooms"][0] if any(r["name"] == "Deal rooms" for r in d["data"]) else ""')
  rolebody="{\"name\":\"Deal rooms\",\"description\":\"Support questions from deal rooms\",\"permissions\":$perms}"
  if [ -n "$roleid" ]; then hdapi PUT "/api/v1/roles/$roleid" "$rolebody" >/dev/null; else hdapi POST /api/v1/roles "$rolebody" >/dev/null; fi
  agentmail="deal-rooms@$(env_raw DOMAIN)"
  agentid=$(hdapi GET /api/v1/agents | hjget "[a['id'] for a in d['data'] if a['email'] == '$agentmail'][0] if any(a['email'] == '$agentmail' for a in d['data']) else ''")
  if [ -z "$agentid" ]; then
    agentid=$(hdapi POST /api/v1/agents "{\"first_name\":\"Deal\",\"last_name\":\"rooms\",\"email\":\"$agentmail\",\"roles\":[\"Deal rooms\"],\"enabled\":true,\"send_welcome_email\":false}" | hjget 'd["data"]["id"]')
    note "help desk user $agentmail (role Deal rooms)"
  fi
  [ -n "$agentid" ] || die "couldn't make the Deal rooms user in the help desk"
  enabled=$(hdapi GET "/api/v1/agents/$agentid" | hjget 'str(d["data"].get("enabled", True)).lower()')
  if [ "$enabled" = "false" ]; then
    agent=$(hdapi GET "/api/v1/agents/$agentid" | hjget '__import__("json").dumps({"first_name": d["data"].get("first_name") or "Deal", "last_name": d["data"].get("last_name") or "rooms", "email": d["data"]["email"], "roles": d["data"].get("roles") or ["Deal rooms"], "enabled": True, "availability_status": d["data"].get("availability_status") or "offline"})')
    hdapi PUT "/api/v1/agents/$agentid" "$agent" >/dev/null || die "couldn't switch the Deal rooms help desk user on"
    note "help desk user $agentmail switched back on"
  fi
  key=$(env_raw ROOMS_HELPDESK_TOKEN)
  # A key the help desk rejects is replaced.
  if [ -n "$key" ] && ! printf '%s\n' "$key" | dc exec -T notify node --input-type=module -e "
      const { readFileSync } = await import('node:fs');
      const r = await fetch('http://helpdesk:9000/api/v1/inboxes', { headers: { Authorization: 'token ' + readFileSync(0, 'utf8').trim() } });
      process.exit(r.status === 401 ? 1 : 0);"; then
    key=''; note "the Deal rooms help desk key was rejected: making a new one"
  fi
  if [ -z "$key" ]; then
    key=$(hdapi POST "/api/v1/agents/$agentid/api-key" | hjget 'd["data"]["api_key"] + ":" + d["data"]["api_secret"]')
    [ -n "$key" ] || die "couldn't make the Deal rooms user's API key"
    set_env ROOMS_HELPDESK_TOKEN "$key"; note "API key for the Deal rooms help desk user"
  fi
  inbox=$(env_raw ROOMS_HELPDESK_INBOX)
  if [ -z "$inbox" ]; then
    inbox=$(hdapi GET /api/v1/inboxes | hjget '[i["id"] for i in d["data"] if i.get("channel") == "email" and i.get("enabled", True)][0] if any(i.get("channel") == "email" for i in d["data"]) else ""')
    [ -n "$inbox" ] && set_env ROOMS_HELPDESK_INBOX "$inbox"
  fi
  if [ -z "$inbox" ]; then
    note "no email inbox in the help desk yet: connect the support mailbox (Admin -> Inboxes), then re-run"
  else
    note "support questions go to help desk inbox $inbox"
    secret=$(env_raw ROOMS_HELPDESK_WEBHOOK_SECRET)
    if [ -z "$secret" ]; then secret=$(openssl rand -hex 24); set_env ROOMS_HELPDESK_WEBHOOK_SECRET "$secret"; fi
    body="{\"name\":\"Deal rooms\",\"url\":\"http://rooms:8080/hooks/helpdesk\",\"events\":[\"message.created\"],\"secret\":\"$secret\",\"is_active\":true}"
    have=$(hdapi GET /api/v1/webhooks | hjget '[w["id"] for w in (d.get("data") or []) if w.get("url") == "http://rooms:8080/hooks/helpdesk"][0] if any(w.get("url") == "http://rooms:8080/hooks/helpdesk" for w in (d.get("data") or [])) else ""')
    if [ -n "$have" ]; then hdapi PUT "/api/v1/webhooks/$have" "$body" >/dev/null; note "help desk webhook for answers: updated"
    else hdapi POST /api/v1/webhooks "$body" >/dev/null; note "help desk webhook for answers: added"; fi
  fi
fi

# Sign-in for /manage: Authentik's rooms gate must be for ROOMS_HOST.
# Recreates Authentik when its ROOMS_HOST is out of date, then queues the
# worker's apply of stack-core.yaml when the gate's host differs.
if running authentik-server && running authentik-worker; then
  echo "Sign-in (staff pages)..."
  want=$(dc config --format json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["authentik-server"]["environment"].get("STACK_ROOMS_HOST",""))')
  [ -n "$want" ] || die "STACK_ROOMS_HOST missing from stack/authentik.yaml"
  have_env=$(dc exec -T authentik-server printenv STACK_ROOMS_HOST 2>/dev/null || true)
  if [ "$have_env" != "$want" ]; then
    note "Authentik restarted for $want"
    dc up -d --no-deps authentik-server authentik-worker >/dev/null
  fi
  GATE_PY='
from authentik.providers.proxy.models import ProxyProvider
p = ProxyProvider.objects.filter(name="OSS stack forward-auth (rooms)").first()
print("GATE", p.external_host if p else "")
'
  QUEUE_PY='
from authentik.blueprints.models import BlueprintInstance
from authentik.blueprints.v1.tasks import apply_blueprint
bi = BlueprintInstance.objects.get(path="custom/stack-core.yaml", enabled=True)
apply_blueprint.send_with_options(args=(str(bi.pk),), rel_obj=bi, time_limit=1800000)
print("QUEUED")
'
  gate() { dc exec -T authentik-server ak shell -c "$GATE_PY" 2>/dev/null | awk '$1 == "GATE" { print $2 }'; }
  cur=""; queued=0
  for _ in $(seq 1 120); do
    cur=$(gate || true)
    [ "$cur" = "https://$want" ] && break
    if [ "$queued" = 0 ] && dc exec -T authentik-worker ak shell -c "$QUEUE_PY" 2>/dev/null | grep -q QUEUED; then
      queued=1; note "applying the sign-in setup for $want"
    fi
    sleep 5
  done
  [ "$cur" = "https://$want" ] || die "Authentik's rooms gate is still for '${cur:-nothing}', not https://$want (Authentik admin: Customization → Blueprints)"
  note "staff pages at https://$want/manage sign in through Authentik"
fi

echo "Restarting rooms..."
dc up -d rooms >/dev/null
for _ in $(seq 1 20); do
  line=$(dc logs --tail 20 rooms 2>/dev/null | grep 'listening on' | tail -1 || true)
  [ -n "$line" ] && break
  sleep 2
done
echo "  ${line#*Z }"
