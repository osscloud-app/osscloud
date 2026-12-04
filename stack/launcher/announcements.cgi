#!/bin/sh
# Announcements on the launcher home page (CGI, run by busybox httpd in the
# launcher-photos container).
#
#   GET  /announcements                         -> {ok, canEdit, items:[...]}
#   POST /announcements  {"action":"create", "title", "body", "company"}
#   POST /announcements  {"action":"delete", "id"}
#
# Only Caddy may call this: it sends X-Launcher-Key, and it sets the
# X-Authentik-* identity headers after forward-auth (any a browser sends are
# stripped first). Posting and deleting need the admins group. POST must be
# JSON, which a cross-site form can't send.
set -eu
set -f

FILE=/data/announcements.json
LOCK=/data/announcements.lock
MAX_ITEMS=50
ADMIN_GROUPS='admins|authentik Admins'

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

# Admin if any of the person's groups (separated by "|") is an admin group.
is_admin=false
old_ifs=$IFS; IFS='|'
for g in ${HTTP_X_AUTHENTIK_GROUPS:-}; do
  for a in $ADMIN_GROUPS; do [ "$g" = "$a" ] && is_admin=true; done
done
IFS=$old_ifs

# First run: start with a welcome note.
if [ ! -s "$FILE" ]; then
  jq -cn --arg d "$(date +%Y-%m-%d)" '{items: [{id: "welcome", title: "Welcome to the new home page",
    body: "Use the pencil on Time, Weather and Quick actions to make them yours. The photo changes every day.",
    author: "Admin", date: $d, company: null}]}' > "$FILE"
fi

list() { reply "$(jq -c --argjson can "$is_admin" '{ok: true, canEdit: $can, items: .items}' "$FILE")"; }

[ "${REQUEST_METHOD:-GET}" = GET ] && list
[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
[ "$is_admin" = true ] || fail forbidden "Only admins can change announcements."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Bad request." ;; esac
[ "$len" -gt 0 ] && [ "$len" -le 4096 ] || fail bad_request "That's too long."
req=$(head -c "$len")
printf '%s' "$req" | jq -e 'type == "object"' >/dev/null 2>&1 || fail bad_request "Bad request."
action=$(printf '%s' "$req" | jq -r '.action // ""')

# One writer at a time.
i=0
until mkdir "$LOCK" 2>/dev/null; do
  i=$((i + 1)); [ "$i" -lt 50 ] || fail busy "Try again in a moment."; sleep 0.1
done
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

case "$action" in
  create)
    author=${HTTP_X_AUTHENTIK_NAME:-${HTTP_X_AUTHENTIK_USERNAME:-Admin}}
    id="$(date +%s)-$$"
    new=$(printf '%s' "$req" | jq -c --arg id "$id" --arg author "$author" --arg d "$(date +%Y-%m-%d)" '
      {id: $id,
       title: ((.title // "") | tostring | gsub("^\\s+|\\s+$"; "")),
       body: ((.body // "") | tostring | gsub("^\\s+|\\s+$"; "")),
       company: (if (.company | type) == "string" and (.company | test("^[a-z0-9-]{1,32}$")) then .company else null end),
       author: $author, date: $d}')
    t=$(printf '%s' "$new" | jq -r '.title | length')
    b=$(printf '%s' "$new" | jq -r '.body | length')
    [ "$t" -ge 1 ] && [ "$t" -le 80 ] || fail bad_title "Give it a title of up to 80 characters."
    [ "$b" -le 500 ] || fail bad_body "Keep the message to 500 characters."
    jq --argjson n "$new" --argjson max "$MAX_ITEMS" '.items = ([$n] + .items)[0:$max]' "$FILE" > "$FILE.new" && mv "$FILE.new" "$FILE"
    ;;
  delete)
    id=$(printf '%s' "$req" | jq -r '.id // ""')
    [ -n "$id" ] || fail bad_request "Which announcement?"
    jq --arg id "$id" '.items |= map(select(.id != $id))' "$FILE" > "$FILE.new" && mv "$FILE.new" "$FILE"
    ;;
  *) fail bad_request "Unknown action." ;;
esac
list
