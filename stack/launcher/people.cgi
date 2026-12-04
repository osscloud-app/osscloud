#!/bin/sh
# People page (launcher, workspace admins only): add people, choose their apps,
# deactivate and reactivate them, send a link to set their password.
# CGI, run by busybox httpd in the launcher-photos container.
#
#   GET  /people  -> {ok, me, mail, apps: [{app, label, note}], people: [...]}
#   POST /people  {"action": "create", "name", "email", "admin": bool,
#                  "apps": {"chat": "member" | "admin", ...}, "link": "email" | "show" | "none"}
#   POST /people  {"action": "update", "pk", "name"?, "admin": bool, "apps": {...}}
#   POST /people  {"action": "deactivate" | "reactivate", "pk"}
#   POST /people  {"action": "link", "pk", "how": "email" | "show"}
#
# Only Caddy may call it: it sends X-Launcher-Key and sets the X-Authentik-*
# identity headers after forward-auth (any a browser sends are stripped).
# Talks to Authentik as svc-people (PEOPLE_AK_TOKEN). On top of what that
# account may do, this script only ever changes a person's name, whether
# they're active, and their app-* and admins memberships. It never touches
# the platform admin, service accounts or superusers, never lets an admin
# lock themselves out, and never deletes anyone. n8n then makes every
# app match (stack/n8n/).
set -eu
set -f

AK=http://authentik-server:9000/api/v3
ADMIN_GROUPS='admins|authentik Admins'
APP_ORDER='crm chat helpdesk booking sign invoice pm marketing social tables links vault notetaker phone status assistant'

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

is_admin=false
# Split the groups on "|" with filename expansion off, so a group name can
# never expand to file names.
old_ifs=$IFS; IFS='|'; set -f  # nosemgrep: bash.lang.security.ifs-tampering.ifs-tampering -- deliberate split on |, restored after; globbing off
for g in ${HTTP_X_AUTHENTIK_GROUPS:-}; do
  for a in $ADMIN_GROUPS; do [ "$g" = "$a" ] && is_admin=true; done
done
set +f; IFS=$old_ifs  # nosemgrep: bash.lang.security.ifs-tampering.ifs-tampering -- deliberate split on |, restored after; globbing off
[ "$is_admin" = true ] || fail forbidden "Only workspace admins can manage people."
[ -n "${PEOPLE_AK_TOKEN:-}" ] || fail not_set_up "People management isn't set up in this workspace yet (scripts/setup-provisioning.sh)."
ME=${HTTP_X_AUTHENTIK_USERNAME:-}

TMP=$(mktemp -d)
# Anything unexpected (set -e) still answers with JSON, not an empty page.
trap 'rc=$?; rm -rf "$TMP"; [ $rc = 0 ] || printf "Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n" "{\"ok\": false, \"error\": \"internal\", \"message\": \"Something went wrong. Try again.\"}"' EXIT
# The token goes to curl in a header file, never on its command line.
umask 077
printf 'Authorization: Bearer %s\nHost: %s\nX-Forwarded-Proto: https\nAccept: application/json\n' "$PEOPLE_AK_TOKEN" "${AUTH_HOST:-}" > "$TMP/h"

# ak METHOD PATH [JSON] -> body in $TMP/body, prints the HTTP status.
ak() {
  if [ $# -ge 3 ]; then
    printf '%s' "$3" | curl -s -m 20 -X "$1" -H @"$TMP/h" -H 'Content-Type: application/json' \
      --data-binary @- -o "$TMP/body" -w '%{http_code}' "$AK$2" || echo 000
  else
    curl -s -m 20 -X "$1" -H @"$TMP/h" -o "$TMP/body" -w '%{http_code}' "$AK$2" || echo 000
  fi
}
ok_or_fail() {   # status what
  case "$1" in 2??) ;; *)
    msg=$(jq -r '[.. | strings] | first // empty' "$TMP/body" 2>/dev/null | head -c 200)
    fail authentik "$2 failed (${1}${msg:+: $msg})." ;;
  esac
}

# (Functions that can fail run in this shell, never inside $(...), so a
# failure's reply reaches the browser and stops the script.)

# Every page of a list endpoint, as one JSON array, into a file.
all() {   # path label outfile
  page=1
  : > "$TMP/pages"
  while :; do
    st=$(ak GET "$1&page=$page&page_size=100"); ok_or_fail "$st" "Reading $2"
    jq -c '.results' "$TMP/body" >> "$TMP/pages"
    next=$(jq -r '.pagination.next // 0' "$TMP/body")
    [ "$next" != 0 ] && [ "$page" -lt 50 ] || break
    page=$next
  done
  jq -cs 'add // []' "$TMP/pages" > "$3"
}

# Apps switched on in this workspace, with their two groups (from the
# groups' `provision` attributes, stack-provisioning.yaml).
registry() {   # -> $TMP/reg
  all "/core/groups/?search=app-&include_users=false" "app groups" "$TMP/groups"
  jq -c --arg on ",${COMPOSE_PROFILES:-},${NOTETAKER_ON:+notetaker,}${NOTETAKER_ON:+${PHONE_ON:+phone,}}" --arg order "$APP_ORDER" '
    [ .[] | select(.name | startswith("app-")) | select(.attributes.provision != null)
      | {app: .attributes.provision.app, label: .attributes.provision.label, role: .attributes.provision.role,
         note: .attributes.provision.note, pk, name} ]
    | group_by(.app)
    | map({app: .[0].app, label: .[0].label, note: (map(.note // empty) | first),
           member: (map(select(.role != "admin")) | first),
           admin: (map(select(.role == "admin")) | first)})
    | map(select(.app as $a | $on | contains("," + $a + ",")))
    | sort_by(.app as $a | ($order | split(" ") | index($a)) // 99)' "$TMP/groups" > "$TMP/reg"
}
admins_pk() {   # -> $ADM
  st=$(ak GET "/core/groups/?name=admins&include_users=false"); ok_or_fail "$st" "Reading the admins group"
  ADM=$(jq -r '.results[0].pk // empty' "$TMP/body")
  [ -n "$ADM" ] || fail not_set_up "The admins group is missing."
}

# A person this page may change: a normal user, not the platform admin.
target() {
  case "$1" in ''|*[!0-9]*) fail bad_request "Bad request." ;; esac
  st=$(ak GET "/core/users/$1/?include_groups=true"); ok_or_fail "$st" "Reading that person"
  cp "$TMP/body" "$TMP/user"
  jq -e '.type == "internal" and (.is_superuser | not) and .username != "akadmin"
         and ([.groups_obj[]?.name] | index("authentik Admins") | not)' "$TMP/user" >/dev/null \
    || fail forbidden "That account is managed by the platform, not here."
}

# Group list for a person: their other groups, plus the app and admin groups
# chosen in the request.
groups_for() {   # request-json registry-json current-groups-json admins-pk
  jq -cn --argjson req "$1" --argjson reg "$2" --argjson cur "$3" --arg adm "$4" '
    ($reg | map(.member.pk, .admin.pk) | map(select(. != null))) as $managed
    | ($cur | map(select(. as $g | ($managed | index($g) | not) and $g != $adm))) as $kept
    | ($reg | map(. as $a | ($req.apps[$a.app] // "") as $r
        | if $r == "admin" then $a.admin.pk elif $r == "member" then $a.member.pk else empty end)
        | map(select(. != null))) as $apps
    | $kept + $apps + (if $req.admin == true then [$adm] else [] end) | unique'
}

send_link() {   # pk how [soft] -> $LINKRES: {"sent": true} or {"link": "..."}
  # soft: a failure becomes {"linkError": "..."} instead of failing the request
  # (used right after adding someone, who exists by then either way).
  if [ "${3:-}" = soft ]; then ok_or_fail() { case "$1" in 2??) ;; *)
      msg=$(jq -r '[.. | strings] | first // empty' "$TMP/body" 2>/dev/null | head -c 200)
      LINKRES=$(jq -cn --arg m "$2 failed (${1}${msg:+: $msg})" '{linkError: $m}'); return 1 ;; esac; }
  fi
  if [ "$2" = email ] && [ "${MAIL_ENABLED:-}" = yes ]; then
    st=$(ak GET "/stages/email/?name=default-recovery-email"); ok_or_fail "$st" "Finding the email step" || return 0
    stage=$(jq -r '.results[0].pk // empty' "$TMP/body")
    st=$(ak POST "/core/users/$1/recovery_email/" "$(jq -cn --arg s "$stage" '{email_stage: $s, token_duration: "days=3"}')")
    ok_or_fail "$st" "Sending the email" || return 0
    LINKRES='{"sent": true}'
  else
    st=$(ak POST "/core/users/$1/recovery/" '{"token_duration": "days=3"}'); ok_or_fail "$st" "Making the link" || return 0
    LINKRES=$(jq -c '{link: .link}' "$TMP/body")
  fi
}

# --- GET: everyone, their apps and each app's status ----------------------
if [ "${REQUEST_METHOD:-GET}" = GET ]; then
  registry; reg=$(cat "$TMP/reg")
  all "/core/users/?include_groups=true&type=internal" "people" "$TMP/users"
  reply "$(jq -c --argjson reg "$reg" --arg me "$ME" --arg mail "${MAIL_ENABLED:-}" '
    {ok: true, me: $me, mail: ($mail == "yes"),
     apps: ($reg | map({app, label, note})),
     people: [ .[]
       | select((.is_superuser | not) and .username != "akadmin")
       | . as $u | [.groups_obj[]?.name] as $g
       | {pk, name, email, username, active: .is_active, last_login,
          admin: ($g | index("admins") != null),
          apps: ($reg | map(. as $a
                   | if ($a.admin and ($g | index($a.admin.name))) then {key: $a.app, value: "admin"}
                     elif ($a.member and ($g | index($a.member.name))) then {key: $a.app, value: "member"}
                     else empty end) | from_entries),
          status: (.attributes.provisioning // {}),
          self: (.username == $me)} ]
     | sort_by(((.active | not)), ((.name // .email) | ascii_downcase))}' "$TMP/users")"
fi

# --- POST ------------------------------------------------------------------
[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Bad request." ;; esac
[ "$len" -gt 0 ] && [ "$len" -le 4096 ] || fail bad_request "That's too long."
req=$(head -c "$len")
printf '%s' "$req" | jq -e 'type == "object" and ((.apps // {}) | type == "object")' >/dev/null 2>&1 || fail bad_request "Bad request."
action=$(printf '%s' "$req" | jq -r '.action // ""')
pk=$(printf '%s' "$req" | jq -r '.pk // "" | tostring')

case "$action" in
  create)
    name=$(printf '%s' "$req" | jq -r '.name // "" | gsub("^\\s+|\\s+$"; "")')
    email=$(printf '%s' "$req" | jq -r '.email // "" | ascii_downcase | gsub("^\\s+|\\s+$"; "")')
    printf '%s' "$email" | grep -Eq '^[^@[:space:]"<>]+@[^@[:space:]"<>]+\.[a-z0-9-]+$' || fail bad_request "That email address doesn't look right."
    [ -n "$name" ] && [ "${#name}" -le 100 ] || fail bad_request "Add their name (up to 100 characters)."
    st=$(ak GET "/core/users/?email=$(printf '%s' "$email" | jq -sRr @uri)"); ok_or_fail "$st" "Checking the email"
    [ "$(jq '.results | length' "$TMP/body")" = 0 ] || fail exists "Someone with that email already exists. Find them in the list."
    registry; reg=$(cat "$TMP/reg"); admins_pk
    groups=$(groups_for "$req" "$reg" '[]' "$ADM")
    body=$(jq -cn --arg n "$name" --arg e "$email" --argjson g "$groups" \
      '{username: $e, name: $n, email: $e, is_active: true, type: "internal", path: "users", groups: $g}')
    st=$(ak POST "/core/users/" "$body"); ok_or_fail "$st" "Adding $email"
    newpk=$(jq -r '.pk' "$TMP/body")
    how=$(printf '%s' "$req" | jq -r '.link // "email"')
    LINKRES='{}'
    [ "$how" = none ] || send_link "$newpk" "$how" soft
    reply "$(jq -cn --argjson pk "$newpk" --argjson l "$LINKRES" '{ok: true, pk: $pk} + $l')" ;;

  update)
    target "$pk"
    admin=$(printf '%s' "$req" | jq -r '.admin // false')
    if jq -e --arg me "$ME" '.username == $me' "$TMP/user" >/dev/null && [ "$admin" != true ]; then
      fail forbidden "You can't remove your own admin rights. Ask another admin."
    fi
    registry; reg=$(cat "$TMP/reg"); admins_pk
    cur=$(jq -c '.groups' "$TMP/user")
    groups=$(groups_for "$req" "$reg" "$cur" "$ADM")
    body=$(printf '%s' "$req" | jq -c --argjson g "$groups" '{groups: $g} + (if (.name // "" | length) > 0 and (.name | length) <= 100 then {name: .name} else {} end)')
    st=$(ak PATCH "/core/users/$pk/" "$body"); ok_or_fail "$st" "Saving"
    reply '{"ok": true}' ;;

  deactivate|reactivate)
    target "$pk"
    if [ "$action" = deactivate ] && jq -e --arg me "$ME" '.username == $me' "$TMP/user" >/dev/null; then
      fail forbidden "You can't deactivate yourself."
    fi
    active=$([ "$action" = reactivate ] && echo true || echo false)
    st=$(ak PATCH "/core/users/$pk/" "{\"is_active\": $active}"); ok_or_fail "$st" "Saving"
    reply '{"ok": true}' ;;

  link)
    target "$pk"
    jq -e '.is_active' "$TMP/user" >/dev/null || fail bad_request "Reactivate them first."
    how=$(printf '%s' "$req" | jq -r '.how // "email"')
    send_link "$pk" "$how"
    reply "$(jq -cn --argjson l "$LINKRES" '{ok: true} + $l')" ;;

  *) fail bad_request "Unknown action." ;;
esac
