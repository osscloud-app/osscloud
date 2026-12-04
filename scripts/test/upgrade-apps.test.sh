#!/usr/bin/env bash
# End-to-end test of per-app upgrades with Docker: a small workspace (Postgres,
# Caddy and two apps, notes and todo, each with its own database and volume)
# goes from release r2026.1.1 to r2026.1.2, which changes both apps.
#   1. notes' new version fails its checks: it is backed up, upgraded,
#      restored to its old version and data, and held; the upgrade stops;
#      todo and the other containers aren't touched
#   2. with the check passing, the same release upgrades notes, then todo
#   3. a whole-workspace backup keeps the per-app copies, and
#      rollback-workspace.sh --app notes restores notes only from its copy
#   4. Caddy shows the Updating page for a host being upgraded
# Usage: scripts/test/upgrade-apps.test.sh   (KEEP=1 leaves the workspace up)
# Needs docker compose; the images it uses are pulled if missing.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO=$(pwd)
# Test files under $HOME.
mkdir -p "$(dirname "${UPGRADE_TEST_DIR:-$HOME/.cache/oss-upgrade-test}")"
BASE=$(mktemp -d "${UPGRADE_TEST_DIR:-$HOME/.cache/oss-upgrade-test}.XXXXXX")
ID=fix$RANDOM; PROJECT=upg$ID
PORT=$(( 20000 + RANDOM % 20000 ))
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com
O="$BASE/origin"; W="$BASE/workspaces"; WS="$W/$ID"
export WORKSPACES_DIR=$W WORKSPACES_LIST="$BASE/workspaces.list" BACKUP_DIR="$BASE/backups" OSS_BACKUP_CONF="$BASE/oss-backup.env"
# Backups run as root, as on a server, where sudo needs no password (Linux).
if [ "$(uname -s)" = Linux ] && [ "$(id -u)" != 0 ] && sudo -n true 2>/dev/null; then export SUDO="sudo -E"; else export SUDO=""; fi
export SMOKE_SCHEME=http SMOKE_PORT=$PORT
dc() { (cd "$WS" && docker compose "$@"); }
cleanup() {
  [ "${KEEP:-}" = 1 ] && { echo "kept: $WS (project $PROJECT)"; return; }
  (cd "$WS" 2>/dev/null && docker compose down -v --remove-orphans >/dev/null 2>&1) || true
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker volume rm >/dev/null 2>&1 || true
  docker run --rm -v "$BASE:/b" alpine:3.24.4 rm -rf /b/backups /b/restic >/dev/null 2>&1 || true
  rm -rf "$BASE"
}
trap cleanup EXIT

# --- The releases ----------------------------------------------------------------
mkdir -p "$O/app" "$O/caddy" "$O/ops" "$O/scripts" "$O/releases"
git init -q -b main "$O"
cp "$REPO/stack/rooms/lib/pg.mjs" "$O/app/pg.mjs"
cat > "$O/app/server.mjs" <<'JS'
// A test app: on start writes "started <version>" to its database and volume;
// answers 500 when BREAK names it and its version.
import http from 'node:http';
import fs from 'node:fs';
import { makePg } from './pg.mjs';
const { APP, APP_VERSION, BREAK } = process.env;
const pg = makePg({ host: 'postgres', user: 'postgres', password: 'fixture', database: APP });
await pg.query('create table if not exists items (note text)');
await pg.query(`insert into items values ('started ${APP_VERSION}')`);
fs.appendFileSync('/data/log', `started ${APP_VERSION}\n`);
const broken = BREAK === `${APP}:${APP_VERSION}`;
http.createServer((req, res) => { res.writeHead(broken ? 500 : 200); res.end(`${APP} ${APP_VERSION}\n`); }).listen(8080);
JS
cat > "$O/compose.yaml" <<'YAML'
include:
  - { path: stack.yaml, project_directory: ., env_file: [versions.env, .env] }
YAML
app_svc() { # app_svc <name> <version variable>
  cat <<YAML
  $1:
    image: node:\${NODE_VERSION}
    command: ["node", "/app/server.mjs"]
    environment: { APP: $1, APP_VERSION: "\${$2}", BREAK: "\${FIXTURE_BREAK:-}" }
    volumes: ["./app:/app:ro", "$1_data:/data"]
    depends_on: { postgres: { condition: service_healthy } }
    healthcheck: { test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8080/"], interval: 2s, timeout: 2s, retries: 5, start_period: 5s }
YAML
}
{
  cat <<'YAML'
services:
  postgres:
    image: postgres:${POSTGRES_VERSION}
    environment: { POSTGRES_PASSWORD: fixture }
    volumes: ["postgres_data:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres"], interval: 2s, retries: 30 }
  caddy:
    image: caddy:${CADDY_VERSION}
    ports: ["127.0.0.1:${FIXTURE_PORT}:80"]
    environment: { DOMAIN: "${DOMAIN}", NOTES_HOST: "${NOTES_HOST}", TODO_HOST: "${TODO_HOST}" }
    volumes: ["./caddy:/etc/caddy:ro"]
  other:
    image: alpine:${ALPINE_VERSION}
    command: ["sleep", "infinity"]
  s3:
    image: pgsty/silo:${SILO_VERSION}
    command: ["server", "/data"]
    environment: { MINIO_ROOT_USER: "${S3_ACCESS_KEY}", MINIO_ROOT_PASSWORD: "${S3_SECRET_KEY}" }
    volumes: ["s3_data:/data"]
YAML
  app_svc notes NOTES_VERSION
  app_svc todo TODO_VERSION
  printf 'volumes:\n  postgres_data: {}\n  notes_data: {}\n  todo_data: {}\n  s3_data: {}\n'
} > "$O/stack.yaml"
# The workspace Caddy's Updating page, as in caddy/Caddyfile.
snippet=$(awk '/handle_errors 502 503 504 \{/ { on = 1 } on { print; n += gsub(/\{/, "{"); n -= gsub(/\}/, "}"); if (n == 0) exit }' "$REPO/caddy/Caddyfile")
[ -n "$snippet" ] || { echo "no handle_errors block in caddy/Caddyfile"; exit 1; }
cat > "$O/caddy/Caddyfile" <<CADDY
{
	auto_https off
}
(common) {
$snippet
}
http://{\$DOMAIN} {
	respond "home"
}
http://{\$NOTES_HOST} {
	import common
	reverse_proxy notes:8080
}
http://{\$TODO_HOST} {
	import common
	reverse_proxy todo:8080
}
CADDY
printf '# app\tgroup\tversions\tservices\tdatabases\tvolumes\tbuckets\thosts\tchecks\tsetup\n' > "$O/ops/apps.tsv"
printf 'postgres\tdata\tPOSTGRES_VERSION\tpostgres\t-\tpostgres_data\t-\t-\tdata\t-\n' >> "$O/ops/apps.tsv"
printf 's3\tdata\tSILO_VERSION\ts3\t-\ts3_data\t-\t-\tdata\t-\n' >> "$O/ops/apps.tsv"
printf 'notes\tapp\tNOTES_VERSION\tnotes\tpg:notes\tnotes_data\tnotes-files\tNOTES_HOST\tnotes\t-\n' >> "$O/ops/apps.tsv"
printf 'todo\tapp\tTODO_VERSION\ttodo\tpg:todo\ttodo_data\ttodo-files\tTODO_HOST\ttodo\t-\n' >> "$O/ops/apps.tsv"
printf 'other\tapp\tALPINE_VERSION\tother\t-\t-\t-\t-\tother\t-\n' >> "$O/ops/apps.tsv"
printf 'caddy\tstack\tCADDY_VERSION NODE_VERSION\tcaddy\t-\t-\t-\t-\tcaddy\t-\n' >> "$O/ops/apps.tsv"
printf '#!/bin/sh\n' > "$O/scripts/gen-secrets.sh"; cp "$O/scripts/gen-secrets.sh" "$O/scripts/check-versions.sh"
chmod +x "$O/scripts/"*.sh
printf '.env\n.release\n.upgrade.lock/\n.held/\ncaddy/updating/\n' > "$O/.gitignore"
versions() { # versions <notes> <todo>
  printf 'POSTGRES_VERSION=17.12-alpine3.24\nCADDY_VERSION=2.11.9-alpine\nNODE_VERSION=24.22.2-alpine3.24\nALPINE_VERSION=3.24.4\nSILO_VERSION=RELEASE.2026-11-12T00-00-00Z\nNOTES_VERSION=%s\nTODO_VERSION=%s\n' "$1" "$2" > "$O/versions.env"
}
release() { # release <tag>
  printf -- '---\nmigrates: yes\nservices: none\nsetup: none\nrestart: none\n---\n# %s\n' "$1" > "$O/releases/$1.md"
  git -C "$O" add -A; git -C "$O" commit -q -m "$1"; git -C "$O" tag -a "$1" -m "$1"
}
versions 1 1; release r2026.1.1
versions 2 2; release r2026.1.2

# --- The workspace on r2026.1.1 ---------------------------------------------------------
git clone -q "$O" "$WS"
git -C "$WS" -c advice.detachedHead=false checkout -q r2026.1.1
cat > "$WS/.env" <<ENV
COMPOSE_PROJECT_NAME=$PROJECT
DOMAIN=$ID.test
NOTES_HOST=notes.$ID.test
TODO_HOST=todo.$ID.test
FIXTURE_PORT=$PORT
FIXTURE_BREAK=notes:2
S3_ACCESS_KEY=fixture
S3_SECRET_KEY=fixture-secret
ENV
printf '%s %s %s.test\n' "$ID" "$PROJECT" "$ID" > "$WORKSPACES_LIST"
mkdir -p "$BACKUP_DIR"; $SUDO true
printf 'RESTIC_REPOSITORY=%s/restic\nRESTIC_PASSWORD=fixture\nBACKUP_DIR=%s\nWORKSPACES_DIR=%s\nBACKUP_HOST=fixture\n' "$BASE" "$BACKUP_DIR" "$W" > "$OSS_BACKUP_CONF"
dc up -d --wait postgres >/dev/null 2>&1
for db in notes todo; do dc exec -T postgres psql -qU postgres -c "create database $db" >/dev/null; done
dc up -d --wait >/dev/null 2>&1
psql() { dc exec -T postgres psql -U postgres -tAd "$1" -c "$2"; }
for db in notes todo; do psql "$db" "insert into items values ('before 1')" >/dev/null; done
dc exec -T notes sh -c 'echo "before 1" >> /data/log'
# mc <args>: mc against the fixture's s3, from its own image.
mc() { docker run --rm -i --network "${PROJECT}_default" -e MC_HOST_s3=http://fixture:fixture-secret@s3:9000 --entrypoint mc pgsty/silo:RELEASE.2026-11-12T00-00-00Z --quiet --no-color "$@"; }
mc mb s3/notes-files >/dev/null
echo before | mc pipe s3/notes-files/before-1.txt >/dev/null
objects() { mc ls --recursive "s3/$1" 2>/dev/null | awk '{ print $NF }' | sort | tr '\n' ' '; }

fails=0
check() { # check <name> <condition>
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}
upgrade() { set +e; OUT=$(bash "$REPO/scripts/upgrade-workspace.sh" "$ID" "$@" 2>&1); RC=$?; set -e; printf '%s\n' "$OUT" > "$BASE/upgrade-$RANDOM.log"; }
has() { grep -qF -- "$1" <<<"$OUT"; }
started() { docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$(dc ps -q "$1")"; }
version_of() { dc exec -T "$1" sh -c 'echo $APP_VERSION' | tr -d '\r'; }
rel() { grep -E "^$1=" "$WS/.release" | tail -1 | cut -d= -f2-; }

# --- 1. notes fails its checks ----------------------------------------------------------
b_postgres=$(started postgres); b_caddy=$(started caddy); b_other=$(started other); b_todo=$(started todo)
upgrade r2026.1.2 --yes --timeout 30
copy="$BACKUP_DIR/pre-upgrade/$ID/r2026.1.2/notes"
echo "--- run 1 (exit $RC)"; grep -E '^(== |apps|  ok|  FAIL|upgrade:|  upgraded|  put back|  not reached|    [A-Z])' <<<"$OUT" | sed 's/^/    /'
check "run 1 stops with an error" '[ "$RC" = 1 ]'
check "notes was planned before todo" 'has "apps, in order: notes todo"'
check "notes was copied before its upgrade, its bucket too" '$SUDO test -s "$copy/pg-notes.dump" && $SUDO test -f "$copy/vol-notes_data/log" && $SUDO test -f "$copy/buckets/notes-files/before-1.txt" && $SUDO grep -q "^from=r2026.1.1$" "$copy/meta"'
check "the copy is in restic, tagged pre-upgrade-notes" \
  '[ "$(docker run --rm -e RESTIC_PASSWORD=fixture -v "$BASE/restic:/r" restic/restic:0.19.1 -r /r snapshots --tag pre-upgrade-notes --json | jq length)" -ge 1 ]'
check "notes' new version ran and failed its checks" 'has "notes failed its checks: putting it back on r2026.1.1"'
check "notes' database is back: rows from before kept, its new version's rows gone" \
  '[ "$(psql notes "select count(*) from items where note = '"'"'before 1'"'"'")" = 1 ] && [ "$(psql notes "select count(*) from items where note = '"'"'started 2'"'"'")" = 0 ]'
check "notes' volume is back" 'dc exec -T notes grep -q "before 1" /data/log && ! dc exec -T notes grep -q "started 2" /data/log'
check "notes' bucket is back" '[ "$(objects notes-files)" = "before-1.txt " ]'
check "notes runs its old version from .held/notes" \
  '[ "$(version_of notes)" = 1 ] && [ "$(docker inspect -f "{{ index .Config.Labels \"com.docker.compose.project.working_dir\" }}" "$(dc ps -q notes)")" = "$WS/.held/notes" ]'
check "notes is held in .env" 'grep -q "^NOTES_VERSION=1  # hold: notes stays on r2026.1.1" "$WS/.env"'
check "the report says what was done, put back and not reached" 'has "upgraded to r2026.1.2:  none" && has "put back on r2026.1.1: notes" && has "not reached:       todo"'
check ".release: failed at notes, notes held" '[ "$(rel result)" = failed ] && [ "$(rel step)" = app:notes ] && [ "$(rel held)" = notes ] && [ "$(rel release)" = r2026.1.1 ]'
check "todo was never touched" '[ "$(started todo)" = "$b_todo" ] && [ "$(version_of todo)" = 1 ] && ! $SUDO test -e "$BACKUP_DIR/pre-upgrade/$ID/r2026.1.2/todo"'
check "other containers kept running (same start times)" \
  '[ "$(started postgres)" = "$b_postgres" ] && [ "$(started caddy)" = "$b_caddy" ] && [ "$(started other)" = "$b_other" ]'
check "no Updating markers left" '[ -z "$(ls "$WS/caddy/updating" 2>/dev/null)" ]'

# --- 2. the same release with the check passing --------------------------------------------
sed -i.bak -e '/^FIXTURE_BREAK=/d' -e '/# hold: notes /d' "$WS/.env"; rm -f "$WS/.env.bak"
for db in notes todo; do psql "$db" "insert into items values ('before 2')" >/dev/null; done
upgrade r2026.1.2 --yes --timeout 60
echo "--- run 2 (exit $RC)"; grep -E '^(== |apps|  ok|  FAIL|upgrade:)' <<<"$OUT" | sed 's/^/    /'
check "run 2 upgrades both" '[ "$RC" = 0 ] && [ "$(version_of notes)" = 2 ] && [ "$(version_of todo)" = 2 ]'
check "in order: notes, then todo" '[ "$(grep -n "^== notes:" <<<"$OUT" | cut -d: -f1)" -lt "$(grep -n "^== todo:" <<<"$OUT" | cut -d: -f1)" ]'
check "notes runs from the workspace again; .held/notes is gone" \
  '[ "$(docker inspect -f "{{ index .Config.Labels \"com.docker.compose.project.working_dir\" }}" "$(dc ps -q notes)")" = "$WS" ] && [ ! -e "$WS/.held/notes" ]'
check ".release: ok on r2026.1.2, nothing held" '[ "$(rel result)" = ok ] && [ "$(rel release)" = r2026.1.2 ] && [ -z "$(rel held)" ]'
check "nothing written before was lost" '[ "$(psql notes "select count(*) from items where note like '"'"'before %'"'"'")" = 2 ] && [ "$(psql todo "select count(*) from items where note like '"'"'before %'"'"'")" = 2 ]'

# --- 3. rollback --app notes -------------------------------------------------------------
for db in notes todo; do psql "$db" "insert into items values ('after')" >/dev/null; done
echo after | mc pipe s3/notes-files/after.txt >/dev/null
mc mb s3/todo-files >/dev/null; echo after | mc pipe s3/todo-files/after.txt >/dev/null
# A whole-workspace backup after the per-app copies keeps them.
$SUDO bash "$REPO/scripts/backup.sh" --only "$ID" >/dev/null 2>&1
check "a whole-workspace backup keeps the per-app copies" \
  '$SUDO test -s "$BACKUP_DIR/pre-upgrade/$ID/postgres.sql.gz" && $SUDO test -s "$copy/pg-notes.dump" && $SUDO test -f "$copy/vol-notes_data/log" && $SUDO test -s "$BACKUP_DIR/pre-upgrade/$ID/r2026.1.2/todo/pg-todo.dump"'

set +e; OUT=$(bash "$REPO/scripts/rollback-workspace.sh" "$ID" --app notes --confirm notes --timeout 60 2>&1); RC=$?; set -e
echo "--- rollback --app notes (exit $RC)"; sed 's/^/    /' <<<"$OUT" | grep -v '^    *$' | head -20
check "rollback --app restores notes' data from its copy" '[ "$RC" = 0 ] && [ "$(psql notes "select count(*) from items where note = '"'"'after'"'"'")" = 0 ] && [ "$(psql notes "select count(*) from items where note = '"'"'before 2'"'"'")" = 1 ]'
check "notes' bucket: the object from before the copy is back, the one after it gone" '[ "$(objects notes-files)" = "before-1.txt " ]'
check "notes is held on r2026.1.1" '[ "$(version_of notes)" = 1 ] && grep -q "^NOTES_VERSION=1  # hold: notes put back on r2026.1.1" "$WS/.env" && [ "$(rel held)" = notes ]'
check "todo keeps its new record and object" '[ "$(psql todo "select count(*) from items where note = '"'"'after'"'"'")" = 1 ] && [ "$(version_of todo)" = 2 ] && [ "$(objects todo-files)" = "after.txt " ]'
check "a missing bucket was copied as missing" '$SUDO test -f "$BACKUP_DIR/pre-upgrade/$ID/r2026.1.2/todo/buckets/todo-files.absent"'

# --- 4. the Updating page ----------------------------------------------------------------
mkdir -p "$WS/caddy/updating"; : > "$WS/caddy/updating/todo.$ID.test"; dc stop todo >/dev/null 2>&1
page=$(curl -s -w '\n%{http_code}' --resolve "todo.$ID.test:$PORT:127.0.0.1" "http://todo.$ID.test:$PORT/")
rm -f "$WS/caddy/updating/todo.$ID.test"
plain=$(curl -s -o /dev/null -w '%{http_code}' --resolve "todo.$ID.test:$PORT:127.0.0.1" "http://todo.$ID.test:$PORT/")
dc start todo >/dev/null 2>&1
check "a host being upgraded answers 503 with the Updating page" '[ "$(tail -1 <<<"$page")" = 503 ] && grep -q "Updating, back in a few minutes" <<<"$page"'
check "without its marker, the same host answers a plain 502" '[ "$plain" = 502 ]'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
