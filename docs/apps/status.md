# Status page (Kener)

A public status page for a company's own services (for example, its web app), at `STATUS_HOST`, with incidents, updates through to resolved, and maintenance windows. Replaces Atlassian Statuspage. Off by default (profile `status`).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the Status page for one workspace of this stack, following docs/apps/status.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- if the host is on the company's own domain, tell me the DNS record the company has to add;
- copy STATUS_MATTERMOST_WEBHOOK to my clipboard without showing it, with the command in "Hand the webhook to the company admin", and tell me to save it in the password manager and share it with the company admin there;
- list what's left for the company admin in the app, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps, how to check them and how to hand over the Chat webhook, the steps in the app, how it works, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up our status page (Kener). It's installed, and I'm signed in to it in this browser as its admin (the Status page icon in the hub).

First ask me for:
- the status page's address (for example status.acme.example);
- the services to watch: for each, a name and its address (for example "Web app", https://app.acme.example).

Then, in Kener's Manage pages:
1. Add a check (Kener calls them monitors) for each service, using its address.
2. Add a trigger of type Slack for Chat alerts. Stop and let me paste the webhook address myself; the server operator shared it with me in the password manager.
3. Add an alert on each check that uses that trigger.
4. Open the public status page and tell me what it shows for each check.

Ask before anything that sends, publishes or deletes, including any incident or maintenance notice. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Host:** `STATUS_HOST`. The default, `status.<DOMAIN>`, needs nothing else. A host on the company's own domain (e.g. `status.acme.example`) needs a CNAME at the company's DNS provider (step 4).
- **The services to watch**, with their addresses. The company's admin adds them in the app.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server. In a workspace created with `status` (or `all`) in `--profiles`, `scripts/new-workspace.sh` has done steps 1 to 4; carry on at step 5.

1. Run `scripts/gen-secrets.sh --add-missing`. It appends the status page's settings and fresh secrets to `.env`. Then add `status` to `COMPOSE_PROFILES` in `.env`, and set `STATUS_HOST` only if it isn't the default.
2. Run `docker compose up -d --no-deps authentik-server authentik-worker`, so Authentik picks up the status page's sign-in client (`--no-deps` keeps Postgres from restarting for its new initdb setting).
3. Run `scripts/setup-status.sh`. It makes the database, the break-glass admin, the Chat alert webhook and the sign-in settings, then starts Kener. Then run `scripts/setup-provisioning.sh` and `docker compose restart n8n`, so People's roles reach Kener.
4. Run `docker compose up -d caddy`.
5. **Extra host, only for a host on another domain.** A host under the workspace's `DOMAIN` (the default `status.<DOMAIN>`) is covered by the workspace's wildcard: skip this step. Otherwise:
   1. The company adds a CNAME for the host to `server.<base>` at its DNS provider. Do this first.
   2. In `/opt/oss`, add the host to the end of the workspace's line in `edge/workspaces.list` (`<id> <project> <domain> [extra host ...]`).
   3. Run `scripts/edge-sync.sh` there.

### Hand the webhook to the company admin

The company admin needs `STATUS_MATTERMOST_WEBHOOK` for Kener's Chat trigger. Copy it to your clipboard without showing it:

```bash
ssh <server> 'cd <workspace folder> && grep ^STATUS_MATTERMOST_WEBHOOK= .env | cut -d= -f2-' | pbcopy
```

Save it in the password manager, share it with the company admin there, then clear the clipboard with `pbcopy < /dev/null`.

### Check it worked

- `https://<STATUS_HOST>` shows the public status page.
- Chat has a public "Status alerts" channel, and `STATUS_MATTERMOST_WEBHOOK` is set in `.env`.
- A workspace admin can open the **Status page** icon in the hub, signed in.

</details>

<details>
<summary><b>In the app</b></summary>

In the hub's Status page, as the company admin:

1. Add the checks.
2. Add a Slack-type trigger with the `STATUS_MATTERMOST_WEBHOOK` address from the password manager.
3. Add alerts on the checks.

</details>

<details>
<summary><b>How it works</b></summary>

Give people access in **People** (Status page: Member posts incidents and maintenance; Admin also manages checks and settings; workspace admins are Admin). They open it from the **Status page** icon in the hub, signed in through Authentik.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Watch what customers use, from outside.** Check the public addresses of the company's own services, not internal ones. Leave out the stack's own apps: the status page runs on the same server, so it can't report that server being down.
- **Send alerts to Chat.** The "Status alerts" channel is made for this. Members of the channel see a failing check at once.
- **Post an incident early, then update it.** A short "we're looking into it" beats silence. Move it through to resolved, so the history shows how long it lasted.
- **Schedule maintenance ahead of time** rather than posting it as an incident when it starts.
- **Give Member to the people who post updates.** Keep Admin, which manages checks and settings, to a few.
- **Keep the break-glass login in the password manager.** It's how you get in when sign-in through Authentik is broken (below).

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Locked out** (Authentik sign-in broken): set `KENER_FORCE_LOCAL_LOGIN=true` in `.env` and run `docker compose up -d status`. Then sign in at `https://<STATUS_HOST>/account/signin?local=1` as `status-admin@<DOMAIN>` with `Kener-` followed by `KENER_ADMIN_PASSWORD`, and remove the setting afterwards.
- **People's roles don't reach Kener:** run `scripts/setup-provisioning.sh` and `docker compose restart n8n` again.
- **The status page doesn't answer at its address:** for a host on the company's own domain, check its CNAME to `server.<base>`, and that the host is on the workspace's line in `/opt/oss/edge/workspaces.list` and `scripts/edge-sync.sh` ran.

</details>
