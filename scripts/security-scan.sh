#!/usr/bin/env bash
# Security scans: static analysis of the committed code
# (Semgrep) and a passive web scan of the notetaker's public address (OWASP
# ZAP baseline). Run before each notetaker release and at least every three
# months; keep the reports with the release.
#
#   scripts/security-scan.sh [output dir]      default: security-reports/<date>-<commit>
#
# Needs Docker. Scans exactly what's committed (git archive HEAD), not the
# working tree. The web scan is passive: it crawls the public pages and
# inspects the responses; it sends no attacks.
set -euo pipefail
cd "$(dirname "$0")/.."

SEMGREP_IMAGE=semgrep/semgrep:1.95.0
ZAP_IMAGE=zaproxy/zap-stable:2.17.0
# Pages to start the crawl from: one workspace's public pages and Zoom's return
# page, at NOTETAKER_SCAN_HOST (e.g. notetaker.example.com) and
# NOTETAKER_SCAN_WORKSPACE (e.g. acme).
# SCAN_TARGETS replaces those start pages (space-separated), e.g. Booking's
# public pages:
#   SCAN_TARGETS="https://book.acme.example/jane https://book.acme.example/jane/30min" scripts/security-scan.sh
if [ -n "${SCAN_TARGETS:-}" ]; then
  read -r -a TARGETS <<<"$SCAN_TARGETS"
else
  : "${NOTETAKER_SCAN_HOST:?set NOTETAKER_SCAN_HOST (or SCAN_TARGETS)}" "${NOTETAKER_SCAN_WORKSPACE:?set NOTETAKER_SCAN_WORKSPACE (or SCAN_TARGETS)}"
  TARGETS=("https://$NOTETAKER_SCAN_HOST/$NOTETAKER_SCAN_WORKSPACE/docs" "https://$NOTETAKER_SCAN_HOST/zoom/callback")
fi

commit=$(git rev-parse --short HEAD)
out=${1:-security-reports/$(date -u +%Y-%m-%d)-$commit}
mkdir -p "$out"
out=$(cd "$out" && pwd)
# Next to the reports, not in $TMPDIR: some Docker VMs mount only the home
# folder.
src=$(mktemp -d "$(dirname "$out")/.scan-src.XXXXXX")
trap 'rm -rf "$src"' EXIT
git archive HEAD | tar -x -C "$src"

echo "== Semgrep ($SEMGREP_IMAGE) on $commit"
docker run --rm -v "$src:/src:ro" -v "$out:/out" -w /src "$SEMGREP_IMAGE" \
  semgrep scan --metrics=off \
    --config p/default --config p/secrets --config p/javascript --config p/nodejs \
    --config p/docker-compose --config p/owasp-top-ten \
    --exclude docs --json --output /out/semgrep.json --quiet || true
python3 - "$out/semgrep.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print(f"files scanned: {len(d['paths']['scanned'])}, findings: {len(d['results'])}")
for r in d["results"]:
    print(f"  {r['extra'].get('severity')} {r['check_id'].split('.')[-1]} {r['path']}:{r['start']['line']}")
PY

chmod 777 "$out"
for url in "${TARGETS[@]}"; do
  name=$(echo "$url" | sed 's|https://[^/]*/||; s|/|-|g')
  echo "== ZAP baseline ($ZAP_IMAGE): $url"
  docker run --rm -v "$out:/zap/wrk" "$ZAP_IMAGE" zap-baseline.py -t "$url" -m 2 \
    -r "zap-$name.html" -J "zap-$name.json" -I 2>&1 | grep -E "WARN-NEW|FAIL-NEW|Total of" || true
done
echo "reports in $out"
