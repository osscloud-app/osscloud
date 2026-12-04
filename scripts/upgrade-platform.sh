#!/usr/bin/env bash
# Move this server's platform checkout (front door, hub, notetaker
# code, and the upgrade scripts themselves) to a release tag. scripts/fleet.sh
# runs it before upgrading the server's workspaces (docs/UPDATES.md).
#
#   scripts/upgrade-platform.sh <tag>
#
# The front door is re-applied (scripts/edge-sync.sh) only when edge/ or hub/
# changed between the two releases. A notetaker change is only reported:
# run scripts/notetaker-sync.sh on the server that has it.
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "upgrade-platform: $*" >&2; exit 1; }
TAG=${1:-}
[[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || die "usage: $0 <tag>"
[ "$(id -u)" != 0 ] || die "run as the ubuntu user, not root"

git fetch -q --tags origin
git rev-parse -q --verify "refs/tags/$TAG^{commit}" >/dev/null || die "no tag $TAG (pushed to GitHub?)"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { git status --short --untracked-files=no >&2; die "local changes to tracked files in $(pwd)"; }
PREV=$(git describe --tags --exact-match 2>/dev/null || git rev-parse --short HEAD)
if [ "$(git rev-parse HEAD)" = "$(git rev-parse "$TAG^{commit}")" ]; then
  echo "platform already on $TAG"; exit 0
fi
echo "platform: $PREV -> $TAG"
git -c advice.detachedHead=false checkout -q "$TAG"

if ! git diff --quiet "$PREV" "$TAG" -- edge hub scripts/edge-sync.sh; then
  echo "front door changed: edge-sync"
  scripts/edge-sync.sh
  for _ in $(seq 1 20); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' edge-caddy-1 2>/dev/null)" = healthy ] && break; sleep 3
  done
  [ "$(docker inspect -f '{{.State.Health.Status}}' edge-caddy-1 2>/dev/null)" = healthy ] \
    || die "the front door isn't healthy (docker logs edge-caddy-1); back with: git checkout $PREV && scripts/edge-sync.sh"
fi
if [ -f notetaker/.env ] && ! git diff --quiet "$PREV" "$TAG" -- notetaker; then
  echo "NOTE: the notetaker changed in $TAG: run scripts/notetaker-sync.sh here when it's quiet (no meeting being recorded)"
fi
printf 'release=%s\nprevious=%s\nfinished=%s\n' "$TAG" "$PREV" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > .release
echo "platform on $TAG"
