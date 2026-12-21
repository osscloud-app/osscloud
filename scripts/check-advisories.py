#!/usr/bin/env python3
"""Security advisories that affect the versions this release pins, and
upstream projects that are dying or changing their terms.

    scripts/check-advisories.py                 # print them (needs gh or GH_TOKEN)
    scripts/check-advisories.py --issues        # also open, update and close the GitHub issues
    scripts/check-advisories.py --issues --dry-run   # print what --issues would change
    scripts/check-advisories.py --issues --notify "$WEBHOOK"   # and post to Chat
    scripts/check-advisories.py --digest --notify "$WEBHOOK"   # the weekly digest
    scripts/check-advisories.py --only upstream # just the upstream health checks
    scripts/check-advisories.py --update-licences   # record today's licences

An advisory listed in ops/advisories-reviewed.tsv (with the reason) isn't
reported again, and its issue closes itself on the next --issues run.

--issues opens one issue per pinned version (<VAR>=<pin>) listing every
advisory that affects it, with the deadline of the most severe one, and one
issue per upstream health finding. An issue whose key is no longer reported
is closed (labelled auto-closed) and reopened if it comes back; one closed by
hand stays closed. Issues of an app whose check failed are left as they are.

--digest lists the open upgrade and security pull requests, the open security
issues with the days left to their deadlines, and the majors waiting for
approval on Renovate's Dependency Dashboard.

Reads each app's published GitHub security advisories (the repository's own
advisories, which most of these projects publish) and compares their
vulnerable ranges with versions.env. Run nightly by
.github/workflows/advisories.yml; see docs/UPDATES.md for what to do with an
issue. Also reports a new upstream Libredesk release (Renovate doesn't track
it).

Upstream health: for every project behind a pin (UPSTREAMS),
reports a repository that's archived, moved or gone; a licence different from
the one in ops/upstream-licences.tsv; no commit in 90 days or no release in
180; one person writing nearly all the commits; a runtime past (or within 90
days of) its end of life on endoflife.date; and a pin more than one minor
release behind. Each finding has a stable id (upstream-<name>-<check>...), so
ops/advisories-reviewed.tsv and the issue titles work the same way as for
advisories.

Standard library only. Exit code 1 if anything is found.
"""
import argparse
import base64
import collections
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Every upstream project behind a pin, for the health checks.
#   name    short id, used in finding ids (upstream-<name>-...)
#   repo    where it lives on GitHub. A move is reported; update it here
#           (the advisories follow it too).
#   pins    the variables holding the pinned version (pins(): versions.env, plus the
#           edge and notetaker files)
#   advisories  read its GitHub security advisories (first pin's version)
#   eol     runtimes: (endoflife.date product, version parts in a release
#           cycle). Their health is the vendor's support window; only the
#           archive, move and licence checks run on the repo.
#   behind  False where versions aren't major.minor (dates)
UPSTREAMS = [
    {"name": "caddy", "repo": "caddyserver/caddy", "pins": ["CADDY_VERSION", "EDGE_CADDY_VERSION"], "advisories": True},
    {"name": "caddy-dns-cloudflare", "repo": "caddy-dns/cloudflare", "pins": ["CADDY_DNS_CLOUDFLARE_VERSION"]},  # in the edge build
    {"name": "authentik", "repo": "goauthentik/authentik", "pins": ["AUTHENTIK_VERSION"], "advisories": True},
    {"name": "twenty", "repo": "twentyhq/twenty", "pins": ["TWENTY_VERSION"], "advisories": True},
    {"name": "mattermost", "repo": "mattermost/mattermost", "pins": ["MATTERMOST_VERSION"], "advisories": True},
    {"name": "cal.diy", "repo": "calcom/cal.diy", "pins": ["CALCOM_VERSION"], "advisories": True},
    {"name": "n8n", "repo": "n8n-io/n8n", "pins": ["N8N_VERSION"], "advisories": True},
    {"name": "documenso", "repo": "documenso/documenso", "pins": ["DOCUMENSO_VERSION"], "advisories": True},
    {"name": "invoiceninja", "repo": "invoiceninja/invoiceninja", "pins": ["INVOICENINJA_VERSION"], "advisories": True},
    {"name": "plane", "repo": "makeplane/plane", "pins": ["PLANE_VERSION"], "advisories": True},
    {"name": "mautic", "repo": "mautic/mautic", "pins": ["MAUTIC_VERSION"], "advisories": True},
    {"name": "vaultwarden", "repo": "dani-garcia/vaultwarden", "pins": ["VAULTWARDEN_VERSION"], "advisories": True},
    {"name": "kener", "repo": "rajnandan1/kener", "pins": ["KENER_VERSION"], "advisories": True},
    # LIBREDESK_IMAGE is built from this version plus the fork's branch.
    {"name": "libredesk", "repo": "abhinavxd/libredesk", "pins": ["LIBREDESK_VERSION"], "advisories": True},
    {"name": "teable", "repo": "teableio/teable", "pins": ["TABLES_VERSION"], "advisories": True, "behind": False},
    {"name": "shlink", "repo": "getshlink/shlink", "pins": ["LINKS_VERSION"], "advisories": True},
    {"name": "shlink-web-client", "repo": "getshlink/shlink-web-client", "pins": ["LINKS_WEB_VERSION"], "advisories": True},
    {"name": "silo", "repo": "pgsty/silo", "pins": ["SILO_VERSION"], "behind": False},
    # Notetaker: Attendee is built from a pinned commit, with local patches.
    {"name": "attendee", "repo": "attendee-labs/attendee", "pins": ["ATTENDEE_REF"]},
    # Speech to text, built from a release tag.
    {"name": "whisper.cpp", "repo": "ggml-org/whisper.cpp", "pins": ["WHISPER_CPP_VERSION"]},
    # Phone: the call server, built from a release tarball, and the
    # browser's SIP client, bundled into the launcher.
    {"name": "asterisk", "repo": "asterisk/asterisk", "pins": ["ASTERISK_VERSION"], "advisories": True},
    {"name": "jssip", "repo": "versatica/JsSIP", "pins": ["JSSIP_VERSION"]},
    {"name": "versitygw", "repo": "versity/versitygw", "pins": ["VERSITYGW_VERSION"]},
    # Runtimes.
    {"name": "postgres", "repo": "postgres/postgres", "pins": ["POSTGRES_VERSION", "NOTETAKER_POSTGRES_VERSION"], "eol": ("postgresql", 1)},
    {"name": "mysql", "repo": "mysql/mysql-server", "pins": ["MYSQL_VERSION"], "eol": ("mysql", 2)},
    # The notetaker's queue is Valkey too.
    {"name": "valkey", "repo": "valkey-io/valkey", "pins": ["VALKEY_VERSION", "NOTETAKER_VALKEY_VERSION"], "eol": ("valkey", 2)},
    {"name": "rabbitmq", "repo": "rabbitmq/rabbitmq-server", "pins": ["RABBITMQ_VERSION"], "eol": ("rabbitmq", 2)},
    {"name": "node", "repo": "nodejs/node", "pins": ["NODE_VERSION"], "eol": ("nodejs", 1)},
    {"name": "nginx", "repo": "nginx/nginx", "pins": ["NGINX_VERSION"], "eol": ("nginx", 2)},
    # Also every image tag ending in -alpine3.NN (pins()).
    {"name": "alpine", "repo": "alpinelinux/aports", "pins": ["ALPINE_VERSION"], "eol": ("alpine-linux", 2)},
]
# versions.env variable -> GitHub repository that publishes its advisories.
APPS = {u["pins"][0]: u["repo"] for u in UPSTREAMS if u.get("advisories")}
SEVERITY_ORDER = {"critical": 0, "high": 1, "medium": 2, "low": 3}


def token():
    t = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if t:
        return t
    try:
        return subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        sys.exit("check-advisories: set GH_TOKEN or sign in with `gh auth login`")


def api(path, tok, with_next=False):
    """GET a GitHub API path (or full URL). with_next: also return the next
    page's URL from the Link header (this endpoint pages by cursor)."""
    req = urllib.request.Request(
        path if path.startswith("https://") else "https://api.github.com" + path,
        headers={"Accept": "application/vnd.github+json", "Authorization": f"Bearer {tok}",
                 "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "oss-stack-advisories"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        data = json.load(r)
        if not with_next:
            return data
        m = re.search(r'<([^>]+)>;\s*rel="next"', r.headers.get("Link", ""))
        return data, (m[1] if m else None)


def reviewed():
    f = ROOT / "ops/advisories-reviewed.tsv"
    if not f.exists():
        return set()
    return {line.split("\t")[0].strip() for line in f.read_text().splitlines() if line.strip() and not line.startswith("#")}


def pins():
    out = {}
    for line in (ROOT / "versions.env").read_text().splitlines():
        m = re.match(r"^([A-Z0-9_]+)=(.*)$", line)
        if m:
            out[m[1]] = m[2]
    edge = (ROOT / "edge/compose.yaml").read_text()
    m = re.search(r"\$\{EDGE_CADDY_VERSION:-([0-9.]+)\}", edge)
    if m:
        out["EDGE_CADDY_VERSION"] = m[1]
    m = re.search(r"\$\{CADDY_DNS_CLOUDFLARE_VERSION:-(v?[0-9.]+)\}", edge)
    if m:
        out["CADDY_DNS_CLOUDFLARE_VERSION"] = m[1]
    # The notetaker pins its own images in its compose file, and Attendee's
    # commit in notetaker/.env.example (Renovate keeps that one current; each
    # server's notetaker/.env has its own copy).
    nt = (ROOT / "notetaker/compose.yaml").read_text()
    for var, pattern in [("NOTETAKER_POSTGRES_VERSION", r"image:\s*postgres:([\w.-]+)"),
                         ("NOTETAKER_VALKEY_VERSION", r"image:\s*valkey/valkey:([\w.-]+)"),
                         ("VERSITYGW_VERSION", r"image:\s*versity/versitygw:([\w.-]+)")]:
        m = re.search(pattern, nt)
        if m:
            out[var] = m[1]
    m = re.search(r"^ARG WHISPER_CPP_VERSION=(v?[0-9.]+)\s*$", (ROOT / "notetaker/whisper/Dockerfile").read_text(), re.M)
    if m:
        out["WHISPER_CPP_VERSION"] = m[1]
    m = re.search(r"^ARG ASTERISK_VERSION=([0-9.]+)\s*$", (ROOT / "phone/asterisk/Dockerfile").read_text(), re.M)
    if m:
        out["ASTERISK_VERSION"] = m[1]
    try:
        out["JSSIP_VERSION"] = json.loads((ROOT / "launcher/phone-lib/package.json").read_text())["devDependencies"]["jssip"]
    except (OSError, KeyError, ValueError):
        pass
    m = re.search(r"^ATTENDEE_REF=([0-9a-f]{7,40})\s*$", (ROOT / "notetaker/.env.example").read_text(), re.M)
    if m:
        out["ATTENDEE_REF"] = m[1]
    return out


# Teable's tags: release.<date>T<time>Z.<build>, compared by date and time only.
DATETAG = re.compile(r"release\.(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)Z(?:\.\d+)?")


def is_datetag(v):
    return bool(DATETAG.fullmatch((v or "").strip()))


def vtuple(v):
    """'v2.59.1-alpine' -> (2, 59, 1, 0); 'release.2026-11-26T03-09-42Z.1729'
    -> (2026, 11, 26, 3, 9, 42); None if it is neither."""
    m = DATETAG.fullmatch(v.strip())
    if m:
        return tuple(int(x) for x in m.groups())
    v = v.strip().lstrip("vV").split("-")[0].split("+")[0]
    if not re.fullmatch(r"\d+(\.\d+)*", v):
        return None
    t = tuple(int(x) for x in v.split("."))
    return t + (0,) * (4 - len(t))


def in_range(version, rng):
    """True/False if `version` is inside a GitHub range like '>= 2.0, < 2.47.6'
    or '>=1.0.0 <2.0.0'; None when the range can't be read (e.g. 'main')."""
    v = vtuple(version)
    if v is None or not rng:
        return None
    parts = re.findall(r"(<=|>=|<|>|=)?\s*v?(\d[\w.+-]*)", rng)
    if not parts or re.sub(r"(<=|>=|<|>|=)?\s*v?\d[\w.+-]*|[,\s]", "", rng):
        return None
    for op, ref in parts:
        r = vtuple(ref)
        if r is None:
            return None
        if not {"<": v < r, "<=": v <= r, ">": v > r, ">=": v >= r, "": v == r, "=": v == r}[op]:
            return False
    return True


def fixed_versions(vulns, dates=False):
    """Every version named as fixed ('4.4.18, 5.2.9', '>= 2.47.6'), or with
    dates=True every Teable tag. Certified lines ('22.8-cert3') are left out."""
    out = []
    for x in vulns:
        text = x.get("patched_versions") or ""
        if dates:
            out += [vtuple(m[0]) for m in DATETAG.finditer(text)]
            continue
        for ref, cert in re.findall(r"v?(\d+(?:\.\d+)+)(-cert\d+)?", DATETAG.sub(" ", text)):
            t = vtuple(ref)
            if t and not cert:
                out.append(t)
    return out


def datetag_verdict(v, vulns):
    """verdict() for a Teable tag: not affected when any fix is at or before it."""
    fixes = fixed_versions(vulns, dates=True)
    if fixes:
        return "no" if v >= min(fixes) else "yes"
    bounds = [vtuple(m[1]) for x in vulns
              for m in [re.fullmatch(r"\s*<\s*(release\.\S+)\s*", x.get("vulnerable_version_range") or "")]
              if m and is_datetag(m[1])]
    if bounds:
        return "yes" if v < max(bounds) else "no"
    return "unknown"


def verdict(version, vulns):
    """'yes', 'no' or 'unknown': does the advisory affect `version`?

    The fixed versions decide first. Not affected: at or above a fix on the
    same major.minor; at or above every fix; or, with no fix on the same
    major.minor, at or above every fix on the same major. Then the ranges."""
    v = vtuple(version)
    if v is None:
        return "unknown"
    if is_datetag(version):
        return datetag_verdict(v, vulns)
    fixes = fixed_versions(vulns)
    if fixes:
        same_minor = [f for f in fixes if f[:2] == v[:2]]
        if same_minor and v >= min(same_minor):
            return "no"
        if v >= max(fixes):
            return "no"
        same_major = [f for f in fixes if f[0] == v[0]]
        if not same_minor and same_major and v >= max(same_major):
            return "no"
    ranges = [in_range(version, x.get("vulnerable_version_range") or "") for x in vulns]
    # Several ranges that are only "< X" (n8n writes one per release line):
    # each one covers X's own line, not everything below X.
    uppers = [re.fullmatch(r"\s*<\s*v?(\d[\w.]*)\s*", x.get("vulnerable_version_range") or "") for x in vulns]
    if len(vulns) > 1 and all(uppers):
        tops = [vtuple(m[1]) for m in uppers]
        lowest_major = min(t[0] for t in tops)
        ranges = []
        for t in tops:
            same_major = [u for u in tops if u[0] == t[0]]
            if t == min(same_major):
                start = (0, 0, 0, 0) if t[0] == lowest_major else (t[0], 0, 0, 0)
            else:
                start = t[:2] + (0, 0)
            ranges.append(start <= v < t)
    if True in ranges:
        return "yes"
    if ranges and all(r is False for r in ranges):
        return "no"
    return "unknown"


def recent(date, days):
    import datetime
    try:
        d = datetime.date.fromisoformat(date)
    except ValueError:
        return True
    return (datetime.date.today() - d).days <= days


def affecting(tok, var, repo, version):
    found = []
    url = f"/repos/{repo}/security-advisories?state=published&per_page=100"
    for _ in range(20):  # at most 2,000 advisories per app
        try:
            advs, url = api(url, tok, with_next=True)
        except Exception as e:  # one app's API failing must not hide the others
            found.append({"error": f"{repo}: {e}", "var": var})
            return found
        for a in advs:
            vulns = a.get("vulnerabilities") or []
            published = (a.get("published_at") or "")[:10]
            v = verdict(version, vulns)
            # Unreadable ones only while they're new (60 days).
            if v == "yes" or (v == "unknown" and recent(published, 60) and a.get("severity") in ("critical", "high")):
                fixed = ", ".join(sorted({x.get("patched_versions") or "" for x in vulns} - {""})) or "not yet"
                found.append({
                    "var": var, "repo": repo, "version": version,
                    "id": a["ghsa_id"], "cve": a.get("cve_id") or "", "severity": a.get("severity") or "unknown",
                    "summary": a.get("summary", "").strip(), "url": a.get("html_url", ""),
                    "fixed": fixed, "published": published, "certain": v == "yes",
                })
        if not url:
            break
    return found


def libredesk_release(tok, version):
    try:
        rel = api("/repos/abhinavxd/libredesk/releases/latest", tok)
    except Exception:
        return None
    tag = rel.get("tag_name", "")
    if vtuple(tag) and vtuple(version) and vtuple(tag) > vtuple(version):
        return {"tag": tag, "url": rel.get("html_url", ""), "published": (rel.get("published_at") or "")[:10]}
    return None


# --- Upstream health ---------------------------------------
#
# Signs that a project is winding down or changing its terms, for everything
# in UPSTREAMS.

STALE_COMMIT_DAYS = 90
STALE_RELEASE_DAYS = 180
EOL_SOON_DAYS = 90
SOLO_SHARE = 0.8         # one person wrote this share of the year's commits...
SOLO_MIN_COMMITS = 20    # ...out of at least this many
LICENCES = ROOT / "ops/upstream-licences.tsv"
PRERELEASE = re.compile(r"(?i)alpha|beta|rc|dev|nightly|canary|preview|snapshot")
BOTS = {"renovate", "dependabot", "github-actions", "weblate", "crowdin-bot", "n8n-assistant", "mattermost-build"}

WHAT_TO_DO = {
    "moved": "Read why it moved (README, announcements). A move often comes with a new licence or a split between free and paid "
             "code: `calcom/cal.com` became `calcom/cal.diy`, with the commercial code taken private. If it is only a "
             "rename, change `repo` in UPSTREAMS (scripts/check-advisories.py); that ends this finding.",
    "gone": "The repository is deleted, private or blocked. Find out which (the project's site, its Docker images). "
            "Treat it as the end of updates: plan the replacement now.",
    "archived": "The project accepts no more changes, so no more security fixes. Plan the replacement, or a patched build, "
                "before the next advisory.",
    "licence": "Read the new licence. Does it still allow running new versions with no per-user fee (R3)? The pinned "
               "versions keep their old licence; updates don't. Record it: "
               "`python3 scripts/check-advisories.py --update-licences` and commit ops/upstream-licences.tsv.",
    "activity": "Look at the project's issues and discussions for a maintainer statement, and at its forks. If it's fading, choose "
                "the replacement before a security fix is needed. If it's fine (finished, or busy elsewhere), add the id to "
                "ops/advisories-reviewed.tsv with why, and when to look again.",
    "eol": "Move to a supported release cycle: a major upgrade, so canary first (databases need a dump and restore or "
           "pg_upgrade; see the release notes). Until then, security fixes stop.",
    "behind": "Merge Renovate's pull request, or say why the pin stays (ops/advisories-reviewed.tsv). Every skipped release "
              "makes the next security fix a bigger upgrade.",
}


def now():
    return datetime.datetime.now(datetime.timezone.utc)


def age_days(iso):
    return (now() - datetime.datetime.fromisoformat(iso.replace("Z", "+00:00"))).days


def get_json(url, tok=None):
    """GET; None on 404/410/451 (gone), raises on anything else."""
    try:
        if tok:
            return api(url, tok)
        req = urllib.request.Request(url, headers={"User-Agent": "oss-stack-advisories", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if e.code in (404, 410, 451):
            return None
        raise


def release_version(tag):
    """'n8n@2.48.7' / 'version/2026.8.6' / 'v1.5.0' -> version tuple; None for
    pre-releases and tags that aren't versions ('stable')."""
    if PRERELEASE.search(tag):
        return None
    m = re.search(r"\d+(?:\.\d+)+", tag)
    return vtuple(m[0]) if m else None


def licence_now(repo, tok):
    """(SPDX id, fingerprint). GitHub says NOASSERTION for most custom and
    dual licences, so the fingerprint (the start of the licence text, letters
    only: copyright years don't count) catches a change behind that."""
    lic = get_json(f"/repos/{repo}/license", tok)
    if lic is None:
        return "none", ""
    spdx = (lic.get("license") or {}).get("spdx_id") or "NOASSERTION"
    text = base64.b64decode(lic.get("content") or "").decode("utf-8", "replace")
    letters = re.sub(r"[^a-z]", "", text.lower())[:1500]
    return spdx, hashlib.sha256(letters.encode()).hexdigest()[:12]


def licences_recorded():
    out = {}
    if LICENCES.exists():
        for line in LICENCES.read_text().splitlines():
            if line.strip() and not line.startswith("#"):
                name, repo, spdx, fp, seen = (line.split("\t") + [""] * 5)[:5]
                out[name] = {"repo": repo, "spdx": spdx, "fp": fp, "seen": seen}
    return out


def update_licences(tok):
    rows = []
    for u in UPSTREAMS:
        spdx, fp = licence_now(u["repo"], tok)
        rows.append(f"{u['name']}\t{u['repo']}\t{spdx}\t{fp}\t{now().date()}")
        print(f"{u['name']:22} {spdx:14} {fp}")
    LICENCES.write_text(
        "# Each upstream's licence as last reviewed (scripts/check-advisories.py\n"
        "# --update-licences writes it). The nightly job reports any difference.\n"
        "# Tab-separated: name, repository, SPDX id (NOASSERTION: GitHub couldn't\n"
        "# tell, usually a custom or dual licence), fingerprint of the licence\n"
        "# text, date recorded.\n" + "\n".join(rows) + "\n")


def release_cycles(u, p):
    """{cycle: [vars]} for a runtime's pins, e.g. {'17': ['POSTGRES_VERSION', ...]}."""
    _, parts = u["eol"]
    out = collections.defaultdict(list)
    for var in u["pins"]:
        m = re.match(r"v?(\d+(?:\.\d+)*)", p.get(var) or "")
        if m:
            out[".".join(m[1].split(".")[:parts])].append(var)
    if u["name"] == "alpine":  # postgres:17.12-alpine3.24 and the like
        for var, value in sorted(p.items()):
            m = re.search(r"-alpine(\d+\.\d+)", value)
            if m:
                out[m[1]].append(var)
    return out


def year_authors(repo, branch, tok, errors):
    """Commits per person on the default branch in the last year, bots left
    out. GitHub's contributor statistics cover the whole year in one call, but
    only count commits from emails linked to an account, and come back empty
    for some forks; a small project is counted from its commit list instead
    (the latest 1,000)."""
    authors = collections.Counter()
    cutoff = (now() - datetime.timedelta(days=365)).timestamp()
    url = f"https://api.github.com/repos/{repo}/stats/contributors"
    for attempt in range(6):  # 202 while GitHub computes them
        req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "Authorization": f"Bearer {tok}",
                                                   "User-Agent": "oss-stack-advisories"})
        with urllib.request.urlopen(req, timeout=60) as r:
            if r.status == 202:
                time.sleep(5)
                continue
            for a in json.load(r) or []:
                who = (a.get("author") or {}).get("login") or "?"
                n = sum(w["c"] for w in a.get("weeks", []) if w["w"] >= cutoff)
                if n and not (who.endswith("[bot]") or who.lower() in BOTS):
                    authors[who] += n
            break
    else:
        errors.append(f"{repo}: GitHub's contributor statistics weren't ready; maintainer check skipped")
        return authors
    if sum(authors.values()) >= SOLO_MIN_COMMITS:
        return authors
    authors.clear()
    since = (now() - datetime.timedelta(days=365)).strftime("%Y-%m-%dT%H:%M:%SZ")
    url, rows = f"/repos/{repo}/commits?sha={branch}&since={since}&per_page=100", []
    for _ in range(10):
        commits, url = api(url, tok, with_next=True)
        rows += commits
        if not url:
            break
    # The same person, committing from an email not linked to their account.
    login_of = {c["commit"]["author"]["name"]: c["author"]["login"] for c in rows if c.get("author")}
    for c in rows:
        name = (c["commit"].get("author") or {}).get("name") or "?"
        who = (c.get("author") or {}).get("login") or login_of.get(name) or name
        if not (who.endswith("[bot]") or who.lower() in BOTS):
            authors[who] += 1
    return authors


def health(u, p, tok, licences, errors):
    """Findings for one upstream (dicts with id, name, kind, summary, url)."""
    name, repo = u["name"], u["repo"]
    found = []

    def finding(id_suffix, kind, summary, url=f"https://github.com/{repo}"):
        found.append({"id": f"upstream-{name}-{id_suffix}", "name": name, "kind": kind, "summary": summary,
                      "url": url, "pins": ", ".join(f"{v}={p[v]}" for v in u["pins"] if p.get(v))})

    try:
        info = get_json(f"/repos/{repo}", tok)
        if info is None:
            finding("gone", "gone", f"{name}: github.com/{repo} no longer exists (deleted, private or blocked)")
            return found
        if info["full_name"].lower() != repo.lower():
            finding(f"moved-{info['full_name']}", "moved", f"{name}: github.com/{repo} now redirects to {info['full_name']}",
                    info["html_url"])
        if info.get("archived"):
            finding("archived", "archived", f"{name}: {info['full_name']} is archived (read-only, no more fixes)", info["html_url"])

        spdx, fp = licence_now(repo, tok)
        was = licences.get(name)
        if not was:
            finding("licence-unrecorded", "licence",
                    f"{name}: licence {spdx} isn't in ops/upstream-licences.tsv yet, so a change can't be seen")
        elif spdx != was["spdx"] or (spdx in ("NOASSERTION", "none") and fp != was["fp"]):
            change = f"{was['spdx']} -> {spdx}" if spdx != was["spdx"] else f"{spdx}, text changed"
            finding(f"licence-{spdx}-{fp}", "licence", f"{name}: licence changed since {was['seen']} ({change})",
                    f"https://github.com/{info['full_name']}/blob/{info['default_branch']}/LICENSE")

        if u.get("eol"):
            product = u["eol"][0]
            for cycle, vars_ in sorted(release_cycles(u, p).items()):
                rel = get_json(f"https://endoflife.date/api/v1/products/{product}/releases/{cycle}")
                if rel is None:
                    errors.append(f"endoflife.date has no {product} {cycle} ({', '.join(vars_)})")
                    continue
                r = rel["result"]
                eol, where = r.get("eolFrom"), ", ".join(vars_)
                link = f"https://endoflife.date/{product}"
                if r.get("isEol"):
                    finding(f"eol-{cycle}", "eol", f"{name} {cycle} ({where}) reached end of life on {eol}", link)
                elif eol and -age_days(eol + "T00:00:00Z") <= EOL_SOON_DAYS:
                    finding(f"eol-soon-{cycle}", "eol", f"{name} {cycle} ({where}) reaches end of life on {eol}", link)
            return found  # runtimes: the rest doesn't apply (mirrors, LTS lines)

        branch = info["default_branch"]
        last = get_json(f"/repos/{repo}/commits?sha={branch}&per_page=1", tok) or []
        if last:
            when = last[0]["commit"]["committer"]["date"]
            if age_days(when) >= STALE_COMMIT_DAYS:
                finding("no-commits", "activity",
                        f"{name}: no commit on {branch} since {when[:10]} ({age_days(when)} days)",
                        f"https://github.com/{repo}/commits/{branch}")

        releases = get_json(f"/repos/{repo}/releases?per_page=100", tok) or []
        releases = [r for r in releases if r.get("published_at")]
        if releases:
            newest = max(r["published_at"] for r in releases)
            if age_days(newest) >= STALE_RELEASE_DAYS:
                finding("no-release", "activity",
                        f"{name}: no release since {newest[:10]} ({age_days(newest)} days)",
                        f"https://github.com/{repo}/releases")

        pinned = p.get(u["pins"][0]) or ""
        if releases and u.get("behind", True) and pinned:
            stable = [(v, r) for r in releases if not r.get("prerelease") for v in [release_version(r["tag_name"])] if v]
            ours = vtuple(pinned)
            if re.fullmatch(r"[0-9a-f]{7,40}", pinned):
                # A commit: the pinned version is the newest release made before it.
                c = get_json(f"/repos/{repo}/commits/{pinned}", tok)
                made = c["commit"]["committer"]["date"] if c else None
                before = [v for v, r in stable if made and r["published_at"] <= made]
                ours = max(before) if before else None
            if ours and stable:
                newer = sorted({v[:2] for v, _ in stable if v[:2] > ours[:2]})
                if len(newer) >= 2:
                    latest = max(stable, key=lambda x: x[0])[1]["tag_name"]
                    finding(f"behind-{pinned}", "behind",
                            f"{name}: pinned {pinned}, {len(newer)} minor releases behind {latest}",
                            f"https://github.com/{repo}/releases")

        authors = year_authors(repo, branch, tok, errors)
        total = sum(authors.values())
        if total >= SOLO_MIN_COMMITS:
            who, n = authors.most_common(1)[0]
            if n / total >= SOLO_SHARE:
                finding("single-maintainer", "activity",
                        f"{name}: one person ({who}) wrote {n} of the {total} commits in the last year",
                        f"https://github.com/{repo}/graphs/contributors")
    except Exception as e:  # one project's API failing must not hide the others
        errors.append(f"{repo}: {e}")
    return found


def upstream_health(tok, p):
    """(findings, errors, names of the upstreams that had an error)."""
    licences, errors, found, failed = licences_recorded(), [], [], set()
    for u in UPSTREAMS:
        before = len(errors)
        found += health(u, p, tok, licences, errors)
        if len(errors) > before:
            failed.add(u["name"])
    return found, errors, failed


def gh(*args):
    return subprocess.run(["gh", *args], capture_output=True, text=True, check=True).stdout


def issue_exists(key):
    # Quoted, so an id like upstream-cal.diy-no-release is one phrase; the
    # search still matches loosely, so the exact check below decides.
    out = gh("issue", "list", "--state", "all", "--search", f'"{key}" in:title', "--json", "title", "--limit", "50")
    return any(key in i["title"] for i in json.loads(out or "[]"))


def ensure_labels(names):
    for n in names:
        subprocess.run(["gh", "label", "create", n, "--force", "--color", "B60205" if n.startswith("security") else "5319E7"],
                       capture_output=True, text=True)


def notify(url, text):
    req = urllib.request.Request(url, data=json.dumps({"text": text}).encode(), headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=15)
    except Exception as e:
        print(f"note: Chat notification failed: {e}", file=sys.stderr)


# --- Issues ------------------------------------------------
#
# Advisories: one issue per pinned version (<VAR>=<pin>), listing every
# advisory that affects it. Upstream health: one issue per finding. An issue
# closes itself (labelled auto-closed) once its key is no longer reported, and
# reopens if it is reported again. One closed by hand stays closed.

AUTO_CLOSED = "auto-closed"
WINDOWS = {"critical": datetime.timedelta(hours=24), "high": datetime.timedelta(days=7)}
MARKER = re.compile(r"<!-- check-advisories (.*?) -->")
GROUP_TITLE = re.compile(r"^security\((\w+)\): (\S+) ([A-Z0-9_]+=\S+): \d+ advisor(?:y|ies)$")
ADVISORY_TITLE = re.compile(r"^security\((\w+)\): (\S+) (GHSA-[\w-]+) ")
UPSTREAM_TITLE = re.compile(r"^upstream\(\w+\): .* (upstream-\S+)$")


def app_name(var):
    return var.removesuffix("_VERSION").lower()


def deadline(severity, start):
    """Critical: 24 hours. High: 7 days. Otherwise the next weekly release
    (the end of the next Monday)."""
    if severity in WINDOWS:
        return start + WINDOWS[severity]
    days = (7 - start.weekday()) % 7 or 7
    return datetime.datetime.combine(start.date() + datetime.timedelta(days=days), datetime.time(23, 59),
                                     datetime.timezone.utc)


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%MZ")


def parse_iso(s):
    return datetime.datetime.strptime(s, "%Y-%m-%dT%H:%MZ").replace(tzinfo=datetime.timezone.utc)


def marker(body):
    """The key=value pairs of the check-advisories comment in an issue body."""
    m = MARKER.search(body or "")
    return dict(x.split("=", 1) for x in m[1].split() if "=" in x) if m else {}


def classify(title):
    """('group', 'VAR=pin', app), ('advisory', GHSA id, app),
    ('upstream', finding id, None), or None for any other issue."""
    m = GROUP_TITLE.match(title)
    if m:
        return "group", m[3], m[2]
    m = ADVISORY_TITLE.match(title)
    if m:
        return "advisory", m[3], m[2]
    m = UPSTREAM_TITLE.match(title)
    if m:
        return "upstream", m[1], None
    return None


def upstream_of(finding_id):
    """The UPSTREAMS entry a finding id belongs to (longest matching name)."""
    hits = [u for u in UPSTREAMS if finding_id.startswith(f"upstream-{u['name']}-")]
    return max(hits, key=lambda u: len(u["name"])) if hits else None


def group_title(key, fs):
    n = len(fs)
    return f"security({fs[0]['severity']}): {app_name(key.split('=')[0])} {key}: {n} advisor{'y' if n == 1 else 'ies'}"


def first_seen(fs, prev, reported, now_):
    """{advisory id: when it was first reported}: the earliest of its own
    earlier issue (`reported`) and the previous body's record, else now."""
    old = marker(prev)
    seen = {}
    for x in filter(None, old.get("seen", "").split(",")):
        ghsa, _, t = x.partition("@")
        seen[ghsa] = parse_iso(t)
    if old.get("since"):  # bodies without seen=
        for ghsa in re.findall(r"^- \[[ xX]\] \[(GHSA-[\w-]+)\]", prev or "", re.M):
            seen.setdefault(ghsa, parse_iso(old["since"]))
    return {f["id"]: min(t for t in (seen.get(f["id"]), reported.get(f["id"]), now_) if t) for f in fs}


def group_body(key, fs, prev, now_, reported=None):
    """The issue body for the advisories `fs` (most severe first) affecting
    key. The deadline is the earliest of each advisory's own deadline, counted
    from when it was first reported (first_seen()). Keeps the ticks from the
    previous body."""
    var = key.split("=")[0]
    sev = fs[0]["severity"]
    seen = first_seen(fs, prev, reported or {}, now_)
    due, i = min((deadline(f["severity"], seen[f["id"]]), i) for i, f in enumerate(fs))
    by = fs[i]
    window = {"critical": "patch within 24 hours", "high": "patch within 7 days"}.get(by["severity"],
                                                                                    "in the next weekly release")
    ticked = set(re.findall(r"^- \[[xX]\] \[(GHSA-[\w-]+)\]", prev or "", re.M))
    n = len(fs)
    lines = [
        f"<!-- check-advisories key={key} severity={sev} since={iso(min(seen.values()))} deadline={iso(due)} "
        f"seen={','.join(f'{x}@{iso(t)}' for x, t in seen.items())} -->",
        f"**{n} published advisor{'y affects' if n == 1 else 'ies affect'} `{key}`** (versions.env).",
        "",
        f"**Deadline:** {due:%Y-%m-%d %H:%M} UTC ({by['id']}, {by['severity']}: {window}, "
        f"first reported {seen[by['id']]:%Y-%m-%d}).",
        "",
    ]
    for f in fs:
        box = "x" if f["id"] in ticked else " "
        cve = f" {f['cve']}" if f["cve"] else ""
        sure = "certain" if f["certain"] else "unknown: the range couldn't be read, check by hand"
        lines.append(f"- [{box}] [{f['id']}]({f['url']}){cve} · {f['severity']} · fixed in {f['fixed']} · {sure}: {f['summary']}")
    lines += [
        "",
        "**What to do** (docs/UPDATES.md, Security fixes):",
        f"1. Read each advisory: does it apply to how {app_name(var)} runs here? Tick it once reviewed. One that can't be "
        "reached goes in ops/advisories-reviewed.tsv with the reason.",
        f"2. Bump `{var}` in versions.env to a fixed version (Renovate may already have a pull request), and add the "
        "minimum to ops/min-versions.tsv so no release can go below it.",
        "3. Release it by the deadline: a hotfix for critical and high, otherwise the weekly release. Canary, then "
        "early, then general.",
        f"4. This issue closes itself once the nightly check no longer reports `{key}`. A new advisory for the same pin "
        "is added here; a new pin opens a new issue.",
    ]
    return "\n".join(lines) + "\n"


def upstream_body(f):
    return (
        f"**{f['summary']}**\n\n- Where: {f['url']}\n- Pinned: {f['pins'] or 'n/a'}\n- Finding: `{f['id']}`\n\n"
        f"**What to do** (docs/UPDATES.md, Upstream health):\n{WHAT_TO_DO[f['kind']]}\n\n"
        "Accepted as it is? Add the finding's id to ops/advisories-reviewed.tsv with the reason. This issue then "
        "closes itself.\n"
    )


def close_reason(vars_, ids, reviewed_ids, pins_):
    now_pinned = ", ".join(f"`{v}={pins_[v]}`" for v in vars_ if pins_.get(v)) or "nothing"
    listed = [x for x in ids if x in reviewed_ids]
    s = f"No longer reported by the nightly check. Now pinned: {now_pinned}."
    if listed:
        s += f" Reviewed in ops/advisories-reviewed.tsv: {', '.join(listed)}."
    return s


def plan_issues(findings, ups, issues, reviewed_ids, skip_apps, skip_upstreams, checked, pins_, now_):
    """What to open, edit, reopen and close.

    issues: every issue labelled security or upstream, any state, as gh
    returns them (number, title, body, state, labels). skip_apps and
    skip_upstreams: names whose check failed this run; their issues stay as
    they are. checked: the halves that ran ({'advisories', 'upstream'}).
    Returns a list of actions: dicts with 'do' (open, edit, close) and 'title'."""
    known = []
    for i in issues:
        c = classify(i["title"])
        if c:
            labels = {x["name"] if isinstance(x, dict) else x for x in i.get("labels") or []}
            known.append({**i, "kind": c[0], "key": c[1], "app": c[2], "labels": labels,
                          "open": i["state"].upper() == "OPEN", "body": i.get("body") or ""})
    by_key = collections.defaultdict(list)
    for i in known:
        by_key[(i["kind"], i["key"])].append(i)

    def current(kind, key):
        """The open issue for this key, else the newest closed one."""
        found = sorted(by_key.get((kind, key), []), key=lambda i: (i["open"], i["number"]))
        return found[-1] if found else None

    def edit(cur, title, body, labels, new=(), comment=None):
        add = labels - cur["labels"]
        remove = {x for x in cur["labels"] if x.startswith("security/") or x == AUTO_CLOSED} - labels
        if cur["open"] and title == cur["title"] and body == cur["body"] and not add and not remove:
            return None
        return {"do": "edit", "number": cur["number"], "title": title, "body": body, "add": add, "remove": remove,
                "reopen": not cur["open"], "new": list(new), "comment": comment}

    # Advisories whose per-advisory issue was closed by hand.
    accepted = {i["key"] for i in known if i["kind"] == "advisory" and not i["open"] and AUTO_CLOSED not in i["labels"]}
    # When each advisory's per-advisory issue was opened, any state.
    reported = {}
    for i in known:
        if i["kind"] == "advisory" and i.get("createdAt"):
            t = datetime.datetime.fromisoformat(i["createdAt"].replace("Z", "+00:00"))
            reported[i["key"]] = min(t, reported.get(i["key"], t))
    groups = collections.defaultdict(list)
    for f in findings:
        if f["id"] not in accepted:
            groups[f"{f['var']}={f['version']}"].append(f)

    actions = []
    for key, fs in sorted(groups.items()):
        fs.sort(key=lambda f: (SEVERITY_ORDER.get(f["severity"], 9), f["id"]))
        ids = [f["id"] for f in fs]
        title, labels = group_title(key, fs), {"security", f"security/{fs[0]['severity']}"}
        cur = current("group", key)
        if cur is None:
            actions.append({"do": "open", "key": key, "title": title, "body": group_body(key, fs, "", now_, reported),
                            "labels": labels, "new": ids})
            into = None
        else:
            into = cur["number"]
            new = [x for x in ids if x not in cur["body"]]
            hand_closed = not cur["open"] and AUTO_CLOSED not in cur["labels"]
            if not (hand_closed and not new):
                a = edit(cur, title, group_body(key, fs, cur["body"], now_, reported), labels, new,
                         "Reported again by the nightly check." if not cur["open"] else None)
                if a:
                    actions.append({**a, "key": key})
        for i in known:
            if i["kind"] == "advisory" and i["open"] and i["key"] in ids:
                actions.append({"do": "close", "number": i["number"], "title": i["title"], "into": key,
                                "into_number": into})

    for f in ups:
        cur = current("upstream", f["id"])
        if cur is None:
            title = f"upstream({f['kind']}): {f['summary'][:90]} {f['id']}"
            actions.append({"do": "open", "key": f["id"], "title": title, "body": upstream_body(f),
                            "labels": {"upstream"}, "new": [f["id"]]})
        elif not cur["open"] and AUTO_CLOSED in cur["labels"]:
            actions.append({**edit(cur, cur["title"], cur["body"], cur["labels"] - {AUTO_CLOSED},
                                   comment="Reported again by the nightly check."), "key": f["id"]})

    reported_ids = {f["id"] for f in findings}
    up_ids = {f["id"] for f in ups}
    vars_by_app = {app_name(v): [v] + (["EDGE_CADDY_VERSION"] if v == "CADDY_VERSION" else []) for v in APPS}
    for i in sorted(known, key=lambda i: i["number"]):
        if not i["open"]:
            continue
        if i["kind"] in ("group", "advisory"):
            if "advisories" not in checked or i["app"] in skip_apps:
                continue
            if i["kind"] == "group" and i["key"] in groups or i["kind"] == "advisory" and i["key"] in reported_ids:
                continue
            ids = re.findall(r"GHSA-[\w-]+", i["body"]) if i["kind"] == "group" else [i["key"]]
            vars_ = [i["key"].split("=")[0]] if i["kind"] == "group" else vars_by_app.get(i["app"], [])
            actions.append({"do": "close", "number": i["number"], "title": i["title"],
                            "reason": close_reason(vars_, list(dict.fromkeys(ids)), reviewed_ids, pins_)})
        else:
            u = upstream_of(i["key"])
            if "upstream" not in checked or i["key"] in up_ids or (u and u["name"] in skip_upstreams):
                continue
            actions.append({"do": "close", "number": i["number"], "title": i["title"],
                            "reason": close_reason(u["pins"] if u else [], [i["key"]], reviewed_ids, pins_)})
    return actions


def apply_issues(actions, dry_run):
    """Carries out plan_issues()'s actions, or with dry_run prints them."""
    opened = {}
    for a in actions:
        n = a.get("number")
        if a["do"] == "open":
            if dry_run:
                print(f"would open: {a['title']}")
                continue
            url = gh("issue", "create", "--title", a["title"], "--body", a["body"],
                     "--label", ",".join(sorted(a["labels"]))).strip()
            opened[a["key"]] = int(url.rstrip("/").rsplit("/", 1)[-1])
            print(f"opened {url}: {a['title']}")
        elif a["do"] == "edit":
            verb = "reopen" if a["reopen"] else "edit"
            extra = f" (new: {', '.join(a['new'])})" if a["new"] else ""
            if dry_run:
                print(f"would {verb} #{n}: {a['title']}{extra}")
                continue
            if a["reopen"]:
                gh("issue", "reopen", str(n))
            args = ["issue", "edit", str(n), "--title", a["title"], "--body", a["body"]]
            for x in sorted(a["add"]):
                args += ["--add-label", x]
            for x in sorted(a["remove"]):
                args += ["--remove-label", x]
            gh(*args)
            if a.get("comment"):
                gh("issue", "comment", str(n), "--body", a["comment"])
            print(f"{verb}ed #{n}: {a['title']}{extra}")
        else:
            if a.get("into"):
                target = a.get("into_number") or opened.get(a["into"])
                comment = f"Now tracked with the other advisories for `{a['into']}` in #{target or '(new issue)'}."
            else:
                comment = a["reason"]
            if dry_run:
                print(f"would close #{n}: {a['title']}\n    {comment}")
                continue
            gh("issue", "edit", str(n), "--add-label", AUTO_CLOSED)
            gh("issue", "close", str(n), "--comment", comment)
            print(f"closed #{n}: {a['title']}")


def bot_issues():
    """Every issue labelled security or upstream, any state."""
    seen = {}
    for label in ("security", "upstream"):
        out = gh("issue", "list", "--state", "all", "--label", label, "--limit", "2000",
                 "--json", "number,title,body,state,labels,createdAt")
        for i in json.loads(out or "[]"):
            seen[i["number"]] = i
    return list(seen.values())


# --- Monday digest -----------------------------------------

def api_all(path, tok):
    out, url = [], path
    for _ in range(20):
        page, url = api(url, tok, with_next=True)
        out += page
        if not url:
            break
    return out


def pending_majors(body):
    """The updates waiting for approval on Renovate's Dependency Dashboard."""
    m = re.search(r"^## Pending Approval\s*$(.*?)(?=^## |\Z)", body or "", re.M | re.S)
    if not m:
        return []
    return [x.strip() for x in re.findall(r"^\s*- \[ \] <!-- approve-branch=[^>]*-->(.+)$", m[1], re.M)]


def days_left(issue, now_):
    """Days until the issue's deadline (negative when overdue); None if it has none."""
    mk = marker(issue.get("body"))
    if "deadline" in mk:
        due = parse_iso(mk["deadline"])
    else:
        sev = next((x["name"].split("/", 1)[1] for x in issue.get("labels") or [] if x["name"].startswith("security/")), None)
        if not sev:
            return None
        due = deadline(sev, datetime.datetime.fromisoformat(issue["created_at"].replace("Z", "+00:00")))
    return (due - now_).total_seconds() / 86400


def when(d):
    if d is None:
        return "no deadline"
    if d < 0:
        n = -int(d // 1)
        return f"overdue by {n} day{'s' if n != 1 else ''}"
    if d < 1:
        return "due within a day"
    n = int(d)
    return f"{n} day{'s' if n != 1 else ''} left"


def digest_text(prs, issues, dashboard, now_):
    """The Monday message: pull requests to merge, open security issues with
    their deadlines, and majors waiting for approval."""
    lines = [f"#### Weekly updates, {now_:%A %Y-%m-%d}", "", f"**Pull requests to merge** (upgrade, security): {len(prs)}"]
    for p in sorted(prs, key=lambda p: ("security" not in {x["name"] for x in p["labels"]}, p["number"])):
        sec = " `security`" if "security" in {x["name"] for x in p["labels"]} else ""
        lines.append(f"- [#{p['number']}]({p['html_url']}) {p['title']}{sec}")
    rows = sorted(((days_left(i, now_), i) for i in issues), key=lambda x: (x[0] is None, x[0] or 0, x[1]["number"]))
    lines += ["", f"**Open security issues**: {len(rows)}"]
    lines += [f"- [#{i['number']}]({i['html_url']}) {i['title']}: {when(d)}" for d, i in rows]
    majors = pending_majors(dashboard["body"]) if dashboard else []
    where = f"[Dependency Dashboard]({dashboard['html_url']})" if dashboard else "Dependency Dashboard"
    lines += ["", f"**Majors waiting for approval** on the {where}: {len(majors)}"]
    lines += [f"- {x}" for x in majors]
    return "\n".join(lines)


def digest(tok, repo):
    pulls = api_all(f"/repos/{repo}/pulls?state=open&per_page=100", tok)
    prs = [p for p in pulls if {x["name"] for x in p["labels"]} & {"upgrade", "security"}]
    issues = [i for i in api_all(f"/repos/{repo}/issues?state=open&labels=security&per_page=100", tok)
              if "pull_request" not in i]
    open_issues = api_all(f"/repos/{repo}/issues?state=open&per_page=100", tok)
    dashboard = next((i for i in open_issues if i["title"] == "Dependency Dashboard" and "pull_request" not in i
                      and (i.get("user") or {}).get("login", "").startswith("renovate")), None)
    return digest_text(prs, issues, dashboard, now())


def repo_name():
    return os.environ.get("GITHUB_REPOSITORY") or gh("repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner").strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--issues", action="store_true", help="open, update and close the GitHub issues (needs gh)")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the issues that would be opened, edited and closed (or the digest) without changing GitHub")
    ap.add_argument("--notify", metavar="WEBHOOK", help="Mattermost incoming webhook for new findings or the digest")
    ap.add_argument("--digest", action="store_true",
                    help="only the weekly digest: open upgrade and security pull requests, security issues, majors to approve")
    ap.add_argument("--only", choices=["advisories", "upstream"], help="run one half of the checks")
    ap.add_argument("--update-licences", action="store_true",
                    help="record every upstream's current licence in ops/upstream-licences.tsv (after reviewing a change)")
    args = ap.parse_args()

    tok = token()
    if args.update_licences:
        update_licences(tok)
        return 0
    if args.digest:
        text = digest(tok, repo_name())
        print(text)
        if args.notify and not args.dry_run:
            notify(args.notify, text)
        return 0
    p = pins()
    done = reviewed()
    findings, errors, lib = [], [], None
    if args.only != "upstream":
        for var, repo in APPS.items():
            versions = {p.get(var)}
            if var == "CADDY_VERSION":
                versions.add(p.get("EDGE_CADDY_VERSION"))
            for v in sorted(x for x in versions if x):
                for f in affecting(tok, var, repo, v):
                    (errors if "error" in f else findings).append(f)
        lib = libredesk_release(tok, p.get("LIBREDESK_VERSION", ""))
    skipped = sum(1 for f in findings if f["id"] in done)
    findings = [f for f in findings if f["id"] not in done]
    findings.sort(key=lambda f: (SEVERITY_ORDER.get(f["severity"], 9), f["var"]))

    ups, up_errors, up_failed = upstream_health(tok, p) if args.only != "advisories" else ([], [], set())
    up_skipped = sum(1 for f in ups if f["id"] in done)
    ups = [f for f in ups if f["id"] not in done]

    for e in errors:
        print(f"WARNING: couldn't read advisories: {e['error']}", file=sys.stderr)
    for e in up_errors:
        print(f"WARNING: upstream health: {e}", file=sys.stderr)
    if args.only != "upstream":
        if not findings:
            print("No published advisory affects the pinned versions.")
        if skipped:
            print(f"({skipped} already reviewed: ops/advisories-reviewed.tsv)")
    for f in findings:
        sure = "" if f["certain"] else " (range unreadable: check by hand)"
        print(f"{f['severity'].upper():8} {f['var']}={f['version']}  {f['id']} {f['cve']}  fixed in: {f['fixed']}{sure}\n"
              f"         {f['summary']}\n         {f['url']}")
    if lib:
        print(f"NEW RELEASE Libredesk {lib['tag']} ({lib['published']}): rebase the fork (docs/HELPDESK-PAGE-HELP.md) {lib['url']}")
    if args.only != "advisories":
        if not ups:
            print("No upstream health findings.")
        if up_skipped:
            print(f"({up_skipped} upstream findings already reviewed: ops/advisories-reviewed.tsv)")
    for f in ups:
        print(f"UPSTREAM {f['kind']:8} {f['summary']}\n         {f['id']}  {f['url']}")

    if args.issues or args.dry_run:
        print("\nIssues:" + (" (dry run, nothing changed)" if args.dry_run else ""))
        if not args.dry_run:
            ensure_labels(["security", "security/critical", "security/high", "security/medium", "security/low", "upgrade",
                           "upstream", AUTO_CLOSED])
        checked = {"advisories", "upstream"} - ({"upstream"} if args.only == "advisories" else set()) \
            - ({"advisories"} if args.only == "upstream" else set())
        actions = plan_issues(findings, ups, bot_issues(), done, {app_name(e["var"]) for e in errors}, up_failed,
                              checked, p, now())
        apply_issues(actions, args.dry_run)
        if not actions:
            print("nothing to change")
        lines = []
        for a in actions:
            if a["do"] == "open" or a["do"] == "edit" and (a["new"] or a["reopen"]):
                extra = f" (new: {', '.join(a['new'])})" if a["do"] == "edit" and a["new"] else ""
                lines.append(f"- {'reopened: ' if a.get('reopen') else ''}{a['title']}{extra}")
        if lib and not issue_exists(f"Libredesk {lib['tag']}"):
            title = f"upgrade: Libredesk {lib['tag']} released, rebase the fork"
            if args.dry_run:
                print(f"would open: {title}")
            else:
                gh("issue", "create", "--title", title,
                   "--body", f"Upstream released {lib['tag']} on {lib['published']}: {lib['url']}\n\n"
                             "Steps: docs/HELPDESK-PAGE-HELP.md (keeping the fork through updates), then change "
                             "LIBREDESK_VERSION and LIBREDESK_IMAGE in versions.env together.",
                   "--label", "upgrade")
            lines.append(f"- {title}")
        closed = sum(1 for a in actions if a["do"] == "close")
        if closed:
            lines.append(f"- closed {closed} issue{'s' if closed != 1 else ''} no longer reported")
        if args.notify and lines:
            repo = os.environ.get("GITHUB_REPOSITORY")  # set by GitHub Actions
            link = f"\n\nIssues: https://github.com/{repo}/issues?q=label%3Asecurity+OR+label%3Aupstream+is%3Aopen" if repo else ""
            text = "#### Security advisories and upstream health for the stack\n" + "\n".join(lines) + link
            if args.dry_run:
                print("\nwould post to Chat:\n" + text)
            else:
                notify(args.notify, text)
    return 1 if findings or ups else 0


if __name__ == "__main__":
    sys.exit(main())
