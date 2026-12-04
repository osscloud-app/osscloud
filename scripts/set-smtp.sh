#!/usr/bin/env bash
# Put a workspace's SMTP login on the server.
#
# Amazon SES:
#   scripts/set-smtp.sh <workspace> <credentials.csv> <from-address> <ssh-host> [smtp-host]
#   pbpaste | scripts/set-smtp.sh <workspace> - <from-address> <ssh-host> [smtp-host]
#
# Any other SMTP provider (the password on stdin):
#   pbpaste | scripts/set-smtp.sh <workspace> --user <smtp-user> <from-address> <ssh-host> <smtp-host> [--port 587]
#
#   <workspace>        id under /srv/workspaces, e.g. acme
#   <credentials.csv>  the file SES gives when you create SMTP credentials
#                      (columns: IAM User Name, Smtp Username, Smtp Password);
#                      "-" reads the same text from stdin
#   --user <name>      the provider's SMTP user name; the password comes from
#                      stdin. It must not contain spaces, quotes, $, #, \ or `
#   <from-address>     an address on a domain verified with the provider,
#                      e.g. no-reply@mail.acme.example
#   <ssh-host>         the workspace's server, as you reach it with ssh
#                      (a host alias from ~/.ssh/config, or user@address)
#   [smtp-host]        the provider's SMTP server. SES: its endpoint in the
#                      identity's region, email-smtp.<region>.amazonaws.com.
#                      Default (SES only): keep the workspace's SMTP_HOST
#                      (required when that is empty).
#   --port <n>         SMTP_PORT (default: keep it; .env.example has 587).
#                      The apps use STARTTLS, so not 465.
#
# Run on your workstation. The login goes to the server over SSH's input:
# it's never on a command line or printed. Sets SMTP_USER, SMTP_PASSWORD,
# SMTP_FROM, SMTP_FROM_NAME (the workspace's COMPANY_NAME) and, if given,
# SMTP_HOST and SMTP_PORT in /srv/workspaces/<id>/.env (mode 600).
# Nothing restarts. To switch mail on, run in the workspace folder:
#   scripts/setup-provisioning.sh
# Account setup steps: docs/OWN-ACCOUNTS.md.
set -euo pipefail

die() { echo "set-smtp: $*" >&2; exit 1; }
usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

SMTP_LOGIN=""; PORT=""; ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --user) [ $# -ge 2 ] || usage; SMTP_LOGIN=$2; shift 2 ;;
    --port) [ $# -ge 2 ] || usage; PORT=$2; shift 2 ;;
    -h|--help) usage ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
set -- "${ARGS[@]+"${ARGS[@]}"}"

if [ -n "$SMTP_LOGIN" ]; then
  # Any provider: <workspace> <from> <ssh-host> <smtp-host>
  [ $# -eq 4 ] || { echo "set-smtp: with --user, give <workspace> <from-address> <ssh-host> <smtp-host>" >&2; echo >&2; usage; }
  WS=$1; FROM=$2; HOST=$3; SMTP_HOST=$4; CSV=""
else
  [ $# -ge 3 ] || usage
  [ $# -ge 4 ] && [ -n "$4" ] || { echo "set-smtp: the server to ssh to (<ssh-host>, the 4th argument) is required" >&2; echo >&2; usage; }
  WS=$1; CSV=$2; FROM=$3; HOST=$4; SMTP_HOST=${5:-}
fi

[[ "$WS" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "bad workspace id: $WS"
[[ "$FROM" =~ ^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "bad from address: $FROM"
[ -z "$SMTP_HOST" ] || [[ "$SMTP_HOST" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "bad smtp-host: $SMTP_HOST"
[ -z "$PORT" ] || [[ "$PORT" =~ ^(25|587|2525|2587)$ ]] || die "--port: an SMTP port with STARTTLS (587, 2587, 2525 or 25); the apps don't speak implicit TLS (465)"

if [ -n "$SMTP_LOGIN" ]; then
  [ ! -t 0 ] || die "paste the SMTP password on stdin: pbpaste | scripts/set-smtp.sh $WS --user $SMTP_LOGIN ..."
  USER_=$SMTP_LOGIN
  PASS=$(head -c 1024 | tr -d '\r\n')
  [[ "$USER_" =~ ^[A-Za-z0-9._@+=:-]{1,255}$ ]] || die "the SMTP user name may have letters, digits and . _ @ + = : - only"
  [ -n "$PASS" ] || die "no password on stdin"
  # Kept to characters a .env line holds as they are.
  [[ "$PASS" =~ ^[A-Za-z0-9._~+/=@:!%^*,?-]{8,255}$ ]] \
    || die "the password must be 8-255 characters without spaces, quotes, \$, #, \\ or \`; make a new one without them"
else
  if [ "$CSV" = - ]; then
    [ ! -t 0 ] || die "paste the credentials file's text on stdin, or give the file"
    text=$(head -c 65536)
  else
    [ -r "$CSV" ] || die "can't read $CSV"
    text=$(cat "$CSV")
  fi
  # The row holding the AKIA… user name; the password is the next column.
  row=$(printf '%s\n' "$text" | tr -d '\r"' | awk -F, '{ for (i = 1; i < NF; i++) if ($i ~ /^AKIA/) { print $i "," $(i + 1); exit } }')
  USER_=${row%%,*}; PASS=${row#*,}
  [[ "$USER_" =~ ^AKIA[A-Z0-9]{16}$ ]] || die "no SMTP user name (AKIA…) found in the credentials"
  [[ "$PASS" =~ ^[A-Za-z0-9+/=]{40,64}$ ]] || die "the SMTP password in the credentials doesn't look right"
fi

# Runs on the server: replace the lines, keeping the file private (600).
read -r -d '' REMOTE <<'PY' || true
import json, os, re, sys
ws = sys.argv[1]
if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', ws): sys.exit('bad workspace id')
path = f'/srv/workspaces/{ws}/.env'
if not os.path.isfile(path): sys.exit(f'no such workspace: {path}')
v = json.loads(sys.stdin.read())
lines = open(path).read().split('\n')
company = next((l.split('=', 1)[1] for l in lines if l.startswith('COMPANY_NAME=')), '') or 'Notifications'
want = {'SMTP_USER': v['user'], 'SMTP_PASSWORD': v['pass'], 'SMTP_FROM': v['from'], 'SMTP_FROM_NAME': company}
if v['host']:
    want['SMTP_HOST'] = v['host']
elif not next((l.split('=', 1)[1] for l in lines if l.startswith('SMTP_HOST=')), ''):
    sys.exit(f'{path} has no SMTP_HOST: give the SMTP server as the 5th argument, e.g. email-smtp.<region>.amazonaws.com')
if v['port']:
    want['SMTP_PORT'] = v['port']
out, seen = [], set()
for l in lines:
    k = l.split('=', 1)[0]
    if k in want and k not in seen:
        out.append(f'{k}={want[k]}'); seen.add(k)
    else:
        out.append(l)
for k in want:
    if k not in seen:
        out.insert(len(out) - 1 if out and out[-1] == '' else len(out), f'{k}={want[k]}')
tmp = path + '.smtp-tmp'
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f: f.write('\n'.join(out))
os.replace(tmp, path)
u = v['user']
print(f"{path}: SMTP_USER={u[:4]}…{u[-4:]}, SMTP_PASSWORD set ({len(v['pass'])} characters), "
      f"SMTP_FROM={v['from']}, SMTP_FROM_NAME={company}" + (f", SMTP_HOST={v['host']}" if v['host'] else '')
      + (f", SMTP_PORT={v['port']}" if v['port'] else ''))
PY
B64=$(printf '%s' "$REMOTE" | base64 | tr -d '\n')

# printf is a shell builtin, so the password never shows up in a process list.
# Every value was checked above to hold no quote or backslash.
printf '{"user":"%s","pass":"%s","from":"%s","host":"%s","port":"%s"}' "$USER_" "$PASS" "$FROM" "$SMTP_HOST" "$PORT" \
  | ssh "$HOST" "python3 -c 'import base64,sys; exec(base64.b64decode(sys.argv.pop(1)))' $B64 $WS"
echo "Mail isn't on yet. To switch it on: ssh $HOST 'cd /srv/workspaces/$WS && scripts/setup-provisioning.sh'"
