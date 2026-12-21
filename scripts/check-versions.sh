#!/usr/bin/env bash
# Check the image versions a workspace will really run against the minimum
# safe versions in ops/min-versions.tsv (from advisory reviews).
#
#   scripts/check-versions.sh            # this checkout: versions.env + .env
#   scripts/check-versions.sh --release  # versions.env only (CI, release tags)
#
# A version comes from versions.env unless .env has its own line, which then
# wins (a deliberate hold, docs/UPDATES.md). Exit code 1 if any version is
# below its minimum, unpinned, or an override is empty.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f versions.env ] || { echo "no versions.env" >&2; exit 1; }
use_env=1
[ "${1:-}" = "--release" ] && use_env=0
[ -f .env ] || use_env=0

# The value Compose will use: .env's line if it has one (even empty), else
# versions.env's. An inline " # comment" is not part of it.
pin() {
  if [ "$use_env" = 1 ] && grep -qE "^$1=" .env; then
    grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//'
  else
    grep -E "^$1=" versions.env | tail -1 | cut -d= -f2- || true
  fi
}
held() { [ "$use_env" = 1 ] && grep -qE "^$1=" .env; }

# Teable's release.<date>.<build> tags compare by build number.
strip() { echo "$1" | sed -E 's/^release\..*\.([0-9]+)$/\1/; s/^v//; s/-.*$//'; }
# true if $1 >= $2 (dotted numeric)
ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }

fail=0
printf '%-22s %-14s %-10s %s\n' VARIABLE PINNED MINIMUM STATUS
while IFS=$'\t' read -r var min reason; do
  case "$var" in ''|\#*) continue ;; esac
  pinned=$(pin "$var")
  note=""; held "$var" && note=" (held in .env)"
  if [ -z "$pinned" ]; then
    printf '%-22s %-14s %-10s %s\n' "$var" "-" "$min" "MISSING$note"; fail=1; continue
  fi
  if ge "$(strip "$pinned")" "$(strip "$min")"; then status="ok$note"; else status="BELOW MINIMUM$note: $reason"; fail=1; fi
  printf '%-22s %-14s %-10s %s\n' "$var" "$pinned" "$min" "$status"
done < ops/min-versions.tsv

# Every version variable, minimum or not: none empty, none 'latest'.
while IFS= read -r var; do
  v=$(pin "$var")
  if [ -z "$v" ]; then
    echo "ERROR: $var is empty$(held "$var" && echo ' (an empty line in .env overrides versions.env: delete it)')"; fail=1
  elif [ "$v" = latest ] || [ "${v##*:}" = latest ]; then
    echo "ERROR: $var is 'latest' (never :latest: pinned tags only)"; fail=1
  fi
done < <(grep -oE '^[A-Z][A-Z0-9_]*_(VERSION|IMAGE)=' versions.env | tr -d =)

# LIBREDESK_IMAGE must be this repo's build of LIBREDESK_VERSION
# (docs/HELPDESK-PAGE-HELP.md), never the plain upstream image. Any registry
# owner is accepted.
ld_version=$(pin LIBREDESK_VERSION)
ld_image=$(pin LIBREDESK_IMAGE)
case "$ld_image" in
  ghcr.io/*/libredesk:"${ld_version#v}-oss"[0-9]*)
    printf '%-22s %s\n' LIBREDESK_IMAGE "$ld_image ok" ;;
  *)
    printf '%-22s %s\n' LIBREDESK_IMAGE "${ld_image:--} NOT ghcr.io/<owner>/libredesk:${ld_version#v}-ossN (a build of LIBREDESK_VERSION)"
    fail=1 ;;
esac

# MAUTIC_IMAGE must be a build of MAUTIC_VERSION with the SES and captcha plugins:
# ghcr.io/<owner>/mautic:<MAUTIC_VERSION>-oss<n>.
mt_version=$(pin MAUTIC_VERSION) mt_image=$(pin MAUTIC_IMAGE)
case "$mt_image" in
  ghcr.io/*/mautic:"$mt_version-oss"[0-9]*)
    printf '%-22s %s\n' MAUTIC_IMAGE "$mt_image ok" ;;
  *)
    printf '%-22s %s\n' MAUTIC_IMAGE "${mt_image:--} NOT ghcr.io/<owner>/mautic:$mt_version-ossN (a build of MAUTIC_VERSION)"
    fail=1 ;;
esac

# CALCOM_IMAGE must be ghcr.io/<owner>/cal.diy:<CALCOM_VERSION without v>-
# <first 12 of CALDIY_COMMIT>-oss<n>.
cd_version=$(pin CALCOM_VERSION) cd_commit=$(pin CALDIY_COMMIT) cd_image=$(pin CALCOM_IMAGE)
if [[ "$cd_commit" =~ ^[0-9a-f]{40}$ ]] && [[ "$cd_image" =~ ^ghcr\.io/[^/]+/cal\.diy:${cd_version#v}-${cd_commit:0:12}-oss[0-9]+$ ]]; then
  printf '%-22s %s\n' CALCOM_IMAGE "$cd_image ok"
else
  printf '%-22s %s\n' CALCOM_IMAGE "${cd_image:--} NOT ghcr.io/<owner>/cal.diy:${cd_version#v}-<first 12 of CALDIY_COMMIT>-oss<n> (CALDIY_COMMIT must be a full commit id)"
  fail=1
fi

# --release: every versions.env variable and every compose service has a row
# in ops/apps.tsv.
if [ "$use_env" = 0 ] && [ "${1:-}" = "--release" ]; then
  if [ ! -f ops/apps.tsv ]; then
    echo "ERROR: no ops/apps.tsv"; fail=1
  else
    listed=" $(awk -F'\t' '!/^#/ && NF >= 10 { print $3; print $4 }' ops/apps.tsv | tr '\n' ' ') "
    while IFS= read -r var; do
      [[ $listed == *" $var "* ]] || { echo "ERROR: $var (versions.env) has no row in ops/apps.tsv"; fail=1; }
    done < <(grep -oE '^[A-Z][A-Z0-9_]*=' versions.env | tr -d = | sort -u)
    # Services: the keys under services: in each file compose.yaml includes.
    while IFS= read -r svc; do
      [[ $listed == *" $svc "* ]] || { echo "ERROR: service $svc has no row in ops/apps.tsv"; fail=1; }
    done < <(sed -nE 's/^[[:space:]]*-[[:space:]]*\{[[:space:]]*path:[[:space:]]*([^,[:space:]]+).*/\1/p' compose.yaml \
               | while read -r f; do
                   awk '/^[^[:space:]#]/ { in_s = ($0 ~ /^services:/) ; next }
                        in_s && /^  [a-z0-9][a-z0-9_-]*:/ { s = $1; sub(/:.*/, "", s); print s }' "$f"
                 done | sort -u)
    bad_rows=$(awk -F'\t' '!/^#/ && NF > 0 && NF != 10 { print NR }' ops/apps.tsv | tr '\n' ' ')
    [ -z "$bad_rows" ] || { echo "ERROR: ops/apps.tsv lines without 10 columns: $bad_rows"; fail=1; }
    for f in scripts/setup-*.sh; do
      n=${f#scripts/setup-}; n=${n%.sh}
      awk -F'\t' -v n="$n" '!/^#/ { k = split($10, a, " "); for (i = 1; i <= k; i++) if (a[i] == n) f = 1 } END { exit !f }' ops/apps.tsv \
        || { echo "ERROR: scripts/setup-$n.sh isn't in any setup column of ops/apps.tsv"; fail=1; }
    done
    [ "$fail" = 1 ] || echo "ops/apps.tsv          every version and service has a row"
  fi
fi

# Holds: lines in .env that differ from this release.
if [ "$use_env" = 1 ]; then
  while IFS= read -r var; do
    if held "$var" && [ "$(pin "$var")" != "$(grep -E "^$var=" versions.env | tail -1 | cut -d= -f2-)" ]; then
      echo "HOLD: $var=$(pin "$var") in .env (release has $(grep -E "^$var=" versions.env | tail -1 | cut -d= -f2-))"
    fi
  done < <(grep -oE '^[A-Z][A-Z0-9_]*_(VERSION|IMAGE)=' versions.env | tr -d =)
fi

# Provisioning reads and writes some apps' own tables. After
# changing one of these versions, run `node --test 'stack/n8n/provisioning/test/*.test.js'`
# and, on a test workspace, scripts/setup-provisioning.sh --sync-now.
[ "${QUIET:-}" = 1 ] || cat <<'EOF'

Upgrading CALCOM, DOCUMENSO, PLANE or TWENTY? Provisioning uses their database
tables directly (stack/n8n/provisioning/adapters/{calcom,documenso,plane,twenty}.js):
check those tables still look the same, then run --sync-now on a test workspace.
Upgrading AUTHENTIK? Check authentik_providers_proxy_proxysession still keeps
claims in session_data (oss_end_proxy_sessions in scripts/setup-provisioning.sh).
EOF
exit $fail
