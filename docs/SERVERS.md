# Servers: adding one, and moving a workspace

Each workspace is a self-contained stack in `/srv/workspaces/<id>`. This page adds a second server and moves a workspace to it. Terms such as front door, `<base>` and platform checkout are explained at the top of [INSTALL.md](INSTALL.md).

The commands use `<old server>` and `<new server>` for the servers' SSH names over Tailscale, and the workspace `acme`. Run them from this repository on your computer unless a step says "on the server".

## Adding a server

1. **The same steps as the first server:** in [INSTALL.md](INSTALL.md), "Server steps", "Once per server", do steps 1–4 and 6 (DNS, `server-setup.sh base`, `server-setup.sh lock`, the platform checkout in `/opt/oss`, `admin-route.sh`). Step 5 is different: see the next step.
2. **Front door settings:** copy `edge/.env` from an existing server. It carries the same Cloudflare token, ACME email, platform admin and Web Push keys.
   ```bash
   ssh <old server> 'cat /opt/oss/edge/.env' | ssh <new server> 'umask 077 && cat > /opt/oss/edge/.env'
   ```
   Then, on the new server, set `HUB_HOST=` (empty) in `/opt/oss/edge/.env` unless this server hosts the hub, and `EDGE_HOST` if its name isn't `server.<base>`.
   Each workspace on a server without the hub is added to the hub on the hub's server: append its id to `HUB_OTHER_WORKSPACES` in `/opt/oss/edge/.env` (comma-separated, like `globex,initech`), then run `scripts/edge-sync.sh` there. Until then, adding it in the hub says there's no workspace at that address.
3. **Cloudflare tokens:** add the new server's IPv4 and IPv6 to the DNS token (Cloudflare profile → API Tokens), and to the bucket's key if it's limited by address (a Cloudflare R2 token is).
4. **Backups**, into the same repository as the other servers:
   1. Copy the backup settings from an existing server:
      ```bash
      ssh <old server> 'sudo cat /etc/oss-backup.env' | ssh <new server> 'sudo install -m 600 -o root -g root /dev/stdin /etc/oss-backup.env'
      ```
   2. On the new server, `sudoedit /etc/oss-backup.env`: put in two new Healthchecks URLs, and set `BACKUP_HOST` to the server's short name (for example `server2`). Each name keeps its own snapshots and retention. Keep `RESTIC_REPOSITORY` and `RESTIC_PASSWORD` as they are.
   3. On the new server in `/opt/oss`, install the timers at a time no other server uses (pruning locks the shared repository; the default is 02:30 UTC):
      ```bash
      BACKUP_AT=09:30 scripts/install-ops.sh
      ```
   `server-setup.sh` stops cloud-init from changing the hostname and `/etc/hosts` at boot. If a server's snapshots were made under another name, `sudo scripts/backup.sh restic rewrite --host <old name> --new-host <new name> --forget` relabels them.
5. **Check both tokens from the new server**, in `/opt/oss`, before moving anything:
   - The bucket: `sudo scripts/backup.sh snapshots` lists the other servers' snapshots. "Access Denied" means the key doesn't allow this server's addresses.
   - The DNS token, over IPv4 and IPv6. It doesn't print the token:
     ```bash
     for v in 4 6; do sed -n 's/^CLOUDFLARE_API_TOKEN=\(.*\)/header = "Authorization: Bearer \1"/p' edge/.env \
       | curl -$v -sS -K - https://api.cloudflare.com/client/v4/user/tokens/verify | grep -o '"message":"[^"]*"'; done
     ```
     Each line should say the token is valid and active. "Cannot use the access token from location" means the token doesn't allow that address yet, and the front door would get no certificates.

## Runbook: moving a workspace to another server

Downtime lasts from stopping the workspace to starting it on the new server.

1. **Copy the workspace folder**, while it still runs on the old server:
   ```bash
   ssh <old server> 'sudo tar -C /srv/workspaces --numeric-owner -cf - acme' | ssh <new server> 'sudo tar -C /srv/workspaces --numeric-owner -xf -'
   ```
2. **Prepare it on the new server**, in `/srv/workspaces/acme`: set `CALLS_PUBLIC_IP` in `.env` to the new server's IPv4, then run `docker compose pull` and `docker compose create`. `create` makes the volumes with their Compose labels. Open the workspace's Chat calls port (`CALLS_PORT` in `.env`) in the new server's firewall, as in INSTALL.md step 3.
3. **Stop it on the old server:** `sudo scripts/backup.sh` in `/opt/oss`, then `docker compose stop` in `/srv/workspaces/acme`. The containers are `unless-stopped`, so a reboot won't start them again.
4. **Copy the volumes**, every `acme_*` volume except Caddy's:
   ```bash
   ssh <old server> "sudo sh -c 'cd /var/lib/docker/volumes && tar --numeric-owner --exclude=acme_caddy_* -cf - acme_*'" \
     | ssh <new server> 'sudo tar --numeric-owner -xf - -C /var/lib/docker/volumes'
   ```
   Compare sizes and file counts on both servers: `sudo sh -c 'cd /var/lib/docker/volumes && du -sh acme_* && du -s --inodes acme_*'`.
5. **Start it on the new server:**
   1. Copy the workspace's line from the old server's `edge/workspaces.list`:
      ```bash
      ssh <old server> "grep '^acme ' /opt/oss/edge/workspaces.list" | ssh <new server> 'cat >> /opt/oss/edge/workspaces.list'
      ```
   2. `docker compose up -d` in `/srv/workspaces/acme`.
   3. `scripts/edge-sync.sh` in `/opt/oss`.
6. **Test before touching DNS**, with `curl --resolve` against the new server's IPv4, for every app's host:
   ```bash
   curl -sI --resolve apps.acme.example.com:443:<new IPv4> https://apps.acme.example.com
   ```
   Each should answer with a valid certificate.
7. **Move DNS** to the new server's name:
   - In Cloudflare, the workspace's four CNAMEs (`<domain>`, `*.<domain>`, `crm.<domain>`, `*.crm.<domain>`, each with the comment "workspace acme").
   - The company's own hosts (`sign.`, `billing.`, `book.`, `go.`): without a standby they point at the server's name, so the company changes them at its DNS provider. With a standby ([STANDBY.md](STANDBY.md)) they point at `<domain>`, and nothing changes there.

   The company hosts get their certificates (HTTP-01) once they resolve to the new server. If the front door's first attempts already failed, run `docker compose restart caddy` in `/opt/oss/edge`.
8. **On the old server:** remove the workspace's line from `/opt/oss/edge/workspaces.list`, run `scripts/edge-sync.sh` in `/opt/oss`, and delete the workspace's calls-port ufw rules. Keep the stopped workspace and its volumes for a week as a fallback, then remove them.
