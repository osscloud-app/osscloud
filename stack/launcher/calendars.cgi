#!/bin/sh
# The person's own calendars on the home page calendar tile (CGI, run by
# busybox httpd in the launcher-photos container).
#
#   GET  /calendars                       -> {ok, bookings, feeds: [{id, name, host, hidden}]}
#   GET  /calendars?from=<ISO>&to=<ISO>   -> the same, and each shown feed with
#                                            `ics` (its events near that range) or `error`
#        &refresh=1                          fetches feeds older than a minute again
#   POST /calendars {"action": "add", "name", "url"}        a calendar's iCal address
#   POST /calendars {"action": "hide", "id", "hidden": bool}
#   POST /calendars {"action": "remove", "id"}
#   POST /calendars {"action": "bookings", "shown": bool}   Booking meetings on the tile
#
# Each feed's address stays here; answers show only its host. Feeds are
# fetched over https only, at most every 10 minutes per feed (every minute with
# refresh=1), and never from a private address. Caddy puts the person's Authentik uid in the path
# (/cgi-bin/calendars/<uid>) after forward-auth. Kept in CAL_DIR
# (launcher_data/calendars/<uid>.json, and cache/ for the fetched feeds).
#
# Only Caddy may call it (X-Launcher-Key).
set -eu
set -f

DIR=${CAL_DIR:-/data/calendars}
MAX_FEEDS=5
MAX_BODY=4096
EMPTY='{"bookings":true,"feeds":[]}'

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

uid=${PATH_INFO#/}
case "$uid" in ''|*[!A-Za-z0-9]*) fail bad_user "Sign in again to change your calendars." ;; esac
[ "${#uid}" -le 128 ] || fail bad_user "Sign in again to change your calendars."

mkdir -p "$DIR/cache"
file="$DIR/$uid.json"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# The stored settings, checked again; anything malformed is dropped.
cur=$EMPTY
if [ -s "$file" ]; then
  cur=$(jq -c '
    if type == "object" then
      {bookings: (.bookings != false),
       feeds: [(.feeds // [])[] | select(type == "object"
         and (.id | type == "string" and test("^[a-z0-9]{1,24}$"))
         and (.url | type == "string" and startswith("https://"))
         and (.name | type == "string"))
         | {id, name: .name[0:40], url, hidden: (.hidden == true)}][0:5]}
    else error end' "$file" 2>/dev/null) || cur=$EMPTY
  [ -n "$cur" ] || cur=$EMPTY
fi

answer() {
  printf '%s' "$1" | jq -c '{ok: true, bookings,
    feeds: [.feeds[] | {id, name, hidden, host: (.url | capture("^https://(?<h>[^/:]+)").h)}]}'
}

# Fetches a feed's address to $2. Fails on anything but https, an address
# inside a private network, or a reply that isn't a calendar.
fetch() {
  ip=$(curl -s -f -L --max-redirs 3 --proto =https --proto-redir =https -m 15 --max-filesize 10000000 \
    -A "calendar-feed" -o "$2" -w '%{remote_ip}' "$1" 2>/dev/null) || return 1
  case "$ip" in
    ''|10.*|127.*|0.*|169.254.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*|::*|[fF][cCdD]*|[fF][eE]80*)
      rm -f "$2"; return 1 ;;
  esac
  head -c 300 "$2" | tr -d '\r\357\273\277' | grep -m1 -v '^[[:space:]]*$' | grep -q '^BEGIN:VCALENDAR' || { rm -f "$2"; return 1; }
}

# The VEVENTs of an iCal file ($1) that may fall between two dates
# (YYYYMMDD, $2 and $3): starting, ending or recurring in that range, and
# changed occurrences of recurring ones. Lines unfolded, at most 3000 events.
near() {
  tr -d '\r' < "$1" | awk -v from="$2" -v to="$3" '
    function d8(l) { if (match(l, /:[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]/)) return substr(l, RSTART + 1, 8); return "" }
    function line(l) {
      if (l == "BEGIN:VEVENT") { inev = 1; buf = l; rr = 0; ds = ""; de = ""; rid = ""; return }
      if (!inev) return
      buf = buf "\n" l
      if (l ~ /^RRULE[:;]/) {
        rr = 1
        if (match(l, /UNTIL=[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]/) && substr(l, RSTART + 6, 8) < from) rr = 0
      } else if (l ~ /^DTSTART[:;]/) ds = d8(l)
      else if (l ~ /^DTEND[:;]/) de = d8(l)
      else if (l ~ /^RECURRENCE-ID[:;]/) rid = d8(l)
      else if (l == "END:VEVENT") {
        inev = 0
        keep = rr || (ds != "" && ds <= to && (ds >= from || (de != "" && de >= from))) || (rid != "" && rid >= from && rid <= to)
        if (keep && n < 3000) { print buf; n++ }
      }
    }
    /^[ \t]/ { cur = cur substr($0, 2); next }
    { if (NR > 1) line(cur); cur = $0 }
    END { if (NR) line(cur) }'
}

if [ "${REQUEST_METHOD:-GET}" = GET ]; then
  from=""; to=""; age=10
  for kv in $(printf '%s' "${QUERY_STRING:-}" | tr '&' ' '); do
    case "$kv" in from=*) from=${kv#from=} ;; to=*) to=${kv#to=} ;; refresh=1) age=1 ;; esac
  done
  [ -n "$from$to" ] || reply "$(answer "$cur")"
  from=$(printf '%s' "$from" | sed 's/%3[aA]/:/g')
  to=$(printf '%s' "$to" | sed 's/%3[aA]/:/g')
  iso='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
  printf '%s' "$from" | grep -Eq "$iso" && printf '%s' "$to" | grep -Eq "$iso" || fail bad_request "Give from and to as ISO times."
  range=$(jq -rn --arg f "$from" --arg t "$to" '[$f, $t] | map(sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) as [$a, $b]
    | if $b > $a and $b - $a <= 1296000 then "\($a - 86400 | strftime("%Y%m%d")) \($b + 86400 | strftime("%Y%m%d"))" else "" end')
  [ -n "$range" ] || fail bad_request "Ask for up to 15 days."
  d1=${range% *}; d2=${range#* }

  printf '[]' > "$TMP/feeds.json"
  for id in $(printf '%s' "$cur" | jq -r '.feeds[] | select(.hidden | not) | .id'); do
    url=$(printf '%s' "$cur" | jq -r --arg id "$id" '.feeds[] | select(.id == $id) | .url')
    cache="$DIR/cache/$uid-$id.ics"
    if [ ! -s "$cache" ] || [ -n "$(find "$cache" -mmin +"$age" 2>/dev/null)" ]; then
      fetch "$url" "$TMP/new.ics" && mv -f "$TMP/new.ics" "$cache" || touch "$cache"
    fi
    if [ -s "$cache" ]; then
      near "$cache" "$d1" "$d2" | head -c 2000000 > "$TMP/near.ics"
      jq -c --arg id "$id" --rawfile ics "$TMP/near.ics" '. + [{id: $id, ics: $ics}]' "$TMP/feeds.json" > "$TMP/f2" && mv "$TMP/f2" "$TMP/feeds.json"
    else
      jq -c --arg id "$id" '. + [{id: $id, error: "unavailable"}]' "$TMP/feeds.json" > "$TMP/f2" && mv "$TMP/f2" "$TMP/feeds.json"
    fi
  done
  reply "$(answer "$cur" | jq -c --slurpfile ev "$TMP/feeds.json" '
    ($ev[0] | map({(.id): .}) | add // {}) as $by | .feeds |= map(. + ($by[.id] // {} | del(.id)))')"
fi

[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Send JSON." ;; esac
[ "$len" -le "$MAX_BODY" ] || fail too_big "Too much data."
head -c "$len" > "$TMP/req"
jq -e 'type == "object"' "$TMP/req" >/dev/null 2>&1 || fail bad_request "Send JSON."
action=$(jq -r '.action // "" | tostring' "$TMP/req")
id=$(jq -r '.id // "" | tostring' "$TMP/req")

# One change at a time per person.
i=0
until mkdir "$file.lock" 2>/dev/null; do
  i=$((i + 1)); [ "$i" -lt 50 ] || fail busy "Try again in a moment."; sleep 0.1
done
trap 'rmdir "$file.lock" 2>/dev/null || true; rm -rf "$TMP"' EXIT

has() { printf '%s' "$cur" | jq -e --arg id "$id" 'any(.feeds[]; .id == $id)' >/dev/null; }

case "$action" in
  add)
    name=$(jq -r '.name // "" | tostring | gsub("^\\s+|\\s+$"; "")' "$TMP/req")
    url=$(jq -r '.url // "" | tostring | gsub("^\\s+|\\s+$"; "") | sub("^webcals?://"; "https://")' "$TMP/req")
    [ "${#name}" -ge 1 ] && [ "${#name}" -le 40 ] || fail bad_name "Give it a name of up to 40 characters."
    [ "${#url}" -le 1000 ] && printf '%s' "$url" | grep -Eq '^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(:[0-9]{1,5})?(/[^[:space:]"<>]*)?$' \
      || fail bad_url "Paste the calendar's full address, starting with https:// or webcal://"
    [ "$(printf '%s' "$cur" | jq '.feeds | length')" -lt "$MAX_FEEDS" ] || fail too_many "You can add up to $MAX_FEEDS calendars."
    printf '%s' "$cur" | jq -e --arg u "$url" 'any(.feeds[]; .url == $u)' >/dev/null && fail duplicate "That calendar is already added."
    fetch "$url" "$TMP/new.ics" || fail bad_feed "That address didn't return a calendar. Copy the secret iCal address again and paste it here."
    id=$(printf '%s%s%s' "$uid" "$url" "$(date +%s)" | md5sum | cut -c1-12)
    mv -f "$TMP/new.ics" "$DIR/cache/$uid-$id.ics"
    cur=$(printf '%s' "$cur" | jq -c --arg id "$id" --arg n "$name" --arg u "$url" '.feeds += [{id: $id, name: $n, url: $u, hidden: false}]')
    ;;
  hide)
    has || fail not_found "That calendar isn't there any more."
    hidden=$(jq -r 'if .hidden == true then "true" else "false" end' "$TMP/req")
    cur=$(printf '%s' "$cur" | jq -c --arg id "$id" --argjson h "$hidden" '.feeds |= map(if .id == $id then .hidden = $h else . end)')
    ;;
  remove)
    has || fail not_found "That calendar isn't there any more."
    cur=$(printf '%s' "$cur" | jq -c --arg id "$id" '.feeds |= map(select(.id != $id))')
    rm -f "$DIR/cache/$uid-$id.ics"
    ;;
  bookings)
    shown=$(jq -r 'if .shown == false then "false" else "true" end' "$TMP/req")
    cur=$(printf '%s' "$cur" | jq -c --argjson s "$shown" '.bookings = $s')
    ;;
  *) fail bad_request "Send JSON." ;;
esac

( umask 077; printf '%s\n' "$cur" > "$TMP/new.json" )
mv -f "$TMP/new.json" "$file"
reply "$(answer "$cur")"
