#!/usr/bin/env bash
# Provisioning: Authentik decides who has which app (groups app-<app> and
# app-<app>-admin); n8n creates, updates and deactivates the accounts in each
# app to match, and never deletes anyone.
#
#   scripts/setup-provisioning.sh              set up or refresh; keeps the switches below
#   scripts/setup-provisioning.sh --live [app]     start changing the apps (all, or one app)
#   scripts/setup-provisioning.sh --dry-run [app]  only report what would change
#   scripts/setup-provisioning.sh --pause <app>    leave one app alone; --resume <app>
#   scripts/setup-provisioning.sh --allow-bulk     lift the deactivation limit for one hour
#   scripts/setup-provisioning.sh --sync-now       sync everyone now and say what happened
#   scripts/setup-provisioning.sh --status
#   (setup only) --no-seed: don't put today's people into app groups
#
# Apps: crm chat booking sign invoice pm marketing vault status helpdesk tables social
# (as in COMPOSE_PROFILES).
# Run in the workspace folder with the stack up; needs the "flows" profile
# (n8n). Safe to re-run.
#
# First run on a workspace that already has people: it starts in dry run and
# puts everyone (except the platform admin) into the groups of the apps
# they can use today, admins as app admins, so nobody loses access. Check
# the People page in the launcher, remove what people shouldn't have, then
# run --live. scripts/new-workspace.sh runs it with --live.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

ACTION=setup; APP=""; SEED=1; LIVE_ON_SETUP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --live|--dry-run) ACTION=${1#--}; if [ $# -gt 1 ] && [[ "$2" != --* ]]; then APP=$2; shift; fi; shift ;;
    --pause|--resume) ACTION=${1#--}; APP=${2:-}; [ -n "$APP" ] || die "$1 needs an app (e.g. chat)"; shift 2 ;;
    --allow-bulk|--sync-now|--status) ACTION=${1#--}; shift ;;
    --no-seed) SEED=0; shift ;;
    --start-live) LIVE_ON_SETUP=1; shift ;;   # used by new-workspace.sh
    -h|--help) usage 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[ -z "$APP" ] || [[ "$APP" =~ ^(crm|chat|booking|sign|invoice|pm|marketing|vault|status|helpdesk|tables|social)$ ]] || die "unknown app $APP"
[ -f .env ] || die "no .env here: run this in the workspace folder"

# .env values, with ${OTHER} references expanded (e.g. admin@${DOMAIN}).
env_raw() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
env_get() {
  local v; v=$(env_raw "$1")
  local i=0
  while [[ "$v" =~ \$\{([A-Z0-9_]+)\} ]] && [ $i -lt 5 ]; do
    v=${v//"\${${BASH_REMATCH[1]}}"/$(env_raw "${BASH_REMATCH[1]}")}
    i=$((i + 1))
  done
  printf '%s' "$v"
}

dc() { docker compose "$@"; }
running() { dc ps --status running --services 2>/dev/null | grep -x "$1" >/dev/null; }
n8n_node() { dc exec -T n8n node "$@"; }
settings() { n8n_node /opt/provisioning/setup/settings.js "$@"; }

if ! running n8n; then
  # Just switched on (flows newly in COMPOSE_PROFILES): start it here.
  case ",$(env_raw COMPOSE_PROFILES)," in
    *,flows,*) echo "Starting n8n (first start takes a minute)..."; dc up -d --quiet-pull n8n >/dev/null 2>&1 || true
               for _ in $(seq 1 60); do running n8n && n8n_node -e 1 >/dev/null 2>&1 && break; sleep 3; done ;;
  esac
  running n8n || die "n8n isn't running. Provisioning needs the \"flows\" profile: add flows to COMPOSE_PROFILES in .env, then docker compose up -d"
fi

# --- switches (no setup) ------------------------------------------------------
case "$ACTION" in
  live|dry-run)
    on=$([ "$ACTION" = dry-run ] && echo true || echo false)
    if [ -n "$APP" ]; then settings app "$APP" "{\"dryRun\": $on}"
    else settings set "{\"dryRun\": $on}"
      # Going live everywhere also clears per-app dry runs.
      [ "$on" = false ] && settings set '{"apps": {}}' >/dev/null
    fi
    settings status; exit 0 ;;
  pause|resume)
    settings app "$APP" "{\"paused\": $([ "$ACTION" = pause ] && echo true || echo false)}"
    settings status; exit 0 ;;
  allow-bulk)
    until=$(date -u -v+1H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
    settings set "{\"bulkOkUntil\": \"$until\"}"
    echo "Bulk deactivation allowed until $until (UTC). Run --sync-now or wait for the hourly sync."; exit 0 ;;
  status) settings status; exit 0 ;;
  sync-now)
    echo "Syncing (Provision · Sync)..."
    # A second n8n process for one run: its own ports, so it doesn't clash
    # with the running n8n.
    dc exec -T -e N8N_RUNNERS_BROKER_PORT=5699 -e N8N_PORT=5698 n8n n8n execute --id=provision-sync --rawOutput 2>/dev/null |
      n8n_node /opt/provisioning/setup/report.js
    exit 0 ;;
esac

# --- setup --------------------------------------------------------------------
echo "Provisioning setup for $(env_get COMPANY_NAME) ($(env_get DOMAIN))"

# 1) Secrets added since this .env was written, then apply config changes
#    (new env for Authentik, n8n, Mattermost, Vaultwarden; Compose only
#    recreates what changed).
added=$(scripts/gen-secrets.sh --add-missing)
case "$added" in added:*) note ".env: $added" ;; esac
echo "Applying configuration (recreates only changed containers)..."
dc up -d --quiet-pull >/dev/null
# Loads the current Caddyfile into the running Caddy, which doesn't watch it
# (graceful; a bad file leaves the running config in place).
running caddy && { dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
  || die "Caddy refused the new Caddyfile (see: docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile)"; }
for _ in $(seq 1 60); do running n8n && n8n_node -e 1 >/dev/null 2>&1 && break; sleep 3; done

# 2) Settings first (Authentik check needs them), then each app's part.
ENV_LINES=$(
  for k in WORKSPACE_ID COMPANY_NAME COMPOSE_PROFILES AUTH_HOST APPS_HOST CHAT_HOST VAULT_HOST INVOICE_HOST MKT_HOST BOOK_HOST PM_HOST CRM_HOST \
           PROVISION_AK_TOKEN VAULTWARDEN_ADMIN_TOKEN INVOICENINJA_ADMIN_EMAIL INVOICENINJA_ADMIN_PASSWORD \
           MAUTIC_API_PASSWORD SMTP_PASSWORD SMTP_FROM SSO_BRIDGE_KEY HELPDESK_HOST HELPDESK_API_TOKEN TABLES_HOST TABLES_API_KEY TABLES_SPACE_ID TABLES_ANTHROPIC_API_KEY TABLES_AI_URL TABLES_CHAT_TOKEN TIME_ZONE \
           PROVISION_TWENTY_API_KEY DOCUMENSO_ORGANISATION ROOMS_HOST ROOMS_API_KEY SOCIAL_HOST SOCIAL_AUTOMATIONS_KEY; do
    printf '%s=%s\n' "$k" "$(env_get "$k")"
  done
  printf 'ALERT_EMAILS=%s\n' "$(env_get AUTHENTIK_BOOTSTRAP_EMAIL)"
  printf 'MAUTIC_PROTECTED=%s\n' "$(env_get MAUTIC_ADMIN_EMAIL)"
  if [ "$LIVE_ON_SETUP" = 1 ]; then printf 'START_LIVE=1\n'; fi
)
write_settings() { { printf '%s\n' "$ENV_LINES"; printf '%s\n' "$@"; } | settings write >/dev/null; }
write_settings

echo "Authentik..."
ok=0
for _ in $(seq 1 40); do
  if n8n_node /opt/provisioning/setup/apps.js authentik 2>/dev/null; then ok=1; break; fi
  sleep 5   # the blueprint (stack-provisioning.yaml) applies shortly after Authentik starts
done
[ "$ok" = 1 ] || { n8n_node /opt/provisioning/setup/apps.js authentik || true; die "n8n can't read Authentik yet; re-run in a minute"; }

EXTRA=()

# Chat: a team for the workspace, and the "provisioner" account n8n uses.
if running mattermost; then
  echo "Chat (Mattermost)..."
  mm() { dc exec -T mattermost mmctl --local "$@"; }
  for _ in $(seq 1 40); do mm system status >/dev/null 2>&1 && break; sleep 3; done
  team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
  if [ -z "$team" ]; then
    team=$(env_get WORKSPACE_ID)
    mm team create --name "$team" --display-name "$(env_get COMPANY_NAME)" >/dev/null
    note "created team $team"
  fi
  if ! mm user search provisioner 2>/dev/null | grep '^username: provisioner' >/dev/null; then
    mm user create --email "provisioner@$(env_get DOMAIN)" --username provisioner \
      --password "$(openssl rand -hex 24)aA1!" --system-admin --disable-welcome-email >/dev/null
    note "created account provisioner (system admin; nobody knows its password)"
  fi
  mm team users add "$team" provisioner >/dev/null 2>&1 || true
  if n8n_node /opt/provisioning/setup/apps.js mattermost >/dev/null 2>&1; then
    note "token works"
  else
    # Revoke earlier provisioning tokens, then make a new one.
    for t in $(mm token list provisioner 2>/dev/null | grep 'n8n-provisioning' | cut -d: -f1); do mm token revoke "$t" >/dev/null 2>&1 || true; done
    tok=$(mm token generate provisioner n8n-provisioning --json 2>/dev/null | sed -n 's/.*"token": *"\([a-z0-9]*\)".*/\1/p' | head -1)
    [ -n "$tok" ] || die "couldn't make a Mattermost token"
    EXTRA+=("MATTERMOST_TOKEN=$tok")
    note "new access token for provisioner"
  fi
  EXTRA+=("MATTERMOST_TEAM=$team")
fi

# Email marketing: API on (basic auth), the Member role, the mautic-api user,
# and SAML's first sign-in gets Member instead of Administrator.
if running mautic-web && dc exec -T -u www-data mautic-web php -r 'include "/var/www/html/config/local.php"; exit(empty($parameters["site_url"]) ? 1 : 0);' 2>/dev/null; then
  echo "Email marketing (Mautic)..."
  mphp() { dc exec -T -u www-data mautic-web "$@"; }
  mphp php -r '
    $file = "/var/www/html/config/local.php"; include $file;
    if (empty($parameters["api_enabled"]) || empty($parameters["api_enable_basic_auth"])) {
      $parameters["api_enabled"] = true; $parameters["api_enable_basic_auth"] = true;
      file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
      echo "  API switched on\n";
    }'
  mphp php /var/www/html/bin/console cache:clear >/dev/null 2>&1 || true
  roles=$(printf 'MKT_HOST=%s\nDOMAIN=%s\nMAUTIC_ADMIN_PASSWORD=%s\nMAUTIC_API_PASSWORD=%s\n' \
    "$(env_get MKT_HOST)" "$(env_get DOMAIN)" "$(env_get MAUTIC_ADMIN_PASSWORD)" "$(env_get MAUTIC_API_PASSWORD)" |
    n8n_node /opt/provisioning/setup/apps.js mautic)
  member=$(printf '%s\n' "$roles" | sed -n 's/^MAUTIC_MEMBER_ROLE=//p')
  [ -n "$member" ] || die "couldn't set up Mautic's Member role"
  while IFS= read -r l; do EXTRA+=("$l"); done <<< "$roles"
  mphp env ROLE="$member" php -r '
    $file = "/var/www/html/config/local.php"; include $file;
    if (($parameters["saml_idp_default_role"] ?? null) != (int) getenv("ROLE")) {
      $parameters["saml_idp_default_role"] = (int) getenv("ROLE");
      file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
      echo "  first SAML sign-in now gets the Member role\n";
    }'
  mphp php /var/www/html/bin/console cache:clear >/dev/null 2>&1 || true
  note "role Member, user mautic-api"
fi

# Booking and Sign: database roles that may only lock/unlock users.
db_role() {   # db role password grants needs-table [schema]
  local db=$1 role=$2 pass=$3 grants=$4 table=$5 schema=${6:-public}
  # Only once the app has created its tables (first start).
  dc exec -T postgres psql -U postgres -d "$db" -Atc "select 1 from information_schema.tables where table_schema = '$schema' and table_name = '$table'" 2>/dev/null | grep 1 >/dev/null || return 1
  # Through stdin, so the password never appears in a process list.
  printf '%s\n' \
    "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$role') THEN CREATE ROLE $role LOGIN; END IF; END \$\$;" \
    "ALTER ROLE $role WITH LOGIN PASSWORD '$pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;" \
    "GRANT CONNECT ON DATABASE $db TO $role;" \
    "GRANT USAGE ON SCHEMA $schema TO $role;" \
    "$grants" | dc exec -T postgres psql -q -U postgres -d "$db" -v ON_ERROR_STOP=1 >/dev/null
}
# Branding: the few columns n8n's "Brand · apply" sets, on
# top of a role db_role made. Separate, so an app whose columns have moved
# keeps its provisioning: branding just reports that app as failing.
brand_grants() {   # db role grants label
  printf '%s\n' "$3" | dc exec -T postgres psql -q -U postgres -d "$1" -v ON_ERROR_STOP=1 >/dev/null 2>&1 \
    && note "branding: $4" || note "branding: couldn't allow $4 (columns not found; check after the app's update)"
}
# Appearance: the theme column n8n's "Appearance · apply"
# sets for one person, the same way.
appearance_grants() {   # db grants label
  printf '%s\n' "$2" | dc exec -T postgres psql -q -U postgres -d "$1" -v ON_ERROR_STOP=1 >/dev/null 2>&1 \
    && note "appearance: $3" || note "appearance: couldn't allow $3 (columns not found; check after the app's update)"
}
if running calcom || dc ps --services 2>/dev/null | grep -x calcom >/dev/null; then
  if db_role calcom prov_calcom "$(env_get PROVISION_CALCOM_DB_PASSWORD)" \
      'GRANT SELECT (id, email, username, name, locked, role) ON users TO prov_calcom; GRANT UPDATE (locked, role) ON users TO prov_calcom;
       REVOKE ALL ON "Team", "Membership" FROM prov_calcom; REVOKE ALL ON SEQUENCE "Membership_id_seq" FROM prov_calcom;' users; then
    # Revokes the team rights.
    echo "Booking (cal.diy)..."; note "database role prov_calcom (users: read; locked, role: change)"
    brand_grants calcom prov_calcom 'GRANT SELECT (id) ON users TO prov_calcom; GRANT UPDATE ("brandColor", "darkBrandColor") ON users TO prov_calcom;' "people's brand colours"
    appearance_grants calcom 'GRANT UPDATE ("appTheme") ON users TO prov_calcom;' "each person's app theme"
    # One sign-in: every Booking account gets the password
    # only sso-bridge can work out (the same formula as bookingPassword() in
    # stack/sso-bridge/bridge.mjs), so the bridge can sign them in. A password
    # someone set themselves is replaced.
    # New accounts are made by the bridge with it already.
    # Not for accounts with two-factor on (Cal.com admins must have it): the
    # bridge can't answer a two-factor prompt, so they keep their own password
    # and sign in on Cal.com's page when the bridge can't.
    key=$(env_get SSO_BRIDGE_KEY)
    if [[ "$key" =~ ^[A-Za-z0-9]{16,}$ ]]; then
      pw="substr(encode(hmac('calcom-pw' || chr(10) || lower(u.email), '$key', 'sha256'), 'hex'), 1, 40) || 'Aa1!'"
      n=$(printf '%s\n' \
        "CREATE EXTENSION IF NOT EXISTS pgcrypto;" \
        "UPDATE \"UserPassword\" p SET hash = crypt($pw, gen_salt('bf', 12)) FROM users u WHERE p.\"userId\" = u.id AND NOT u.\"twoFactorEnabled\" RETURNING 1;" \
        "INSERT INTO \"UserPassword\" (\"userId\", hash) SELECT u.id, crypt($pw, gen_salt('bf', 12)) FROM users u WHERE NOT u.\"twoFactorEnabled\" AND NOT EXISTS (SELECT 1 FROM \"UserPassword\" p WHERE p.\"userId\" = u.id) RETURNING 1;" |
        dc exec -T postgres psql -q -At -U postgres -d calcom -v ON_ERROR_STOP=1 | grep -c '^1$' || true)
      note "sign-in through Authentik (sso-bridge): $n account(s) set up"
      # Turns off Cal.com's own email verification: the bridge makes accounts
      # for people Authentik already vouched for.
      printf '%s\n' "UPDATE \"Feature\" SET enabled = false, \"updatedAt\" = now() WHERE slug = 'email-verification' AND enabled;" |
        dc exec -T postgres psql -q -At -U postgres -d calcom -v ON_ERROR_STOP=1 >/dev/null &&
        note "Cal.com email verification off (Authentik checks emails)"
    fi
  fi
fi
if running documenso || dc ps --services 2>/dev/null | grep -x documenso >/dev/null; then
  if db_role documenso prov_documenso "$(env_get PROVISION_DOCUMENSO_DB_PASSWORD)" \
      'GRANT SELECT (id, email, name, disabled) ON "User" TO prov_documenso; GRANT UPDATE (disabled) ON "User" TO prov_documenso; GRANT SELECT ("userId"), DELETE ON "Session" TO prov_documenso;' User; then
    echo "Sign (Documenso)..."; note "database role prov_documenso (users: read; disabled: change; sessions: end)"
    brand_grants documenso prov_documenso 'GRANT SELECT (id, "brandingColors", "brandingLogo"), UPDATE ("brandingEnabled", "brandingColors", "brandingLogo") ON "OrganisationGlobalSettings" TO prov_documenso;' "the organisation's branding colours and logo"
    # Organisation members: add and remove people in DOCUMENSO_ORGANISATION.
    org=$(env_get DOCUMENSO_ORGANISATION)
    printf '%s\n' 'GRANT SELECT (id, type, name, url, "ownerUserId") ON "Organisation" TO prov_documenso;
      GRANT SELECT (id, "organisationId", type, "organisationRole") ON "OrganisationGroup" TO prov_documenso;
      GRANT SELECT (id, "userId", "organisationId"), INSERT (id, "createdAt", "updatedAt", "userId", "organisationId"), DELETE ON "OrganisationMember" TO prov_documenso;
      GRANT INSERT (id, "groupId", "organisationMemberId") ON "OrganisationGroupMember" TO prov_documenso;' \
      | dc exec -T postgres psql -q -U postgres -d documenso -v ON_ERROR_STOP=1 >/dev/null 2>&1 \
      && note "organisation members: add, remove (${org:-off: DOCUMENSO_ORGANISATION is empty})" \
      || note "organisation: couldn't allow adding members (columns not found; check after the app's update)"
  fi
fi
# Status page (Kener): roles and on/off follow People.
if [ -n "$(env_get PROVISION_KENER_DB_PASSWORD)" ] && { running status || dc ps --services 2>/dev/null | grep -x status >/dev/null; }; then
  if db_role kener prov_kener "$(env_get PROVISION_KENER_DB_PASSWORD)" \
      'GRANT SELECT (id, email, name, is_active, auth_provider) ON users TO prov_kener; GRANT UPDATE (is_active, updated_at) ON users TO prov_kener;
       GRANT SELECT (roles_id, users_id), INSERT (roles_id, users_id), DELETE ON users_roles TO prov_kener;' users; then
    echo "Status page (Kener)..."; note "database role prov_kener (users: read, switch on/off; roles: add, remove)"
    brand_grants kener prov_kener 'GRANT SELECT (key, value), UPDATE (value) ON site_data TO prov_kener;' "its accent colours, logo and favicon"
  fi
fi
if dc ps --services 2>/dev/null | grep -x plane-api >/dev/null; then
  if db_role plane prov_plane "$(env_get PROVISION_PLANE_DB_PASSWORD)" \
      'GRANT SELECT (id, email, display_name, is_bot) ON users TO prov_plane;
       GRANT SELECT (id, slug, deleted_at, created_at) ON workspaces TO prov_plane;
       GRANT SELECT (id, workspace_id, member_id, role, is_active, deleted_at), UPDATE (role, is_active, updated_at) ON workspace_members TO prov_plane;
       GRANT SELECT (id, workspace_id, email, role, deleted_at), INSERT, UPDATE (role, deleted_at, updated_at) ON workspace_member_invites TO prov_plane;' users; then
    echo "Projects (Plane)..."; note "database role prov_plane (members: read, activate/deactivate, role; invitations: add, withdraw)"
    appearance_grants plane 'GRANT SELECT (id, user_id, theme), UPDATE (theme) ON profiles TO prov_plane;' "each person's theme"
  else
    echo "Projects (Plane): not started yet (no tables); re-run once it is up"
  fi
fi
if dc ps --services 2>/dev/null | grep -x twenty-server >/dev/null; then
  if db_role twenty prov_twenty "$(env_get PROVISION_TWENTY_DB_PASSWORD)" \
      'GRANT SELECT (id, "inviteHash", "isPublicInviteLinkEnabled", "activationStatus") ON core.workspace TO prov_twenty;
       GRANT SELECT (id, "userId", "workspaceId", "deletedAt") ON core."userWorkspace" TO prov_twenty;
       GRANT SELECT (id, email, "firstName", "lastName", "deletedAt") ON core."user" TO prov_twenty;
       GRANT SELECT (id, "roleId", "userWorkspaceId") ON core."roleTarget" TO prov_twenty;
       GRANT SELECT (id, label, "workspaceId") ON core.role TO prov_twenty;
       GRANT SELECT (id, "workspaceId", type, context, "expiresAt", "deletedAt", "revokedAt"), INSERT,
             UPDATE (context, "deletedAt", "updatedAt") ON core."appToken" TO prov_twenty;' user core; then
    echo "CRM (Twenty)..."; note "database role prov_twenty (members: read; invitations: add, change role, withdraw)"
    # One schema per CRM workspace: a workspace made later needs this run
    # again (its people's CRM theme reports an error until then).
    appearance_grants twenty 'DO $do$ DECLARE s text; BEGIN
      FOR s IN SELECT nspname FROM pg_namespace WHERE nspname ~ $r$^workspace_[a-z0-9]+$$r$ LOOP
        EXECUTE format($f$GRANT USAGE ON SCHEMA %I TO prov_twenty$f$, s);
        EXECUTE format($f$GRANT SELECT (id, "userEmail"), UPDATE ("colorScheme") ON %I."workspaceMember" TO prov_twenty$f$, s);
      END LOOP; END $do$;' "each member's colour scheme"
  fi
fi

# App gate (Caddy forward-auth): a person's groups are fixed when their gate
# sign-in starts, for up to 12 hours. So when their apps change, n8n ends just
# those sign-ins; their Authentik sign-in stays, and the next page load picks
# up the new groups without a password. The role may only call this function
# (owned by Authentik's own role); it can't read the sessions, which hold tokens.
echo "App gate sign-ins (Authentik)..."
printf '%s\n' \
  "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'prov_authentik') THEN CREATE ROLE prov_authentik LOGIN; END IF; END \$\$;" \
  "ALTER ROLE prov_authentik WITH LOGIN PASSWORD '$(env_get PROVISION_AUTHENTIK_DB_PASSWORD)' NOSUPERUSER NOCREATEDB NOCREATEROLE;" \
  "GRANT CONNECT ON DATABASE authentik TO prov_authentik;" \
  "GRANT USAGE ON SCHEMA public TO prov_authentik;" \
  "CREATE OR REPLACE FUNCTION public.oss_end_proxy_sessions(p_username text) RETURNS integer
     LANGUAGE sql SECURITY DEFINER SET search_path = public AS
     \$f\$ WITH d AS (DELETE FROM authentik_providers_proxy_proxysession
                    WHERE session_data -> 'claims' ->> 'preferred_username' = p_username RETURNING 1)
         SELECT count(*)::int FROM d \$f\$;" \
  "ALTER FUNCTION public.oss_end_proxy_sessions(text) OWNER TO authentik;" \
  "REVOKE ALL ON FUNCTION public.oss_end_proxy_sessions(text) FROM PUBLIC;" \
  "GRANT EXECUTE ON FUNCTION public.oss_end_proxy_sessions(text) TO prov_authentik;" |
  dc exec -T postgres psql -q -U postgres -d authentik -v ON_ERROR_STOP=1 >/dev/null
note "database role prov_authentik (may only end a person's gate sign-ins)"

# 3) Settings with what the app steps produced.
write_settings "${EXTRA[@]+"${EXTRA[@]}"}"

# 4) n8n: credentials (webhook secret, SMTP, the two databases) and workflows.
echo "n8n workflows..."
{
  printf 'PROVISION_WEBHOOK_SECRET=%s\n' "$(env_get PROVISION_WEBHOOK_SECRET)"
  for k in SMTP_HOST SMTP_PORT SMTP_USER SMTP_PASSWORD PROVISION_CALCOM_DB_PASSWORD PROVISION_DOCUMENSO_DB_PASSWORD PROVISION_KENER_DB_PASSWORD \
           PROVISION_PLANE_DB_PASSWORD PROVISION_TWENTY_DB_PASSWORD PROVISION_AUTHENTIK_DB_PASSWORD; do
    printf '%s=%s\n' "$k" "$(env_get "$k")"
  done
} | n8n_node /opt/provisioning/setup/credentials.js
dc exec -T n8n sh -c 'n8n import:credentials --input=/home/node/.n8n/provisioning/credentials.json >/dev/null 2>&1; s=$?; rm -f /home/node/.n8n/provisioning/credentials.json; exit $s' \
  || die "importing n8n credentials failed"
dc exec -T n8n n8n import:workflow --separate --input=/opt/workflows >/dev/null 2>&1 || die "importing n8n workflows failed"
for f in stack/n8n/workflows/*.json; do
  id=$(basename "$f" .json)
  if ! out=$(dc exec -T n8n n8n publish:workflow --id="$id" 2>&1); then
    printf '%s\n' "$out" | grep -iv 'license' | tail -3 >&2
    die "publishing $id failed"
  fi
done
note "$(ls stack/n8n/workflows/*.json | wc -l | tr -d ' ') workflows imported and published; Authentik's changes now reach n8n"

# 5) First run: today's people keep the apps they have.
if [ "$SEED" = 1 ]; then
  printf 'PEOPLE_AK_TOKEN=%s\n' "$(env_get PEOPLE_AK_TOKEN)" | n8n_node /opt/provisioning/setup/apps.js seed
fi

echo
settings status
cat <<EOF

Next:
  - See what a sync would do:   scripts/setup-provisioning.sh --sync-now
  - Each person's apps and their status: the People page in the launcher.
  - When it looks right:         scripts/setup-provisioning.sh --live
EOF
