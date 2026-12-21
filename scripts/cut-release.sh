#!/usr/bin/env bash
# Combines the change notes in releases/next/*.md into releases/<tag>.md and
# removes them (docs/UPDATES.md).
#
#   scripts/cut-release.sh "Twenty v2.73, the assistant in ChatGPT"
#   scripts/cut-release.sh --tag r2026.12.1 "..."   # a tag other than the next one
#   scripts/cut-release.sh --dry-run "..."          # print the notes, change nothing
#
# The next tag is one past the newest release tag or releases/r*.md file.
# Header: migrates is yes if any note says yes; services is all if any note
# says all, else every service named; setup and restart list every name once,
# in the order the notes were added; manual keeps every line.
# Body: each note's text before its first "## " heading, in that order, then
# each "## " section once, with every note's text under that heading.
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "cut-release: $*" >&2; exit 1; }

TAG=""; DRY=0; SUMMARY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG=${2:-}; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$SUMMARY" ] || die "one summary only (quote it)"; SUMMARY=$1; shift ;;
  esac
done
[ -n "$SUMMARY" ] || die "usage: $0 [--tag <tag>] [--dry-run] \"<one-line summary>\""
case "$SUMMARY" in *$'\n'*) die "the summary must be one line" ;; esac

relnum() { # relnum <tag>: a sortable number for rYYYY.MM.N; fails for other tags
  [[ "$1" =~ ^r([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,6})$ ]] || return 1
  echo $(( 10#${BASH_REMATCH[1]} * 100000000 + 10#${BASH_REMATCH[2]} * 1000000 + 10#${BASH_REMATCH[3]} ))
}
if [ -z "$TAG" ]; then
  last=$( { git tag -l 'r*'; ls releases/ | sed -n 's/^\(r.*\)\.md$/\1/p'; } \
    | while read -r t; do n=$(relnum "$t") && echo "$n $t"; done | sort -n | tail -1 | cut -d' ' -f2)
  [ -n "$last" ] || die "no release tag yet: give one with --tag"
  TAG="${last%.*}.$(( ${last##*.} + 1 ))"
fi
relnum "$TAG" >/dev/null || die "$TAG isn't a release tag (rYYYY.MM.N)"
! git rev-parse -q --verify "refs/tags/$TAG" >/dev/null || die "tag $TAG already exists (git fetch --tags, then try again)"
OUT="releases/$TAG.md"
[ ! -e "$OUT" ] || die "$OUT already exists"

# The notes in the order they were added to git, then any not committed yet.
NOTES=()
while IFS= read -r f; do
  [ -n "$f" ] && [ -f "$f" ] || continue
  case " ${NOTES[*]-} " in *" $f "*) continue ;; esac
  NOTES+=("$f")
done < <(git log --reverse --diff-filter=A --format= --name-only -- 'releases/next/*.md' 2>/dev/null; ls releases/next/*.md 2>/dev/null | sort)
[ ${#NOTES[@]} -gt 0 ] || die "no notes in releases/next/: nothing to release"
scripts/check-release-notes.sh "${NOTES[@]}" >&2 || die "fix the notes above first"

hv() { # hv <file> <key>: every value of that header key, one per line
  awk -v k="$2" '
    /^---[[:space:]]*$/ { n++; next }
    n == 1 { line = $0; sub(/[[:space:]]+#.*/, "", line)
             if (index(line, k ":") == 1) { v = substr(line, length(k) + 2); gsub(/^[[:space:]]+|[[:space:]]+$/, "", v); print v } }' "$1"
}
add_words() { # add_words <list> <words>: the list, then each word not in it yet
  local out=" $1 " w words
  for w in $2; do [[ $out == *" $w "* ]] || out+="$w "; done
  read -r -a words <<<"$out"
  printf '%s' "${words[*]-}"
}
MIGRATES=no; SVC_ALL=0; SERVICES=""; SETUP=""; RESTART=""; MANUAL=()
for f in "${NOTES[@]}"; do
  [ "$(hv "$f" migrates | head -1)" = yes ] && MIGRATES=yes
  svc=$(hv "$f" services | head -1)
  case "$svc" in all) SVC_ALL=1 ;; none) ;; *) SERVICES=$(add_words "$SERVICES" "$svc") ;; esac
  stp=$(hv "$f" setup | head -1); [ "$stp" = none ] || SETUP=$(add_words "$SETUP" "$stp")
  rst=$(hv "$f" restart | head -1); [ "$rst" = none ] || RESTART=$(add_words "$RESTART" "$rst")
  while IFS= read -r m; do [ -z "$m" ] || MANUAL+=("$m"); done < <(hv "$f" manual)
done
if [ "$SVC_ALL" = 1 ]; then SERVICES=all; elif [ -z "$SERVICES" ]; then SERVICES=none; fi

notes_text() {
  echo "---"
  echo "# $SUMMARY"
  echo "migrates: $MIGRATES"
  echo "services: $SERVICES"
  echo "setup: ${SETUP:-none}"
  echo "restart: ${RESTART:-none}"
  local m; for m in "${MANUAL[@]+"${MANUAL[@]}"}"; do echo "manual: $m"; done
  echo "---"
  echo "# $TAG: $SUMMARY"
  # Each note's body: the part before its first "## " heading, then its sections.
  awk '
    function flush(   t) {
      t = buf; sub(/^\n+/, "", t); sub(/\n+$/, "", t)
      if (t != "") {
        if (sec == "") intro = intro "\n" t "\n"
        else { if (!(sec in body)) order[++nsec] = sec; body[sec] = body[sec] "\n" t "\n" }
      }
      buf = ""
    }
    FNR == 1 { if (NR > 1) flush(); hdr = 0; sec = "" }
    hdr < 2 && /^---[[:space:]]*$/ { hdr++; next }
    hdr < 2 { next }
    /^## / { flush(); sec = $0; next }
    { buf = buf $0 "\n" }
    END {
      flush()
      printf "%s", intro
      for (i = 1; i <= nsec; i++) printf "\n%s\n%s", order[i], body[order[i]]
    }' "${NOTES[@]}"
}

if [ "$DRY" = 1 ]; then notes_text; exit 0; fi
notes_text > "$OUT"
scripts/check-release-notes.sh "$OUT" || die "$OUT failed its check"
for f in "${NOTES[@]}"; do
  if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then git rm -q "$f"; else rm -f "$f"; fi
done
git add "$OUT"
echo "wrote $OUT from ${#NOTES[@]} note(s): ${NOTES[*]}"
echo "next: read it over, commit it with the removed notes, merge, then tag $TAG (docs/UPDATES.md)"
