#!/bin/sh
# Photo of the day for the launcher home page.
#
# Once a month this fetches a fresh set of landscape photos from Unsplash for
# each photo theme and writes /data/photos.json, which Caddy serves to the
# launcher. Each person picks a theme on the home page; the launcher shows
# that theme's photo of the day (the same for everyone on that theme) and
# loads the image through Caddy's /unsplash/ route (browsers never contact
# Unsplash).
#
# Themes come from UNSPLASH_THEMES: "Label=search terms" pairs separated by
# ";" (a label alone searches for itself). Keep it to about 6: the free
# Unsplash key allows 50 requests an hour.
#
# Requests: one list per theme a month, plus one "download" ping per theme a
# day for the photo actually shown.
#
# Needs the workspace's own free Unsplash API key (UNSPLASH_ACCESS_KEY, set
# with scripts/set-unsplash.sh; docs/OWN-ACCOUNTS.md). Without one it
# writes an empty list and the home page shows its built-in illustration
# (launcher/backdrops/dusk.svg); photos fetched earlier are dropped. A
# different key fetches a fresh set.
set -eu
set -f   # theme labels may contain * or ?

OUT=/data/photos.json     # served to browsers (no download links)
STATE=/data/state.json    # full data, server only
PINGED=/data/pinged-day
APP="${UNSPLASH_APP_NAME:-company_launcher}"
COUNT=30
API=https://api.unsplash.com
DEFAULT_THEMES="Nature=nature;Mountains=mountain landscape;Ocean=ocean coast;Forest=forest;City lights=city skyline night;Minimal=minimal abstract"
THEMES="${UNSPLASH_THEMES:-$DEFAULT_THEMES}"
# Which key fetched the saved set (a hash, never the key itself).
KEY_ID=$(printf '%s' "${UNSPLASH_ACCESS_KEY:-}" | sha256sum | cut -c1-12)

month() { date +%Y-%m; }   # TZ comes from the container environment
# Days since 1970 for today's local date; the launcher computes the same number.
today() { echo $(( $(date -u -d "$(date +%Y-%m-%d)" +%s) / 86400 )); }
slug() { printf '%s' "$1" | tr 'A-Z' 'a-z' | tr -cs 'a-z0-9' '-' | sed 's/^-*//; s/-*$//'; }
trim() { printf '%s' "$1" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }

# $1 id, $2 label, $3 query. Prints the theme as JSON; fails on any error.
fetch_theme() {
  raw=$(mktemp)
  if ! curl -fsS --max-time 30 -G "$API/photos/random" \
      -H "Authorization: Client-ID $UNSPLASH_ACCESS_KEY" -H "Accept-Version: v1" \
      --data-urlencode "query=$3" -d count=$COUNT -d orientation=landscape -d content_filter=high \
      -o "$raw"; then
    rm -f "$raw"; return 1
  fi
  # Keeps only what the launcher needs. Image URLs become /unsplash/<path>
  # (loaded through Caddy); links to Unsplash carry referral tags.
  jq --arg id "$1" --arg label "$2" --arg q "$3" --arg app "$APP" '
    {id: $id, label: $label, query: $q,
     photos: [ .[] | select(.urls.raw | startswith("https://images.unsplash.com/photo-")) | {
       id, color,
       alt: (.alt_description // ""),
       src: ("/unsplash/" + (.urls.raw | ltrimstr("https://images.unsplash.com/")) + "&w=2400&q=80&fm=jpg&fit=max"),
       author: .user.name,
       authorUrl: (.user.links.html + "?utm_source=" + $app + "&utm_medium=referral"),
       photoUrl: (.links.html + "?utm_source=" + $app + "&utm_medium=referral"),
       download: .links.download_location
     } ] }' "$raw"
  rm -f "$raw"
}

refresh() {
  if [ -z "${UNSPLASH_ACCESS_KEY:-}" ]; then
    printf '{"month":null,"source":"none","themes":[]}\n' > "$OUT"
    rm -f "$STATE" "$PINGED"
    echo "photos: UNSPLASH_ACCESS_KEY is not set; the home page shows its built-in illustration"
    return 0
  fi
  work=$(mktemp -d)
  printf '%s\n' "$THEMES" | tr ';' '\n' | {
    i=0
    while IFS= read -r entry; do
      entry=$(trim "$entry")
      [ -n "$entry" ] || continue
      case "$entry" in *=*) label=$(trim "${entry%%=*}"); query=$(trim "${entry#*=}") ;; *) label=$entry; query=$entry ;; esac
      id=$(slug "$label")
      [ -n "$id" ] || continue
      i=$((i + 1))
      file="$work/$(printf %02d "$i").json"
      if fetch_theme "$id" "$label" "$query" > "$file" && [ "$(jq '.photos | length' "$file")" -gt 0 ]; then
        echo "photos: $label: $(jq '.photos | length' "$file") photos"
      else
        # Keeps last month's photos for this theme (only if the same key
        # fetched them).
        jq --arg id "$id" --arg k "$KEY_ID" 'select((.key // $k) == $k) | .themes[]? | select(.id == $id)' "$STATE" > "$file" 2>/dev/null || true
        [ -s "$file" ] || rm -f "$file"
        echo "photos: $label: fetch failed; keeping its previous photos if any"
      fi
    done
  }
  set +f
  files=$(ls "$work"/*.json 2>/dev/null || true)
  set -f
  if [ -z "$files" ]; then rm -rf "$work"; echo "photos: no theme returned photos; keeping the old set"; return 1; fi
  # shellcheck disable=SC2086
  jq -s --arg month "$(month)" --arg k "$KEY_ID" '{month: $month, key: $k, source: "unsplash", themes: .}' $files > "$STATE.new"
  mv "$STATE.new" "$STATE"
  jq 'del(.themes[].photos[].download)' "$STATE" > "$OUT.new" && mv "$OUT.new" "$OUT"
  rm -rf "$work" "$PINGED"
  echo "photos: saved $(jq '.themes | length' "$STATE") themes for $(month)"
}

# Register today's photo for each theme with Unsplash, once a day.
ping_today() {
  [ -n "${UNSPLASH_ACCESS_KEY:-}" ] && [ -f "$STATE" ] || return 0
  d=$(today)
  [ "$(cat "$PINGED" 2>/dev/null || true)" = "$d" ] && return 0
  jq -r --argjson d "$d" '.themes[] | select((.photos | length) > 0) | .photos[$d % (.photos | length)].download' "$STATE" |
    while read -r u; do
      curl -fsS --max-time 15 -o /dev/null -H "Authorization: Client-ID $UNSPLASH_ACCESS_KEY" "$u" || true
    done
  echo "$d" > "$PINGED"
}

# Check hourly: refresh when the saved set isn't this month's or this key's,
# ping once a day.
while :; do
  have=$(jq -r '(.month // "") + " " + (.key // "")' "$STATE" 2>/dev/null || true)
  if [ -z "${UNSPLASH_ACCESS_KEY:-}" ] || [ "$have" != "$(month) $KEY_ID" ]; then
    refresh || echo "photos: refresh failed; retrying in an hour"
  fi
  ping_today || true
  sleep 3600
done
