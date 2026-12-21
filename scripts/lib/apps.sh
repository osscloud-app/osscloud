# shellcheck shell=bash
# Per-app helpers for scripts/upgrade-workspace.sh, scripts/rollback-workspace.sh
# and scripts/app-checks.sh. Source it after setting WS (the workspace checkout);
# the caller defines dc() (docker compose in $WS).
#
# ops/apps.tsv columns: app group versions services databases volumes buckets hosts checks setup

APPS_TSV=${APPS_TSV:-$WS/ops/apps.tsv}
SUDO=${SUDO-sudo}

# app_rows: the rows of ops/apps.tsv, without comments.
app_rows() { awk -F'\t' '!/^#/ && NF >= 10' "$APPS_TSV"; }

# app_field <app> <column>: the column's value, "" for "-".
app_field() {
  local col
  case "$2" in
    group) col=2 ;; versions) col=3 ;; services) col=4 ;; databases) col=5 ;;
    volumes) col=6 ;; buckets) col=7 ;; hosts) col=8 ;; checks) col=9 ;; setup) col=10 ;; *) return 1 ;;
  esac
  app_rows | awk -F'\t' -v a="$1" -v c="$col" '$1 == a { v = $c; if (v == "-") v = ""; print v; exit }'
}

# setup_needs <name>: the apps whose setup column lists scripts/setup-<name>.sh.
setup_needs() { app_rows | awk -F'\t' -v n="$1" '{ k = split($10, a, " "); for (i = 1; i <= k; i++) if (a[i] == n) print $1 }' | tr '\n' ' ' | sed 's/ $//'; }

app_exists() { app_rows | awk -F'\t' -v a="$1" '$1 == a { f = 1 } END { exit !f }'; }

# app_of_service <service>: the app the service belongs to.
app_of_service() { app_rows | awk -F'\t' -v s="$1" '{ n = split($4, a, " "); for (i = 1; i <= n; i++) if (a[i] == s) { print $1; exit } }'; }

# group_rank <group>: upgrade order of a group; 9 = never upgraded here.
group_rank() { case "$1" in data) echo 1 ;; authentik) echo 2 ;; flows) echo 3 ;; app) echo 4 ;; stack) echo 5 ;; *) echo 9 ;; esac; }

# apps_in_order <app>...: the apps, by group then by their order in ops/apps.tsv,
# without platform apps.
apps_in_order() {
  local want=" $* "
  app_rows | awk -F'\t' -v want="$want" '
    function rank(g) { return g == "data" ? 1 : g == "authentik" ? 2 : g == "flows" ? 3 : g == "app" ? 4 : g == "stack" ? 5 : 9 }
    index(want, " " $1 " ") && rank($2) < 9 { printf "%d %04d %s\n", rank($2), NR, $1 }' \
    | sort | awk '{ print $3 }' | tr '\n' ' ' | sed 's/ $//'
}

# app_services <app>: its services this workspace runs (active profiles).
app_services() {
  local active s out=""
  active=" ${ACTIVE_SERVICES:-$(config_json | jq -r '.services | keys[]' | tr '\n' ' ')} "
  for s in $(app_field "$1" services); do [[ $active == *" $s "* ]] && out+="$s "; done
  printf '%s' "${out% }"
}

# var_owners <var>: the apps whose versions column lists the variable.
var_owners() { app_rows | awk -F'\t' -v v="$1" '{ n = split($3, a, " "); for (i = 1; i <= n; i++) if (a[i] == v) print $1 }' | tr '\n' ' ' | sed 's/ $//'; }

# env_line <file> <var>: the variable's value in a dotenv file (inline comment dropped).
env_line() { { grep -E "^$2=" "$1" 2>/dev/null || true; } | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//'; }

# config_json: the workspace's compose config (CONFIG_JSON, a file, if set).
config_json() { if [ -n "${CONFIG_JSON:-}" ]; then cat "$CONFIG_JSON"; else dc config --format json; fi; }

# app_hosts <app>: the host names it serves, from the caddy service's environment.
app_hosts() {
  local vars
  vars=$(app_field "$1" hosts)
  [ -n "$vars" ] || return 0
  config_json | jq -r --arg v "$vars" '($v | split(" ")) as $vs | .services.caddy.environment // {} | $vs[] as $k | .[$k] // empty' \
    | awk 'NF' | tr '\n' ' ' | sed 's/ $//'
}

# all_hosts: every host the workspace Caddy serves.
all_hosts() {
  config_json | jq -r '.services.caddy.environment // {} | to_entries[] | select(.key | test("^[A-Z_]+_HOST$")) | .value' \
    | awk 'NF' | grep -v '\.invalid$' | sort -u | tr '\n' ' ' | sed 's/ $//'
}

# Updating page: the workspace Caddy answers "Updating" for a host while
# caddy/updating/<host> exists and its upstream is down.
maint_on() { local h; mkdir -p "$WS/caddy/updating"; for h in "$@"; do : > "$WS/caddy/updating/$h"; done; }
maint_off() { local h; for h in "$@"; do rm -f "$WS/caddy/updating/$h"; done; }

# host_code <host>: the HTTP status of / through the front door on this server.
host_code() {
  local port=${SMOKE_PORT:-443} scheme=${SMOKE_SCHEME:-https}
  # shellcheck disable=SC2086
  curl -s -o /dev/null -m 15 -w '%{http_code}' ${SMOKE_INSECURE:+-k} --resolve "$1:$port:127.0.0.1" "$scheme://$1:$port/" || true
}

# services_healthy <services...>: prints the ones not running and healthy (or
# exited 0, for one-shot jobs). Empty output = all fine.
services_healthy() {
  local want=" $* "
  dc ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' \
    | awk -F'|' -v want="$want" 'index(want, " " $1 " ") { seen[$1] = 1
        if (!(($2 == "running" && ($3 == "" || $3 == "healthy")) || ($2 == "exited" && $4 == 0))) print $1 "(" $2 "/" $3 ")" }
      END { n = split(want, w, " "); for (i = 1; i <= n; i++) if (!(w[i] in seen)) print w[i] "(missing)" }'
}

# wait_healthy <timeout> <services...>: waits until all are healthy; prints the
# bad ones and fails on timeout.
wait_healthy() {
  local timeout=$1 deadline bad; shift
  deadline=$(( $(date +%s) + timeout ))
  while :; do
    bad=$(services_healthy "$@")
    [ -n "$bad" ] || return 0
    [ "$(date +%s)" -lt "$deadline" ] || { echo "$bad" | tr '\n' ' '; return 1; }
    sleep 5
  done
}

# app_basic_checks <app> <timeout>: its services healthy and its hosts
# answering below 500. Prints one line per check.
app_basic_checks() {
  local app=$1 timeout=$2 svcs bad h code fail=0
  svcs=$(app_services "$app")
  if [ -n "$svcs" ]; then
    # shellcheck disable=SC2086
    if bad=$(wait_healthy "$timeout" $svcs); then echo "  ok    $app: containers healthy ($svcs)"
    else echo "  FAIL  $app: containers not healthy after ${timeout}s: $bad"; fail=1; fi
  fi
  for h in $(app_hosts "$app"); do
    code=000
    for _ in 1 2 3 4 5 6; do
      code=$(host_code "$h")
      [ "$code" != 000 ] && [ "$code" -lt 500 ] && break
      sleep 5
    done
    if [ "$code" != 000 ] && [ "$code" -lt 500 ]; then echo "  ok    $app: $h answers ($code)"
    else echo "  FAIL  $app: $h answers $code"; fail=1; fi
  done
  return $fail
}

# vol_name <volume>: the Docker volume name of a compose volume.
vol_name() { printf '%s_%s' "$PROJECT" "$1"; }

helper_image() { printf 'alpine:%s' "$(env_line "$WS/versions.env" ALPINE_VERSION)"; }

# app_restore <app> <dir>: loads the app's databases (owners, grants and
# settings as dumped) and volumes from its pre-upgrade copy. Its services must
# be stopped.
app_restore() {
  local app=$1 dir=$2 d kind db v
  for d in $(app_field "$app" databases); do
    kind=${d%%:*}; db=${d#*:}
    case "$kind" in
      pg)
        $SUDO test -f "$dir/pg-$db.dump" || { echo "  no copy of database $db: left as it is"; continue; }
        echo "  database $db (Postgres)"
        $SUDO cat "$dir/pg-$db.dump" | (cd "$WS" && docker compose exec -T -e DB="$db" postgres sh -c '
          psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" \
          && pg_restore -U postgres -d postgres --create --exit-on-error') || return 1 ;;
      mysql)
        $SUDO test -f "$dir/mysql-$db.sql.gz" || { echo "  no copy of database $db: left as it is"; continue; }
        echo "  database $db (MySQL)"
        dc exec -T -e DB="$db" mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "DROP DATABASE IF EXISTS \`$DB\`" 2>/dev/null' || return 1
        $SUDO cat "$dir/mysql-$db.sql.gz" | gzip -dc | (cd "$WS" && docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" 2>/dev/null') || return 1 ;;
    esac
  done
  for v in $(app_field "$app" volumes); do
    $SUDO test -d "$dir/vol-$v" || continue
    echo "  volume $v"
    docker run --rm -v "$(vol_name "$v"):/v" -v "$dir/vol-$v:/in:ro" "$(helper_image)" \
      sh -c 'find /v -mindepth 1 -delete && cp -a /in/. /v/' || return 1
  done
  # Buckets: back to the copy's objects (none when it had no bucket).
  for b in $(app_field "$app" buckets); do
    $SUDO test -d "$dir/buckets/$b" || $SUDO test -f "$dir/buckets/$b.absent" || continue
    echo "  bucket $b"
    s3_mc -- mb --ignore-existing "s3/$b" >/dev/null || return 1
    if $SUDO test -d "$dir/buckets/$b"; then
      s3_mc -v "$dir/buckets/$b:/in:ro" -- mirror --overwrite --remove /in "s3/$b" >/dev/null || return 1
    else
      s3_mc -- rm --recursive --force "s3/$b" >/dev/null 2>&1 || true
    fi
  done
}

# s3_mc <docker run options...> -- <mc args...>: runs mc (from the workspace's
# s3 image) on the s3 service's network, signed in to it as "s3".
s3_mc() {
  local opts=() envf net rc=0
  while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
  shift
  net=$(config_json | jq -r '.services.s3.networks // {"default": null} | keys[0]')
  envf=$(mktemp)
  printf 'MC_HOST_s3=http://%s:%s@s3:9000\n' "$(env_line "$WS/.env" S3_ACCESS_KEY)" "$(env_line "$WS/.env" S3_SECRET_KEY)" > "$envf"
  docker run --rm --network "${PROJECT}_$net" --env-file "$envf" --entrypoint mc ${opts[@]+"${opts[@]}"} \
    "pgsty/silo:$(env_line "$WS/versions.env" SILO_VERSION)" --quiet --no-color "$@" || rc=$?
  rm -f "$envf"
  return $rc
}

# app_hold <app> <from> <note>: pins in .env each version variable only this app
# uses whose value changed since <from>. Prints the lines added.
app_hold() {
  local app=$1 from=$2 note=$3 var old new tmp
  for var in $(app_field "$app" versions); do
    [ "$(var_owners "$var")" = "$app" ] || continue
    grep -qE "^$var=" "$WS/.env" && continue
    old=$(git -C "$WS" show "$from:versions.env" 2>/dev/null | grep -E "^$var=" | tail -1 | cut -d= -f2-)
    new=$(env_line "$WS/versions.env" "$var")
    [ -n "$old" ] && [ "$old" != "$new" ] || continue
    tmp=$(mktemp)
    cat "$WS/.env" > "$tmp"
    printf '%s=%s  # hold: %s\n' "$var" "$old" "$note" >> "$tmp"
    cat "$tmp" > "$WS/.env"; rm -f "$tmp"
    echo "  $var=$old  # hold: $note"
  done
}

# app_held_lines <app>: the .env lines holding this app.
app_held_lines() { grep -E "^[A-Z0-9_]+=.*#[[:space:]]*hold: $1 " "$WS/.env" 2>/dev/null || true; }

# Files a workspace has that git doesn't track, linked into a held checkout.
HELD_LINKS=".env compose.test.yaml stack/documenso/cert.p12 stack/local-ca"

# drop_stopped_oneshots <service>...: removes the stopped containers of these
# services whose restart policy is "no", so the next up -d makes them anew.
drop_stopped_oneshots() {
  local s c
  for s in "$@"; do
    for c in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" \
        --filter "label=com.docker.compose.service=$s" --filter status=exited --filter status=created); do
      [ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$c")" = no ] || continue
      docker rm "$c" >/dev/null
    done
  done
}

# app_run_held <app> <release>: runs the app's services as <release> defines
# them, from a checkout of it in $WS/.held/<app>.
app_run_held() {
  local app=$1 rel=$2 dir="$WS/.held/$1" f svcs
  if [ -d "$dir" ]; then git -C "$WS" worktree remove --force "$dir" 2>/dev/null || rm -rf "$dir"; fi
  git -C "$WS" worktree prune
  mkdir -p "$WS/.held"
  git -C "$WS" -c advice.detachedHead=false worktree add -q --detach "$dir" "$rel" || return 1
  for f in $HELD_LINKS; do
    [ -e "$WS/$f" ] || continue
    mkdir -p "$(dirname "$dir/$f")"; rm -rf "${dir:?}/$f"; ln -s "$WS/$f" "$dir/$f"
  done
  svcs=$(app_services "$app")
  [ -n "$svcs" ] || return 0
  # shellcheck disable=SC2086
  drop_stopped_oneshots $svcs
  # shellcheck disable=SC2086
  (cd "$dir" && docker compose -p "$PROJECT" up -d --no-deps $svcs)
}

# app_unhold <app>: removes the app's held checkout, if any.
app_unhold() {
  local dir="$WS/.held/$1"
  [ -d "$dir" ] || return 0
  git -C "$WS" worktree remove --force "$dir" 2>/dev/null || rm -rf "$dir"
  git -C "$WS" worktree prune
}

# ws_node <script> [args...]: runs a Node script of the workspace checkout
# (mounted at /ws) in a container on the workspace's networks, with the
# settings of .env and versions.env as Compose resolves them.
ws_node() {
  local script=$1 envf keys cid n edge hosts rc=0; shift
  envf=$(mktemp)
  keys=" $(cat "$WS/.env" "$WS/versions.env" | grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' | tr -d = | tr '\n' ' ') "
  dc config --environment | while IFS= read -r kv; do
    [[ $keys == *" ${kv%%=*} "* ]] && printf '%s\n' "$kv"
  done > "$envf"
  [ -z "${CHECKS_USER:-}" ] || echo "CHECKS_USER=$CHECKS_USER" >> "$envf"
  [ -z "${CHECKS_PASSWORD:-}" ] || echo "CHECKS_PASSWORD=$CHECKS_PASSWORD" >> "$envf"
  # The workspace's hosts lead to the front door when it is on this network.
  edge=$(docker network inspect "${PROJECT}_default" -f '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}' 2>/dev/null \
    | awk '$1 ~ /^edge-caddy/ { sub("/.*", "", $2); print $2; exit }')
  hosts=()
  if [ -n "$edge" ]; then for h in $(all_hosts); do hosts+=(--add-host "$h:$edge"); done; fi
  cid=$(docker create --network "${PROJECT}_default" --env-file "$envf" -v "$WS:/ws:ro" -v oss_checks_npm:/root/.npm \
    ${hosts[@]+"${hosts[@]}"} "node:$(env_line "$WS/versions.env" NODE_VERSION)" node "/ws/$script" "$@")
  rm -f "$envf"
  for n in $(config_json | jq -r '.networks | keys[]'); do
    [ "$n" = default ] || docker network connect "${PROJECT}_$n" "$cid" 2>/dev/null || true
  done
  docker start -a "$cid" || rc=$?
  docker rm -f "$cid" >/dev/null 2>&1 || true
  return $rc
}
