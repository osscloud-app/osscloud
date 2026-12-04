#!/bin/sh
# Appearance for an app's own host: the Auto, Light or Dark of whoever is
# signed in to the app. CGI, run by busybox httpd in the launcher-photos
# container. Caddy sends GET /.oss-brand/appearance on the app's host here as
# /cgi-bin/appearance-app/<app> (caddy/Caddyfile `(look_ask)`); look.js asks
# it where the oss_appearance cookie isn't set.
#
#   GET -> {ok: true, mode, at}, or {ok: false} when there is none
#
# Asks the app who is signed in, sending only the app's own session cookie
# from the request, then reads that email's choice from APPEARANCE_DIR
# (by-email/<email> holds the uid, <uid>.json the choice; appearance.cgi).
#
# Only Caddy may call it (X-Launcher-Key).
set -eu
set -f

DIR=${APPEARANCE_DIR:-/data/appearance}

reply() {
  printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"
  exit 0
}
none() { reply '{"ok":false}'; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || none
[ "${REQUEST_METHOD:-GET}" = GET ] || none

# Per app: its "who am I" URL, its session cookie names, the email's place in
# the answer (Status: the signed-in user in its admin page data).
case "${PATH_INFO#/}" in
  helpdesk)
    url="${APPEARANCE_HELPDESK_URL:-http://helpdesk:9000}/api/v1/agents/me"
    names='libredesk_session'; email='.data.email' ;;
  sign)
    url="${APPEARANCE_SIGN_URL:-http://documenso:3000}/api/auth/session"
    names='__Secure-sessionId sessionId'; email='.user.email' ;;
  status)
    url="${APPEARANCE_STATUS_URL:-http://status:3000}/manage/app/incidents/__data.json"
    names='kener-user'
    email='[.nodes[]? | select(.type? == "data") | .data as $d | $d[] | objects
      | select(has("email") and has("is_active")) | $d[.email]] | first' ;;
  *) none ;;
esac

# Those cookies from the request, with plain values only.
pick() {
  while IFS= read -r c; do
    n=${c%%=*}; v=${c#*=}
    for want in $names; do
      [ "$n" = "$want" ] || continue
      case "$v" in ''|*[!A-Za-z0-9._~%+/=:-]*) continue ;; esac
      printf '%s=%s; ' "$n" "$v"
    done
  done
}
jar=$({ printf '%s' "${HTTP_COOKIE:-}"; echo; } | tr ';' '\n' | sed 's/^ *//' | pick)
[ -n "$jar" ] && [ "${#jar}" -le 4096 ] || none

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
( umask 077; printf 'Cookie: %s\nAccept: application/json\n' "${jar%; }" > "$TMP/h" )
curl -sf -m 5 -H @"$TMP/h" "$url" > "$TMP/me" 2>/dev/null || none

who=$(jq -r "($email) // empty | strings" "$TMP/me" 2>/dev/null | head -n 1 | tr 'A-Z' 'a-z')
case "$who" in ''|.*|*[!a-z0-9@._+-]*|*@*@*) none ;; *@?*) ;; *) none ;; esac
[ "${#who}" -le 254 ] || none

uid=$(head -n 1 "$DIR/by-email/$who" 2>/dev/null || true)
case "$uid" in ''|*[!A-Za-z0-9]*) none ;; esac
[ -s "$DIR/$uid.json" ] || none

mode=$(jq -r '.mode // empty' "$DIR/$uid.json" 2>/dev/null || true)
at=$(jq -r '.at // empty' "$DIR/$uid.json" 2>/dev/null || true)
case "$mode" in auto|light|dark) ;; *) none ;; esac
case "$at" in ''|*[!0-9]*) none ;; esac
reply "$(jq -cn --arg m "$mode" --argjson at "$at" '{ok: true, mode: $m, at: $at}')"
