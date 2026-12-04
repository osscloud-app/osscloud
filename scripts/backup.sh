#!/usr/bin/env bash
# Nightly backup of every workspace on this server (run by oss-backup.timer;
# see ops/).
#
#   sudo scripts/backup.sh            # back up now
#   sudo scripts/backup.sh snapshots  # list backups
#   sudo scripts/backup.sh restic ... # any restic command against the repository
#   sudo scripts/backup.sh --only <id> # one workspace, before an upgrade (tag
#                                      # pre-upgrade; no prune, no Healthchecks ping;
#                                      # dumps also kept in $BACKUP_DIR/pre-upgrade/<id>)
#   sudo scripts/backup.sh --only <id> --app <name> [--to <tag>] [--from <release>]
#       one app of one workspace (ops/apps.tsv): its databases dumped, its
#       volumes copied and its s3 buckets mirrored to
#       $BACKUP_DIR/pre-upgrade/<id>/<tag>/<name>/, then into
#       restic tagged pre-upgrade-<name>. Copies older than 30 days are removed.
#
# For each workspace in edge/workspaces.list:
#   - dumps its Postgres (pg_dumpall) and MySQL (mysqldump --all-databases),
#     consistent while the apps keep running
#   - adds its file volumes (uploads, documents, attachments), skipping the
#     database files (dumped instead), caches, logs and certificates
#   - adds its .env (secrets needed to restore) and the Documenso certificate
# plus the front door's settings, and the notetaker's database, recordings,
# transcripts and settings when it runs here. Everything goes into one restic repository,
# encrypted on this server before upload (RESTIC_PASSWORD: keep a copy
# off the server, or the backups can't be read). Then old backups are
# pruned: 7 daily, 4 weekly, 12 monthly. Sundays also verify a sample.
#
# Settings: /etc/oss-backup.env (root only), from ops/oss-backup.env.example.
# Healthchecks.io gets a start ping, then success or failure with the log.
set -uo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)

CONF=${OSS_BACKUP_CONF:-/etc/oss-backup.env}
[ -r "$CONF" ] || { echo "can't read $CONF (run with sudo; create it with scripts/install-ops.sh)" >&2; exit 1; }
set -a; . "$CONF"; set +a
: "${RESTIC_REPOSITORY:?RESTIC_REPOSITORY missing in $CONF}" "${RESTIC_PASSWORD:?RESTIC_PASSWORD missing in $CONF}"
RESTIC_IMAGE=${RESTIC_IMAGE:-restic/restic:0.19.1}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/oss}
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
VOLUMES_ROOT=${VOLUMES_ROOT:-/var/lib/docker/volumes}
HOST_TAG=${BACKUP_HOST:-$(hostname -s)}

# restic in a container: no install on the host. Volumes, dumps and settings
# are mounted read-only; a local repository path (tests) is mounted too.
restic() {
  local repo_mount=()
  case "$RESTIC_REPOSITORY" in /*) repo_mount=(-v "$RESTIC_REPOSITORY:$RESTIC_REPOSITORY") ;; esac
  [ -d "$PLATFORM/notetaker" ] && repo_mount+=(-v "$PLATFORM/notetaker:/backup/notetaker:ro")
  [ -d "$PLATFORM/phone" ] && repo_mount+=(-v "$PLATFORM/phone:/backup/phone:ro")
  docker run --rm --network host --hostname "$HOST_TAG" \
    -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
    -v oss_restic_cache:/root/.cache/restic \
    -v "$BACKUP_DIR:/backup/dumps:ro" \
    -v "$VOLUMES_ROOT:/backup/volumes:ro" \
    -v "$WORKSPACES_DIR:/backup/workspaces:ro" \
    -v "$PLATFORM/edge:/backup/edge:ro" \
    "${repo_mount[@]}" "$RESTIC_IMAGE" "$@"
}

ONLY=""; APP=""; APP_TO=""; APP_FROM=""
case "${1:-}" in
  snapshots) restic snapshots --compact; exit $? ;;
  restic) shift; restic "$@"; exit $? ;;
  --only)
    ONLY=${2:-}
    [[ "$ONLY" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "usage: $0 --only <workspace id> [--app <name> [--to <tag>] [--from <release>]]" >&2; exit 1; }
    grep -qE "^$ONLY[[:space:]]" "${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}" \
      || { echo "$ONLY isn't in edge/workspaces.list" >&2; exit 1; }
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in
        --app) APP=${2:-}; shift ;;
        --to) APP_TO=${2:-}; shift ;;
        --from) APP_FROM=${2:-}; shift ;;
        *) echo "unknown option $1" >&2; exit 1 ;;
      esac
      shift
    done
    [ -z "$APP$APP_TO$APP_FROM" ] || [[ "$APP" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "--to and --from need --app <name>" >&2; exit 1; }
    [[ "${APP_TO:-x}" =~ ^[A-Za-z0-9._-]+$ ]] && [[ "${APP_FROM:-x}" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad --to or --from" >&2; exit 1; } ;;
  '') ;;
  *) echo "usage: $0 [snapshots | restic <args> | --only <id> [--app <name>]]" >&2; exit 1 ;;
esac

# One app: its databases and volumes, before its upgrade.
if [ -n "$APP" ]; then
  set -e
  ws="$WORKSPACES_DIR/$ONLY"
  project=$(awk -v id="$ONLY" '$1 == id { print $2; exit }' "${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}")
  [ -f "$ws/.env" ] && [ -n "$project" ] || { echo "no workspace at $ws" >&2; exit 1; }
  WS=$ws; PROJECT=$project
  APPS_TSV=$ws/ops/apps.tsv; [ -f "$APPS_TSV" ] || APPS_TSV=$PLATFORM/ops/apps.tsv
  # shellcheck source=lib/apps.sh
  . "$PLATFORM/scripts/lib/apps.sh"
  app_exists "$APP" || { echo "no app $APP in $APPS_TSV" >&2; exit 1; }
  dc() { (cd "$ws" && docker compose "$@" </dev/null); }
  to=${APP_TO:-manual-$(date -u +%Y%m%dT%H%M%SZ)}
  base="$BACKUP_DIR/pre-upgrade/$ONLY"
  dest="$base/$to/$APP"
  umask 077
  mkdir -p "$base/$to"; rm -rf "$dest.tmp"; mkdir "$dest.tmp"
  fail() { echo "backup of $APP failed: $*" >&2; rm -rf "$dest.tmp"; exit 1; }
  running=" $(dc ps --services --status running | tr '\n' ' ') "
  echo "== $ONLY: $APP -> $dest"
  for d in $(app_field "$APP" databases); do
    kind=${d%%:*}; db=${d#*:}
    case "$kind" in
      pg)
        [[ $running == *" postgres "* ]] || fail "Postgres isn't running"
        has=$(dc exec -T postgres psql -U postgres -tAc "select 1 from pg_database where datname = '$db'") || fail "Postgres didn't answer"
        [ "$has" = 1 ] || { echo "database $db: none yet"; continue; }
        dc exec -T postgres pg_dump -U postgres -Fc --create -d "$db" > "$dest.tmp/pg-$db.dump" && [ -s "$dest.tmp/pg-$db.dump" ] \
          || fail "pg_dump of $db"
        # The dump reads back: one TABLE DATA entry per table.
        tables=$(dc exec -T postgres psql -U postgres -d "$db" -tAc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'") || fail "counting the tables of $db"
        listed=$( (cd "$ws" && docker compose exec -T postgres pg_restore --list) < "$dest.tmp/pg-$db.dump" | grep -c ' TABLE DATA ' || true)
        [ "$listed" -ge "$tables" ] || fail "the dump of $db lists $listed tables' data, the database has $tables"
        echo "database $db: $(du -h "$dest.tmp/pg-$db.dump" | cut -f1), $listed tables" ;;
      mysql)
        [[ $running == *" mysql "* ]] || fail "MySQL isn't running"
        has=$(dc exec -T -e DB="$db" mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "show databases like \"$DB\"" 2>/dev/null') || fail "MySQL didn't answer"
        [ "$has" = "$db" ] || { echo "database $db: none yet"; continue; }
        dc exec -T -e DB="$db" mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --events --triggers --databases "$DB" 2>/dev/null' \
          | gzip -6 > "$dest.tmp/mysql-$db.sql.gz" && [ "$(gzip -dc "$dest.tmp/mysql-$db.sql.gz" | head -c 100 | wc -c)" -gt 0 ] \
          || fail "mysqldump of $db"
        echo "database $db: $(du -h "$dest.tmp/mysql-$db.sql.gz" | cut -f1)" ;;
    esac
  done
  for v in $(app_field "$APP" volumes); do
    docker volume inspect "$(vol_name "$v")" >/dev/null 2>&1 || { echo "volume $v: none yet"; continue; }
    docker run --rm -v "$(vol_name "$v"):/v:ro" -v "$dest.tmp:/out" "$(helper_image)" \
      sh -c "mkdir /out/vol-$v && cp -a /v/. /out/vol-$v/" || fail "copy of volume $v"
    echo "volume $v: $(du -sh "$dest.tmp/vol-$v" | cut -f1)"
  done
  # Buckets in the workspace's s3 service, through its API.
  for b in $(app_field "$APP" buckets); do
    mkdir -p "$dest.tmp/buckets"
    [[ $running == *" s3 "* ]] || fail "s3 isn't running (bucket $b)"
    if ! s3_mc -- stat "s3/$b" >/dev/null 2>&1; then
      : > "$dest.tmp/buckets/$b.absent"; echo "bucket $b: none yet"; continue
    fi
    mkdir "$dest.tmp/buckets/$b"
    s3_mc -v "$dest.tmp/buckets:/out" -- mirror "s3/$b" "/out/$b" >/dev/null || fail "copy of bucket $b"
    echo "bucket $b: $(find "$dest.tmp/buckets/$b" -type f | wc -l | tr -d ' ') objects"
  done
  # What the app ran: the release and each of its version variables.
  {
    echo "app=$APP"; echo "workspace=$ONLY"; echo "from=$APP_FROM"; echo "to=$to"
    echo "taken=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    for var in $(app_field "$APP" versions); do
      val=$(env_line "$ws/.env" "$var")
      [ -n "$val" ] || [ -z "$APP_FROM" ] || val=$(git -C "$ws" show "$APP_FROM:versions.env" 2>/dev/null | grep -E "^$var=" | tail -1 | cut -d= -f2- || true)
      echo "$var=$val"
    done
  } > "$dest.tmp/meta"
  rm -rf "$dest"; mv "$dest.tmp" "$dest"
  if ! restic cat config >/dev/null 2>&1; then restic init >/dev/null || fail "restic init"; fi
  restic backup --no-scan --one-file-system --tag pre-upgrade --tag "pre-upgrade-$APP" --tag "ws-$ONLY" \
    "/backup/dumps/pre-upgrade/$ONLY/$to/$APP" || { echo "backup of $APP failed: restic backup (the copy in $dest stays)" >&2; exit 1; }
  find "$base" -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} + 2>/dev/null || true
  echo "backup of $APP OK: $dest"
  exit 0
fi

hc() { # hc <suffix> [body]: ping Healthchecks.io if configured (nightly only)
  [ -z "$ONLY" ] || return 0
  [ -n "${HC_BACKUP_URL:-}" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "${2:-}" "$HC_BACKUP_URL$1" || true
}

LOG=$(mktemp); trap 'rm -f "$LOG"' EXIT
exec > >(tee -a "$LOG") 2>&1
started=$(date +%s)
hc /start
problems=0
note() { echo "PROBLEM: $*"; problems=$((problems + 1)); }

umask 077
mkdir -p "$BACKUP_DIR"
paths=()

# fd 3, so commands in the loop (docker compose exec) can't eat the list.
while read -r id project _domain _extra <&3 || [ -n "${id:-}" ]; do
  case "${id:-}" in ''|\#*) continue ;; esac
  [ -z "$ONLY" ] || [ "$id" = "$ONLY" ] || continue
  # A standby (or fenced) copy is backed up by its primary.
  role=$(sed -n 's/^ROLE=//p' "${STANDBY_CONF_DIR:-/etc/oss-standby}/$id.env" 2>/dev/null)
  if [ -n "$role" ] && [ "$role" != primary ]; then echo "== $id: $role on this server, backed up by its primary"; continue; fi
  ws="$WORKSPACES_DIR/$id"
  [ -f "$ws/.env" ] || { note "workspace $id: no $ws/.env"; continue; }
  echo "== $id"
  out="$BACKUP_DIR/$id"; mkdir -p "$out"
  dc() { (cd "$ws" && docker compose "$@" </dev/null); }
  running=$(dc ps --services --status running 2>/dev/null)

  if grep -qx postgres <<<"$running"; then
    if dc exec -T postgres pg_dumpall -U postgres --clean --if-exists | gzip -6 > "$out/postgres.sql.gz.tmp" \
       && [ -s "$out/postgres.sql.gz.tmp" ]; then
      mv "$out/postgres.sql.gz.tmp" "$out/postgres.sql.gz"; echo "postgres: $(du -h "$out/postgres.sql.gz" | cut -f1)"
    else note "workspace $id: Postgres dump failed"; rm -f "$out/postgres.sql.gz.tmp"; fi
  else note "workspace $id: Postgres isn't running"; fi

  if grep -qx mysql <<<"$running"; then
    # The root password comes from the container's own environment.
    if dc exec -T mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --all-databases --single-transaction --routines --events --triggers 2>/dev/null' \
         | gzip -6 > "$out/mysql.sql.gz.tmp" && [ "$(gzip -dc "$out/mysql.sql.gz.tmp" | head -c 100 | wc -c)" -gt 0 ]; then
      mv "$out/mysql.sql.gz.tmp" "$out/mysql.sql.gz"; echo "mysql: $(du -h "$out/mysql.sql.gz" | cut -f1)"
    else note "workspace $id: MySQL dump failed"; rm -f "$out/mysql.sql.gz.tmp"; fi
  fi
  paths+=("/backup/dumps/$id")
  # Before an upgrade: also keep these dumps on the server (read by
  # scripts/rollback-workspace.sh).
  if [ -n "$ONLY" ]; then
    # The files only: per-app copies live in subfolders here.
    keep="$BACKUP_DIR/pre-upgrade/$id"; mkdir -p "$keep"
    rm -f "$keep"/postgres.sql.gz "$keep"/mysql.sql.gz "$keep"/taken "$keep"/release
    cp -p "$out"/*.sql.gz "$keep"/ 2>/dev/null || true
    git -C "$ws" describe --tags --always 2>/dev/null > "$keep/release" || true
    date -u +%Y-%m-%dT%H:%M:%SZ > "$keep/taken"
    echo "kept dumps in $keep"
  fi

  # File volumes. Skipped: database files (dumped above), Valkey and
  # RabbitMQ (queues/caches), Caddy (certificates), logs.
  while read -r vol; do
    case "${vol#"${project}"_}" in
      postgres_data|mysql_data|valkey_data|plane_mq|caddy_data|caddy_config|*_logs|plane_logs_*) continue ;;
    esac
    paths+=("/backup/volumes/$vol/_data")
  done < <(docker volume ls -q --filter "label=com.docker.compose.project=$project")

  paths+=("/backup/workspaces/$id/.env")
  [ -f "$ws/stack/documenso/cert.p12" ] && paths+=("/backup/workspaces/$id/stack/documenso/cert.p12")
done 3< "${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}"

[ -z "$ONLY" ] && for f in .env workspaces.list; do [ -f "$PLATFORM/edge/$f" ] && paths+=("/backup/edge/$f"); done

# The notetaker, when it runs on this server: Attendee's
# database (without each speaker's raw audio), the gateway's state with the
# transcripts and summaries,
# the recordings, and the settings needed to restore them.
nt() { docker compose -f "$PLATFORM/notetaker/compose.yaml" "$@" </dev/null; }
if [ -z "$ONLY" ] && [ -f "$PLATFORM/notetaker/.env" ] && nt ps --services --status running 2>/dev/null | grep -x postgres >/dev/null; then
  echo "== notetaker"
  out="$BACKUP_DIR/notetaker"; mkdir -p "$out"
  if nt exec -T postgres pg_dump -U attendee -d attendee --clean --if-exists --exclude-table-data=bots_audiochunk | gzip -6 > "$out/postgres.sql.gz.tmp" \
     && [ -s "$out/postgres.sql.gz.tmp" ]; then
    mv "$out/postgres.sql.gz.tmp" "$out/postgres.sql.gz"; echo "postgres: $(du -h "$out/postgres.sql.gz" | cut -f1)"
  else note "notetaker: Postgres dump failed"; rm -f "$out/postgres.sql.gz.tmp"; fi
  paths+=("/backup/dumps/notetaker")
  # A consistent copy of the gateway's store (SQLite), next to the live file.
  if nt exec -T gateway node -e "const { DatabaseSync } = require('node:sqlite'); const f = '/data/conversations.snapshot.db'; require('node:fs').rmSync(f, { force: true }); new DatabaseSync('/data/conversations.db').exec(\`pragma temp_store = memory; vacuum into '\${f}'\`)" 2>/dev/null; then
    echo "gateway store: snapshot taken"
  else note "notetaker: store snapshot failed"; fi
  for vol in notetaker_gateway notetaker_recordings; do
    [ -d "$VOLUMES_ROOT/$vol/_data" ] && paths+=("/backup/volumes/$vol/_data")
  done
  for f in .env gateway.env workspaces.json phone.json; do [ -f "$PLATFORM/notetaker/$f" ] && paths+=("/backup/notetaker/$f"); done
fi

# The phone, when it runs on this server: call recordings (the gateway's
# state above has their transcripts) and its settings.
if [ -z "$ONLY" ] && [ -f "$PLATFORM/phone/.env" ]; then
  echo "== phone"
  [ -d "$VOLUMES_ROOT/phone_recordings/_data" ] && paths+=("/backup/volumes/phone_recordings/_data")
  [ -f "$PLATFORM/phone/.env" ] && paths+=("/backup/phone/.env")
fi

if [ "${#paths[@]}" -eq 0 ]; then
  note "nothing to back up"
else
  if ! restic cat config >/dev/null 2>&1; then
    echo "initialising the repository"
    restic init || note "restic init failed"
  fi
  echo "uploading ${#paths[@]} paths"
  if [ -n "$ONLY" ]; then
    # No forget/prune here.
    restic backup --no-scan --one-file-system --tag pre-upgrade --tag "ws-$ONLY" --exclude-caches "${paths[@]}" || note "restic backup failed"
  else
    restic backup --no-scan --one-file-system --tag nightly --exclude-caches "${paths[@]}" || note "restic backup failed"
    # Pre-upgrade backups (--only) are kept for 30 days.
    restic forget --tag pre-upgrade --keep-within 30d || note "restic forget (pre-upgrade) failed"
    restic forget --tag nightly --keep-daily 7 --keep-weekly 4 --keep-monthly 12 --prune || note "restic forget/prune failed"
  fi
  # Per-app pre-upgrade copies older than 30 days.
  [ -n "$ONLY" ] || find "$BACKUP_DIR/pre-upgrade" -mindepth 2 -maxdepth 2 -type d -mtime +30 -exec rm -rf {} + 2>/dev/null || true
  if [ -z "$ONLY" ] && [ "$(date +%u)" = 7 ]; then
    restic check --read-data-subset=5% || note "restic check failed"
  fi
fi

took=$(( $(date +%s) - started ))
if [ "$problems" -eq 0 ]; then
  echo "backup OK in ${took}s"
  hc "" "$(tail -c 9000 "$LOG")"
else
  echo "backup finished with $problems problem(s) in ${took}s"
  hc /fail "$(tail -c 9000 "$LOG")"
  exit 1
fi
