# Tables (Teable)

Spreadsheet databases at `TABLES_HOST` (`tables.<domain>`), with grid, board, calendar, gallery and form views, linked tables, lookups, formulas, shared views and an API for n8n. Replaces Airtable and shared spreadsheets. Off by default (profile `tables`).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Tables for one workspace of this stack, following docs/apps/tables.md.

First ask me which workspace, the server's SSH name and the workspace's folder on the server (usually /srv/workspaces/<workspace>). Then ask for each value under "What you need first" on that page, one at a time. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, how it works, using AI columns, new records in Chat, the spam check on shared forms, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me start using Tables (Teable). It's installed, and I'm signed in to it in this browser (the Tables icon in the hub).

First ask me:
- what the first tracker is for (for example, equipment loans or onboarding checklists), and which fields it needs;
- whether I have a spreadsheet or an Airtable export to start from.

Then, in the company's space:
1. If I have a file, stop and let me choose it myself when importing. Otherwise make a new base with a table that has the fields I gave you, with a sensible type for each (text, number, date, single select, user, link to another table).
2. Show me the table and ask what to change.
3. If I want a board or a form, add that view and tell me where it is, but don't share it.
4. If a field should be filled in by AI (a summary, a category, a translation), make it an AI column as "Using AI columns" on docs/apps/tables.md says: put "AI:" and the instruction in the field's description, and tell me it fills within 5 minutes.
5. If the team should hear about new records in Chat (a form's submissions, say), ask me which channel and which fields, then add the "Chat:" line to the table's description as "New records in Chat" on docs/apps/tables.md says.

Ask before anything that shares, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **The workspace's `COMPANY_NAME`** in `.env`: the space is named after it.
- **About 1 GB of free memory** on the server: Teable uses about 750 MB, and its Redis up to 160 MB.
- **The `flows` profile (n8n)**, which sets people's access in Tables from People.
- **Host, optional:** `TABLES_HOST` if it shouldn't be `tables.<domain>`.
- **AI, optional:** an Anthropic API key as `TABLES_ANTHROPIC_API_KEY` (`scripts/set-key.sh`), for AI columns and Teable's own AI features. Without it, they're off.
- **Chat, optional:** the `chat` profile (Mattermost) running, for posting new records to a channel. `setup-tables.sh` makes the **Tables** bot there.
- **Spam check on shared forms, optional:** a Cloudflare Turnstile widget's site key and secret key (see "Spam check on shared forms"). Without them, shared forms have no check.
- **Websites that show shared forms in a frame, optional:** `TABLES_EMBED_ORIGINS`, space-separated (e.g. `https://acme.example https://www.acme.example`). `new-workspace.sh` fills it from `--company-domain`. The help desk host may always frame them.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Add `tables` to `COMPOSE_PROFILES` in `.env` and run `scripts/gen-secrets.sh --add-missing`.
2. Run `docker compose up -d --no-deps authentik-server authentik-worker caddy`, so Caddy serves the Tables host and Authentik has its sign-in client. If Authentik was recreated, check that the "app SSO" and "provisioning" blueprints' last-applied times are after that ("Check the blueprints applied" under Best practices on [authentik.md](authentik.md)).
3. Run `scripts/setup-tables.sh` straight away, before anyone opens Tables. It makes the database, the service account (Tables' instance admin), the space named after `COMPANY_NAME`, n8n's token (`TABLES_API_KEY`, `TABLES_SPACE_ID`) and, with Chat running, the **Tables** bot in Chat (`TABLES_CHAT_TOKEN`). If Chat is turned on later, run it again.
4. Run `scripts/setup-provisioning.sh` and `docker compose restart n8n`, so People can give Tables.

### Check it worked

- `docker compose ps teable tables-redis tables-check` shows all three healthy.
- People has a **Tables** column. Give it to yourself, then open the **Tables** icon in the hub: you sign in with your work account and see the company's space.
- `scripts/setup-provisioning.sh --sync-now` lists Tables with nothing failed.

</details>

<details>
<summary><b>In the app</b></summary>

In People, give Tables to the people who need it, workspace admins included (Admin for anyone who manages the space). Then, in Tables, the company's admin makes the first bases, or imports them from a spreadsheet or an Airtable export.

</details>

<details>
<summary><b>How it works</b></summary>

- **People:** they open it from the **Tables** icon in the hub and sign in with their work account. Give people access in **People**: Tables Member is a **Creator** in the space (they can make and edit bases), and Admin is an **Owner**. Workspace admins need Tables in People too. An owner can make someone an Editor, Commenter or Viewer in the space's settings, and that stays.
- **One space:** everyone works in the company's space. Nobody can make another one.
- **Taken off:** they're removed from the space. Their account and the records they made stay, and their own API tokens reach nothing. Give Tables back in People and they're added again.
- **Forms and shared views:** any view can be shared from its **Share** menu. A shared link, full (`/share/…`) or short (`/s/…`), opens without signing in, so people outside the company can fill a form, add files to its attachment fields, or see that view (only that view). Turning sharing off stops the link at once.
- **Spam check** (with the Turnstile keys): a shared form first shows a short Cloudflare Turnstile check, which most people pass without clicking. Passing it opens the form and lets that browser send up to 10 forms and add up to 30 files in the next 2 hours. A form sent, or a file added, without it is refused. Other shared views (grids, boards, calendars) open without the check.
- **API tokens:** each person makes their own in Tables (**Settings → Personal access tokens**). API calls go to `https://<TABLES_HOST>/api/...` with `Authorization: Bearer <token>`.
- **Sign-in:** Teable's own password and sign-up pages are off. Everyone signs in through Authentik.
- **AI columns** (with `TABLES_ANTHROPIC_API_KEY`): Claude fills a field's empty cells, up to 25 every 5 minutes, when its description starts with `AI:` (see "Using AI columns"). n8n's **Tables · AI columns** workflow shows each run.
- **New records in Chat** (with Chat on): a table whose description has a `Chat: ~channel` line posts each new record to that channel within 2 minutes (see "New records in Chat"). n8n's **Tables · new records to Chat** workflow shows each run.
- **The assistant** (Claude assistant in People): reads tables and adds and changes records within the person's own role ([ASSISTANT.md](../ASSISTANT.md)).

</details>

<details>
<summary><b>Using AI columns</b></summary>

An AI column is a field Claude fills in for you, row by row, from the row's other fields. It needs `TABLES_ANTHROPIC_API_KEY` on the server.

**Make one:**
1. Add a field with the type the answer should have: **Long text** for a summary or a draft, **Single line text** for a short answer, **Single select** to pick a category, **Multiple select** for tags, **Rating**, **Number** or **Date**.
2. Open the field's menu (the arrow on its column header), choose **Edit field**, and write the instruction in **Description**, starting with `AI:`. Put another field's name in curly brackets to use its value:
   - `AI: One sentence about {Notes}`
   - `AI: Translate {Message} into French`
   - `AI: Pick the team that should handle {Request}` (a Single select with your teams as its options)
   - `AI: How urgent is {Request}, from 1 to 5` (a Rating)
3. Save. Within 5 minutes, every empty cell in that field is filled, in rows where the fields it mentions aren't empty.

**How it behaves:**
- **Only empty cells are filled.** Clear a cell to have it filled again, for example after changing the row. Edit a cell by hand and it stays as you wrote it.
- **Up to 25 cells every 5 minutes**, across all tables. A big table fills over a few runs.
- **Claude sees only that row's values.** It doesn't see other rows, other tables or anything outside Tables.
- **Select fields only get their own options.** Add the options first; Claude can't invent new ones.
- **A cell Claude leaves empty** (the row didn't give it enough to go on), or that fails three times, is tried again only after the row changes.
- **Each filled cell costs a little** on the workspace's Anthropic account, so avoid AI columns on tables with thousands of rows that keep changing.
- **Fields with Teable's own AI settings** (the AI options in Teable's field editor) are filled the same way.

**Tips for instructions:**
- One task per column. Make two columns rather than asking for a summary and a category in one.
- Name the fields exactly as they're spelled, in `{…}`. A misspelled name is sent as plain text.
- Say how long or in what form: "one sentence", "three bullet points", "a date in the next month".
- To change the instruction, edit the description, then clear the cells you want redone.

With the Claude assistant, you can also ask in chat: "add an AI column to Tasks that summarises Notes in one sentence."

</details>

<details>
<summary><b>New records in Chat</b></summary>

A table can post each new record to a Chat channel, so the team hears about a form's submissions without watching the table. It needs Chat on, and `scripts/setup-tables.sh` run since (it makes the **Tables** bot).

**Turn it on for a table:**
1. In Tables, open the table and click **Add description** under its name at the top (or the description, if it has one).
2. Add a line `Chat: ~channel`, with the channel's name as in its link (lowercase, `-` for spaces). To choose the fields the post shows, add them after `|`, separated by commas:
   - `Chat: ~equipment`
   - `Chat: ~equipment | Item, Location, Condition`
3. Close the description. Records added from then on are posted within 2 minutes; records already in the table aren't.

**What a post looks like:**

```text
New in Equipment: Laptop 14        (links to the record in Tables)
Location: Room 2
Condition: Needs a new battery
```

**How it behaves:**
- **The channel:** a public channel the Tables bot isn't in yet is joined, and its members stay as they are. A channel that doesn't exist is made, public, with everyone in the team in it; people who join the team later are added at its next post. Someone who leaves the channel isn't added back. For a private channel, add the **Tables** bot to it first (the channel's **Members**, then **Add**).
- **The fields:** without a list after `|`, the post shows the first four filled fields. Empty fields aren't shown. Long text is cut to 300 characters; the record in Tables has it all.
- **AI columns:** when a field the post shows is an AI column (and AI columns are on), the post waits until it's filled, up to 15 minutes.
- **Mentions and formatting** in what people typed are shown as plain text, so a form can't notify anyone or add images.
- **Up to 20 records per table** every 2 minutes; more wait for the next run.
- **To stop it,** delete the `Chat:` line. Adding it again later starts from the records added from then on.
- **Change the channel** by editing the line: new records go to the new channel, and nothing is posted twice.

</details>

<details>
<summary><b>Spam check on shared forms</b></summary>

With a Cloudflare Turnstile widget's keys, a shared form first checks that the visitor is a person, and Tables refuses form submissions without that check. Turnstile is free and needs a Cloudflare account, not Cloudflare DNS.

**Get the keys** (in the Cloudflare dashboard):
1. Open **Turnstile** and click **Add widget**.
2. **Widget name:** `Tables forms`. **Hostnames:** add `TABLES_HOST` (e.g. `tables.acme.example`). **Widget mode:** **Managed**. Leave pre-clearance off.
3. Click **Create**. The page shows the **Site Key** and the **Secret Key**.

**Turn it on** (in the workspace folder on the server). Copy each key, then run the line for it:

```bash
pbpaste | scripts/set-key.sh TABLES_TURNSTILE_SITE_KEY
```

```bash
pbpaste | scripts/set-key.sh TABLES_TURNSTILE_SECRET_KEY
```

```bash
docker compose up -d --no-deps tables-check
```

`docker compose logs tables-check` then says `check on`. Both keys are needed: with either one empty, the check is off.

**Turn it off:** `scripts/set-key.sh --off TABLES_TURNSTILE_SITE_KEY`, then `docker compose up -d --no-deps tables-check`.

**Forms in a frame on a website:** add the site to `TABLES_EMBED_ORIGINS` in `.env` and run `docker compose up -d --no-deps caddy`. The check works inside the frame. A browser that blocks cookies in frames gets a link that opens the form in its own tab.

**Check it worked:** open a shared form's link in a private window. "Checking you're a person" shows for a moment, then the form. Send it: the record appears in the table.

</details>

<details>
<summary><b>Best practices</b></summary>

- **One base per purpose** (an equipment register, an onboarding checklist), with linked tables inside it, rather than one base for everything.
- **Coming from Airtable or a spreadsheet:** export each table as CSV, or the sheet as Excel, and import it into a base. Then set each field's type and turn repeated text into a link field that points at another table.
- **Use it for** trackers, checklists, lookup lists and forms. Contacts and deals stay in the CRM, projects in Projects, and support requests in the Help desk.
- **Share only the view you mean to.** A shared view shows every record and field in it, so make a form or a filtered view for people outside the company rather than sharing the main grid.
- **Forms on a website:** a shared form link can be put on another site in an iframe, on the sites in `TABLES_EMBED_ORIGINS` and the help desk. Turn on the spam check (below) before putting a form on a public page.
- **Other apps' data goes in through n8n and their APIs**, never straight into their databases.
- **Keep API tokens in Passwords**, one per person or automation, so taking someone off Tables doesn't stop an automation.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"You don't have access to this app":** give the person Tables in People.
- **Signed in, but no space:** the person passes the sign-in gate (workspace admins always do) but doesn't have Tables in People. Give it to them, then reload.
- **A change in People doesn't reach Tables:** run `scripts/setup-provisioning.sh --sync-now` and read the Tables lines.
- **`setup-tables.sh` says someone else is the instance admin:** a person opened Tables before setup ran, so Teable made them its admin. Run the command it prints, then run `setup-tables.sh` again.
- **Teable doesn't start after `setup-tables.sh`:** read `docker compose logs teable`. A database error means the database step didn't finish: run the script again.
- **AI columns stay empty:** check `TABLES_ANTHROPIC_API_KEY` is set, then run `scripts/setup-provisioning.sh` and `docker compose restart n8n`. The **Tables · AI columns** runs in n8n list each failure.
- **New records don't reach Chat:** check the line reads `Chat: ~channel` on a line of its own in the table's description, and that `TABLES_CHAT_TOKEN` is in `.env` (if not, run `scripts/setup-tables.sh`, `scripts/setup-provisioning.sh` and `docker compose restart n8n`). The **Tables · new records to Chat** runs in n8n list each problem: a private channel without the bot, a channel name that isn't one, a field that isn't in the table.
- **A shared form says "Please reload this page to confirm you are a person":** the visitor's check is over 2 hours old, or they've sent 10 forms since. Reloading shows the check again.
- **The check says "That didn't work" or "The check couldn't run":** the widget's **Hostnames** in Cloudflare must include `TABLES_HOST`, and both keys must come from the same widget. `docker compose logs tables-check` shows Cloudflare's reason for each failed check.
- **A form on a website shows a blank frame:** the site isn't in `TABLES_EMBED_ORIGINS`. Add it and run `docker compose up -d --no-deps caddy`.
- **The sign-in page says the client is unknown:** Authentik hasn't applied the "app SSO" blueprint since `TABLES_OIDC_SECRET` was added. Apply it (System → Blueprints) and try again.

</details>
