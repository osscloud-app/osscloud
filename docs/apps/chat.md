# Chat (Mattermost)

Team channels, direct messages and one-to-one calls. Replaces Slack and Microsoft Teams chat. Host `chat.`, opened from the **Chat** icon in the hub. People can also use Mattermost's own desktop and mobile apps. Profile `chat`.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Chat for one workspace of this stack, following docs/apps/chat.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence, including what turning on phone notifications means for privacy.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env, opens a firewall port or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- write me a short note I can send to staff on installing the desktop and mobile apps, from "In the app" on that page, with our real Chat address filled in;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up our team chat (Mattermost). It's already installed, and I'm signed in to it in this browser as a Chat system admin.

First ask me for:
- Chat's address (for example chat.acme.example);
- whether we want Claude in Chat, and if so, the name we want for the agent.

Then:
1. Check the team named after our workspace exists, and the channels we want (ask me which: for example "general", "sales", "support"). Create any that are missing, and show me before you do.
2. If we want Claude: System Console → Plugins → Agents. Add an Anthropic service, then one agent using it. Stop and let me type the Anthropic API key myself.
3. Open a direct message with the agent and ask it a short question, to check it answers.

Ask before anything that sends a message to other people, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Calls port, on a server only** (not when trying the stack on your own computer): the workspace has its own port for voice and video (8443). `scripts/new-workspace.sh` picks it (`CALLS_PORT`, `CALLS_PUBLIC_IP`, `COMPOSE_FILE=compose.yaml:compose.calls.yaml`) and prints the `ufw` lines. It must be open in the server's firewall for UDP and TCP (Server steps, step 3).
- **Optional, phone notifications:** `CHAT_MOBILE_PUSH_URL`, a push proxy for the Mattermost mobile apps, e.g. `https://push-test.mattermost.com` (Mattermost's test push service, no SLA). Pushes carry the sender and channel names, never the message text. Empty means the mobile apps get no pushes.
- **Optional, Claude in Chat:** an Anthropic API key, which a Chat system admin enters in the app.

</details>

<details>
<summary><b>Server steps</b></summary>

`scripts/new-workspace.sh` does steps 1 to 3 for a new workspace (step 3 is on its Next list). For an existing one, in the workspace folder on the server:

1. Run `scripts/gen-secrets.sh --add-missing`, so `.env` has Chat's settings and fresh secrets. Make sure `chat` is in `COMPOSE_PROFILES`, run `docker compose up -d`, then `scripts/setup-chat-notify.sh`. It installs Mattermost's launcher bridge plugin, which carries notifications and unread badges to the hub and opens a post from a notification. Safe to re-run.
2. Run `scripts/setup-provisioning.sh` (see [authentik.md](authentik.md)), so People can give Chat.
3. **Calls port, on a server only.** Read the workspace's port with `grep ^CALLS_PORT= .env`. If it's empty, re-run `scripts/new-workspace.sh` in `/opt/oss` with the workspace's options to set it. Then check the firewall with `sudo ufw status | grep 'Chat calls'`. If the port isn't listed, open it, with the workspace's port and id (here 8443 and `acme`):
   ```bash
   sudo ufw allow 8443/udp comment 'Chat calls (acme)'
   sudo ufw allow 8443/tcp comment 'Chat calls (acme)'
   ```
4. Optional, phone notifications: set `CHAT_MOBILE_PUSH_URL` in `.env` and run `docker compose up -d notify` (`restart` doesn't read `.env`).
5. Optional, the Celebrations channel for the launcher: see [launcher.md](launcher.md).

### Check it worked

- Someone given Chat in People opens it from the hub and is signed in.
- A direct message to them shows a notification in the hub.
- On a server: `sudo ufw status` lists the workspace's calls port for UDP and TCP.
- With phone notifications on: `docker compose logs notify | tail -1` ends with `mobile push via <push proxy host>`.

</details>

<details>
<summary><b>In the app</b></summary>

- **Team:** provisioning creates a team named after the workspace id (`acme`). The launcher links to `/<id>`.
- **Calls:** voice and video calls are one to one, from a direct message (phone icon at the top). Team Edition has no channel or group calls.
- **AI:** a Chat system admin adds Claude in **System Console → Plugins → Agents**: an Anthropic service with the company's key, then one agent. People talk to it in a direct message. Team Edition allows one agent, in DMs only.
- **Desktop app:** the free official Mattermost desktop app works.
  1. At "Enter your server details", use server URL `https://chat.<domain>` (the host only, no `/<id>`) and any display name, such as the company's name.
  2. Sign in with **GitLab**. It opens the workspace's own sign-in; no GitLab account is involved.
  3. Someone in more than one workspace adds each one as its own server.

  It gives native notifications and a dock badge, and makes the same one-to-one calls. It asks for microphone and camera access the first time.
- **Phone app:**
  1. Install **Mattermost** (by Mattermost, Inc.) from the App Store or Google Play.
  2. Enter `https://chat.<domain>` and tap **Connect**.
  3. Tap **GitLab**, sign in on the page that opens, and you're back in the app.
  4. Allow notifications when the phone asks. Pushes need `CHAT_MOBILE_PUSH_URL` on the server.

</details>

<details>
<summary><b>Best practices</b></summary>

- **The apps' server URL is the host only.** `https://chat.acme.example`, never `https://chat.acme.example/acme`. The apps want the server's address; they find the team themselves.
- **Sign in to the apps with the GitLab button**, not email and password. It is the workspace's own sign-in, so leavers lose access when they're deactivated in People.
- **Phone notifications go through a push proxy.** Mattermost's test service has no SLA. Pushes carry sender and channel names but no message text. Decide whether that's acceptable before turning it on, and tell staff.
- **Phones get pushes even while Chat is open on a computer.** Mattermost skips only the channel being looked at. People who find that noisy change it in the app's notification settings.
- **One agent in Team Edition.** Name it for what it does (for example "Claude") and keep it in DMs. For Claude across all the apps, use the [Claude assistant](assistant.md) instead.
- **Open the calls port before the first call.** Without it, calls connect but carry no sound or video.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Someone never got a password email** (for example, their account was made before mail was set up): they sign in with **GitLab**, or use **Forgot password** on Chat's sign-in page.
- **The apps show only email and password, no GitLab button:** the Chat host's client config isn't going through `sso-bridge`. Check it from any computer:
  ```bash
  curl -s 'https://chat.acme.example/api/v4/config/client?format=old' | grep -o '"EnableSignUpWithGitLab":"[a-z]*"'
  ```
  It should print `"EnableSignUpWithGitLab":"true"`. If it says `false`, check that `sso-bridge` is healthy (`docker compose ps sso-bridge`), then run `docker compose up -d caddy` so the workspace's Caddy sends `/api/v4/config/client` to it.
- **Calls connect but there's no sound:** the calls port isn't open for UDP, or `CALLS_PUBLIC_IP` is wrong.
- **No phone pushes:** check the notify log line above, and that the phone allowed notifications for Mattermost.

</details>
