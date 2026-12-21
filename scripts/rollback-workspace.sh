#!/usr/bin/env bash
# Put a workspace back on the release it ran before its last upgrade
# (docs/UPDATES.md). Run on its server, as the ubuntu user, from the platform checkout:
#
#   scripts/rollback-workspace.sh <id>               # code and images only
#   scripts/rollback-workspace.sh <id> --restore-db  # also load the databases
#                                                    # saved just before the upgrade
#   scripts/rollback-workspace.sh <id> --app <name> [--copy <tag>] [--confirm <name>]
#       one app only: its databases and volumes from the copy taken just before
#       its own upgrade (the newest, or the one for <tag>), then held on the
#       release it ran before (hold lines in .env, services run from .held/<name>).
#       Other apps are not touched. It asks you to type the app name
#       (--confirm <name> types it for you).
#
# Without --restore-db the databases stay as they are (for a release whose
# releases/<tag>.md says "migrates: no").
# --restore-db replaces every database of the workspace with the dumps
# scripts/backup.sh --only took before the upgrade: anything written since is
# lost. It asks you to type the workspace id. Files in volumes (uploads) are
# not touched; restore those from restic if needed.
set -euo pipefail
cd "$(dirname "$0")/.."
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/oss}
die() { echo "rollback: $*" >&2; exit 1; }

ID=${1:-}; shift || true
RESTORE=0; APP=""; COPY=""; CONFIRM=""; TIMEOUT=600
while [ $# -gt 0 ]; do
  case "$1" in
    --restore-db) RESTORE=1 ;;
    --app) APP=${2:-}; shift ;;
    --copy) COPY=${2:-}; shift ;;
    --confirm) CONFIRM=${2:-}; shift ;;
    --timeout) TIMEOUT=${2:?}; shift ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "usage: $0 <id> [--restore-db | --app <name> [--copy <tag>]]"
WS="$WORKSPACES_DIR/$ID"
[ -f "$WS/.release" ] || die "no $WS/.release: this workspace hasn't been upgraded with upgrade-workspace.sh"
[ "$(id -u)" != 0 ] || die "run as the ubuntu user, not root"
dc() { (cd "$WS" && docker compose "$@"); }
PROJECT=$(awk -v id="$ID" '$1 == id { print $2; exit }' "${WORKSPACES_LIST:-edge/workspaces.list}" 2>/dev/null || true)
case "$PROJECT" in ''|-) PROJECT=$(grep -E '^COMPOSE_PROJECT_NAME=' "$WS/.env" | tail -1 | cut -d= -f2-); PROJECT=${PROJECT:-$ID} ;; esac
# shellcheck source=lib/apps.sh
. "$(pwd)/scripts/lib/apps.sh"
rel() { grep -E "^$1=" "$WS/.release" | tail -1 | cut -d= -f2-; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Reloads the workspace Caddy, which doesn't watch its Caddyfile. Retried: just
# after a checkout the bind-mounted file can be briefly missing.
caddy_reload() {
  local i
  for i in 1 2 3 4 5; do
    dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile && return 0
    [ "$i" = 5 ] || sleep 3
  done
  return 1
}

# One app from its own pre-upgrade copy, then held.
if [ -n "$APP" ]; then
  [ "$RESTORE" = 0 ] || die "--app and --restore-db don't go together"
  app_exists "$APP" || die "no app $APP in $APPS_TSV"
  base="$BACKUP_DIR/pre-upgrade/$ID"
  if [ -n "$COPY" ]; then
    dir="$base/$COPY/$APP"
  else
    dir=$($SUDO sh -c 'for m in "$1"/*/"$2"/meta; do [ -f "$m" ] && printf "%s %s\n" "$(sed -n "s/^taken=//p" "$m")" "${m%/meta}"; done' _ "$base" "$APP" \
      | sort | tail -1 | cut -d' ' -f2-)
  fi
  [ -n "$dir" ] && $SUDO test -f "$dir/meta" || die "no pre-upgrade copy of $APP in $base${COPY:+/$COPY}"
  meta=$($SUDO cat "$dir/meta")
  from=$(sed -n 's/^from=//p' <<<"$meta"); to=$(sed -n 's/^to=//p' <<<"$meta"); taken=$(sed -n 's/^taken=//p' <<<"$meta")
  echo "rollback $ID, $APP only: the copy taken $taken, before its upgrade to $to (it ran ${from:-?})"
  echo "  $dir"
  echo "$APP's databases and volumes go back to that moment; anything written to $APP since is lost."
  echo "Other apps are not touched."
  if [ -n "$CONFIRM" ]; then a=$CONFIRM; else read -r -p "Type $APP to go on: " a </dev/tty; fi
  [ "$a" = "$APP" ] || die "stopped"
  mkdir "$WS/.upgrade.lock" 2>/dev/null || die "an upgrade of $ID is running (or remove $WS/.upgrade.lock)"
  trap 'rmdir "$WS/.upgrade.lock" 2>/dev/null || true' EXIT
  svcs=$(app_services "$APP")
  [ -n "$svcs" ] || die "$APP has no services in this workspace"
  # shellcheck disable=SC2086
  dc stop $svcs
  app_restore "$APP" "$dir" || die "restoring $APP failed; its services are stopped: see the lines above"
  if [ -n "$from" ] && git -C "$WS" rev-parse -q --verify "$from^{commit}" >/dev/null; then
    app_hold "$APP" "$from" "$APP put back on $from by rollback-workspace.sh ($(date -u +%F))"
    app_run_held "$APP" "$from" || die "starting $APP from $from failed"
    held=$(rel held || true); held=" $held "; [[ $held == *" $APP "* ]] || held+="$APP "
    tmp=$(mktemp); grep -vE '^held=' "$WS/.release" > "$tmp" || true
    echo "held=$(echo $held)" >> "$tmp"; mv "$tmp" "$WS/.release"
  else
    echo "the copy names no release to go back to: $APP starts as it is, with the restored data"
    # shellcheck disable=SC2086
    drop_stopped_oneshots $svcs
    # shellcheck disable=SC2086
    dc up -d --no-deps $svcs
  fi
  [[ " $svcs " != *" caddy "* ]] || caddy_reload || true
  if app_basic_checks "$APP" "$TIMEOUT"; then
    echo "$APP is back on ${from:-its version}, with its data from $taken"
  else
    die "$APP is back on ${from:-its version} but fails its checks: (cd $WS && docker compose logs --tail 200 $svcs)"
  fi
  exit 0
fi

# After a failed upgrade .release still says the old release (target = the
# new one); after a good one, previous = the old one.
case "$(rel result)" in
  failed|upgrading) BACK=$(rel release); FROM=$(rel target) ;;
  ok) BACK=$(rel previous); FROM=$(rel release) ;;
  *) die "nothing to roll back (result=$(rel result))" ;;
esac
[ -n "$BACK" ] || die "no previous release recorded"
echo "rollback $ID: $FROM -> $BACK$([ "$RESTORE" = 1 ] && echo ', with the pre-upgrade databases')"

if [ "$RESTORE" = 1 ]; then
  dump="$BACKUP_DIR/pre-upgrade/$ID"
  $SUDO test -f "$dump/taken" || die "no pre-upgrade dumps in $dump"
  echo "dumps taken $($SUDO cat "$dump/taken") on $($SUDO cat "$dump/release" 2>/dev/null || echo '?')"
  [ "$($SUDO cat "$dump/release" 2>/dev/null)" = "$BACK" ] || echo "WARNING: those dumps weren't taken on $BACK"
  echo "Every database of $ID goes back to that moment; anything written since is lost."
  read -r -p "Type $ID to go on: " a </dev/tty; [ "$a" = "$ID" ] || die "stopped"
fi

mkdir "$WS/.upgrade.lock" 2>/dev/null || die "an upgrade of $ID is running (or remove $WS/.upgrade.lock)"
trap 'rmdir "$WS/.upgrade.lock" 2>/dev/null || true' EXIT

git -C "$WS" -c advice.detachedHead=false checkout -q "$BACK"
echo "checked out $BACK"
for d in "$WS"/.held/*/; do [ -d "$d" ] && app_unhold "$(basename "$d")"; done

if [ "$RESTORE" = 1 ]; then
  # Stop everything but the databases, load the dumps, then start again.
  dbs=$(dc config --services | grep -xE 'postgres|mysql' || true)
  # shellcheck disable=SC2086
  dc up -d --no-deps $dbs
  others=$(dc config --services | grep -vxE 'postgres|mysql' || true)
  # shellcheck disable=SC2086
  dc stop $others
  for _ in $(seq 1 30); do dc exec -T postgres pg_isready -U postgres >/dev/null 2>&1 && break; sleep 2; done
  if $SUDO test -f "$dump/postgres.sql.gz"; then
    echo "loading Postgres..."
    # pg_dumpall --clean: it drops and recreates each database. Errors about
    # the postgres role itself are expected and harmless.
    $SUDO gzip -dc "$dump/postgres.sql.gz" | dc exec -T postgres psql -U postgres -d postgres -q >/dev/null 2>"$WS/.rollback-postgres.log" || true
    echo "  done: $(grep -c ERROR "$WS/.rollback-postgres.log" || true) error line(s) in $WS/.rollback-postgres.log (read them; role errors are expected)"
  fi
  if $SUDO test -f "$dump/mysql.sql.gz" && grep -qx mysql <<<"$dbs"; then
    echo "loading MySQL..."
    $SUDO gzip -dc "$dump/mysql.sql.gz" | dc exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' 2>"$WS/.rollback-mysql.log" \
      || die "MySQL load failed (see $WS/.rollback-mysql.log)"
    echo "  done"
  fi
fi

dc up -d --remove-orphans
caddy_reload
for _ in $(seq 1 60); do
  bad=$(dc ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' \
    | awk -F'|' '!(($2 == "running" && ($3 == "" || $3 == "healthy")) || ($2 == "exited" && $4 == 0)) { print $1 }')
  [ -n "$bad" ] || break
  sleep 10
done
tmp=$(mktemp)
grep -vE '^(release|previous|target|result|step|finished|held|done)=' "$WS/.release" > "$tmp" || true
{ echo "release=$BACK"; echo "previous=$FROM"; echo "result=rolled-back"; echo "finished=$(now)"; echo "held="; echo "done="; } >> "$tmp"
mv "$tmp" "$WS/.release"
if [ -n "${bad:-}" ]; then
  echo "rollback: $ID is on $BACK but not healthy yet: $(echo $bad)" >&2; exit 1
fi
echo "$ID is back on $BACK, all containers healthy"
