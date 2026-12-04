#!/usr/bin/env bash
# Put the Amazon SES keys that check new email marketing addresses on a
# workspace's server.
#
#   scripts/set-email-check.sh <workspace> <access-keys.csv> <ssh-host> [region]
#   pbpaste | scripts/set-email-check.sh <workspace> - <ssh-host> [region]
#
#   <workspace>         id under /srv/workspaces, e.g. acme
#   <access-keys.csv>   the file IAM gives when you create an access key
#                       (columns: Access key ID, Secret access key); "-"
#                       reads the same text from stdin
#   <ssh-host>          the workspace's server, as you reach it with ssh
#   [region]            the SES region to ask, e.g. us-east-1 (default:
#                       keep SES_VALIDATE_REGION, else us-east-1)
#
# The key's IAM policy needs only ses:GetEmailAddressInsights. Run on your
# workstation: the key goes to the server over SSH's input, never on a
# command line or printed. Sets SES_VALIDATE_ACCESS_KEY_ID,
# SES_VALIDATE_SECRET_ACCESS_KEY and, if given, SES_VALIDATE_REGION in
# /srv/workspaces/<id>/.env (mode 600). Nothing restarts; the command to
# apply it is printed at the end.
set -euo pipefail

die() { echo "set-email-check: $*" >&2; exit 1; }
usage() { sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

case "${1:-}" in -h|--help|"") usage ;; esac
[ $# -ge 3 ] && [ $# -le 4 ] || usage
WS=$1; CSV=$2; HOST=$3; REGION=${4:-}

[[ "$WS" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "bad workspace id: $WS"
[ -z "$REGION" ] || [[ "$REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || die "bad region: $REGION"

if [ "$CSV" = - ]; then
  [ ! -t 0 ] || die "paste the access key file's text on stdin, or give the file"
  text=$(head -c 65536)
else
  [ -r "$CSV" ] || die "can't read $CSV"
  text=$(cat "$CSV")
fi
# The AKIA… key id; the secret is the next column.
row=$(printf '%s\n' "$text" | tr -d '\r"' | awk -F, '{ for (i = 1; i < NF; i++) if ($i ~ /^AKIA/) { print $i "," $(i + 1); exit } }')
KEY=${row%%,*}; SECRET=${row#*,}
[[ "$KEY" =~ ^AKIA[A-Z0-9]{16}$ ]] || die "no access key id (AKIA…) found"
[[ "$SECRET" =~ ^[A-Za-z0-9+/]{40}$ ]] || die "the secret access key doesn't look right"

# Runs on the server: replace the lines, keeping the file private (600).
read -r -d '' REMOTE <<'PY' || true
import json, os, re, sys
ws = sys.argv[1]
if not re.fullmatch(r'[a-z0-9][a-z0-9-]*', ws): sys.exit('bad workspace id')
path = f'/srv/workspaces/{ws}/.env'
if not os.path.isfile(path): sys.exit(f'no such workspace: {path}')
v = json.loads(sys.stdin.read())
lines = open(path).read().split('\n')
want = {'SES_VALIDATE_ACCESS_KEY_ID': v['key'], 'SES_VALIDATE_SECRET_ACCESS_KEY': v['secret']}
if v['region']:
    want['SES_VALIDATE_REGION'] = v['region']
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
tmp = path + '.check-tmp'
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f: f.write('\n'.join(out))
os.replace(tmp, path)
k = v['key']
print(f"{path}: SES_VALIDATE_ACCESS_KEY_ID={k[:4]}…{k[-4:]}, SES_VALIDATE_SECRET_ACCESS_KEY set"
      + (f", SES_VALIDATE_REGION={v['region']}" if v['region'] else ''))
PY
B64=$(printf '%s' "$REMOTE" | base64 | tr -d '\n')

# printf is a shell builtin, so the secret never shows up in a process list.
printf '{"key":"%s","secret":"%s","region":"%s"}' "$KEY" "$SECRET" "$REGION" \
  | ssh "$HOST" "python3 -c 'import base64,sys; exec(base64.b64decode(sys.argv.pop(1)))' $B64 $WS"
echo "To switch the check on: ssh $HOST 'cd /srv/workspaces/$WS && docker compose up -d mcp'"
