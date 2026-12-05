#!/usr/bin/env bash
# Fill a throwaway workspace with made-up Acme and Globex data in every app,
# and make what scripts/app-checks.sh signs in with (docs/UPGRADE-SAFETY.md).
# Run on its server, as the ubuntu user, from the platform checkout:
#
#   scripts/seed-canary.sh <id>
#
# Only for a workspace with RELEASE_RING=canary (or --force): it adds records
# to every app. Makes the check user in Authentik (scripts/app-checks.sh
# --setup-user), runs provisioning for it, makes it a member in Social and,
# with Vault, registers its vault account, whose email and master password go
# into .env as CHECKS_VAULT_EMAIL and CHECKS_VAULT_PASSWORD.
# Running it again adds the records again.
set -euo pipefail
cd "$(dirname "$0")/.."
PLATFORM=$(pwd)
WORKSPACES_DIR=${WORKSPACES_DIR:-/srv/workspaces}
LIST=${WORKSPACES_LIST:-$PLATFORM/edge/workspaces.list}
die() { echo "seed-canary: $*" >&2; exit 1; }

ID=${1:-}; FORCE=0
[ "${2:-}" != --force ] || FORCE=1
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "usage: $0 <id> [--force]"
WS="$WORKSPACES_DIR/$ID"
[ -f "$WS/.env" ] || die "no workspace at $WS"
dc() { (cd "$WS" && docker compose "$@"); }
env_get() { grep -E "^$1=" "$WS/.env" | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//'; }
[ "$(env_get RELEASE_RING || true)" = canary ] || [ "$FORCE" = 1 ] || die "$ID isn't in the canary ring (RELEASE_RING=canary); --force to seed it anyway"
PROJECT=$(awk -v id="$ID" '$1 == id { print $2; exit }' "$LIST" 2>/dev/null || true)
case "$PROJECT" in ''|-) PROJECT=$(env_get COMPOSE_PROJECT_NAME || true); PROJECT=${PROJECT:-$ID} ;; esac
# shellcheck source=lib/apps.sh
. "$PLATFORM/scripts/lib/apps.sh"

echo "== check user"
"$PLATFORM/scripts/app-checks.sh" "$ID" --setup-user --app authentik --read-only | grep -E '^(made|updated)|authentik +sign-in' || true
# Its accounts in the apps, from provisioning.
if (cd "$WS" && docker compose ps --services --status running) | grep -qx n8n; then
  (cd "$WS" && scripts/setup-provisioning.sh --sync-now) >/dev/null 2>&1 || true
  echo "provisioning synced"
fi

# Social (TryPost): the check user, a member of the company's workspace
# through TryPost's own invite (no email sent).
if (cd "$WS" && docker compose ps --services --status running) | grep -qx social; then
  dc exec -T -e OSS_CHECK_EMAIL="checks@$(env_get DOMAIN)" social php artisan tinker --execute='
    Illuminate\Support\Facades\Mail::fake();
    $u = App\Models\User::orderBy("created_at")->firstOrFail();
    $w = $u->workspaces()->orderBy("workspaces.created_at")->firstOrFail();
    $email = getenv("OSS_CHECK_EMAIL");
    $me = App\Models\User::whereRaw("lower(email) = ?", [strtolower($email)])->first();
    if (! $me) {
      $me = App\Actions\User\CreateUser::execute(["name" => "Upgrade checks", "email" => $email,
        "password" => Illuminate\Support\Str::random(48), "is_invite" => true]);
    }
    if (! $w->members()->where("users.id", $me->id)->exists()) {
      auth()->setUser($u);
      $inv = App\Models\Invite::whereRaw("lower(email) = ?", [strtolower($email)])->whereNull("accepted_at")->first()
        ?? App\Actions\Invite\CreateInvite::execute($w, ["email" => $email, "is_admin" => false, "requires_approval" => true]);
      App\Actions\Invite\AcceptInvite::execute($me->fresh(), $inv);
    }
    echo "OUT:", $w->members()->where("users.id", $me->id)->exists() ? "a member" : "not a member", "\n";' 2>/dev/null | sed -n 's/^OUT:/social: the check user is /p'
fi

echo "== data"
out=$(ws_node stack/rooms/e2e/seed.mjs 2>&1) && rc=0 || rc=$?
grep -v '^VAULT ' <<<"$out" || true
if v=$(grep '^VAULT ' <<<"$out"); then
  read -r _ email password <<<"$v"
  tmp=$(mktemp); grep -vE '^CHECKS_VAULT_(EMAIL|PASSWORD)=' "$WS/.env" > "$tmp" || true
  printf 'CHECKS_VAULT_EMAIL=%s\nCHECKS_VAULT_PASSWORD=%s\n' "$email" "$password" >> "$tmp"
  cat "$tmp" > "$WS/.env"; rm -f "$tmp"
  echo "vault check account in .env (CHECKS_VAULT_EMAIL, CHECKS_VAULT_PASSWORD)"
fi
exit "$rc"
