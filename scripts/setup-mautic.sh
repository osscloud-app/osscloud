#!/usr/bin/env bash
# Install Mautic (first run only), switch its sign-in to SAML via Authentik and
# set its CORS origins from MKT_EMBED_ORIGINS and its default time zone from
# TIME_ZONE, turn on the unsubscribe confirm page, and copy its footer text for
# the assistant. Safe to re-run: it skips the
# install when Mautic is already installed and refreshes the SAML settings from
# Authentik's current metadata.
#
#   scripts/setup-mautic.sh        # needs the stack running with the marketing profile
#
# Accounts are created on first SAML login with Mautic's Administrator role
# (SAML_DEFAULT_ROLE below), or the role local.php already has.
set -euo pipefail
cd "$(dirname "$0")/.."

env_get() { grep -E "^$1=" .env | tail -1 | cut -d= -f2-; }
DOMAIN=$(env_get DOMAIN)
expand() { echo "${1//\$\{DOMAIN\}/$DOMAIN}"; }
MKT_HOST=$(expand "$(env_get MKT_HOST)")
ADMIN_EMAIL=$(expand "$(env_get MAUTIC_ADMIN_EMAIL)")
ADMIN_PASSWORD=$(env_get MAUTIC_ADMIN_PASSWORD)
DB_PASSWORD=$(env_get MAUTIC_DB_PASSWORD)
SAML_DEFAULT_ROLE=1   # Administrator

mexec() { docker compose exec -T -u www-data mautic-web "$@"; }

# 1) Install (skipped once the database has users).
if mexec php -r 'include "/var/www/html/config/local.php"; exit(empty($parameters["site_url"]) ? 1 : 0);'; then
  echo "Mautic already installed; skipping install."
else
  echo "Installing Mautic at https://$MKT_HOST ..."
  mexec php /var/www/html/bin/console mautic:install "https://$MKT_HOST" \
    --db_driver=pdo_mysql --db_host=mysql --db_port=3306 --db_name=mautic \
    --db_user=mautic --db_password="$DB_PASSWORD" \
    --admin_firstname=Admin --admin_lastname=Account --admin_username=admin \
    --admin_email="$ADMIN_EMAIL" --admin_password="$ADMIN_PASSWORD"
fi

# 2) SAML: fetch Authentik's IdP metadata over the internal network.
AUTH_HOST=$(expand "$(env_get AUTH_HOST)")
# Authentik builds the URLs inside the metadata from the request's host, so
# fetch internally but present the public host (and HTTPS) to get
# https://<auth host> endpoints the browser can reach.
hdr=(-H "Host: $AUTH_HOST" -H "X-Forwarded-Proto: https")
# /application/saml/<slug>/metadata/ redirects to the provider's download URL.
loc=$(mexec curl -fsS -o /dev/null -w '%{redirect_url}' "${hdr[@]}" http://authentik-server:9000/application/saml/mautic/metadata/)
metadata=$(mexec curl -fsS "${hdr[@]}" "http://authentik-server:9000/${loc#*://*/}")
case "$metadata" in *EntityDescriptor*) ;; *) echo "Could not fetch Authentik SAML metadata (is the SSO blueprint applied?)" >&2; exit 1;; esac

mexec env META_B64="$(printf '%s' "$metadata" | base64 | tr -d '\n')" ENTITY="https://$MKT_HOST" ROLE="$SAML_DEFAULT_ROLE" php -r '
  $file = "/var/www/html/config/local.php";
  include $file;
  $parameters = array_merge($parameters, [
    "saml_idp_metadata"            => getenv("META_B64"),
    "saml_idp_entity_id"           => getenv("ENTITY"),
    "saml_idp_email_attribute"     => "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    "saml_idp_username_attribute"  => "http://schemas.goauthentik.io/2021/02/saml/username",
    "saml_idp_firstname_attribute" => "FirstName",
    "saml_idp_lastname_attribute"  => "LastName",
    // Keeps a role that is already set.
    "saml_idp_default_role"        => $parameters["saml_idp_default_role"] ?? (int) getenv("ROLE"),
    // Caddy (private addresses) is the only way in. Without this Mautic sees
    // plain HTTP and its SAML pages redirect to https forever (the
    // MAUTIC_TRUSTED_PROXIES variable is overridden by this file).
    "trusted_proxies"              => ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
  ]);
  file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
  echo "wrote SAML settings to local.php\n";
'

# 3) CORS: lets the sites in MKT_EMBED_ORIGINS call Mautic from the browser.
# Replaces any list set in Mautic's UI.
EMBED=$(expand "$(env_get MKT_EMBED_ORIGINS)")
EMBED=${EMBED//\"/}
mexec env EMBED="$EMBED" php -r '
  $file = "/var/www/html/config/local.php";
  include $file;
  $parameters["cors_restrict_domains"] = true;
  $parameters["cors_valid_domains"] = preg_split("/\s+/", trim(getenv("EMBED")), -1, PREG_SPLIT_NO_EMPTY);
  file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
  echo "CORS origins: ".(implode(" ", $parameters["cors_valid_domains"]) ?: "none")."\n";
'

# 4) Default time zone: TIME_ZONE (UTC when unset). Campaign step hours and
# weekdays use it for contacts without a time zone of their own.
TZ_NAME=$(env_get TIME_ZONE || true); TZ_NAME=${TZ_NAME:-UTC}
mexec env TZ_NAME="$TZ_NAME" php -r '
  $file = "/var/www/html/config/local.php";
  include $file;
  $tz = getenv("TZ_NAME");
  if (!in_array($tz, timezone_identifiers_list(), true)) { fwrite(STDERR, "TIME_ZONE $tz is not a time zone name; Mautic keeps ".($parameters["default_timezone"] ?? "UTC")."\n"); exit(0); }
  $parameters["default_timezone"] = $tz;
  file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
  echo "Default time zone: $tz\n";
'
# 5) The unsubscribe link opens a preferences page; only its form or a
# one-click List-Unsubscribe POST unsubscribes, not a plain visit to the link.
mexec php -r '
  $file = "/var/www/html/config/local.php";
  include $file;
  $parameters["show_contact_preferences"] = true;
  file_put_contents($file, "<?php\n\$parameters = ".var_export($parameters, true).";\n");
  echo "Unsubscribe link opens the preferences page.\n";
'

# 6) The footer text {unsubscribe_text} adds, copied to the assistant's data
# (/data/mautic-footer.json) when it runs. Empty means Mautic's own text.
running=$(docker compose ps --status running --services 2>/dev/null || true)
if grep -qx mcp <<<"$running"; then
  mexec php -r 'include "/var/www/html/config/local.php"; echo json_encode(["text" => (string) ($parameters["unsubscribe_text"] ?? ""), "saved" => gmdate("c")]);' \
    | docker compose exec -T mcp sh -c 'cat > /data/mautic-footer.json.tmp && mv /data/mautic-footer.json.tmp /data/mautic-footer.json' \
    && echo "Footer text copied for the assistant."
fi
mexec php /var/www/html/bin/console cache:clear >/dev/null
echo "Done. Sign in at https://$MKT_HOST/s/login (redirects to Authentik)."
