# Help desk (Libredesk)

A support desk where email, the website chat widget and its contact form all become tickets. Replaces HelpDesk, Zendesk and Help Scout. Customers use `support.<company domain>`. Agents open it from the **Help desk** icon in the hub. Off by default (profile `helpdesk`).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the Help desk for one workspace of this stack, following docs/apps/helpdesk.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- give me the website snippet as a file I can hand to whoever runs the website;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, how it works, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up our help desk (Libredesk). It's already installed, and I'm signed in to it in this browser as an admin.

First ask me for:
- the help desk's address (for example support.acme.example);
- our support mailbox's address;
- the address our website forms send their results from, if forms email the support mailbox;
- who should be on the support team.

Then, in the help desk:
1. Admin → Inboxes → New → Email: connect the support mailbox. Use Google or Microsoft sign-in if offered, otherwise IMAP and SMTP. Stop and let me sign in or type the password myself.
2. Open each Live chat inbox and set "Conversation continuity email inbox" to that email inbox. If it asks for the offline settings, use 10 minutes for offline threshold, 10 for max messages per email and 15 minutes for min email interval.
3. If website forms email their results to the support mailbox, open the email inbox and add the forms' sending address under "File under Reply-To for these senders".
4. Admin → Teams: make a "Support" team with the people I named, if it doesn't exist.
5. Send a test email to the support mailbox from my own address and tell me when the ticket shows up with its code.

Then the website: open the website chat inbox's Installation tab. If our website runs on a builder with a "custom code" or "footer code" setting, ask me to open that page in another tab and add the snippet there, before the closing body tag, on every page. Show me exactly what you'll add and wait for my OK before saving. If you can't reach the website, give me the snippet and the one-line instruction to send to whoever runs it.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

For the server:

- **Host:** `HELPDESK_HOST`. The default, `support.` under the workspace's `DOMAIN`, needs nothing more. A host on another domain, such as `support.acme.example`, needs a CNAME to the server's name first: [`server.<base>`](../INSTALL.md), or `EDGE_HOST` in `edge/.env`. Whoever runs that domain's DNS adds it. It must resolve before step 3, because the certificate is made only after that.
- **Websites that embed the chat:** `HELPDESK_EMBED_ORIGINS`, space-separated (e.g. `https://acme.example https://www.acme.example`).
- **The web app, if it gets its own chat:** `HELPDESK_APP_EMBED_ORIGINS` (e.g. `https://app.acme.example`). Leave it empty for none. See [HELPDESK-PAGE-HELP.md](../HELPDESK-PAGE-HELP.md).
- **Optional, AI drafting and summaries:** an Anthropic API key (`HELPDESK_ANTHROPIC_API_KEY`). It must be in `.env` before step 4, or setup leaves AI off.

For the company's admin, later in the app:

- **A support mailbox** that accepts `support+…@` addresses (Google Workspace and Microsoft 365 do).
- **Optional:** an OpenAI key for the AI assistant's article search (embeddings).

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server, unless a step says otherwise:

1. **Settings.** Run `scripts/gen-secrets.sh --add-missing`. It appends the keys this workspace's `.env` lacks, with fresh secrets, and lists them. Then edit the lines in `.env` in place:
   - add `helpdesk` to `COMPOSE_PROFILES`;
   - set `HELPDESK_HOST`, `HELPDESK_EMBED_ORIGINS`, and `HELPDESK_APP_EMBED_ORIGINS` if needed;
   - for AI, store the Anthropic key from the clipboard: `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh HELPDESK_ANTHROPIC_API_KEY'`.
2. **Sign-in client.** Run `docker compose up -d --no-deps authentik-server authentik-worker caddy`. Then check that the "OSS stack - app SSO", "OSS stack - core" and "OSS stack - provisioning" blueprints' last-applied times are after the restart, as in "Check the blueprints applied" under Best practices on [authentik.md](authentik.md). A blueprint whose apply was cut short by the restart shows an old time while its status still says successful.
3. **Front door,** only for a host on another domain, once its CNAME resolves. In the platform checkout (`/opt/oss`), add the host to the end of the workspace's line in `edge/workspaces.list`, then run `scripts/edge-sync.sh`. This reloads the front door without dropping connections.
4. **Help desk.** Start `notify` first (`docker compose up -d notify`), because the setup runs in it. Then run `scripts/setup-helpdesk.sh`. It makes the database and starts Libredesk. It makes ticket references short random codes (`K7QX2M`); re-run it after a Libredesk upgrade. It also sets:
   - the address;
   - sign-in through Authentik;
   - notification mail;
   - the help center;
   - the chat inboxes;
   - the automatic reply;
   - AI.

   It saves n8n's key as `HELPDESK_API_TOKEN` and each chat inbox's UUID as `HELPDESK_WEBSITE_INBOX` / `HELPDESK_APP_INBOX`. It prints the widget snippets. Read its output: if it says "Sign-in through Authentik isn't on yet", it still ends with "Done", so fix that first (see If something goes wrong).
5. **People.** Run `scripts/setup-provisioning.sh` and `docker compose restart n8n`, so People can give the Help desk. The script also runs `docker compose up -d`, which restarts `notify` with the new `HELPDESK_API_TOKEN` for the hub's badge. If provisioning on this workspace is still in dry run, the Help desk is too: switch it live as in [authentik.md](authentik.md).

### Check it worked

From the server:

- `https://<HELPDESK_HOST>` shows the help center.
- `docker compose ps helpdesk` shows it healthy.

Afterwards, with the company's admin:

- An agent given the Help desk in People can open it from the hub and lands in their inbox, signed in.
- The Help desk icon in the hub shows a number once a ticket is open.

</details>

<details>
<summary><b>In the app</b></summary>

As a Help desk admin:

1. **Admin → Inboxes → New → Email:** connect the support mailbox, with Google or Microsoft sign-in or with IMAP and SMTP.
2. Open each chat inbox and pick that email inbox as its **conversation continuity email inbox**.
3. If website forms email their results to the support mailbox (for example Mautic's "Send form results" with the submitter as Reply-To), open the email inbox and put the address those emails come from in **File under Reply-To for these senders**. Tickets then belong to the person who filled in the form, and replies go to them.
4. Have the website chat inbox's snippet (its **Installation** tab, or the file the server operator handed over) put before `</body>` on every page of the company's website. Put the app inbox's snippet, if there is one, in the web app.

</details>

<details>
<summary><b>How it works</b></summary>

- **Customers:** they email the company's support address or use the chat widget on its website. The widget asks for their name and email first, so it doubles as the contact form. Either way it becomes a ticket.
- **Replies and the ticket number:** each new ticket gets an automatic reply with its number, except when the sender's address looks like a no-reply address (`noreply`, `no-reply`, `donotreply`, `do-not-reply`, `mailer-daemon`, `postmaster@`). Agents' replies go out by email (from the support mailbox) or in the chat.
- **When a chat customer leaves:** they get the replies by email, and they can answer by email into the same ticket.
- **Help center:** customers who open `https://support.<company domain>` get the help center.
- **Help articles per page:** each chat inbox can show different help articles on different pages of the site or app (Admin → Inboxes → the chat inbox → Content → Help center). See [HELPDESK-PAGE-HELP.md](../HELPDESK-PAGE-HELP.md).
- **Website and app:** the company's website has one chat inbox. Its web app can have its own, with its own help articles and routing.
- **Agents:** give people access in **People**. Help desk Member is an agent; Admin also manages inboxes, automations and settings. Workspace admins are Admin.
- **Badge:** the Help desk icon shows each agent's open tickets (theirs plus unassigned), updated every 30 seconds. The hub adds them to the workspace's number.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Use a mailbox that takes plus addresses.** Replies thread through `support+…@` addresses. Without plus addressing, customer replies start new tickets.
- **Link every chat inbox to the email inbox.** Without it, a customer who closes the tab never sees the answer. The built-in defaults work: 10 minutes offline, at most one email every 15 minutes, up to 10 messages each. The admin form shows 5 and 5m as placeholders; don't save those by accident.
- **Ask for name and email before a website chat starts.** Every chat can then be answered by email, and the chat doubles as the contact form. In a web app where people are signed in, turn the form off for signed-in users; the app already knows who they are.
- **One chat inbox per audience.** Website visitors and signed-in app users ask different questions. Give each its own inbox, help articles and bot.
- **Close test tickets; don't delete them.** The email inbox re-reads the last 48 hours of the mailbox and skips only messages it still has. A deleted test ticket comes back as a new one, and the automatic reply goes out again. Delete closed tests after two days.
- **Search for ticket codes in capitals** (`K7QX2M`).
- **AI with Claude:** in Admin → AI, pick the "Anthropic (Claude)" provider and leave temperature empty. Embeddings need an OpenAI key (`text-embedding-3-small`, 1536 dimensions), because Anthropic has no embeddings model. An article is searched only when its own AI switch is on, so turn it on for each new article.
- **One bot per audience.** A bot can't tell which inbox a chat came from. If the website and the app need different answers, make two bots and route each inbox to its own with an automation rule.
- **Bots answer only the customer's newest message.** If the automatic "we got your message" reply goes out first, the bot stays silent. Skip the automatic reply on inboxes a bot answers.
- **Give each bot a fallback team.** When a bot hands a chat over, the team is how staff hear about it. Pair it with an automation that emails the team when a chat is handed to it.
- **Write must-follow rules as guardrails, with an example.** Put each rule under the bot's guardrails, with one wrong and one right answer. For example: "Never promise a delivery date. Wrong: 'It will arrive on Friday.' Right: 'I'll ask the team to confirm the delivery date.'" As a plain instruction, smaller models often ignore it. Test with a few typical questions. If a small model still slips, use a larger one.
- **Link help articles to each other with relative links** (`/hc/<help center slug>/en/articles/<slug>`). They then open inside the widget. Renaming a help center's slug breaks them.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Locked out** (Authentik sign-in broken): set `HELPDESK_FORCE_LOCAL_LOGIN=true` in `.env` and run `docker compose up -d --no-deps helpdesk`. Sign in at `https://<HELPDESK_HOST>/?local=1` as `System`, with `Helpdesk-` followed by `HELPDESK_ADMIN_PASSWORD`. Remove the setting afterwards.
- **Setup says "Sign-in through Authentik isn't on yet":** check that Authentik is up and that its "OSS stack - app SSO" blueprint applied after the restart ("Check the blueprints applied" under Best practices on [authentik.md](authentik.md)). Then re-run `scripts/setup-helpdesk.sh`.
- **The chat widget doesn't appear on a site added later:** setup sets an inbox's trusted domains only when it makes the inbox. Add the site to `HELPDESK_EMBED_ORIGINS` and run `docker compose up -d --no-deps caddy`. Then add it to the chat inbox's trusted domains in the admin.
- **An agent can't sign in:** they need the Help desk in People first. Sign-in only works for agents that provisioning has made.

</details>
