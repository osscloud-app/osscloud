#!/usr/bin/env bash
# Weekly restore drill (oss-restore-drill.timer; docs/UPGRADE-SAFETY.md):
# restores the newest nightly backup's database dumps of every workspace on
# this server into scratch Postgres and MySQL containers and counts the rows
# of each database. Nothing live is touched.
#
#   sudo scripts/restore-drill.sh            # every workspace
#   sudo scripts/restore-drill.sh <id>       # one workspace
#   sudo scripts/restore-drill.sh --chat ... # post a failure to the Chat webhook
#
# Fails when a dump is missing or doesn't load, or a database that has rows
# live comes back empty. DRILL_DIR (default /var/tmp) holds the restored dumps
# while it runs. The Chat webhook is DRILL_CHAT_WEBHOOK in
# /etc/oss-backup.env, else the workspace's STATUS_MATTERMOST_WEBHOOK.
set -uo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
CONF=${OSS_BACKUP_CONF:-/etc/oss-backup.env}
[ -r "$CONF" ] || { echo "can't read $CONF (run with sudo)" >&2; exit 2; }
set -a; . "$CONF"; set +a
: "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD:?}"
RESTIC_IMAGE=${RESTIC_IMAGE:-restic/restic:0.19.1}
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
LIST=${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}
HOST_TAG=${BACKUP_HOST:-$(hostname -s)}
CHAT=0; ONLY=""
for a in "$@"; do case "$a" in --chat) CHAT=1 ;; -*) echo "unknown option $a" >&2; exit 2 ;; *) ONLY=$a ;; esac; done

SCRATCH=$(mktemp -d "${DRILL_DIR:-/var/tmp}/oss-drill.XXXXXX")
STAMP=$(date +%s)
cleanup() {
  docker rm -f "oss-drill-pg-$STAMP" "oss-drill-my-$STAMP" >/dev/null 2>&1 || true
  rm -rf "$SCRATCH"
}
trap cleanup EXIT
problems=""; report=""
fail() { problems+="$*"$'\n'; echo "FAIL  $*"; }
ok() { report+="$*"$'\n'; echo "ok    $*"; }

restic() {
  local repo_mount=()
  case "$RESTIC_REPOSITORY" in /*) repo_mount=(-v "$RESTIC_REPOSITORY:$RESTIC_REPOSITORY") ;; esac
  docker run --rm --network host --hostname "$HOST_TAG" \
    -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
    -v oss_restic_cache:/root/.cache/restic -v "$SCRATCH:/restore" "${repo_mount[@]}" "$RESTIC_IMAGE" "$@"
}
# rows_pg <container> <db>: exact row count of every table in the database.
rows_pg() {
  docker exec "$1" psql -U postgres -d "$2" -tAc "select coalesce(sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint), 0) from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')" 2>/dev/null
}

while read -r id project _rest <&3 || [ -n "${id:-}" ]; do
  case "${id:-}" in ''|\#*) continue ;; esac
  [ -z "$ONLY" ] || [ "$id" = "$ONLY" ] || continue
  role=$(sed -n 's/^ROLE=//p' "${STANDBY_CONF_DIR:-/etc/oss-standby}/$id.env" 2>/dev/null)
  [ -z "$role" ] || [ "$role" = primary ] || continue
  ws="$WORKSPACES_DIR/$id"
  [ -f "$ws/.env" ] || continue
  echo "== $id"
  dc() { (cd "$ws" && docker compose "$@" </dev/null); }
  pgv=$(grep -E '^POSTGRES_VERSION=' "$ws/versions.env" | cut -d= -f2-)
  myv=$(grep -E '^MYSQL_VERSION=' "$ws/versions.env" | cut -d= -f2-)
  snap=$(restic snapshots --json --tag nightly --host "$HOST_TAG" --latest 1 2>/dev/null | jq -r '.[-1].short_id // empty')
  [ -n "$snap" ] || { fail "$id: no nightly backup found"; continue; }
  rm -rf "${SCRATCH:?}/backup"
  restic restore "$snap" --target /restore --include "/backup/dumps/$id" >/dev/null 2>&1 || { fail "$id: restic restore of $snap failed"; continue; }
  dumps="$SCRATCH/backup/dumps/$id"
  taken=$(restic snapshots --json "$snap" 2>/dev/null | jq -r '.[0].time // "?"' | cut -c1-16)

  if [ -f "$dumps/postgres.sql.gz" ]; then
    c="oss-drill-pg-$STAMP"
    docker run -d --name "$c" -e POSTGRES_PASSWORD=drill "postgres:$pgv" >/dev/null || { fail "$id: scratch Postgres didn't start"; continue; }
    for _ in $(seq 1 60); do docker exec "$c" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 2; done
    sleep 3
    gzip -dc "$dumps/postgres.sql.gz" | docker exec -i "$c" psql -U postgres -d postgres -q >/dev/null 2>"$SCRATCH/pg.err"
    errs=$(grep -c ERROR "$SCRATCH/pg.err" || true)
    # Each database: rows restored, and rows live (0 when it has none).
    for db in $(docker exec "$c" psql -U postgres -tAc "select datname from pg_database where not datistemplate and datname <> 'postgres'"); do
      got=$(rows_pg "$c" "$db"); got=${got:-0}
      live=$(dc exec -T postgres psql -U postgres -d "$db" -tAc "select coalesce(sum(n_live_tup), 0) from pg_stat_user_tables" 2>/dev/null | tr -d ' ' || echo "?")
      if [ "$got" = 0 ] && [ "${live:-0}" != 0 ] && [ "$live" != "?" ]; then fail "$id: Postgres $db came back empty (about $live rows live)"
      else ok "$id: Postgres $db $got rows (backup $taken)"; fi
    done
    [ "$errs" -le 5 ] || fail "$id: Postgres load had $errs error lines: $(grep ERROR "$SCRATCH/pg.err" | head -3 | tr '\n' ' ')"
    docker rm -f "$c" >/dev/null 2>&1
  else
    fail "$id: no Postgres dump in $snap"
  fi

  if [ -f "$dumps/mysql.sql.gz" ]; then
    c="oss-drill-my-$STAMP"
    docker run -d --name "$c" -e MYSQL_ROOT_PASSWORD=drill "mysql:$myv" >/dev/null || { fail "$id: scratch MySQL didn't start"; continue; }
    for _ in $(seq 1 90); do docker exec "$c" mysql -uroot -pdrill -e 'select 1' >/dev/null 2>&1 && break; sleep 2; done
    if gzip -dc "$dumps/mysql.sql.gz" | docker exec -i "$c" mysql -uroot -pdrill 2>"$SCRATCH/my.err"; then
      for db in $(docker exec "$c" mysql -uroot -pdrill -N -e "select schema_name from information_schema.schemata where schema_name not in ('mysql','sys','information_schema','performance_schema')" 2>/dev/null); do
        got=$(docker exec "$c" mysql -uroot -pdrill -N -e "select table_name from information_schema.tables where table_schema = '$db' and table_type = 'BASE TABLE'" 2>/dev/null \
          | awk '{ printf "SELECT COUNT(*) FROM `%s`;\n", $0 }' | docker exec -i "$c" mysql -uroot -pdrill -N -D "$db" 2>/dev/null | awk '{ n += $1 } END { print n + 0 }')
        if [ "$got" = 0 ]; then fail "$id: MySQL $db came back empty"; else ok "$id: MySQL $db $got rows (backup $taken)"; fi
      done
    else
      fail "$id: MySQL load failed: $(grep -v Warning "$SCRATCH/my.err" | head -2 | tr '\n' ' ')"
    fi
    docker rm -f "$c" >/dev/null 2>&1
  fi
done 3< "$LIST"

if [ -n "$problems" ]; then
  if [ "$CHAT" = 1 ]; then
    hook=${DRILL_CHAT_WEBHOOK:-}
    [ -n "$hook" ] || [ -z "$ONLY" ] || hook=$(grep -E '^STATUS_MATTERMOST_WEBHOOK=' "$WORKSPACES_DIR/$ONLY/.env" 2>/dev/null | cut -d= -f2-)
    if [ -n "$hook" ]; then
      text=$(printf 'Restore drill on %s failed\n```\n%s```' "$HOST_TAG" "$problems")
      jq -n --arg t "$text" '{text: $t}' | curl -fsS -m 15 -o /dev/null -H 'Content-Type: application/json' --data-binary @- "$hook" || echo "posting to Chat failed" >&2
    fi
  fi
  echo "restore drill: problems above"
  exit 1
fi
echo "restore drill OK"
