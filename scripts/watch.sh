#!/usr/bin/env bash
# Health watch for the server, every 5 minutes (oss-watch.timer).
#
#   sudo scripts/watch.sh      # check now and print the result
#
# Problems it reports:
#   - memory: less than WATCH_MIN_AVAILABLE_PCT % (default 10) of RAM available
#   - disk: / more than WATCH_MAX_DISK_PCT % (default 85) full
#   - containers: unhealthy, restarting, killed for running out of memory,
#     or restarted since the last check (crash loops)
#   - standby pairs: replication stopped or behind, files not copied for 5
#     minutes, the primary not answering (scripts/standby.sh check-all)
# It pings Healthchecks.io (HC_WATCH_URL in /etc/oss-backup.env): success
# when all is well, /fail with the list otherwise. Healthchecks emails on
# every change, and also when the pings stop (server down or stuck).
set -uo pipefail

CONF=${OSS_BACKUP_CONF:-/etc/oss-backup.env}
if [ -r "$CONF" ]; then set -a; . "$CONF"; set +a; fi
MIN_AVAIL=${WATCH_MIN_AVAILABLE_PCT:-10}
MAX_DISK=${WATCH_MAX_DISK_PCT:-85}
STATE=${WATCH_STATE:-/var/lib/oss-watch/restarts}

problems=()
mem="memory: unknown"

# Memory: MemAvailable counts what can be freed (caches), unlike "free".
if [ -r /proc/meminfo ]; then
  read -r total avail < <(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t, a}' /proc/meminfo)
  pct=$(( avail * 100 / total ))
  mem="memory: $(( avail / 1024 )) MiB available of $(( total / 1024 )) MiB (${pct}%)"
  [ "$pct" -ge "$MIN_AVAIL" ] || problems+=("$mem")
fi

used=$(df -P / | awk 'NR==2 { sub("%", "", $5); print $5 }')
disk="disk: / ${used}% used"
[ "$used" -le "$MAX_DISK" ] || problems+=("$disk")

# Containers.
mkdir -p "$(dirname "$STATE")"
touch "$STATE"
new_state=$(mktemp)
first_run=0; [ -s "$STATE" ] || first_run=1
# Only running containers' health counts, and an out-of-memory kill is
# reported when it's new (or with a new restart).
while IFS='|' read -r name status health oom restarts; do
  [ -n "$name" ] || continue
  if [ "$status" = running ] && [ "$health" = unhealthy ]; then problems+=("$name: unhealthy"); fi
  [ "$status" = restarting ] && problems+=("$name: restarting")
  prev=$(awk -F'|' -v n="$name" '$1 == n { print $2 "|" $3 }' "$STATE")
  before=${prev%%|*}; oom_before=${prev#*|}
  why=""; [ "$oom" = true ] && why=" (killed for running out of memory)"
  if [ -n "$prev" ] && [ "$restarts" -gt "$before" ]; then
    problems+=("$name: restarted $(( restarts - before )) time(s) since the last check$why")
  elif [ "$oom" = true ] && [ "$first_run" = 0 ] && [ "$oom_before" != true ]; then
    problems+=("$name: killed for running out of memory")
  fi
  echo "$name|$restarts|$oom" >> "$new_state"
done < <(docker ps -a --format '{{.Names}}' | xargs -r docker inspect --format \
  '{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.OOMKilled}}|{{.RestartCount}}' 2>/dev/null \
  | sed 's#^/##')
mv "$new_state" "$STATE"

# Standby pairs: replication, the file copy, the other server.
if ls /etc/oss-standby/*.env >/dev/null 2>&1; then
  while IFS= read -r line; do
    [ -n "$line" ] && problems+=("$line")
  done < <("$(dirname "$0")/standby.sh" check-all 2>&1)
fi

running=$(docker ps -q | wc -l | tr -d ' ')
summary="$mem; $disk; $running containers running"
if [ "${#problems[@]}" -eq 0 ]; then
  echo "OK: $summary"
  [ -z "${HC_WATCH_URL:-}" ] || curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "OK: $summary" "$HC_WATCH_URL" || true
else
  body=$(printf '%s\n' "${problems[@]}"; echo; echo "$summary")
  echo "PROBLEMS:"; echo "$body"
  [ -z "${HC_WATCH_URL:-}" ] || curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "$body" "$HC_WATCH_URL/fail" || true
  exit 1
fi
