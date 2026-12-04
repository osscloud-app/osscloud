# Operations

Running servers day to day: admin pages, backups and alerts, and updates.

## Admin pages

These pages answer only visitors on the tailnet; everyone else gets 403. `<domain>` is the workspace's domain, for example `acme.example.com`.

- Authentik's admin interface, `https://auth.<domain>/if/admin/`
- the n8n editor, `https://flows.<domain>` (its webhooks and forms stay public)
- Plane's instance admin, `https://pm.<domain>/god-mode`
- Vaultwarden's `https://vault.<domain>/admin` and Documenso's `https://<sign host>/admin`. The sign host is `SIGN_HOST` in the workspace's `.env`: `sign.acme.example.com`, or `sign.acme.example` with a company domain.

The allowed addresses are `ADMIN_ALLOW_CIDRS` in the workspace's `.env` (`/srv/workspaces/<id>/.env`). The default, `100.64.0.0/10 fd7a:115c:a1e0::/48`, is Tailscale's IPv4 and IPv6 ranges.

Admins open them by their normal names, with normal public DNS: no `/etc/hosts`. The server routes its own public addresses over Tailscale (`scripts/admin-route.sh`, see [INSTALL.md](INSTALL.md), Server steps, step 6), so a device on the tailnet sends all its traffic for the server through Tailscale and arrives with its tailnet address. On each admin device:

- Tailscale is on, with **Use Tailscale subnets** ticked in its menu (the Mac, iPhone and Windows apps have it on by default; Linux: `tailscale set --accept-routes`).
- No `/etc/hosts` lines for the stack's names. Lines mapping them to `100.x` or `fd7a:…` addresses make Chrome block sign-ins from public pages.
- Check it from the repo: `scripts/admin-route.sh check <domain> [another host ...]`. It says which way each name goes, whether the Authentik admin page answers, and lists `/etc/hosts` lines to delete.

## Backups and alerts

On the server in `/opt/oss`, after the first workspace:

```bash
scripts/install-ops.sh
```

This installs two timers: the nightly backup (`scripts/backup.sh`, 02:30 UTC) and the 5-minute health watch (`scripts/watch.sh`). It also creates `/etc/oss-backup.env` with a fresh encryption password. Fill in that file with `sudoedit /etc/oss-backup.env`:

- **Storage:** the bucket, as `RESTIC_REPOSITORY` and `AWS_*`. Cloudflare R2 works (backups are encrypted before upload; R2 can't pin data to a country).
- **Alerts:** the two Healthchecks.io ping URLs, `HC_BACKUP_URL` and `HC_WATCH_URL`.
- **Encryption password:** copy `RESTIC_PASSWORD` to a password manager. Without it the backups can't be read.

**Check it worked**, on the server in `/opt/oss`:
1. `sudo scripts/backup.sh` ends with `backup OK`.
2. `sudo scripts/backup.sh snapshots` lists a backup with this server's name in the Host column.
3. The backup check on Healthchecks.io shows a successful ping.

Useful commands, in `/opt/oss`:
- `sudo scripts/backup.sh`: back up now.
- `sudo scripts/backup.sh snapshots`: list backups.
- `sudo scripts/watch.sh`: check health now.
- `systemctl list-timers 'oss-*'`: see when the timers run next.

A **standby server** for one workspace (a second server that takes over by hand) is set up with `scripts/standby.sh`: [STANDBY.md](STANDBY.md).

### Restoring one workspace

On a server with the platform checkout, in `/opt/oss`. The examples restore the workspace `acme`. Its volumes are named after its `COMPOSE_PROJECT_NAME`, usually the same as its id.

1. **Pick the backup:** `sudo scripts/backup.sh snapshots`. Note the ID of the one to restore; the Host column says which server made it.
2. **Get the database dumps:**
   ```bash
   sudo mkdir -m 700 /root/restore
   sudo scripts/backup.sh restic dump <snapshot ID> /backup/dumps/acme | sudo tar -x -C /root/restore
   ```
   They land in `/root/restore/backup/dumps/acme/`: `postgres.sql.gz`, and `mysql.sql.gz` if the workspace runs Invoices or Email marketing.
3. **Recreate the workspace folder** at the release it ran (for example `r2026.12.1`), with its `.env`:
   ```bash
   git clone -q /opt/oss /srv/workspaces/acme && git -C /srv/workspaces/acme checkout -q r2026.12.1
   sudo scripts/backup.sh restic dump <snapshot ID> /backup/workspaces/acme/.env > /srv/workspaces/acme/.env
   chmod 600 /srv/workspaces/acme/.env
   ```
   If the workspace runs Sign, get its certificate the same way: `/backup/workspaces/acme/stack/documenso/cert.p12` into `/srv/workspaces/acme/stack/documenso/cert.p12`.
4. **Load the databases**, in `/srv/workspaces/acme`. Leave out `mysql` if there's no `mysql.sql.gz`:
   ```bash
   docker compose create && docker compose up -d postgres mysql
   sudo gzip -dc /root/restore/backup/dumps/acme/postgres.sql.gz | docker compose exec -T postgres psql -U postgres -d postgres -q
   sudo gzip -dc /root/restore/backup/dumps/acme/mysql.sql.gz | docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'
   ```
   Errors about the `postgres` role itself are expected. `docker compose create` also makes the empty volumes.
5. **Restore the file volumes**, back in `/opt/oss`. List them with `sudo scripts/backup.sh restic ls <snapshot ID> /backup/volumes`, then for each `acme_*` one (here `acme_mattermost_data`):
   ```bash
   sudo scripts/backup.sh restic dump <snapshot ID> /backup/volumes/acme_mattermost_data/_data \
     | sudo tar -x --numeric-owner --strip-components=4 -C /var/lib/docker/volumes/acme_mattermost_data/_data
   ```
6. **Start the rest:** `docker compose up -d` in `/srv/workspaces/acme`. On a server that didn't run the workspace before, add its line to `/opt/oss/edge/workspaces.list` and run `scripts/edge-sync.sh` in `/opt/oss` (see the move runbook in [SERVERS.md](SERVERS.md)).
7. **Clean up:** `sudo rm -rf /root/restore`.

## Patching

Updates go out as **releases**: a git tag fixes the code and every image version (`versions.env`) at once, and `scripts/fleet.sh` moves workspaces to it ring by ring (canary, early, general). `fleet.sh` runs from this repository on your computer and reaches each server over SSH. It needs `fleet/servers`, one SSH name per line: copy `fleet/servers.example` and edit it. A release goes out every week. New upstream versions arrive as Renovate pull requests on Mondays; security advisories for the pinned versions arrive as GitHub issues every night, one per app version, and close themselves once fixed. A digest in Chat lists the week's pull requests and open security issues every Monday. The whole process, including what to do with a security issue and how to hold one company back, is in **[docs/UPDATES.md](UPDATES.md)**.

On your computer:

```bash
scripts/fleet.sh status                          # every workspace: release, health, backup
scripts/fleet.sh upgrade canary --to r2026.12.1  # then early, then general
scripts/check-versions.sh                        # this checkout's versions against the minimums
python3 scripts/check-advisories.py              # advisories affecting the pinned versions
```

- Don't bump versions in a workspace's `.env`: a line there overrides `versions.env` and holds that workspace back. `scripts/check-versions.sh` lists holds.
- After every Twenty upgrade, re-test any custom Twenty Apps (Renovate's pull request says so too).
