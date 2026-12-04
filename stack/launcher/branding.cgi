#!/bin/sh
# The workspace's brand (People > Branding): logo, icon, colour,
# font and corners. CGI, run by busybox httpd in the launcher-photos container.
#
#   GET  /branding  -> {ok, canEdit, brand: {...} | null}
#   POST /branding  {"action": "save", "color": "#0e7490",
#                    "tokens": {"light": {primary, primaryHover, onPrimary,
#                               link, focus, tint}, "dark": {...}},
#                    "font": "system", "radius": "rounded",
#                    "logo": {"type": "image/png", "data": "<base64>"} | null,
#                    "icon": ...,
#                    "accent2": "#1e3a8a" | null,
#                    "accent2Tokens": {"light": {...}, "dark": {...}} }
#                   (logo, icon or accent2 left out = keep the current one)
#   POST /branding  {"action": "reset"}   back to the default look
#   POST /branding  {"action": "rail", "rail": {"order": [ids] | null,
#                    "hidden": [ids] | null, "icons": "<style>" | null} | null}
#                   the company's default app rail (launcher/app.js), kept as
#                   `rail` in brand.json; null removes it. Save and reset keep it.
#   POST /branding  {"action": "voice", "voice": {about, audience, tone: [],
#                    use: [], avoid: [], hashtags: [], cta: {text, url},
#                    examples: []} | null}
#                   the brand voice for social posts, kept in voice.json;
#                   null removes it. Save and reset keep it. GET returns it
#                   to admins only, as `voice`.
#
# Writes BRAND_DIR (launcher_data/brand/), which Caddy serves read-only at
# /.oss-brand/ on the workspace's hosts:
#   tokens.css   the brand as CSS variables, rendered here from a fixed
#                template: only checked hex values, font and corner names
#                from the lists below. Nothing from the browser is copied in.
#   brand.json   what's set, for the pages and the apps
#   logo.<ext>, icon.<ext>   PNG, WebP or SVG, at most 256 KB each
# voice.json sits beside them; Caddy doesn't serve it (the social images
# service reads it inside the workspace).
# The browser computes the tokens (launcher/brand.js, which also checks
# contrast); this script only checks their form (hex only).
#
# After a save or reset (not a rail change) it asks n8n's "Brand · apply" (stack/n8n/provisioning/
# brand.js) to put the brand into each app's own settings, waits for its
# answer (one status per app) and keeps it in .applied.json, which Caddy
# doesn't serve; GET returns it as `applied`. No n8n (no "flows" profile):
# the apps get only the stylesheets.
#
# Only Caddy may call it (X-Launcher-Key); it sets the X-Authentik-* headers
# after forward-auth. Everyone signed in may read; saving needs an admin group.
set -eu
set -f

DIR=${BRAND_DIR:-/data/brand}
LOCK=$DIR.lock
MAX_BODY=800000
MAX_FILE=262144
ADMIN_GROUPS='admins|authentik Admins'

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

is_admin=false
old_ifs=$IFS; IFS='|'  # nosemgrep: bash.lang.security.ifs-tampering.ifs-tampering -- deliberate split on |, restored after; globbing off
for g in ${HTTP_X_AUTHENTIK_GROUPS:-}; do
  for a in $ADMIN_GROUPS; do [ "$g" = "$a" ] && is_admin=true; done
done
IFS=$old_ifs  # nosemgrep: bash.lang.security.ifs-tampering.ifs-tampering -- deliberate split on |, restored after; globbing off

mkdir -p "$DIR"

show() {
  applied=null
  [ -s "$DIR/.applied.json" ] && applied=$(jq -c . "$DIR/.applied.json" 2>/dev/null || echo null)
  # The brand voice goes to admins only.
  voice=null
  if [ "$is_admin" = true ] && [ -s "$DIR/voice.json" ]; then voice=$(jq -c . "$DIR/voice.json" 2>/dev/null || echo null); fi
  if [ -s "$DIR/brand.json" ]; then
    reply "$(jq -c --argjson can "$is_admin" --argjson applied "$applied" --argjson voice "$voice" '{ok: true, canEdit: $can, brand: ., applied: $applied, voice: $voice}' "$DIR/brand.json")"
  fi
  reply "$(jq -cn --argjson can "$is_admin" --argjson applied "$applied" --argjson voice "$voice" '{ok: true, canEdit: $can, brand: null, applied: $applied, voice: $voice}')"
}

# Each app's own settings, through n8n. Never fails the save:
# a problem is reported per app, or as one line when n8n didn't answer.
apply() {
  case ",${COMPOSE_PROFILES:-}," in *,flows,*) ;; *) rm -f "$DIR/.applied.json"; return 0 ;; esac
  [ -n "${PROVISION_WEBHOOK_SECRET:-}" ] && [ -n "${APPS_HOST:-}" ] || return 0
  if [ -s "$DIR/brand.json" ] && jq -e '.color' "$DIR/brand.json" >/dev/null 2>&1; then
    jq -c --arg o "https://$APPS_HOST" '{brand: del(.rail), origin: $o}' "$DIR/brand.json" > "$TMP/apply.json"
  else
    jq -cn --arg o "https://$APPS_HOST" '{brand: null, origin: $o}' > "$TMP/apply.json"
  fi
  # The secret goes to curl in a header file, never on its command line.
  ( umask 077; printf 'X-Provision-Secret: %s\nContent-Type: application/json\n' "$PROVISION_WEBHOOK_SECRET" > "$TMP/wh" )
  if curl -s -m 90 -H @"$TMP/wh" --data-binary @"$TMP/apply.json" "${BRAND_APPLY_URL:-http://n8n:5678/webhook/brand-apply}" > "$TMP/applied" 2>/dev/null \
      && jq -e '.apps | type == "array"' "$TMP/applied" >/dev/null 2>&1; then
    jq -c '{ok, at, apps: [.apps[] | {app, label, status, note}]}' "$TMP/applied" > "$TMP/applied.ok"
  else
    jq -cn --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{ok: false, at: $at, error: "The apps couldn'\''t be updated just now (n8n didn'\''t answer). Save again to retry."}' > "$TMP/applied.ok"
  fi
  chmod 600 "$TMP/applied.ok"
  mv -f "$TMP/applied.ok" "$DIR/.applied.json"
}

[ "${REQUEST_METHOD:-GET}" = GET ] && show
[ "${REQUEST_METHOD:-}" = POST ] || fail bad_method "Not supported."
[ "$is_admin" = true ] || fail forbidden "Only workspace admins can change the branding."
case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) fail bad_request "Bad request." ;; esac
[ "$len" -gt 0 ] && [ "$len" -le "$MAX_BODY" ] || fail too_big "The logo and icon together are too big. Each can be up to 256 KB."

TMP=$(mktemp -d)
trap 'rc=$?; rm -rf "$TMP"; rmdir "$LOCK" 2>/dev/null || true; [ $rc = 0 ] || printf "Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n" "{\"ok\": false, \"error\": \"internal\", \"message\": \"Something went wrong. Try again.\"}"' EXIT
head -c "$len" > "$TMP/req"
jq -e 'type == "object"' "$TMP/req" >/dev/null 2>&1 || fail bad_request "Bad request."
action=$(jq -r '.action // ""' "$TMP/req")

# One writer at a time.
i=0
until mkdir "$LOCK" 2>/dev/null; do
  i=$((i + 1)); [ "$i" -lt 50 ] || fail busy "Someone else is saving. Try again in a moment."; sleep 0.1
done

who=${HTTP_X_AUTHENTIK_NAME:-${HTTP_X_AUTHENTIK_USERNAME:-an admin}}

# The brand voice: plain text within the limits below, written to voice.json.
if [ "$action" = voice ]; then
  jq -e '
    def txt($n): type == "string" and length <= $n;
    def items($k; $n): type == "array" and length <= $k and all(.[]; txt($n));
    has("voice") and (.voice == null or (.voice | type == "object"
      and ((keys - ["about","audience","tone","use","avoid","hashtags","cta","examples"]) | length == 0)
      and ((.about // "") | txt(1000)) and ((.audience // "") | txt(500))
      and ((.tone // []) | items(6; 40)) and ((.use // []) | items(20; 80)) and ((.avoid // []) | items(20; 80))
      and ((.hashtags // []) | items(10; 50) and all(.[]; test("^#?[^\\s#]+$")))
      and ((.examples // []) | items(3; 2000))
      and (.cta == null or (.cta | type == "object" and ((keys - ["text","url"]) | length == 0)
        and ((.text // "") | txt(120)) and ((.url // "") | txt(300))
        and (((.url // "") == "") or ((.url // "") | test("^https://[^\\s]+$")))))))
  ' "$TMP/req" >/dev/null 2>&1 || fail bad_voice "Those brand voice settings aren't valid. Check the lengths and that the link starts with https://, then try again."
  if jq -e '.voice == null' "$TMP/req" >/dev/null; then
    rm -f "$DIR/voice.json"
  else
    jq --arg who "$who" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
      def clean: gsub("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]"; "") | gsub("^\\s+|\\s+$"; "");
      def line: clean | gsub("\\s+"; " ");
      def list: map(line) | map(select(. != ""));
      .voice | {
        about: ((.about // "") | line), audience: ((.audience // "") | line),
        tone: ((.tone // []) | list), use: ((.use // []) | list), avoid: ((.avoid // []) | list),
        hashtags: ((.hashtags // []) | list | map(if startswith("#") then . else "#" + . end)),
        cta: (((.cta // {}).text // "" | line) as $t | ((.cta // {}).url // "" | line) as $u
              | if $t == "" and $u == "" then null else {text: $t, url: $u} end),
        examples: ((.examples // []) | map(clean) | map(select(. != ""))),
        updatedBy: $who, updatedAt: $at
      }' "$TMP/req" > "$TMP/voice.json"
    chmod 644 "$TMP/voice.json"
    mv -f "$TMP/voice.json" "$DIR/voice.json"
  fi
  show
fi

# The company's rail, read before a save or reset replaces brand.json.
rail=$(jq -c '.rail // null' "$DIR/brand.json" 2>/dev/null || echo null)
[ -n "$rail" ] || rail=null

# brand.json with only the rail: written when no brand is saved.
rail_only() {
  if [ "$rail" = null ]; then return 0; fi
  jq -cn --argjson r "$rail" '{rail: $r}' > "$TMP/brand.json"
  chmod 644 "$TMP/brand.json"
  mv -f "$TMP/brand.json" "$DIR/brand.json"
}

if [ "$action" = rail ]; then
  jq -e '
    def ids: type == "array" and length <= 64 and all(.[]; type == "string" and test("^[a-z0-9-]{1,32}$")) and (unique | length) == length;
    def style: type == "string" and IN("apps","brand","accent2","soft","mono","aurora","neon");
    has("rail") and (.rail == null or (.rail | type == "object"
      and (.order == null or (.order | ids)) and (.hidden == null or (.hidden | ids)) and (.icons == null or (.icons | style))))
  ' "$TMP/req" >/dev/null 2>&1 || fail bad_rail "Those rail settings aren't valid. Reload the page and try again."
  new=$(jq -c '.rail | if . == null then null else {order, hidden, icons} end' "$TMP/req")
  if [ -s "$DIR/brand.json" ] && jq -e '.color' "$DIR/brand.json" >/dev/null 2>&1; then
    jq --argjson r "$new" 'if $r == null then del(.rail) else . + {rail: $r} end' "$DIR/brand.json" > "$TMP/brand.json"
    chmod 644 "$TMP/brand.json"
    mv -f "$TMP/brand.json" "$DIR/brand.json"
  else
    rm -f "$DIR/brand.json"
    rail=$new
    rail_only
  fi
  show
fi

if [ "$action" = reset ]; then
  # Keeps the old files beside it.
  for f in brand.json tokens.css logo.png logo.webp logo.svg icon.png icon.webp icon.svg; do
    [ -e "$DIR/$f" ] && mv -f "$DIR/$f" "$DIR/$f.old"
  done
  rail_only
  apply
  show
fi
[ "$action" = save ] || fail bad_request "Unknown action."

# Accent 2 left out = keep the saved one; null = none.
if ! jq -e 'has("accent2")' "$TMP/req" >/dev/null; then
  if [ -f "$DIR/brand.json" ]; then
    jq --slurpfile cur "$DIR/brand.json" '. + {accent2: ($cur[0].accent2 // null), accent2Tokens: ($cur[0].accent2Tokens // null)}' "$TMP/req" > "$TMP/req2" && mv -f "$TMP/req2" "$TMP/req"
  else
    jq '. + {accent2: null, accent2Tokens: null}' "$TMP/req" > "$TMP/req2" && mv -f "$TMP/req2" "$TMP/req"
  fi
fi

# --- the settings: checked here, rendered from fixed lists -----------------
# Keep FONTS and RADII the same as launcher/brand.js (a test compares them).
jq -e '
  def hex: type == "string" and test("^#[0-9a-f]{6}$");
  def set: type == "object" and (keys == ["focus","link","onPrimary","primary","primaryHover","tint"]) and all(.[]; hex);
  (.color | hex) and (.tokens | type == "object") and (.tokens.light | set) and (.tokens.dark | set)
  and ((.accent2 == null) or ((.accent2 | hex) and (.accent2Tokens | type == "object") and (.accent2Tokens.light | set) and (.accent2Tokens.dark | set)))
  and (.font | IN("system","humanist","geometric","rounded","neutral","serif"))
  and (.radius | IN("square","rounded","soft"))
' "$TMP/req" >/dev/null 2>&1 || fail bad_settings "Those settings aren't valid. Reload the page and try again."

# --- logo and icon ----------------------------------------------------------
# $1 = logo|icon. Leaves the name of the file to keep in $TMP/<name>.keep.
image() {
  name=$1
  has=$(jq -r --arg n "$name" 'if has($n) then (if .[$n] == null then "remove" else "new" end) else "keep" end' "$TMP/req")
  current=$(jq -r --arg n "$name" '.[$n] // ""' "$DIR/brand.json" 2>/dev/null || true)
  case "$has" in
    keep) printf '%s' "$current" > "$TMP/$name.keep"; return 0 ;;
    remove) : > "$TMP/$name.keep"; return 0 ;;
  esac
  type=$(jq -r --arg n "$name" '.[$n].type // ""' "$TMP/req")
  case "$type" in
    image/png) ext=png ;;
    image/webp) ext=webp ;;
    image/svg+xml) ext=svg ;;
    *) fail bad_image "The $name must be a PNG, WebP or SVG image." ;;
  esac
  jq -r --arg n "$name" '.[$n].data // ""' "$TMP/req" | base64 -d > "$TMP/$name.$ext" 2>/dev/null \
    || fail bad_image "The $name couldn't be read. Try another file."
  size=$(wc -c < "$TMP/$name.$ext")
  [ "$size" -gt 0 ] || fail bad_image "The $name is empty."
  [ "$size" -le "$MAX_FILE" ] || fail too_big "The $name is too big. It can be up to 256 KB."
  # The file must really be what it says.
  magic=$(head -c 12 "$TMP/$name.$ext" | od -An -tx1 | tr -d ' \n')
  case "$ext" in
    png) case "$magic" in 89504e470d0a1a0a*) ;; *) fail bad_image "The $name isn't a PNG image." ;; esac ;;
    webp) case "$magic" in 52494646????????57454250) ;; *) fail bad_image "The $name isn't a WebP image." ;; esac ;;
    svg)
      grep -qi '<svg' "$TMP/$name.$ext" || fail bad_image "The $name isn't an SVG image."
      # Rejects an SVG with scripts or links.
      ! grep -qiE '<script|javascript:|<foreignobject|[[:space:]]on[a-z]+[[:space:]]*=' "$TMP/$name.$ext" \
        || fail bad_image "The $name SVG contains scripts or links. Export it again as a plain image."
      ;;
  esac
  printf '%s' "$name.$ext" > "$TMP/$name.keep"
}
image logo
image icon
logo=$(cat "$TMP/logo.keep"); icon=$(cat "$TMP/icon.keep")

# --- write ------------------------------------------------------------------
version=$(date +%s)
jq -r '
  # Every colour in the formats the apps use (launcher/brand.js formats(),
  # same order of operations, so the numbers match): hex, "r, g, b",
  # "r g b", "h s% l%", "h, s%, l%", and h, s%, l% on their own.
  def h2d: explode | map(if . >= 97 then . - 87 else . - 48 end) | .[0] * 16 + .[1];
  def rgb: [.[1:3], .[3:5], .[5:7]] | map(h2d);
  def hsl: rgb | map(. / 255) as [$r, $g, $b] | ([$r, $g, $b] | max) as $mx | ([$r, $g, $b] | min) as $mn
    | (($mx + $mn) / 2) as $l
    | if $mx == $mn then [0, 0, ($l * 100 | round)]
      else ($mx - $mn) as $d
        | (if $l > 0.5 then $d / (2 - $mx - $mn) else $d / ($mx + $mn) end) as $s
        | ((if $mx == $r then ($g - $b) / $d + (if $g < $b then 6 else 0 end) elif $mx == $g then ($b - $r) / $d + 2 else ($r - $g) / $d + 4 end) * 60) as $h
        | [($h | round), ($s * 100 | round), ($l * 100 | round)]
      end;
  def names: [["primary","primary"],["primaryHover","primary-hover"],["onPrimary","on-primary"],["link","link"],["focus","focus"],["tint","tint"]];
  def fmt($p): . as $t | [names[] | . as [$k, $n] | $t[$k] as $hex | ($hex | rgb) as $c | ($hex | hsl) as $x | ($p + $n) as $v
    | "\($v):\($hex)", "\($v)-rgb:\($c[0]), \($c[1]), \($c[2])", "\($v)-rgb-sp:\($c[0]) \($c[1]) \($c[2])",
      "\($v)-hsl:\($x[0]) \($x[1])% \($x[2])%", "\($v)-hsl-c:\($x[0]), \($x[1])%, \($x[2])%",
      "\($v)-h:\($x[0])", "\($v)-s:\($x[1])%", "\($v)-l:\($x[2])%"];
  {system: "system-ui, -apple-system, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif",
   humanist: "Seravek, \"Gill Sans Nova\", Ubuntu, Calibri, \"DejaVu Sans\", source-sans-pro, sans-serif",
   geometric: "Avenir, Montserrat, Corbel, \"URW Gothic\", source-sans-pro, sans-serif",
   rounded: "ui-rounded, \"Hiragino Maru Gothic ProN\", Quicksand, Comfortaa, Manjari, \"Arial Rounded MT\", \"Arial Rounded MT Bold\", Calibri, source-sans-pro, sans-serif",
   neutral: "Inter, Roboto, \"Helvetica Neue\", \"Arial Nova\", \"Nimbus Sans\", Arial, sans-serif",
   serif: "Charter, \"Bitstream Charter\", \"Sitka Text\", Cambria, serif"} as $fonts
  | {square: {sm: "1px", md: "1px", lg: "1px", xl: "1px"},
     rounded: {sm: "4px", md: "6px", lg: "10px", xl: "16px"},
     soft: {sm: "10px", md: "14px", lg: "20px", xl: "28px"}} as $radii
  | $radii[.radius] as $r
  | "/* The company'\''s brand, set in People > Branding. */\n"
    + ":root{" + ((["--oss-font:\($fonts[.font])", "--oss-radius-sm:\($r.sm)", "--oss-radius:\($r.md)",
                    "--oss-radius-lg:\($r.lg)", "--oss-radius-xl:\($r.xl)"]
                   + (.tokens.light | fmt("--oss-")) + (.tokens.light | fmt("--oss-light-")) + (.tokens.dark | fmt("--oss-dark-"))) | join(";")) + "}\n"
    # The dark set: when the device is dark unless the person chose Light,
    # and for Dark (Appearance; launcher/brand.js darkSet(),
    # same text).
    + ((.tokens.dark | fmt("--oss-") | join(";")) as $d
       | "@media (prefers-color-scheme: dark){:root:not([data-oss-appearance=\"light\"]){\($d)}}\n:root[data-oss-appearance=\"dark\"]{\($d)}\n")
    # Invoices in its own dark mode: its inline accent (the light link
    # colour, set by n8n) becomes the dark set (launcher/brand.js
    # invoicesDark(), same text).
    + ((.tokens.light.link | rgb) as $a | "rgb(\($a[0]), \($a[1]), \($a[2]))" as $v
       | "body[style*=\"color-scheme: dark\"]:has([data-cy=\"topNavbar\"])" as $s
       | "\($s) :is([style^=\"color: \($v)\"], [style*=\"; color: \($v)\"]){color:var(--oss-dark-link)!important}\n"
       + "\($s) [style*=\"border-color: \($v)\"]{border-color:var(--oss-dark-focus)!important}\n"
       + "\($s) [style*=\"background-color: \($v)\"]{background-color:var(--oss-dark-primary)!important;color:var(--oss-dark-on-primary)!important}")
    # Accent 2, only when set, with the rules that use it (launcher/brand.js
    # accent2Css() and ACCENT2_CHAT, same text).
    + (if (.accent2 | type) == "string" then
        "\n:root{" + (((.accent2Tokens.light | fmt("--oss-accent2-")) + (.accent2Tokens.light | fmt("--oss-accent2-light-")) + (.accent2Tokens.dark | fmt("--oss-accent2-dark-"))) | join(";")) + "}\n"
        + ((.accent2Tokens.dark | fmt("--oss-accent2-") | join(";")) as $d
           | "@media (prefers-color-scheme: dark){:root:not([data-oss-appearance=\"light\"]){\($d)}}\n:root[data-oss-appearance=\"dark\"]{\($d)}\n")
        + "body.app__body{"
        + "--sidebar-bg:var(--oss-accent2-light-primary)!important;--sidebar-bg-rgb:var(--oss-accent2-light-primary-rgb)!important;"
        + "--sidebar-header-bg:var(--oss-accent2-light-primary-hover)!important;--sidebar-header-bg-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;"
        + "--sidebar-teambar-bg:var(--oss-accent2-light-primary-hover)!important;--sidebar-teambar-bg-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;"
        + "--sidebar-team-background:var(--oss-accent2-light-primary-hover)!important;--sidebar-team-background-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;"
        + "--sidebar-text-hover-bg:color-mix(in srgb,var(--oss-accent2-light-primary) 88%,var(--oss-accent2-light-on-primary))!important;--sidebar-text-hover-bg-rgb:var(--oss-accent2-light-primary-rgb)!important;"
        + "--sidebar-text:var(--oss-accent2-light-on-primary)!important;--sidebar-text-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + ([ "08", "16", "30", "40", "50", "60", "72", "80" ] | map("--sidebar-text-\(.):rgba(var(--oss-accent2-light-on-primary-rgb),0.\(.))!important;") | join(""))
        + "--sidebar-header-text-color:var(--oss-accent2-light-on-primary)!important;--sidebar-header-text-color-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + "--sidebar-header-text-color-80:rgba(var(--oss-accent2-light-on-primary-rgb),0.80)!important;"
        + "--sidebar-text-active-color:var(--oss-accent2-light-on-primary)!important;--sidebar-text-active-color-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + "--sidebar-text-active-border:var(--oss-accent2-light-on-primary)!important;--sidebar-text-active-border-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + "--sidebar-unread-text:var(--oss-accent2-light-on-primary)!important;--sidebar-unread-text-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + "--mention-bg:var(--oss-accent2-light-on-primary)!important;--mention-bg-rgb:var(--oss-accent2-light-on-primary-rgb)!important;"
        + "--mention-color:var(--oss-accent2-light-primary)!important;--mention-color-rgb:var(--oss-accent2-light-primary-rgb)!important}"
      else "" end)
' "$TMP/req" > "$TMP/tokens.css"
jq --arg logo "$logo" --arg icon "$icon" --argjson v "$version" --arg who "$who" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson rail "$rail" '
  {color, tokens, font, radius, accent2: (.accent2 // null), accent2Tokens: (if .accent2 then .accent2Tokens else null end),
   logo: (if $logo == "" then null else $logo end), icon: (if $icon == "" then null else $icon end),
   version: $v, updatedBy: $who, updatedAt: $at}
  + (if $rail == null then {} else {rail: $rail} end)' "$TMP/req" > "$TMP/brand.json"

# New images first, then the CSS and brand.json that point at them.
for name in logo icon; do
  keep=$(cat "$TMP/$name.keep")
  if [ -n "$keep" ] && [ -f "$TMP/$keep" ]; then
    for ext in png webp svg; do [ "$name.$ext" = "$keep" ] || rm -f "$DIR/$name.$ext"; done
    mv -f "$TMP/$keep" "$DIR/$keep"
  elif [ -z "$keep" ]; then
    rm -f "$DIR/$name.png" "$DIR/$name.webp" "$DIR/$name.svg"
  fi
done
chmod 644 "$TMP/tokens.css" "$TMP/brand.json"
mv -f "$TMP/tokens.css" "$DIR/tokens.css"
mv -f "$TMP/brand.json" "$DIR/brand.json"
chmod 644 "$DIR"/logo.* "$DIR"/icon.* 2>/dev/null || true
apply
show
