---
# Read by scripts/upgrade-workspace.sh (docs/UPDATES.md). Copy to
# releases/<tag>.md before tagging; CI checks the header on the pull request
# (scripts/check-release-notes.sh) and refuses a tag without it.
#
# migrates: does any app change its database schema in this release?
#   yes / no. With yes, going back needs rollback-workspace.sh --restore-db.
migrates: yes
# services: which services to recreate. "all" (docker compose up -d), or a
#   list like "caddy helpdesk" (up -d --no-deps: nothing else restarts).
services: all
# setup: scripts/setup-<name>.sh to re-run after the start, in order, e.g.
#   "provisioning helpdesk". "none" if no setup changed. setup-provisioning
#   can restart Postgres: only list it when provisioning changed.
setup: none
# restart: services to restart after the setup scripts (n8n caches the
#   provisioning code: restart it when stack/n8n/ changed). "none" or a list.
restart: none
# manual: one line per step a person must do (the upgrade stops and asks).
#   Delete these lines when there are none.
# manual: in each workspace's admin, ...
---
# <tag>: <one-line summary>

What changed, for whoever runs the upgrade, and for users if they'll
notice. Link the pull requests.

- **Apps:** Twenty v2.59.1 → v2.60.0, ...
- **Stack code:** ...
- **Security:** advisories this fixes (GHSA ids).

## Checks after the upgrade

What to look at by hand on the canary beyond the automatic smoke test (a
sign-in, a page that changed).
