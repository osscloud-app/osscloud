---
# A change's release notes. Copy to releases/next/<topic>.md in the pull
# request that makes the change. scripts/cut-release.sh combines every file in
# releases/next/ into releases/<tag>.md when the release is cut; CI checks the
# header (scripts/check-release-notes.sh).
#
# migrates: does any app change its database schema in this change?
#   yes / no. With yes, going back needs rollback-workspace.sh --restore-db.
migrates: yes
# services: which services to recreate. "all" (docker compose up -d), a list
#   like "caddy helpdesk" (up -d --no-deps: nothing else restarts), or "none".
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
- **Area:** what changed, for whoever runs the upgrade, and for users if
  they'll notice. For example: Twenty v2.59.1 → v2.60.0; security
  advisories it fixes (GHSA ids).

## Checks after the upgrade

- What to look at by hand on the canary beyond the automatic smoke test (a
  sign-in, a page that changed).

## What users will notice

- Nothing, or what they'll see.
