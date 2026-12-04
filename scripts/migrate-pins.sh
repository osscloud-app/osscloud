#!/usr/bin/env bash
# One-off, per workspace: remove the image-version lines that older .env files
# carry, so the workspace runs what versions.env (its release) says.
#
#   scripts/migrate-pins.sh                       # show what would change
#   scripts/migrate-pins.sh --apply --ring early
#   scripts/migrate-pins.sh --apply --keep TWENTY_VERSION   # keep a deliberate hold
#
# Run it in the workspace's checkout (/srv/workspaces/<id>) *after* checking
# out a release that has versions.env, before `docker compose up -d`.
#
# Lines equal to versions.env are removed. --apply removes lines that differ
# too, unless named with --keep. Empty lines (KENER_VERSION=) are removed:
# Compose would use the empty value over versions.env. .env is backed up to
# .env.bak-pins-<time> first. In the platform checkout the same is done for edge/.env.
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "migrate-pins: $*" >&2; exit 1; }

apply=0; ring=""; keep=" "
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) apply=1 ;;
    --ring) ring=${2:?--ring needs canary, early or general}; shift ;;
    --keep) keep="$keep${2:?--keep needs a variable} "; shift ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
case "$ring" in ''|canary|early|general) ;; *) die "--ring is canary, early or general" ;; esac
[ -f versions.env ] || die "no versions.env: check out a release that has it first"

# Comment lines from the old .env.example pin block, removed with the pins.
OLD_COMMENTS=(
  "# --- Pinned image versions (checked by scripts/check-versions.sh)"
  "# help articles per page, docs/HELPDESK-PAGE-HELP.md). Its tag starts with"
  "# LIBREDESK_VERSION without the v; scripts/check-versions.sh checks both."
)

# migrate <file> <var>=<release value> ...: prints the plan, rewrites on --apply.
migrate() {
  local file=$1; shift
  [ -f "$file" ] || return 0
  local drop=" " changed=0 pair var want have
  printf '%s\n' "$file:"
  for pair in "$@"; do
    var=${pair%%=*}; want=${pair#*=}
    grep -qE "^$var=" "$file" || continue
    have=$(grep -E "^$var=" "$file" | tail -1 | cut -d= -f2-)
    if [ "${keep#* $var }" != "$keep" ]; then
      printf '  keep    %-24s %s (release: %s)\n' "$var" "$have" "$want"
    elif [ "$have" = "$want" ]; then
      printf '  remove  %-24s %s (same as release)\n' "$var" "$have"; drop="$drop$var "; changed=1
    elif [ -z "$have" ]; then
      printf '  remove  %-24s (empty; would override %s)\n' "$var" "$want"; drop="$drop$var "; changed=1
    else
      printf '  remove  %-24s %s -> release %s  (--keep %s to hold it)\n' "$var" "$have" "$want" "$var"; drop="$drop$var "; changed=1
    fi
  done
  [ "$changed" = 1 ] || { echo "  nothing to remove"; }
  [ "$apply" = 1 ] && [ "$changed" = 1 ] || return 0
  local bak tmp
  bak="$file.bak-pins-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -p "$file" "$bak"
  tmp=$(mktemp)
  local skip
  skip=$(mktemp)
  printf '%s\n' "${OLD_COMMENTS[@]}" > "$skip"
  # First file: comment lines to drop. Second: the .env, minus those and
  # the dropped variables.
  DROP="$drop" awk '
    NR == FNR { skip[$0] = 1; next }
    { key = $0; sub(/=.*/, "", key) }
    index($0, "=") && index(ENVIRON["DROP"], " " key " ") { next }
    ($0 in skip) { next }
    { print }' "$skip" "$file" > "$tmp"
  [ -s "$tmp" ] || die "rewriting $file produced nothing; left it as it was"
  cat "$tmp" > "$file"   # keeps the file's permissions
  rm -f "$tmp" "$skip"
  echo "  written (backup: $bak)"
}

pairs=()
while IFS= read -r line; do pairs+=("$line"); done < <(grep -E '^[A-Z][A-Z0-9_]*_(VERSION|IMAGE)=' versions.env)
migrate .env "${pairs[@]}"

if [ -n "$ring" ] && [ -f .env ]; then
  if [ "$apply" = 1 ]; then
    tmp=$(mktemp)
    grep -vE '^RELEASE_RING=' .env > "$tmp" || true
    printf 'RELEASE_RING=%s\n' "$ring" >> "$tmp"
    cat "$tmp" > .env; rm -f "$tmp"
    echo "  RELEASE_RING=$ring"
  else
    echo "  would set RELEASE_RING=$ring"
  fi
fi

# The front door (only in a platform checkout that has edge/.env).
if [ -f edge/.env ]; then
  edge_pairs=()
  for var in EDGE_CADDY_VERSION CADDY_DNS_CLOUDFLARE_VERSION REPLACE_RESPONSE_VERSION; do
    def=$(grep -oE "\\\$\\{$var:-[^}]+\\}" edge/compose.yaml | head -1 | sed -E "s/.*:-(.*)\\}/\\1/")
    [ -n "$def" ] && edge_pairs+=("$var=$def")
  done
  migrate edge/.env "${edge_pairs[@]}"
fi

[ "$apply" = 1 ] || echo "(dry run: add --apply to write)"
QUIET=1 scripts/check-versions.sh >/dev/null || echo "note: scripts/check-versions.sh reports a problem; run it to see" >&2
