#!/usr/bin/env bash
# Set this workspace's two kinds of admin in Authentik.
#
#   scripts/set-admins.sh [--platform-email you@example.com] [--admin-email jane@acme.example] [--admin-name "Jane Doe"]
#
#   --platform-email  email of akadmin, the platform superuser account
#                     (sign-in settings and support)
#   --admin-email     the workspace admin: a user (username = this email) in
#                     group "admins" (manages the workspace's people only).
#                     Created if missing; an existing one is left active and
#                     put in "admins". A new one has no password yet.
#   --admin-name      their full name (new users only; default: the email)
#
# Run in the workspace folder, with the stack running. Safe to re-run. Then
# give each new admin a one-time link to set their password:
#   docker compose exec authentik-server ak create_recovery_key 1440 <username>
set -euo pipefail
cd "$(dirname "$0")/.."

PLATFORM=""; ADMIN=""; NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --platform-email) PLATFORM=${2:-}; shift 2 ;;
    --admin-email) ADMIN=${2:-}; shift 2 ;;
    --admin-name) NAME=${2:-}; shift 2 ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
email_re='^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
[ -z "$PLATFORM" ] || [[ "$PLATFORM" =~ $email_re ]] || { echo "bad --platform-email" >&2; exit 1; }
[ -z "$ADMIN" ] || [[ "$ADMIN" =~ $email_re ]] || { echo "bad --admin-email" >&2; exit 1; }
[ -n "$PLATFORM$ADMIN" ] || { echo "nothing to do (see --help)" >&2; exit 1; }

# The blueprint creates group "admins" and its role; wait until it exists.
for _ in $(seq 1 60); do
  docker compose exec -T authentik-worker ak shell -c 'from authentik.core.models import Group; Group.objects.get(name="admins")' >/dev/null 2>&1 && break
  sleep 5
done

docker compose exec -T -e PLATFORM_EMAIL="$PLATFORM" -e ADMIN_EMAIL="$ADMIN" -e ADMIN_NAME="$NAME" \
  authentik-worker ak shell -c '
import os
from authentik.core.models import Group, User
platform, admin, name = (os.environ.get(k, "").strip() for k in ("PLATFORM_EMAIL", "ADMIN_EMAIL", "ADMIN_NAME"))
if platform:
    a = User.objects.get(username="akadmin")
    a.email = platform
    if not a.name or a.name == "authentik Default Admin":
        a.name = "Platform admin"
    a.save()
    print(f"platform admin: akadmin <{platform}>")
if admin:
    u, created = User.objects.get_or_create(username=admin, defaults={"email": admin, "name": name or admin})
    if created:
        u.set_unusable_password()
    u.email = admin
    u.is_active = True
    u.save()
    Group.objects.get(name="admins").users.add(u)
    state = "created" if created else "updated"
    print(f"workspace admin: {admin} ({state}, group admins)")
' 2>&1 | grep -E '^(platform|workspace) admin:'
