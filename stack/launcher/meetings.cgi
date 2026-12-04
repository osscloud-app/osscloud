#!/bin/sh
# The signed-in person's own Booking meetings for the home page calendar
# (CGI, run by busybox httpd in the launcher-photos container).
#
#   GET /meetings?from=<ISO time>&to=<ISO time>   (at most 15 days apart)
#     -> {ok, items: [{uid, title, start, end, where, join, guest}]}
#
# Only Caddy may call this: it sends X-Launcher-Key and the X-Authentik-*
# identity headers after forward-auth. The person is the host email from
# those headers. Reads through n8n's "Assistant · Bookings" workflow.
set -eu
set -f

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }
none() { reply '{"ok":true,"items":[]}'; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."
[ "${REQUEST_METHOD:-GET}" = GET ] || fail bad_method "Not supported."

# Needs Booking, n8n and the assistant's bookings workflow.
for p in booking flows assistant; do
  case ",${COMPOSE_PROFILES:-}," in *,"$p",*) ;; *) none ;; esac
done
[ -n "${MCP_N8N_SECRET:-}" ] || none

email=$(printf '%s' "${HTTP_X_AUTHENTIK_EMAIL:-}" | tr 'A-Z' 'a-z')
case "$email" in *@*.*) ;; *) none ;; esac

from=""; to=""
for kv in $(printf '%s' "${QUERY_STRING:-}" | tr '&' ' '); do
  case "$kv" in from=*) from=${kv#from=} ;; to=*) to=${kv#to=} ;; esac
done
from=$(printf '%s' "$from" | sed 's/%3[aA]/:/g')
to=$(printf '%s' "$to" | sed 's/%3[aA]/:/g')
iso='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$'
printf '%s' "$from" | grep -Eq "$iso" && printf '%s' "$to" | grep -Eq "$iso" || fail bad_request "Give from and to as ISO times."
span=$(jq -n --arg f "$from" --arg t "$to" '[$f, $t] | map(sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) | .[1] - .[0]')
[ "$span" -gt 0 ] && [ "$span" -le 1296000 ] || fail bad_request "Ask for up to 15 days."

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# The secret goes to curl in a header file, never on its command line.
( umask 077; printf 'X-Assistant-Secret: %s\nContent-Type: application/json\n' "$MCP_N8N_SECRET" > "$TMP/wh" )
jq -cn --arg f "$from" --arg t "$to" --arg e "$email" '{op: "agenda", from: $f, to: $t, host_email: $e}' > "$TMP/req"
curl -s -f -m 10 -H @"$TMP/wh" --data-binary @"$TMP/req" "${MEETINGS_URL:-http://n8n:5678/webhook/assistant-bookings}" > "$TMP/out" 2>/dev/null \
  || fail unavailable "Meetings can't be read right now."

# n8n answers one object for one row, an array for several, {} for none.
# where: a short place name; join: an https link to the call, if any.
out=$(jq -c '
  def place:
    (. // "") as $l
    | if $l == "" then null
      elif ($l | test("^integrations:zoom")) then "Zoom"
      elif ($l | test("^integrations:google")) then "Google Meet"
      elif ($l | test("^integrations:(office365|msteams)")) then "Teams"
      elif ($l | test("^integrations:daily")) then "Video call"
      elif ($l | test("^integrations:")) then "Video call"
      elif ($l | test("^https?://([^/]*\\.)?zoom\\.us")) then "Zoom"
      elif ($l | test("^https?://meet\\.google\\.com")) then "Google Meet"
      elif ($l | test("^https?://teams\\.(microsoft|live)\\.com")) then "Teams"
      elif ($l | test("^https?://")) then "Video call"
      elif ($l | test("^\\+?[0-9 ().-]{7,}$")) then "Phone"
      else $l[0:60] end;
  def https: if type == "string" and test("^https://[^\\s\"<>]+$") then .[0:500] else null end;
  (if type == "array" then . else [.] end)
  | map(select(type == "object" and (.uid | type) == "string"))
  | {ok: true, items: map({
      uid: .uid[0:64],
      title: ((.title // "Meeting") | tostring)[0:120],
      start: .startTime, end: .endTime,
      where: (.location | place),
      join: ((.video_url | https) // (.location | https)),
      guest: (if (.guest | type) == "string" then .guest[0:80] else null end)
    })}' "$TMP/out" 2>/dev/null) || fail unavailable "Meetings can't be read right now."
reply "$out"
