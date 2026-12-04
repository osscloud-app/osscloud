#!/usr/bin/env bash
# Converts the PNG and JPEG images already stored in Deal rooms and their
# templates to WebP, at most 2000 pixels on the longest side, under the same
# file names (stack/rooms/tools/shrink-images.mjs).
#
#   scripts/shrink-room-images.sh           # in the workspace folder: lists what it would do
#   scripts/shrink-room-images.sh --apply   # converts them; originals kept in the rooms
#                                           # volume under image-originals/
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
[ -f .env ] || die "no .env here: run this in the workspace folder"
[ "${1:-}" = "" ] || [ "${1:-}" = "--apply" ] || die "usage: $0 [--apply]"
rooms=$(docker compose ps -q rooms)
[ -n "$rooms" ] || die "the rooms service isn't running"
node_version=$(grep -E '^NODE_VERSION=' versions.env | tail -1 | cut -d= -f2-)
[ -n "$node_version" ] || die "no NODE_VERSION in versions.env"

docker run --rm --volumes-from "$rooms" -e DATA_DIR=/data \
  --entrypoint sh "node:$node_version" -c \
  'apk add --no-cache -q libwebp-tools >/dev/null && node /app/tools/shrink-images.mjs "$@"' sh ${1:+"$1"}
