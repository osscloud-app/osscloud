# Automations (n8n)

Workflows between the apps. Replaces Zapier and Make. Its editor is at `flows.<domain>` and answers only on the tailnet; its webhooks and forms stay public. Profile `flows`.

n8n also runs the stack's own plumbing:

- **Provisioning:** Authentik decides who has which app, and n8n creates, updates and deactivates the accounts to match. It never deletes anyone.
- **The CRM sync** ([marketing.md](marketing.md#crm-sync)).
- **The assistant's and Social's workflows** ([ASSISTANT.md](../ASSISTANT.md), [SOCIAL.md](../SOCIAL.md)).

Without `flows`, the People page and provisioning don't work.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Automations (n8n) and provisioning for one workspace of this stack, following docs/apps/flows.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss).

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. If provisioning starts in dry run, show me its status and wait for my OK before --live. Keys never go on a command line or into this chat: for the n8n API key, ask me to copy it from the password manager to my clipboard, run the page's pbpaste command, then clear my clipboard with pbcopy < /dev/null. Skip any step marked "after the admin's steps" until the company's admin has done the steps in the app; list it under what's left.

When it's done, check the "Check it worked" list on the page. Then tell me what's left, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up our automations app (n8n). I'm on the company's Tailscale network, so its editor opens for me.

First ask me for the editor's address (for example flows.acme.example).

Then:
1. Open it. If n8n asks to set up an owner account, fill in my name and email, and let me type the password myself.
2. Open Workflows and list the ones whose names start with "Provision", with whether each is active (published). Don't change any of them.
3. Open Executions and tell me about any failed runs from the last day, with the workflow name and the error.
4. If we use the Claude assistant: open Settings → n8n API and create an API key named Claude assistant. Stop and let me copy it into the password manager myself.

Don't edit, delete or deactivate any workflow. At the end, tell me what's done and what looks wrong.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Tailscale** on the admin's device, with the server's admin route set up ([OPERATIONS.md](../OPERATIONS.md#admin-pages)).
- **Mail sending** set up for the workspace ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)). Provisioning emails alerts through it.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Make sure `flows` is in `COMPOSE_PROFILES`. If you just added it, run `scripts/gen-secrets.sh --add-missing` for its new settings. Then run `docker compose up -d`.
2. Run `scripts/setup-provisioning.sh`. It imports and publishes the provisioning workflows (`stack/n8n/workflows/`), gives n8n the keys it needs for each app, and starts syncing. `scripts/new-workspace.sh` runs it with `--live` for you.
   - **On a workspace that already has people,** it starts in dry run. It puts everyone (except the platform admin) into the groups of the apps they can use today, and admins become app admins, so nobody loses access. Check the People page in the launcher, remove what people shouldn't have, then run `scripts/setup-provisioning.sh --live`.
3. Re-run `scripts/setup-provisioning.sh` after turning on another app or changing mail settings. It keeps the live and paused switches as they are.
4. **After the admin's steps**, for the Claude assistant: store the n8n API key the company's admin made, from the clipboard, then restart the assistant:
   ```bash
   pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh N8N_API_KEY'
   ```
   Then run `docker compose up -d mcp` ([assistant.md](assistant.md)).

Other switches:

- `--dry-run [app]`: only report what would change (all apps, or one).
- `--pause <app>` / `--resume <app>`: leave one app alone.
- `--sync-now`: sync everyone now and say what happened.
- `--status`: show what's on.
- `--allow-bulk`: lift the deactivation limit for one hour.

### Check it worked

- `scripts/setup-provisioning.sh --status` shows each app as live.
- Someone added in People with an app gets an account in that app within a minute.
- `https://flows.<domain>` opens from the tailnet and answers 403 from anywhere else.

</details>

<details>
<summary><b>In the app</b></summary>

1. Open `https://flows.<domain>` from the tailnet. The first time, n8n asks for an owner account: use the company admin's own name and email, and keep the password in the password manager.
2. **People and their apps:** the company's admin uses the **People** page in the launcher:
   - add someone;
   - pick their apps (member or admin per app);
   - deactivate leavers.

   n8n then creates, updates or deactivates their account in every app within a minute, and never deletes anyone.
3. For the assistant, make an n8n API key in **Settings → n8n API** and put it in the password manager for the server operator, who stores it as `N8N_API_KEY` ([ASSISTANT.md](../ASSISTANT.md)).

</details>

<details>
<summary><b>Best practices</b></summary>

- **Manage people only in People.** Accounts made by hand inside an app aren't managed. The next sync can withdraw invitations made there (the CRM's own Members → Invite, for example).
- **Start a workspace that already has people in dry run.** The first run puts today's people into the groups of the apps they can use. Check People before `--live`, so nobody loses an app by surprise.
- **Trust the deactivation limit.** In one run, a sync deactivates at most 3 accounts per app, or a quarter of that app's accounts if that's more. Above that it stops, and says so in the alert email. When a big change is meant (a team leaving), run `--allow-bulk`; it lasts one hour.
- **Pause one app rather than switching provisioning off** while an app is being fixed or migrated (`--pause <app>`).
- **Don't edit the provisioning workflows in the editor.** `setup-provisioning.sh` re-imports them from the repository, so edits there are lost. Build your own workflows next to them instead.
- **Build new multi-step automations in n8n, not in code.** Examples: "new client: CRM company, project, welcome post in Chat". The editor is tailnet-only, but webhooks and forms stay public for the apps that call them.
- **Read the alert emails.** When a provisioning workflow fails as a whole (for example, Authentik can't be reached), the platform admin gets an email at most once every 6 hours for the same error. The hourly sync keeps retrying by itself.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **The People page says provisioning isn't set up:** run `scripts/setup-provisioning.sh` (it needs the `flows` profile).
- **Someone's account isn't made:** run `scripts/setup-provisioning.sh --sync-now` and read what it says for that app. A paused or dry-run app makes no changes.
- **"stopped before deactivating N accounts":** the deactivation limit tripped. Check the list is right, then run `--allow-bulk` and `--sync-now`.
- **The editor answers 403:** you're not on the tailnet, or Tailscale subnets aren't accepted on this device ([OPERATIONS.md](../OPERATIONS.md#admin-pages)).

</details>
