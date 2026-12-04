#!/usr/bin/env bash
# Every workspace on every server, from your workstation (docs/UPDATES.md).
#
#   scripts/fleet.sh status                       # release, ring, health, last backup
#   scripts/fleet.sh upgrade canary --to r2026.12.1
#   scripts/fleet.sh upgrade early --to r2026.12.1
#   scripts/fleet.sh upgrade general --to r2026.12.1 [--yes]
#   scripts/fleet.sh upgrade acme --to r2026.12.1     # one workspace
#
# Servers are listed in fleet/servers (not in git: one ssh name per line,
# e.g. server1.example). Which workspaces each one runs comes from its
# platform checkout's edge/workspaces.list; each workspace's ring is RELEASE_RING in its
# .env (canary, early, general).
#
# upgrade: first the platform checkout of each server involved
# (scripts/upgrade-platform.sh), then its workspaces one at a time
# (scripts/upgrade-workspace.sh), stopping at the first failure. A ring is
# refused until every workspace of the rings before it is on that release
# (--force to skip that; for a hotfix you still go canary first).
#   --yes     no questions on the servers (manual release steps still stop it)
set -euo pipefail
cd "$(dirname "$0")/.."
SERVERS_FILE=${FLEET_SERVERS:-fleet/servers}
die() { echo "fleet: $*" >&2; exit 1; }
[ -f "$SERVERS_FILE" ] || die "no $SERVERS_FILE: one ssh name per line (see fleet/servers.example)"
servers() { grep -vE '^[[:space:]]*(#|$)' "$SERVERS_FILE" | awk '{ print $1 }'; }
# remote <server> <command>: run on the server (FLEET_LOCAL=1: here, for tests).
# remote_tty: the same with a terminal, for the upgrade's questions.
PLAT=${OSS_PLATFORM:-/opt/oss}
g() { git -C "${FLEET_REPO:-.}" "$@"; }   # release tags: this checkout (tests: FLEET_REPO)
remote() { local srv=$1; shift; if [ -n "${FLEET_LOCAL:-}" ]; then bash -c "$*" </dev/null; else ssh -o ConnectTimeout=10 "$srv" "$*" </dev/null; fi; }
remote_tty() { local srv=$1; shift; if [ -n "${FLEET_LOCAL:-}" ]; then bash -c "$*"; else ssh -t -o ConnectTimeout=10 "$srv" "$*"; fi; }
ring_rank() { case "$1" in canary) echo 1 ;; early) echo 2 ;; general) echo 3 ;; *) echo 9 ;; esac; }

# What one server reports, as tab-separated lines (no secrets: only the
# RELEASE_RING line is read from each .env).
read -r -d '' REMOTE_STATUS <<'EOF' || true
set -u
P=${OSS_PLATFORM:-/opt/oss}; W=${WORKSPACES_DIR:-/srv/workspaces}
prel=$( (grep -E '^release=' "$P/.release" 2>/dev/null || true) | cut -d= -f2)
[ -n "$prel" ] || prel=$(git -C "$P" describe --tags --always 2>/dev/null || echo '?')
printf 'PLATFORM\t%s\n' "$prel"
while read -r id project _rest; do
  case "${id:-}" in ''|\#*) continue ;; esac
  ws="$W/$id"; r="$ws/.release"
  ring=$(grep -E '^RELEASE_RING=' "$ws/.env" 2>/dev/null | tail -1 | cut -d= -f2); ring=${ring:-unset}
  rel=$(grep -E '^release=' "$r" 2>/dev/null | cut -d= -f2)
  [ -n "$rel" ] || rel=$(git -C "$ws" describe --tags --always 2>/dev/null || echo '?')
  res=$(grep -E '^result=' "$r" 2>/dev/null | cut -d= -f2); res=${res:--}
  tgt=$(grep -E '^target=' "$r" 2>/dev/null | cut -d= -f2)
  fin=$(grep -E '^finished=' "$r" 2>/dev/null | cut -d= -f2); fin=${fin:--}
  bad=$(docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.Status}}' | grep -cE 'unhealthy|Restarting|Exited \([1-9]' || true)
  total=$(docker ps --filter "label=com.docker.compose.project=$project" --format x | wc -l | tr -d ' ')
  bk=$(sudo -n stat -c %y "/var/backups/oss/$id/postgres.sql.gz" 2>/dev/null | cut -c1-16); bk=${bk:--}
  holds=$( (cd "$ws" 2>/dev/null && QUIET=1 scripts/check-versions.sh 2>/dev/null | grep -c '^HOLD') || true)
  # Standby pairs: primary, standby or fenced; "-" when not in a pair.
  role=$(sed -n 's/^ROLE=//p' "/etc/oss-standby/$id.env" 2>/dev/null); role=${role:--}
  printf 'WS\t%s\t%s\t%s\t%s\t%s\t%s/%s\t%s\t%s\t%s\n' "$id" "$ring" "$rel" "$res${tgt:+ ->$tgt}" "$fin" "$bad" "$total" "$bk" "${holds:-0}" "$role"
done < "$P/edge/workspaces.list"
EOF

# collect: "server<TAB>line" for every server.
collect() {
  local s
  for s in $(servers); do
    # FLEET_LOCAL=1 runs the report here instead (tests: OSS_PLATFORM, WORKSPACES_DIR).
    if [ -n "${FLEET_LOCAL:-}" ]; then run=(bash -s); else run=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$s" bash -s); fi
    "${run[@]}" <<<"$REMOTE_STATUS" 2>/dev/null | awk -v s="$s" '{ print s "\t" $0 }' \
      || printf '%s\tDOWN\n' "$s"
  done
}

cmd=${1:-status}; shift || true
case "$cmd" in
  status)
    data=$(collect)
    printf '%-12s %-12s %-8s %-9s %-14s %-24s %-17s %-7s %-17s %s\n' SERVER WORKSPACE ROLE RING RELEASE RESULT FINISHED BAD/ALL "LAST BACKUP" HOLDS
    while IFS=$'\t' read -r srv kind a b c d e f g h i; do
      case "$kind" in
        DOWN) printf '%-12s (unreachable)\n' "$srv" ;;
        PLATFORM) printf '%-12s %-12s %-9s %s\n' "$srv" "(platform)" "" "$a" ;;
        WS) printf '%-12s %-12s %-8s %-9s %-14s %-24s %-17s %-7s %-17s %s\n' "$srv" "$a" "${i:--}" "$b" "$c" "$d" "${e:0:16}" "$f" "$g" "$h" ;;
      esac
    done <<<"$data"
    # Warn about workspaces behind the newest release tag.
    latest=$(g tag --list 'r*' --sort=-v:refname | head -1)
    if [ -n "$latest" ]; then
      behind=$(awk -F'\t' -v l="$latest" '$2 == "WS" && $5 != l && $11 != "standby" && $11 != "fenced" { print $3 }' <<<"$data" | tr '\n' ' ')
      [ -z "$behind" ] || echo "not on the newest release ($latest): $behind"
    fi
    ;;

  upgrade)
    target=${1:-}; shift || true
    TAG=""; YES=""; FORCE=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --to) TAG=${2:-}; shift ;;
        --yes) YES="--yes" ;;
        --manual-done) YES="$YES --manual-done" ;;
        --force) FORCE=1 ;;
        *) die "unknown option $1" ;;
      esac
      shift
    done
    [ -n "$target" ] && [ -n "$TAG" ] || die "usage: $0 upgrade <ring|workspace> --to <tag> [--yes]"
    g rev-parse -q --verify "refs/tags/$TAG" >/dev/null || g fetch -q --tags origin
    g rev-parse -q --verify "refs/tags/$TAG" >/dev/null || die "no tag $TAG"
    [ -n "${FLEET_LOCAL:-}" ] || git ls-remote --exit-code --tags origin "refs/tags/$TAG" >/dev/null \
      || die "$TAG isn't pushed to GitHub (git push origin $TAG)"

    data=$(collect)
    down=$(awk -F'\t' '$2 == "DOWN" { print $1 }' <<<"$data" | tr '\n' ' ')
    [ -z "$down" ] || die "unreachable: $down"
    # A standby (or fenced) copy isn't upgraded: its sync follows the primary's
    # folder and pulls the new images within a minute.
    data=$(awk -F'\t' '!($2 == "WS" && ($11 == "standby" || $11 == "fenced"))' <<<"$data")
    case "$target" in
      canary|early|general)
        picks=$(awk -F'\t' -v r="$target" '$2 == "WS" && $4 == r { print $1 "\t" $3 }' <<<"$data")
        rank=$(ring_rank "$target")
        # Earlier rings must already be on this release, and have passed.
        if [ "$FORCE" = 0 ]; then
          lag=$(awk -F'\t' -v t="$TAG" '$2 == "WS" { print $4 "\t" $3 "\t" $5 "\t" $6 }' <<<"$data" | while IFS=$'\t' read -r ring id rel res; do
            if [ "$(ring_rank "$ring")" -lt "$rank" ] && { [ "$rel" != "$TAG" ] || [ "$res" != ok ]; }; then
              echo "$id($ring: $rel $res)"
            fi
          done | tr '\n' ' ')
          [ -z "$lag" ] || die "earlier rings aren't on $TAG yet: $lag(--force to go anyway)"
        fi ;;
      *)
        picks=$(awk -F'\t' -v w="$target" '$2 == "WS" && $3 == w { print $1 "\t" $3 }' <<<"$data")
        [ -n "$picks" ] || die "no workspace or ring called $target" ;;
    esac
    [ -n "$picks" ] || die "no workspaces in ring $target"
    echo "upgrading to $TAG:"; awk -F'\t' '{ print "  " $2 " on " $1 }' <<<"$picks"

    done_platform=" "
    # The list is on fd 3: ssh and the upgrade's questions keep the terminal.
    while IFS=$'\t' read -r srv id <&3; do
      if [ "${done_platform#* $srv }" = "$done_platform" ]; then
        echo; echo "### $srv: platform"
        remote "$srv" "test -x $PLAT/scripts/upgrade-platform.sh" \
          || die "$srv: $PLAT has no scripts/upgrade-platform.sh yet; once by hand: cd $PLAT && git fetch --tags && git checkout $TAG"
        remote "$srv" "cd $PLAT && scripts/upgrade-platform.sh $TAG" || die "$srv: platform upgrade failed"
        done_platform="$done_platform$srv "
      fi
      echo; echo "### $srv: $id"
      # -t: the script may ask questions (without --yes).
      remote_tty "$srv" "cd $PLAT && scripts/upgrade-workspace.sh $id $TAG $YES ${FLEET_UPGRADE_ARGS:-}" \
        || die "$id on $srv failed: stopping here (the rest are untouched)"
    done 3<<<"$picks"
    echo; echo "done: $(wc -l <<<"$picks" | tr -d ' ') workspace(s) on $TAG"
    ;;

  *) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
