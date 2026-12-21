#!/usr/bin/env bash
# Move one workspace to a release tag, one app at a time (docs/UPDATES.md,
# docs/UPGRADE-SAFETY.md). Run on its server, as the ubuntu user, from the
# platform checkout:
#
#   scripts/upgrade-workspace.sh <id> <tag>          # e.g. acme r2026.12.1
#   scripts/upgrade-workspace.sh <id> <tag> --yes    # no questions (scripts/fleet.sh)
#
#   --plan           only print the releases the upgrade covers, their
#                    combined header and the apps it upgrades, then stop
#                    (changes nothing)
#   --yes            don't ask before starting; a release with manual steps
#                    stops instead (exit 3), unless --manual-done is given too
#   --manual-done    the releases' manual steps were done by hand
#   --skip-backup    only for a test workspace: no backups, so an app that
#                    fails its checks goes back to its old version without its data
#   --checks         after each app, also run scripts/app-checks.sh for it
#                    (sign-in, read, write, jobs, logs); on by default when
#                    RELEASE_RING=canary; --no-checks turns it off
#   --timeout 600    seconds to wait for an app's containers to be healthy
#   --blueprint-timeout 2400
#                    seconds to wait for Authentik's blueprints (a big one
#                    takes ~10 min to apply, and the worker may have a queue)
#
# Steps, in order:
#  1. checks: the tag exists, the checkout has no local changes, memory and
#     disk are fine, every container is healthy now. The header of every
#     release after the workspace's current one, up to the tag, is read and
#     combined (releases/<tag>.md). The apps to upgrade: those with a compose
#     service whose definition differs between the two releases (a version,
#     a setting, or a file it mounts), plus those owning a service the headers
#     name in services:. ops/apps.tsv maps services to apps and orders them:
#     shared data services, Authentik, n8n, the other apps, the stack's own
#     services. There must be room in the backup folder for every app's copy.
#  2. backup of this workspace only (sudo scripts/backup.sh --only <id>)
#  3. checkout of the tag; Web Push keys from edge/.env before
#     gen-secrets.sh --add-missing; check-versions.sh; the apps' images pulled
#     (nothing restarted yet: if any of this fails, the workspace goes back
#     to its previous tag by itself)
#  4. each app in turn:
#     a. its hosts answer with an "Updating" page while it is down; its
#        services stop (for a shared data service, the services that depend
#        on it stop first)
#     b. its databases and volumes are copied (sudo scripts/backup.sh
#        --only <id> --app <app>); if that fails, it starts again as it was and
#        the upgrade stops
#     c. docker compose up -d --no-deps <its services>; its checks: containers
#        healthy, its hosts answering, and with --checks scripts/app-checks.sh
#     d. checks failed: its databases and volumes are restored from the copy,
#        it is held on the old release (a hold line in .env for each version
#        only it uses; its services run from a checkout of the old release in
#        .held/<app>), checked again, and the upgrade stops. Apps already done
#        stay upgraded; apps not reached stay as they were.
#  5. the workspace Caddy reloaded; services without a container yet are
#     started and containers of services no longer defined removed; the
#     releases' setup scripts (each once, in release order) and restarts
#  6. Authentik's custom blueprints applied from the current files
#  7. smoke test: every container healthy, every host of the workspace
#     answering through the front door
# The result goes to <workspace>/.release (done= and held= list apps). Run it
# again for the same tag to carry on: apps done are skipped, and a held app is
# tried again unless .env still has hold lines for it.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
LIST=${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}
BACKUP_DIR=${BACKUP_DIR:-/var/backups/oss}
die() { echo "upgrade: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

[ $# -ge 2 ] || { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
ID=$1; TAG=$2; shift 2
PLAN=0; YES=0; MANUAL_DONE=0; BACKUP=1; CHECKS=""; TIMEOUT=600; BP_TIMEOUT=2400; BP_GRACE=${BP_GRACE:-120}
while [ $# -gt 0 ]; do
  case "$1" in
    --plan) PLAN=1 ;;
    --yes) YES=1 ;;
    --manual-done) MANUAL_DONE=1 ;;
    --skip-backup) BACKUP=0 ;;
    --checks) CHECKS=1 ;;
    --no-checks) CHECKS=0 ;;
    --timeout) TIMEOUT=${2:?}; shift ;;
    --blueprint-timeout) BP_TIMEOUT=${2:?}; shift ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "bad workspace id: $ID"
[[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || die "bad tag: $TAG"
grep -qE "^$ID[[:space:]]" "$LIST" || die "$ID isn't in $LIST"
WS="$WORKSPACES_DIR/$ID"
[ -d "$WS/.git" ] && [ -f "$WS/.env" ] || die "no workspace at $WS"
[ "$(id -u)" != 0 ] || die "run as the ubuntu user, not root (git and the files stay theirs)"

dc() { (cd "$WS" && docker compose "$@"); }
g() { git -C "$WS" "$@"; }
env_get() { grep -E "^$1=" "$WS/.env" | tail -1 | cut -d= -f2-; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
PROJECT=$(awk -v id="$ID" '$1 == id { print $2; exit }' "$LIST")
case "$PROJECT" in ''|-) PROJECT=$(env_get COMPOSE_PROJECT_NAME || true); PROJECT=${PROJECT:-$ID} ;; esac
# shellcheck source=lib/apps.sh
. "$PLATFORM/scripts/lib/apps.sh"
# The workspace Caddy doesn't watch its Caddyfile. Retried: just after a
# checkout the bind-mounted file can be briefly missing.
caddy_reload() {
  local i
  for i in 1 2 3 4 5; do
    dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile && return 0
    [ "$i" = 5 ] || sleep 3
  done
  return 1
}

# Only one upgrade of a workspace at a time.
mkdir "$WS/.upgrade.lock" 2>/dev/null || die "another upgrade of $ID is running (or remove $WS/.upgrade.lock)"

# .release: what this workspace runs, read by scripts/fleet.sh.
record() { # record key=value ...
  local f="$WS/.release" tmp kv
  tmp=$(mktemp); [ -f "$f" ] && cp "$f" "$tmp"
  for kv in "$@"; do
    grep -vE "^${kv%%=*}=" "$tmp" > "$tmp.n" || true; mv "$tmp.n" "$tmp"
    echo "$kv" >> "$tmp"
  done
  mv "$tmp" "$f"
}

STEP="checks"; CHECKED_OUT=0; TOUCHED=0; RECORDED=0; APP_FAILED=""; MAINT_HOSTS=""; PLAN_DIR=""
PREV=$(g describe --tags --exact-match 2>/dev/null || g rev-parse --short HEAD)
# The release the workspace is on: release= in .release (a failed upgrade
# leaves the old release there), else the checked-out tag.
FROM=$( (grep -E '^release=' "$WS/.release" 2>/dev/null || true) | tail -1 | cut -d= -f2-)
FROM=${FROM:-$PREV}
finish() {
  local rc=$? d
  # shellcheck disable=SC2086
  [ -z "$MAINT_HOSTS" ] || maint_off $MAINT_HOSTS
  if [ -n "$PLAN_DIR" ]; then
    for d in "$PLAN_DIR"/*/; do [ -d "$d" ] && g worktree remove --force "$d" 2>/dev/null; done
    rm -rf "$PLAN_DIR"; g worktree prune 2>/dev/null || true
  fi
  rmdir "$WS/.upgrade.lock" 2>/dev/null || true
  [ "$rc" -ne 0 ] || return 0
  if [ -n "$APP_FAILED" ]; then
    exit "$rc"
  elif [ "$CHECKED_OUT" = 1 ] && [ "$TOUCHED" = 0 ]; then
    g -c advice.detachedHead=false checkout -q "$PREV" && \
      echo "upgrade: failed at '$STEP' before anything restarted; $ID is back on $PREV" >&2
    record "result=failed" "step=$STEP" "finished=$(now)" "release=$FROM"
  elif [ "$TOUCHED" = 1 ]; then
    record "result=failed" "step=$STEP" "finished=$(now)"
    cat >&2 <<EOF

upgrade: $ID failed at '$STEP' on $TAG (it was on $FROM).
  See what's wrong:   (cd $WS && docker compose ps -a; docker compose logs --tail 100 <service>)
  Try again:          scripts/upgrade-workspace.sh $ID $TAG
  Go back:            scripts/rollback-workspace.sh $ID
                      (add --restore-db if $TAG migrated a database; see releases/$TAG.md)
EOF
  else
    [ "$RECORDED" = 0 ] || record "result=failed" "step=$STEP" "finished=$(now)"
    echo "upgrade: stopped at '$STEP'; nothing changed" >&2
  fi
  exit "$rc"
}
trap finish EXIT

# --- 1. Checks ----------------------------------------------------------------
say "$ID: $FROM -> $TAG"
g fetch -q --tags origin
g rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null || die "no tag $TAG (pushed to GitHub?)"
[ -z "$(g status --porcelain --untracked-files=no)" ] || {
  g status --short --untracked-files=no >&2; die "$WS has local changes to tracked files; commit them upstream or undo them first"; }
g show "$TAG:versions.env" >/dev/null 2>&1 || die "$TAG has no versions.env (older than the release model)"

# Release notes: releases/<tag>.md, header between ---. Every release after
# FROM up to TAG is read; their headers are combined.
relnum() { # relnum <tag>: a sortable number for rYYYY.MM.N; fails for other tags
  [[ "$1" =~ ^r([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,6})$ ]] || return 1
  echo $(( 10#${BASH_REMATCH[1]} * 100000000 + 10#${BASH_REMATCH[2]} * 1000000 + 10#${BASH_REMATCH[3]} ))
}
# FROM not a release tag (a bare commit): headers after the newest release
# tag it contains.
LOWER=$FROM
if ! relnum "$FROM" >/dev/null && base=$(g describe --tags --abbrev=0 --match 'r[0-9]*' "$FROM" 2>/dev/null) && relnum "$base" >/dev/null; then
  echo "$FROM isn't a release tag: reading the headers after $base"
  LOWER=$base
fi
RELEASES=$TAG
if lo=$(relnum "$LOWER") && hi=$(relnum "$TAG") && [ "$lo" -lt "$hi" ]; then
  RELEASES=$(g tag -l 'r*' | while read -r t; do
      if n=$(relnum "$t") && [ "$n" -gt "$lo" ] && [ "$n" -le "$hi" ]; then echo "$n $t"; fi
    done | sort -n | cut -d' ' -f2 | tr '\n' ' ')
  RELEASES=${RELEASES% }
fi
notes() { # notes <release>: its notes from TAG, else from its own tag
  g show "$TAG:releases/$1.md" 2>/dev/null || g show "$1:releases/$1.md" 2>/dev/null || true
}
mf() { # mf <notes> <key>: the header value, or empty
  printf '%s\n' "$1" | awk -v k="$2" '
    /^---[[:space:]]*$/ { n++; next }
    n == 1 { line = $0; sub(/[[:space:]]+#.*/, "", line)
             if (index(line, k ":") == 1) { v = substr(line, length(k) + 2); gsub(/^[[:space:]]+|[[:space:]]+$/, "", v); print v } }'
}
add_words() { # add_words <list> <words>: the list, then each word not in it yet
  local out=" $1 " w words
  for w in $2; do [[ $out == *" $w "* ]] || out+="$w "; done
  read -r -a words <<<"$out"
  printf '%s' "${words[*]-}"
}
# MIGRATES: yes if any release migrates, unknown if any doesn't say, else no.
# SERVICES: "all" if any release has all (or no notes), else the union.
MIGRATES=no; SERVICES=""; SVC_ALL=0; SETUP=""; SETUP_FROM=" "; RESTART=""; MANUAL=""
say "releases: $RELEASES"
for r in $RELEASES; do
  m=$(notes "$r")
  if [ -z "$m" ]; then
    echo "  $r: no releases/$r.md; using the defaults (all services, no setup scripts)"
    [ "$MIGRATES" = yes ] || MIGRATES=unknown; SVC_ALL=1
    continue
  fi
  mig=$(mf "$m" migrates); svc=$(mf "$m" services); stp=$(mf "$m" setup); rst=$(mf "$m" restart)
  printf '  %s: migrates=%s services=%s setup=%s restart=%s\n' "$r" "${mig:-unknown}" "${svc:-all}" "${stp:-none}" "${rst:-none}"
  case "$mig" in yes) MIGRATES=yes ;; no) ;; *) [ "$MIGRATES" = yes ] || MIGRATES=unknown ;; esac
  case "$svc" in ''|all) SVC_ALL=1 ;; none) ;; *) SERVICES=$(add_words "$SERVICES" "$svc") ;; esac
  case "$stp" in none) ;; *) for s in $stp; do
      SETUP_FROM+="$s=$r "
      SETUP=$(add_words "$SETUP" "$s")
    done ;; esac
  case "$rst" in none) ;; *) RESTART=$(add_words "$RESTART" "$rst") ;; esac
  man=$(printf '%s\n' "$m" | awk -v r="$r" '/^---[[:space:]]*$/ { n++; next } n == 1 && /^manual:/ { sub(/^manual:[[:space:]]*/, "  - " r ": "); print }')
  [ -z "$man" ] || MANUAL+="$man"$'\n'
done
# A setup script the target doesn't have: skipped when only earlier releases
# list it, an error when the target lists it.
keep=""
for s in $SETUP; do
  [[ "$s" =~ ^[a-z-]+$ ]] || die "bad setup name in the release notes: $s"
  src=${SETUP_FROM##*" $s="}; src=${src%% *}
  if g cat-file -e "$TAG:scripts/setup-$s.sh" 2>/dev/null; then keep+="$s "
  elif [ "$src" = "$TAG" ]; then die "releases/$TAG.md: $TAG has no scripts/setup-$s.sh"
  else echo "  skip setup $s ($src): $TAG has no scripts/setup-$s.sh"; fi
done
SETUP=${keep% }
ONLY_NONE=0
if [ "$SVC_ALL" = 1 ]; then SERVICES=""; elif [ -z "$SERVICES" ]; then ONLY_NONE=1; fi
[ "$ONLY_NONE" = 1 ] && svc_shown=none || svc_shown=${SERVICES:-all}
echo "combined: migrates=$MIGRATES services=$svc_shown setup=${SETUP:-none} restart=${RESTART:-none}"

if [ -n "$MANUAL" ]; then
  echo "manual steps:"
  printf '%s' "$MANUAL"
  if [ "$PLAN" = 0 ] && [ "$MANUAL_DONE" != 1 ]; then
    [ "$YES" = 0 ] || { echo "upgrade: manual steps above; do them, then re-run with --manual-done" >&2; exit 3; }
    read -r -p "Done (or safe to do after)? [y/N] " a </dev/tty; [ "$a" = y ] || die "stopped"
  fi
fi
# Apps to upgrade: services whose compose definition differs between FROM and
# TAG, or that mount a file that changed, plus the headers' services, mapped
# to apps by TAG's ops/apps.tsv.
plan_render() { # plan_render <rel> <out>: <rel>'s compose config as JSON, with $WS paths
  local dir="$PLAN_DIR/$1" real f
  g -c advice.detachedHead=false worktree add -q --detach "$dir" "$1" >/dev/null 2>&1 || return 1
  for f in $HELD_LINKS; do
    [ -e "$WS/$f" ] || continue
    mkdir -p "$(dirname "$dir/$f")"; rm -rf "${dir:?}/$f"; ln -s "$WS/$f" "$dir/$f"
  done
  real=$(cd "$dir" && pwd -P)
  (cd "$dir" && docker compose -p "$PROJECT" config --format json 2>/dev/null) \
    | jq --arg d "$dir" --arg r "$real" --arg ws "$WS" \
        'walk(if type == "string" then (if startswith($d + "/") or . == $d then $ws + .[($d | length):]
              elif startswith($r + "/") or . == $r then $ws + .[($r | length):] else . end) else . end)' > "$2" \
    && [ -s "$2" ]
}
plan_apps() { # sets TODO (apps, in order) and TODO_WHY (app: services lines)
  local changed mounts files s a apps="" why=""
  PLAN_DIR=$(mktemp -d)
  g show "$TAG:ops/apps.tsv" > "$PLAN_DIR/apps.tsv" 2>/dev/null || { echo "$TAG has no ops/apps.tsv"; return 1; }
  APPS_TSV=$PLAN_DIR/apps.tsv
  plan_render "$FROM" "$PLAN_DIR/from.json" || { echo "the compose config of $FROM didn't render"; return 1; }
  plan_render "$TAG" "$PLAN_DIR/to.json" || { echo "the compose config of $TAG didn't render"; return 1; }
  CONFIG_JSON=$PLAN_DIR/to.json
  ACTIVE_SERVICES=$(jq -r '.services | keys[]' "$CONFIG_JSON" | tr '\n' ' ')
  changed=$(jq -rn --slurpfile a "$PLAN_DIR/from.json" --slurpfile b "$PLAN_DIR/to.json" \
    '($a[0].services // {}) as $f | $b[0].services // {} | to_entries[] | select($f[.key] != .value) | .key')
  files=$(g diff --name-only "$FROM" "$TAG" 2>/dev/null || true)
  mounts=$(jq -r '.services | to_entries[] | .key as $s | (.value.volumes // [])[] | select(.type == "bind") | "\($s) \(.source)"' "$CONFIG_JSON" \
    | while read -r s src; do
        case "$s" in (postgres|mysql) continue ;; esac
        rel=${src#"$WS/"}; [ "$rel" != "$src" ] || continue
        if awk -v r="$rel" '$0 == r || index($0, r "/") == 1 { f = 1 } END { exit !f }' <<<"$files"; then echo "$s"; fi
      done | sort -u)
  for s in $(printf '%s\n' $changed $mounts $(active_only "$SERVICES" 2>/dev/null) | sort -u); do
    a=$(app_of_service "$s")
    [ -n "$a" ] || { echo "  note: service $s has no row in ops/apps.tsv; it starts with the stack services" >&2; continue; }
    apps+=" $a"; why+="$a $s"$'\n'
  done
  TODO=$(apps_in_order $apps)
  TODO_WHY=$(awk 'NF { s[$1] = s[$1] " " $2 } END { for (a in s) print a ":" s[a] }' <<<"$why")
}
# active_only <list>: the services in the list this workspace runs
active_only() {
  local active s keep=""
  active=" ${ACTIVE_SERVICES:-$(dc config --services | tr '\n' ' ')} "
  for s in $1; do
    if [[ $active == *" $s "* ]]; then keep+="$s "; else echo "skip $s: not in this workspace" >&2; fi
  done
  printf '%s' "${keep% }"
}
rel_get() { grep -E "^$1=" "$WS/.release" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
TODO=""; TODO_WHY=""; DONE_APPS=""; HELD_APPS=$(rel_get held); SKIP_HELD=""
if plan_apps; then
  # Same target as a stopped run: carry on after the apps it finished.
  if [ "$(rel_get target)" = "$TAG" ]; then DONE_APPS=$(rel_get done); fi
  left=""
  for a in $TODO; do
    if [[ " $DONE_APPS " == *" $a "* ]]; then continue; fi
    if [[ " $HELD_APPS " == *" $a "* ]] && [ -n "$(app_held_lines "$a")" ]; then SKIP_HELD+="$a "; continue; fi
    left+="$a "
  done
  TODO=${left% }
  echo "apps, in order: ${TODO:-none}"
  for a in $TODO; do printf '  %-12s %s\n' "$a" "$(awk -F: -v a="$a" '$1 == a { print $2 }' <<<"$TODO_WHY" | sed 's/^ //')"; done
  [ -z "$DONE_APPS" ] || echo "already done for $TAG: $DONE_APPS"
  [ -z "$SKIP_HELD" ] || echo "held (hold lines in .env), skipped: $SKIP_HELD"
else
  [ "$PLAN" = 1 ] || die "can't work out the apps to upgrade"
  echo "apps: unknown"
fi
[ "$PLAN" = 0 ] || { echo "plan only: nothing changed"; exit 0; }

if [ -r /proc/meminfo ]; then   # Linux servers; skipped on a Mac
  read -r mem_total mem_avail < <(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo)
  [ $(( mem_avail * 100 / mem_total )) -ge "${WATCH_MIN_AVAILABLE_PCT:-10}" ] || die "less than ${WATCH_MIN_AVAILABLE_PCT:-10}% of memory available"
fi
disk=$(df -P / | awk 'NR==2 { gsub("%", "", $5); print $5 }')
[ "$disk" -le "${WATCH_MAX_DISK_PCT:-85}" ] || die "/ is ${disk}% full: make room before pulling images"
bad=$(dc ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' \
  | awk -F'|' '($2 == "restarting") || ($3 == "unhealthy") || ($2 == "exited" && $4 != 0) { print $1 " (" $2 " " $3 ")" }')
[ -z "$bad" ] || die "not healthy before the upgrade, fix first: $(echo $bad)"

# Room for every app's copy: its databases' and volumes' size now, plus 10%.
app_size_kb() { # app_size_kb <app>: its databases and volumes, in KiB
  local app=$1 kb=0 d db n v
  for d in $(app_field "$app" databases); do
    db=${d#*:}
    case "$d" in
      pg:*) n=$(dc exec -T postgres psql -U postgres -tAc "select coalesce(sum(pg_database_size(datname)), 0) from pg_database where datname = '$db'" 2>/dev/null || echo 0) ;;
      mysql:*) n=$(dc exec -T -e DB="$db" mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -N -e "select coalesce(sum(data_length + index_length), 0) from information_schema.tables where table_schema = \"$DB\"" 2>/dev/null' || echo 0) ;;
      *) n=0 ;;
    esac
    n=${n//[^0-9]/}
    kb=$(( kb + ${n:-0} / 1024 ))
  done
  for v in $(app_field "$app" volumes); do
    docker volume inspect "$(vol_name "$v")" >/dev/null 2>&1 || continue
    n=$(docker run --rm -v "$(vol_name "$v"):/v:ro" "$(helper_image)" du -sk /v 2>/dev/null | awk '{ print $1 }')
    kb=$(( kb + ${n:-0} ))
  done
  echo "$kb"
}
if [ "$BACKUP" = 1 ] && [ -n "$TODO" ]; then
  need=0; largest=""; largest_kb=0
  for a in $TODO; do
    kb=$(app_size_kb "$a")
    need=$(( need + kb ))
    [ "$kb" -le "$largest_kb" ] || { largest=$a; largest_kb=$kb; }
  done
  need=$(( need + need / 10 ))
  d=$BACKUP_DIR; while [ ! -d "$d" ]; do d=$(dirname "$d"); done
  free=$(df -Pk "$d" | awk 'NR==2 { print $4 }')
  echo "app copies: about $(( need / 1024 )) MiB needed (largest: ${largest:-none}, $(( largest_kb / 1024 )) MiB), $(( free / 1024 )) MiB free in $d"
  [ "$free" -gt "$need" ] || die "not enough room in $d for the apps' copies; make room first"
fi

if [ "$YES" = 0 ]; then
  read -r -p "Upgrade $ID from $FROM to $TAG now? [y/N] " a </dev/tty; [ "$a" = y ] || die "stopped"
fi
record "release=$FROM" "target=$TAG" "result=upgrading" "started=$(now)" "step=" "finished=" "done=$DONE_APPS"
RECORDED=1

# --- 2. Backup ------------------------------------------------------------------
STEP="backup"
if [ "$BACKUP" = 1 ]; then
  say "backup"
  $SUDO "$PLATFORM/scripts/backup.sh" --only "$ID"
fi

# --- 3. Checkout, settings, versions, images (nothing restarted) ------------------
STEP="checkout"
say "checkout $TAG"
g -c advice.detachedHead=false checkout -q "$TAG"
CHECKED_OUT=1
APPS_TSV=$WS/ops/apps.tsv

STEP="settings"
# Web Push keys first: gen-secrets.sh --add-missing would append empty ones.
set_env() { # set_env KEY VALUE in the workspace .env, keeping its permissions
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v v="$2" 'index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next } { print } END { if (!done) print k "=" v }' "$WS/.env" > "$tmp"
  cat "$tmp" > "$WS/.env"; rm -f "$tmp"
}
for k in PUSH_VAPID_PUBLIC PUSH_VAPID_PRIVATE; do
  v=$(grep -E "^$k=" "$PLATFORM/edge/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)
  [ -z "$v" ] || [ "$(env_get "$k")" = "$v" ] || { set_env "$k" "$v"; echo "set $k from edge/.env"; }
done
"$WS/scripts/gen-secrets.sh" --add-missing

STEP="check-versions"
QUIET=1 "$WS/scripts/check-versions.sh"
[ -z "$RESTART" ] || RESTART=$(active_only "$RESTART")

STEP="pull"
say "images"
dc config -q
TODO_SERVICES=""
for a in $TODO; do TODO_SERVICES+=" $(app_services "$a")"; done
read -r -a pull_list <<<"$TODO_SERVICES"
[ "${#pull_list[@]}" = 0 ] || dc pull --quiet --ignore-buildable "${pull_list[@]}"

# --- 4. Each app ------------------------------------------------------------------
# dependents <service>: running services that depend on it, directly or not.
dependents() {
  local running
  running=" $(dc ps --services --status running | tr '\n' ' ') "
  jq -r --arg s "$1" '.services as $S | def deps($n): ($S[$n].depends_on // {} | keys);
      $S | keys[] | select(. != $s) | select([recurse(deps(.)[])] | index($s))' "$CONFIG_JSON" \
    | while read -r d; do if [[ $running == *" $d "* ]]; then echo "$d"; fi; done | tr '\n' ' ' | sed 's/ $//'
}
# app_checks <app>: prints a line per check; fails if any failed.
[ -n "$CHECKS" ] || { [ "$(env_get RELEASE_RING || true)" = canary ] && CHECKS=1 || CHECKS=0; }
app_checks() {
  app_basic_checks "$1" "$TIMEOUT" || return 1
  [ "$CHECKS" = 1 ] || return 0
  "$PLATFORM/scripts/app-checks.sh" "$ID" --app "$1"
}
# Before an app stops: its log error rate and n8n's active workflows, for its checks after.
app_baseline() {
  [ "$CHECKS" = 1 ] || return 0
  "$PLATFORM/scripts/app-checks.sh" "$ID" --app "$1" --save-baseline --read-only >/dev/null 2>&1 || true
}
not_reached() { # not_reached <app>: the apps after it
  local a seen=0 out=""
  for a in $TODO; do [ "$seen" = 1 ] && out+="$a "; [ "$a" = "$1" ] && seen=1; done
  out=${out% }
  printf '%s' "${out:-none}"
}
stop_report() { # stop_report <app> <what happened> [put-back]
  local held
  held=$(app_held_lines "$1")
  {
    echo
    echo "upgrade: $ID stopped at $1: $2"
    echo "  upgraded to $TAG:  ${DONE_APPS:-none}"
    [ "${3:-}" != put-back ] || echo "  put back on $FROM: $1"
    echo "  not reached:       $(not_reached "$1")"
    [ -z "$held" ] || { echo "  hold lines in $WS/.env:"; sed 's/^/    /' <<<"$held"; }
    echo "  See what's wrong:  (cd $WS && docker compose logs --tail 200 $(app_services "$1"))"
    echo "  Try again:         fix the cause${held:+, delete the hold lines}, then scripts/upgrade-workspace.sh $ID $TAG"
    echo "  Everything back:   scripts/rollback-workspace.sh $ID"
  } >&2
}
upgrade_app() { # upgrade_app <app>
  local app=$1 group svcs deps="" s stop="" running hosts dir ok=1 note=""
  group=$(app_field "$app" group)
  svcs=$(app_services "$app")
  say "$app: ${svcs:-no services here}"
  STEP="app:$app"
  if [ -z "$svcs" ]; then DONE_APPS=$(add_words "$DONE_APPS" "$app"); record "done=$DONE_APPS"; return 0; fi
  case "$group" in data|authentik) hosts=$(all_hosts) ;; *) hosts=$(app_hosts "$app") ;; esac
  if [ "$group" = data ]; then
    for s in $svcs; do deps=$(add_words "$deps" "$(dependents "$s")"); done
    for s in $svcs; do deps=$(echo " $deps " | sed "s/ $s / /g"); done
    deps=$(echo $deps)
  fi
  running=" $(dc ps --services --status running | tr '\n' ' ') "
  for s in $deps $svcs; do
    if [ "$s" != caddy ] && [[ $running == *" $s "* ]]; then stop+="$s "; fi
  done
  stop=${stop% }
  # a. down, with the Updating page on its hosts
  app_baseline "$app"
  MAINT_HOSTS=$hosts
  # shellcheck disable=SC2086
  [ -z "$hosts" ] || maint_on $hosts
  [ -z "$deps" ] || echo "stopping the services that depend on it: $deps"
  # shellcheck disable=SC2086
  [ -z "$stop" ] || dc stop $stop
  # b. its copy
  dir="$BACKUP_DIR/pre-upgrade/$ID/$TAG/$app"
  if [ "$BACKUP" = 1 ] && ! $SUDO "$PLATFORM/scripts/backup.sh" --only "$ID" --app "$app" --to "$TAG" --from "$FROM"; then
    # shellcheck disable=SC2086
    [ -z "$stop" ] || dc start $stop
    # shellcheck disable=SC2086
    [ -z "$hosts" ] || maint_off $hosts
    MAINT_HOSTS=""; APP_FAILED=$app
    record "result=failed" "step=backup:$app" "finished=$(now)" "done=$DONE_APPS"
    stop_report "$app" "its backup failed; it was started again as it was"
    exit 1
  fi
  # c. new version, then its checks
  TOUCHED=1
  # shellcheck disable=SC2086
  drop_stopped_oneshots $svcs
  # shellcheck disable=SC2086
  if ! dc up -d --no-deps $svcs; then echo "  FAIL  $app: docker compose up failed"; ok=0; fi
  if [[ " $svcs " == *" caddy "* ]] && ! caddy_reload; then ok=0; fi
  if [ "$ok" = 1 ] && ! app_checks "$app"; then ok=0; fi
  if [ "$ok" = 1 ]; then
    # shellcheck disable=SC2086
    [ -z "$deps" ] || dc start $deps
    # shellcheck disable=SC2086
    [ -z "$hosts" ] || maint_off $hosts
    MAINT_HOSTS=""
    app_unhold "$app"
    DONE_APPS=$(add_words "$DONE_APPS" "$app")
    HELD_APPS=$(echo " $HELD_APPS " | sed "s/ $app / /g"); HELD_APPS=$(echo $HELD_APPS)
    record "done=$DONE_APPS" "held=$HELD_APPS"
    echo "$app is on $TAG"
    return 0
  fi
  # d. checks failed: its data back, held on FROM
  say "$app failed its checks: putting it back on $FROM"
  # shellcheck disable=SC2086
  dc stop $svcs || true
  if [ "$BACKUP" = 1 ]; then
    echo "restoring its data from $dir"
    app_restore "$app" "$dir" || note="restoring its data from $dir failed; "
  else
    note="no backup (--skip-backup), so its data is as $TAG left it; "
  fi
  app_hold "$app" "$FROM" "$app stays on $FROM: its checks failed on $TAG ($(date -u +%F))"
  app_run_held "$app" "$FROM" || note+="starting it from $FROM failed; "
  if [[ " $svcs " == *" caddy "* ]]; then caddy_reload || true; fi
  if app_basic_checks "$app" "$TIMEOUT"; then note+="it is back on $FROM and passes its checks"; else note+="it is back on $FROM but FAILS its checks there too"; fi
  # shellcheck disable=SC2086
  [ -z "$deps" ] || dc start $deps
  # shellcheck disable=SC2086
  [ -z "$hosts" ] || maint_off $hosts
  MAINT_HOSTS=""
  HELD_APPS=$(add_words "$HELD_APPS" "$app")
  APP_FAILED=$app
  record "result=failed" "step=app:$app" "finished=$(now)" "done=$DONE_APPS" "held=$HELD_APPS"
  stop_report "$app" "$note" put-back
  exit 1
}
for a in $TODO; do upgrade_app "$a"; done

# --- 5. The rest, setup scripts and restarts ----------------------------------------
STEP="start"
say "start"
caddy_reload
echo "workspace Caddy reloaded"
# Services that have no container yet, and containers of services no longer defined.
new=$(comm -23 <(dc config --services | sort) <(dc ps -a --services | sort) | tr '\n' ' ')
# shellcheck disable=SC2086
[ -z "${new// /}" ] || { echo "starting $new"; dc up -d --no-deps $new; }
gone=$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Label "com.docker.compose.service"}} {{.Names}}' \
  | awk -v keep=" $(dc config --services | tr '\n' ' ') " 'index(keep, " " $1 " ") == 0 { print $2 }')
# shellcheck disable=SC2086
[ -z "$gone" ] || { echo "removing $(echo $gone)"; docker rm -f $gone >/dev/null; }

STEP="setup"
for s in $SETUP; do
  [ -x "$WS/scripts/setup-$s.sh" ] || die "no scripts/setup-$s.sh in $TAG"
  off=""
  for a in $(setup_needs "$s"); do [ -n "$(app_services "$a")" ] || off+="$a "; done
  if [ -n "$off" ]; then echo "skip setup-$s: this workspace has no ${off% }"; continue; fi
  say "setup-$s"
  (cd "$WS" && "scripts/setup-$s.sh")
done
if [ -n "$RESTART" ]; then
  say "restart $RESTART"
  # shellcheck disable=SC2086
  dc restart $RESTART
fi

# --- 6. Authentik blueprints ---------------------------------------------------------
# Waits until every custom blueprint is applied from its current file. When no
# blueprint task is pending and the worker has run BP_GRACE seconds, queues the
# worker's apply task for one stale file, with the step's remaining time as its
# time limit, then waits for it. Never applies a blueprint outside the worker.
STEP="blueprints"
BP_PY='
import datetime, hashlib, pathlib
from django.utils import timezone
from authentik.blueprints.models import BlueprintInstance
for bi in BlueprintInstance.objects.filter(path__startswith="custom/", enabled=True):
    p = pathlib.Path("/blueprints") / bi.path
    h = hashlib.sha512(p.read_bytes()).hexdigest() if p.exists() else ""
    ok = (h == bi.last_applied_hash) and (bi.status == "successful")
    print("BP", "ok" if ok else "stale", bi.path, bi.status)
try:
    from authentik.tasks.models import Task
    recent = timezone.now() - datetime.timedelta(hours=2)
    busy = Task.objects.filter(actor_name__startswith="authentik.blueprints.", mtime__gte=recent).exclude(state__in=["done", "rejected"]).count()
except Exception:
    busy = -1
print("BUSY", busy)
'
# Queues apply_blueprint for the instance at BP_PATH; prints "QUEUED <task id>".
BP_QUEUE_PY='
import os
from authentik.blueprints.models import BlueprintInstance
from authentik.blueprints.v1.tasks import apply_blueprint
bi = BlueprintInstance.objects.get(path=os.environ["BP_PATH"], enabled=True)
m = apply_blueprint.send_with_options(args=(str(bi.pk),), rel_obj=bi, time_limit=int(os.environ["BP_LIMIT_MS"]))
print("QUEUED", m.message_id)
'
# Prints "LOG " lines: the status of blueprint BP_PATH, then the state and log lines of task BP_TASK.
BP_LOG_PY='
import os
from authentik.blueprints.models import BlueprintInstance
from authentik.tasks.models import Task
bi = BlueprintInstance.objects.get(path=os.environ["BP_PATH"])
print("LOG blueprint", bi.path, "status", bi.status, "last applied", bi.last_applied)
t = Task.objects.get(message_id=os.environ["BP_TASK"])
print("LOG task", t.message_id, "state", t.state, "status", t.aggregated_status)
for log in t.tasklogs.order_by("timestamp"):
    print("LOG", log.timestamp.isoformat(), log.log_level, log.event, log.attributes.get("exception", "") or "")
'
# bp_state: "BP ok|stale <path> <status>" per custom blueprint, then
# "BUSY <n>" (blueprint tasks not yet done; -1 if unknown). Fails while
# Authentik can't answer yet (starting up).
bp_state() { local out; out=$(dc exec -T authentik-server ak shell -c "$BP_PY" 2>/dev/null) || return 1; grep -E '^(BP|BUSY) ' <<<"$out" || true; }
# Seconds since the epoch for a Docker timestamp; empty if date can't parse it.
epoch() { [ -n "$1" ] && date -d "$1" +%s 2>/dev/null || true; }
if dc ps --services --status running | grep -x authentik-worker >/dev/null; then
  say "blueprints"
  started=$(date +%s); deadline=$(( started + BP_TIMEOUT ))
  worker_up=$(epoch "$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -q authentik-worker)" 2>/dev/null)")
  worker_up=${worker_up:-$started}
  state=""; answered=0; queued=" "; task=""; task_path=""; last=""
  while :; do
    if state=$(bp_state); then
      answered=1
      stale=$(awk '$1 == "BP" && $2 == "stale" { print $3 }' <<<"$state")
      busy=$(awk '$1 == "BUSY" { print $2 }' <<<"$state"); busy=${busy:--1}
      grep -q '^BP ' <<<"$state" || break   # none listed: nothing to wait for
      [ -n "$stale" ] || break
      now_s=$(date +%s)
      msg="stale: $(echo $stale); worker blueprint tasks pending: $busy"
      [ "$msg" = "$last" ] || { echo "  $(date -u +%H:%M:%S) $msg"; last=$msg; }
      # The queued task has ended: its file must now be applied.
      if [ -n "$task" ] && [ "$busy" = 0 ]; then
        if grep -q "^BP stale $task_path " <<<"$state"; then
          out=$(dc exec -T -e BP_TASK="$task" -e BP_PATH="$task_path" authentik-server ak shell -c "$BP_LOG_PY" 2>&1) || true
          { grep '^LOG ' <<<"$out" | cut -c5- || printf '%s\n' "$out"; } > "$WS/.blueprint-apply.log"
          tail -20 "$WS/.blueprint-apply.log" >&2
          die "$task_path still stale after its apply task (log: $WS/.blueprint-apply.log; Authentik admin: Customization → Blueprints)"
        fi
        task=""
      fi
      # Nothing pending, past the grace period: queue one stale file, each file once.
      if [ -z "$task" ] && [ "$busy" = 0 ] && [ $(( now_s - worker_up )) -ge "$BP_GRACE" ]; then
        next=""
        for b in $stale; do [ "${queued#* $b }" = "$queued" ] && { next=$b; break; }; done
        if [ -n "$next" ]; then
          limit_ms=$(( (deadline - now_s > 60 ? deadline - now_s : 60) * 1000 ))
          echo "  worker idle and $next still stale: queuing its apply task"
          out=$(dc exec -T -e BP_PATH="$next" -e BP_LIMIT_MS="$limit_ms" authentik-server ak shell -c "$BP_QUEUE_PY" 2>&1) || true
          task=$(awk '$1 == "QUEUED" { print $2 }' <<<"$out")
          [ -n "$task" ] || { printf '%s\n' "$out" > "$WS/.blueprint-apply.log"; tail -20 "$WS/.blueprint-apply.log" >&2; die "queuing $next failed (log: $WS/.blueprint-apply.log)"; }
          task_path=$next; queued="$queued$next "
          continue
        fi
      fi
    fi
    [ "$(date +%s)" -lt "$deadline" ] || break
    sleep 20
  done
  [ "$answered" = 1 ] || die "Authentik didn't answer within ${BP_TIMEOUT}s"
  if ! grep -q '^BP ' <<<"$state"; then
    echo "note: Authentik lists no custom blueprints; check them in the admin (System → Blueprints)"
  elif grep -q '^BP stale ' <<<"$state"; then
    grep '^BP stale ' <<<"$state" >&2
    die "blueprints still not applied after ${BP_TIMEOUT}s (worker blueprint tasks pending: $(awk '$1 == "BUSY" { print $2 }' <<<"$state")); see \"Check the blueprints applied\" in docs/apps/authentik.md"
  else
    echo "blueprints applied from the current files ($(grep -c '^BP ok' <<<"$state")) after $(( ($(date +%s) - started) / 60 )) min"
  fi
fi

# --- 7. Smoke test ----------------------------------------------------------------------
STEP="containers"
say "containers"
deadline=$(( $(date +%s) + TIMEOUT ))
while :; do
  # Services that should run: one-shot jobs (exited 0) are fine.
  bad=$(dc ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' \
    | awk -F'|' '!(($2 == "running" && ($3 == "" || $3 == "healthy")) || ($2 == "exited" && $4 == 0)) { print $1 "(" $2 "/" $3 ")" }')
  missing=$(comm -23 <(dc config --services | sort) <(dc ps -a --format '{{.Service}}' | sort))
  [ -n "$bad$missing" ] || break
  [ "$(date +%s)" -lt "$deadline" ] || die "not healthy after ${TIMEOUT}s: $(echo $bad) ${missing:+missing: $(echo $missing)}"
  sleep 10
done
echo "all containers healthy"

STEP="hosts"
say "hosts"
# Each host of the workspace, through the front door on this server, with
# the service that answers it (checked only when that service runs here).
# A host the front door doesn't serve yet (not under DOMAIN and not on the
# workspace's line in edge/workspaces.list, e.g. waiting for its DNS) is
# skipped with a warning instead of failing the upgrade.
hosts=$(dc config --format json | jq -r '.services.caddy.environment // {} | to_entries[] | "\(.key) \(.value)"')
services=$(dc config --services)
DOMAIN=$(env_get DOMAIN)
check_list="DOMAIN $DOMAIN caddy"
served=" $(awk -v id="$ID" '$1 == id { for (i = 4; i <= NF; i++) printf "%s ", $i }' "$LIST")"
while read -r var host; do
  case "$var" in
    AUTH_HOST) svc=authentik-server ;; APPS_HOST) svc=caddy ;; CRM_HOST) svc=twenty-server ;;
    CHAT_HOST) svc=mattermost ;; BOOK_HOST) svc=calcom ;; FLOWS_HOST) svc=n8n ;;
    SIGN_HOST) svc=documenso ;; INVOICE_HOST) svc=invoiceninja-nginx ;; PM_HOST) svc=plane-proxy ;;
    MKT_HOST) svc=mautic-web ;; VAULT_HOST) svc=vaultwarden ;; STATUS_HOST) svc=status ;;
    HELPDESK_HOST) svc=helpdesk ;; SOCIAL_HOST) svc=social ;; TABLES_HOST) svc=teable ;; ROOMS_HOST) svc=rooms ;;
    LINKS_HOST) svc=links-web ;; LINKS_SHORT_HOST) svc=links ;; *) continue ;;
  esac
  [ -n "$host" ] && grep -qx "$svc" <<<"$services" || continue
  case "$host" in
    "$DOMAIN"|*".$DOMAIN") ;;
    *) if [ "${served#* $host }" = "$served" ]; then
         printf '  %-14s %-36s skipped: not in the front door (edge/workspaces.list), e.g. waiting for DNS\n' "$var" "$host"
         continue
       fi ;;
  esac
  check_list="$check_list
$var $host $svc"
done <<<"$hosts"
failed=""
while read -r var host svc; do
  code=000
  for _ in 1 2 3 4 5 6; do
    code=$(host_code "$host")
    [ "$code" != 000 ] && [ "$code" -lt 500 ] && break
    sleep 10
  done
  printf '  %-14s %-36s %s\n' "$var" "$host" "$code"
  { [ "$code" != 000 ] && [ "$code" -lt 500 ]; } || failed="$failed $host($code)"
done <<<"$check_list"
[ -z "$failed" ] || die "hosts not answering:$failed"

STEP=""
record "release=$TAG" "previous=$FROM" "result=ok" "finished=$(now)" "migrates=${MIGRATES:-unknown}" "target=" "done=" "held=$HELD_APPS"
say "$ID is on $TAG"
[ -z "$HELD_APPS" ] || echo "held on an older release: $HELD_APPS"
QUIET=1 "$WS/scripts/check-versions.sh" | grep '^HOLD' || true
