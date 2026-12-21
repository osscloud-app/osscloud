#!/usr/bin/env bash
# Checks release notes (releases/r*.md) and change notes (releases/next/*.md):
# a header between --- lines with migrates (yes or no), services, setup and
# restart, as upgrade-workspace.sh and cut-release.sh read it.
# Usage: scripts/check-release-notes.sh releases/r2026.11.1.md releases/next/x.md [...]
set -u
bad=0
for f in "$@"; do
  err() { echo "::error file=$f::$1"; bad=1; }
  [ -f "$f" ] || { err "$f is missing (copy releases/TEMPLATE.md)"; continue; }
  head -1 "$f" | grep -qx -- '---' || { err "$f has no header (the first line must be ---)"; continue; }
  [ "$(grep -cx -- '---[[:space:]]*' "$f")" -ge 2 ] || { err "$f's header has no closing ---"; continue; }
  hdr=$(awk '/^---[[:space:]]*$/ { n++; next } n == 1' "$f" | sed -E 's/[[:space:]]+#.*//')
  val() { printf '%s\n' "$hdr" | sed -n "s/^$1:[[:space:]]*//p" | sed -E 's/[[:space:]]+$//' | head -1; }
  case "$(val migrates)" in yes|no) ;; *) err "$f: migrates must be yes or no" ;; esac
  for k in services setup restart; do
    [ -n "$(val "$k")" ] || err "$f: $k is missing (use all or none where nothing applies)"
  done
done
exit $bad
