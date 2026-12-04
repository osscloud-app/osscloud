#!/usr/bin/env bash
# Admin pages over Tailscale, without /etc/hosts.
#
# The admin pages (Authentik's admin UI, the n8n editor, Documenso /admin,
# Plane /god-mode, Vaultwarden /admin) only answer visitors whose address is
# in ADMIN_ALLOW_CIDRS (the tailnet). Every name keeps resolving to the
# server's public address for everyone; this server instead offers its own
# public IPv4 and IPv6 address to the tailnet as subnet routes. A device on
# the tailnet that accepts routes then sends everything for those addresses
# through Tailscale, and arrives with its tailnet address.
#
# On the server (once per server; safe to re-run):
#   scripts/admin-route.sh                 advertise this server's public addresses
#   scripts/admin-route.sh --ipv4 A --ipv6 B   the same, with the addresses given
#   scripts/admin-route.sh status          are they advertised and approved?
#                                          (exit 0 yes, 2 advertised but not
#                                          approved, 1 not advertised)
# On an admin's laptop:
#   scripts/admin-route.sh check acme.example.com [host ...]
#                                          does this laptop reach the admin
#                                          pages, and which /etc/hosts lines
#                                          are left over?
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
usage() { sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }

# Tailscale's own ranges (ADMIN_ALLOW_CIDRS in production).
is_tailnet() {
  case "$1" in
    fd7a:115c:a1e0:*) return 0 ;;
    *:*) return 1 ;;
  esac
  local a b
  IFS=. read -r a b _ <<<"$1"
  [ "$a" = 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ]
}
is_public4() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
  local a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]}
  case "$a" in 0|10|127) return 1 ;; esac
  [ "$a" = 169 ] && [ "$b" = 254 ] && return 1
  [ "$a" = 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ] && return 1
  [ "$a" = 192 ] && [ "$b" = 168 ] && return 1
  [ "$a" = 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ] && return 1
  [ "$a" -lt 224 ]
}
is_public6() {
  [[ "$1" =~ ^[0-9a-fA-F:]+$ ]] || return 1
  case "$1" in 2*|3*) return 0 ;; *) return 1 ;; esac
}

# The tailscale CLI (on a Mac it's inside the app).
ts_bin() {
  command -v tailscale 2>/dev/null && return
  [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && { echo /Applications/Tailscale.app/Contents/MacOS/Tailscale; return; }
  return 1
}
# Read-only calls work without root on most installs; fall back to sudo -n.
ts_read() { "$TS" "$@" 2>/dev/null || sudo -n "$TS" "$@"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); $1"; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

# --- server -------------------------------------------------------------------

wanted_routes() {
  local v4=$IPV4 v6=$IPV6
  if [ -z "$v4" ]; then
    v4=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  fi
  if [ -z "$v6" ]; then
    v6=$(ip -6 route get 2606:4700:4700::1111 2>/dev/null | sed -n 's/.* src \([0-9a-fA-F:]*\).*/\1/p')
  fi
  is_public4 "$v4" || die "this server's IPv4 address (${v4:-none}) isn't public; behind NAT? give it with --ipv4"
  echo "$v4/32"
  if [ -n "$v6" ]; then
    is_public6 "$v6" || die "this server's IPv6 address ($v6) isn't public; give it with --ipv6"
    echo "$(tr 'A-F' 'a-f' <<<"$v6")/128"
  else
    echo "note: no public IPv6 address; only IPv4 is routed (admins' IPv6 would go the public way)" >&2
  fi
}

advertised() { ts_read debug prefs | json 'print("\n".join(d.get("AdvertiseRoutes") or []))'; }
no_snat() { ts_read debug prefs | json 'print("yes" if d.get("NoSNAT") else "no")'; }
approved() { ts_read status --json | json 'print("\n".join((d.get("Self") or {}).get("PrimaryRoutes") or []))'; }

status() {
  local want have ok rc=0 r
  want=$(wanted_routes) || exit 1
  have=$(advertised) || die "can't read Tailscale's settings"
  ok=$(approved) || die "can't read Tailscale's status"
  for r in $want; do
    if ! grep -qxF "$r" <<<"$have"; then
      echo "$r: not advertised (run scripts/admin-route.sh)"; rc=1
    elif ! grep -qxF "$r" <<<"$ok"; then
      echo "$r: advertised, waiting for approval in Tailscale's admin console"; [ "$rc" = 1 ] || rc=2
    else
      echo "$r: routed over Tailscale"
    fi
  done
  if [ "$(no_snat)" != yes ]; then
    echo "subnet SNAT is on: admins would arrive as this server's own address (run scripts/admin-route.sh)"; rc=1
  fi
  return "$rc"
}

server() {
  [ "$(uname -s)" = Linux ] || die "run this on the server (or: $0 check <domain> on a laptop)"
  local want have all
  want=$(wanted_routes) || exit 1
  have=$(advertised) || die "can't read Tailscale's settings"
  # Keep any route the server already advertises.
  all=$(printf '%s\n%s\n' "$have" "$want" | awk 'NF && !seen[$0]++' | paste -sd, -)
  if [ "$(awk 'NF' <<<"$have" | sort | paste -sd, -)" = "$(tr , '\n' <<<"$all" | sort | paste -sd, -)" ] \
     && [ "$(no_snat)" = yes ]; then
    echo "already advertised: $(paste -sd' ' - <<<"$want")"
  else
    # --snat-subnet-routes=false keeps the admin's tailnet address as the
    # source; without it they'd all look like this server.
    as_root "$TS" set --advertise-routes="$all" --snat-subnet-routes=false
    echo "advertised: $(tr , ' ' <<<"$all")"
  fi
  # Warns if IPv4 or IPv6 forwarding is off: packets for the published ports
  # are forwarded to the front door's container.
  [ "$(sysctl -n net.ipv4.ip_forward 2>/dev/null)" = 1 ] || echo "warning: net.ipv4.ip_forward is off" >&2
  if grep -q : <<<"$want" && [ "$(sysctl -n net.ipv6.conf.all.forwarding 2>/dev/null)" != 1 ]; then
    echo "warning: net.ipv6.conf.all.forwarding is off" >&2
  fi
  echo
  if status; then
    echo; echo "Done. Admins on the tailnet reach the admin pages by their normal names."
  else
    cat <<EOF

Approve the routes once: Tailscale admin console → Machines → $(ts_read status --json | json 'print((d.get("Self") or {}).get("HostName") or "")' 2>/dev/null || hostname) →
⋯ → Edit route settings → tick each address above. Then check again with
  scripts/admin-route.sh status
EOF
  fi
}

# --- laptop -------------------------------------------------------------------

resolve() {
  case "$(uname -s)" in
    Darwin) dscacheutil -q host -a name "$1" | awk '/^ip(v6)?_address:/ {print $2}' ;;
    *) getent ahosts "$1" | awk '{print $1}' ;;
  esac | awk '!seen[$0]++'
}
route_if() {
  case "$(uname -s)" in
    Darwin)
      if [[ "$1" == *:* ]]; then route -n get -inet6 "$1"; else route -n get "$1"; fi 2>/dev/null |
        awk '/interface:/ {print $2}' ;;
    *) ip route get "$1" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' ;;
  esac
}
# Is this interface Tailscale's? (utunN on a Mac, tailscale0 on Linux)
tailscale_if() {
  case "$1" in
    tailscale*) return 0 ;;
    utun*) ifconfig "$1" 2>/dev/null | grep -E 'inet 100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.' >/dev/null ;;
    *) return 1 ;;
  esac
}

check() {
  local domain=${1:-} bad=0 h ip ifc code
  [ -n "$domain" ] || die "usage: $0 check <workspace domain> [host ...]"
  shift
  if TS=$(ts_bin) && [ "$(ts_read debug prefs 2>/dev/null | json 'print("yes" if d.get("RouteAll") else "no")' 2>/dev/null)" = no ]; then
    echo "✗ This device ignores the tailnet's routes: turn on \"Use Tailscale subnets\" in the Tailscale menu"
    echo "  (or: tailscale set --accept-routes)"; bad=1
  fi
  for h in "auth.$domain" "$@"; do
    for ip in $(resolve "$h"); do
      if is_tailnet "$ip"; then
        echo "✗ $h resolves to $ip, a Tailscale address (left in /etc/hosts?)"; bad=1; continue
      fi
      ifc=$(route_if "$ip")
      if tailscale_if "$ifc"; then
        echo "✓ $h ($ip) goes over Tailscale ($ifc)"
      else
        echo "✗ $h ($ip) goes over ${ifc:-?}, not Tailscale: is the server's route approved, and Tailscale on?"; bad=1
      fi
    done
  done
  code=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://auth.$domain/if/admin/" || true)
  case "$code" in
    403) echo "✗ https://auth.$domain/if/admin/ answers 403: this device isn't arriving from the tailnet"; bad=1 ;;
    2??|3??) echo "✓ https://auth.$domain/if/admin/ answers $code (admin pages reachable)" ;;
    *) echo "? https://auth.$domain/if/admin/ answered ${code:-nothing}"; bad=1 ;;
  esac
  local left
  left=$(awk '!/^[[:space:]]*#/ && NF > 1 && ($1 ~ /^100\./ || tolower($1) ~ /^fd7a:115c:a1e0:/)' /etc/hosts)
  if [ -n "$left" ]; then
    echo; echo "/etc/hosts lines mapping names to Tailscale addresses (no longer needed; delete them):"
    printf '%s\n' "$left" | sed 's/^/  /'
  fi
  return "$bad"
}

# --- main ---------------------------------------------------------------------

IPV4=""; IPV6=""; MODE=server; ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage 0 ;;
    --ipv4) IPV4=${2:-}; shift 2 ;;
    --ipv6) IPV6=${2:-}; shift 2 ;;
    status) MODE=status; shift ;;
    check) MODE=check; shift; ARGS=("$@"); break ;;
    *) usage ;;
  esac
done

if [ "$MODE" = check ]; then
  check "${ARGS[@]+"${ARGS[@]}"}"
  exit
fi
command -v python3 >/dev/null || die "needs python3"
TS=$(ts_bin) || die "Tailscale isn't installed"
[ "$(uname -s)" = Linux ] || die "run this on the server (or: $0 check <domain> on a laptop)"
case "$MODE" in
  status) status ;;
  server) server ;;
esac
