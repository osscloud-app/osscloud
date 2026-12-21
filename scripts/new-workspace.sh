#!/usr/bin/env bash
# Create a workspace: its own copy of the whole stack, at
# <id>.<base>. Run it from the platform checkout that runs the
# front door (on the server, or a local checkout on your workstation).
#
#   scripts/new-workspace.sh <id> --name "Acme Inc" [options]
#
#   --short AC                  letters on the hub's workspace button (default: from the name)
#   --base example.com          parent domain (default: from HUB_HOST in edge/.env)
#   --admin-email jane@acme.example  the workspace's admin (manages its
#                               people only); --admin-name "Jane Doe" for their name
#   --company-domain acme.example
#                               put the public-facing apps on this domain:
#                               sign.<it>, billing.<it>, book.<it>, go.<it>
#                               (and status.<it> / support.<it> when --profiles
#                               includes status / helpdesk); mail goes out from
#                               no-reply@<mail subdomain>.<it>
#   --mail-subdomain mail       that mail subdomain (default: MAIL_SUBDOMAIN in
#                               the workspace's .env, else "mail")
#   --short-domain acme.link    Links' short links on this domain (links profile;
#                               default l.<id>.<base>)
#   --profiles crm,chat,...     apps to run (default: COMPOSE_PROFILES in
#                               .env.example, nine apps; "all" = those plus
#                               status, helpdesk, social, tables, rooms and
#                               links; add assistant by name; "core" = only
#                               sign-in and the launcher)
#   --dir /srv/workspaces       where workspaces live (default: $WORKSPACES_DIR, else
#                               /srv/workspaces, else ../workspaces next to this checkout)
#   --edge server.example.com   DNS name of this server (default: EDGE_HOST in
#                               edge/.env, else server.<base>)
#   --no-dns                    don't create the Cloudflare records
#   --no-start                  only prepare the folder and .env
#   --ring general              update ring: canary, early or general (default
#                               general; docs/UPDATES.md)
#   --brand-color '#0e7490'     the workspace's colour until an admin sets People >
#                               Branding (BRAND_COLOR)
#   --time-zone America/New_York  IANA time zone for the apps' dates (TIME_ZONE,
#                               default UTC)
#
# Steps: clone this checkout to <dir>/<id>, write .env (fresh secrets plus the
# workspace's names and hosts), create the DNS records on Cloudflare (CNAMEs
# to --edge; production only), start the stack, add the workspace to
# edge/workspaces.list and update the front door, then set up the apps.
# Safe to re-run:
# it keeps an existing clone and .env and redoes the rest.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)

die() { echo "error: $*" >&2; exit 1; }
usage() { sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

[ $# -ge 1 ] || usage
case "$1" in -h|--help) usage 0 ;; esac
ID=$1; shift
NAME=""; SHORT=""; BASE=""; CDOMAIN=""; MAILSUB=""; SDOMAIN=""; PROFILES=""; DIR=""; EDGE=""; DNS=1; START=1; ADMIN=""; ADMIN_NAME=""; RING=general; BRAND_COLOR=""; TZ_NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME=${2:-}; shift 2 ;;
    --short) SHORT=${2:-}; shift 2 ;;
    --base) BASE=${2:-}; shift 2 ;;
    --company-domain) CDOMAIN=${2:-}; shift 2 ;;
    --mail-subdomain) MAILSUB=${2:-}; shift 2 ;;
    --short-domain) SDOMAIN=${2:-}; shift 2 ;;
    --admin-email) ADMIN=${2:-}; shift 2 ;;
    --admin-name) ADMIN_NAME=${2:-}; shift 2 ;;
    --profiles) PROFILES=${2:-}; shift 2 ;;
    --dir) DIR=${2:-}; shift 2 ;;
    --edge) EDGE=${2:-}; shift 2 ;;
    --no-dns) DNS=0; shift ;;
    --no-start) START=0; shift ;;
    --ring) RING=${2:-}; shift 2 ;;
    --brand-color) BRAND_COLOR=${2:-}; shift 2 ;;
    --time-zone) TZ_NAME=${2:-}; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

host_re='^([a-z0-9-]+\.)+[a-z0-9-]+$'
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "workspace id must be lowercase letters, digits and dashes: $ID"
[ -n "$NAME" ] || die "--name is required"
case "$RING" in canary|early|general) ;; *) die "--ring is canary, early or general" ;; esac
[[ "$NAME" =~ ^[[:alnum:]][[:alnum:][:space:]\&.,\'-]{0,59}$ ]] || die "--name: letters, digits, spaces and & . , ' - only"
[ -f edge/.env ] || die "no edge/.env: set up the front door first (docs/INSTALL.md, Server steps, 'Front door settings')"
# A key missing from edge/.env is empty, not an exit.
edge_get() { { grep -E "^$1=" edge/.env || true; } | tail -1 | cut -d= -f2- | tr -d '"' ; }
HUB=$(edge_get HUB_HOST)
# The platform account in every workspace: akadmin.
PLATFORM_EMAIL=$(edge_get PLATFORM_ADMIN_EMAIL)
if [ -z "$BASE" ]; then
  [ -n "$HUB" ] || die "--base is required when HUB_HOST is empty in edge/.env"
  BASE=${HUB#*.}
fi
[[ "$BASE" =~ $host_re ]] || die "bad --base: $BASE"
[ -z "$CDOMAIN" ] || [[ "$CDOMAIN" =~ $host_re ]] || die "bad --company-domain: $CDOMAIN"
[ -z "$MAILSUB" ] || [[ "$MAILSUB" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "bad --mail-subdomain: $MAILSUB"
[ -z "$PROFILES" ] || [[ "$PROFILES" =~ ^[a-z,]+$ ]] || die "bad --profiles: $PROFILES"
# "all" may be combined with other profiles, e.g. all,assistant.
case ",$PROFILES," in *,all,*)
  rest=$(printf '%s' ",$PROFILES," | sed -e 's/,all,/,/g' -e 's/^,//' -e 's/,$//')
  PROFILES="crm,chat,booking,flows,sign,invoice,pm,marketing,vault,status,helpdesk,social,tables,rooms,links${rest:+,$rest}" ;;
esac
DOMAIN="$ID.$BASE"
EDGE=${EDGE:-$(edge_get EDGE_HOST || true)}
EDGE=${EDGE:-server.$BASE}
if [ -z "$SHORT" ]; then
  # Initials of up to three words, or the first two letters of one word.
  SHORT=$(echo "$NAME" | awk '{ if (NF > 1) { for (i = 1; i <= NF && i <= 3; i++) printf "%s", substr($i, 1, 1) } else printf "%s", substr($1, 1, 2) }' | tr '[:lower:]' '[:upper:]')
fi
LOCAL=0; case "$DOMAIN" in *.localhost) LOCAL=1 ;; esac

if [ -z "$DIR" ]; then
  if [ -n "${WORKSPACES_DIR:-}" ]; then DIR=$WORKSPACES_DIR
  elif [ -d /srv/workspaces ] && [ -w /srv/workspaces ]; then DIR=/srv/workspaces
  else DIR=$(cd .. && pwd)/workspaces
  fi
fi
WS="$DIR/$ID"
echo "workspace $ID: $NAME ($SHORT) at $DOMAIN -> $WS"

# 1) Folder: a clone of this checkout at the same commit (a release tag on a
#    server, docs/UPDATES.md), pointed at the same upstream so
#    scripts/upgrade-workspace.sh can fetch newer releases.
if [ -d "$WS/.git" ]; then
  echo "keeping existing clone $WS"
else
  mkdir -p "$DIR"
  branch=$(git branch --show-current)
  if [ -n "$branch" ]; then
    git clone -q --branch "$branch" "$PLATFORM" "$WS"
  else
    # Detached at a release tag: the clone checks out the same commit.
    git clone -q "$PLATFORM" "$WS"
    git -C "$WS" -c advice.detachedHead=false checkout -q "$(git rev-parse HEAD)"
  fi
  up=$(git remote get-url origin 2>/dev/null || true)
  [ -z "$up" ] || git -C "$WS" remote set-url origin "$up"
  echo "cloned to $WS"
fi

# 2) .env: fresh secrets, then this workspace's settings.
if [ -f "$WS/.env" ]; then
  echo "keeping existing $WS/.env (only the workspace settings below are refreshed)"
else
  "$WS/scripts/gen-secrets.sh" >/dev/null
  echo "wrote $WS/.env with fresh secrets"
fi
# Set KEY=value, replacing the line (or a commented "# KEY=" line) or appending.
set_env() {
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '
    !done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next }
    { print }
    END { if (!done) print line }' "$WS/.env" > "$tmp"
  cat "$tmp" > "$WS/.env"; rm -f "$tmp"
}
# A plain value from the workspace's .env (the last line wins, as in Compose).
ws_env() { { grep -E "^$1=" "$WS/.env" || true; } | tail -1 | cut -d= -f2- | tr -d '"'; }
set_env WORKSPACE_ID "$ID"
set_env COMPOSE_PROJECT_NAME "$ID"
set_env COMPANY_ID "$ID"
set_env COMPANY_NAME "$NAME"
set_env COMPANY_SHORT "$SHORT"
set_env DOMAIN "$DOMAIN"
[ -z "$HUB" ] || set_env SHELL_HOST "$HUB"
# Notifications: the platform's Web Push key pair, the same in every
# workspace (the hub has one subscription per device).
if [ -n "$HUB" ]; then
  scripts/vapid-keys.sh
  set_env PUSH_VAPID_PUBLIC "$(edge_get PUSH_VAPID_PUBLIC)"
  set_env PUSH_VAPID_PRIVATE "$(edge_get PUSH_VAPID_PRIVATE)"
fi
[ -z "$PLATFORM_EMAIL" ] || set_env AUTHENTIK_BOOTSTRAP_EMAIL "$PLATFORM_EMAIL"
# Invoice Ninja's owner account is the workspace's admin.
[ -z "$ADMIN" ] || set_env INVOICENINJA_ADMIN_EMAIL "$ADMIN"
set_env RELEASE_RING "$RING"
if [ -n "$BRAND_COLOR" ]; then
  [[ "$BRAND_COLOR" =~ ^#?[0-9A-Fa-f]{6}$ ]] || die "--brand-color must be a hex colour like #0e7490"
  set_env BRAND_COLOR "#${BRAND_COLOR#\#}"
fi
if [ -n "$TZ_NAME" ]; then
  [[ "$TZ_NAME" =~ ^(UTC|[A-Z][A-Za-z_]+(/[A-Za-z0-9_+-]+)+)$ ]] || die "--time-zone must be an IANA name like America/New_York"
  set_env TIME_ZONE "$TZ_NAME"
fi
case "$PROFILES" in '') ;; core) set_env COMPOSE_PROFILES "" ;; *) set_env COMPOSE_PROFILES "$PROFILES" ;; esac
EXTRA=""
if [ -n "$CDOMAIN" ]; then
  set_env SIGN_HOST "sign.$CDOMAIN"
  set_env INVOICE_HOST "billing.$CDOMAIN"
  set_env BOOK_HOST "book.$CDOMAIN"
  # Sites on --company-domain may embed the booking pages.
  set_env BOOK_EMBED_ORIGINS "https://$CDOMAIN https://www.$CDOMAIN"
  set_env MKT_HOST "go.$CDOMAIN"
  # Sites on --company-domain may hold Email marketing's forms and focus items.
  set_env MKT_EMBED_ORIGINS "https://$CDOMAIN https://www.$CDOMAIN"
  # ...and may frame Tables' shared views and forms.
  set_env TABLES_EMBED_ORIGINS "https://$CDOMAIN https://www.$CDOMAIN"
  # Mail goes out from a subdomain of --company-domain: --mail-subdomain,
  # else MAIL_SUBDOMAIN in .env, else the one SMTP_FROM already uses, else mail.
  if [ -z "$MAILSUB" ]; then
    MAILSUB=$(ws_env MAIL_SUBDOMAIN)
    if [ -z "$MAILSUB" ]; then
      from=$(ws_env SMTP_FROM)
      case "$from" in no-reply@*."$CDOMAIN") MAILSUB=${from#no-reply@}; MAILSUB=${MAILSUB%".$CDOMAIN"} ;; esac
    fi
    [[ "$MAILSUB" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || MAILSUB=mail
  fi
  set_env MAIL_SUBDOMAIN "$MAILSUB"
  set_env SMTP_FROM "no-reply@$MAILSUB.$CDOMAIN"
  set_env SMTP_FROM_NAME "$NAME"
  EXTRA="sign.$CDOMAIN billing.$CDOMAIN book.$CDOMAIN go.$CDOMAIN"
  # Links' short host home page and unknown codes go to the company's site.
  set_env LINKS_HOME_URL "https://$CDOMAIN"
  # The status page only when its profile is on.
  case ",$PROFILES," in *,status,*)
    set_env STATUS_HOST "status.$CDOMAIN"
    EXTRA="$EXTRA status.$CDOMAIN" ;;
  esac
  # The help desk, likewise; sites on --company-domain may load its chat
  # widget.
  case ",$PROFILES," in *,helpdesk,*)
    set_env HELPDESK_HOST "support.$CDOMAIN"
    set_env HELPDESK_EMBED_ORIGINS "https://$CDOMAIN https://www.$CDOMAIN"
    EXTRA="$EXTRA support.$CDOMAIN" ;;
  esac
fi
if [ -n "$SDOMAIN" ]; then
  [[ "$SDOMAIN" =~ $host_re ]] || die "--short-domain must be a host name like acme.link"
  set_env LINKS_SHORT_HOST "$SDOMAIN"
  EXTRA="${EXTRA:+$EXTRA }$SDOMAIN"
fi
if [ "$LOCAL" = 1 ]; then
  # Docker's gateway address is what Caddy sees locally.
  set_env ADMIN_ALLOW_CIDRS "100.64.0.0/10 fd7a:115c:a1e0::/48 private_ranges"
fi
# Chat's voice and video calls (production only): media goes
# straight to Mattermost on a port of its own, so each workspace gets the
# next free one from 8443 up, and Calls is told the server's public address.
CALLS_PORT=""
if [ "$LOCAL" = 0 ]; then
  CALLS_PORT=$(sed -n 's/^CALLS_PORT=//p' "$WS/.env" | tail -1)
  if [ -z "$CALLS_PORT" ]; then
    used=$(cat "$DIR"/*/.env 2>/dev/null | sed -n 's/^CALLS_PORT=\([0-9]*\)$/\1/p' | sort -n | tail -1)
    CALLS_PORT=$(( ${used:-8442} + 1 ))
  fi
  ip=$(getent ahostsv4 "$EDGE" 2>/dev/null | awk 'NR == 1 { print $1 }')
  if [ -n "$ip" ]; then
    set_env CALLS_PORT "$CALLS_PORT"
    set_env CALLS_PUBLIC_IP "$ip"
    set_env COMPOSE_FILE "compose.yaml:compose.calls.yaml"
  else
    echo "note: $EDGE has no IPv4 address yet, so Chat calls aren't set up; see compose.calls.yaml" >&2
    CALLS_PORT=""
  fi
fi

# 3) DNS on Cloudflare (the zone of --base only; the token can't reach others).
#    Public records only: admin pages use the same names, reached over
#    Tailscale through this server's route (scripts/admin-route.sh).
if [ "$LOCAL" = 0 ] && [ "$DNS" = 1 ]; then
  token=$(edge_get CLOUDFLARE_API_TOKEN)
  [ -n "$token" ] || die "CLOUDFLARE_API_TOKEN is empty in edge/.env (or use --no-dns)"
  # The token goes to curl on stdin, never on the command line.
  cf() { local m=$1 p=$2; shift 2
    printf 'header = "Authorization: Bearer %s"\n' "$token" |
      curl -fsS -K - -X "$m" -H 'Content-Type: application/json' "https://api.cloudflare.com/client/v4$p" "$@"; }
  zone=$(cf GET "/zones?name=$BASE" | sed -n 's/.*"result":\[{"id":"\([0-9a-f]*\)".*/\1/p')
  [ -n "$zone" ] || die "Cloudflare zone $BASE not found with this token"
  for n in "$DOMAIN" "*.$DOMAIN" "crm.$DOMAIN" "*.crm.$DOMAIN"; do
    found=$(cf GET "/zones/$zone/dns_records?name=$(printf '%s' "$n" | sed 's/\*/%2A/')") || die "Cloudflare lookup of $n failed"
    if printf '%s' "$found" | grep '"count":0' >/dev/null; then
      cf POST "/zones/$zone/dns_records" \
        --data "{\"type\":\"CNAME\",\"name\":\"$n\",\"content\":\"$EDGE\",\"proxied\":false,\"ttl\":1,\"comment\":\"workspace $ID\"}" >/dev/null
      echo "DNS: $n -> $EDGE (DNS only)"
    else
      echo "DNS: $n already exists, left as is"
    fi
  done
fi

if [ "$START" = 0 ]; then
  echo; echo "Prepared $WS. Start it with: (cd $WS && docker compose up -d), then re-run this script."
  exit 0
fi

# 4) Start the stack, add it to the front door, then Mautic's one-time setup.
echo "starting the stack (first start pulls images and can take several minutes)..."
(cd "$WS" && docker compose up -d --quiet-pull)

# Front door: list it (replacing any earlier line for this id) and apply,
# before the setups below that reach the workspace's own names over HTTPS.
list=edge/workspaces.list
touch "$list"
tmp=$(mktemp)
awk -v id="$ID" '$1 != id' "$list" > "$tmp"
printf '%-6s %-6s %s%s\n' "$ID" "$ID" "$DOMAIN" "${EXTRA:+  $EXTRA}" >> "$tmp"
cat "$tmp" > "$list"; rm -f "$tmp"
scripts/edge-sync.sh

if (cd "$WS" && docker compose config --services) | grep -x mautic-web >/dev/null; then
  echo "waiting for Mautic, then setting it up..."
  for _ in $(seq 1 60); do
    (cd "$WS" && docker compose exec -T mautic-web true) >/dev/null 2>&1 && break
    sleep 5
  done
  "$WS/scripts/setup-mautic.sh" || echo "note: Mautic setup didn't finish; re-run $WS/scripts/setup-mautic.sh once the stack is up." >&2
fi

# Chat: the launcher bridge plugin (notifications, unread badges).
if (cd "$WS" && docker compose config --services) | grep -x mattermost >/dev/null; then
  "$WS/scripts/setup-chat-notify.sh" || echo "note: the Chat plugin isn't installed; re-run $WS/scripts/setup-chat-notify.sh once Mattermost is up." >&2
fi

# 5) Admins: akadmin is the platform admin; the workspace's admin manages
#    its own people.
if [ -n "$PLATFORM_EMAIL$ADMIN" ]; then
  "$WS/scripts/set-admins.sh" ${PLATFORM_EMAIL:+--platform-email "$PLATFORM_EMAIL"} \
    ${ADMIN:+--admin-email "$ADMIN"} ${ADMIN_NAME:+--admin-name "$ADMIN_NAME"}
fi

# 5a) Help desk: its settings and n8n's API key, before provisioning reads it.
if (cd "$WS" && docker compose config --services) | grep -x helpdesk >/dev/null; then
  "$WS/scripts/setup-helpdesk.sh" || echo "note: the Help desk isn't set up; re-run $WS/scripts/setup-helpdesk.sh, then setup-provisioning.sh." >&2
fi
# Tables: n8n's API key, before provisioning reads it.
if (cd "$WS" && docker compose config --services) | grep -x teable >/dev/null; then
  "$WS/scripts/setup-tables.sh" || echo "note: Tables isn't set up; re-run $WS/scripts/setup-tables.sh, then setup-provisioning.sh." >&2
fi
# Links: its database and API key.
if (cd "$WS" && docker compose config --services) | grep -x links >/dev/null; then
  "$WS/scripts/setup-links.sh" || echo "note: Links isn't set up; re-run $WS/scripts/setup-links.sh." >&2
fi

# 5b) Provisioning: from here on, Authentik decides who has which app and n8n
#     makes the accounts. A new workspace starts live: its
#     admin gets admin access to every app, and the People page adds the rest.
if (cd "$WS" && docker compose config --services) | grep -x n8n >/dev/null; then
  "$WS/scripts/setup-provisioning.sh" --start-live \
    || echo "note: provisioning isn't set up; re-run $WS/scripts/setup-provisioning.sh --start-live once the stack is up." >&2
else
  echo "note: no \"flows\" profile, so no provisioning: app accounts must be made by hand in each app." >&2
fi

# 5b1) Apps that need Chat's team and provisioner account from provisioning:
#      Social (its key pair, owner and workflows), the status page and Deal
#      rooms.
if (cd "$WS" && docker compose config --services) | grep -x social >/dev/null; then
  "$WS/scripts/setup-social.sh" || echo "note: Social isn't set up; re-run $WS/scripts/setup-social.sh --admin-email <the workspace admin's email>." >&2
fi
if (cd "$WS" && docker compose config --services) | grep -x rooms >/dev/null; then
  "$WS/scripts/setup-rooms.sh" || echo "note: Deal rooms isn't set up; re-run $WS/scripts/setup-rooms.sh." >&2
fi
# The status page, then provisioning again and an n8n restart so People's
# roles reach it; waits up to 3 minutes for n8n to answer again.
if (cd "$WS" && docker compose config --services) | grep -x status >/dev/null; then
  if "$WS/scripts/setup-status.sh" && "$WS/scripts/setup-provisioning.sh" && (cd "$WS" && docker compose restart n8n >/dev/null); then
    for _ in $(seq 1 60); do
      (cd "$WS" && docker compose exec -T n8n wget -qO- http://localhost:5678/healthz) >/dev/null 2>&1 && break
      sleep 3
    done
  else
    echo "note: the status page isn't set up; re-run $WS/scripts/setup-status.sh, then setup-provisioning.sh and docker compose restart n8n." >&2
  fi
fi

# 5b2) Chat: the Celebrations channel and bot the launcher posts wins to.
if (cd "$WS" && docker compose config --services) | grep -x mattermost >/dev/null; then
  "$WS/scripts/setup-celebrations.sh" || echo "note: the Celebrations channel isn't set up; re-run $WS/scripts/setup-celebrations.sh." >&2
fi

# 5c) Claude assistant (assistant profile): the MCP server,
#     its Chat bot and the Booking workflow. Keys made by hand in some apps
#     come later (the script lists them).
if (cd "$WS" && docker compose config --services) | grep -x mcp >/dev/null; then
  "$WS/scripts/setup-mcp.sh" || echo "note: the Claude assistant isn't set up; re-run $WS/scripts/setup-mcp.sh." >&2
fi
# 5d) The workspace's brand: BRAND_COLOR until an admin sets
#     People > Branding. Nothing to do without one.
"$WS/scripts/setup-brand.sh" || echo "note: the brand isn't set; re-run $WS/scripts/setup-brand.sh, or set it in People > Branding." >&2

# 6) Local only: containers that call other hosts over HTTPS (OIDC) must
#    trust the front door's local CA.
if [ "$LOCAL" = 1 ] && (cd "$WS" && docker compose config --services) | grep -xE 'documenso|invoiceninja' >/dev/null; then
  "$WS/scripts/trust-local-ca.sh"
fi

cat <<EOF

Workspace $ID is up: https://apps.$DOMAIN${HUB:+  (in the hub: https://$HUB/#$ID)}

Next:
  - Platform admin sign-in (akadmin): its password is AUTHENTIK_BOOTSTRAP_PASSWORD in $WS/.env.
EOF
if [ -z "$HUB" ]; then
  cat <<EOF
  - On the hub's server: add $ID to HUB_OTHER_WORKSPACES in /opt/oss/edge/.env
    (comma-separated), then run scripts/edge-sync.sh there (docs/SERVERS.md).
EOF
fi
if [ -n "$ADMIN" ]; then
  cat <<EOF
  - Send $ADMIN a one-time sign-in link (valid 24 hours). This prints a path;
    the link is https://auth.$DOMAIN followed by it. They then set a password
    in Authentik's settings (gear icon, Change password):
      (cd $WS && docker compose exec authentik-server ak create_recovery_key 1440 $ADMIN)
EOF
fi
if [ -n "$CDOMAIN" ]; then
  cat <<EOF
  - At $CDOMAIN's DNS provider, add CNAME records to $EDGE (DNS only):
      sign  billing  book  go
    Their certificates are issued on first visit once DNS points here.
  - Email: the company verifies $MAILSUB.$CDOMAIN with its own Amazon SES
    or SMTP provider and shares the login (docs/OWN-ACCOUNTS.md). Then,
    from your workstation, with it in the clipboard:
      SES:   pbpaste | scripts/set-smtp.sh $ID - no-reply@$MAILSUB.$CDOMAIN <ssh-host> email-smtp.<region>.amazonaws.com
      other: pbpaste | scripts/set-smtp.sh $ID --user <user> no-reply@$MAILSUB.$CDOMAIN <ssh-host> <smtp host>
  - Optional, from the company's own accounts (docs/OWN-ACCOUNTS.md):
    Unsplash for the home page photo (scripts/set-unsplash.sh) and, with
    the notetaker, its Zoom app (notetaker-sync.sh --zoom-app $ID <client id>).
EOF
fi
if [ -n "$CALLS_PORT" ]; then
  cat <<EOF
  - Chat calls use port $CALLS_PORT. Open it in the firewall, once:
      sudo ufw allow $CALLS_PORT/udp comment 'Chat calls ($ID)'
      sudo ufw allow $CALLS_PORT/tcp comment 'Chat calls ($ID)'
EOF
fi
if [ "$LOCAL" = 1 ]; then
  echo "  - Local: *.localhost names resolve to this machine in Chrome by themselves."
else
  cat <<EOF
  - Admin pages (Authentik admin, n8n, /god-mode, Vaultwarden and Documenso
    /admin) open from any device on the tailnet, by their normal names, once
    this server routes its public addresses over Tailscale (no /etc/hosts):
      scripts/admin-route.sh status
EOF
fi
