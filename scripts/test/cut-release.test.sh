#!/usr/bin/env bash
# Tests scripts/cut-release.sh against a throwaway git repo with change notes
# in releases/next/. Needs only git and bash.
# Usage: scripts/test/cut-release.test.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=$(pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
has() { # has <file> <fixed string> <name>
  if grep -qxF -- "$2" "$1"; then ok "$3"; else bad "$3 (no line: $2)"; fi
}

R="$T/repo"
setup_repo() {
  rm -rf "$R"; git init -q -b main "$R"
  mkdir -p "$R/scripts" "$R/releases/next"
  cp "$SRC/scripts/cut-release.sh" "$SRC/scripts/check-release-notes.sh" "$R/scripts/"
  touch "$R/releases/next/.gitkeep"
  git -C "$R" add -A; git -C "$R" commit -q -m init
  for n in 4 9 10; do git -C "$R" tag -a "r2026.11.$n" -m "r2026.11.$n"; done
}
note() { # note <name> <migrates> <services> <setup> <restart> <body> [manual]
  {
    echo "---"
    echo "# a comment"
    echo "migrates: $2"
    echo "services: $3"
    echo "setup: $4   # a comment"
    echo "restart: $5"
    [ -z "${7:-}" ] || echo "manual: $7"
    echo "---"
    printf '%s\n' "$6"
  } > "$R/releases/next/$1.md"
}
commit() { git -C "$R" add -A; git -C "$R" commit -q -m "$1"; }

# --- Three notes: two committed (zebra first), one not committed ------------
setup_repo
note zebra no "caddy mcp" "mcp" "mcp" "- **Assistant:** zebra change (#1).

## Checks after the upgrade

- Zebra check." "set the zebra key"
commit zebra
note alpha yes "mcp helpdesk" "provisioning mcp" "n8n" "- **Help desk:** alpha change (#2).

## On the notetaker's server

1. Alpha step.

## Checks after the upgrade

- Alpha check.

## What users will notice

- Alpha shows."
commit alpha
note middle no none none none "- **Docs:** middle change (#3)."

"$R/scripts/cut-release.sh" --dry-run "A test release" > "$T/dry.md"
if [ -f "$R/releases/next/zebra.md" ] && [ ! -e "$R/releases/r2026.11.11.md" ]; then ok "--dry-run changes nothing"; else bad "--dry-run changed files"; fi

"$R/scripts/cut-release.sh" "A test release" > "$T/out.txt"
N="$R/releases/r2026.11.11.md"
if [ -f "$N" ]; then ok "the next tag after r2026.11.10 is r2026.11.11"; else bad "no $N"; cat "$T/out.txt"; fi
if cmp -s "$N" "$T/dry.md"; then ok "--dry-run prints the same notes"; else bad "--dry-run output differs"; fi
has "$N" "migrates: yes" "migrates is yes when any note says yes"
has "$N" "services: caddy mcp helpdesk" "services lists every service once"
has "$N" "setup: mcp provisioning" "setup keeps the order the notes were added"
has "$N" "restart: mcp n8n" "restart lists every service once"
has "$N" "manual: set the zebra key" "manual lines are kept"
has "$N" "# r2026.11.11: A test release" "the title names the tag and summary"
order=$(grep -nE '^- \*\*|^## ' "$N" | cut -d: -f2- | tr '\n' '|')
want='- **Assistant:** zebra change (#1).|- **Help desk:** alpha change (#2).|- **Docs:** middle change (#3).|## Checks after the upgrade|## On the notetaker'"'"'s server|## What users will notice|'
if [ "$order" = "$want" ]; then ok "change lines first in added order, then each section once"; else bad "order: $order"; fi
checks=$(sed -n '/^## Checks after the upgrade/,/^## /p' "$N" | grep -c '^- ')
if [ "$checks" = 2 ]; then ok "a section holds every note's lines"; else bad "checks section has $checks lines"; fi
left=$(find "$R/releases/next" -name '*.md' | wc -l | tr -d ' ')
if [ "$left" = 0 ] && [ -f "$R/releases/next/.gitkeep" ]; then ok "the notes are removed, the folder stays"; else bad "$left notes left"; fi
staged=$(git -C "$R" diff --cached --name-status | sort | tr '\n' ' ')
if [ "$staged" = "A	releases/r2026.11.11.md D	releases/next/alpha.md D	releases/next/zebra.md " ]; then ok "the change is staged"; else bad "staged: $staged"; fi
commit cut
{ "$R/scripts/cut-release.sh" --dry-run "x" 2>&1 || true; } | grep -q "no notes" && ok "after a cut, nothing is left to cut" || bad "notes left after a cut"
note d no none none none "- d"
"$R/scripts/cut-release.sh" --dry-run "x" > "$T/d.md"; grep -qx "# r2026.11.12: x" "$T/d.md" && ok "an untagged cut counts for the next number" || bad "next number after an untagged cut"
rm "$R/releases/next/d.md"
git -C "$R" tag -a r2026.11.11 -m r2026.11.11

# --- services: all wins; none alone gives none ------------------------------
note a no all none none "- a"
note b no "caddy" none none "- b"
"$R/scripts/cut-release.sh" --dry-run "x" > "$T/d.md"; grep -qx 'services: all' "$T/d.md" && ok "services is all when any note says all" || bad "services all"
rm "$R/releases/next/a.md" "$R/releases/next/b.md"
note c no none none none "- c"
"$R/scripts/cut-release.sh" --dry-run "x" > "$T/d.md"; grep -qx 'services: none' "$T/d.md" && ok "services is none when every note says none" || bad "services none"
rm "$R/releases/next/c.md"

# --- Refusals ----------------------------------------------------------------
if "$R/scripts/cut-release.sh" "x" 2>/dev/null; then bad "cut with no notes"; else ok "no notes: refused"; fi
note broken maybe all none none "- broken"
if "$R/scripts/cut-release.sh" "x" 2>/dev/null; then bad "cut with a bad header"; else ok "a bad header: refused"; fi
[ -z "$(ls "$R/releases" | grep -v -e r2026.11.11.md -e next)" ] && ok "nothing written after a refusal" || bad "wrote notes after a refusal"
note broken no all none none "- fixed"
if "$R/scripts/cut-release.sh" --tag r2026.11.9 "x" 2>/dev/null; then bad "cut to an existing tag"; else ok "an existing tag: refused"; fi
if "$R/scripts/cut-release.sh" --tag v1.0 "x" 2>/dev/null; then bad "cut to a bad tag"; else ok "a tag not rYYYY.MM.N: refused"; fi
"$R/scripts/cut-release.sh" --tag r2026.12.1 "x" >/dev/null && [ -f "$R/releases/r2026.12.1.md" ] && ok "--tag picks the tag" || bad "--tag"

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
