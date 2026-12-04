# CRM (Twenty)

Contacts, companies and deals, with each person's Gmail and Google Calendar synced onto the records. Replaces HubSpot, Salesforce and Pipedrive. Host `crm.`, opened from the **CRM** icon in the hub. Profile `crm`.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the CRM for one workspace of this stack, following docs/apps/crm.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss), and whether the company uses Google Workspace and wants Gmail and Google Calendar in the CRM. Then ask for each value under "What you need first" on that page that applies, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way. Skip any step marked "after the admin's steps" until the company's admin has made that key and shared it with me in the password manager; list it as left to do.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app";
- list the steps I skipped until the admin hands a key over.
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app (first run, and Gmail and Google Calendar), best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me set up our CRM (Twenty). It's installed; I'm signed in to our workspace's launcher in this browser as the company's admin.

First ask me for the CRM's address (for example crm.acme.example) and our company's name.

Then:
1. Open https://<CRM address>/?local=1 in this tab. It shows Twenty's own sign-up page. Sign up with my work email and create our workspace, named after the company. Stop and let me type the password myself.
2. Settings → APIs & Webhooks: create an API key named "Workspace". Stop and let me copy it myself, and remind me to save it in the password manager and share it there with whoever runs the server.
3. If we use Google Workspace and the server has Google turned on: open https://<CRM address>/settings/accounts in a normal browser tab (not inside the hub), click "Add account", choose Google and let me sign in. Then set the mailbox's sharing to "Everything" or at least "Subject", and ask me what to sync.

Don't invite anyone from Twenty's Members page: people are added in the launcher's People page. Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- Nothing for the CRM itself: it comes with the workspace.
- **Optional, Gmail and Google Calendar** (Google Workspace companies only): an **Internal** Google OAuth client made in the company's own Google Cloud project (steps below). Its client ID and secret go in `TWENTY_GOOGLE_CLIENT_ID` and `TWENTY_GOOGLE_CLIENT_SECRET`.
- **Optional, an API key for n8n** (`PROVISION_TWENTY_API_KEY`): the CRM logo from People → Branding, and [Email marketing to CRM sync](marketing.md), need it. The company's admin makes it in Twenty (Settings → APIs & Webhooks, named e.g. "Workspace").

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

The CRM itself needs no server steps: it comes with the workspace.

1. **API key, after the admin's steps** (the company's admin makes it in Twenty and shares it in the password manager): with the key in the clipboard, `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh PROVISION_TWENTY_API_KEY'`, then re-run `scripts/setup-provisioning.sh`.
2. **Gmail and Google Calendar,** once the Google client exists: set `TWENTY_GOOGLE=true` in `.env`. Store the client ID and then the secret from the clipboard, one at a time: `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh TWENTY_GOOGLE_CLIENT_ID'` and `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh TWENTY_GOOGLE_CLIENT_SECRET'`. Then `docker compose up -d twenty-server twenty-worker`.

### Check it worked

- `https://crm.<domain>` opens the company's workspace for someone given the CRM in People.
- The People page no longer says "the CRM isn't set up yet".
- With Google on: Settings → Accounts → Add account offers Google.

</details>

<details>
<summary><b>In the app</b></summary>

### First run

Sign up at `https://crm.<domain>/?local=1` and create the company's workspace. `?local=1` shows Twenty's own page instead of the launcher's sign-in. There is one CRM workspace per stack. Until then the People page says "the CRM isn't set up yet", and opening the CRM explains this step.

Invite staff from the People page, not from Twenty's own Members → Invite: the next sync withdraws hand-made invitations.

### Gmail and Google Calendar

Twenty can sync each person's Gmail and Google Calendar, so emails and meetings with contacts show up on their records. It uses the same kind of Internal Google OAuth app as Booking, and the same Google Cloud project works ([booking.md](booking.md)). Only Google is supported: Twenty's IMAP/SMTP/CalDAV connection is behind a feature flag (`IS_IMAP_SMTP_CALDAV_ENABLED`) that is off.

1. **APIs:** in the company's Google Cloud project, enable the **Gmail API**, the **Google Calendar API** (already on if Booking uses Google Calendar) and the **People API**.
2. **Scopes:** under Google Auth Platform → Data Access, add `.../auth/gmail.readonly`, `.../auth/gmail.send`, `.../auth/gmail.compose`, `.../auth/calendar.events` and `.../auth/profile.emails.read`, plus `email` and `profile`.
3. **Client:** Clients → Create client → **Web application**, named "CRM":
   - JavaScript origin: `https://<crm host>`
   - Redirect URI: `https://<crm host>/auth/google-apis/get-access-token`
   - If Google refuses the CRM host's domain (it must be under Branding → Authorized domains), add it there.
4. **Server:** see Server steps, step 2.
5. **Each person:** in Twenty, **Settings → Accounts → Add account → Google**, **in a normal browser tab** (Google refuses to sign in inside the hub), and choose what to sync. Sync runs in the background; the first import can take a while.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Make the CRM workspace as the company's admin, first.** Provisioning uses that workspace; people given the CRM before it exists show "Needs you" in People.
- **Add people in People, never in Twenty.** The next sync withdraws invitations made in Twenty's Members page.
- **Use an Internal Google app.** Audience Internal means only the company's accounts can use it, and Google doesn't need to review it. One Google Cloud project can hold the clients for both Booking and the CRM.
- **Connect Google in a normal tab.** Google refuses to show its sign-in page inside another page, so inside the hub it fails with a 403.
- **Set mailbox sharing to "Subject" or "Everything".** With subjects hidden, the [CRM sync](marketing.md) can't tell automatic replies (out of office, bounces) from real ones. Signature reading needs "Everything".
- **Copy the Google client secret into the password manager straight away.** Google may not show it again.
- **Re-test the company's own Twenty Apps after each Twenty upgrade.** These are add-ons a company builds itself with Twenty's developer tools; skip this if it has none.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"the CRM isn't set up yet" on People:** the company's workspace hasn't been created. Do the first run above.
- **Someone's invitation vanished:** it was made in Twenty. Give them the CRM in People instead.
- **Google says "org_internal":** the browser is signed in to a Google account outside the company. Pick the work account.
- **Add account → Google fails with 403:** it was done inside the hub. Open the CRM in its own tab.

</details>
