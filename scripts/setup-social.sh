#!/usr/bin/env bash
# Set up this workspace's Social media app (TryPost). Safe to re-run.
#
#   scripts/setup-social.sh [--admin-email EMAIL] [--admin-name NAME]
#
# Run it in the workspace folder. Without "social" in COMPOSE_PROFILES it
# does nothing. The admin email defaults to INVOICENINJA_ADMIN_EMAIL (the
# company's admin).
#
# 1. Postgres: the "social" role and database (made by initdb, or here if
#    missing).
# 2. The key pair for API keys and MCP tokens (SOCIAL_PASSPORT_* in .env),
#    made once.
# 3. Starts TryPost, its Redis and the images service (social-images,
#    social-gotenberg).
# 4. The first TryPost user: the company's admin, owner of the company's
#    TryPost workspace. Its email must be the admin's email in Authentik.
#    Then the "Automations" member, whose posts always need approval, and a
#    check of stack/social/automations.php.
# 5. With the flows profile: imports the content workflows
#    (stack/n8n/content) into n8n, switched off.
# 6. With the flows profile: a TryPost API key for the workflows
#    (SOCIAL_FLOWS_API_KEY in .env) and the Social workflows
#    (stack/n8n/provisioning/social). With chat as well: the private ~social channel (the Social owner)
#    and its bot (SOCIAL_CHAT_TOKEN), TryPost's webhook to n8n, and the
#    workflows switched on: alerts, the Monday digest, and "Landed a sale"
#    celebrations to post ideas. With the Automations member working: the
#    private "Social approvals" channel (the bot and the admin) and its
#    workflow, and the Monday weekly posts when n8n has an "Anthropic"
#    credential (made from SOCIAL_ANTHROPIC_API_KEY when missing). With the
#    CRM: X, Instagram and Facebook link fields on companies.
set -euo pipefail
cd "$(dirname "$0")/.."

die() { echo "error: $*" >&2; exit 1; }
note() { echo "  $*"; }
[ -f .env ] || die "no .env here: run this in the workspace folder"

env_raw() { { grep -E "^$1=" .env || true; } | tail -1 | cut -d= -f2- | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//'; }
set_env() {
  local tmp; tmp=$(mktemp)
  awk -v k="$1" -v line="$1=$2" '
    !done && ($0 ~ "^" k "=" || $0 ~ "^# *" k "=") { print line; done = 1; next }
    { print }
    END { if (!done) print line }' .env > "$tmp"
  cat "$tmp" > .env; rm -f "$tmp"
}
dc() { docker compose "$@"; }

admin_email="" admin_name=""
while [ $# -gt 0 ]; do
  case "$1" in
    --admin-email) admin_email=${2:-}; shift 2 ;;
    --admin-name) admin_name=${2:-}; shift 2 ;;
    *) die "unknown option: $1" ;;
  esac
done
running() { dc ps --status running --services 2>/dev/null | grep -x "$1" >/dev/null; }
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q "$1")" 2>/dev/null)" = healthy ]; }

case ",$(env_raw COMPOSE_PROFILES)," in
  *,social,*) ;;
  *) echo "Social is off in this workspace: nothing to set up (add social to COMPOSE_PROFILES in .env to switch it on)"; exit 0 ;;
esac
for k in SOCIAL_DB_PASSWORD SOCIAL_APP_KEY SOCIAL_REVERB_SECRET SOCIAL_ADMIN_PASSWORD SOCIAL_SSO_KEY SOCIAL_RENDER_KEY SOCIAL_AUTOMATIONS_KEY; do
  [ -n "$(env_raw "$k")" ] || die "$k is missing from .env: run scripts/gen-secrets.sh --add-missing"
done

echo "Database..."
running postgres || die "Postgres isn't running"
db_pass=$(env_raw SOCIAL_DB_PASSWORD)
[[ "$db_pass" =~ ^[A-Za-z0-9]+$ ]] || die "SOCIAL_DB_PASSWORD must be letters and digits only"
printf '%s\n' \
  "SELECT 'CREATE ROLE social LOGIN' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'social') \\gexec" \
  "ALTER ROLE social PASSWORD '$db_pass';" \
  "SELECT 'CREATE DATABASE social OWNER social' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'social') \\gexec" |
  dc exec -T postgres psql -q -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null
note "role and database \"social\" ready"

echo "Key pair for API keys and MCP tokens..."
if [ -n "$(env_raw SOCIAL_PASSPORT_PRIVATE_KEY)" ] && [ -n "$(env_raw SOCIAL_PASSPORT_PUBLIC_KEY)" ]; then
  note "already in .env"
else
  tmp=$(mktemp -d)
  openssl genrsa -out "$tmp/private.pem" 4096 2>/dev/null
  openssl rsa -in "$tmp/private.pem" -pubout -out "$tmp/public.pem" 2>/dev/null
  # One line each, newlines as literal \n; single quotes keep Compose from
  # reading anything in them.
  set_env SOCIAL_PASSPORT_PRIVATE_KEY "'$(awk '{printf "%s\\n", $0}' "$tmp/private.pem")'"
  set_env SOCIAL_PASSPORT_PUBLIC_KEY "'$(awk '{printf "%s\\n", $0}' "$tmp/public.pem")'"
  rm -rf "$tmp"
  note "written to .env"
fi

echo "Starting TryPost and the images service..."
if ! out=$(dc up -d --no-deps social-redis social social-gotenberg social-images 2>&1); then
  printf '%s\n' "$out" | tail -5 >&2
  die "couldn't start Social: docker compose up -d social social-images"
fi
for _ in $(seq 1 60); do healthy social && break; sleep 5; done
healthy social || die "TryPost didn't become healthy: docker compose logs social"
note "running"
dc logs social 2>/dev/null | grep -E '^(social-[0-9]+ +\| )?ERROR: (TryPost|stack/social)' | tail -2 | sed 's/^/  /' || true

echo "First user..."
[ -n "$admin_email" ] || admin_email=$(env_raw INVOICENINJA_ADMIN_EMAIL | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")
company=$(env_raw COMPANY_NAME)
[ -n "$admin_email" ] || die "no admin email: pass --admin-email"
# Values go in through the environment, never into the PHP source.
dc exec -T \
  -e OSS_EMAIL="$admin_email" -e OSS_NAME="${admin_name:-Admin}" \
  -e OSS_COMPANY="${company:-Company}" -e OSS_PASSWORD="$(env_raw SOCIAL_ADMIN_PASSWORD)" \
  social php artisan tinker --execute='
    $email = getenv("OSS_EMAIL");
    if (App\Models\User::where("email", $email)->exists()) { echo "exists\n"; return; }
    $u = App\Actions\User\CreateUser::execute(["name" => getenv("OSS_NAME"), "email" => $email,
      "password" => getenv("OSS_PASSWORD"), "email_verified_at" => now()]);
    $u->workspaces()->first()?->update(["name" => getenv("OSS_COMPANY")]);
    echo "created\n";' | sed 's/^/  /'

if running n8n; then
  echo "Content workflows..."
  dc exec -T n8n n8n import:workflow --separate --input=/opt/content >/dev/null 2>&1 \
    && note "imported into n8n (inactive): set their credentials, then switch them on" \
    || note "importing failed: docker compose exec n8n n8n import:workflow --separate --input=/opt/content"
fi

# --- Social in chat: alerts, weekly digest, wins to ideas ----------------------

# Runs PHP in TryPost with OSS_EMAIL set; prints only the lines after "OUT:".
tinker() {
  dc exec -T -e OSS_EMAIL="$admin_email" "$@" social php artisan tinker --execute="$TINKER" 2>/dev/null | sed -n 's/^OUT://p'
}
# The owner's oldest TryPost workspace (the company's).
OWNER='$u = App\Models\User::where("email", getenv("OSS_EMAIL"))->firstOrFail();
  $w = $u->workspaces()->orderBy("workspaces.created_at")->firstOrFail();'

# The Automations member: the weekly posts, chat requests and fixes are made
# as this member, whose posts always need approval. Made through TryPost's
# own invite (no email sent); its email notifications are off.
echo "Automations member..."
bot_email="social-automations@$(env_raw DOMAIN)"
TINKER="$OWNER"'
  Illuminate\Support\Facades\Mail::fake();
  $email = getenv("OSS_BOT_EMAIL");
  $bot = App\Models\User::whereRaw("lower(email) = ?", [strtolower($email)])->first();
  if (! $bot) {
    $bot = App\Actions\User\CreateUser::execute(["name" => "Automations", "email" => $email,
      "password" => Illuminate\Support\Str::random(48), "is_invite" => true]);
  }
  if (! $w->members()->where("users.id", $bot->id)->exists()) {
    auth()->setUser($u);
    $inv = App\Actions\Invite\CreateInvite::execute($w, ["email" => $email, "is_admin" => false, "requires_approval" => true]);
    App\Actions\Invite\AcceptInvite::execute($bot->fresh(), $inv);
  }
  $w->members()->updateExistingPivot($bot->id, ["is_admin" => false, "requires_approval" => true]);
  $bot->notificationPreference()->updateOrCreate([], ["post_published" => false, "post_failed" => false,
    "account_disconnected" => false, "post_note_added" => false, "collaboration" => false]);
  $bot = $bot->fresh();
  echo "OUT:", $bot->requiresApprovalIn($w) ? "ok" : "no", "\n";'
automations_ok=0
if [ "$(tinker -e OSS_BOT_EMAIL="$bot_email")" = ok ]; then
  check=$(dc exec -T -e K="$(env_raw SOCIAL_AUTOMATIONS_KEY)" social sh -c \
    'wget -qO- --header "X-Oss-Automations-Key: $K" "http://127.0.0.1/oss-automations.php?action=check"' 2>/dev/null || true)
  if printf '%s' "$check" | grep -q '"ok":true'; then
    automations_ok=1
    note "\"Automations\" ($bot_email) is a member whose posts need approval"
  else
    echo "  ERROR: the automations endpoint didn't answer as expected: $(printf '%s' "$check" | head -c 300)" >&2
    note "the weekly posts and the approvals channel stay off until this works"
  fi
else
  echo "  ERROR: couldn't make the Automations member in TryPost" >&2
fi

chat_on=0
if dc config --services 2>/dev/null | grep -x mattermost >/dev/null && running mattermost; then chat_on=1; fi
flows_on=0
running n8n && flows_on=1

channel_id="" bot_token="" cele_id="" cele_bot="" approvals_id="" team=""
if [ "$chat_on" = 1 ] && [ "$flows_on" = 1 ]; then
  echo "Chat channel for Social..."
  mm() { dc exec -T mattermost mmctl --local "$@"; }
  field() { python3 -c 'import json,sys
try: d = json.load(sys.stdin)
except ValueError: d = []
for x in (d if isinstance(d, list) else [d]):
    if isinstance(x, dict) and x.get(sys.argv[1]) is not None: print(x[sys.argv[1]])' "$1"; }
  for _ in $(seq 1 40); do mm system status >/dev/null 2>&1 && break; sleep 3; done
  mm system status >/dev/null 2>&1 || die "Mattermost isn't answering"
  team=$(env_raw MCP_CHAT_TEAM)
  [ -n "$team" ] || team=$(mm team list 2>/dev/null | grep -v '^There are' | head -1 | awk '{print $1}' | tr -d ':' || true)
  [ -n "$team" ] || die "Chat has no team yet: run scripts/setup-provisioning.sh first"

  channel_id=$(mm channel search --team "$team" social --json 2>/dev/null | field id | head -1 || true)
  if [ -z "$channel_id" ]; then
    mm channel create --team "$team" --name social --display-name "Social media" --private \
      --purpose "Posts published or failed, the weekly digest and each week's summary" >/dev/null
    channel_id=$(mm channel search --team "$team" social --json | field id | head -1)
    [ -n "$channel_id" ] || die "couldn't create the channel"
    note "created the private channel ~social"
    # Only the Social owner; add the rest of the Social team in Chat.
    social_owner=$(mm user search "$admin_email" --json 2>/dev/null | field username | head -1 || true)
    if [ -n "$social_owner" ]; then
      mm channel users add "$team:social" "$social_owner" >/dev/null 2>&1 || true
      note "$social_owner is in ~social"
    else
      note "no chat account for $admin_email: add the Social team to ~social by hand"
    fi
  else
    note "channel ~social is there"
  fi

  # The bot is made as a user with a random password, then converted.
  if mm bot list --all 2>/dev/null | grep -E '^[a-z0-9]+: social\(' >/dev/null; then
    mm bot enable social >/dev/null 2>&1 || true
  else
    domain=$(env_raw DOMAIN); domain=${domain:-example.invalid}
    mm user create --email "social-bot@$domain" --username social \
      --password "$(openssl rand -hex 24)aA1!" --disable-welcome-email >/dev/null
    mm user convert social --bot >/dev/null
    mm bot update social --display-name "Social" --description "Posts from the Social media app" >/dev/null
    note "created the social bot"
  fi
  mm team users add "$team" social >/dev/null 2>&1 || true
  mm channel users add "$team:social" social >/dev/null 2>&1 || true
  bot_token=$(env_raw SOCIAL_CHAT_TOKEN)
  if [ -z "$bot_token" ] || ! mm token list social 2>/dev/null | grep social-flows >/dev/null; then
    for t in $(mm token list social 2>/dev/null | grep social-flows | cut -d: -f1); do mm token revoke "$t" >/dev/null 2>&1 || true; done
    bot_token=$(mm token generate social social-flows --json 2>/dev/null | field token | head -1)
    [ -n "$bot_token" ] || die "couldn't make a token for the social bot"
    set_env SOCIAL_CHAT_TOKEN "$bot_token"
    note "new token for the social bot"
  fi

  # Reads "Landed a sale" from ~celebrations when that channel is there.
  cele_id=$(mm channel search --team "$team" celebrations --json 2>/dev/null | field id | head -1 || true)
  if [ -n "$cele_id" ]; then
    mm channel users add "$team:celebrations" social >/dev/null 2>&1 || true
    cele_bot=$(mm user search celebrations --json 2>/dev/null | field id | head -1 || true)
    note "wins in ~celebrations become post ideas"
  fi

  # "Social approvals": a private channel with the bot and the Social owner.
  # People added later act on it only if they approve posts in Social.
  if [ "$automations_ok" = 1 ]; then
    approvals_id=$(mm channel search --team "$team" social-approvals --json 2>/dev/null | field id | head -1 || true)
    if [ -z "$approvals_id" ]; then
      mm channel create --team "$team" --name social-approvals --display-name "Social approvals" --private \
        --purpose "Posts waiting for approval: react to approve or fix them, or ask for new posts" >/dev/null
      approvals_id=$(mm channel search --team "$team" social-approvals --json | field id | head -1)
      [ -n "$approvals_id" ] || die "couldn't create the Social approvals channel"
      note "created the private channel Social approvals"
    else
      note "channel Social approvals is there"
    fi
    mm channel users add "$team:social-approvals" social >/dev/null 2>&1 || true
    owner_user=$(mm user search "$admin_email" --json 2>/dev/null | field username | head -1 || true)
    if [ -n "$owner_user" ]; then
      mm channel users add "$team:social-approvals" "$owner_user" >/dev/null 2>&1 || true
      note "$owner_user is in Social approvals"
    else
      note "no chat account for $admin_email: add the approvers to Social approvals by hand"
    fi
  fi
elif [ "$flows_on" = 1 ]; then
  note "no chat in this workspace: the Social alerts, digest and wins workflows stay off"
fi

if [ "$flows_on" = 1 ]; then
  echo "TryPost key for the workflows..."
  key=$(env_raw SOCIAL_FLOWS_API_KEY)
  TINKER="$OWNER"'
    $ok = App\Models\AccessToken::query()->where("user_id", $u->id)->where("workspace_id", $w->id)
      ->where("name", "Automations (n8n)")->where("revoked", false)->exists();
    echo "OUT:", $ok ? "yes" : "no", "\n";'
  if [ -z "$key" ] || [ "$(tinker)" != yes ]; then
    TINKER="$OWNER"'
      App\Models\AccessToken::query()->where("user_id", $u->id)->where("name", "Automations (n8n)")->update(["revoked" => true]);
      $r = App\Actions\ApiKey\IssueApiKey::execute($u, $w, ["name" => "Automations (n8n)"]);
      echo "OUT:", $r["plain_token"], "\n";'
    key=$(tinker)
    [ -n "$key" ] || die "couldn't make a TryPost API key for the workflows"
    set_env SOCIAL_FLOWS_API_KEY "$key"
    note "new key \"Automations (n8n)\" for $admin_email"
  else
    note "key \"Automations (n8n)\" is there"
  fi

  echo "TryPost webhook..."
  endpoint="https://$(env_raw FLOWS_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")/webhook/social-events"
  # Events: created (waiting for approval), published, failed, removed on the network.
  TINKER="$OWNER"'
    $events = ["post.created", "post.published", "post.failed", "post.deleted_on_network"];
    $h = App\Models\Webhook::query()->where("workspace_id", $w->id)->where("endpoint", getenv("OSS_ENDPOINT"))->first();
    $on = getenv("OSS_ON") === "1";
    if (! $h && $on) {
      $h = App\Models\Webhook::query()->create(["workspace_id" => $w->id, "endpoint" => getenv("OSS_ENDPOINT"),
        "events" => $events, "status" => App\Enums\Webhook\Status::Enabled, "signing_secret" => App\Models\Webhook::generateSigningSecret()]);
    } elseif ($h) {
      $h->update(["events" => $events, "status" => $on ? App\Enums\Webhook\Status::Enabled : App\Enums\Webhook\Status::Disabled,
        "consecutive_failures" => 0, "paused_at" => null]);
    }
    echo "OUT:", $h ? $h->signing_secret : "", "\n";'
  secret=$(tinker -e OSS_ENDPOINT="$endpoint" -e OSS_ON="$chat_on")
  if [ "$chat_on" = 1 ]; then
    [ -n "$secret" ] || die "couldn't make the TryPost webhook"
    note "sends post events to $endpoint"
  fi

  # The CRM, for post requests in Social approvals: its key, and Instagram
  # and Facebook link fields on companies (for tags).
  crm_host="" crm_key=""
  case ",$(env_raw COMPOSE_PROFILES)," in
    *,crm,*)
      crm_key=$(env_raw PROVISION_TWENTY_API_KEY)
      crm_host=$(env_raw CRM_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")
      if [ -n "$crm_key" ]; then
        echo "CRM fields for tags..."
        printf 'CRM_HOST=%s\nCRM_KEY=%s\n' "$crm_host" "$crm_key" | dc exec -T n8n node /opt/provisioning/social/setup.js crm-fields 2>&1 | sed 's/^/  companies: /' \
          || note "couldn't add the X, Instagram and Facebook fields to CRM companies"
      fi
      ;;
  esac

  # The n8n credential "Anthropic" the weekly posts and content workflows
  # use, from SOCIAL_ANTHROPIC_API_KEY when there is none yet.
  anthropic_cred=0
  if dc exec -T n8n sh -c 'n8n export:credentials --id=anthropic --output=/tmp/oss-anthropic.json >/dev/null 2>&1; s=$?; rm -f /tmp/oss-anthropic.json; exit $s'; then
    anthropic_cred=1
  elif [ -n "$(env_raw SOCIAL_ANTHROPIC_API_KEY)" ]; then
    SOCIAL_ANTHROPIC_API_KEY=$(env_raw SOCIAL_ANTHROPIC_API_KEY) python3 -c '
import json, os
print(json.dumps([{"id": "anthropic", "name": "Anthropic", "type": "anthropicApi", "data": {"apiKey": os.environ["SOCIAL_ANTHROPIC_API_KEY"]}}]))' |
      dc exec -T n8n sh -c 'umask 077; cat > /home/node/.n8n/social-credentials.json; n8n import:credentials --input=/home/node/.n8n/social-credentials.json >/dev/null 2>&1; s=$?; rm -f /home/node/.n8n/social-credentials.json; exit $s' \
      && anthropic_cred=1 && note "n8n credential \"Anthropic\" made from SOCIAL_ANTHROPIC_API_KEY"
  fi

  echo "Social workflows..."
  automations_key=""
  [ "$automations_ok" = 1 ] && automations_key=$(env_raw SOCIAL_AUTOMATIONS_KEY)
  # Short links in posts when Links runs here.
  links_key=""; links_host=""
  case ",$(env_raw COMPOSE_PROFILES)," in
    *,links,*) links_key=$(env_raw LINKS_API_KEY); links_host=$(env_raw LINKS_SHORT_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/"); links_host=${links_host:-l.$(env_raw DOMAIN)} ;;
  esac
  dc exec -T n8n node /opt/provisioning/social/setup.js write <<EOF >/dev/null
TIME_ZONE=$(env_raw TIME_ZONE)
SOCIAL_HOST=$(env_raw SOCIAL_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")
API_KEY=$key
WEBHOOK_SECRET=$secret
CHAT_HOST=$(env_raw CHAT_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/")
CHAT_TOKEN=$bot_token
CHAT_CHANNEL_ID=$channel_id
CELEBRATIONS_CHANNEL_ID=$cele_id
CELEBRATIONS_BOT_ID=$cele_bot
APPROVALS_CHANNEL_ID=$approvals_id
CHAT_TEAM=$team
RENDER_KEY=$(env_raw SOCIAL_RENDER_KEY)
AUTOMATIONS_KEY=$automations_key
ANTHROPIC_API_KEY=$(env_raw SOCIAL_ANTHROPIC_API_KEY)
ANTHROPIC_MODEL=$(env_raw SOCIAL_ANTHROPIC_MODEL)
CRM_HOST=$crm_host
CRM_KEY=$crm_key
QUOTE_PAGES=$(env_raw SOCIAL_QUOTE_PAGES)
SOURCE_SITES=$(env_raw SOCIAL_SOURCE_SITES)
WEEKLY_MAX_POSTS=$(env_raw SOCIAL_WEEKLY_MAX_POSTS)
WEEKLY_AI_PICTURES=$(env_raw SOCIAL_WEEKLY_AI_PICTURES)
WEEKLY_BLOG_URL=$(env_raw SOCIAL_WEEKLY_BLOG_URL)
LINKS_KEY=$links_key
LINKS_SHORT_HOST=$links_host
EOF
  note "settings written"
  dc exec -T n8n n8n import:workflow --separate --input=/opt/provisioning/social/workflows >/dev/null 2>&1 \
    || die "importing the Social workflows failed"
  if [ "$chat_on" = 1 ]; then
    ids="social-alerts social-digest social-wins"
    [ "$automations_ok" = 1 ] && ids="$ids social-approvals"
    [ "$automations_ok" = 1 ] && [ "$anthropic_cred" = 1 ] && ids="$ids social-weekly"
    for id in $ids; do
      if ! out=$(dc exec -T n8n n8n publish:workflow --id="$id" 2>&1); then
        printf '%s\n' "$out" | grep -iv 'license' | tail -3 >&2
        die "publishing $id failed"
      fi
    done
    dc restart n8n >/dev/null 2>&1   # registers the published schedules and webhook
    note "alerts, Monday digest and wins to ideas are on, in ~social"
    if [ "$automations_ok" = 1 ]; then
      note "Social approvals is on: posts waiting for approval go there"
      if [ "$anthropic_cred" = 1 ]; then
        note "weekly posts are on: on request in Social approvals, and from Monday 7:00 for the following week, waiting for approval"
      else
        note "weekly posts are off: no n8n credential \"Anthropic\" (set SOCIAL_ANTHROPIC_API_KEY and re-run)"
      fi
    fi
  else
    note "imported, switched off"
  fi
fi

cat <<EOF

Done. Open https://$(env_raw SOCIAL_HOST | sed "s/\${DOMAIN}/$(env_raw DOMAIN)/") and sign in through Authentik.
Next: give people Social in People, then invite them from TryPost
(Settings -> Members). Each network needs its developer app (docs/SOCIAL.md).
EOF
