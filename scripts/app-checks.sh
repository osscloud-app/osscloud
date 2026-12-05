#!/usr/bin/env bash
# Checks that each app of a workspace works (docs/UPGRADE-SAFETY.md). Run on
# its server, as the ubuntu user, from the platform checkout:
#
#   scripts/app-checks.sh <id>                   # every app this workspace runs
#   scripts/app-checks.sh <id> --app crm         # one app (repeat for more)
#   scripts/app-checks.sh <id> --read-only       # no throwaway writes
#   scripts/app-checks.sh <id> --save-baseline   # remember log error rates and
#                                                # active workflows, then check
#   scripts/app-checks.sh <id> --setup-user      # make the check user in Authentik
#   scripts/app-checks.sh <id> --chat            # post a failure to the Chat webhook
#   scripts/app-checks.sh --all --read-only      # every workspace (oss-checks.timer)
#
# Per app: its containers healthy, its background jobs running, error lines in
# its logs in the 10 minutes after it started compared with the saved
# baseline, then (stack/rooms/e2e/app-checks.mjs, in a container on the
# workspace's network) a sign-in through Authentik as the check user, a read,
# and a write that is deleted again. Authentik: blueprints applied, protected
# hosts redirect to the sign-in. n8n: the workflows active before still active,
# and a provisioning plan (what a sync would do, changing nothing).
# One line per scenario: ok, FAIL or skip. Exit code 1 if any failed.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
LIST=${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}
die() { echo "app-checks: $*" >&2; exit 2; }

[ $# -ge 1 ] || { sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
ID=$1; shift
# --all: each workspace of edge/workspaces.list (not standby copies), in turn.
if [ "$ID" = --all ]; then
  rc=0
  while read -r id _rest <&3 || [ -n "${id:-}" ]; do
    case "${id:-}" in ''|\#*) continue ;; esac
    role=$(sed -n 's/^ROLE=//p' "${STANDBY_CONF_DIR:-/etc/oss-standby}/$id.env" 2>/dev/null || true)
    [ -z "$role" ] || [ "$role" = primary ] || continue
    [ -f "$WORKSPACES_DIR/$id/.env" ] || continue
    echo "== $id"
    "$0" "$id" "$@" || rc=1
  done 3< "$LIST"
  exit $rc
fi
ONLY=""; READ_ONLY=0; SAVE=0; SETUP_USER=0; CHAT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --app) ONLY+=" ${2:?}"; shift ;;
    --read-only) READ_ONLY=1 ;;
    --save-baseline) SAVE=1 ;;
    --setup-user) SETUP_USER=1 ;;
    --chat) CHAT=1 ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "bad workspace id: $ID"
WS="$WORKSPACES_DIR/$ID"
[ -f "$WS/.env" ] || die "no workspace at $WS"
dc() { (cd "$WS" && docker compose "$@"); }
env_get() { grep -E "^$1=" "$WS/.env" | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//'; }
PROJECT=$(awk -v id="$ID" '$1 == id { print $2; exit }' "$LIST" 2>/dev/null || true)
case "$PROJECT" in ''|-) PROJECT=$(env_get COMPOSE_PROJECT_NAME || true); PROJECT=${PROJECT:-$ID} ;; esac
# shellcheck source=lib/apps.sh
. "$PLATFORM/scripts/lib/apps.sh"
STATE="$WS/.app-checks"; mkdir -p "$STATE"
CONFIG_JSON=$(mktemp); OUT=$(mktemp)
trap 'rm -f "$CONFIG_JSON" "$OUT"' EXIT
dc config --format json > "$CONFIG_JSON"
ACTIVE_SERVICES=$(jq -r '.services | keys[]' "$CONFIG_JSON" | tr '\n' ' ')
LOG_WINDOW=${LOG_WINDOW:-600}

line() { # line <ok|FAIL|skip> <app> <scenario> <note>
  printf '%-5s %-10s %-14s %s\n' "$1" "$2" "$3" "$4" | tee -a "$OUT"
}

# The apps to check: every row of ops/apps.tsv, or those named with --app.
APPS=""
for a in $(app_rows | awk -F'\t' '{ print $1 }'); do
  if [ -n "$ONLY" ]; then [[ " $ONLY " == *" $a "* ]] || continue; fi
  APPS+="$a "
done
APPS=${APPS% }
[ -n "$APPS" ] || die "no such app: $ONLY"

# --- The check user ------------------------------------------------------------
if [ "$SETUP_USER" = 1 ]; then
  dc exec -T -e CHECK_USER="${CHECKS_USER:-oss-checks}" -e CHECK_EMAIL="checks@$(env_get DOMAIN)" authentik-server ak shell -c '
import os
from authentik.core.models import User, Group
u, made = User.objects.get_or_create(username=os.environ["CHECK_USER"], defaults={"name": "Upgrade checks", "email": os.environ["CHECK_EMAIL"], "type": "internal"})
u.is_active = True
u.set_unusable_password()
u.save()
for g in Group.objects.filter(name__startswith="app-"):
    g.users.add(u)
print("made" if made else "updated", u.username, "with", Group.objects.filter(users=u).count(), "groups")
' 2>/dev/null | tail -1
fi

# --- Containers, jobs and logs ----------------------------------------------------
# The services that run in the background for each app (beyond being healthy).
jobs_of() {
  case "$1" in
    authentik) echo authentik-worker ;; crm) echo twenty-worker ;;
    pm) echo plane-worker plane-beat-worker ;; marketing) echo mautic-cron mautic-worker ;;
    social) echo social ;; *) ;;
  esac
}
# errors <service> <since> <until>: error lines in its logs in that window.
errors() {
  dc logs --no-log-prefix --since "$2" --until "$3" "$1" 2>/dev/null \
    | grep -ciE '(^|[^a-z])(error|fatal|panic|exception|traceback)([^a-z]|$)' || true
}
started_at() { docker inspect -f '{{.State.StartedAt}}' "$(dc ps -q "$1" 2>/dev/null | head -1)" 2>/dev/null || true; }
epoch() { date -d "$1" +%s 2>/dev/null || date -j -u -f '%Y-%m-%dT%H:%M:%S' "${1%%.*}" +%s 2>/dev/null || echo 0; }
iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ; }

for app in $APPS; do
  svcs=$(app_services "$app")
  [ -n "$svcs" ] || continue
  # shellcheck disable=SC2086
  bad=$(services_healthy $svcs | tr '\n' ' ')
  if [ -z "$bad" ]; then line ok "$app" containers "healthy: $svcs"; else line FAIL "$app" containers "not healthy: $bad"; fi
  jobs=""
  for s in $(jobs_of "$app"); do [[ " $svcs " == *" $s "* ]] && jobs+="$s "; done
  if [ -n "$jobs" ]; then
    stopped=""
    for s in $jobs; do dc ps --services --status running | grep -qx "$s" || stopped+="$s "; done
    if [ -z "$stopped" ]; then line ok "$app" jobs "running: ${jobs% }"; else line FAIL "$app" jobs "not running: ${stopped% }"; fi
  fi
  # Logs: error lines in the first LOG_WINDOW seconds after each service
  # started, against the rate saved with --save-baseline.
  now=$(date +%s); worse=""; counts=""
  for s in $svcs; do
    st=$(started_at "$s"); [ -n "$st" ] || continue
    t0=$(epoch "$st"); t1=$(( t0 + LOG_WINDOW < now ? t0 + LOG_WINDOW : now ))
    [ "$t1" -gt "$t0" ] || continue
    n=$(errors "$s" "$(iso "$t0")" "$(iso "$t1")")
    secs=$(( t1 - t0 ))
    base=$(awk -v s="$s" '$1 == s { print $2 }' "$STATE/log-baseline" 2>/dev/null || true)
    counts+="$s $n/${secs}s "
    # Worse: more than twice the baseline rate per 10 min, plus 5 lines.
    if [ -n "$base" ] && [ $(( n * 600 / (secs > 60 ? secs : 60) )) -gt $(( base * 2 + 5 )) ]; then worse+="$s ($n in ${secs}s, baseline $base per 10 min) "; fi
    if [ "$SAVE" = 1 ]; then
      b=$(errors "$s" "$(iso $(( now - 600 )))" "$(iso "$now")")
      { grep -v "^$s " "$STATE/log-baseline" 2>/dev/null || true; echo "$s $b"; } > "$STATE/log-baseline.n"
      mv "$STATE/log-baseline.n" "$STATE/log-baseline"
    fi
  done
  if [ -n "$worse" ]; then line FAIL "$app" logs "more errors than before: $worse"
  elif [ -n "$counts" ]; then line ok "$app" logs "error lines since start: ${counts% }"; fi
done

# --- Authentik: blueprints applied ---------------------------------------------------
if [[ " $APPS " == *" authentik "* ]] && [[ " $ACTIVE_SERVICES " == *" authentik-server "* ]]; then
  bp=$(dc exec -T authentik-server ak shell -c '
import hashlib, pathlib
from authentik.blueprints.models import BlueprintInstance
for bi in BlueprintInstance.objects.filter(path__startswith="custom/", enabled=True):
    p = pathlib.Path("/blueprints") / bi.path
    h = hashlib.sha512(p.read_bytes()).hexdigest() if p.exists() else ""
    print("BP", "ok" if h == bi.last_applied_hash and bi.status == "successful" else "stale", bi.path)
' 2>/dev/null | grep '^BP ' || true)
  if [ -z "$bp" ]; then line FAIL authentik blueprints "Authentik listed no custom blueprints"
  elif grep -q '^BP stale' <<<"$bp"; then line FAIL authentik blueprints "not applied: $(awk '$2 == "stale" { print $3 }' <<<"$bp" | tr '\n' ' ')"
  else line ok authentik blueprints "$(grep -c '^BP ok' <<<"$bp") applied from the current files"; fi
fi

# --- n8n: workflows still active, provisioning plan ------------------------------
if [[ " $APPS " == *" flows "* ]] && [[ " $ACTIVE_SERVICES " == *" n8n "* ]]; then
  active=$(dc exec -T n8n n8n list:workflow --active=true --onlyId 2>/dev/null | grep -E '^[A-Za-z0-9_-]+$' | sort -u || true)
  [ "$SAVE" = 0 ] || [ -z "$active" ] || printf '%s\n' "$active" > "$STATE/workflows-active"
  want=$( { cat "$STATE/workflows-active" 2>/dev/null || true; dc exec -T n8n n8n list:workflow --onlyId 2>/dev/null | grep -x provision-sync || true; } | sort -u)
  missing=$(comm -23 <(printf '%s\n' "$want" | awk 'NF') <(printf '%s\n' "$active" | awk 'NF') | tr '\n' ' ')
  if [ -z "$want" ]; then line skip flows workflows "none expected yet (--save-baseline records them)"
  elif [ -z "$missing" ]; then line ok flows workflows "$(printf '%s\n' "$active" | awk 'NF' | wc -l | tr -d ' ') active, none missing"
  else line FAIL flows workflows "not active: $missing"; fi
  if dc exec -T n8n test -f /home/node/.n8n/provisioning/settings.json 2>/dev/null; then
    if plan=$(dc exec -T n8n node /opt/provisioning/dev/cli.js /home/node/.n8n/provisioning/settings.json plan 2>&1); then
      sum=$(printf '%s\n' "$plan" | jq -r '[.[] | select(.op != null and .op != "summary")] | group_by(.op) | map("\(.[0].op) \(length)") | join(", ")' 2>/dev/null || echo "?")
      errs=$(printf '%s\n' "$plan" | jq -r '[.[] | select(.summary) | .summary.errors // [] | .[] | select((.note // "") | test("only runs inside n8n") | not)] | length' 2>/dev/null || echo 0)
      if [ "${errs:-0}" = 0 ]; then line ok flows provisioning "a sync would do: ${sum:-nothing}"
      else line FAIL flows provisioning "the plan has $errs error(s): (cd $WS && docker compose exec n8n node /opt/provisioning/dev/cli.js /home/node/.n8n/provisioning/settings.json plan)"; fi
    else
      line FAIL flows provisioning "the plan failed: $(tail -1 <<<"$plan")"
    fi
  else
    line skip flows provisioning "provisioning isn't set up (scripts/setup-provisioning.sh)"
  fi
fi

# --- Deal rooms end to end (stack/rooms/e2e/run.mjs) -----------------------------
if [[ " $APPS " == *" rooms "* ]] && [[ " $ACTIVE_SERVICES " == *" rooms "* ]]; then
  if [ "$READ_ONLY" = 1 ]; then line skip rooms e2e "--read-only"
  elif ! [[ " $ACTIVE_SERVICES " == *" mailpit "* ]]; then line skip rooms e2e "needs a test mailbox (mailpit) in the workspace"
  elif r=$(dc exec -T -w /app rooms node e2e/run.mjs 2>&1); then line ok rooms e2e "$(grep -c '^  ok' <<<"$r") steps"
  else line FAIL rooms e2e "$(grep '^  FAIL' <<<"$r" | head -3 | tr '\n' ' ')"; fi
fi

# --- Phone and notetaker (on this server, shared by its workspaces) -------------------
if [[ " $APPS " == *" phone "* ]]; then
  if [ ! -f "$PLATFORM/phone/.env" ] || [ -z "$(env_get PHONE_CARRIER_SERVER || true)" ]; then
    line skip phone lines "no phone on this server for $ID"
  else
    ast() { docker compose -f "$PLATFORM/phone/compose.yaml" exec -T asterisk asterisk -rx "$1" 2>/dev/null; }
    regs=$(ast 'pjsip show registrations' | grep -E "^ *$ID-[^ ]*-reg/" || true)
    if [ -z "$regs" ]; then line FAIL phone lines "no lines of $ID in Asterisk"
    elif grep -qv 'Registered' <<<"$regs"; then line FAIL phone lines "not registered with the carrier: $(grep -v Registered <<<"$regs" | awk '{ print $1 }' | tr '\n' ' ')"
    else line ok phone lines "$(wc -l <<<"$regs" | tr -d ' ') registered with the carrier"; fi
    if out=$(ast 'channel originate Local/*43@phone-out application Wait 3') && ! grep -qi 'error\|fail\|unable' <<<"$out"; then
      line ok phone echo "the echo test answered"
    else line FAIL phone echo "the echo test didn't answer: $(tail -1 <<<"$out")"; fi
  fi
fi
if [[ " $APPS " == *" notetaker "* ]]; then
  nt() { docker compose -f "$PLATFORM/notetaker/compose.yaml" "$@"; }
  if [ ! -f "$PLATFORM/notetaker/.env" ] || ! nt ps --services --status running 2>/dev/null | grep -qx whisper; then
    line skip notetaker whisper "the notetaker doesn't run on this server"
  else
    heard=$(nt exec -T whisper sh -c 'cat > /tmp/acme-check.wav && curl -fsS -m 180 -F file=@/tmp/acme-check.wav -F response_format=json http://127.0.0.1:8000/v1/audio/transcriptions; rm -f /tmp/acme-check.wav' \
      < "$PLATFORM/scripts/test/fixtures/acme-check.wav" 2>/dev/null | jq -r '.text // empty' 2>/dev/null | tr -s ' \n' ' ' || true)
    if grep -qi 'acme' <<<"$heard" && grep -qi 'check' <<<"$heard"; then line ok notetaker whisper "heard \"${heard:0:60}\""
    else line FAIL notetaker whisper "heard \"${heard:0:80}\" in the fixture recording"; fi
  fi
fi

# --- Sign-in, read, write (in a container on the workspace's network) ------------------
# The check user's password: new for each run, set through Authentik's shell.
CHECKS_PASSWORD=""
if [[ " $ACTIVE_SERVICES " == *" authentik-server "* ]]; then
  pw=$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
  if printf '%s' "$pw" | dc exec -T -e CHECK_USER="${CHECKS_USER:-oss-checks}" authentik-server ak shell -c '
import os, sys
from authentik.core.models import User
u = User.objects.filter(username=os.environ["CHECK_USER"], is_active=True).first()
if u:
    u.set_password(sys.stdin.read())
    u.save()
    print("PASSWORD SET")
' 2>/dev/null | grep -q '^PASSWORD SET'; then CHECKS_PASSWORD=$pw; fi
fi
export CHECKS_PASSWORD
node_args=()
for c in $(for a in $APPS; do app_field "$a" checks; done | awk 'NF && !seen[$0]++'); do node_args+=(--app "$c"); done
[ "$READ_ONLY" = 0 ] || node_args+=(--read-only)
ws_node stack/rooms/e2e/app-checks.mjs "${node_args[@]}" 2>&1 | grep -v '^RESULT ' | tee -a "$OUT" || true

# --- Result -----------------------------------------------------------------------
okn=$(grep -c '^ok ' "$OUT" || true); failn=$(grep -c '^FAIL ' "$OUT" || true); skipn=$(grep -c '^skip ' "$OUT" || true)
echo "RESULT $ID: $okn ok, $failn failed, $skipn skipped"
if [ "$failn" -gt 0 ]; then
  if [ "$CHAT" = 1 ]; then
    hook=$(env_get CHECKS_CHAT_WEBHOOK || true); hook=${hook:-$(env_get STATUS_MATTERMOST_WEBHOOK || true)}
    if [ -n "$hook" ]; then
      text=$(printf 'App checks on %s: %s failed\n```\n%s\n```' "$ID" "$failn" "$(grep '^FAIL ' "$OUT" | head -20)")
      jq -n --arg t "$text" '{text: $t}' | curl -fsS -m 15 -o /dev/null -H 'Content-Type: application/json' --data-binary @- "$hook" || echo "posting to Chat failed" >&2
    fi
  fi
  exit 1
fi
