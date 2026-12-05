# Install

Put the stack on a server, one **workspace** per company, or try it on your own computer. Once a workspace runs, set up each app with its page in [apps/](apps/README.md).

Words used on this page:

- **Workspace:** one company's own copy of every app, with its own database, settings and sign-in. It lives in `/srv/workspaces/<id>` on the server and at `<id>.<base>`, for example `acme.example.com`.
- **`<base>`:** the domain the server's names go under, for example `example.com`. It must be on Cloudflare, which makes the certificates and the workspaces' DNS records.
- **Front door:** the Caddy in `edge/`. It holds ports 80 and 443 and the workspace's certificates.
- **Platform checkout:** this repository cloned to `/opt/oss` on the server. The front door and the scripts that create workspaces run from it.
- **Hub:** `hub.<base>`, one app where a person opens every workspace they belong to.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](apps/README.md)).

```text
Help me install this stack on a server, following docs/INSTALL.md.

First ask me:
- for the server: its public IPv4 and IPv6 addresses, the name I want for it (usually server.<base>), the base domain, and whether this server hosts the hub;
- for the company: a short id (lower case, for example acme), its name, its own domain if it has one, the company admin's name and email, which apps it needs (or all), its time zone, its mail subdomain (usually mail1) and its mail provider (Amazon SES and its region, or another SMTP host).
Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes a .env file or the firewall, creates DNS records, or starts or restarts anything. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. For /etc/oss-backup.env, I fill in the secrets myself on the server: tell me which lines.

If a command waits for my input (the first SSH connection to a new server, the Tailscale login), ask me to run it in my own terminal. Run new-workspace.sh in the background: it takes several minutes. When it finishes, read me the "Next" list it prints and do each item with me, one at a time, as the page's step 8 says. Passwords the scripts make go straight to my clipboard with the page's pbcopy commands, for the password manager; never print them. I make the company admin's sign-in link myself, as the page's step 11 says.

When it's done:
- go through "Check it worked" on the page;
- write me a short note for the company's admin, with their real addresses filled in: that the sign-in link I send signs them in once, how to set a password in Authentik's settings (gear icon → Change password), and that the hub is at https://hub.<base>;
- list what's left: each app's setup page in docs/apps/, and anything the company still has to send me (mail login, DNS records on their own domain).
```

Everything below is what the prompt works from. Click a section to open it: what to have ready, the server steps (the server, then the company's workspace), how to check it worked, trying it on your own computer, best practices, and fixes for common problems.

<details>
<summary><b>What you need first</b></summary>

- **This repository's address**, and the release to run: the newest release tag (`r…`), see [UPDATES.md](UPDATES.md).
- **A server:** one Ubuntu VPS in the region or country the data must stay in ([R1](REQUIREMENTS.md)). 16 GB of RAM for every app, 8 GB for five apps or fewer. It needs the `ubuntu` user with sudo and your SSH key, as most providers set it up. If the provider emailed a password instead, step 2 adds your key.
- **A domain on Cloudflare** for `<base>`, and a **Cloudflare API token** with Zone:Read and DNS:Edit, limited to that zone and to the server's IPv4 and IPv6 addresses.
- **A Tailscale account** (the free plan works). Admin pages and SSH are reachable only over it.
- **Two email addresses of your own:** one for Let's Encrypt's notices (`ACME_EMAIL`), and the platform admin's (`PLATFORM_ADMIN_EMAIL`, the workspace's `akadmin` account).
- **For backups:** an S3-compatible bucket and its key, and two [Healthchecks.io](https://healthchecks.io) check URLs (nightly backup, 5-minute health watch).
- **From the company:**
  - the company admin's name and email;
  - its own domain, if the public pages (signing, invoices, booking) should use it, and access to add DNS records there;
  - a sending account in its own name, Amazon SES or another SMTP provider, with a verified sending subdomain ([OWN-ACCOUNTS.md](OWN-ACCOUNTS.md#1-email-sending)). It can come later: without it the workspace sends no email (step 9);
  - its time zone, as an IANA name such as `America/New_York`.

</details>

<details>
<summary><b>Server steps</b></summary>

Run the commands from this repository on your computer unless a step says "on the server". `<server>` is the server's SSH name over Tailscale: its machine name, `oss-` and the first part of its name (`oss-server` for `server.example.com`).

### Once per server

1. **DNS.** In Cloudflare, add `server.<base>` with the server's IPv4 (A) and IPv6 (AAAA), set to **DNS only**. If this server hosts the hub, add `hub.<base>` the same way. The workspaces' own records come later, from step 7.
2. **Prepare the server:** packages, Docker, automatic security updates, swap, key-only SSH and Tailscale. Connect once with `ssh ubuntu@<public IP>` to accept the server's key.

   If the provider emailed a password and put no SSH key on the server, sign in with the password first. Some providers' passwords have expired by then, and the server asks for a new one:
   ```bash
   ssh -o PubkeyAuthentication=no ubuntu@<public IP>
   ```
   Then add your key, with the new password:
   ```bash
   ssh-copy-id -o PubkeyAuthentication=no ubuntu@<public IP>
   ```
   Then:
   ```bash
   ssh ubuntu@<public IP> 'bash -s -- base server.<base>' < scripts/server-setup.sh
   ```
   It waits at a Tailscale login link. Open it and approve the server, then turn off its key expiry in the Tailscale admin console (Machines → the server → Disable key expiry). If it ends by saying the updates need a restart, run `ssh ubuntu@<server> sudo reboot` and wait a minute before step 3. Security updates may restart the server at 04:00 UTC; to pick another time, put `REBOOT_AT=03:00` before `bash` in the command.
3. **Firewall**, over Tailscale. Ports 80 and 443 open to everyone, SSH only over Tailscale, plus the workspace's Chat calls port (8443):
   ```bash
   ssh ubuntu@<server> 'bash -s -- lock 8443' < scripts/server-setup.sh
   ```
   From here on, public SSH is closed.
4. **Platform checkout**, on the server:
   ```bash
   sudo install -d -o ubuntu -g ubuntu /opt/oss /srv/workspaces
   git clone <repository address> /opt/oss && cd /opt/oss && git checkout <release tag>
   scripts/check-versions.sh
   ```
   `check-versions.sh` should report no version below its minimum.
5. **Front door settings**, on the server in `/opt/oss`: `cp edge/.env.example edge/.env`. Then set each value from your computer; for example:
   ```bash
   printf '%s' ops@example.com | ssh <server> 'cd /opt/oss && scripts/set-key.sh --edge ACME_EMAIL'
   ```
   - `ACME_EMAIL`: your email for Let's Encrypt's notices.
   - `PLATFORM_ADMIN_EMAIL`: the platform admin's email.
   - `HUB_HOST`: `hub.<base>` if this server hosts the hub; otherwise empty it with `ssh <server> 'cd /opt/oss && scripts/set-key.sh --edge --off HUB_HOST'`. At most one server hosts the hub ([SERVERS.md](SERVERS.md)). A first server can also run without one: leave `HUB_HOST` empty, and each workspace is reached at `https://apps.<id>.<base>`.
   - `EDGE_HOST`: only if the server's name isn't `server.<base>`.

   Then the Cloudflare token, from your clipboard:
   ```bash
   pbpaste | ssh <server> 'cd /opt/oss && scripts/set-key.sh --edge CLOUDFLARE_API_TOKEN'
   ```
6. **Admin pages over Tailscale**, on the server in `/opt/oss`: `scripts/admin-route.sh`. It offers the server's public addresses to the tailnet. Approve both routes in the Tailscale admin console (Machines → the server → Edit route settings). `scripts/admin-route.sh status` then says "routed over Tailscale". How admins reach these pages: [OPERATIONS.md](OPERATIONS.md#admin-pages).

### The company's workspace

7. **Create the workspace**, on the server in `/opt/oss`. It takes several minutes:
   ```bash
   scripts/new-workspace.sh acme --name "Acme Inc" --company-domain acme.example \
     --admin-email admin@acme.example --admin-name "Alex Admin" \
     --profiles crm,chat,booking,flows --mail-subdomain mail1 --time-zone America/New_York
   ```
   - `acme` is the workspace's id, `--name` the company's name.
   - `--company-domain` puts the public pages on the company's own domain (`sign.`, `billing.`, `book.`, `go.`), and mail goes out from `<mail subdomain>.<company domain>`. Leave it out to keep everything under `<base>`.
   - `--profiles` picks the apps. Left out, the workspace gets the nine in `COMPOSE_PROFILES` of `.env.example`. `all` adds the status page, help desk, Social, Tables, Deal rooms and Links; `all,assistant` adds the Claude assistant as well. `flows` is needed for the People page.
   - `--time-zone` is an IANA name; n8n, Email marketing, the help desk and the notetaker use it. The default is `UTC`.
   - On a server that doesn't host the hub (`HUB_HOST` empty), add `--base <base>`.
   - `scripts/new-workspace.sh --help` lists the rest (`--short`, `--brand-color`, `--ring`).

   It creates `/srv/workspaces/acme` with fresh secrets and the DNS records under `<base>`, starts every app, sets up the apps that need it, makes the admin accounts and adds the workspace to the front door. It's safe to re-run with the same options. It ends with a **Next** list for this workspace.
8. **Do the Next list**, except the company admin's link (step 11):
   - **The platform admin's password** (`akadmin`), to your password manager without showing it:
     ```bash
     ssh <server> "sed -n 's/^AUTHENTIK_BOOTSTRAP_PASSWORD=//p' /srv/workspaces/acme/.env" | pbcopy
     ```
   - **With `--company-domain`:** CNAME records at the company's own DNS provider, each pointing to `server.<base>`, for the apps it uses: `sign` (Sign), `billing` (Invoices), `book` (Booking), `go` (Email marketing).
   - **The Chat calls port**, if it isn't in the firewall from step 3: the two `ufw` lines it prints, on the server.
   - Optional items it lists (a home page photo, the notetaker's Zoom app) are on [launcher.md](apps/launcher.md) and [notetaker.md](apps/notetaker.md).
9. **Mail.** The company verifies its sending subdomain with its own provider and sends you the SMTP login ([OWN-ACCOUNTS.md](OWN-ACCOUNTS.md#1-email-sending) has what to ask for and the DNS records). With the login in your clipboard, for Amazon SES:
   ```bash
   pbpaste | scripts/set-smtp.sh acme - no-reply@mail1.acme.example <server> email-smtp.<region>.amazonaws.com
   ```
   For another provider: `pbpaste | scripts/set-smtp.sh acme --user <smtp user> no-reply@mail1.acme.example <server> <smtp host>`. Then switch mail on:
   ```bash
   ssh <server> 'cd /srv/workspaces/acme && scripts/setup-provisioning.sh'
   ```
   Without a login the workspace runs with mail off: the apps send no email, and `setup-provisioning.sh` reports "mail off (no SMTP password)". This suits a trial or a demo. Do this step whenever the login arrives.
10. **Sign's certificate**, if the company uses Sign: before the first real document, replace the self-signed one the workspace starts with: [apps/sign.md](apps/sign.md).
11. **The company admin's sign-in link**, valid 24 hours. Run it yourself in your own terminal, so the link stays out of the chat:
    ```bash
    ssh <server> 'cd /srv/workspaces/acme && docker compose exec authentik-server ak create_recovery_key 1440 admin@acme.example'
    ```
    It prints a path starting `/recovery/use-token/`. The link is `https://auth.acme.<base>` followed by that path. Send it to the admin privately. It signs them in once; they then set a password in Authentik's settings (the gear icon at the top right → **Change password**).
12. **Each app:** follow its page in [apps/](apps/README.md).

### The server, after the workspace

13. **Backups and alerts**, on the server in `/opt/oss`: `scripts/install-ops.sh`. It installs the nightly backup and the 5-minute health watch, and creates `/etc/oss-backup.env` with a fresh encryption password. Fill in these lines yourself with `sudoedit /etc/oss-backup.env`:
    - `RESTIC_REPOSITORY`: `s3:https://<s3 endpoint>/<bucket>/oss`, and `AWS_DEFAULT_REGION`: the provider's region name;
    - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`: the bucket's key;
    - `HC_BACKUP_URL` and `HC_WATCH_URL`: the two Healthchecks URLs;
    - `BACKUP_HOST`: a short name for this server's backups, for example `server`.

    Then copy the encryption password to your password manager without showing it:
    ```bash
    ssh <server> "sudo sed -n 's/^RESTIC_PASSWORD=//p' /etc/oss-backup.env" | pbcopy
    ```
    The backup runs at 02:30 UTC; `BACKUP_AT=09:30 scripts/install-ops.sh` picks another time. Details: [OPERATIONS.md](OPERATIONS.md#backups-and-alerts).

A second server, and moving a workspace between servers: [SERVERS.md](SERVERS.md). Updates: [UPDATES.md](UPDATES.md).

</details>

<details>
<summary><b>Check it worked</b></summary>

- `https://apps.acme.<base>` opens the sign-in page with a valid certificate, and `akadmin` signs in with `AUTHENTIK_BOOTSTRAP_PASSWORD`.
- The company admin's link signs them in, and they can set a password in Authentik's settings.
- `https://hub.<base>/#acme` opens the hub with the workspace in it.
- With mail set up: **Forgot password** on the sign-in page sends an email from the sending subdomain.
- From a laptop on the tailnet: `scripts/admin-route.sh check acme.<base>` says the admin pages answer.
- On the server in `/opt/oss`, after step 13: `sudo scripts/backup.sh`, then `sudo scripts/backup.sh snapshots` lists a backup.
- From your computer, with the server's SSH name in `fleet/servers` (copy `fleet/servers.example`): `scripts/fleet.sh status` shows the workspace healthy.

</details>

<details>
<summary><b>Try it on your own computer</b></summary>

1. **Docker** with Compose v2.20 or later, and at least 12 GB of RAM for its VM (the full stack uses about 7 GB). With Colima: `colima stop && colima start --memory 12`. On Apple Silicon, Cal.com and Mattermost run emulated: use Rosetta, not QEMU, or Cal.com keeps restarting. With Colima on a `vz` VM: `colima stop && colima start --vz-rosetta`, once.
2. **Settings:** `scripts/gen-secrets.sh` writes `.env` with fresh secrets. In `.env`, set `ADMIN_ALLOW_CIDRS=100.64.0.0/10 private_ranges` so the admin pages answer your machine.
3. **Start the apps:** `docker compose up -d`. For only some apps: `COMPOSE_PROFILES=crm,chat docker compose up -d`.
4. **Front door**, once: `cp edge/.env.example edge/.env && cp edge/workspaces.list.example edge/workspaces.list`, then `scripts/edge-sync.sh` (and again whenever `edge/workspaces.list` changes).
5. **One-time setup**, after the first start, in this order:
   - `scripts/trust-local-ca.sh`: the apps trust the front door's local certificates, which Sign's and Invoices' single sign-on need;
   - `scripts/setup-mautic.sh`: installs Email marketing and its sign-in;
   - `scripts/setup-chat-notify.sh`: Chat's notifications and unread badges in the launcher;
   - `scripts/setup-provisioning.sh`: the People page gives and removes apps (needs the `flows` profile).
6. **Open `https://apps.oss.localhost`** and sign in as `akadmin` with `AUTHENTIK_BOOTSTRAP_PASSWORD` from `.env`. The browser warns about the certificate.
7. **Optional, trust the certificate** on macOS (it changes the system keychain, so only on a dev machine). The launcher's offline mode and install button need it.
   ```bash
   docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt /tmp/caddy-root.crt
   ```
   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain /tmp/caddy-root.crt
   ```

</details>

<details>
<summary><b>Best practices</b></summary>

- **Put the server where the data must stay.** A company whose data must stay in one country gets a server there ([R1](REQUIREMENTS.md)). Backups are encrypted before upload, but pick a bucket region the same way.
- **Keep SSH on Tailscale only,** and turn off the server's Tailscale key expiry, or you lose access when it expires.
- **Limit the Cloudflare token** to the zone and the server's addresses. When you add a server, add its addresses to the token too.
- **The company sends mail from its own account.** Its reputation, bounces and bills stay its own ([OWN-ACCOUNTS.md](OWN-ACCOUNTS.md)).
- **Number the mail subdomains** ([R10, R11](REQUIREMENTS.md)): `mail1` for the workspace's own mail, a different numbered name such as `news1` for bulk marketing, and the next number of each kept unused as a spare. A burned subdomain is then swapped for the next number without renaming anything else. Pick names the company doesn't already use for its own mail.
- **Keep four secrets in the password manager** from day one: the workspace's `AUTHENTIK_BOOTSTRAP_PASSWORD`, the server's `RESTIC_PASSWORD`, the Cloudflare token, and `PUSH_VAPID_PRIVATE` from `edge/.env` (every device has to turn notifications on again without it).
- **Never run `scripts/gen-secrets.sh --force` on a live workspace.** It replaces every secret, and the apps lose access to their data. `--add-missing` is the safe way to add new settings.
- **Choose the company's apps with `--profiles`.** Every app uses memory, and a smaller company rarely needs all of them.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **No certificates, and the front door's log says "Cannot use the access token from location":** the Cloudflare token isn't allowed from this server's addresses. Add them to the token, then run `docker compose restart caddy` in `/opt/oss/edge`.
- **A company-domain page has no certificate:** its CNAME doesn't point to `server.<base>` yet. The certificate is made on the first visit after it does.
- **Admin pages answer 403:** on your device, Tailscale is off or **Use Tailscale subnets** is unticked, or `/etc/hosts` has old lines for the stack's names. `scripts/admin-route.sh check acme.<base>` says which.
- **`new-workspace.sh` printed "note: … isn't set up":** an app wasn't ready in time. Re-run the script the note names once `docker compose ps` shows it healthy, or re-run `new-workspace.sh` with the same options.
- **The backup fails with "Access Denied":** the bucket's key is limited to other addresses. Add this server's.
- **Chat calls connect without sound:** the workspace's calls port isn't open for UDP.
- **On your own computer, Cal.com keeps restarting:** the VM uses QEMU. Switch it to Rosetta (step 1 of "Try it on your own computer").

</details>
