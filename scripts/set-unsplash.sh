#!/usr/bin/env bash
# The workspace's own Unsplash key for the launcher's photo of the day.
# Run on the server in the workspace folder; the key comes
# from stdin and is never printed.
#
#   pbpaste | scripts/set-unsplash.sh --app-name acme_launcher
#                         store the workspace's Access Key as UNSPLASH_ACCESS_KEY
#                         and its Unsplash app's name as UNSPLASH_APP_NAME
#                         (letters, digits and _; Unsplash's referral links
#                         carry it), then restart launcher-photos
#   scripts/set-unsplash.sh --off
#                         remove the key: the home page shows its built-in
#                         illustration
#
# Remotely: pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-unsplash.sh --app-name acme_launcher'
# A new key fetches a fresh set of photos; photos fetched with another key
# are dropped (stack/launcher/refresh-photos.sh).
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "set-unsplash: $*" >&2; exit 1; }
usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
[ -f .env ] || die "no .env here: run it in the workspace folder"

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

case "${1:-}" in
  --off)
    set_env UNSPLASH_ACCESS_KEY ""
    echo "removed UNSPLASH_ACCESS_KEY" ;;
  --app-name)
    app=${2:-}
    [[ "$app" =~ ^[A-Za-z0-9_]{2,60}$ ]] || die "--app-name: the Unsplash app's name, letters, digits and _ (e.g. acme_launcher)"
    [ ! -t 0 ] || die "paste the Access Key on stdin: pbpaste | scripts/set-unsplash.sh --app-name $app"
    key=$(head -c 1024 | tr -d '[:space:]')
    [[ "$key" =~ ^[A-Za-z0-9_-]{20,128}$ ]] || die "that doesn't look like an Unsplash Access Key (letters, digits, _ and -); nothing stored"
    set_env UNSPLASH_ACCESS_KEY "$key"
    set_env UNSPLASH_APP_NAME "$app"
    echo "stored UNSPLASH_ACCESS_KEY (${#key} characters) and UNSPLASH_APP_NAME=$app" ;;
  *) usage ;;
esac

docker compose up -d --no-deps launcher-photos >/dev/null
echo "launcher-photos restarted; its log says what it fetched: docker compose logs launcher-photos"
