# AI assistant (MCP server)

An MCP server so people can chat in Claude, ChatGPT, Microsoft Copilot Studio or VS Code and have it read and change data across the workspace's apps, with their own access. Replaces per-app AI add-ons and Zapier AI. At `mcp.<domain>`. Off by default (profile `assistant`). The full guide, with every tool, is [ASSISTANT.md](../ASSISTANT.md).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the AI assistant for one workspace of this stack, following docs/apps/assistant.md and the details in docs/ASSISTANT.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When setup-mcp.sh lists missing app keys, tell me which app each comes from and where it's made (the table in docs/ASSISTANT.md). Store each one with its pbpaste command (Server steps), then restart the assistant.

When it's done:
- check the "Check it worked" list on the page;
- tell me each AI app's connector address and client ID, and how I get each client secret to the people adding the connector without it going through chat;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me connect our workspace's AI assistant. The server side is done.

First ask me for:
- the assistant's address (for example mcp.acme.example);
- who should use it.

Then:
1. Open the People page in our launcher. For each person I named, give them "AI assistant". Show me the changes and wait for my OK before saving.
2. If we use Claude: in Claude (claude.ai), Settings → Connectors → Add custom connector. Name it after the company. URL: https://<assistant address>/mcp. Choose "Use your own OAuth client", client ID: mcp. Stop and let me type the client secret myself.
3. Connect it. When our sign-in page opens, stop and let me sign in and give consent myself.
4. In a new chat with the connector on, ask "What can you do in our workspace?" and tell me which apps it lists.

Ask before anything that saves, sends or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- `MCP_HOST` (default `mcp.<domain>`). The front door's wildcard covers it, so no DNS or edge change is needed.
- **Keys for some apps**, made in each app by one of its admins: CRM, Projects, Sign, Status page and Automations. Where to make each is in [ASSISTANT.md](../ASSISTANT.md#switch-it-on-per-workspace). The help desk, Invoices, Email marketing, Chat, Booking, Notetaker and People use keys the stack already has. An app without its key simply has no tools.
- **An AI app plan with custom connectors**: Claude (on a team or enterprise plan, an owner can add the connector once for everyone), ChatGPT with developer mode, Microsoft Copilot Studio, or VS Code with GitHub Copilot.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server. The full steps are in [ASSISTANT.md](../ASSISTANT.md#switch-it-on-per-workspace).

1. Add `assistant` to `COMPOSE_PROFILES` and run `scripts/gen-secrets.sh --add-missing`.
2. Run `scripts/setup-mcp.sh`. It restarts Authentik if needed, makes the Assistant bot in Chat, sets up Booking's read-only access through n8n, starts the server and lists the keys still missing. After an Authentik restart, follow "Check the blueprints applied" under Best practices on [authentik.md](authentik.md).
3. Store each missing key from the clipboard, one at a time, with `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh <NAME>'` (the names are in the list setup printed). Then run `docker compose up -d mcp`.
4. With Social on, check that `MCP_SOCIAL_KEY` is set in `.env`; if it isn't, run `scripts/gen-secrets.sh --add-missing`. Then run `docker compose up -d mcp caddy` ([social.md](social.md)).
5. Each AI app's OAuth client secret goes straight to your clipboard, so it never shows on screen: `ssh <server> 'cd <workspace folder> && scripts/setup-mcp.sh --show-secret claude' | pbcopy` (or `chatgpt`, `copilot`, `vscode`). An app you don't use can be turned off by emptying its secret in `.env` and re-running `scripts/setup-mcp.sh`. Put it in the password manager for the people who add the connector, then clear the clipboard (`pbcopy < /dev/null`).

### Check it worked

- `https://<MCP_HOST>/.well-known/oauth-protected-resource` answers.

After the company admin's steps, once someone has connected:

- `docker compose logs mcp` shows "connected: <email> from <AI app> (<n> tools)" for them.
- A person with only some apps in People sees only those apps' tools.

</details>

<details>
<summary><b>In the app</b></summary>

1. In **People**, give "AI assistant" to whoever should use it.
2. Each person adds the connector in their AI app, once, with that app's own address, client ID and secret. In Claude: **Settings → Connectors → Add custom connector**, URL `https://mcp.<domain>/mcp`, "Use your own OAuth client", client ID `mcp`, and the client secret. They sign in with their work account. Claude Code takes the same client. ChatGPT, Copilot Studio and VS Code: [ASSISTANT.md](../ASSISTANT.md#connect-an-ai-app-each-person-once).

</details>

<details>
<summary><b>Best practices</b></summary>

- **Test as an ordinary person first.** Before handing it to the team, connect as someone with only a few apps in People and check that only those tools appear. The platform admin isn't on the People page, so test with a real person's account.
- **One connector per workspace.** Someone in two companies adds two connectors, each named after its company.
- **Test through the connector, not around it.** When you check that a tool works, make the change by asking the assistant. Running the tool's code or calling the app's API directly skips the sign-in, permission checks and audit log you're trying to test.
- **Refresh the connector after an update.** New tools show only after the connector reconnects, or in a new chat.
- **Check a segment before adding people to it.** Adding someone to a marketing segment can start that segment's campaigns.
- **Publish a campaign's emails before activating it.** The assistant saves emails unpublished and campaigns inactive. Check and publish every email first, then activate the campaign in Email marketing.
- **Re-run `scripts/setup-mautic.sh` after changing the email footer** in Email marketing. The assistant compares emails with that footer to spot a postal address that would appear twice.
- **Use the audit log.** Every call is in the `mcp_data` volume (`audit-YYYY-MM.jsonl`): who, which tool, the arguments and the result.
- **Build multi-step jobs in n8n.** A workflow tagged `assistant` shows up as a job the assistant can run, with no new code ([ASSISTANT.md](../ASSISTANT.md#add-a-job-of-your-own-automations)).

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"The AI assistant isn't switched on for you":** the person needs "AI assistant" in People.
- **An app's tools are missing:** its key isn't in `.env` (re-run `scripts/setup-mcp.sh` to see which), or the person doesn't have that app.
- **The connector can't sign in or find the authorization server:** check `https://<MCP_HOST>/.well-known/oauth-protected-resource`. If the app can't find Authentik's metadata, set `MCP_AS_SHIM=1` and run `docker compose up -d mcp`.
- More in [ASSISTANT.md](../ASSISTANT.md#troubleshooting).

</details>
