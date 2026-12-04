#!/usr/bin/env bash
# The workspace's brand, for the steps People > Branding can't
# do by itself. Safe to re-run.
#
#   scripts/setup-brand.sh                  re-apply the saved brand: render
#                                           its stylesheet again and update
#                                           each app's own settings (after an
#                                           upgrade); with none saved yet, use
#                                           BRAND_COLOR from .env, if set
#   scripts/setup-brand.sh --color '#0e7490'  set that colour (keeps a saved
#                                           logo, icon, font and corners)
#
# Run by new-workspace.sh after provisioning, so a new workspace starts in its
# colour, and after each upgrade (docs/UPDATES.md). It goes through the same
# path as the People page: stack/launcher/branding.cgi inside launcher-photos
# (which checks everything and asks n8n to update the apps), with the colour
# turned into tokens by launcher/brand.js on the stock Node image (notify).
# Then Mautic's email and landing page themes, which read Mautic's config
# file: brand_name, primary_brand_color, rounded_corners.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
env_get() { { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
dc() { docker compose "$@"; }
running() { [ -n "$(dc ps -q --status running "$1" 2>/dev/null)" ]; }

# Mautic's themes take its rounded_corners setting, and work out their
# smaller sizes only for its own choices (0, 8, 16, 32): any other number
# leaves buttons square. The brand's corners map onto those.
mautic_px() { case "$1" in square) echo 0 ;; soft) echo 16 ;; *) echo 8 ;; esac; }
# Merges the given settings (NAME, PRIMARY, PX; each optional) into Mautic's
# config file, then clears its cache. PX_DEFAULT sets rounded_corners only
# where Mautic has none yet (a value already set in Mautic stays).
mautic_config() {
  local envs=() kv
  for kv in "$@"; do envs+=(-e "$kv"); done
  dc exec -T -u www-data "${envs[@]}" mautic-web php -r '
    $file = "/var/www/html/config/local.php";
    include $file;
    $set = [];
    if (getenv("NAME") !== false) $set["brand_name"] = getenv("NAME");
    if (getenv("PRIMARY") !== false) $set["primary_brand_color"] = getenv("PRIMARY");
    if (getenv("PX") !== false) $set["rounded_corners"] = (int) getenv("PX");
    if (getenv("PX_DEFAULT") !== false && !isset($parameters["rounded_corners"])) $set["rounded_corners"] = (int) getenv("PX_DEFAULT");
    if (!$set) exit(0);
    $parameters = array_merge($parameters, $set);
    file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
  '
  dc exec -T -u www-data mautic-web php /var/www/html/bin/console cache:clear >/dev/null 2>&1 || true
}

COLOR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --color) COLOR=${2:-}; shift 2 ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[ -f .env ] || die "no .env here: run from a workspace folder"
running launcher-photos || die "launcher-photos isn't running (docker compose up -d)"
running notify || die "notify isn't running (docker compose up -d)"

# A brand.json without a colour holds only the company's app rail: no brand.
saved=$(dc exec -T launcher-photos sh -c 'jq -c "select(.color != null)" /data/brand/brand.json 2>/dev/null' || true)
if [ -z "$COLOR" ] && [ -z "$saved" ]; then COLOR=$(env_get BRAND_COLOR); fi
if [ -z "$COLOR" ] && [ -z "$saved" ]; then
  echo "No brand saved and no BRAND_COLOR in .env: the default look stays. Set one in People > Branding."
  # The default look has Rounded corners; Mautic's themes start square.
  if running mautic-web; then
    mautic_config PX_DEFAULT="$(mautic_px rounded)"
    note "Email marketing: email and landing page themes have rounded corners unless set in Mautic"
  fi
  exit 0
fi
if [ -n "$COLOR" ]; then
  [[ "$COLOR" =~ ^#?[0-9A-Fa-f]{6}$ ]] || die "--color must be a hex colour like #0e7490"
  COLOR="#${COLOR#\#}"
fi

# The save request, as People would send it: tokens from launcher/brand.js,
# the saved font, corners, logo and icon kept (left out = kept).
body=$(dc exec -T -e COLOR="$COLOR" -e SAVED="$saved" notify node --input-type=module -e "$(cat launcher/brand.js)
const saved = process.env.SAVED ? JSON.parse(process.env.SAVED) : {};
const t = tokens(process.env.COLOR || saved.color);
process.stdout.write(JSON.stringify({ action: 'save', color: t.color, tokens: { light: t.light, dark: t.dark },
  font: saved.font || 'system', radius: saved.radius || 'rounded' }));")
[ -n "$body" ] || die "couldn't work out the brand's colours"

# Through the People page's own script (checks, renders, asks n8n), as an
# admin of this workspace.
len=$(printf '%s' "$body" | wc -c | tr -d ' ')
answer=$(printf '%s' "$body" | dc exec -T \
  -e REQUEST_METHOD=POST -e CONTENT_TYPE=application/json -e CONTENT_LENGTH="$len" \
  -e HTTP_X_AUTHENTIK_GROUPS=admins -e HTTP_X_AUTHENTIK_NAME="setup-brand.sh" \
  launcher-photos sh -c 'HTTP_X_LAUNCHER_KEY=$LAUNCHER_API_KEY exec sh /www/cgi-bin/branding')
json=${answer#*$'\r\n\r\n'}
# A match on the string itself, not "| grep -q": under pipefail grep quitting
# early can fail the pipe.
[[ $json == *'"ok":true'* ]] || die "the brand wasn't saved: ${json:0:300}"
echo "Brand: $(printf '%s' "$json" | sed -n 's/.*"color":"\(#[0-9a-f]*\)".*/\1/p') saved; the launcher and app stylesheets use it."
printf '%s\n' "$json" | tr '{' '\n' | sed -n 's/.*"label":"\([^"]*\)","status":"\([a-z]*\)".*/  \1: \2/p'

# Mautic's email and landing page themes (only these read its config file).
if running mautic-web; then
  primary=$(dc exec -T launcher-photos jq -r '.tokens.light.primary // "" | ltrimstr("#")' /data/brand/brand.json)
  radius=$(dc exec -T launcher-photos jq -r '.radius // ""' /data/brand/brand.json)
  [[ "$primary" =~ ^[0-9a-f]{6}$ ]] || die "couldn't read the brand back"
  mautic_config NAME="$(env_get COMPANY_NAME)" PRIMARY="$primary" PX="$(mautic_px "$radius")"
  note "Email marketing: email and landing page themes use #$primary"
fi
