#!/bin/sh
# Adds the brand voice (voice.blade.php) to TryPost's AI writer and idea
# generator prompts, before they are compiled. Each view is changed only
# when its original is exactly the one listed in prompts.sha256; otherwise
# the view is left as TryPost ships it and an ERROR line says so.
#
#   prompts.sh [app dir] [folder for the originals] [folder with this script's files]
set -eu

app=${1:-/var/www/html}
keep=${2:-/usr/local/share/oss/prompts}
here=${3:-/opt/oss/prompts}
include="@include('prompts.oss_voice')"

mkdir -p "$keep"
cp "$here/voice.blade.php" "$app/resources/views/prompts/oss_voice.blade.php"

# One view: <path under resources/views/prompts> <the line the voice goes before>.
add() {
  view=$1 before=$2
  file="$app/resources/views/prompts/$view"
  saved="$keep/$(echo "$view" | tr / _)"
  [ -f "$saved" ] || cp "$file" "$saved"
  want=$(grep " $view\$" "$here/prompts.sha256" | cut -d' ' -f1)
  got=$(sha256sum "$saved" | cut -d' ' -f1)
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    cp "$saved" "$file"
    echo "ERROR: TryPost's prompts/$view isn't the version stack/social/prompts.sha256 lists: the brand voice is off in TryPost's AI writer until stack/social is updated for this TryPost version." >&2
    return 1
  fi
  awk -v inc="$include" -v pat="$before" '!done && index($0, pat) == 1 { print inc; print ""; done = 1 } { print }' "$saved" > "$file"
  grep -qF "$include" "$file" || { cp "$saved" "$file"; echo "ERROR: prompts/$view has no line starting \"$before\": the brand voice is off there." >&2; return 1; }
}

ok=0
add post_content/assistant.blade.php "Return only the proposed caption" || ok=1
add ideas/generator.blade.php "Rules:" || ok=1
[ "$ok" = 0 ] && echo "brand voice added to TryPost's AI writer and idea generator"
exit 0
