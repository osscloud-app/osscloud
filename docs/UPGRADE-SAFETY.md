# Upgrade safety

How an upgrade moves a workspace one app at a time, and how to put one app
back. The release model and rings are in [UPDATES.md](UPDATES.md).

## The apps

[`ops/apps.tsv`](../ops/apps.tsv) has one row per app: its version variables
in `versions.env`, its compose services, its databases (`pg:<name>` in the
shared Postgres, `mysql:<name>` in the shared MySQL), the named volumes copied
before its upgrade, its buckets in the workspace's s3 service, its hosts, its set of checks and the `scripts/setup-*.sh`
that need it. `scripts/check-versions.sh --release` (run by CI) fails when a
version variable, a compose service or a setup script has no row, so a new
app, service or setup script needs its row in the same pull request.

The `group` column sets the order of an upgrade:

1. `data`: the shared Postgres, MySQL, Valkey and s3
2. `authentik`: sign-in
3. `flows`: n8n
4. `app`: the other apps, in the order of the file
5. `stack`: the stack's own services (notify, the sign-in bridge, the launcher, Caddy)

`platform` rows (the phone and the notetaker) run once per server and are
upgraded on their own; only the checks use them.

## What an upgrade does

`scripts/upgrade-workspace.sh <id> <tag>` (run by `scripts/fleet.sh`):

1. **Works out the apps.** It renders the compose config of the current
   release and of the tag (each from a temporary checkout) and compares each
   service. A service is upgraded when its definition changed (an image
   version, a setting) or a file it mounts changed. Services named in the
   release notes' `services:` count too. `--plan` prints the apps and why:

   ```bash
   scripts/upgrade-workspace.sh acme r2026.12.1 --plan
   ```

   ```text
   apps, in order: crm links
     crm          twenty-server twenty-worker
     links        links links-web
   ```

2. **Checks there is room** in `/var/backups/oss` for a copy of every app's
   databases and volumes, then takes the usual backup of the whole workspace.
3. **Checks out the tag** and pulls the apps' images. Nothing has restarted
   yet; a failure up to here puts the checkout back by itself.
4. **Each app in turn:**
   1. Its hosts show "Updating, back in a few minutes" (Caddy answers with
      that page while `caddy/updating/<host>` exists and the app is down).
      Its services stop. For a shared data service, the services that depend
      on it stop first and start again after.
   2. Its copy: `sudo scripts/backup.sh --only <id> --app <app> --to <tag>`
      dumps only its databases, copies its volumes and mirrors its buckets
      (`mc mirror` through the s3 API; a bucket that doesn't exist yet is
      noted as missing) to
      `/var/backups/oss/pre-upgrade/<id>/<tag>/<app>/`, and sends that folder
      to restic tagged `pre-upgrade-<app>`. Each Postgres dump must list data
      for every table of its database. If the copy fails, the app starts
      again as it was and the upgrade stops.
   3. `docker compose up -d --no-deps <its services>`, then its checks: its
      containers healthy and its hosts answering.
   4. **If a check fails**, the app goes back:
      - its databases, volumes and buckets are loaded from its copy (a
        bucket with `mc mirror --overwrite --remove`, so objects written
        since are removed);
      - each version variable only it uses gets a hold line in `.env`, for
        example `TWENTY_VERSION=v2.59.1  # hold: crm stays on r2026.12.1: its
        checks failed on r2026.12.2 (2027-01-12)`;
      - its services run as the old release defines them, from a checkout of
        it in `<workspace>/.held/<app>`;
      - it is checked again, and the upgrade stops with a report of what was
        upgraded, what was put back and what wasn't reached.

      Apps already done stay upgraded; apps not reached keep running as they
      were. Other apps' containers aren't restarted.
5. **After the last app:** Caddy reloads; services no app started yet start,
   services no longer defined are removed; then the release notes' setup
   scripts and restarts, Authentik's blueprints and the smoke test, as before.
   A setup script runs only when the workspace has every app whose `setup`
   column lists it.

`.release` records `done=` (apps finished for the target) and `held=` (apps
put back). Running the same upgrade again carries on: apps done are skipped,
and a held app is tried again once its hold lines are gone from `.env`.

```bash
scripts/upgrade-workspace.sh acme r2026.12.1          # after fixing the cause
```

Per-app copies older than 30 days are removed by the nightly backup, and the
restic snapshots tagged `pre-upgrade` are kept 30 days.

## Putting one app back

```bash
scripts/rollback-workspace.sh acme --app crm
scripts/rollback-workspace.sh acme --app crm --copy r2026.12.1   # a given copy
```

It finds the app's newest copy (or the one taken before `--copy <tag>`),
shows when it was taken, and asks you to type the app's name (`--confirm
<name>` types it). Then it stops
the app, loads its databases, volumes and buckets from the copy, holds it on the
release it ran before (hold lines and `.held/<app>`, as above) and checks it.
Anything written to that app since the copy is lost; other apps are not
touched. To end the hold, delete the hold lines and run the upgrade again.

`scripts/rollback-workspace.sh <id>` (the whole workspace) works as before;
it also removes `.held/` checkouts.

## Testing

`scripts/test/upgrade-apps.test.sh` runs all of the above with Docker on a
small workspace (Postgres, s3, Caddy and two apps): a failed app is restored and
held while the other is untouched, the same release then upgrades both in
order, `rollback-workspace.sh --app` restores one app, and Caddy shows the
Updating page. CI runs it with `scripts/test/upgrade-workspace.test.sh`; on
your computer:

```bash
UPGRADE_E2E=1 scripts/test/upgrade-workspace.test.sh
```
