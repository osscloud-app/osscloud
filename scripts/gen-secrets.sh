#!/usr/bin/env bash
# Create .env from .env.example with fresh random secrets, and a Documenso
# signing certificate if none exists.
#
#   scripts/gen-secrets.sh                     # refuses to overwrite an existing .env
#   scripts/gen-secrets.sh --force             # regenerate (destroys access to existing data!)
#   scripts/gen-secrets.sh --vaultwarden-hash  # (re)compute VAULTWARDEN_ADMIN_TOKEN_HASH in .env
#   scripts/gen-secrets.sh --add-missing       # append secrets added to .env.example since
#                                              # .env was written; never changes existing ones
#
# Secrets are hex.
set -euo pipefail
cd "$(dirname "$0")/.."

# Vaultwarden takes its admin token as an Argon2id PHC hash, computed here in
# a throwaway Alpine container (no host tools needed) with the parameters
# `vaultwarden hash` uses (64 MiB, 3 iterations, 4 lanes). Without Docker the
# hash stays empty, which keeps Vaultwarden's admin page disabled.
vaultwarden_hash() {
  local token salt hash tmp
  token=$(grep '^VAULTWARDEN_ADMIN_TOKEN=' .env | cut -d= -f2-)
  [ -n "$token" ] || return 0
  if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
    echo "note: Docker isn't available, so VAULTWARDEN_ADMIN_TOKEN_HASH is empty (Vaultwarden admin page disabled)." >&2
    echo "      Once Docker runs: scripts/gen-secrets.sh --vaultwarden-hash" >&2
    return 0
  fi
  salt=$(openssl rand -hex 16)
  hash=$(printf '%s' "$token" | docker run --rm -i alpine:3.22 sh -c \
    "apk add -q --no-cache argon2 >/dev/null 2>&1 && argon2 '$salt' -id -t 3 -k 65540 -p 4 -l 32 -e" 2>/dev/null) || hash=""
  case "$hash" in
    '$argon2id$'*) ;;
    *) echo "note: could not compute the Vaultwarden admin hash; admin page stays disabled. Retry: scripts/gen-secrets.sh --vaultwarden-hash" >&2; return 0 ;;
  esac
  # Single quotes stop Compose from expanding the hash's `$` signs.
  tmp=$(mktemp)
  awk -v line="VAULTWARDEN_ADMIN_TOKEN_HASH='$hash'" \
    '/^VAULTWARDEN_ADMIN_TOKEN_HASH=/ { print line; done = 1; next } { print } END { if (!done) print line }' .env > "$tmp"
  cat "$tmp" > .env   # keeps .env's permissions
  rm -f "$tmp"
  echo "wrote VAULTWARDEN_ADMIN_TOKEN_HASH"
}

if [ "${1:-}" = "--vaultwarden-hash" ]; then
  [ -f .env ] || { echo "no .env yet: run scripts/gen-secrets.sh first" >&2; exit 1; }
  vaultwarden_hash
  exit 0
fi

# Newer .env.example keys that this .env lacks: append generated secrets
# (and plain settings as they are in the template). Existing lines are never
# touched.
if [ "${1:-}" = "--add-missing" ]; then
  [ -f .env ] || { echo "no .env yet: run scripts/gen-secrets.sh first" >&2; exit 1; }
  command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
  added=""
  while IFS= read -r line || [ -n "$line" ]; do
    key=${line%%=*}
    [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] && [ "$key" != "$line" ] || continue
    grep -qE "^#? *$key=" .env && continue
    case "$line" in
      *=__GENERATE_LARAVEL__) val="base64:$(openssl rand -base64 32)" ;;
      *=__GENERATE__)         val=$(openssl rand -hex 24) ;;
      *=__GENERATE_32__)      val=$(openssl rand -hex 16) ;;   # exactly 32 characters
      *=__ARGON2_OF_*__)      continue ;;   # see --vaultwarden-hash
      *)                      val=${line#*=} ;;
    esac
    [ -n "$added" ] || printf '\n# Added by gen-secrets.sh --add-missing on %s\n' "$(date +%Y-%m-%d)" >> .env
    printf '%s=%s\n' "$key" "$val" >> .env
    added="$added $key"
  done < .env.example
  if [ -n "$added" ]; then echo "added:$added"; else echo ".env already has every key in .env.example"; fi
  exit 0
fi

if [ -f .env ] && [ "${1:-}" != "--force" ]; then
  echo ".env already exists. Re-run with --force to regenerate (existing databases will no longer accept the new passwords)." >&2
  exit 1
fi
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }

tmp=$(mktemp)
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    *=__GENERATE_LARAVEL__) echo "${line%%=*}=base64:$(openssl rand -base64 32)" ;;
    *=__GENERATE__)         echo "${line%%=*}=$(openssl rand -hex 24)" ;;
    *=__GENERATE_32__)      echo "${line%%=*}=$(openssl rand -hex 16)" ;;   # exactly 32 characters
    *=__ARGON2_OF_*__)      echo "${line%%=*}=" ;;   # filled by vaultwarden_hash below
    *)                      echo "$line" ;;
  esac
done < .env.example > "$tmp"
mv "$tmp" .env
chmod 600 .env
echo "wrote .env"
vaultwarden_hash

# Documenso needs a PKCS#12 signing certificate. Self-signed is fine for dev;
# use a certificate from a trusted CA in production.
cert=stack/documenso/cert.p12
mkdir -p "$(dirname "$cert")"   # not in git (the folder holds only the gitignored cert)
if [ ! -f "$cert" ]; then
  pass=$(grep '^DOCUMENSO_SIGNING_PASSPHRASE=' .env | cut -d= -f2-)
  domain=$(grep '^DOMAIN=' .env | cut -d= -f2-)
  work=$(mktemp -d)
  openssl req -x509 -newkey rsa:2048 -nodes -days 1095 \
    -keyout "$work/key.pem" -out "$work/cert.pem" \
    -subj "/CN=Documenso signing (${domain})" >/dev/null 2>&1
  # OpenSSL 3: -legacy forces the classic algorithms Documenso's signer reads.
  # LibreSSL already uses them.
  if ! openssl pkcs12 -export -legacy -inkey "$work/key.pem" -in "$work/cert.pem" \
        -out "$cert" -passout "pass:$pass" 2>/dev/null; then
    openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" \
      -out "$cert" -passout "pass:$pass"
  fi
  rm -rf "$work"
  chmod 644 "$cert"   # read by the container's non-root user; protected by the passphrase
  echo "wrote $cert (self-signed)"
fi

echo
echo "Next: review DOMAIN, WORKSPACE_ID, ADMIN_ALLOW_CIDRS, SMTP_* and COMPOSE_PROFILES in .env, then: docker compose up -d && scripts/edge-sync.sh"
