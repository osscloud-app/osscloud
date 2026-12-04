#!/bin/sh
# The launcher's app rail, per person: the order of the apps, the hidden
# ones and the icon style. CGI, run by busybox httpd in the launcher-photos
# container.
#
#   GET  /rail                                   -> {ok, order, hidden, icons, at}
#   POST /rail {"order": [ids] | null, "hidden": [ids] | null, "icons": "<style>" | null}
#                                                -> the same, with a new at
#   POST /rail {"action": "reset"}               -> the empty answer
#
# A field left out keeps its stored value; null clears it. Ids are app ids
# (a-z, 0-9 and -, at most 32 characters), at most 64 per list, no repeats.
# icons is one of apps, brand, accent2, soft, mono, aurora, neon. at is when it was
# last saved (seconds since 1970), 0 when nothing is saved. Caddy puts the
# person's Authentik uid in the path (/cgi-bin/rail/<uid>) after forward-auth.
# Kept in RAIL_DIR (launcher_data/rail/<uid>.json).
#
# Only Caddy may call it (X-Launcher-Key).
set -eu
set -f

DIR=${RAIL_DIR:-/data/rail}
MAX_BODY=8192

# The checks, used by the jq calls below.
DEFS='def ids: type == "array" and length <= 64 and all(.[]; type == "string" and test("^[a-z0-9-]{1,32}$")) and (unique | length) == length;
def style: type == "string" and IN("apps","brand","accent2","soft","mono","aurora","neon");'
EMPTY='{"order":null,"hidden":null,"icons":null,"at":0}'

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }
answer() { printf '%s' "$1" | jq -c '{ok: true, order, hidden, icons, at}'; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

uid=${PATH_INFO#/}
case "$uid" in ''|*[!A-Za-z0-9]*) fail bad_user "Sign in again to change the app rail." ;; esac
[ "${#uid}" -le 128 ] || fail bad_user "Sign in again to change the app rail."

mkdir -p "$DIR"
file="$DIR/$uid.json"

# The stored settings, each checked again; anything that fails a check reads as null.
cur=$EMPTY
if [ -s "$file" ]; then
  cur=$(jq -c "$DEFS"'
    if type == "object" then
      {order: (.order | if ids then . else null end),
       hidden: (.hidden | if ids then . else null end),
       icons: (.icons | if style then . else null end),
       at: (.at | if type == "number" and . >= 0 and . == floor then . else 0 end)}
    else error end' "$file" 2>/dev/null) || cur=$EMPTY
  [ -n "$cur" ] || cur=$EMPTY
fi

[ "${REQUEST_METHOD:-GET}" = GET ] && reply "$(answer "$cur")"
[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Send JSON." ;; esac
[ "$len" -le "$MAX_BODY" ] || fail too_big "Too much data."

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
head -c "$len" > "$TMP/req"
check=$(jq -r "$DEFS"'
  if type != "object" then "bad_request"
  elif has("action") then (if .action == "reset" then "reset" else "bad_request" end)
  elif (has("order") or has("hidden") or has("icons")) | not then "bad_request"
  elif (has("order") and .order != null and (.order | ids | not))
    or (has("hidden") and .hidden != null and (.hidden | ids | not)) then "bad_ids"
  elif has("icons") and .icons != null and (.icons | style | not) then "bad_style"
  else "ok" end' "$TMP/req" 2>/dev/null || true)

case "$check" in
  reset)
    rm -f "$file"
    reply "$(answer "$EMPTY")"
    ;;
  ok) ;;
  bad_ids) fail bad_ids "Those apps aren't valid. Reload the page and try again." ;;
  bad_style) fail bad_style "Choose one of the icon styles." ;;
  *) fail bad_request "Send JSON." ;;
esac

# A later time than the last save, even within the same second.
at=$(printf '%s' "$cur" | jq -r '.at')
now=$(date +%s)
[ "$now" -gt "$at" ] || now=$((at + 1))

jq -c --argjson cur "$cur" --argjson at "$now" \
  '$cur + with_entries(select(.key | IN("order","hidden","icons"))) + {at: $at} | {order, hidden, icons, at}' \
  "$TMP/req" > "$TMP/new.json"
chmod 644 "$TMP/new.json"
mv -f "$TMP/new.json" "$file"
reply "$(answer "$(cat "$file")")"
