#!/usr/bin/env bash
# Set up this workspace's Links (Shlink). Safe to re-run.
#
#   scripts/setup-links.sh     # in the workspace folder, with "links" in COMPOSE_PROFILES
#
# 1. Postgres: the "links" role and database (made by initdb, or here if
#    missing).
# 2. Starts Shlink, its Valkey and its web client; recreates Caddy when it
#    doesn't have the Links hosts and key yet.
# 3. Checks LINKS_API_KEY against Shlink; when Shlink doesn't know it, makes
#    a new key and saves it in .env.
# 4. Gives the key to Social's workflows (n8n) and the assistant (mcp) when
#    they run here, and recreates the services that read COMPOSE_PROFILES
#    (Caddy, mcp, launcher-photos) when they don't have links in it yet.
# Does nothing in a workspace without the links profile.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"

env_raw() { { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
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
on() { case ",$(env_raw COMPOSE_PROFILES)," in *,"$1",*) return 0 ;; esac; return 1; }
# True when the running service already has links in its COMPOSE_PROFILES.
has_links() { dc exec -T "$1" printenv COMPOSE_PROFILES 2>/dev/null | tr , '\n' | grep -qx links; }

on links || { echo "Links isn't in COMPOSE_PROFILES: nothing to do."; exit 0; }
for k in LINKS_DB_PASSWORD LINKS_API_KEY; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done
DOMAIN=$(env_get DOMAIN)
LINKS_HOST=$(env_get LINKS_HOST); LINKS_HOST=${LINKS_HOST:-links.$DOMAIN}
SHORT_HOST=$(env_get LINKS_SHORT_HOST); SHORT_HOST=${SHORT_HOST:-l.$DOMAIN}

echo "Database..."
running postgres || die "Postgres isn't running"
db_pass=$(env_raw LINKS_DB_PASSWORD)
[[ "$db_pass" =~ ^[A-Za-z0-9]+$ ]] || die "LINKS_DB_PASSWORD must be letters and digits only"
printf '%s\n' \
  "SELECT 'CREATE ROLE links LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'links') \\gexec" \
  "ALTER ROLE links PASSWORD '$db_pass';" \
  "SELECT 'CREATE DATABASE links OWNER links' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'links') \\gexec" |
  dc exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null
note "role and database \"links\" ready"

echo "Starting Shlink..."
dc up -d --no-deps --quiet-pull links-redis
for _ in $(seq 1 20); do healthy links-redis && break; sleep 2; done
dc up -d --no-deps --quiet-pull links links-web
for _ in $(seq 1 60); do healthy links && break; sleep 3; done
healthy links || { dc logs --tail 30 links >&2; die "Shlink didn't come up (logs above)"; }
note "Shlink is up: short links on $SHORT_HOST, the app at $LINKS_HOST"

echo "API key..."
key=$(env_raw LINKS_API_KEY)
status() {
  dc exec -T -e K="$1" links sh -c 'wget -S -q -O /dev/null --header "X-Api-Key: $K" "http://127.0.0.1:8080/rest/v3/short-urls?itemsPerPage=1" 2>&1; true' |
    { grep -oE 'HTTP/[0-9.]+ [0-9]{3}' || true; } | tail -1 | cut -d' ' -f2
}
code=$(status "$key")
if [ "$code" != 200 ]; then
  [ "$code" = 401 ] || [ "$code" = 403 ] || die "Shlink's API answered ${code:-nothing} (dc logs links)"
  key=$({ dc exec -T links shlink api-key:generate --name="stack-$(date +%Y%m%d%H%M%S)" --no-interaction 2>/dev/null || true; } |
    { grep -oE '[A-Za-z0-9-]{32,}' || true; } | head -1)
  [ -n "$key" ] && [ "$(status "$key")" = 200 ] || die "couldn't make an API key in Shlink"
  set_env LINKS_API_KEY "$key"
  note "Shlink didn't know LINKS_API_KEY: made a new one and saved it in .env"
fi
note "the API key works"

echo "Caddy..."
if [ "$(dc exec -T caddy printenv LINKS_API_KEY 2>/dev/null || true)" != "$key" ] \
  || [ "$(dc exec -T caddy printenv LINKS_SHORT_HOST 2>/dev/null || true)" != "$SHORT_HOST" ] \
  || ! has_links caddy; then
  dc up -d --no-deps caddy >/dev/null
  note "recreated Caddy with the Links hosts and key"
else
  note "already has the Links hosts and key"
fi

if on social && running n8n; then
  echo "Social..."
  printf 'LINKS_KEY=%s\nLINKS_SHORT_HOST=%s\n' "$key" "$SHORT_HOST" |
    dc exec -T n8n node /opt/provisioning/social/setup.js links | sed 's/^/  /'
fi
if on assistant && running mcp; then
  echo "Assistant..."
  if [ "$(dc exec -T mcp printenv LINKS_API_KEY 2>/dev/null || true)" != "$key" ] || ! has_links mcp; then
    dc up -d --no-deps mcp >/dev/null
    note "recreated the assistant with the Links key"
  else
    note "already has the Links key"
  fi
fi
if running launcher-photos && ! has_links launcher-photos; then
  echo "People page..."
  dc up -d --no-deps launcher-photos >/dev/null
  note "recreated it so People shows the Links column"
fi

echo
echo "Done. People with Links (People page) open https://$LINKS_HOST."
case "$SHORT_HOST" in
  "$DOMAIN"|*".$DOMAIN") ;;
  *) echo "Short links use $SHORT_HOST: it needs DNS to the server and a place on this workspace's line in edge/workspaces.list (then scripts/edge-sync.sh)." ;;
esac
