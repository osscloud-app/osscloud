#!/usr/bin/env bash
# Build, configure and start the phone (phone/). Safe to re-run.
#
#   scripts/phone-sync.sh                      set up or update everything
#   pbpaste | scripts/phone-sync.sh --line-secret <workspace> <n>
#                                              store the carrier password of
#                                              that workspace's PHONE_LINE_<n>
#                                              (stdin) as PHONE_LINE_<n>_SECRET
#                                              in its .env, then sync
#
# Run on the server from the platform checkout, after the notetaker
# (scripts/notetaker-sync.sh): calls are transcribed and filed by its
# gateway. It:
#   1. fills phone/.env with the server's public address and websocket address
#   2. reads each workspace's PHONE_* settings (edge/workspaces.list), gives
#      every line a browser password (PHONE_LINE_<n>_WEB), writes Asterisk's
#      config (phone/render.py) into phone/generated/conf and the browser
#      logins into notetaker/phone.json for the gateway
#   3. speaks each workspace's PHONE_NOTICE (unless "off") and PHONE_VOICEMAIL into
#      phone/generated/sounds/<id>/ (unless a recorded .wav is there)
#   4. builds and starts phone/compose.yaml, reloads its config, restarts the
#      notetaker gateway so it reads phone.json
#   5. adds the DNS record (Cloudflare, as notetaker-sync.sh does) and runs
#      scripts/edge-sync.sh so the front door serves wss://PHONE_HOST/ws
# and prints the firewall lines for the call ports.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
ENV=phone/.env
LIST=edge/workspaces.list
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
die() { echo "phone-sync: $*" >&2; exit 1; }

[ -f "$LIST" ] || die "no $LIST: set up the front door first"
[ -f "$ENV" ] || { cp phone/.env.example "$ENV"; echo "created $ENV"; }
chmod 600 "$ENV"

get() { { grep -E "^$1=" "$ENV" || true; } | tail -1 | cut -d= -f2- | tr -d '"'; }
put() {
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '!done && $0 ~ "^" k "=" { print line; done = 1; next } { print } END { if (!done) print line }' "$ENV" > "$tmp"
  cat "$tmp" > "$ENV"; rm -f "$tmp"
}
ws_get() { { grep -E "^$2=" "$WORKSPACES_DIR/$1/.env" 2>/dev/null || true; } | tail -1 | cut -d= -f2- | sed 's/^"\(.*\)"$/\1/'; }
ws_put() { # id KEY value (value never printed)
  local f="$WORKSPACES_DIR/$1/.env" tmp; tmp=$(mktemp)
  awk -v k="$2" -v line="$2=$3" '!done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next } { print } END { if (!done) print line }' "$f" > "$tmp"
  cat "$tmp" > "$f"; rm -f "$tmp"
}

if [ "${1:-}" = "--line-secret" ]; then
  lid=${2:-}; ln=${3:-}
  [[ "$lid" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] && [ -f "$WORKSPACES_DIR/$lid/.env" ] || die "usage: --line-secret <workspace id> <line number> (no $WORKSPACES_DIR/${lid:-?}/.env)"
  [[ "$ln" =~ ^[0-9]{1,2}$ ]] || die "usage: --line-secret <workspace id> <line number>"
  [ -n "$(ws_get "$lid" "PHONE_LINE_$ln")" ] || die "$lid has no PHONE_LINE_$ln in its .env; add the line first"
  sec=$(head -c 4096 | tr -d '\r\n')
  [[ "$sec" =~ ^[!-:\<-~]{8,128}$ ]] || die "that doesn't look like a carrier password (8-128 printable characters, no spaces or ';'); nothing stored"
  ws_put "$lid" "PHONE_LINE_${ln}_SECRET" "$sec"
  echo "stored PHONE_LINE_${ln}_SECRET for $lid (${#sec} characters)"
fi

# 1) Server facts.
HOST=$(get PHONE_HOST)
[[ "$HOST" =~ ^([a-z0-9-]+\.)+[a-z0-9-]+$ ]] || die "set PHONE_HOST in $ENV"
ip4=$(get PHONE_PUBLIC_IP)
if [ -z "$ip4" ]; then
  ip4=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
  [ -n "$ip4" ] || die "couldn't find this server's IPv4 address; set PHONE_PUBLIC_IP in $ENV"
fi
wsbind=$(get PHONE_WS_BIND)
if [ -z "$wsbind" ]; then
  wsbind=$(ip -4 addr show docker0 2>/dev/null | sed -n 's/.*inet \([0-9.]*\)\/.*/\1/p' | head -1)
  [ -n "$wsbind" ] || die "no docker0 address; set PHONE_WS_BIND in $ENV"
fi
put PHONE_WS_BIND_FOUND "$wsbind"
tlsport=$(get PHONE_TLS_PORT); tlsport=${tlsport:-5061}
rtps=$(get PHONE_RTP_START); rtps=${rtps:-20000}
rtpe=$(get PHONE_RTP_END); rtpe=${rtpe:-20199}
wsport=$(get PHONE_WS_PORT); wsport=${wsport:-8088}

# 2) Lines of every workspace.
input='[]'; carriers=""
while read -r id _ _ _ || [ -n "${id:-}" ]; do
  case "${id:-}" in ''|\#*) continue ;; esac
  [ -f "$WORKSPACES_DIR/$id/.env" ] || continue
  carrier=$(ws_get "$id" PHONE_CARRIER_SERVER)
  lines='[]'
  for n in $(grep -oE '^PHONE_LINE_[0-9]{1,2}=' "$WORKSPACES_DIR/$id/.env" | sed 's/^PHONE_LINE_\([0-9]*\)=/\1/' | sort -un); do
    spec=$(ws_get "$id" "PHONE_LINE_$n")
    [ -n "$spec" ] || continue
    if [ -z "$(ws_get "$id" "PHONE_LINE_${n}_SECRET")" ]; then
      echo "note: $id PHONE_LINE_$n skipped: no carrier password yet (pbpaste | scripts/phone-sync.sh --line-secret $id $n)" >&2
      continue
    fi
    web=$(ws_get "$id" "PHONE_LINE_${n}_WEB")
    if [[ ! "$web" =~ ^[0-9a-f]{32}$ ]]; then web=$(openssl rand -hex 16); ws_put "$id" "PHONE_LINE_${n}_WEB" "$web"; fi
    lines=$(python3 -c '
import json, sys
a = json.loads(sys.argv[1]); p = sys.argv[3].split()
nums = [x for x in p[2:] if x != "-"]
if len(p) < 3 or not nums: sys.exit("phone-sync: %s PHONE_LINE_%s must be: <email> <carrier login> <number> [<number> ...], numbers as + and the country code" % (sys.argv[6], sys.argv[2]))
a.append({"n": sys.argv[2], "email": p[0], "user": p[1], "numbers": nums, "secret": sys.argv[4], "web": sys.argv[5]})
print(json.dumps(a))' "$lines" "$n" "$spec" "$(ws_get "$id" "PHONE_LINE_${n}_SECRET")" "$web" "$id")
  done
  [ "$lines" != '[]' ] || continue
  [ -n "$carrier" ] || die "$id has phone lines but no PHONE_CARRIER_SERVER"
  carriers+=" $carrier"
  # PHONE_NOTICE=off: no recording notice on this workspace's calls.
  notice=true; [ "$(ws_get "$id" PHONE_NOTICE | tr '[:upper:]' '[:lower:]')" = off ] && notice=false
  input=$(python3 -c 'import json,sys; a=json.loads(sys.argv[1]); a.append({"id":sys.argv[2],"carrier":sys.argv[3],"notice":sys.argv[5]=="true","dialCodes":sys.argv[6].replace("+"," ").split(),"carrierPrefix":sys.argv[7],"lines":json.loads(sys.argv[4])}); print(json.dumps(a))' "$input" "$id" "$carrier" "$lines" "$notice" "$(ws_get "$id" PHONE_DIAL_CODES)" "$(ws_get "$id" PHONE_CARRIER_PREFIX)")
  mkdir -p "phone/generated/sounds/$id"
  for kind in notice voicemail; do
    [ "$kind" = notice ] && [ "$notice" = false ] && continue
    var=PHONE_NOTICE; [ "$kind" = voicemail ] && var=PHONE_VOICEMAIL
    text=$(ws_get "$id" "$var")
    [ -n "$text" ] || { [ "$kind" = notice ] && text="This call is recorded for quality and training." || text="Sorry we missed your call. Please leave a message after the tone."; }
    printf '%s' "$text" > "phone/generated/sounds/$id/$kind.txt.new"
  done
  echo "$id: $(python3 -c 'import json,sys; print(len(json.loads(sys.argv[1])))' "$lines") phone line(s)$([ "$notice" = false ] && echo ", no recording notice")"
done < "$LIST"

mkdir -p phone/generated/conf phone/generated/sounds
python3 -c 'import json,sys; print(json.dumps({"server":{"publicIp":sys.argv[1],"wsBind":sys.argv[2],"host":sys.argv[3],"tlsPort":sys.argv[4],"rtpStart":sys.argv[5],"rtpEnd":sys.argv[6],"wsPort":sys.argv[7]},"workspaces":json.loads(sys.argv[8])}))' \
  "$ip4" "$wsbind" "$HOST" "$tlsport" "$rtps" "$rtpe" "$wsport" "$input" |
  python3 phone/render.py phone/generated/conf > notetaker/phone.json.new
# Readable by the call server's and the gateway's user (1000) only.
chgrp -R 1000 phone/generated/conf notetaker/phone.json.new 2>/dev/null || true
chmod 750 phone/generated/conf; chmod 640 phone/generated/conf/* notetaker/phone.json.new
cat notetaker/phone.json.new > notetaker/phone.json; rm -f notetaker/phone.json.new
chmod 640 notetaker/phone.json; chgrp 1000 notetaker/phone.json 2>/dev/null || true

# 3) Build, then speak the notices that changed.
ph() { docker compose -f phone/compose.yaml "$@"; }
ph config -q
ph build -q --pull asterisk
for d in phone/generated/sounds/*/; do
  [ -d "$d" ] || continue
  for kind in notice voicemail; do
    new="$d$kind.txt.new"; [ -f "$new" ] || continue
    if [ -f "$d$kind.wav" ]; then rm -f "$new" "$d$kind.wav16" "$d$kind.txt"; continue; fi
    if ! cmp -s "$new" "$d$kind.txt" || [ ! -f "$d$kind.wav16" ]; then
      ph run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$ROOT/$d:/out" --entrypoint flite asterisk \
        -voice slt -f "/out/$kind.txt.new" -o "/out/$kind.wav16" >/dev/null
      echo "$(basename "$d"): spoke the $kind"
    fi
    mv -f "$new" "$d$kind.txt"
  done
done
chmod -R a+rX phone/generated/sounds

# 4) Start and load the config.
ph up -d --remove-orphans
for _ in $(seq 1 30); do ph exec -T asterisk asterisk -rx 'core show uptime' >/dev/null 2>&1 && break; sleep 2; done
ph exec -T asterisk asterisk -rx 'module reload res_pjsip.so' >/dev/null
ph exec -T asterisk asterisk -rx 'dialplan reload' >/dev/null
ph exec -T asterisk asterisk -rx 'module reload res_rtp_asterisk.so' >/dev/null
ph exec -T asterisk sh -c 'for d in /var/lib/asterisk/sounds/phone/*/; do mkdir -p "/recordings/$(basename "$d")"; done'
ph exec -T asterisk asterisk -rx 'pjsip show registrations' | sed -n '/^ *[a-z0-9-]*-reg\//p' || true
if docker network inspect notetaker_default >/dev/null 2>&1; then
  docker compose -f notetaker/compose.yaml up -d gateway >/dev/null
  docker compose -f notetaker/compose.yaml restart gateway >/dev/null
fi

# 5) DNS (Cloudflare, the zone PHONE_HOST is in) and the front door.
token=$(grep -E '^CLOUDFLARE_API_TOKEN=' edge/.env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)
case "$HOST" in
  *.localhost) ;;
  *)
    if [ -n "$token" ]; then
      base=${HOST#*.}
      edge_name=${EDGE:-$(grep -E '^EDGE_HOST=' edge/.env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)}
      edge_name=${edge_name:-server.$base}
      cf() { local m=$1 p=$2; shift 2
        printf 'header = "Authorization: Bearer %s"\n' "$token" |
          curl -fsS -K - -X "$m" -H 'Content-Type: application/json' "https://api.cloudflare.com/client/v4$p" "$@"; }
      zone=$(cf GET "/zones?name=$base" | sed -n 's/.*"result":\[{"id":"\([0-9a-f]*\)".*/\1/p')
      if [ -z "$zone" ]; then
        echo "note: Cloudflare zone $base not reachable with the edge token; add DNS for $HOST yourself (CNAME to $edge_name)" >&2
      elif cf GET "/zones/$zone/dns_records?name=$HOST" | grep '"count":0' >/dev/null; then
        cf POST "/zones/$zone/dns_records" \
          --data "{\"type\":\"CNAME\",\"name\":\"$HOST\",\"content\":\"$edge_name\",\"proxied\":false,\"ttl\":1,\"comment\":\"phone\"}" >/dev/null
        echo "DNS: $HOST -> $edge_name (DNS only)"
      else
        echo "DNS: $HOST already exists, left as is"
      fi
    else
      echo "note: no CLOUDFLARE_API_TOKEN in edge/.env; add DNS for $HOST yourself (CNAME to the server)" >&2
    fi ;;
esac
scripts/edge-sync.sh

echo
echo "phone ready: wss://$HOST/ws (DNS: a CNAME to the server)"
echo "Firewall (once):"
echo "  ufw allow $rtps:$rtpe/udp comment 'phone audio'"
echo "  ufw allow from 172.16.0.0/12 to $wsbind port $wsport proto tcp comment 'phone websocket, front door'"
for c in $(printf '%s\n' $carriers | sort -u); do
  for a in $(getent ahostsv4 "$c" | awk '{print $1}' | sort -u); do
    echo "  ufw allow from $a to any port $tlsport proto tcp comment 'phone carrier $c'"
  done
done
