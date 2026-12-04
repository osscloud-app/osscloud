# Standby server

An optional second server for one workspace, in another location. It stays in sync with the main server and takes over by hand, following a runbook, when the main one fails. The tools are `scripts/standby.sh`, `compose.replication.yaml` and three systemd units; setup and runbooks are under [Running a pair](#running-a-pair).

**Words used here:** the *primary* runs the workspace today. The *standby* is its partner, in another datacentre. Their roles can swap. The *front door* (the Caddy in `edge/` that holds the workspace's certificates), `<base>` and *workspace* are explained at the top of [INSTALL.md](INSTALL.md).

## Shape

- **The standby is a full server of the same size.** After a switch it carries the whole workspace. Until then it runs only the workspace's **Postgres and MySQL, as replicas**, and its own front door. Every app container is pulled and created but stopped, so a switch doesn't wait for downloads. Idle memory is about 1.5 GB.
- **Same workspace, same names:**
  - The standby has the same `/srv/workspaces/<id>` (same `COMPOSE_PROJECT_NAME`, so the same volume names) and the same `.env`.
  - Each server keeps its role in `/etc/oss-standby/<id>.env`, outside the workspace folder: `ROLE=primary|standby|fenced`, the peer's Tailscale address and server name, and the server's own `.env` values (`CALLS_PUBLIC_IP`, `REPL_LISTEN`, `REPL_SERVER_ID`).
- **All traffic between the two servers goes over Tailscale.** Database ports are published **only on the server's Tailscale address**, never on the public one (Docker's published ports bypass ufw).
- **Location:** a different datacentre, in the same jurisdiction as the primary (R1). A second provider also survives a provider-wide outage or account problem.

## What is copied

### Postgres: streaming replication

- `compose.replication.yaml`, added through `COMPOSE_FILE` the way `compose.calls.yaml` (Chat calls) is, is used on both servers. It publishes 5432 on `${REPL_LISTEN}:${REPL_PG_PORT}`, sets `wal_log_hints=on` and `max_slot_wal_keep_size=20GB`, and allows role `replicator` (password `REPL_PG_PASSWORD`, scram) to replicate.
- **Seeding:** `pg_basebackup -R -S standby_<id>` from the standby copies the whole cluster (every app's database and its roles). The replica's role lives in the data, not in the Compose file, so both servers run the same Compose file.
- **Asynchronous, with a replication slot.** The slot keeps WAL until the standby has it, up to 20 GB; a standby that's been gone longer than that has to be seeded again.

### MySQL (Invoice Ninja, Mautic): GTID replication

- **Settings:** `compose.replication.yaml` gives MySQL a different `server_id` on each server, plus `gtid_mode=ON` and `enforce_gtid_consistency=ON`; binlog expiry is 7 days. Port: `${REPL_LISTEN}:${REPL_MYSQL_PORT}`.
- **Seeding:** `mysqldump --single-transaction --source-data --set-gtid-purged=ON` piped into the standby, then `CHANGE REPLICATION SOURCE TO … SOURCE_AUTO_POSITION=1, SOURCE_SSL=1`, with the standby set to `super_read_only`.
- **Promoting:** `STOP REPLICA; RESET REPLICA ALL;` then `read_only` off.
- A replica can stop on an error. The watch alerts when either replication thread isn't running.

### Files and volumes: rsync every minute, pulled by the standby

- **What's copied:** the same list backups use: every volume of the workspace except database files, Valkey, RabbitMQ, Caddy and logs. That covers Mattermost files, Twenty storage, Invoice Ninja, Mautic media, Authentik media, Vaultwarden (its signing key and attachments), the help desk's uploads, Tables attachments (`tables_assets`), `launcher_data`, `notify_data`, and **object storage (`s3_data`, Plane)**. The standby's app containers stay stopped until a switch.
- **The workspace folder** is copied too: code, `.git`, `.release` and the Documenso certificate. `.env` is copied with the standby's own values put back.
- **The front door's certificates** for the company's own hosts are copied as well (see Certificates).
- **How:**
  - A timer on the standby, `oss-standby-sync`, runs every minute: `rsync -a --delete` over ssh on Tailscale.
  - The primary accepts this key **read-only** (forced command `rrsync -ro`) and only from the standby's Tailscale address.
  - When roles swap, the direction swaps: whoever is the standby pulls.
- **Limit:** files can be up to about 1–2 minutes behind the databases. A file uploaded in the last minute before a crash can be missing while its database row exists: an attachment that won't open.

### Valkey: not synced

Valkey only holds caches, queues and Invoice Ninja's sessions; backups skip it too. After a switch it starts empty:
- People signed in to Invoice Ninja sign in again. That's one click through Authentik.
- Queued jobs that hadn't run yet are lost: an Invoice Ninja email waiting in the queue, a Twenty sync job. The same goes for Plane's RabbitMQ.
- Twenty registers its scheduled jobs (mail and calendar sync) again when its container starts. If they don't resume, run Twenty's `cron:register:all`.

## Switching over

**Triggered by hand,** with `scripts/standby.sh` on the standby, step by step with checks. Nothing switches automatically.

**Before promoting a standby, know this:**
1. **Two primaries (split brain).** If the old primary is still alive (a network split, not a crash), both accept writes and the data forks. That can't be merged. **Fence first:** stop the old primary's workspace, or power the server off from the provider's panel, *before* promoting. The guard (below) stops it from acting as the workspace again later.
2. **One way only.** Once promoted, the old primary can't just rejoin. It's rebuilt as the new standby (`standby.sh rebuild`). Whatever it committed in its last moments that never reached the standby is thrown away.
3. **The last moments are lost.** Replication is asynchronous, so commits still in flight are lost; normally that's under a second.
4. **Small side effects:** sequences jump ahead by up to 32. That's harmless.

**DNS: one record moves.** `standby.sh dns-layout <id>` sets this layout:
- `<domain>` (e.g. `acme.example.com`) is **the one record that names the server**: a CNAME to `server.example.com`, with a 60 s TTL.
- The workspace's other three Cloudflare records (`*.<domain>`, `crm.<domain>`, `*.crm.<domain>`) are CNAMEs to `<domain>`.
- **The company's own hosts** (`sign.`, `book.` …) at the company's registrar point at `<domain>` (`sign.acme.example CNAME acme.example.com`). Without a standby they point at the server's name ([INSTALL.md](INSTALL.md), step 8), so this is a one-time change by the company's IT when the standby is added.
- **On a switch,** only `<domain>` changes, to the standby's server name. The Cloudflare DNS token does that from the standby, so the token must allow the standby's addresses. The company's registrar is never touched during an incident.
- **How fast it spreads:** resolvers follow the 60 s TTL, and browsers cache for about a minute. Most people reach the new server within 1–5 minutes. A few resolvers that ignore short TTLs take longer.

**Certificates:**
- **The workspace wildcards** (`<domain>`, `*.<domain>`, `*.crm.<domain>`) use the Cloudflare DNS challenge, so the standby's front door already holds valid certificates before any switch.
- **The company's own hosts** use the HTTP challenge, which only works where DNS points. The standby copies those certificates from the primary's front door storage on every sync, before its front door lists the hosts, so it never tries to issue them itself. After a switch DNS points at it, and it renews them normally.
- **The hub** (`hub.<base>`) isn't part of a workspace and isn't covered. People can still go straight to `apps.<domain>`.

**Fencing:** the guard (see [Running a pair](#running-a-pair)) fences a primary that DNS no longer points at. Docker starts the containers first, so a returning old primary runs for a few seconds before the guard kills them: power an unreachable primary off rather than relying on the guard. If DNS can't be checked, the guard leaves the workspace running and alerts.

**The switch (`standby.sh promote <id>`):**
1. **Check:** show how far behind the standby was at the last contact (Postgres replay lag, the MySQL replica's state, the age of the last file sync).
2. **Fence the primary:** `docker compose stop` over ssh. If it can't be reached, power it off from the provider's panel and confirm with `--primary-off`.
3. **Last copy:** if the primary is reachable, one last file sync.
4. **Promote** Postgres (`pg_promote()`), then MySQL.
5. **Start the apps:** set `CALLS_PUBLIC_IP`, run `docker compose up -d`, reload Caddy and wait until everything is healthy. The Chat calls port is opened in ufw in advance.
6. **Smoke test** every host with `curl --resolve` against the standby.
7. **Move DNS:** point `<domain>` at the standby.
8. **Swap roles:** this server becomes `primary`, the other `fenced`. Nightly backups now include the workspace here.

**A planned switch (`standby.sh switchover <id>`)** loses no data. It stops the primary's apps and makes its databases read-only, waits for zero lag and a final sync, then runs the same steps. Use it for maintenance and for moving a workspace to new hardware.

## What to expect

| | Expected | From |
|---|---|---|
| **Database data lost** | under 1 s of commits | asynchronous replication |
| **File data lost** | up to ~2 min of uploads | the sync runs every minute |
| **Queued jobs lost** | whatever hadn't run yet | Valkey isn't synced |
| **Noticing the outage** | 5–15 min | the standby's watch every 5 min; Healthchecks' 10-min grace on the primary |
| **The switch itself** | ~5–10 min | fence 1 min; promote in seconds; apps start in 3–5 min (Cal.com and Twenty are the slowest); DNS 1–5 min, overlapping |
| **Planned switchover** | ~2–3 min down, nothing lost | |

For an unplanned failure the total is the time to notice it, plus the time for someone to decide to switch, plus about 10 minutes. Nothing switches automatically, so this needs someone on call.

## Running a pair

**The guard (`oss-standby-guard`) runs whenever Docker starts.**
- **What it checks:** Docker restarts at boot and on Docker package updates. Each time, the guard asks Cloudflare (not a cache) where `<domain>` points.
- **When DNS points elsewhere,** the primary here was replaced while it was down. The guard sets the role to fenced, turns the restart policy of every container of the workspace off, and kills them.

**Setting up a pair:**
1. **Prepare the standby like a new server**, as in [SERVERS.md](SERVERS.md#adding-a-server), with the primary's `edge/.env`, and the same Chat calls port opened in ufw.
   - Its IPv4 and IPv6 go on **both** Cloudflare tokens (DNS and the bucket's). The DNS token is used for its certificates and for the switch.
   - Its `/etc/oss-backup.env` has its own `BACKUP_HOST`, and `install-ops.sh` runs with its own `BACKUP_AT`.
2. **Exchange keys.** On each server run `sudo scripts/standby.sh keys`, then on the other one run `sudo scripts/standby.sh trust <its tailscale IP> <its key line>`.
3. **On the primary, at a quiet hour:**
   ```
   sudo scripts/standby.sh enable <id> --peer-ip <standby ts IP> --peer-edge <standby name>.example.com --self-edge <primary name>.example.com
   ```
   This restarts Postgres and MySQL once (about 15 s; the apps reconnect by themselves).
4. **On the standby,** run the `join` command that `enable` prints. It copies everything, seeds both replicas and starts the minute sync.
5. **Once, `sudo scripts/standby.sh dns-layout <id>`.** Then send the company the CNAME changes it prints (`sign.acme.example CNAME acme.example.com`).
6. **Check** `sudo scripts/standby.sh status <id>` on both servers. From now on `watch.sh` reports any replication or copy problem through Healthchecks.

**Runbook: the primary has failed** (alerts: the primary's watch stops pinging; the standby's watch says "the primary doesn't answer"):
1. **Confirm it's down,** not the alerting or your own connection:
   - `curl` its launcher from your own machine;
   - check the provider's status page;
   - try the provider's web console (KVM).
2. **Decide whether to switch.** A switch is one-way: the old primary is rebuilt afterwards, and what only it held is lost.
3. **If the primary still answers over ssh,** use the lossless path: on the standby, `sudo scripts/standby.sh switchover <id>`.
4. **If not:**
   - **Power it off** in the provider's panel.
   - Then on the standby: `sudo scripts/standby.sh promote <id> --primary-off`.
   - **Never promote while the old primary might still be running.** Two primaries can't be merged.
5. **The script's steps:** fence, promote both databases, start every app, smoke-test through the front door, move DNS. At the end it prints what may have been lost. Tell the company.
6. **Check by hand:** the hub, sign-in, a test email (**Forgot password** on the sign-in page), a Chat call (its port is open on the standby).

**Runbook: afterwards (failing back):**
1. **When the old server comes back,** its guard fences it. Leave it fenced.
   - **Never `docker compose up` a fenced workspace:** it would become a second primary.
2. **On the old server:** `sudo scripts/standby.sh rebuild <id>`. It recreates the containers from Compose, seeds both replicas from the new primary and starts the minute sync. The pair is whole again, the other way round.
3. **Staying put is fine.** To go back (location, residency), run a planned `switchover` at a quiet hour: nothing is lost and the downtime is about 2–3 minutes.
4. **If a switchover stops halfway** ("didn't catch up"), the primary's apps are stopped and its databases read-only. On it, `sudo scripts/standby.sh resume <id>` puts it back.

**What the existing tools do with a pair:**
- **`backup.sh`** backs a workspace up only where it's primary.
- **`watch.sh`** adds `standby.sh check-all`:
  - **On the primary:** the standby isn't connected (to Postgres or MySQL), or Postgres is holding more than 1 GB of WAL for it.
  - **On the standby:**
    - Postgres isn't streaming, or has heard nothing for 2 minutes.
    - MySQL replication is off.
    - Files haven't been copied for 5 minutes.
    - The primary doesn't answer.
  - **On a fenced server:** "rebuild it".
- **`fleet.sh status`** has a ROLE column. **`fleet.sh upgrade`** skips standby and fenced rows: within a minute the standby copies the primary's new folder, pulls the new images and recreates its replicas at the new version ([UPDATES.md](UPDATES.md#what-one-upgrade-does)).
- **A release that changes the Postgres major version** breaks replication. Run `sudo scripts/standby.sh rebuild <id>` on the standby after it. The release notes must say so.

