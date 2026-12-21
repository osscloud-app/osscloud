#!/bin/sh
# Writes a WebP copy of every PNG over 5 MB in Mattermost's web client files
# (/mm) to /out under the same name, and removes copies with no source left.
# Installs the converter only when a copy is missing.
set -eu
todo=""
for src in /mm/*.png; do
	[ -f "$src" ] || continue
	[ "$(stat -c %s "$src")" -gt 5000000 ] || continue
	[ -s "/out/$(basename "$src")" ] && continue
	todo="$todo $src"
done
[ -z "$todo" ] || apk add --no-cache -q libwebp-tools
for src in $todo; do
	name=$(basename "$src")
	cwebp -quiet -q 90 -alpha_q 100 -m 6 -mt "$src" -o "/out/$name.tmp"
	mv "/out/$name.tmp" "/out/$name"
	echo "chat-emoji: $name $(stat -c %s "$src") -> $(stat -c %s "/out/$name") bytes"
done
for out in /out/*.png; do
	[ -f "$out" ] || continue
	[ -e "/mm/$(basename "$out")" ] || rm -f "$out"
done
