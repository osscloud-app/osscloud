#!/bin/bash
# Runs once, on first start of an empty Postgres volume.
# Creates one login role + one database (owned by that role) per app.
# Passwords come from the container environment (see stack/infra.yaml).
set -euo pipefail

create() {
  local name="$1" pass="$2"
  if [ -z "$pass" ]; then echo "initdb: skipping $name (no password set)"; return; fi
  psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
    -v name="$name" -v pass="$pass" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'name', :'pass') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'name', :'name') \gexec
SQL
  echo "initdb: created role+db $name"
}

create authentik  "${AUTHENTIK_DB_PASSWORD:-}"
create twenty     "${TWENTY_DB_PASSWORD:-}"
create mattermost "${MATTERMOST_DB_PASSWORD:-}"
create calcom     "${CALCOM_DB_PASSWORD:-}"
create n8n        "${N8N_DB_PASSWORD:-}"
create documenso  "${DOCUMENSO_DB_PASSWORD:-}"
create plane      "${PLANE_DB_PASSWORD:-}"
create vaultwarden "${VAULTWARDEN_DB_PASSWORD:-}"
create kener      "${KENER_DB_PASSWORD:-}"
create helpdesk   "${HELPDESK_DB_PASSWORD:-}"
create social     "${SOCIAL_DB_PASSWORD:-}"
create teable     "${TABLES_DB_PASSWORD:-}"
create links      "${LINKS_DB_PASSWORD:-}"
