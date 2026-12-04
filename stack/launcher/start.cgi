#!/bin/sh
# Where the launcher should open an app the first time, for the signed-in
# person. CGI, run by busybox httpd in launcher-photos.
#
#   GET /start  -> {ok, links: {"crm": "https://crm.../invite/...", ...}}
#
# While someone's invitation to an app is open (the CRM, Booking), its
# joining link is kept on them in Authentik (attributes.provisioning.<app>
# .link, written by n8n). The launcher opens that link instead of the app's
# home page, so they join by clicking the app: no email or copied link.
# Once they've joined, the next sync drops the link and the tile opens the
# app as usual.
#
# Only Caddy may call it (X-Launcher-Key); the person is the one forward-auth
# signed in (X-Authentik-Username), and only their own links come back.
set -eu
set -f

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || reply '{"ok": false, "links": {}}'
me=${HTTP_X_AUTHENTIK_USERNAME:-}
[ -n "$me" ] && [ -n "${PEOPLE_AK_TOKEN:-}" ] || reply '{"ok": true, "links": {}}'

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
umask 077
printf 'Authorization: Bearer %s\nHost: %s\nX-Forwarded-Proto: https\nAccept: application/json\n' "$PEOPLE_AK_TOKEN" "${AUTH_HOST:-}" > "$TMP/h"
q=$(printf '%s' "$me" | jq -sRr @uri)
st=$(curl -s -m 10 -H @"$TMP/h" -o "$TMP/body" -w '%{http_code}' "http://authentik-server:9000/api/v3/core/users/?username=$q" || echo 000)
case "$st" in 2??) ;; *) reply '{"ok": false, "links": {}}' ;; esac
reply "$(jq -c --arg me "$me" '
  {ok: true,
   links: ([.results[] | select(.username == $me)][0].attributes.provisioning // {}
           # (else the link inside the note)
           | map_values(.link //= ((.note // "") | (capture("(?<u>https://[^ <>]+)") // {}) | .u))
           | with_entries(select(.value.status == "invited" and ((.value.link // "") | startswith("https://"))))
           | map_values(.link))}' "$TMP/body")"
