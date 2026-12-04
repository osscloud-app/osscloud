#!/usr/bin/env bash
# Build, start and provision the notetaker. Safe to re-run.
#
#   scripts/notetaker-sync.sh                 set up or update everything
#   pbpaste | scripts/notetaker-sync.sh --zoom-app <workspace> <client-id>
#                                             store that workspace's own Zoom
#                                             app: the client ID, and the
#                                             client secret (stdin), as
#                                             NOTETAKER_ZOOM_CLIENT_ID/_SECRET
#                                             in its .env, then sync
#   pbpaste | scripts/notetaker-sync.sh --zoom-secret
#                                             store the server's Zoom app's
#                                             client secret (stdin), then sync
#   pbpaste | scripts/notetaker-sync.sh --twenty-key <workspace>
#                                             store that workspace's Twenty
#                                             API key (stdin) as TWENTY_API_KEY
#                                             in its .env, then sync
#   pbpaste | scripts/notetaker-sync.sh --anthropic-key
#                                             store the Anthropic API key
#                                             (stdin) for meeting summaries in
#                                             notetaker/gateway.env, then sync
#
# Run on the server from the platform checkout, after the
# workspaces are up. It:
#   1. fills notetaker/.env with fresh secrets (never replaces one that's set)
#   2. checks out Attendee at ATTENDEE_REF in notetaker/attendee/ and applies
#      the patches (notetaker/attendee-patches/*.patch)
#   3. builds the images (Attendee, Whisper), starts notetaker/compose.yaml,
#      runs migrations and creates the recordings bucket
#   4. gives every workspace in edge/workspaces.list its own Attendee project
#      and API key (kept in notetaker/workspaces.json), with its Zoom app
#      (its own, NOTETAKER_ZOOM_CLIENT_ID/_SECRET in its .env; else the
#      server's, ZOOM_CLIENT_ID/_SECRET here) and post-meeting transcription
#      turned on, and writes
#      NOTETAKER_HOST and NOTETAKER_KEY into the workspace's .env
#      ($WORKSPACES_DIR/<id>/.env); the gateway gets the workspace's mail
#      login (SMTP_*) for recap emails
#   5. runs scripts/edge-sync.sh so the front door serves NOTETAKER_HOST
# Then restart each workspace's Caddy once so it reads its new key:
#   (cd /srv/workspaces/<id> && docker compose up -d caddy)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
ENV=notetaker/.env
LIST=edge/workspaces.list
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
die() { echo "notetaker-sync: $*" >&2; exit 1; }

[ -f "$LIST" ] || die "no $LIST: set up the front door first"
[ -f "$ENV" ] || { cp notetaker/.env.example "$ENV"; chmod 600 "$ENV"; echo "created $ENV"; }
chmod 600 "$ENV"

get() { { grep -E "^$1=" "$ENV" || true; } | tail -1 | cut -d= -f2- | tr -d '"'; }
put() { # KEY value: replace the line or append; value never printed
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '!done && $0 ~ "^" k "=" { print line; done = 1; next } { print } END { if (!done) print line }' "$ENV" > "$tmp"
  cat "$tmp" > "$ENV"; rm -f "$tmp"
}
fill() { [ -n "$(get "$1")" ] || { put "$1" "$2"; echo "generated $1"; }; }

if [ "${1:-}" = "--twenty-key" ]; then
  tid=${2:-}
  [[ "$tid" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] && [ -f "$WORKSPACES_DIR/$tid/.env" ] || die "usage: --twenty-key <workspace id> (no $WORKSPACES_DIR/${tid:-?}/.env)"
  tkey=$(head -c 8192 | tr -d '[:space:]')
  [[ "$tkey" =~ ^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ ]] || die "that doesn't look like a Twenty API key (a long token starting with eyJ); nothing stored"
  f="$WORKSPACES_DIR/$tid/.env"; tmp=$(mktemp)
  awk -v line="TWENTY_API_KEY=$tkey" '!done && ($0 ~ /^TWENTY_API_KEY=/ || $0 ~ /^# *TWENTY_API_KEY=/) { print line; done = 1; next } { print } END { if (!done) print line }' "$f" > "$tmp"
  cat "$tmp" > "$f"; rm -f "$tmp"
  echo "stored TWENTY_API_KEY for $tid (${#tkey} characters); restart its Caddy: (cd $WORKSPACES_DIR/$tid && docker compose up -d caddy)"
fi

if [ "${1:-}" = "--anthropic-key" ]; then
  akey=$(head -c 4096 | tr -d '[:space:]')
  [[ "$akey" =~ ^sk-ant-[A-Za-z0-9_-]{20,200}$ ]] || die "that doesn't look like an Anthropic API key (sk-ant-...); nothing stored"
  gw=notetaker/gateway.env
  [ -f "$gw" ] || { : > "$gw"; }
  chmod 600 "$gw"
  tmp=$(mktemp)
  awk -v line="ANTHROPIC_API_KEY=$akey" '!done && $0 ~ /^ANTHROPIC_API_KEY=/ { print line; done = 1; next } { print } END { if (!done) print line }' "$gw" > "$tmp"
  cat "$tmp" > "$gw"; rm -f "$tmp"
  echo "stored ANTHROPIC_API_KEY in $gw (${#akey} characters)"
fi

if [ "${1:-}" = "--zoom-app" ]; then
  zid=${2:-}; zcid=${3:-}
  [[ "$zid" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] && [ -f "$WORKSPACES_DIR/$zid/.env" ] || die "usage: --zoom-app <workspace id> <client id> (no $WORKSPACES_DIR/${zid:-?}/.env)"
  [[ "$zcid" =~ ^[A-Za-z0-9_-]{10,64}$ ]] || die "that doesn't look like a Zoom client ID (10-64 letters, digits, _ and -); nothing stored"
  zsec=$(head -c 4096 | tr -d '[:space:]')
  [[ "$zsec" =~ ^[A-Za-z0-9]{20,64}$ ]] || die "that doesn't look like a Zoom client secret (20-64 letters and digits); nothing stored"
  f="$WORKSPACES_DIR/$zid/.env"
  for kv in "NOTETAKER_ZOOM_CLIENT_ID=$zcid" "NOTETAKER_ZOOM_CLIENT_SECRET=$zsec"; do
    tmp=$(mktemp)
    awk -v k="${kv%%=*}" -v line="$kv" '!done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next } { print } END { if (!done) print line }' "$f" > "$tmp"
    cat "$tmp" > "$f"; rm -f "$tmp"
  done
  echo "stored $zid's own Zoom app: NOTETAKER_ZOOM_CLIENT_ID=$zcid, NOTETAKER_ZOOM_CLIENT_SECRET (${#zsec} characters)"
fi

if [ "${1:-}" = "--zoom-secret" ]; then
  secret=$(head -c 4096 | tr -d '[:space:]')
  [[ "$secret" =~ ^[A-Za-z0-9]{20,64}$ ]] || die "that doesn't look like a Zoom client secret (20-64 letters and digits); nothing stored"
  put ZOOM_CLIENT_SECRET "$secret"
  echo "stored ZOOM_CLIENT_SECRET (${#secret} characters)"
fi

# 1) Secrets and host facts.
fill POSTGRES_PASSWORD "$(openssl rand -hex 24)"
fill DJANGO_SECRET_KEY "$(openssl rand -base64 48 | tr -d '\n/+=' | head -c 60)"
# Fernet key: 32 random bytes, URL-safe base64.
fill CREDENTIALS_ENCRYPTION_KEY "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n')"
fill AWS_ACCESS_KEY_ID "notetaker$(openssl rand -hex 6)"
fill AWS_SECRET_ACCESS_KEY "$(openssl rand -hex 24)"
fill GATEWAY_STATE_SECRET "$(openssl rand -hex 32)"
gid=$(getent group docker | cut -d: -f3 || true)
[ -n "$gid" ] || die "no docker group on this host"
put DOCKER_GID "$gid"
put ATTENDEE_HOST_PATH "$ROOT/notetaker/attendee"

HOST=$(get NOTETAKER_HOST); REF=$(get ATTENDEE_REF)
[[ "$HOST" =~ ^([a-z0-9-]+\.)+[a-z0-9-]+$ ]] || die "set NOTETAKER_HOST in $ENV"
[[ "$REF" =~ ^[0-9a-f]{7,40}$ ]] || die "set ATTENDEE_REF in $ENV to an Attendee commit"
[ -n "$(get ZOOM_CLIENT_ID)" ] || echo "note: no server Zoom app (ZOOM_CLIENT_ID in $ENV): only workspaces with their own (--zoom-app) can use Zoom" >&2

# 2) Attendee at the pinned commit, patched, with its own .env removed.
if [ ! -d notetaker/attendee/.git ]; then
  git clone -q https://github.com/attendee-labs/attendee.git notetaker/attendee
fi
git -C notetaker/attendee fetch -q origin
git -C notetaker/attendee -c advice.detachedHead=false checkout -q --force "$REF"
git -C notetaker/attendee clean -q -fd -- bots attendee
for p in notetaker/attendee-patches/*.patch; do
  [ -f "$p" ] || continue
  git -C notetaker/attendee apply --whitespace=nowarn "$ROOT/$p" || die "$p doesn't apply to Attendee $REF; update the patch"
  echo "patched: $(basename "$p")"
done
rm -f notetaker/attendee/.env
echo "attendee at $(git -C notetaker/attendee rev-parse --short HEAD)"

# 3) Build and start. workspaces.json must exist before the gateway mounts it.
[ -f notetaker/workspaces.json ] || { echo '{}' > notetaker/workspaces.json; chmod 644 notetaker/workspaces.json; }
[ -f notetaker/phone.json ] || { echo '{}' > notetaker/phone.json; chmod 640 notetaker/phone.json; chgrp 1000 notetaker/phone.json 2>/dev/null || true; }
nt() { docker compose -f notetaker/compose.yaml "$@"; }
nt config -q
nt build -q app
# Whisper (whisper.cpp, notetaker/whisper/): --pull picks up Debian's fixes.
nt build -q --pull whisper
nt up -d --remove-orphans
for _ in $(seq 1 30); do nt exec -T postgres pg_isready -U attendee -d attendee >/dev/null 2>&1 && break; sleep 2; done
nt exec -T app python manage.py migrate --noinput >/dev/null
echo "database migrated"
nt exec -T app python - <<'PY'
import os, boto3
s3 = boto3.client("s3", endpoint_url=os.environ["AWS_ENDPOINT_URL"])
b = os.environ["AWS_RECORDING_STORAGE_BUCKET_NAME"]
if b not in [x["Name"] for x in s3.list_buckets().get("Buckets", [])]:
    s3.create_bucket(Bucket=b)
print("recordings bucket ready")
PY

# 4) One Attendee project per workspace.
ws_get() { { grep -E "^$2=" "$WORKSPACES_DIR/$1/.env" 2>/dev/null || true; } | tail -1 | cut -d= -f2- | tr -d '"'; }
ws_put() { # id KEY value
  local f="$WORKSPACES_DIR/$1/.env" tmp; tmp=$(mktemp)
  awk -v k="$2" -v line="$2=$3" '!done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next } { print } END { if (!done) print line }' "$f" > "$tmp"
  cat "$tmp" > "$f"; rm -f "$tmp"
}
input='[]'
while read -r id project domain _ || [ -n "${id:-}" ]; do
  case "${id:-}" in ''|\#*) continue ;; esac
  [ -f "$WORKSPACES_DIR/$id/.env" ] || { echo "skip $id: no $WORKSPACES_DIR/$id/.env" >&2; continue; }
  key=$(ws_get "$id" NOTETAKER_KEY)
  if [[ ! "$key" =~ ^[0-9a-f]{64}$ ]]; then key=$(openssl rand -hex 32); ws_put "$id" NOTETAKER_KEY "$key"; echo "$id: new notetaker key"; fi
  ws_put "$id" NOTETAKER_HOST "$HOST"
  short=$(ws_get "$id" COMPANY_SHORT)
  bname=$(ws_get "$id" NOTETAKER_BOT_NAME); bname=${bname:-$short Notetaker}
  tz=$(ws_get "$id" NOTETAKER_TIME_ZONE); tz=${tz:-$(ws_get "$id" TIME_ZONE)}; tz=${tz:-UTC}
  plats=$(ws_get "$id" NOTETAKER_PLATFORMS | tr -d ' '); plats=${plats:-zoom,google_meet,teams}
  [[ "$plats" =~ ^(zoom|google_meet|teams)(,(zoom|google_meet|teams))*$ ]] || die "$id: NOTETAKER_PLATFORMS must be a comma list of zoom, google_meet, teams (got '$plats')"
  # Booking (Cal.com): one instance-wide ("platform") webhook sends every
  # booking, signed with this workspace's own secret, to the gateway, which
  # schedules a bot for its start time. BOOKING_REASSIGNED is added when this
  # Booking image has it.
  calsec=""
  if [[ ",$(ws_get "$id" COMPOSE_PROFILES)," == *",booking,"* ]]; then
    calsec=$(ws_get "$id" NOTETAKER_CALCOM_SECRET)
    if [[ ! "$calsec" =~ ^[0-9a-f]{64}$ ]]; then calsec=$(openssl rand -hex 32); ws_put "$id" NOTETAKER_CALCOM_SECRET "$calsec"; fi
    if (cd "$WORKSPACES_DIR/$id" && docker compose exec -T postgres psql -U postgres -d calcom -v ON_ERROR_STOP=1 -q >/dev/null) <<SQL
insert into "Webhook" (id, "subscriberUrl", active, "eventTriggers", secret, platform, "createdAt")
values ('notetaker', 'https://$HOST/calcom/$id', true,
        array(select t::"WebhookTriggerEvents" from unnest(array['BOOKING_CREATED','BOOKING_RESCHEDULED','BOOKING_CANCELLED','BOOKING_REASSIGNED']) t
              where t = any (enum_range(null::"WebhookTriggerEvents")::text[])), '$calsec', true, now())
on conflict (id) do update set "subscriberUrl" = excluded."subscriberUrl", active = true,
  "eventTriggers" = excluded."eventTriggers", secret = excluded.secret, platform = true;
SQL
    then echo "$id: Booking sends its bookings to the notetaker"
    else echo "note: $id: couldn't add the Booking webhook (is Cal.com set up?); bookings won't be joined automatically" >&2; calsec=""
    fi
  fi
  # Recap emails go out through the workspace's own SES sender.
  smtp=$(python3 -c 'import json,sys; k=["host","port","user","password","from","fromName"]; v=dict(zip(k,sys.argv[1:])); print(json.dumps(v if v["host"] and v["user"] and v["password"] and "@" in v["from"] and "$" not in v["from"] else {}))' \
    "$(ws_get "$id" SMTP_HOST)" "$(ws_get "$id" SMTP_PORT)" "$(ws_get "$id" SMTP_USER)" "$(ws_get "$id" SMTP_PASSWORD)" "$(ws_get "$id" SMTP_FROM)" "$(ws_get "$id" SMTP_FROM_NAME)")
  [ "$smtp" != "{}" ] || echo "note: $id has no SMTP host or login in its .env; no recap emails there" >&2
  # Zoom: the workspace's own app when it has one, else the server's.
  zoom='{}'
  if [[ ",$plats," == *",zoom,"* ]]; then
    zcid=$(ws_get "$id" NOTETAKER_ZOOM_CLIENT_ID); zsec=$(ws_get "$id" NOTETAKER_ZOOM_CLIENT_SECRET)
    if [ -n "$zcid$zsec" ]; then
      [[ "$zcid" =~ ^[A-Za-z0-9_-]{10,64}$ ]] && [[ "$zsec" =~ ^[A-Za-z0-9]{20,64}$ ]] \
        || die "$id: NOTETAKER_ZOOM_CLIENT_ID and NOTETAKER_ZOOM_CLIENT_SECRET must both be set (and look right) in its .env; store them with: pbpaste | scripts/notetaker-sync.sh --zoom-app $id <client id>"
      zoom=$(python3 -c 'import json,sys; print(json.dumps({"clientId":sys.argv[1],"secret":sys.argv[2]}))' "$zcid" "$zsec")
    elif [ -n "$(get ZOOM_CLIENT_ID)" ]; then
      echo "note: $id has no Zoom app of its own; it uses the server's (ZOOM_CLIENT_ID). Its own: pbpaste | scripts/notetaker-sync.sh --zoom-app $id <client id>" >&2
    else
      echo "note: $id records Zoom but has no Zoom app; Connect Zoom stays off until: pbpaste | scripts/notetaker-sync.sh --zoom-app $id <client id>" >&2
    fi
  fi
  input=$(python3 -c 'import json,sys,hashlib; a=json.loads(sys.argv[1]); a.append({"id":sys.argv[2],"domain":sys.argv[3],"key":sys.argv[4],"keySha256":hashlib.sha256(sys.argv[4].encode()).hexdigest(),"botName":sys.argv[5].strip()[:60],"timeZone":sys.argv[6],"platforms":[p for p in ("zoom","google_meet","teams") if p in sys.argv[7].split(",")],"calcomSecret":sys.argv[8],"smtp":json.loads(sys.argv[9]),"zoom":json.loads(sys.argv[10])}); print(json.dumps(a))' \
    "$input" "$id" "$domain" "$key" "$bname" "$tz" "$plats" "$calsec" "$smtp" "$zoom")
done < "$LIST"

# The provisioning runs inside Attendee (its models), reading the workspace
# list and the existing API keys on stdin; it prints the new workspaces.json.
python3 -c 'import json,sys; print(json.dumps({"workspaces": json.loads(sys.argv[1]), "existing": json.load(open("notetaker/workspaces.json"))}))' "$input" |
  nt exec -T app python manage.py shell -c '
import json, sys, hashlib, os
from accounts.models import Organization
from bots.models import Project, ApiKey
from bots.zoom_oauth_apps_api_utils import create_or_update_zoom_oauth_app
data = json.load(sys.stdin)
existing = data["existing"]
# The Zoom app of the server, for workspaces without one of their own.
server_cid, server_csec = os.environ.get("ZOOM_CLIENT_ID", ""), os.environ.get("ZOOM_CLIENT_SECRET", "")
out = {}
for w in data["workspaces"]:
    org, _ = Organization.objects.get_or_create(name="workspace:" + w["id"])
    # Transcripts are made after the meeting, from the audio of each speaker.
    if not org.is_async_transcription_enabled:
        org.is_async_transcription_enabled = True
        org.save(update_fields=["is_async_transcription_enabled"])
    proj = Project.objects.filter(organization=org, name=w["id"]).first() or Project.objects.create(organization=org, name=w["id"])
    old = existing.get(w["id"], {})
    api_key = old.get("apiKey", "")
    if not (api_key and ApiKey.objects.filter(project=proj, key_hash=hashlib.sha256(api_key.encode()).hexdigest(), disabled_at__isnull=True).exists()):
        _, api_key = ApiKey.create(project=proj, name="notetaker-gateway")
    own = w.get("zoom") or {}
    cid, csec = (own["clientId"], own["secret"]) if own else (server_cid, server_csec)
    if cid and csec and "zoom" in w["platforms"]:
        # A different Zoom app (one of the workspace, or a new one): replace
        # the old one. Its connections go with it; people connect again.
        from bots.models import ZoomOAuthApp
        for old_app in ZoomOAuthApp.objects.filter(project=proj).exclude(client_id=cid):
            print("replacing Zoom app", old_app.client_id, "for", w["id"], file=sys.stderr)
            old_app.delete()
        _, err = create_or_update_zoom_oauth_app(proj, cid, csec, "")
        if err: print("zoom app for", w["id"], "failed:", err, file=sys.stderr)
    out[w["id"]] = {"key": w["key"], "keySha256": w["keySha256"], "timeZone": w["timeZone"], "apiKey": api_key, "appsUrl": "https://apps." + w["domain"], "botName": w["botName"], "project": proj.object_id, "platforms": w["platforms"],
                 "zoomClientId": cid if cid and csec and "zoom" in w["platforms"] else ""}
    if w.get("calcomSecret"): out[w["id"]]["calcomSecret"] = w["calcomSecret"]
    if w.get("smtp"):
        sm = dict(w["smtp"]); sm["port"] = int(sm.get("port") or 587)
        out[w["id"]]["smtp"] = sm
print("WORKSPACES_JSON=" + json.dumps(out))
' 2>notetaker/provision.log | sed -n 's/^WORKSPACES_JSON=//p' > notetaker/workspaces.json.new
python3 -c 'import json; d=json.load(open("notetaker/workspaces.json.new")); assert isinstance(d, dict)' 2>/dev/null || { rm -f notetaker/workspaces.json.new; tail -20 notetaker/provision.log >&2; die "provisioning inside Attendee failed (log above)"; }
grep -v "objects imported" notetaker/provision.log >&2 || true; rm -f notetaker/provision.log
# Readable by the gateway's user (uid 1000), nobody else.
chmod 640 notetaker/workspaces.json.new
chgrp 1000 notetaker/workspaces.json.new 2>/dev/null || true
cat notetaker/workspaces.json.new > notetaker/workspaces.json; rm -f notetaker/workspaces.json.new
python3 -c 'import json; d=json.load(open("notetaker/workspaces.json")); [print("workspace %s: project %s, bot \"%s\", records %s%s%s%s" % (k, v["project"], v["botName"], ", ".join(v["platforms"]), ", Zoom app " + v["zoomClientId"] if v.get("zoomClientId") else "", ", joins bookings" if v.get("calcomSecret") else "", ", recap emails" if v.get("smtp") else "")) for k, v in d.items()]'
grep -qE '^ANTHROPIC_API_KEY=.+' notetaker/gateway.env 2>/dev/null || echo "note: no Anthropic API key (notetaker/gateway.env): meetings get transcripts but no summaries; store one with --anthropic-key" >&2
nt restart gateway >/dev/null

# 5) DNS (Cloudflare, the zone NOTETAKER_HOST is in) and the front door.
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
          --data "{\"type\":\"CNAME\",\"name\":\"$HOST\",\"content\":\"$edge_name\",\"proxied\":false,\"ttl\":1,\"comment\":\"notetaker\"}" >/dev/null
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
echo "notetaker ready at https://$HOST (Zoom redirect URL: https://$HOST/zoom/callback)"
echo "Restart each workspace's Caddy once so it reads NOTETAKER_KEY:"
echo "  (cd $WORKSPACES_DIR/<id> && docker compose up -d caddy)"
