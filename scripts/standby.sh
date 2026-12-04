#!/usr/bin/env bash
# Standby server for one workspace (docs/STANDBY.md).
# A second server keeps a copy of the workspace: Postgres and MySQL as
# replicas, file volumes copied every minute. It takes over by hand.
#
# Run on a server, from the platform checkout; it uses sudo.
#
# Setting up a pair (both servers prepared as in docs/SERVERS.md, front door up):
#   standby.sh keys                         on each: make this server's key, print it
#   standby.sh trust <peer tailscale IP> <the peer's key line>
#                                           on each: let the other server copy
#                                           files and fence this one (nothing else)
#   standby.sh enable <id> --peer-ip <ts IP> --peer-edge <name> --self-edge <name>
#                                           on the primary: replication on
#                                           (restarts Postgres and MySQL once)
#   standby.sh join <id> --peer-ip <ts IP> --peer-edge <name> --self-edge <name>
#                                           on the standby: copy everything, seed
#                                           the replicas, start the minute sync
#   standby.sh dns-layout <id>              once: every name of the workspace via <domain>
#
# Day to day:
#   standby.sh status <id>                  role, replication, last sync
#   standby.sh check-all                    problems only (scripts/watch.sh)
#   standby.sh sync-all                     the minute timer (oss-standby-sync)
#   standby.sh guard                        whenever Docker starts (oss-standby-guard):
#                                           a primary DNS no longer points at stops
#   standby.sh install                      (re)install the sync timer and the guard
#
# Switching (on the standby):
#   standby.sh promote <id>                 fence the primary, catch up, promote,
#                                           start the apps, move DNS
#   standby.sh promote <id> --primary-off   the primary can't be reached and you
#                                           have powered it off at the provider
#   standby.sh switchover <id>              planned: same as promote, but refuses
#                                           unless the primary can be reached
#   standby.sh resume <id>                  on the primary, after a switchover that
#                                           stopped halfway: writable again, apps up
# Afterwards (on the old primary, now fenced):
#   standby.sh rebuild <id>                 seed it again as the new standby
#
# Options for enable/join: --listen <this server's tailscale IP> (default:
# tailscale ip -4), --peer-ssh-user <user> (default ubuntu), --calls-ip <this
# server's public IPv4> (join; default: <self-edge>'s address). promote:
# --no-dns (leave DNS alone), --yes (no question).
#
# Both servers use the same paths (platform checkout, /srv/workspaces). Settings that
# differ in tests go in /etc/oss-standby/standby.conf (WORKSPACES_DIR,
# VOLUMES_ROOT, EDGE_DATA_VOLUME, CF_API).
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
ME="$PLATFORM/scripts/standby.sh"
CONF_DIR=/etc/oss-standby
# shellcheck disable=SC1091
[ -r "$CONF_DIR/standby.conf" ] && . "$CONF_DIR/standby.conf"
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
VOLUMES_ROOT=${VOLUMES_ROOT:-/var/lib/docker/volumes}
EDGE_DATA_VOLUME=${EDGE_DATA_VOLUME:-edge_data}
STATE_DIR=${STATE_DIR:-/var/lib/oss-standby}
CF_API=${CF_API:-https://api.cloudflare.com/client/v4}
KEY=$CONF_DIR/id_ed25519
# .env keys that belong to the server, not the workspace: the sync keeps them.
LOCAL_KEYS=(CALLS_PUBLIC_IP REPL_LISTEN REPL_SERVER_ID)
# Volumes not copied (as in backup.sh): database files (replicated instead),
# Valkey and RabbitMQ (caches and queues), Caddy, logs.
skip_volume() { case "$1" in postgres_data|mysql_data|valkey_data|plane_mq|caddy_data|caddy_config|*_logs|plane_logs_*) return 0 ;; esac; return 1; }

T0=$(date +%s)
say() { echo "[$(date -u +%H:%M:%S) +$(( $(date +%s) - T0 ))s] $*"; }
die() { echo "standby: $*" >&2; exit 1; }
usage() { sed -n '2,46p' "$ME" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

cmd=${1:-help}; shift || true
case "$cmd" in serve|help|-h|--help) ;; *)
  [ "$(id -u)" -eq 0 ] || exec sudo -n "$ME" "$cmd" "$@" ;;
esac

# ---- one workspace ---------------------------------------------------------

load() {
  ID=${1:-}
  [[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "bad or missing workspace id: '$ID'"
  WS=$WORKSPACES_DIR/$ID; RF=$CONF_DIR/$ID.env
  ROLE=""; PEER_IP=""; PEER_EDGE=""; SELF_EDGE=""; PEER_SSH_USER=ubuntu
  REPL_LISTEN=""; REPL_SERVER_ID=""; CALLS_PUBLIC_IP=""
  # shellcheck disable=SC1090
  [ -f "$RF" ] && . "$RF"
  SLOT=standby_${ID//-/_}
  DOMAIN=$(env_get DOMAIN); PROJECT=$(env_get COMPOSE_PROJECT_NAME); PROJECT=${PROJECT:-$ID}
  mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
  # Temp files go in the state folder.
  export TMPDIR=$STATE_DIR
}
save_role() {
  mkdir -p "$CONF_DIR"
  cat > "$RF.tmp" <<EOF
# Standby pair for workspace $ID (scripts/standby.sh). ROLE: primary, standby or fenced.
ROLE=$ROLE
PEER_IP=$PEER_IP
PEER_EDGE=$PEER_EDGE
SELF_EDGE=$SELF_EDGE
PEER_SSH_USER=$PEER_SSH_USER
# This server's own values in the workspace's .env; the sync always puts
# these back (never copied from the other server).
REPL_LISTEN=$REPL_LISTEN
REPL_SERVER_ID=$REPL_SERVER_ID
CALLS_PUBLIC_IP=$CALLS_PUBLIC_IP
EOF
  chmod 644 "$RF.tmp"; mv "$RF.tmp" "$RF"
}
set_role() { ROLE=$1; save_role; say "role on this server: $ROLE"; }

env_get() { grep -E "^$1=" "${2:-$WS/.env}" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
# set_env <file> KEY value: replace the KEY= line (dropping any later
# duplicates); without one, the first commented "# KEY=" line; else append.
set_env() {
  local f=$1 tmp live=0; tmp=$(mktemp)
  grep -qE "^$2=" "$f" && live=1
  awk -v k="$2" -v line="$2=$3" -v live="$live" '
    $0 ~ "^" k "=" { if (!done) print line; done = 1; next }
    !live && !done && $0 ~ "^# *" k "=" { print line; done = 1; next }
    { print }
    END { if (!done) print line }' "$f" > "$tmp"
  cat "$tmp" > "$f"; rm -f "$tmp"
}

dc() { (cd "$WS" && docker compose "$@" </dev/null); }
services() { dc config --services 2>/dev/null; }
has_mysql() { grep -qx mysql <<<"$(services)"; }
psql_local() { dc exec -T postgres psql -U postgres -d postgres -AtqX -v ON_ERROR_STOP=1 -c "$1"; }
mysql_local() { dc exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B -e "$1"' sh "$1"; }

wait_healthy() { # <service> [seconds]
  local svc=$1 t=${2:-300} i=0 st
  while [ "$i" -lt "$t" ]; do
    st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(dc ps -q "$svc")" 2>/dev/null || true)
    case "$st" in healthy) return 0 ;; esac
    sleep 3; i=$((i + 3))
  done
  die "$svc isn't healthy after ${t}s"
}
# Every container of the workspace started and healthy (one-off jobs may have exited 0).
wait_all_healthy() { # [seconds]
  local t=${1:-900} i=0 pending
  while [ "$i" -lt "$t" ]; do
    pending=$(dc ps -a --format '{{.Service}} {{.State}} {{.Health}} {{.ExitCode}}' | awk '
      $2 == "running" && ($3 == "starting" || $3 == "unhealthy") { print $1; next }
      $2 == "restarting" || $2 == "created" { print $1; next }
      $2 == "exited" && $NF != 0 { print $1 }' | tr '\n' ' ')
    [ -n "$pending" ] || return 0
    [ $((i % 30)) -eq 0 ] && say "waiting for: $pending"
    sleep 5; i=$((i + 5))
  done
  say "still not healthy after ${t}s: $pending"; return 1
}

# Fence here: Docker may not start any of the workspace's containers again
# (restart policy off), then stop them. rebuild/promote recreate the
# containers from Compose, which restores their policy.
# "kill" (the boot guard): no clean stop. The promote's fence stops cleanly:
# a clean Postgres shutdown hands the standby its last changes.
fence_local() {
  local ids; ids=$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker update --restart=no $ids >/dev/null 2>&1 || true
  if [ "${1:-}" = kill ]; then
    ids=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT")
    # shellcheck disable=SC2086
    [ -z "$ids" ] || docker kill $ids >/dev/null 2>&1 || true
  fi
  dc stop >/dev/null 2>&1 || true
}

nonlocal_bind() {
  # Published ports bind to the Tailscale address; this lets Docker start the
  # databases at boot even if Tailscale isn't up yet.
  echo 'net.ipv4.ip_nonlocal_bind=1' > /etc/sysctl.d/90-oss-standby.conf
  sysctl -q -p /etc/sysctl.d/90-oss-standby.conf
}

install_units() {
  local u
  for u in oss-standby-sync.service oss-standby-sync.timer oss-standby-guard.service; do
    sed "s#@PLATFORM@#$PLATFORM#g" "$PLATFORM/ops/systemd/$u" > "/etc/systemd/system/$u"
  done
  systemctl daemon-reload
  systemctl enable --now oss-standby-sync.timer >/dev/null 2>&1
  systemctl enable oss-standby-guard.service >/dev/null 2>&1
}

# ---- the other server ------------------------------------------------------

RSH() { echo "ssh -i $KEY -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$CONF_DIR/known_hosts"; }
peer() { $(RSH) "$PEER_SSH_USER@$PEER_IP" "$@" </dev/null; }
# pull <rsync options...> <remote path> <local path>: read-only copy from the peer.
# Exit 24 (files vanished while copying) is normal for live volumes.
pull() {
  local n=$# src=${*: -2:1} dst=${*: -1}
  set -- "${@:1:$((n - 2))}"
  rsync -aH --numeric-ids -e "$(RSH)" "$@" "$PEER_SSH_USER@$PEER_IP:$src" "$dst" || { local rc=$?; [ "$rc" = 24 ] || return "$rc"; }
}

# What the peer's key may do here (its forced command in authorized_keys).
serve() {
  local c=${SSH_ORIGINAL_COMMAND:-}
  case "$c" in
    "rsync --server --sender "*)
      exec sudo -n --preserve-env=SSH_ORIGINAL_COMMAND "$(command -v rrsync || echo /usr/bin/rrsync)" -ro / ;;
    "fence "*|"stop-apps "*|"position "*|"role "*|"server-id "*)
      # shellcheck disable=SC2086
      set -- $c
      [ $# -eq 2 ] && [[ "$2" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "refused" >&2; exit 1; }
      exec sudo -n "$ME" "remote-$1" "$2" ;;
    *) echo "standby.sh serve: refused: $c" >&2; exit 1 ;;
  esac
}

# ---- DNS (Cloudflare, the zone of the workspace's base domain) ---------------

cf() {
  local m=$1 p=$2 tok; shift 2
  tok=$(grep -E '^CLOUDFLARE_API_TOKEN=' "$PLATFORM/edge/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"')
  [ -n "$tok" ] || { echo "no CLOUDFLARE_API_TOKEN in edge/.env" >&2; return 1; }
  # The token goes to curl on stdin, never on the command line.
  printf 'header = "Authorization: Bearer %s"\n' "$tok" |
    curl -fsS -m 20 -K - -X "$m" -H 'Content-Type: application/json' "$CF_API$p" "$@"
}
cf_zone() { cf GET "/zones?name=${DOMAIN#*.}" | jq -r '.result[0].id // empty'; }
cf_record() { # <zone> <name>: the first record's JSON
  cf GET "/zones/$1/dns_records?name=$(printf '%s' "$2" | sed 's/\*/%2A/')" | jq -c '.result[0] // empty'
}
dns_get() { # <name>: where it points, from Cloudflare itself (not a cache)
  local z; z=$(cf_zone) && [ -n "$z" ] || return 1
  cf_record "$z" "$1" | jq -r '.content // empty' | tr '[:upper:]' '[:lower:]' | sed 's/\.$//'
}
dns_set() { # <name> <target> [ttl]: point an existing CNAME elsewhere
  local z rec id type
  z=$(cf_zone) && [ -n "$z" ] || die "Cloudflare zone ${DOMAIN#*.} not found"
  rec=$(cf_record "$z" "$1"); [ -n "$rec" ] || die "no DNS record $1"
  id=$(jq -r .id <<<"$rec"); type=$(jq -r .type <<<"$rec")
  [ "$type" = CNAME ] || die "$1 is a $type record, not a CNAME (standby.sh dns-layout)"
  cf PATCH "/zones/$z/dns_records/$id" --data "{\"content\":\"$2\",\"ttl\":${3:-60},\"proxied\":false}" >/dev/null
}

# ---- databases -------------------------------------------------------------

seed_pg() {
  local port; port=$(env_get REPL_PG_PORT); port=${port:-15432}
  dc stop postgres >/dev/null 2>&1 || true
  say "Postgres: copying the primary's whole cluster (pg_basebackup)"
  ( export PGPASSWORD; PGPASSWORD=$(env_get REPL_PG_PASSWORD)
    dc run --rm --no-deps -T --user root -e PGPASSWORD --entrypoint sh postgres -c '
      set -e
      find "$PGDATA" -mindepth 1 -delete
      chown postgres:postgres "$PGDATA"; chmod 700 "$PGDATA"
      # Drops any slot left from an earlier seed.
      psql "host=$1 port=$2 user=replicator dbname=replication replication=true" -c "DROP_REPLICATION_SLOT $3" >/dev/null 2>&1 || true
      "$(command -v gosu || command -v su-exec)" postgres pg_basebackup -h "$1" -p "$2" -U replicator -D "$PGDATA" -R -X stream -C -S "$3"
    ' sh "$PEER_IP" "$port" "$SLOT" )
  dc up -d --no-deps postgres >/dev/null 2>&1
  wait_healthy postgres 300
  [ "$(psql_local 'SELECT pg_is_in_recovery()')" = t ] || die "Postgres came up as a primary, not a standby"
  say "Postgres: streaming from the primary"
}

seed_mysql() {
  local port; port=$(env_get REPL_MYSQL_PORT); port=${port:-13306}
  dc stop mysql >/dev/null 2>&1 || true
  dc run --rm --no-deps -T --user root --entrypoint sh mysql -c 'find /var/lib/mysql -mindepth 1 -delete' >/dev/null
  say "MySQL: starting empty (first start takes a minute)"
  dc up -d --no-deps mysql >/dev/null 2>&1
  wait_healthy mysql 600
  mysql_local "SET GLOBAL super_read_only=OFF; SET GLOBAL read_only=OFF; RESET BINARY LOGS AND GTIDS"
  say "MySQL: copying the primary's databases (mysqldump)"
  # pipefail: a failed dump fails the copy.
  dc exec -T mysql bash -c '
    set -eo pipefail; export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
    mysqldump -h "$1" -P "$2" -uroot --ssl-mode=REQUIRED --all-databases --single-transaction \
      --set-gtid-purged=ON --routines --events --triggers | mysql -uroot' bash "$PEER_IP" "$port" \
    || die "copying MySQL from the primary failed"
  ( export RPW; RPW=$(env_get REPL_MYSQL_PASSWORD)
    dc exec -T -e RPW mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -e "
      FLUSH PRIVILEGES;
      CHANGE REPLICATION SOURCE TO SOURCE_HOST=\"$1\", SOURCE_PORT=$2, SOURCE_USER=\"replicator\",
        SOURCE_PASSWORD=\"$RPW\", SOURCE_AUTO_POSITION=1, SOURCE_SSL=1;
      START REPLICA;
      SET PERSIST super_read_only=ON;"' sh "$PEER_IP" "$port" )
  local i
  for i in $(seq 1 30); do
    [ "$(mysql_local "SELECT SERVICE_STATE FROM performance_schema.replication_connection_status")" = ON ] && { say "MySQL: replicating from the primary"; return 0; }
    sleep 2
  done
  die "MySQL replication didn't connect: $(mysql_local "SELECT LAST_ERROR_MESSAGE FROM performance_schema.replication_connection_status" 2>/dev/null)"
}

pg_position() { psql_local "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END"; }
mysql_position() { mysql_local "SELECT @@GLOBAL.gtid_executed" | tr -d '\n'; }

# ---- the minute sync (on the standby) ----------------------------------------

sync_files() { # folder, .env, volumes, front door
  local rc=0 vol name peer_env="$STATE_DIR/$ID.env.peer" changed
  pull --delete --exclude=/.env --exclude=/.upgrade.lock/ "$WS/" "$WS/" || { say "copy of the workspace folder failed"; return 1; }
  pull "$WS/.env" "$peer_env" || { say "copy of .env failed"; return 1; }
  # The primary's .env, with this server's own keys (from the role file) put
  # back. Checked before it's written.
  changed=$(mktemp) || return 1
  cat "$peer_env" > "$changed" || return 1
  for name in "${LOCAL_KEYS[@]}"; do
    [ -z "${!name}" ] || set_env "$changed" "$name" "${!name}" || { rm -f "$changed"; say "merging .env failed"; return 1; }
    if [ -n "${!name}" ] && [ "$(env_get "$name" "$changed")" != "${!name}" ]; then
      rm -f "$changed"; say "merging .env failed: $name isn't this server's"; return 1
    fi
  done
  if ! cmp -s "$changed" "$WS/.env"; then cat "$changed" > "$WS/.env"; say ".env updated from the primary"; fi
  rm -f "$changed"

  # New images or services (a release, a new app): pull and create them.
  # Databases follow their image.
  if [ -f "$STATE_DIR/$ID.seeded" ]; then
    local hash; hash=$( { dc config --images; services; } 2>/dev/null | sort | sha256sum | cut -c1-16)
    if [ "$hash" != "$(cat "$STATE_DIR/$ID.images" 2>/dev/null)" ]; then
      say "images or services changed: pulling"
      dc pull -q --ignore-pull-failures >/dev/null 2>&1 || true
      dc create --no-recreate >/dev/null 2>&1 || true
      echo "$hash" > "$STATE_DIR/$ID.images"
    fi
    # shellcheck disable=SC2046
    dc up -d --no-deps postgres $(has_mysql && echo mysql) >/dev/null 2>&1 || { say "starting the replicas failed"; rc=1; }
  fi

  while read -r vol; do
    skip_volume "${vol#"${PROJECT}"_}" && continue
    pull --delete "$VOLUMES_ROOT/$vol/_data/" "$VOLUMES_ROOT/$vol/_data/" || { say "copy of volume $vol failed"; rc=1; }
  done < <(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT")

  sync_edge || rc=1
  return "$rc"
}

# The workspace's line in the front door list, and the certificates of the
# workspace's extra hosts (HTTP challenge), copied from the primary.
sync_edge() {
  local peer_list="$STATE_DIR/workspaces.list.peer" line cur h list="$PLATFORM/edge/workspaces.list"
  pull "$PLATFORM/edge/workspaces.list" "$peer_list" || { say "copy of the front door list failed"; return 1; }
  line=$(awk -v id="$ID" '$1 == id' "$peer_list")
  [ -n "$line" ] || { say "the primary's front door doesn't list $ID"; return 1; }
  local extras; extras=$(awk '{ for (i = 4; i <= NF; i++) print $i }' <<<"$line")
  if [ -n "$extras" ]; then
    local certs="$VOLUMES_ROOT/$EDGE_DATA_VOLUME/_data/caddy/certificates" f=(--include='/*/')
    # Creates the front door's volume the way Compose would, if it doesn't
    # exist yet.
    docker volume inspect "$EDGE_DATA_VOLUME" >/dev/null 2>&1 \
      || docker volume create --label com.docker.compose.project=edge --label com.docker.compose.volume=data "$EDGE_DATA_VOLUME" >/dev/null
    for h in $extras; do f+=(--include="/*/$h/***"); done
    mkdir -p "$certs"
    pull "${f[@]}" --exclude='*' "$certs/" "$certs/" || { say "copy of certificates failed"; return 1; }
  fi
  touch "$list"
  cur=$(awk -v id="$ID" '$1 == id' "$list")
  if [ "$cur" != "$line" ]; then
    local tmp; tmp=$(mktemp)
    awk -v id="$ID" '$1 != id' "$list" > "$tmp"; echo "$line" >> "$tmp"; cat "$tmp" > "$list"; rm -f "$tmp"
    say "front door: $ID listed as on the primary; applying"
    "$PLATFORM/scripts/edge-sync.sh" >/dev/null || { say "edge-sync failed"; return 1; }
  fi
}

sync_one() {
  load "$1"
  [ "$ROLE" = standby ] || return 0
  exec 9>"$STATE_DIR/$ID.lock"
  flock -n 9 || { say "$ID: a sync is already running"; return 0; }
  local start; start=$(date +%s)
  if sync_files; then
    echo "$(date +%s) $(( $(date +%s) - start ))" > "$STATE_DIR/$ID.synced"
  else
    say "$ID: sync had problems"; return 1
  fi
}

# ---- checks --------------------------------------------------------------------

# Problems only, one per line (watch.sh adds them to its list).
check_one() {
  load "$1"
  local p=() v
  case "$ROLE" in
    primary)
      v=$(psql_local "SELECT active FROM pg_replication_slots WHERE slot_name = '$SLOT'" 2>/dev/null || true)
      [ "$v" = t ] || p+=("standby $ID: the standby isn't connected to Postgres (slot $SLOT ${v:-missing})")
      v=$(psql_local "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint FROM pg_replication_slots WHERE slot_name = '$SLOT'" 2>/dev/null || true)
      [ -z "$v" ] || [ "$v" -lt $((1024 * 1024 * 1024)) ] || p+=("standby $ID: Postgres is holding $((v / 1024 / 1024)) MB of WAL for the standby")
      if has_mysql; then
        v=$(mysql_local "SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_COMMAND LIKE 'Binlog Dump%'" 2>/dev/null || true)
        [ "${v:-0}" -gt 0 ] || p+=("standby $ID: the standby isn't connected to MySQL")
      fi ;;
    standby)
      v=$(psql_local "SELECT status || ' ' || COALESCE(EXTRACT(EPOCH FROM now() - last_msg_receipt_time)::int, 9999) FROM pg_stat_wal_receiver" 2>/dev/null || true)
      case "$v" in
        "streaming "*) [ "${v#* }" -lt 120 ] || p+=("standby $ID: nothing from the primary's Postgres for ${v#* }s") ;;
        *) p+=("standby $ID: Postgres isn't streaming from the primary (${v:-not running})") ;;
      esac
      if has_mysql; then
        v=$(mysql_local "SELECT CONCAT(c.SERVICE_STATE, '/', a.SERVICE_STATE) FROM performance_schema.replication_connection_status c, performance_schema.replication_applier_status a" 2>/dev/null || true)
        [ "$v" = ON/ON ] || p+=("standby $ID: MySQL replication isn't running (${v:-not running})")
      fi
      v=$(cut -d' ' -f1 "$STATE_DIR/$ID.synced" 2>/dev/null || echo 0)
      [ $(( $(date +%s) - v )) -lt 300 ] || p+=("standby $ID: files last copied $(( ($(date +%s) - v) / 60 )) min ago")
      if [ -n "$PEER_EDGE" ] && [ -n "$DOMAIN" ]; then
        v=$(curl -sk -o /dev/null -m 15 -w '%{http_code}' --connect-to "::$PEER_EDGE:443" "https://apps.$DOMAIN/" || true)
        case "$v" in 2??|3??|401|403) ;; *) p+=("standby $ID: the primary ($PEER_EDGE) doesn't answer for apps.$DOMAIN (HTTP $v)") ;; esac
      fi ;;
    fenced) p+=("standby $ID: this server is fenced; rebuild it as the standby (standby.sh rebuild $ID)") ;;
  esac
  [ "${#p[@]}" -eq 0 ] || printf '%s\n' "${p[@]}"
}

status_one() {
  load "$1"
  echo "workspace $ID ($DOMAIN): this server is the ${ROLE:-(not in a pair)}; peer $PEER_EDGE ($PEER_IP)"
  case "$ROLE" in
    primary)
      echo "  Postgres slot: $(psql_local "SELECT 'active=' || active || ', behind ' || pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots WHERE slot_name = '$SLOT'" 2>/dev/null || echo '?')"
      echo "  Postgres sent: $(psql_local "SELECT state || ', replay lag ' || COALESCE(replay_lag::text, '0') FROM pg_stat_replication WHERE application_name <> '' LIMIT 1" 2>/dev/null || echo '?')" ;;
    standby|fenced)
      echo "  Postgres: $(psql_local "SELECT CASE WHEN pg_is_in_recovery() THEN 'standby, ' ELSE 'PRIMARY, ' END || COALESCE((SELECT status || ', last message ' || EXTRACT(EPOCH FROM now() - last_msg_receipt_time)::int || 's ago' FROM pg_stat_wal_receiver), 'not receiving') || ', last change replayed ' || COALESCE(to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || ' UTC', 'never')" 2>/dev/null || echo 'not running')"
      if has_mysql; then
        echo "  MySQL: $(mysql_local "SELECT CONCAT('receiving ', c.SERVICE_STATE, ', applying ', a.SERVICE_STATE, ', last received ', IFNULL(DATE_FORMAT(c.LAST_QUEUED_TRANSACTION_END_QUEUE_TIMESTAMP, '%Y-%m-%d %H:%i:%s'), 'nothing yet'), IF(c.LAST_ERROR_MESSAGE <> '', CONCAT(', error: ', c.LAST_ERROR_MESSAGE), '')) FROM performance_schema.replication_connection_status c, performance_schema.replication_applier_status a" 2>/dev/null || echo 'not running')"
      fi
      if [ -f "$STATE_DIR/$ID.synced" ]; then
        read -r at took < "$STATE_DIR/$ID.synced"
        echo "  files: copied $(( $(date +%s) - at ))s ago (took ${took}s)"
      else echo "  files: never copied"; fi ;;
  esac
  local probs; probs=$(check_one "$ID" || true)
  if [ -n "$probs" ]; then echo "  PROBLEMS:"; sed 's/^/    /' <<<"$probs"; else echo "  OK"; fi
}

for_each() { # <function>: every workspace in a pair on this server
  local f rc=0
  for f in "$CONF_DIR"/*.env; do
    [ -f "$f" ] || continue
    ( "$1" "$(basename "$f" .env)" ) || rc=1
  done
  return "$rc"
}

alert() { # Healthchecks (the watch's check) and the journal
  logger -t oss-standby "$*" 2>/dev/null || true
  local url; url=$(grep -E '^HC_WATCH_URL=' /etc/oss-backup.env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)
  [ -z "$url" ] || curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "$*" "$url/fail" || true
}

# ---- commands ------------------------------------------------------------------

parse_pair_args() {
  LISTEN=""; CALLS_IP=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --peer-ip) PEER_IP=${2:-}; shift 2 ;;
      --peer-edge) PEER_EDGE=${2:-}; shift 2 ;;
      --self-edge) SELF_EDGE=${2:-}; shift 2 ;;
      --peer-ssh-user) PEER_SSH_USER=${2:-}; shift 2 ;;
      --listen) LISTEN=${2:-}; shift 2 ;;
      --calls-ip) CALLS_IP=${2:-}; shift 2 ;;
      *) die "unknown option $1" ;;
    esac
  done
  [ -n "$PEER_IP" ] && [ -n "$PEER_EDGE" ] && [ -n "$SELF_EDGE" ] || die "--peer-ip, --peer-edge and --self-edge are required"
  [ -n "$LISTEN" ] || LISTEN=$(tailscale ip -4 2>/dev/null | head -1 || true)
  [ -n "$LISTEN" ] || die "no Tailscale address: give --listen"
  [ -f "$KEY" ] || die "no $KEY yet: run standby.sh keys (and trust it on the other server)"
}

case "$cmd" in
  help|-h|--help) usage 0 ;;
  serve) serve ;;

  keys)
    mkdir -p "$CONF_DIR"; chmod 755 "$CONF_DIR"
    [ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C "oss-standby@$(hostname -s)" -f "$KEY"
    echo "This server's key (give it to standby.sh trust on the other server):"
    cat "$KEY.pub" ;;

  trust)
    ip=${1:-}; shift || true; pub="$*"
    [[ "$ip" =~ ^[0-9a-f.:]+$ ]] && [[ "$pub" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+ ]] || die "usage: standby.sh trust <peer tailscale IP> <ssh-ed25519 key line>"
    user=${TRUST_USER:-${SUDO_USER:-ubuntu}}
    home=$(getent passwd "$user" | cut -d: -f6); [ -n "$home" ] || die "no user $user"
    body=$(awk '{ print $2 }' <<<"$pub")
    install -d -m 700 -o "$user" -g "$(id -gn "$user")" "$home/.ssh"
    touch "$home/.ssh/authorized_keys"; chown "$user:" "$home/.ssh/authorized_keys"; chmod 600 "$home/.ssh/authorized_keys"
    # Replace any earlier line for this key (e.g. the peer's address changed).
    tmp=$(mktemp); grep -vF "$body" "$home/.ssh/authorized_keys" > "$tmp" || true
    printf 'from="%s",restrict,command="%s serve" %s\n' "$ip" "$ME" "$pub" >> "$tmp"
    cat "$tmp" > "$home/.ssh/authorized_keys"; rm -f "$tmp"
    echo "trusted: $ip may copy files from this server and fence it (as $user)" ;;

  enable)
    load "${1:-}"; shift || true
    parse_pair_args "$@"
    [ -f "$WS/.env" ] || die "no workspace at $WS"
    [ -f "$WS/compose.replication.yaml" ] || die "$ID's release has no compose.replication.yaml: upgrade it to a release with standby support first"
    [ "$ROLE" != standby ] || die "this server is $ID's standby, not its primary"
    e="$WS/.env"
    ROLE=primary; REPL_LISTEN=$LISTEN
    REPL_SERVER_ID=$(env_get REPL_SERVER_ID); REPL_SERVER_ID=${REPL_SERVER_ID:-1}
    CALLS_PUBLIC_IP=$(env_get CALLS_PUBLIC_IP)
    save_role
    set_env "$e" REPL_LISTEN "$LISTEN"
    set_env "$e" REPL_SERVER_ID "$REPL_SERVER_ID"
    [ -n "$(env_get REPL_PG_PORT)" ] || set_env "$e" REPL_PG_PORT 15432
    [ -n "$(env_get REPL_MYSQL_PORT)" ] || set_env "$e" REPL_MYSQL_PORT 13306
    [ -n "$(env_get REPL_PG_PASSWORD)" ] || set_env "$e" REPL_PG_PASSWORD "$(openssl rand -hex 24)"
    # MySQL keeps at most 32 characters of a replication password.
    mp=$(env_get REPL_MYSQL_PASSWORD)
    [ -n "$mp" ] && [ "${#mp}" -le 32 ] || set_env "$e" REPL_MYSQL_PASSWORD "$(openssl rand -hex 16)"
    cf_files=$(env_get COMPOSE_FILE); cf_files=${cf_files:-compose.yaml}
    case ":$cf_files:" in *:compose.replication.yaml:*) ;; *) set_env "$e" COMPOSE_FILE "$cf_files:compose.replication.yaml" ;; esac
    nonlocal_bind
    say "restarting Postgres$(has_mysql && echo ' and MySQL') with replication on (the apps reconnect by themselves)"
    # shellcheck disable=SC2046
    dc up -d --no-deps postgres $(has_mysql && echo mysql) >/dev/null 2>&1
    wait_healthy postgres 300
    # The password is hex, so it can sit in a SQL literal; it goes on stdin,
    # never on a command line.
    pw=$(env_get REPL_PG_PASSWORD)
    (cd "$WS" && docker compose exec -T postgres psql -U postgres -d postgres -qX -v ON_ERROR_STOP=1) <<SQL
DO \$\$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'replicator') THEN
    ALTER ROLE replicator WITH REPLICATION LOGIN PASSWORD '$pw';
  ELSE
    CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD '$pw';
  END IF;
END \$\$;
SQL
    dc exec -T postgres sh -c '
      grep -q "^host replication replicator " "$PGDATA/pg_hba.conf" \
        || echo "host replication replicator all scram-sha-256" >> "$PGDATA/pg_hba.conf"'
    psql_local "SELECT pg_reload_conf()" >/dev/null
    say "Postgres: replication account and access ready"
    if has_mysql; then
      wait_healthy mysql 300
      ( export RPW; RPW=$(env_get REPL_MYSQL_PASSWORD)
        dc exec -T -e RPW mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -e "
          CREATE USER IF NOT EXISTS replicator@\"%\" IDENTIFIED BY \"$RPW\";
          ALTER USER replicator@\"%\" IDENTIFIED BY \"$RPW\";
          GRANT REPLICATION SLAVE ON *.* TO replicator@\"%\";"' )
      [ "$(mysql_local 'SELECT @@gtid_mode')" = ON ] || die "MySQL's gtid_mode isn't ON"
      say "MySQL: GTIDs on, replication account ready"
    fi
    install_units
    cat <<EOF

$ID is ready to be copied. On the standby server ($PEER_EDGE), from its platform checkout:
  scripts/standby.sh join $ID --peer-ip $LISTEN --peer-edge $SELF_EDGE --self-edge $PEER_EDGE
EOF
    ;;

  join)
    load "${1:-}"; shift || true
    parse_pair_args "$@"
    [ "$ROLE" != primary ] || die "this server is $ID's primary"
    [ -f "$PLATFORM/edge/.env" ] || die "this server's front door has no edge/.env yet (step 4)"
    [ "$(peer "role $ID" || true)" = primary ] || die "can't reach $PEER_IP as $PEER_SSH_USER, or it isn't $ID's primary (standby.sh trust, enable)"
    [ -n "$CALLS_IP" ] || CALLS_IP=$(getent ahostsv4 "$SELF_EDGE" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)
    peer_sid=$(peer "server-id $ID" 2>/dev/null || true)
    ROLE=standby; REPL_LISTEN=$LISTEN
    [ -n "$REPL_SERVER_ID" ] && [ "$REPL_SERVER_ID" != "${peer_sid:-1}" ] || REPL_SERVER_ID=$(( ${peer_sid:-1} == 1 ? 2 : 1 ))
    save_role
    say "copying the workspace folder and .env"
    mkdir -p "$WS"
    pull --delete --exclude=/.env "$WS/" "$WS/"
    # Always the primary's .env; this server's own keys are set again just
    # below.
    pull "$WS/.env" "$WS/.env"
    # Chat calls only when the workspace has them (CALLS_PUBLIC_IP set).
    if [ -n "$(env_get CALLS_PUBLIC_IP)" ] && [ -n "$CALLS_IP" ]; then CALLS_PUBLIC_IP=$CALLS_IP; save_role; fi
    for name in "${LOCAL_KEYS[@]}"; do [ -z "${!name}" ] || set_env "$WS/.env" "$name" "${!name}"; done
    nonlocal_bind
    say "pulling images and creating the containers (stopped)"
    dc create --quiet-pull >/dev/null 2>&1 || die "docker compose create failed (try it by hand in $WS)"
    seed_pg
    has_mysql && seed_mysql
    touch "$STATE_DIR/$ID.seeded"
    say "copying files"
    sync_one "$ID"
    install_units
    say "done"
    status_one "$ID" ;;

  dns-layout)
    load "${1:-}"
    [ -n "$DOMAIN" ] || die "no DOMAIN in $WS/.env"
    z=$(cf_zone); [ -n "$z" ] || die "Cloudflare zone ${DOMAIN#*.} not found"
    cur=$(dns_get "$DOMAIN"); [ -n "$cur" ] || die "no CNAME for $DOMAIN"
    dns_set "$DOMAIN" "$cur" 60
    echo "$DOMAIN -> $cur (TTL 60): the one record that names the server"
    for n in "*.$DOMAIN" "crm.$DOMAIN" "*.crm.$DOMAIN"; do dns_set "$n" "$DOMAIN" && echo "$n -> $DOMAIN"; done
    extras=$(awk -v id="$ID" '$1 == id { for (i = 4; i <= NF; i++) print $i }' "$PLATFORM/edge/workspaces.list" 2>/dev/null || true)
    if [ -n "$extras" ]; then
      echo; echo "Ask the company to change these CNAMEs at their DNS provider (once):"
      for h in $extras; do echo "  $h  CNAME  $DOMAIN"; done
    fi ;;

  install) install_units; echo "installed oss-standby-sync.timer and oss-standby-guard.service" ;;
  status) [ -n "${1:-}" ] && status_one "$1" || for_each status_one ;;
  check-all) for_each check_one ;;
  sync-all) for_each sync_one ;;
  sync) sync_one "${1:-}" ;;

  remote-role) load "${1:-}"; echo "${ROLE:-none}" ;;
  remote-server-id) load "${1:-}"; env_get REPL_SERVER_ID ;;
  remote-position)
    load "${1:-}"
    echo "pg=$(pg_position)"
    has_mysql && echo "gtid=$(mysql_position)"
    true ;;
  remote-stop-apps)
    load "${1:-}"
    [ "$ROLE" = primary ] || die "$ID isn't primary here"
    keep='^(postgres|mysql)$'
    # shellcheck disable=SC2046
    dc stop $(dc ps --services --status running | grep -vE "$keep") >/dev/null 2>&1 || true
    # Freeze writes. Not replicated: the standby stays writable once
    # promoted. standby.sh resume undoes it.
    psql_local "ALTER SYSTEM SET default_transaction_read_only = on" >/dev/null
    psql_local "SELECT pg_reload_conf()" >/dev/null
    psql_local "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()" >/dev/null
    if has_mysql; then mysql_local "SET GLOBAL super_read_only=ON"; fi
    echo "apps stopped, databases read-only" ;;
  resume)
    # After an abandoned switchover: the primary's databases writable again, apps started.
    load "${1:-}"
    [ "$ROLE" = primary ] || die "$ID isn't primary here (role: ${ROLE:-none})"
    psql_local "ALTER SYSTEM RESET default_transaction_read_only" >/dev/null
    psql_local "SELECT pg_reload_conf()" >/dev/null
    if has_mysql; then mysql_local "SET GLOBAL super_read_only=OFF; SET GLOBAL read_only=OFF"; fi
    dc up -d >/dev/null 2>&1
    say "$ID: databases writable, apps starting" ;;

  remote-fence)
    load "${1:-}"
    [ "$ROLE" != standby ] || die "$ID is the standby here, not the primary"
    set_role fenced
    fence_local
    echo "fenced" ;;

  promote|switchover)
    load "${1:-}"; shift || true
    OFF=0; DNS=1; YES=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --primary-off) [ "$cmd" = promote ] || die "a switchover needs the primary"; OFF=1 ;;
        --no-dns) DNS=0 ;;
        --yes) YES=1 ;;
        *) die "unknown option $1" ;;
      esac; shift
    done
    [ "$ROLE" = standby ] || die "this server isn't $ID's standby (role: ${ROLE:-none})"
    status_one "$ID" || true
    if [ "$YES" = 0 ]; then
      read -r -p "Make this server $ID's primary? Type $ID to go on: " answer
      [ "$answer" = "$ID" ] || die "stopped"
    fi
    say "1/6 fencing the primary"
    exec 9>"$STATE_DIR/$ID.lock"; flock 9
    lost=""
    peer_role=$(peer "role $ID" 2>/dev/null || echo unreachable)
    say "the other server says: $peer_role"
    if [ "$peer_role" = primary ]; then
      peer "stop-apps $ID" >/dev/null || die "couldn't stop the primary's apps"
      say "primary's apps stopped; waiting for the replicas to catch up"
      pos=$(peer "position $ID")
      want_pg=$(sed -n 's/^pg=//p' <<<"$pos"); want_gtid=$(sed -n 's/^gtid=//p' <<<"$pos")
      ok=0
      for _ in $(seq 1 120); do
        pg_ok=$(psql_local "SELECT pg_last_wal_replay_lsn() >= '$want_pg'::pg_lsn")
        my_ok=1; if has_mysql; then my_ok=$(mysql_local "SELECT GTID_SUBSET('$want_gtid', @@GLOBAL.gtid_executed)"); fi
        if [ "$pg_ok" = t ] && [ "$my_ok" = 1 ]; then ok=1; break; fi
        sleep 1
      done
      [ "$ok" = 1 ] || die "the replicas didn't catch up within 2 min. The primary's apps are stopped and its databases read-only. To carry on there: on it, scripts/standby.sh resume $ID. Or re-run this."
      peer "fence $ID" >/dev/null || die "fencing the primary failed"
      say "primary fenced (stopped); replicas had everything (Postgres $want_pg)"
      say "last copy of the files"
      sync_files || say "WARNING: the last file copy had problems (see above)"
      lost="nothing: the primary was reachable and the replicas caught up"
    elif [ "$peer_role" = fenced ]; then
      # Fenced already (by hand or by its boot guard): its databases stopped
      # cleanly, and a clean stop sends the standby everything first.
      say "primary already fenced; last copy of the files"
      sync_files || say "WARNING: the last file copy had problems (see above)"
      lost="nothing streamed after its clean stop; check its stop time against the last file copy"
    elif [ "$peer_role" != unreachable ]; then
      die "the other server says $ID is '$peer_role' there, not primary: check before promoting"
    elif [ "$OFF" = 1 ]; then
      say "primary unreachable; you confirmed it is powered off"
      lost="what the primary wrote in its last moments: database changes not yet streamed (normally under a second) and files since the last copy ($(( $(date +%s) - $(cut -d' ' -f1 "$STATE_DIR/$ID.synced" 2>/dev/null || echo 0) ))s before this switch)"
    else
      die "can't reach the primary ($PEER_IP). Power it off from the provider's panel, then re-run with --primary-off. Never promote while it may still be running."
    fi

    say "2/6 promoting Postgres"
    [ "$(psql_local 'SELECT pg_promote(true, 60)')" = t ] || die "pg_promote failed"
    if has_mysql; then
      say "    promoting MySQL"
      mysql_local "STOP REPLICA; RESET REPLICA ALL; SET PERSIST super_read_only=OFF; SET PERSIST read_only=OFF"
    fi
    set_role primary
    flock -u 9

    say "3/6 starting every app"
    dc up -d --quiet-pull >/dev/null 2>&1 || say "WARNING: docker compose up reported an error"
    wait_all_healthy 900 || say "WARNING: not everything is healthy yet (see above); carrying on"

    say "4/6 smoke test through this server's front door"
    bad=0
    for h in "apps.$DOMAIN" "auth.$DOMAIN" $(awk -v id="$ID" '$1 == id { for (i = 4; i <= NF; i++) print $i }' "$PLATFORM/edge/workspaces.list"); do
      code=$(curl -sk -o /dev/null -m 20 -w '%{http_code}' --resolve "$h:443:127.0.0.1" "https://$h/" || true)
      echo "    $h: $code"
      case "$code" in 2??|3??|401|403|404) ;; *) bad=1 ;; esac
    done
    [ "$bad" = 0 ] || say "WARNING: some hosts didn't answer properly"

    if [ "$DNS" = 1 ]; then
      say "5/6 DNS: $DOMAIN -> $SELF_EDGE"
      dns_set "$DOMAIN" "$SELF_EDGE" 60
      [ "$(dns_get "$DOMAIN")" = "$SELF_EDGE" ] || die "DNS didn't change: check Cloudflare (the token must allow this server's IPs)"
    else
      say "5/6 DNS left alone (--no-dns): point $DOMAIN at $SELF_EDGE yourself"
    fi

    say "6/6 done: $ID runs here. Backups include it from tonight."
    echo
    echo "Lost: $lost"
    echo "Next, once the old primary is repaired (it stays fenced): on it, scripts/standby.sh rebuild $ID"
    ;;

  rebuild)
    load "${1:-}"
    [ "$ROLE" = fenced ] || die "only a fenced server is rebuilt as the standby (role here: ${ROLE:-none})"
    [ "$(peer "role $ID" || true)" = primary ] || die "the other server ($PEER_IP) isn't $ID's primary, or can't be reached"
    exec 9>"$STATE_DIR/$ID.lock"; flock 9
    systemctl stop oss-standby-guard.service 2>/dev/null || true
    say "stopping everything of $ID here, and recreating its containers from Compose (restart policies back)"
    dc stop >/dev/null 2>&1 || true
    dc create --force-recreate >/dev/null 2>&1 || die "docker compose create failed (try it by hand in $WS)"
    seed_pg
    has_mysql && seed_mysql
    touch "$STATE_DIR/$ID.seeded"
    set_role standby
    flock -u 9
    say "copying files"
    sync_one "$ID"
    say "done: this server is $ID's standby again"
    status_one "$ID" ;;

  guard)
    # At boot: a primary that DNS no longer points at was replaced while it
    # was down. Stop it before it does anything (mail, workflows, writes).
    # Waits for Docker, decides, then keeps anything fenced stopped for a few
    # minutes (Docker may restart the containers after this runs).
    for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 5; done
    for f in "$CONF_DIR"/*.env; do
      [ -f "$f" ] || continue
      ( load "$(basename "$f" .env)"
        [ "$ROLE" = primary ] || exit 0
        target=""
        for _ in 1 2 3 4 5 6; do target=$(dns_get "$DOMAIN" 2>/dev/null || true); [ -n "$target" ] && break; sleep 10; done
        if [ -z "$target" ]; then
          alert "standby guard: couldn't check where $DOMAIN points; $ID left running on $(hostname -s)"
        elif [ "$target" != "$SELF_EDGE" ]; then
          set_role fenced; fence_local kill
          alert "standby guard: $DOMAIN points at $target, not here ($SELF_EDGE): $ID stopped and fenced on $(hostname -s)"
        else
          say "$ID: primary here, and DNS agrees"
        fi ) || true
    done
    end=$(( $(date +%s) + ${GUARD_HOLD:-180} ))
    while :; do
      for f in "$CONF_DIR"/*.env; do
        [ -f "$f" ] || continue
        ( load "$(basename "$f" .env)"
          # rebuild, promote and the sync hold this lock: leave them be.
          exec 8>"$STATE_DIR/$ID.lock"; flock -n 8 || exit 0
          case "$ROLE" in
            fenced) keep='^$' ;;                 # nothing runs
            standby) keep='^(postgres|mysql)$' ;; # only the replicas
            *) exit 0 ;;
          esac
          run=$(dc ps --services --status running 2>/dev/null | grep -vE "$keep" || true)
          if [ -n "$run" ]; then
            # shellcheck disable=SC2086
            if [ "$ROLE" = fenced ]; then fence_local kill; else dc stop $run >/dev/null 2>&1 || true; fi
            say "$ID ($ROLE here): stopped $(echo $run | wc -w) container(s) Docker had started"
          fi ) || true
      done
      [ "$(date +%s)" -lt "$end" ] || break
      sleep 2
    done ;;

  *) usage ;;
esac
