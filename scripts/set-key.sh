#!/usr/bin/env bash
# Store one key from stdin in this workspace's .env. Run on the server in the
# workspace folder; the key is never printed.
#
#   pbpaste | scripts/set-key.sh <NAME>
#                         store stdin as <NAME>, a setting listed in
#                         .env.example (e.g. HELPDESK_ANTHROPIC_API_KEY)
#   scripts/set-key.sh --check <NAME>
#                         say whether <NAME> is set, without printing it
#   scripts/set-key.sh --off <NAME>
#                         empty <NAME>
#   scripts/set-key.sh --edge <NAME>
#                         the same for the front door's edge/.env, in the
#                         platform checkout (e.g. CLOUDFLARE_API_TOKEN)
#
# Remotely: pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh <NAME>'
# The value must be one line without spaces, quotes, $, #, \ or `.
# Nothing restarts.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "set-key: $*" >&2; exit 1; }
usage() { sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
if [ "${1:-}" = --edge ]; then shift; cd edge; fi
[ -f .env ] || die "no .env here: run it in the workspace folder"
[ -f .env.example ] || die "no .env.example here: run it in the workspace folder"

# KEY=value: replace the line (or a commented "# KEY=" line) or append. The
# file keeps its mode (600).
set_env() {
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '
    !done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next }
    { print }
    END { if (!done) print line }' .env > "$tmp"
  cat "$tmp" > .env; rm -f "$tmp"
}

# Names .env.example lists, as "NAME=" or "# NAME=".
known() { grep -qE "^(# *)?$1=" .env.example; }

mode=set
case "${1:-}" in
  --check) mode=check; shift ;;
  --off) mode=off; shift ;;
  -h|--help|"") usage ;;
esac
name=${1:-}
[ $# -eq 1 ] || usage
[[ "$name" =~ ^[A-Z][A-Z0-9_]{1,63}$ ]] || die "$name: a setting's name is capital letters, digits and _"
known "$name" || die "$name isn't a setting in .env.example; nothing stored"

case "$mode" in
  check)
    v=$(grep -E "^$name=" .env | tail -1 | cut -d= -f2- || true)
    if [ -n "$v" ]; then echo "$name is set (${#v} characters)"; else echo "$name is empty"; fi ;;
  off)
    set_env "$name" ""
    echo "emptied $name" ;;
  set)
    [ ! -t 0 ] || die "paste the key on stdin: pbpaste | scripts/set-key.sh $name"
    raw=$(head -c 8192)
    # Drops a trailing newline or CR, and spaces around the value.
    v=$(printf '%s' "$raw" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [ -n "$v" ] || die "nothing on stdin; nothing stored"
    [ "$(printf '%s' "$v" | wc -l | tr -d ' ')" = 0 ] || die "more than one line on stdin; nothing stored"
    case "$v" in
      *[[:space:]\'\"\$\#\\\`]*) die "the value has a space, quote, \$, #, \\ or \`; nothing stored" ;;
    esac
    set_env "$name" "$v"
    echo "stored $name (${#v} characters). Nothing restarted." ;;
esac
