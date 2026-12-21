# Updates and security fixes

How every workspace gets new versions and security fixes. A server that
installs releases as they come out needs only [Updating one server](#updating-one-server);
the rest of this page covers making releases and running many servers.

## Updating one server

**Hear about new releases:** on the repository's GitHub page, choose Watch →
Custom → Releases. Each release's notes are on its Releases page and in
`releases/<tag>.md`. A release whose notes have a **Security** line fixes a
security problem: install it within the deadlines under [Security fixes](#security-fixes).

**Update with Claude:** open this repository in Claude Code on your computer
and paste this prompt. It reaches the server over SSH and waits for your OK
before each step ([how the prompts work](apps/README.md)).

```text
Update my server to the newest release of this repository, following "Updating one server" in docs/UPDATES.md.

First ask me for the server's SSH name. Then read, on the server: the release= line of /opt/oss/.release (the platform), and of /srv/workspaces/<id>/.release for each workspace (the ids are the first column of /opt/oss/edge/workspaces.list). Find the newest release tag with git ls-remote --tags origin in /opt/oss. If everything is already on it, tell me and stop.

For each workspace, run scripts/upgrade-workspace.sh <id> <tag> --plan in /opt/oss and tell me in plain words what the upgrade will do: the releases it covers, whether a database changes, which apps restart, and any manual steps. Read me each release's "Checks after the upgrade". Then wait for my OK.

Then one step at a time, each after my OK:
1. In /opt/oss, run scripts/upgrade-platform.sh <tag>. If it says the notetaker changed, run scripts/notetaker-sync.sh when no meeting is being recorded.
2. For each workspace in turn, run scripts/upgrade-workspace.sh <id> <tag> --yes in the background: it can take 40 minutes. If it stops for manual steps (exit code 3), walk me through each one, then run it again with --yes --manual-done.
3. After each workspace, go through the release notes' "Checks after the upgrade" with me.

If a step fails, show me the error and explain it; don't run it again unchanged. Offer scripts/rollback-workspace.sh <id>. Add --restore-db only if the release changed a database and I agree: it loses anything written since the upgrade began.
```

**By hand:** on the server, as the ubuntu user, for the new tag. First see
what the upgrade will do, for each workspace (this changes nothing):

```bash
cd /opt/oss && scripts/upgrade-workspace.sh acme r2026.12.1 --plan
```

Move the front door, hub and upgrade scripts to the tag:

```bash
cd /opt/oss && scripts/upgrade-platform.sh r2026.12.1
```

Then upgrade each workspace, one at a time:

```bash
cd /opt/oss && scripts/upgrade-workspace.sh acme r2026.12.1
```

If `upgrade-platform.sh` says the notetaker changed, run
`scripts/notetaker-sync.sh` when no meeting is being recorded. What each
upgrade does, and how to go back, is under [What one upgrade does](#what-one-upgrade-does).

## The model

- **A release is a git tag** (`r2026.12.1`, `r2026.12.2` for a hotfix). It
  fixes this repository's code *and* every image version: those live in `versions.env`, in
  git. A workspace's state is just which tag its checkout is on, recorded in
  its `.release` file.
- **A workspace's `.env` holds no versions.** A version line there overrides
  `versions.env`, which is only for holding one company back on purpose (see
  below). `scripts/check-versions.sh` lists holds.
- **Rings.** Each workspace's `.env` has `RELEASE_RING`:
  - `canary`: a throwaway test workspace (for example one with the id
    `canary`). Never a live company.
  - `early`: the workspaces you use yourself.
  - `general`: everyone else.

  A release goes canary → early → general. `scripts/fleet.sh` refuses a
  ring until every workspace in the rings before it is on that release and
  passed.
- **Cadence.** One release a week (the "train"), plus hotfixes for security
  fixes on the deadlines below. See [Weekly release](#weekly-release-about-an-hour).

## Before your first release

1. **List your servers.** On your computer, copy `fleet/servers.example` to
   `fleet/servers` and put one SSH name per line (the Tailscale names you
   use with `ssh`). The file isn't in git. `scripts/fleet.sh` runs from this
   checkout on your computer and reaches each server over SSH.
2. **Turn on Renovate** for your own copy of this repository: install the
   Renovate GitHub app on it. It reads `renovate.json` and opens the version
   pull requests below.
3. **Turn on the scheduled workflows.** GitHub keeps scheduled workflows off
   in a fork: open the repository's Actions tab and enable them, so
   `advisories.yml` runs: nightly, and on Mondays for the digest. It opens
   and closes issues with the built-in token. It runs only when the
   repository has `ops/advisories-reviewed.tsv`; create it with this header
   if it's missing:

   ```text
   # Advisories and upstream health findings reviewed and accepted. Tab-separated:
   # advisory or finding id, date, who, why.
   ```
4. **Add the secrets** the workflows read, in Settings → Secrets and
   variables → Actions. All are optional:
   - `SECURITY_WEBHOOK_URL`: a Chat incoming webhook for security and
     upstream findings, and the Monday digest.
   - `OSS_DENY_LIST` and `OSS_DENY_ACCEPT`: words CI refuses in any change,
     one pattern per line, and the matches it lets through. CI skips this
     check when they're unset.

## Where things come from

| What | How it reaches you |
|---|---|
| New app versions | Renovate pull requests, Mondays before 07:00 UTC, one per app. Release notes in the PR. Majors wait for a click on the Dependency Dashboard issue; database majors (Postgres, MySQL, Valkey, RabbitMQ) are never proposed. |
| Security fixes in an app | A Renovate PR right away (labelled `security`), and an issue from the nightly advisories job, plus a message in Chat if `SECURITY_WEBHOOK_URL` is set. One issue per app version, titled `security(<highest severity>): <app> <VAR>=<pin>: N advisories`, with a checklist of the advisories and the deadline of the most severe one. A new advisory for the same pin is added to it; a new pin opens a new issue. The issue closes itself once the pin is at or past every fix, or the advisories are in `ops/advisories-reviewed.tsv`. |
| The week's to-do list | A digest in Chat on Mondays at 08:00 UTC: open `upgrade` and `security` pull requests, open security issues with the days left to their deadlines, and the majors waiting for approval on the Dependency Dashboard. |
| CVEs inside images (OS packages) | One issue, "Image scan: critical CVEs with fixes", rewritten nightly. Closes itself when clean. A CVE that can't be reached goes in `ops/scan-ignore.tsv`: the image, the CVE id, a date to look again (at most six months on) and why. The scans then skip that CVE in that image only, until the date. |
| New Libredesk upstream release | An issue from the nightly job: rebase the patched Libredesk build onto it (docs/HELPDESK-PAGE-HELP.md). |
| New cal.diy commits (Booking) | Nothing automatic: cal.diy has no releases. Security fixes arrive as advisories. To move Booking on: rebuild the patched Booking image (below) on the new upstream commit, with the tag `<CALCOM_VERSION without v>-<first 12 of the commit>-oss<n>`; when that build has finished, change `CALDIY_COMMIT` and `CALCOM_IMAGE` in `versions.env` together. Release it with `migrates: yes` after checking its new migrations: they can drop tables. The stack's changes live on the fork's `oss` branch and are rebased onto the new commit first; a tag ending `-oss<n>-rc<m>` builds a test image without using up the release number. |
| New Mautic version | A Renovate PR bumping `MAUTIC_VERSION`. Its checks fail until the matching image exists: rebuild the patched Mautic image (below) with the tag `<new MAUTIC_VERSION>-oss1`, then change `MAUTIC_IMAGE` in the same PR. |
| An upstream project dying or changing its terms | An issue from the nightly job, labelled `upstream`, plus the Chat message (see Upstream health below). It closes itself once the finding is gone or reviewed. |
| Apps whose advisories show up late on GitHub | Subscribe to their security mailing lists with your operations mailbox: Authentik, Mattermost (security bulletins), n8n, Vaultwarden. |
| The servers' OS | Unattended security upgrades, rebooting when needed at a set hour (`Automatic-Reboot-Time` in `scripts/server-setup.sh`, default 04:00 UTC; pick a quiet hour for the company on it). Nightly backups likewise default to 02:30 UTC (`BACKUP_AT` in `scripts/install-ops.sh`). Nothing to do. |

**Patched images.** Booking, Marketing and the help desk run images built
from patched copies of cal.diy, Mautic's Docker image and Libredesk, not the
upstream images. Three lines in `versions.env` choose them: `CALCOM_IMAGE`
(with `CALDIY_COMMIT`), `MAUTIC_IMAGE` (with `MAUTIC_VERSION`) and
`LIBREDESK_IMAGE` (with `LIBREDESK_VERSION`). To run your own build, push it
to `ghcr.io` under your own account with the same image name (`cal.diy`,
`mautic`, `libredesk`) and point the line at it. `scripts/check-versions.sh`
checks that each tag matches its version line.

Every pull request runs CI (`.github/workflows/ci.yml`): Compose resolves
with every app, `check-versions.sh --release`, the provisioning adapter tests,
the upgrade script's tests (`scripts/test/upgrade-workspace.test.sh`), and
Trivy on any image the PR changes (it fails on a critical CVE with a fix).

## Weekly release (about an hour)

| When | What |
|---|---|
| Monday | Renovate's pull requests arrive before 07:00 UTC and the digest at 08:00. Merge, cut the release, tag, and upgrade the canary (steps 1–5 below). |
| Tuesday | The early ring (step 6). |
| Wednesday or Thursday | The general ring (step 7). |
| First Monday of the month | Also rebase the patched builds (Mautic, Libredesk, cal.diy, Attendee) onto their latest upstream, and review the majors waiting on the Dependency Dashboard. |
| Every quarter | Plan the end-of-life findings (`upstream(eol)` issues) and the database majors (Postgres, MySQL, Valkey, RabbitMQ), which Renovate never proposes. |

Every change that needs anything at upgrade time carries its own notes:
its pull request adds `releases/next/<topic>.md` (a copy of
`releases/TEMPLATE.md`, with the header for that change alone). Changes are
merged into `main` as they're ready; nothing is tagged until the release is
cut. The header tells the upgrade script what to do:

- `migrates: yes|no`: whether a database schema changes, which decides
  whether going back needs a database restore.
- `services:` usually `all`; `none` when no service changes.
- `setup:` setup scripts to re-run, for example `provisioning`.
- `restart:` for example `n8n` when `stack/n8n/` changed.
  Services that mount a single file the release changed (the launcher's
  CGI scripts, for example) are restarted by the upgrade script on its
  own, so they don't need listing here.
- `manual:` steps a person must do; the upgrade stops and asks.

1. **Merge the week's Renovate PRs** you're happy with. Each PR says what to
   check for that app: provisioning tables, Plane's Caddyfile, Twenty Apps,
   sign-in. Merge them into `main` one by one, so CI checks each. Add a
   `releases/next/` file for any that needs one.
2. **Cut the release:** on a branch from `main`, combine every file in
   `releases/next/` into the release's notes:

   ```bash
   scripts/cut-release.sh "Twenty v2.60, security updates for n8n"
   ```

   It writes `releases/<next tag>.md` (one header for all the changes, each
   change's lines, and each section such as "Checks after the upgrade" once)
   and removes the files it used. `--dry-run` prints it first; `--tag` picks
   another tag. Read it over and tidy the wording.
3. **Merge the notes:** commit them, open a pull request and merge it into
   `main` once CI passes. CI checks the notes' header there.
4. **Tag `main` and push the tag:**

   ```bash
   git tag -a r2026.12.1 -m "r2026.12.1"
   ```

   ```bash
   git push origin r2026.12.1
   ```

   CI checks the notes' header again on the tag, and fails it if
   `releases/next/` still has files (changes merged after the cut: cut again).
5. **Canary:**

   ```bash
   scripts/fleet.sh upgrade canary --to r2026.12.1
   ```

   Then click through what the notes' "Checks after the upgrade" lists.
6. **On Tuesday**, the early ring:

   ```bash
   scripts/fleet.sh upgrade early --to r2026.12.1
   ```

7. **On Wednesday or Thursday**, the general ring:

   ```bash
   scripts/fleet.sh upgrade general --to r2026.12.1 --yes
   ```

8. **Check the result:**

   ```bash
   scripts/fleet.sh status
   ```

   Every workspace should be on the release with `ok`. It also lists anything
   behind.

Tell each workspace's people before step 7 if they'll see a change or a few minutes of
downtime (most upgrades restart each app once).

## What one upgrade does

`scripts/fleet.sh upgrade` first moves each server's platform checkout
(`/opt/oss`) to the tag. That is `scripts/upgrade-platform.sh`; it re-applies
the front door only if `edge/` or `hub/` changed. Then it runs
`scripts/upgrade-workspace.sh <id> <tag>` for each workspace, one at a time,
and stops at the first failure.

| Step | What it does | On failure |
|---|---|---|
| checks | Checks that the tag exists, the checkout has no local edits, memory and disk are fine, and every container is healthy *before* starting. Reads the release notes' header of every release the upgrade covers (see below) and prints each one and the combined header. | Nothing changed. |
| backup | `sudo scripts/backup.sh --only <id>`: this workspace's databases go to restic (tag `pre-upgrade`, kept 30 days), and the dumps also stay in `/var/backups/oss/pre-upgrade/<id>`. | Nothing changed. |
| checkout, settings, versions, pull | Checks out the tag, copies the Web Push keys, runs `gen-secrets.sh --add-missing` and `check-versions.sh`, and pulls the images. | Goes back to the old tag by itself. Nothing was restarted. |
| start | `docker compose up -d`, then a reload of the workspace Caddy (it doesn't watch its Caddyfile). | Stops and prints the rollback command. |
| setup, restart | Runs the setup scripts (each once, in release order) and restarts the combined header lists. | Stops and prints the rollback command. |
| blueprints | Waits (up to 40 min, `--blueprint-timeout`) for Authentik's worker to apply the custom blueprints from the current files. When no blueprint task is pending and the worker has run for 2 min, it queues the worker's apply task for one still-stale file, with the step's remaining time as the task's time limit, and waits for it (`stack-core` takes about 10 min). It never applies a blueprint outside the worker. | Stops with what's stale and how busy the worker is, or with the apply task's log in `.blueprint-apply.log` when a queued apply ends with its file still stale. The apps keep running. |
| smoke test | Checks that every container is healthy and every host of the workspace answers through the front door (no 5xx). A host the front door doesn't serve yet (not under the workspace's domain and not on its line in `edge/workspaces.list`, for example while its DNS is pending) is skipped with a warning. | Stops and prints the rollback command. |

**Upgrades that skip releases** apply every release's header, not only the
target's. The upgrade covers each release tag after the workspace's current
one (`release=` in its `.release`) up to and including the target, in version
order (`r2026.11.9` before `r2026.11.10`), and combines their headers:

- `migrates: yes` if any release migrates (`unknown` if one has no notes).
- `services`: `all` if any release has `all`, otherwise every listed service.
- `setup`: every script, each run once, in release order. A script the
  target no longer has is skipped with a note; one the target itself lists
  must exist.
- `restart`: every listed service.
- `manual`: every release's steps, each with its release; `--yes` stops on
  any of them.

When the current release isn't a release tag, or the target is older, only
the target's header applies. To see what an upgrade would do without changing
anything:

```bash
scripts/upgrade-workspace.sh <id> <tag> --plan
```

**Workspaces with a standby server**: `fleet.sh` upgrades only the primary. The standby copies the primary's folder within a minute, pulls the new images and recreates its replicas by itself, so `fleet.sh status` shows both on the new release a minute later. A release that changes the **Postgres major version** breaks replication: say so in its notes, and run `standby.sh rebuild <id>` on the standby after it.

**Going back:**

```bash
scripts/rollback-workspace.sh <id>
```

That restores the previous tag's code and images. Add `--restore-db` when
the release had `migrates: yes`. It loads the pre-upgrade dumps, so anything
written since is lost; it asks you to type the workspace id.

One workspace by hand, on its server:

```bash
cd /opt/oss && scripts/upgrade-workspace.sh <id> <tag>
```

## Security fixes

When a `security/<severity>` issue or a Renovate security PR arrives:

1. **Read the advisory.** Does it apply to how the stack runs that app
   (behind Authentik, on the workspace's domains, with which features on)?
   - **Not reachable:** add a line to `ops/advisories-reviewed.tsv` with the
     reason. Tick it in the issue's checklist. Once every advisory in the
     issue is listed there, the issue closes itself on the next nightly run.
   - **Reachable:** carry on, keeping to the deadline below.
2. **Bump the version** in `versions.env`, or merge Renovate's PR. Add the
   fixed version to `ops/min-versions.tsv`, so no release can go below it.
3. **Cut and tag a hotfix release** (`r2026.12.2`): the fix's
   `releases/next/` file, then steps 2–4 of the weekly release. It takes
   whatever else is waiting in `releases/next/` with it. Roll it out: canary
   first with a 1-hour soak, then early, then general.
4. **The issue closes itself** on the next nightly run after the bump is on
   `main`, with a comment naming the new pin. Comment the release tag on it.

| Severity | Patch within | How |
|---|---|---|
| Critical, or exploited, in an internet-facing app (Authentik, Caddy, n8n, Vaultwarden, Mattermost, Cal.com, Documenso) | 24 hours | Hotfix to every ring. 1-hour canary soak. |
| High | 7 days | Hotfix. |
| Medium, low | Next weekly release | Normal train. |

With no fix upstream yet, mitigate instead: turn the feature off, block the
path in the workspace Caddyfile, or turn the app's profile off for the
companies that don't use it. Then release that.

**Running the checks by hand** (needs `gh` signed in):

```bash
python3 scripts/check-advisories.py
```

```bash
scripts/check-versions.sh
```

To see what the nightly job would open, edit and close, or this week's
digest, without changing anything:

```bash
python3 scripts/check-advisories.py --issues --dry-run
```

```bash
python3 scripts/check-advisories.py --digest --dry-run
```

## Upstream health

Besides advisories, the nightly job (`scripts/check-advisories.py`) watches
for a project winding down or changing its licence. It looks at every
project behind a pin (`UPSTREAMS` in the script: the apps in `versions.env`,
the notetaker's, the edge's Cloudflare plugin, and the upstreams of the
patched Libredesk and Attendee builds) and opens an `upstream(<kind>)` issue for:

| Finding id | Means |
|---|---|
| `upstream-<name>-moved-<new repo>` | The repository redirects elsewhere (a rename or a split) |
| `upstream-<name>-gone` | The repository is deleted, private or blocked |
| `upstream-<name>-archived` | Archived: no more changes, so no more fixes |
| `upstream-<name>-licence-<spdx>-<fingerprint>` | Its licence differs from `ops/upstream-licences.tsv` |
| `upstream-<name>-no-commits` | No commit on its default branch in 90 days |
| `upstream-<name>-no-release` | No release in 180 days |
| `upstream-<name>-single-maintainer` | One person wrote 80% or more of the year's commits |
| `upstream-<name>-eol-<cycle>`, `-eol-soon-<cycle>` | A runtime (Postgres, MySQL, Valkey, Redis, RabbitMQ, Node, nginx, Alpine) past, or within 90 days of, its end of life on endoflife.date |
| `upstream-<name>-behind-<pin>` | The pin is two or more minor releases behind the latest |

Each issue says what to do. In short:
- **Moved, gone, archived, licence:** read why, before the next upgrade.
  Check that new versions can still run with no per-user fee (R3). Then:
  - a plain rename: change `repo` in `UPSTREAMS`;
  - a licence you've accepted: record it, and commit the file.

    ```bash
    python3 scripts/check-advisories.py --update-licences
    ```
- **Activity:** check the project's issues for a maintainer statement. If
  it's fading, choose the replacement before a security fix is needed.
- **End of life, behind:** plan the upgrade (canary first).

A finding you've accepted goes in `ops/advisories-reviewed.tsv` like an
advisory: its id, the date, who, and why (and when to look again). It stops
being reported, and its issue closes itself. The id changes when the
situation does (a new licence, a new pin), so that is reported afresh.

Just these checks, by hand:

```bash
python3 scripts/check-advisories.py --only upstream
```

## Holding a company back

To keep one company on an older version of one app, for example while they
finish something:
1. Add the line to its `.env` with a comment saying why and until when, for
   example `TWENTY_VERSION=v2.59.1  # hold: their import runs until 12-15`.
2. Releases then keep that app at that version for that workspace only. It
   still counts against the minimums, so a security minimum overrides a hold.
3. `fleet.sh status` shows holds; remove the line to end the hold.

## A new company

Create it as in [INSTALL.md](INSTALL.md) (Server steps, "The company's workspace"), with
`--ring general`. Run it from a platform checkout that is on the current
release tag. The workspace starts on the same tag.

## What is not automatic

- **Nothing merges or deploys by itself.** A person merges, tags, and runs
  each ring.
- **No automatic rollback after the start.** A database may already have
  migrated and restoring it loses data, so run `rollback-workspace.sh`
  yourself.
- **The notetaker** (one per platform, on its server) is updated with
  `scripts/notetaker-sync.sh` when `ATTENDEE_REF` changes. Renovate's PR for
  Attendee says so; `upgrade-platform.sh` only reports that it changed.
