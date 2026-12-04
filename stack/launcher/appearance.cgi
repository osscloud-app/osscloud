#!/bin/sh
# Appearance: each person's Auto, Light or Dark, chosen once
# in the launcher's person menu (also in the hub) and followed by every app.
# CGI, run by busybox httpd in the launcher-photos container.
#
#   GET  /appearance                     -> {ok, mode, at, device, applied}
#   POST /appearance {"mode": "auto", "device": "dark"} -> {ok, mode, at, device}
#   POST /appearance {"device": "light"} -> the same, with only the device
#
# mode is auto, light or dark; at is when it was last chosen (seconds since
# 1970). device is the light or dark the launcher's device shows now: with
# Auto, the apps that keep one theme per account (Chat, Invoices, Email
# marketing) follow it, so they follow the device the person is using. The
# launcher sends it when it loads and when the device switches; that changes
# no `at` and asks n8n about those three apps only. Caddy puts the person's Authentik uid in the path
# (/cgi-bin/appearance/<uid>) after forward-auth, so nobody can read or set
# someone else's. Kept in APPEARANCE_DIR (launcher_data/appearance/<uid>.json).
# by-email/<email> holds the uid of the person with that email (from
# X-Authentik-Email), for appearance-app.cgi.
#
# Both answers set the cookie oss_appearance=<mode>.<at> on the workspace's
# domain (DOMAIN). It's how the front door's look.js and the launcher's pages know the
# choice before they paint, framed or in an app's own tab. It isn't HttpOnly:
# scripts read it. It carries a theme and a time, nothing else.
#
# After a change it asks n8n's "Appearance · apply" (stack/n8n/provisioning/
# appearance.js) to set the apps that keep a theme on their server, in the
# background, so the menu answers at once. The answer (one status per app) is
# kept in <uid>.applied.json, which Caddy doesn't serve; GET returns it. No
# n8n ("flows" profile off): only the apps the browser can set follow.
#
# Only Caddy may call it (X-Launcher-Key).
set -eu
set -f

DIR=${APPEARANCE_DIR:-/data/appearance}
MAX_BODY=200

reply() {
  printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n'
  [ -z "${cookie:-}" ] || printf 'Set-Cookie: %s\r\n' "$cookie"
  printf '\r\n%s\n' "$1"
  exit 0
}
fail() { cookie=''; reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

uid=${PATH_INFO#/}
case "$uid" in ''|*[!A-Za-z0-9]*) fail bad_user "Sign in again to change the appearance." ;; esac
[ "${#uid}" -le 128 ] || fail bad_user "Sign in again to change the appearance."

mkdir -p "$DIR"
file="$DIR/$uid.json"

# Writes by-email/<email> = uid, for a plain email only.
remember_email() {
  e=$(printf '%s' "${HTTP_X_AUTHENTIK_EMAIL:-}" | tr 'A-Z' 'a-z')
  case "$e" in ''|.*|*[!a-z0-9@._+-]*|*@*@*) return 0 ;; *@?*) ;; *) return 0 ;; esac
  [ "${#e}" -le 254 ] || return 0
  mkdir -p "$DIR/by-email"
  [ "$(cat "$DIR/by-email/$e" 2>/dev/null || true)" != "$uid" ] || return 0
  printf '%s\n' "$uid" > "$DIR/by-email/.$e.$$" && mv -f "$DIR/by-email/.$e.$$" "$DIR/by-email/$e"
}
remember_email || true

# The stored choice, checked again on the way out.
mode=auto; at=0; device=""
if [ -s "$file" ]; then
  m=$(jq -r '.mode // empty' "$file" 2>/dev/null || true)
  a=$(jq -r '.at // empty' "$file" 2>/dev/null || true)
  d=$(jq -r '.device // empty' "$file" 2>/dev/null || true)
  case "$m" in auto|light|dark) mode=$m ;; esac
  case "$a" in ''|*[!0-9]*) ;; *) at=$a ;; esac
  case "$d" in light|dark) device=$d ;; esac
fi
answer() { jq -cn --arg m "$mode" --argjson at "$at" --arg d "$device" '{ok: true, mode: $m, at: $at, device: (if $d == "" then null else $d end)}'; }

# The cookie, on the workspace's domain so every app host gets it. DOMAIN is
# checked to be a plain host name before it goes into a header.
set_cookie() {
  cookie="oss_appearance=$mode.$at; Path=/; Max-Age=31536000; Secure; SameSite=Lax"
  case "${DOMAIN:-}" in
    ''|*[!a-z0-9.-]*|.*|*.) ;;
    *) cookie="$cookie; Domain=$DOMAIN" ;;
  esac
}

if [ "${REQUEST_METHOD:-GET}" = GET ]; then
  applied=null
  [ -s "$DIR/$uid.applied.json" ] && applied=$(jq -c . "$DIR/$uid.applied.json" 2>/dev/null || echo null)
  set_cookie
  reply "$(answer | jq -c --argjson applied "$applied" '. + {applied: $applied}')"
fi

[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Send JSON." ;; esac
[ "$len" -le "$MAX_BODY" ] || fail too_big "Too much data."

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
head -c "$len" > "$TMP/req"
new=$(jq -r 'if type == "object" and (.mode | type) == "string" then .mode elif type == "object" and .mode == null then "" else "bad" end' "$TMP/req" 2>/dev/null || echo bad)
dev=$(jq -r 'if type == "object" and (.device | type) == "string" then .device elif type == "object" and .device == null then "" else "bad" end' "$TMP/req" 2>/dev/null || echo bad)
case "$new" in auto|light|dark|'') ;; *) fail bad_mode "Choose Auto, Light or Dark." ;; esac
case "$dev" in light|dark|'') ;; *) fail bad_mode "Choose Auto, Light or Dark." ;; esac
[ -n "$new$dev" ] || fail bad_mode "Choose Auto, Light or Dark."

only=""
if [ -n "$new" ]; then
  # A choice: a later time than the last one, even within the same second, so
  # every app (which keeps the last time it applied) takes it.
  now=$(date +%s)
  [ "$now" -gt "$at" ] || now=$((at + 1))
  mode=$new; at=$now
  [ -z "$dev" ] || device=$dev
else
  # Only the device's light or dark: kept when it changed, and with Auto the
  # apps that follow it are told.
  if [ "$dev" = "$device" ]; then set_cookie; reply "$(answer)"; fi
  device=$dev
  if [ "$mode" = auto ]; then only=device; else only=none; fi
fi
jq -cn --arg m "$mode" --argjson at "$at" --arg d "$device" '{mode: $m, at: $at} + (if $d == "" then {} else {device: $d} end)' > "$TMP/new.json"
chmod 644 "$TMP/new.json"
mv -f "$TMP/new.json" "$file"

# The apps that keep it on their server, through n8n, in the background.
apply() {
  [ "$only" != none ] || return 0
  case ",${COMPOSE_PROFILES:-}," in *,flows,*) ;; *) rm -f "$DIR/$uid.applied.json"; return 0 ;; esac
  [ -n "${PROVISION_WEBHOOK_SECRET:-}" ] || return 0
  work=$(mktemp -d)
  jq -cn --arg u "${HTTP_X_AUTHENTIK_USERNAME:-}" --arg e "${HTTP_X_AUTHENTIK_EMAIL:-}" --arg m "$mode" --argjson at "$at" \
    --arg d "$device" --arg only "$only" \
    '{username: $u, email: $e, mode: $m, at: $at, device: (if $d == "" then null else $d end), deviceOnly: ($only == "device")}' > "$work/apply.json"
  # The secret goes to curl in a header file, never on its command line.
  ( umask 077; printf 'X-Provision-Secret: %s\nContent-Type: application/json\n' "$PROVISION_WEBHOOK_SECRET" > "$work/wh" )
  (
    if curl -s -m 120 -H @"$work/wh" --data-binary @"$work/apply.json" "${APPEARANCE_APPLY_URL:-http://n8n:5678/webhook/appearance-apply}" > "$work/applied" 2>/dev/null \
        && jq -e '.apps | type == "array"' "$work/applied" >/dev/null 2>&1; then
      jq -c --argjson at "$at" '{ok, at: $at, apps: [.apps[] | {app, label, status, note}]}' "$work/applied" > "$work/applied.ok"
    else
      jq -cn --argjson at "$at" '{ok: false, at: $at, error: "The apps couldn'\''t be updated just now (n8n didn'\''t answer). Choose again to retry."}' > "$work/applied.ok"
    fi
    # Only if no later choice was made meanwhile.
    cur=$(jq -r '.at // 0' "$file" 2>/dev/null || echo 0)
    [ "$cur" = "$at" ] && mv -f "$work/applied.ok" "$DIR/$uid.applied.json"
    rm -rf "$work"
  ) </dev/null >/dev/null 2>&1 &
}
apply

set_cookie
reply "$(answer)"
