# Projects (Plane)

Issues, cycles and roadmaps for the team. Replaces Jira, Asana and Linear. At `pm.<domain>`; people open it from the **Projects** icon in the hub. Profile `pm`.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Get Projects (Plane) ready for one workspace of this stack, following docs/apps/pm.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss).

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way. Skip any step marked "after the admin's steps" until the company's admin has done the steps in the app; list it under what's left.

When it's done:
- check the "Check it worked" list on the page;
- tell me the instance admin address to open from the tailnet, and which email to use;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up Projects (Plane) for our company. It's already installed.

First ask me for:
- the Projects address (for example pm.acme.example);
- the email of the person who will own the Plane workspace (usually the company's admin);
- the company's name, and a short workspace URL for it (for example acme).

Part 1, only if Plane's instance admin isn't made yet. This needs a device on the company's tailnet:
1. Open https://<Projects address>/god-mode. If it says Forbidden, stop and tell me: this device isn't on the tailnet.
2. Create the instance admin with the owner's email. Stop and let me type the password myself.
3. Under Authentication, check that GitLab sign-in is on. Don't change its settings.

Part 2, the company's workspace:
4. Open https://<Projects address> and sign in with the GitLab button (it signs in through the company's own sign-in page) as the owner.
5. Create one workspace with the company's name and the short URL I gave you. Create only one: people are added to the first workspace.
6. Tell me when it's done. Ask me to open the People page in the launcher and check that Projects no longer says "Projects isn't set up yet".

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- `pm` in `COMPOSE_PROFILES` (it's on in a full stack).
- A device on the tailnet for the one-time instance admin step: `https://pm.<domain>/god-mode` answers only there ([OPERATIONS.md](../OPERATIONS.md)).
- The email of the person who will own the Plane workspace, usually the company's admin (`--admin-email`).

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Check that `pm` is in `COMPOSE_PROFILES` and that `PM_OIDC_SECRET` is in `.env` (`scripts/gen-secrets.sh --add-missing` adds it). Plane reads its GitLab sign-in settings from it at first start.
2. Run `docker compose up -d`, then `docker compose ps` to see that the Plane services are healthy.
3. Run `scripts/setup-provisioning.sh`, so People can give Projects ([authentik.md](authentik.md)).
4. **After the admin's steps**, optional, for the Claude assistant: once the Plane workspace exists, a workspace admin makes an API token in Plane (Profile settings → API tokens). Store it from the clipboard with `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh PLANE_TOKEN'`, and put the workspace's slug (from `pm.<domain>/<slug>/…`) in `PLANE_WORKSPACE` ([assistant.md](assistant.md)).

### Check it worked

- `https://pm.<domain>/god-mode` answers from the tailnet and says 403 from anywhere else.
- After the steps in the app, the People page no longer says "Projects isn't set up yet".
- Someone given Projects in People can open it from the hub and lands in the company's workspace.

</details>

<details>
<summary><b>In the app</b></summary>

Two steps, in this order:

1. Open `https://pm.<domain>/god-mode` **from the tailnet** (it's tailnet-only) and create Plane's instance admin. Until this is done, nobody can sign up.
2. Sign in at `https://pm.<domain>` with the same account and create the company's workspace. Provisioning uses the first workspace created. Until then the People page says "Projects isn't set up yet".

</details>

<details>
<summary><b>Best practices</b></summary>

- **Make the instance admin first.** Until god-mode has an admin, Plane lets nobody sign up, including people People has given Projects to.
- **Create exactly one Plane workspace.** Provisioning adds people to the first workspace created. A second one gets nobody automatically.
- **Give and take access in People, not in Plane.** Provisioning emails each new person a link and adds them to the workspace when they first sign in. When they're deactivated, it removes them from the workspace; their account and their work stay in Plane.
- **Sign in with the GitLab button.** It goes through the company's own sign-in page, so there's no second password. On an install made before sign-in was set, turn it on in god-mode → Authentication → GitLab.
- **Keep god-mode on the tailnet.** It controls every account on the instance. Admins reach it by its normal name with Tailscale on ([OPERATIONS.md](../OPERATIONS.md)).
- **Test provisioning after a Plane upgrade.** Provisioning works in Plane's database tables, which can change between versions. Run the provisioning tests in this repository, `node --test 'stack/n8n/provisioning/test/*.test.js'`, before rolling an upgrade out ([UPDATES.md](../UPDATES.md)).

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **god-mode says Forbidden:** the device isn't on the tailnet, or Tailscale isn't routing the server's address. On a laptop on the tailnet, run `scripts/admin-route.sh check <domain>` from this repository; it doesn't run on the server ([OPERATIONS.md](../OPERATIONS.md)).
- **People says "Projects isn't set up yet":** nobody has created the Plane workspace. Do step 2 of "In the app".
- **The GitLab button is missing or sign-in fails:** check that `PM_OIDC_SECRET` is set and that Authentik's "OSS stack - app SSO" blueprint applied after its last restart ("Check the blueprints applied" under Best practices on [authentik.md](authentik.md)). On an older install, set the GitLab values in god-mode → Authentication → GitLab.

</details>
