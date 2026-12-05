#!/usr/bin/env bash
# Set up this workspace's Tables (Teable). Safe to re-run.
#
#   scripts/setup-tables.sh     # in the workspace folder, with "tables" in COMPOSE_PROFILES
#
# 1. Postgres: the "teable" role and database (made by initdb, or here if
#    missing).
# 2. Starts Teable and its Redis, and waits for AUTH_HOST to answer over
#    HTTPS from Teable's container.
# 3. Authentik: the Tables groups and the Tables service account (type
#    service account, so the People page doesn't list it) bound to the
#    Tables sign-in application.
# 4. Signs the service account in to Teable inside its container. Teable
#    makes its first account the instance admin, so this runs before anyone
#    else opens Tables.
# 5. As that account: the one space (named after COMPANY_NAME), no new
#    spaces for anyone else, the API token n8n and the assistant use
#    (TABLES_API_KEY, TABLES_SPACE_ID), and, with TABLES_ANTHROPIC_API_KEY,
#    Teable's own AI settings (Claude with that key).
# 6. With Chat running: the "tables" bot in Chat and its token
#    (TABLES_CHAT_TOKEN), for posting new records to a channel.
#
# Afterwards: scripts/setup-provisioning.sh, so People can give Tables.
# Does nothing in a workspace without the tables profile.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"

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
  *,tables,*) ;;
  *) echo "Tables isn't in COMPOSE_PROFILES: nothing to do."; exit 0 ;;
esac
for k in TABLES_DB_PASSWORD TABLES_SESSION_SECRET TABLES_OIDC_SECRET; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done
DOMAIN=$(env_get DOMAIN)
AUTH_HOST=$(env_get AUTH_HOST)
TABLES_HOST=$(env_get TABLES_HOST); TABLES_HOST=${TABLES_HOST:-tables.$DOMAIN}
SERVICE_EMAIL=tables-service@service.invalid

echo "Database..."
running postgres || die "Postgres isn't running"
db_pass=$(env_raw TABLES_DB_PASSWORD)
[[ "$db_pass" =~ ^[A-Za-z0-9]+$ ]] || die "TABLES_DB_PASSWORD must be letters and digits only"
printf '%s\n' \
  "SELECT 'CREATE ROLE teable LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teable') \\gexec" \
  "ALTER ROLE teable PASSWORD '$db_pass';" \
  "SELECT 'CREATE DATABASE teable OWNER teable' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'teable') \\gexec" |
  dc exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null
note "role and database \"teable\" ready"

echo "Authentik..."
# Its blueprints read STACK_TABLES_OIDC_SECRET and STACK_TABLES_HOST from the
# container's environment: recreate only Authentik if they're new to it.
if ! dc exec -T authentik-worker sh -c '[ -n "$STACK_TABLES_OIDC_SECRET" ]' 2>/dev/null; then
  dc up -d --no-deps authentik-server authentik-worker >/dev/null
  note "restarted Authentik to give it the Tables client secret"
fi
svc_pass=$(env_raw TABLES_SERVICE_PASSWORD)
if [ -z "$svc_pass" ]; then
  svc_pass=$(python3 -c 'import secrets; print(secrets.token_hex(24))')
  set_env TABLES_SERVICE_PASSWORD "$svc_pass"
  note "service account password saved in .env"
fi
ok=0
for _ in $(seq 1 40); do
  out=$(TABLES_SERVICE_PASSWORD=$svc_pass dc exec -T -e TABLES_SERVICE_PASSWORD -e SERVICE_EMAIL="$SERVICE_EMAIL" \
    authentik-worker ak shell -c '
import os
from authentik.core.models import Application, Group, User
from authentik.policies.models import PolicyBinding
app = Application.objects.filter(slug="tables").first()
if app is None:
    print("tables-setup: no-app")
else:
    for order, name in ((2, "app-tables"), (3, "app-tables-admin")):
        g = Group.objects.filter(name=name).first()
        if g is not None:
            PolicyBinding.objects.get_or_create(target=app, group=g, defaults={"order": order})
    u, _ = User.objects.get_or_create(username="svc-tables", defaults={"name": "Tables (service)"})
    u.name = "Tables (service)"
    u.email = os.environ["SERVICE_EMAIL"]
    u.type = "service_account"
    u.path = "services"
    u.is_active = True
    u.set_password(os.environ["TABLES_SERVICE_PASSWORD"])
    u.save()
    PolicyBinding.objects.get_or_create(target=app, user=u, defaults={"order": 10})
    print("tables-setup: ok")
' 2>/dev/null | grep '^tables-setup:' || true)
  [ "$out" = "tables-setup: ok" ] && { ok=1; break; }
  sleep 5
done
[ "$ok" = 1 ] || die "Authentik has no \"Tables\" application yet. In Authentik's admin (System -> Blueprints), apply \"OSS stack - app SSO\" and then \"OSS stack - provisioning\" (check their last-applied time), and re-run this."
note "service account svc-tables ($SERVICE_EMAIL) can sign in to Tables"

echo "Starting Teable..."
dc up -d --no-deps --quiet-pull tables-redis teable
# Postgres and Caddy join the tables network (made by the line above)
# without a restart, if they haven't since it was added.
net=$(dc config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["networks"]["tables"]["name"])')
[ -n "$net" ] || die "no tables network in the Compose config"
for svc in postgres caddy; do
  id=$(dc ps -q "$svc")
  [ -n "$id" ] || continue
  docker inspect -f '{{json .NetworkSettings.Networks}}' "$id" | grep -q "\"$net\"" || {
    docker network connect --alias "$svc" "$net" "$id"
    note "$svc joined $net"
  }
done
for _ in $(seq 1 60); do healthy teable && break; sleep 3; done
healthy teable || { dc logs --tail 30 teable >&2; die "Teable didn't come up (logs above)"; }
note "Teable is up"

# The sign-in below reaches AUTH_HOST through the front door. Waits up to
# 5 minutes for it to answer with a valid certificate.
echo "Waiting for https://$AUTH_HOST..."
auth_ok=0
for _ in $(seq 1 30); do
  dc exec -T teable node -e 'fetch("https://" + process.argv[1] + "/", { redirect: "manual", signal: AbortSignal.timeout(10000) }).then(() => process.exit(0), () => process.exit(1))' "$AUTH_HOST" 2>/dev/null && { auth_ok=1; break; }
  sleep 10
done
[ "$auth_ok" = 1 ] || die "https://$AUTH_HOST doesn't answer with a valid certificate from Teable's container yet. Check the workspace is in the front door (edge/workspaces.list, scripts/edge-sync.sh) and its certificate is issued, then re-run this script."
note "$AUTH_HOST answers"

echo "Service account, space and API token..."
company=$(env_get COMPANY_NAME)
# Runs in Teable's container with its Node: signs in through Authentik's
# flow executor at https://AUTH_HOST and Teable's OIDC callback at
# 127.0.0.1:3000, then calls Teable's API with that session. Secrets come
# in on stdin. Prints one JSON line.
signin='
const { readFileSync } = await import("node:fs");
const input = JSON.parse(readFileSync(0, "utf8"));
const [authHost, tablesHost] = process.argv.slice(1);
const T = "http://127.0.0.1:3000";
const jars = { auth: new Map(), app: new Map() };
const jarFor = (u) => (new URL(u).host === authHost ? jars.auth : jars.app);

async function go(url, opt = {}) {
  const jar = jarFor(url);
  const headers = { ...(opt.headers || {}) };
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => k + "=" + v).join("; ");
  const r = await fetch(url, { ...opt, headers, redirect: "manual" });
  for (const c of r.headers.getSetCookie()) {
    const kv = c.split(";")[0]; const i = kv.indexOf("=");
    jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
  }
  return r;
}
const done = (o, code = 0) => { process.stdout.write(JSON.stringify(o) + "\n"); process.exit(code); };

// Answers the identification and password stages of an Authentik flow;
// returns the URL the flow sends the browser on to.
async function flow(url) {
  const u = new URL(url);
  const slug = u.pathname.split("/")[3];
  const E = "https://" + authHost + "/api/v3/flows/executor/" + slug + "/?query=" + encodeURIComponent(u.search.slice(1));
  let s = await (await go(E)).json();
  for (let i = 0; i < 6; i++) {
    let body;
    if (s.component === "ak-stage-identification") body = { component: s.component, uid_field: input.user, ...(s.password_fields ? { password: input.password } : {}) };
    else if (s.component === "ak-stage-password") body = { component: s.component, password: input.password };
    else if (s.component === "xak-flow-redirect") return new URL(s.to, "https://" + authHost).toString();
    else done({ error: "Authentik stopped at " + s.component + (s.response_errors ? " " + JSON.stringify(s.response_errors) : "") }, 2);
    let r = await go(E, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "X-authentik-CSRF": jars.auth.get("authentik_csrf") || "", Referer: "https://" + authHost + "/" } });
    for (let n = 0; r.status >= 300 && r.status < 400 && n < 5; n++) r = await go(new URL(r.headers.get("location"), E).toString());
    s = await r.json();
  }
  done({ error: "Authentik flow did not finish" }, 2);
}

let url = T + "/api/auth/oidc";
const callback = "https://" + tablesHost + "/api/auth/oidc/callback";
for (let hop = 0; ; hop++) {
  if (hop > 25) done({ error: "too many redirects signing in" }, 2);
  if (new URL(url).pathname.startsWith("/if/flow/")) { url = await flow(url); continue; }
  const r = await go(url);
  if (url.startsWith(T + "/api/auth/oidc/callback")) {
    if (r.status >= 400) done({ error: "Teable refused the sign-in (" + r.status + ")" }, 2);
    break;
  }
  const loc = r.headers.get("location");
  if (r.status < 300 || r.status >= 400 || !loc) done({ error: "sign-in stopped at " + new URL(url).pathname + " (" + r.status + ")" }, 2);
  url = new URL(loc, url).toString();
  if (url.startsWith(callback)) url = T + url.slice(("https://" + tablesHost).length);
}

async function api(method, path, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const r = token
    ? await fetch(T + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    : await go(T + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

const me = await api("GET", "/api/auth/user");
if (me.status !== 200 || me.data.email !== input.email) done({ error: "signed in as someone else: " + JSON.stringify(me.data.email || me.status) }, 2);
const setting = await api("PATCH", "/api/admin/setting", { disallowSpaceCreation: true });
if (setting.status === 403) done({ error: "not-admin" }, 3);
if (setting.status >= 300) done({ error: "admin settings: " + setting.status + " " + JSON.stringify(setting.data) }, 2);

// Teable AI features: Claude with the workspace key, when there is one.
let ai = "unchanged";
if (input.aiKey) {
  const model = "claude-haiku-5-5";
  const key = "anthropic@" + model + "@teable";
  const provider = { type: "anthropic", name: "teable", displayName: "Claude", apiKey: input.aiKey, models: model, isInstance: true };
  if (input.aiUrl) provider.baseUrl = input.aiUrl.replace(/\/+$/, "") + "/v1";
  const r = await api("PATCH", "/api/admin/setting", { aiConfig: { enable: true, llmProviders: [provider], chatModel: { lg: key, md: key, sm: key } } });
  if (r.status >= 300) done({ error: "AI settings: " + r.status + " " + JSON.stringify(r.data) }, 2);
  ai = "on";
}

const spaces = (await api("GET", "/api/space")).data;
let space = (Array.isArray(spaces) ? spaces : []).find((s) => s.id === input.spaceId) ||
  (Array.isArray(spaces) ? spaces : []).find((s) => s.role === "owner");
let created = false;
if (!space) {
  const r = await api("POST", "/api/space", { name: input.company || "Tables" });
  if (r.status >= 300) done({ error: "making the space: " + r.status + " " + JSON.stringify(r.data) }, 2);
  space = r.data; created = true;
} else if (input.company && space.name !== input.company) {
  await api("PATCH", "/api/space/" + space.id, { name: input.company });
}

let token = "";
if (!input.token || (await api("GET", "/api/space/" + space.id, null, input.token)).status !== 200) {
  const expires = new Date(); expires.setFullYear(expires.getFullYear() + 10);
  const r = await api("POST", "/api/access-token", {
    name: "Workspace automations",
    description: "People provisioning (n8n) and the Claude assistant",
    scopes: input.scopes,
    hasFullAccess: true,
    expiredTime: expires.toISOString().slice(0, 10),
  });
  if (r.status >= 300 || !r.data.token) done({ error: "making the API token: " + r.status + " " + JSON.stringify(r.data) }, 2);
  token = r.data.token;
}
done({ spaceId: space.id, spaceCreated: created, token, ai });
'
scopes='["space|read","space|update","space|invite_email","base|read","base|create","base|update","table|read","table|create","table|update","field|read","field|create","field|update","view|read","view|create","view|update","record|read","record|create","record|update","record|delete","user|email_read"]'
result=$(
  TABLES_SERVICE_PASSWORD=$svc_pass TABLES_API_KEY_NOW=$(env_raw TABLES_API_KEY) \
  TABLES_AI_KEY_NOW=$(env_raw TABLES_ANTHROPIC_API_KEY) TABLES_AI_URL_NOW=$(env_raw TABLES_AI_URL) python3 -c '
import json, os, sys
print(json.dumps({"user": "svc-tables", "email": sys.argv[1], "password": os.environ["TABLES_SERVICE_PASSWORD"],
                  "company": sys.argv[2], "spaceId": sys.argv[3], "token": os.environ["TABLES_API_KEY_NOW"],
                  "aiKey": os.environ["TABLES_AI_KEY_NOW"], "aiUrl": os.environ["TABLES_AI_URL_NOW"],
                  "scopes": json.loads(sys.argv[4])}))' "$SERVICE_EMAIL" "$company" "$(env_raw TABLES_SPACE_ID)" "$scopes" |
  dc exec -T teable node --input-type=module -e "$signin" "$AUTH_HOST" "$TABLES_HOST"
) || true
jget() { printf '%s' "$result" | python3 -c 'import json, sys; d=json.loads(sys.stdin.read() or "{}"); print(d.get(sys.argv[1]) or "")' "$1"; }
err=$(jget error)
if [ "$err" = not-admin ]; then
  die "someone else signed in to Tables first and is its instance admin. Make $SERVICE_EMAIL the admin in Postgres, then re-run:
  docker compose exec -T postgres psql -U postgres -d teable -c \"UPDATE users SET is_admin = (email = '$SERVICE_EMAIL')\""
fi
[ -z "$err" ] || die "Tables setup: $err"
space=$(jget spaceId)
[ -n "$space" ] || die "Tables setup gave no space id: $result"
[ "$(jget spaceCreated)" = True ] && note "space \"${company:-Tables}\" made" || note "space ready"
if [ "$(env_raw TABLES_SPACE_ID)" != "$space" ]; then set_env TABLES_SPACE_ID "$space"; note "TABLES_SPACE_ID saved in .env"; fi
token=$(jget token)
if [ -n "$token" ]; then
  set_env TABLES_API_KEY "$token"
  note "TABLES_API_KEY saved in .env"
else
  note "TABLES_API_KEY unchanged"
fi
[ "$(jget ai)" = on ] && note "Teable's AI uses Claude with TABLES_ANTHROPIC_API_KEY" || note "AI: no TABLES_ANTHROPIC_API_KEY, Teable's AI settings left as they are"

echo "Chat..."
if running mattermost; then
  mm() { dc exec -T mattermost mmctl --local "$@"; }
  field() { python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except ValueError: d = []
for x in (d if isinstance(d, list) else [d]):
    if isinstance(x, dict) and x.get(sys.argv[1]) is not None: print(x[sys.argv[1]])' "$1"; }
  team=$(env_raw MCP_CHAT_TEAM || true)
  [ -n "$team" ] || team=$(mm team list --json 2>/dev/null | field name | head -1 || true)
  if [ -z "$team" ]; then
    note "chat has no team yet: run scripts/setup-provisioning.sh, then this again, for new records in Chat"
  else
    if mm bot list --all 2>/dev/null | grep -E '^[a-z0-9]+: tables\(' >/dev/null; then
      mm bot enable tables >/dev/null 2>&1 || true
    else
      mm user create --email "tables-bot@$DOMAIN" --username tables \
        --password "$(head -c 24 /dev/urandom | base64 | tr -d '/+=')Aa1!" >/dev/null || die "couldn't make the tables bot in Chat"
      mm user convert tables --bot >/dev/null
      mm bot update tables --display-name "Tables" --description "New records from Tables" >/dev/null
      note "made the tables bot in Chat"
    fi
    mm team users add "$team" tables >/dev/null 2>&1 || true
    chat_token=$(env_raw TABLES_CHAT_TOKEN || true)
    if [ -z "$chat_token" ] || ! mm token list tables 2>/dev/null | grep tables-chat >/dev/null; then
      chat_token=$(mm token generate tables tables-chat --json 2>/dev/null | field token | head -1)
      [ -n "$chat_token" ] || die "couldn't make a token for the tables bot"
      set_env TABLES_CHAT_TOKEN "$chat_token"
      note "TABLES_CHAT_TOKEN saved in .env"
    fi
    note "a table posts its new records to Chat when its description has a \"Chat: ~channel\" line"
  fi
else
  note "Chat isn't running: no new records in Chat (re-run this once it is)"
fi

echo
echo "Done. Next: scripts/setup-provisioning.sh, then give people Tables on the People page."
