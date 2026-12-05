# Social (TryPost)

Plan, approve and publish posts on X, LinkedIn, Facebook and Instagram, with Claude drafting. Replaces Hootsuite and Buffer. At `social.<domain>`; people open it from the **Social** icon in the hub. Off by default (profile `social`). The full guide is [SOCIAL.md](../SOCIAL.md).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Social (TryPost) for one workspace of this stack, following docs/apps/social.md and the details in docs/SOCIAL.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on docs/apps/social.md, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- tell me the callback addresses to give each network's developer app, from the table in docs/SOCIAL.md;
- if approvals in Chat are on, tell me who can approve there (from "Approvals in Chat" under "In the app");
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app (including approvals in Chat), best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up Social (TryPost) for our company. It's installed, and I'm signed in to it in this browser as its owner.

First ask me for:
- the Social address (for example social.acme.example);
- who should use Social, each with their email, whether they're an admin or a member, and whether their posts need approval;
- which of our X, LinkedIn, Facebook and Instagram accounts to connect;
- our blog's address, if we have one;
- whether we approve posts in our team chat (Mattermost), and the chat address (for example chat.acme.example).

Then, in Social:
1. Settings → Members → Send Invite, for each person, with the role and approval setting I gave. Remind me that each person also needs Social set to Member on the People page in the launcher.
2. Connect channels: connect each account I named. Stop at each network's sign-in and let me sign in and approve it myself. If a network isn't listed, tell me: its developer app isn't set up on the server yet.
3. If we have a blog: Create → Feeds → Add feed, with the blog's feed address (usually the blog's address followed by /feed/).
4. Make one draft post on one channel, don't schedule it, and show it to me. Delete it only if I say so.
5. If we approve posts in chat, open the chat address:
   - check that the private channel "Social approvals" is in our team, and that each approver from step 1 can see it (people given Social on the People page are added by themselves; only those who can approve posts in Social can act there);
   - if I'm a Chat system admin, check System Console → Site Configuration → Users and Teams → Show Email Address is true; otherwise tell me to ask the Chat admin;
   - write me a short note for the approvers, from "Approvals in Chat" on our setup page: react ✅ to approve, 🚫 to ask for changes and reply in the thread, "drop it" to reject, and write a new message to ask for a post.

Ask before anything that posts, publishes, schedules, sends or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **The company admin's email** in Authentik. They become the owner of the company's TryPost workspace.
- **Optional, the AI writer:** an Anthropic API key (`SOCIAL_ANTHROPIC_API_KEY`).
- **A developer app per network** the company posts to, made in the company's own accounts: X, LinkedIn, Meta (Facebook and Instagram, and Threads if wanted), and a Google OAuth client for YouTube if wanted. Each gives a client ID and secret for `.env`. Where to make them, the callback addresses and the scopes are in [SOCIAL.md](../SOCIAL.md#connecting-networks).
- **Optional, approvals in Chat:** the `flows` (Automations) and `chat` apps on in this workspace. Posts waiting for approval then appear in a private Chat channel, where approvers react to approve them. With the Anthropic key, Claude also makes the changes approvers ask for there, and writes posts on request.
- **Optional, blog drafts:** a WordPress Application Password for a user who can edit posts ([SOCIAL.md](../SOCIAL.md#blog-posts-and-the-content-workflows-n8n)).

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server. The full steps are in [SOCIAL.md](../SOCIAL.md#switch-it-on-per-workspace). In a workspace created with `social` (or `all`) in `--profiles`, `scripts/new-workspace.sh` has done steps 1 to 4, apart from the optional Anthropic key in step 1: add it, then run step 2 again. Carry on at step 5.

1. Add `social` to `COMPOSE_PROFILES` and run `scripts/gen-secrets.sh --add-missing`. For the AI writer, store the Anthropic key from the clipboard: `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh SOCIAL_ANTHROPIC_API_KEY'`.
2. Run `scripts/setup-social.sh --admin-email <the company admin's email>`. It makes the database and the key pair for API keys, starts TryPost and makes that person the owner. With `flows` on, it imports the blog workflows into n8n, switched off.
3. Run `docker compose up -d caddy launcher-photos`, so Caddy and the hub pick up Social.
4. With the Claude assistant on, check that `MCP_SOCIAL_KEY` is in `.env`; if it isn't, run `scripts/gen-secrets.sh --add-missing`. Then run `docker compose up -d mcp caddy`. The assistant loads its Social tools only when `social` is in `COMPOSE_PROFILES` ([assistant.md](assistant.md)).
5. For each network's developer app, store its client ID and then its secret from the clipboard, one at a time, for example `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh SOCIAL_LINKEDIN_CLIENT_ID'` and `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh SOCIAL_LINKEDIN_CLIENT_SECRET'` (`X`, `LINKEDIN`, `FACEBOOK`, `THREADS`; YouTube uses `SOCIAL_GOOGLE_CLIENT_ID` and `SOCIAL_GOOGLE_CLIENT_SECRET`). Threads and YouTube also need `SOCIAL_THREADS_ENABLED=true` or `SOCIAL_YOUTUBE_ENABLED=true` in `.env`. Then run `docker compose up -d social`.
6. **Approvals in Chat** (needs `flows` and `chat`): step 2 sets them up when both are on. If either was turned on later, run `scripts/setup-social.sh` again; it's safe to re-run. It makes the private **Social approvals** channel with the `social` bot and the owner in it, and switches on the **Social · Approvals in chat** workflow in Automations.

### Check it worked

- The owner opens Social from the hub and lands in the company's TryPost workspace, with no TryPost password.
- **Connect channels** lists each network whose keys are in `.env`.
- With the assistant on, Claude lists posts waiting for approval.
- With approvals in Chat: the **Social approvals** channel is in Chat, and a post that needs approval (from a member set to **Needs approval**) appears there within a minute.

</details>

<details>
<summary><b>In the app</b></summary>

1. **Give people Social** in two steps: set **Social** to **Member** on the People page, then invite them in **Settings → Members → Send Invite**. They accept the invitation the next time they open Social.
2. **Connect the company's channels.** The person connecting a LinkedIn Page or Facebook Page must be an admin of that page.
3. **Optional:** add the blog's feed (**Create → Feeds → Add feed**), and set up the blog workflows ([SOCIAL.md](../SOCIAL.md#blog-posts-and-the-content-workflows-n8n)).
4. **Optional, approvals in Chat:** below.

### Approvals in Chat

- **Who's in the channel:** giving someone **Social** on the People page adds them to **Social approvals**, and taking it away removes them. Only people who can approve posts in Social can act there: the owner, admins, and members not set to **Needs approval**. Everyone else is ignored.
- **Chat must show email addresses**, since approvers are matched by email: System Console → Site Configuration → Users and Teams → **Show Email Address** is true (the default).
- **Each post waiting for approval** arrives as one message per topic, with every network's version: where it goes, when, the exact text and its image.
- **✅ on the message** approves every version in it. Taking the ✅ away before they go out puts them back to waiting.
- **🚫** keeps them unpublished. Reply in the thread with what to change; Claude proposes the change and, once you agree, posts the new version as a new message. Act on the new message from then on.
- **"drop it"** in the thread rejects the posts and deletes them from Social.
- **"add an X version"** (or LinkedIn, Facebook, Instagram) in the thread adds that network's version, as its own approval message.
- **A new message** (not a reply) asks for a post, for example "Create a post and tag Globex, quoting them".
- Reactions and replies take up to a minute. The details: [SOCIAL.md](../SOCIAL.md#social-approvals-chat).

</details>

<details>
<summary><b>Best practices</b></summary>

- **Use approvals for anyone new to posting.** Tick **Needs approval** on their invite. Their scheduled posts then wait under **Publish → Approvals**, and in Chat's **Social approvals** channel when approvals in Chat are on. Admins always publish directly.
- **Approve in Chat when you can.** Approvers see the exact text and image for every network in one message and answer with a reaction, without opening Social.
- **Connect company channels, not personal ones.** Connect each channel once, from an account that is an admin of the page. Everyone posts to it through Social.
- **Instagram needs a professional account** (business or creator) linked to a Facebook Page.
- **Meta apps work without App Review only for people with a role on the app.** Add whoever connects the company's pages as an admin or tester of the app. Anyone else needs App Review, Advanced Access and Business Verification.
- **X charges per request.** Keep prepaid credits in its Developer Console → Billing, or posts to X fail.
- **Let automations make drafts, not posts.** An API key publishes directly as its owner. Have workflows create posts with `"status": "draft"`, so a person checks them first.
- **Test the blog workflows before switching them on.** Run each once with **Test run**. Check first that the blog's REST API answers at `https://<blog>/wp-json/`; some security plugins block it.
- **Keep your posting rules in a Claude project.** Make a project in Claude, write the rules in its instructions, and review posts in chats inside it. "Check them against our rules" reads those instructions.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"You don't have access to this app":** the person needs Social in People.
- **"You don't have a Social account yet":** a Social admin hasn't invited them yet (**Settings → Members**).
- **A network is missing from Connect channels:** its client ID and secret aren't in `.env`, or `SOCIAL_<NETWORK>_ENABLED=false`. Threads and YouTube show only with `SOCIAL_THREADS_ENABLED=true` or `SOCIAL_YOUTUBE_ENABLED=true`. Run `docker compose up -d social` after a change.
- **A ✅ in Social approvals does nothing:** wait a minute. Then check that the person can approve posts in Social (not set to **Needs approval**), that Chat shows email addresses, and that **Social · Approvals in chat** is switched on in Automations.
- **No Social approvals channel:** `flows` or `chat` wasn't on when `scripts/setup-social.sh` ran. Run it again.
- **Locked out of sign-in:** `https://<SOCIAL_HOST>/login?local=1` shows TryPost's own sign-in form. The first admin's password is `SOCIAL_ADMIN_PASSWORD`.
- **Sign-in misbehaves after a change to `stack/social/sso.php`:** run `docker compose restart social`. TryPost caches its PHP files until it restarts.
- **Logs:** `docker compose logs social`.

</details>
