#!/bin/sh
# Own photo theme for the launcher home page (CGI, run by busybox httpd in
# the launcher-photos container).
#
#   GET /photos/custom            -> this person's own theme, if they have one
#   GET /photos/custom?q=sailing  -> set their own theme to "sailing"
#
# Caddy puts the person's Authentik uid in the path (/cgi-bin/custom/<uid>)
# after forward-auth.
#
# Limits:
#   - each person can set a new own theme once per day (switching between
#     the built-in themes and their own one is free);
#   - at most UNSPLASH_SEARCHES_PER_HOUR new searches an hour for everyone
#     (default 20);
#   - the same search is fetched once a month and shared by everyone using it.
# Replies are always 200 JSON: {ok:true,...} or {ok:false,error,message}.
set -eu
set -f

DIR=/data/custom
# Sets are kept per key (a hash of it), so a new key never shows or pings
# photos another key fetched.
KEY_ID=$(printf '%s' "${UNSPLASH_ACCESS_KEY:-}" | sha256sum | cut -c1-12)
HOURLY_CAP="${UNSPLASH_SEARCHES_PER_HOUR:-20}"
APP="${UNSPLASH_APP_NAME:-company_launcher}"
API=https://api.unsplash.com
COUNT=30

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

# Only Caddy may call this (it sends X-Launcher-Key).
[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

uid=${PATH_INFO#/}
case "$uid" in ''|*[!A-Za-z0-9]*) fail bad_user "Sign in again to set your own theme." ;; esac
[ "${#uid}" -le 128 ] || fail bad_user "Sign in again to set your own theme."

month=$(date +%Y-%m)
today=$(( $(date -u -d "$(date +%Y-%m-%d)" +%s) / 86400 ))
mkdir -p "$DIR/users" "$DIR/sets" "$DIR/pinged" "$DIR/hours"
# Tidy up: last month's (or another key's) sets and old hourly counters.
find "$DIR/sets" "$DIR/pinged" -type f ! -name "$month-$KEY_ID-*" -delete 2>/dev/null || true
find "$DIR/hours" -type f -mmin +180 -delete 2>/dev/null || true
user="$DIR/users/$uid.json"

# Search terms: letters, numbers, spaces and hyphens, 2-40 characters.
q=""
for kv in $(printf '%s' "${QUERY_STRING:-}" | tr '&' ' '); do
  case "$kv" in q=*) q=${kv#q=} ;; esac
done
q=$(printf '%s' "$q" | sed 's/+/ /g; s/%20/ /g; s/%2[dD]/-/g' | tr 'A-Z' 'a-z' | tr -s ' ' | sed 's/^ //; s/ $//')

slug() { printf '%s' "$1" | tr ' ' '-'; }

# No key in this workspace: no own themes (the home page shows its
# built-in illustration).
[ -n "${UNSPLASH_ACCESS_KEY:-}" ] || fail unavailable "Photo search isn't set up in this workspace."

# Make sure this month's set for a search exists. Returns 0 ok, 1 no photos,
# 2 hourly cap reached, 4 Unsplash error.
ensure_set() {
  f="$DIR/sets/$month-$KEY_ID-$(slug "$1").json"
  [ -s "$f" ] && return 0
  hourfile="$DIR/hours/$(date +%Y%m%d%H)"
  n=$(cat "$hourfile" 2>/dev/null || echo 0)
  [ "$n" -lt "$HOURLY_CAP" ] || return 2
  echo $((n + 1)) > "$hourfile"
  raw=$(mktemp)
  code=$(curl -sS --max-time 30 -G "$API/photos/random" -o "$raw" -w '%{http_code}' \
    -H "Authorization: Client-ID $UNSPLASH_ACCESS_KEY" -H "Accept-Version: v1" \
    --data-urlencode "query=$1" -d count=$COUNT -d orientation=landscape -d content_filter=high) || code=000
  if [ "$code" = 404 ]; then rm -f "$raw"; return 1; fi
  if [ "$code" != 200 ]; then rm -f "$raw"; return 4; fi
  jq --arg app "$APP" '{photos: [ .[] | select(.urls.raw | startswith("https://images.unsplash.com/photo-")) | {
       id, color,
       alt: (.alt_description // ""),
       src: ("/unsplash/" + (.urls.raw | ltrimstr("https://images.unsplash.com/")) + "&w=2400&q=80&fm=jpg&fit=max"),
       author: .user.name,
       authorUrl: (.user.links.html + "?utm_source=" + $app + "&utm_medium=referral"),
       photoUrl: (.links.html + "?utm_source=" + $app + "&utm_medium=referral"),
       download: .links.download_location
     } ]}' "$raw" > "$f.new" 2>/dev/null || { rm -f "$raw" "$f.new"; return 4; }
  rm -f "$raw"
  if [ "$(jq '.photos | length' "$f.new")" -gt 0 ]; then mv "$f.new" "$f"; return 0; fi
  rm -f "$f.new"
  return 1
}

# Register today's photo for a search with Unsplash, once a day.
ping_today() {
  f="$DIR/sets/$month-$KEY_ID-$(slug "$1").json"
  p="$DIR/pinged/$month-$KEY_ID-$(slug "$1")"
  [ "$(cat "$p" 2>/dev/null || true)" = "$today" ] && return 0
  u=$(jq -r --argjson d "$today" '.photos[$d % (.photos | length)].download' "$f")
  curl -fsS --max-time 15 -o /dev/null -H "Authorization: Client-ID $UNSPLASH_ACCESS_KEY" "$u" || true
  echo "$today" > "$p"
}

# Answer with the person's own theme. $1 = query.
answer() {
  f="$DIR/sets/$month-$KEY_ID-$(slug "$1").json"
  ping_today "$1" || true
  changed=$(jq -r '.day // -1' "$user" 2>/dev/null || echo -1)
  can=true; [ "$changed" = "$today" ] && can=false
  reply "$(jq -c --arg q "$1" --argjson can "$can" '{ok: true, query: $q,
      label: (($q | .[0:1] | ascii_upcase) + ($q | .[1:])),
      canChange: $can,
      photos: [.photos[] | del(.download)]}' "$f")"
}

why() {
  case "$1" in
    1) fail no_photos "No photos found for \"$2\". Try other words." ;;
    2) fail busy "Lots of people are choosing themes right now. Try again in an hour." ;;
    *) fail unavailable "Photo search isn't available right now. Try again later." ;;
  esac
}

current=$(jq -r '.query // ""' "$user" 2>/dev/null || true)

if [ -z "$q" ]; then
  # Just reading: return their theme (fetching this month's set if needed).
  [ -n "$current" ] || reply '{"ok":true,"query":null,"canChange":true,"photos":[]}'
  rc=0; ensure_set "$current" || rc=$?
  [ "$rc" -eq 0 ] || why "$rc" "$current"
  answer "$current"
fi

case "$q" in *[!a-z0-9\ -]*) fail bad_query "Use letters, numbers and spaces only." ;; esac
[ "${#q}" -ge 2 ] && [ "${#q}" -le 40 ] || fail bad_query "Use 2 to 40 characters."

if [ "$q" = "$current" ]; then
  rc=0; ensure_set "$q" || rc=$?
  [ "$rc" -eq 0 ] || why "$rc" "$q"
  answer "$q"
fi

changed=$(jq -r '.day // -1' "$user" 2>/dev/null || echo -1)
[ "$changed" != "$today" ] || fail daily_limit "You've already chosen your own theme today (\"$current\"). You can pick a new one tomorrow."

rc=0; ensure_set "$q" || rc=$?
[ "$rc" -eq 0 ] || why "$rc" "$q"
# Only a search that found photos uses up today's change.
jq -cn --arg q "$q" --argjson d "$today" '{query: $q, day: $d}' > "$user.new" && mv "$user.new" "$user"
answer "$q"
