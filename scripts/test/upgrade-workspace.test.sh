#!/usr/bin/env bash
# Tests scripts/upgrade-workspace.sh up to the end of its checks (--plan, and
# --yes stopping on manual steps) against a throwaway git repo with release
# tags. Needs only git and bash.
# Usage: scripts/test/upgrade-workspace.test.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
UPGRADE="$(pwd)/scripts/upgrade-workspace.sh"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com

# --- Fixture: an origin repo with release tags --------------------------------
O="$T/origin"
git init -q -b main "$O"
mkdir -p "$O/releases" "$O/scripts"
echo "EXAMPLE_VERSION=1" > "$O/versions.env"
for s in provisioning brand old-thing; do
  printf '#!/bin/sh\n' > "$O/scripts/setup-$s.sh"; chmod +x "$O/scripts/setup-$s.sh"
done
notes() { # notes <tag> <migrates> <services> <setup> <restart> [manual]
  {
    echo "---"
    echo "# $1"
    echo "migrates: $2"
    echo "services: $3"
    echo "setup: $4   # a comment"
    echo "restart: $5"
    [ -z "${6:-}" ] || echo "manual: $6"
    echo "---"
    echo "# $1"
  } > "$O/releases/$1.md"
}
release() { # release <tag>: commit everything and tag it
  git -C "$O" add -A
  git -C "$O" commit -q -m "$1" --allow-empty
  git -C "$O" tag -a "$1" -m "$1"
}
notes r2026.11.1 no all none none;                                   release r2026.11.1
notes r2026.11.2 no none provisioning n8n;                           release r2026.11.2
notes r2026.11.8 no caddy old-thing none;                            release r2026.11.8
notes r2026.11.9 yes "helpdesk caddy" "brand provisioning" "n8n mcp" "in the admin, turn on Example"
release r2026.11.9
git -C "$O" tag v1.0
rm "$O/scripts/setup-old-thing.sh"
notes r2026.11.10 no none none rooms;                                release r2026.11.10
release r2026.12.1
notes r2026.12.2 no none gone none;                                  release r2026.12.2

# --- A workspace cloned from it ------------------------------------------------
W="$T/workspaces"; WS="$W/acme"
git clone -q "$O" "$WS"
git -C "$WS" -c advice.detachedHead=false checkout -q r2026.11.1
echo "DOMAIN=acme.example.com" > "$WS/.env"
printf 'acme\t-\t-\n' > "$T/workspaces.list"

fails=0
run() { # run <release=...> <args...>: sets OUT and RC
  local rel=$1; shift
  if [ -n "$rel" ]; then echo "$rel" > "$WS/.release"; else rm -f "$WS/.release"; fi
  set +e
  OUT=$(WORKSPACES_DIR="$W" WORKSPACES_LIST="$T/workspaces.list" bash "$UPGRADE" acme "$@" 2>&1)
  RC=$?
  set -e
}
check() { # check <name> <condition>
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; printf '%s\n' "$OUT" | sed 's/^/     /'; fails=$((fails + 1)); fi
}
has() { grep -qF -- "$1" <<<"$OUT"; }

run release=r2026.11.1 r2026.11.10 --plan
check "covers every release after the current one, in version order" \
  'has "releases: r2026.11.2 r2026.11.8 r2026.11.9 r2026.11.10"'
check "combines the headers" \
  'has "combined: migrates=yes services=caddy helpdesk setup=provisioning brand restart=n8n mcp rooms"'
check "prints each release's header" \
  'has "  r2026.11.9: migrates=yes services=helpdesk caddy setup=brand provisioning restart=n8n mcp"'
check "skips a setup script the target no longer has" \
  'has "skip setup old-thing (r2026.11.8): r2026.11.10 has no scripts/setup-old-thing.sh"'
check "lists manual steps with their release" \
  'has "  - r2026.11.9: in the admin, turn on Example"'
check "--plan exits 0 and changes nothing" \
  '[ "$RC" = 0 ] && has "plan only: nothing changed" && [ "$(cat "$WS/.release")" = release=r2026.11.1 ] && [ ! -e "$WS/.upgrade.lock" ]'

run release=r2026.11.1 r2026.11.10 --yes
check "--yes stops on an earlier release's manual step (exit 3)" \
  '[ "$RC" = 3 ] && [ "$(cat "$WS/.release")" = release=r2026.11.1 ] && [ ! -e "$WS/.upgrade.lock" ]'

run release=r2026.11.9 r2026.11.10 --plan
check "one release: its header only" \
  'has "releases: r2026.11.10" && has "combined: migrates=no services=none setup=none restart=rooms" && ! has "manual steps"'

run release=r2026.11.10 r2026.12.1 --plan
check "a release without notes: all services, migrates unknown" \
  'has "releases: r2026.12.1" && has "combined: migrates=unknown services=all setup=none restart=none"'

run "" r2026.11.9 --plan
check "no .release: from the checked-out tag" \
  'has "acme: r2026.11.1 -> r2026.11.9" && has "releases: r2026.11.2 r2026.11.8 r2026.11.9"'

run release=1a2b3c4 r2026.11.10 --plan
check "current release isn't a release tag: the target only" \
  'has "releases: r2026.11.10" && ! has "r2026.11.9:"'

run release=r2026.11.10 r2026.11.9 --plan
check "going back: the target only" \
  'has "releases: r2026.11.9" && has "combined: migrates=yes"'

run release=r2026.12.1 r2026.12.2 --plan
check "the target's own setup script missing: stops before any change" \
  '[ "$RC" = 1 ] && has "r2026.12.2 has no scripts/setup-gone.sh" && [ ! -e "$WS/.upgrade.lock" ]'

# --- Apps to upgrade: compose services that changed, in ops/apps.tsv order ----
if docker compose version >/dev/null 2>&1; then
  mkdir -p "$O/ops" "$O/api"
  printf '# app\tgroup\tversions\tservices\tdatabases\tvolumes\tbuckets\thosts\tchecks\tsetup\n' > "$O/ops/apps.tsv"
  printf 'db\tdata\t-\tpostgres\t-\t-\t-\t-\tdata\t-\n' >> "$O/ops/apps.tsv"
  printf 'auth\tauthentik\t-\tauth\t-\t-\t-\t-\tauth\t-\n' >> "$O/ops/apps.tsv"
  printf 'web\tapp\tWEB_VERSION\tweb\t-\t-\t-\t-\tweb\t-\n' >> "$O/ops/apps.tsv"
  printf 'api\tapp\t-\tapi\t-\t-\t-\t-\tapi\t-\n' >> "$O/ops/apps.tsv"
  compose() { # compose <postgres tag> <web tag>
    printf 'services:\n  postgres: { image: "postgres:%s" }\n  auth: { image: "example/auth:1", depends_on: [postgres] }\n' "$1" > "$O/compose.yaml"
    printf '  web: { image: "example/web:%s", depends_on: [postgres] }\n  api: { image: "example/api:1", volumes: ["./api:/app:ro"] }\n' "$2" >> "$O/compose.yaml"
  }
  compose 17 1; echo 1 > "$O/api/app.js"; echo "# notes" > "$O/README"
  notes r2026.12.3 no none none none; release r2026.12.3
  compose 18 2; echo 2 > "$O/api/app.js"
  notes r2026.12.4 no none none none; release r2026.12.4
  echo "# docs only" >> "$O/README"
  notes r2026.12.5 no none none none; release r2026.12.5

  run release=r2026.12.3 r2026.12.4 --plan
  check "apps: changed services and mounted files, data first" \
    '[ "$RC" = 0 ] && has "apps, in order: db web api" && has "  api          api"'
  run release=r2026.12.4 r2026.12.5 --plan
  check "apps: none when no service changed" 'has "apps, in order: none"'
  run "release=r2026.12.3
target=r2026.12.4
result=failed
done=db" r2026.12.4 --plan
  check "same target again: apps already done are skipped" \
    'has "apps, in order: web api" && has "already done for r2026.12.4: db"'
  cp "$WS/.env" "$T/env.bak"
  echo "WEB_VERSION=1  # hold: web stays on r2026.12.3: its checks failed on r2026.12.4 (2026-12-03)" >> "$WS/.env"
  run "release=r2026.12.3
target=r2026.12.4
held=web" r2026.12.4 --plan
  check "a held app with hold lines in .env is skipped" \
    'has "apps, in order: db api" && has "held (hold lines in .env), skipped: web"'
  cp "$T/env.bak" "$WS/.env"
  run "release=r2026.12.3
target=r2026.12.4
held=web" r2026.12.4 --plan
  check "a held app without hold lines is tried again" 'has "apps, in order: db web api"'
  check "plan checkouts are removed" '[ -z "$(git -C "$WS" worktree list | sed 1d)" ]'

  echo "# untagged" >> "$O/README"; git -C "$O" add -A; git -C "$O" commit -q -m wip; bare=$(git -C "$O" rev-parse --short HEAD)
  notes r2026.12.6 no none none none; release r2026.12.6
  notes r2026.12.7 no none none none; release r2026.12.7
  run release=$bare r2026.12.7 --plan
  check "from a bare commit: headers after the newest release tag under it" \
    'has "$bare isn'"'"'t a release tag: reading the headers after r2026.12.5" && has "releases: r2026.12.6 r2026.12.7"'
else
  echo "skip apps tests: no docker compose"
fi

# Per-app upgrades end to end, with Docker: in CI, or with UPGRADE_E2E=1.
if [ -n "${GITHUB_ACTIONS:-}${UPGRADE_E2E:-}" ]; then
  bash scripts/test/upgrade-apps.test.sh || fails=$((fails + 1))
fi

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
