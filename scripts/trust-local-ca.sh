#!/usr/bin/env bash
# LOCAL DEV ONLY. Make app containers trust Caddy's local CA, so apps that
# talk to https://<auth host> server-side (OIDC discovery and token calls:
# Documenso, Invoice Ninja) accept its certificate.
#
# Not needed in production: there Caddy uses Let's Encrypt, which every
# container already trusts.
#
#   scripts/trust-local-ca.sh     # after the first `docker compose up`
#
# Writes stack/local-ca/ (gitignored) and enables compose.local.yaml through
# COMPOSE_FILE in .env, then recreates the affected containers.
set -euo pipefail
cd "$(dirname "$0")/.."

grep -qE '^DOMAIN=.*localhost$' .env || { echo "DOMAIN isn't a .localhost domain: this script is for local dev only." >&2; exit 1; }

mkdir -p stack/local-ca
# The front door (edge/) issues the local certificates, so its CA is the one
# to trust.
docker compose -f edge/compose.yaml cp caddy:/data/caddy/pki/authorities/local/root.crt stack/local-ca/root.crt >/dev/null
# PHP/curl (Invoice Ninja) reads one bundle file: the image's own CAs + Caddy's.
docker compose run --rm --no-deps --entrypoint cat invoiceninja /etc/ssl/certs/ca-certificates.crt \
  > stack/local-ca/ca-bundle.crt
cat stack/local-ca/root.crt >> stack/local-ca/ca-bundle.crt
echo "wrote stack/local-ca/root.crt and ca-bundle.crt"

if ! grep -q '^COMPOSE_FILE=' .env; then
  printf '\n# Local dev: trust Caddy'"'"'s CA inside containers (scripts/trust-local-ca.sh)\nCOMPOSE_FILE=compose.yaml:compose.local.yaml\n' >> .env
  echo "enabled compose.local.yaml via COMPOSE_FILE in .env"
fi

docker compose up -d documenso invoiceninja
