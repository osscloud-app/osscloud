#!/bin/sh
# Writes a finished call's details to <base>.json, next to its recording.
# Called by the dialplan's hangup handler with values it has already
# filtered to safe characters:
#   base id workspace email direction customer seller status talk person start end
set -eu
[ "$#" -eq 12 ] || exit 0
base=$1; id=$2; ws=$3; email=$4; dir=$5; other=$6; ours=$7
status=$8; talk=${9:-0}; person=${10}; start=${11:-0}; end=${12:-0}
case "$base" in /recordings/*) ;; *) exit 0 ;; esac
case "$id" in call_*) ;; *) exit 0 ;; esac
num() { case "$1" in ''|*[!0-9]*) echo 0 ;; *) echo "$1" ;; esac; }
vm=false; [ -s "$base-vm.wav" ] && vm=true
rec=false; [ -s "$base.wav" ] && rec=true
tmp="$base.json.tmp"
printf '{"id":"%s","workspace":"%s","seller":"%s","direction":"%s","customer":"%s","sellerNumber":"%s","status":"%s","talkS":%s,"personId":"%s","startedAt":%s,"endedAt":%s,"recording":%s,"voicemail":%s}\n' \
  "$id" "$ws" "$email" "$dir" "$other" "$ours" "$status" "$(num "$talk")" "$person" "$(num "$start")" "$(num "$end")" "$rec" "$vm" > "$tmp"
mv "$tmp" "$base.json"
