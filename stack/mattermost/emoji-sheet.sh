#!/bin/sh
# Writes a WebP copy of every PNG over 5 MB in Mattermost's web client files
# (/mm) to /out under the same name, and removes copies with no source left.
set -eu
apk add --no-cache -q libwebp-tools
for src in /mm/*.png; do
	[ -f "$src" ] || continue
	[ "$(stat -c %s "$src")" -gt 5000000 ] || continue
	name=$(basename "$src")
	[ -s "/out/$name" ] && continue
	cwebp -quiet -q 90 -alpha_q 100 -m 6 -mt "$src" -o "/out/$name.tmp"
	mv "/out/$name.tmp" "/out/$name"
	echo "chat-emoji: $name $(stat -c %s "$src") -> $(stat -c %s "/out/$name") bytes"
done
for out in /out/*.png; do
	[ -f "$out" ] || continue
	[ -e "/mm/$(basename "$out")" ] || rm -f "$out"
done
