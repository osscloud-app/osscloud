# Notetaker (Attendee)

Records Zoom, Google Meet and Microsoft Teams calls. After each call it makes a transcript, a summary with action items and topic chapters, files them in the CRM and emails a recap. People use it from the **Notetaker** tile in their launcher. It runs once per server, apart from the workspace. The full guide is [NOTETAKER.md](../NOTETAKER.md).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the Notetaker on one server of this stack and turn it on for one workspace, following docs/apps/notetaker.md and the details in docs/NOTETAKER.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on docs/apps/notetaker.md, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes a .env file or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me get our team ready to use the Notetaker. The server side is done.

First ask me for:
- our launcher's address;
- who should use the Notetaker;
- whether we meet on Zoom, Google Meet, Teams or several.

Then:
1. On the People page in the launcher, give the Notetaker to each person I named. Show me the changes and wait for my OK before saving.
2. In Booking, open each event type. If its Location is Cal Video or a phone call, tell me: those can't be recorded. Offer to change it to Google Meet or Zoom, and wait for my OK. Offer to add "This meeting is recorded." to each event type's description.
3. If we meet on Zoom: open Notetaker → Settings (the gear) and click Connect Zoom. Stop and let me sign in to Zoom and click Allow myself.
4. Tell me the two things every person must do on a Zoom call: join before sending the notetaker, and click Allow when Zoom asks to record.

Ask before anything that saves, sends or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **A Zoom app** in the company's own Zoom account, if the company meets on Zoom. The company makes it; the steps are in [OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#the-notetakers-zoom-app). Its client secret comes through the password manager.
- **A CRM API key**, for the contact picker. A CRM admin makes it in Twenty: **Settings → APIs & Webhooks → + Create API key**, named **Notetaker**.
- **An Anthropic API key**, for summaries. Without it, meetings still get a transcript.
- **The platforms the company meets on**, for `NOTETAKER_PLATFORMS` in the workspace's `.env`: `zoom`, `google_meet`, `teams`, comma-separated. Empty means all three.
- **The workspace's mail login** (`SMTP_*`), for recap emails ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)).

</details>

<details>
<summary><b>Server steps</b></summary>

Run these on your own computer. Each one runs over SSH on the server: `<server>` is its SSH name, `/opt/oss` the platform checkout and `/srv/workspaces/<workspace id>` the workspace folder. In the key steps, `pbpaste` reads your computer's clipboard and sends it to the script on the server. More detail: [NOTETAKER.md](../NOTETAKER.md#for-admins-setting-it-up).

1. **Address:** make `notetaker/.env` and set `NOTETAKER_HOST`, for example `notetaker.acme.example`:
   ```bash
   ssh <server> 'cd /opt/oss && cp -n notetaker/.env.example notetaker/.env && chmod 600 notetaker/.env'
   ```
   ```bash
   ssh <server> 'cd /opt/oss && sed -i "s/^NOTETAKER_HOST=.*/NOTETAKER_HOST=notetaker.acme.example/" notetaker/.env'
   ```
   The next step adds the DNS record (a CNAME to the server, DNS only) only if `CLOUDFLARE_API_TOKEN` is in `edge/.env` and can reach the address's zone. Otherwise, add that CNAME by hand.
2. **Start it.** It fills `notetaker/.env`, builds and starts Attendee with Whisper, gives the workspace its own project and key, registers the Booking webhook, adds the DNS record and updates the front door:
   ```bash
   ssh <server> 'cd /opt/oss && scripts/notetaker-sync.sh'
   ```
   Then restart the workspace's Caddy:
   ```bash
   ssh <server> 'cd /srv/workspaces/<workspace id> && docker compose up -d caddy'
   ```
3. **Zoom app**, if the company meets on Zoom. Copy the company's client secret, then:
   ```bash
   pbpaste | ssh <server> 'cd /opt/oss && scripts/notetaker-sync.sh --zoom-app <workspace id> <client id>'
   ```
4. **CRM key.** Copy the key, then:
   ```bash
   pbpaste | ssh <server> 'cd /opt/oss && scripts/notetaker-sync.sh --twenty-key <workspace id>'
   ```
   Then restart the workspace's Caddy again, as in step 2.
5. **Summaries.** Copy the Anthropic key, then:
   ```bash
   pbpaste | ssh <server> 'cd /opt/oss && scripts/notetaker-sync.sh --anthropic-key'
   ```
6. **Platforms:** set `NOTETAKER_PLATFORMS` in the workspace's `.env`, then run the sync from step 2 again.

For a Zoom app in the server's own Zoom account, used by workspaces without one, the secret goes in with `pbpaste | ssh <server> 'cd /opt/oss && scripts/notetaker-sync.sh --zoom-secret'` ([NOTETAKER.md](../NOTETAKER.md#2-the-zoom-app-marketplacezoomus)).

### Check it worked

- The **Notetaker** tile shows in the workspace's launcher for someone given the Notetaker in People.
- A test call: send the notetaker to a Google Meet call, admit it, talk for a minute, then stop it. The meeting appears in the grid. The transcript and summary follow, and the recap email arrives.
- `docker compose -f notetaker/compose.yaml logs gateway` follows each meeting: ended, transcribing, transcript ready, summary ready.

</details>

<details>
<summary><b>In the app</b></summary>

- **People:** tick **Notetaker** for whoever uses it. Booking meetings are recorded only for hosts who have it.
- **Zoom users:** each connects their own Zoom account once (Notetaker → Settings → **Connect Zoom**).
- **Booking:** give each event type a Google Meet or Zoom location, and say in its description that the meeting is recorded.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Say that the call is recorded.** Tell everyone on the call, and put "This meeting is recorded." in each booking type's description. Several US states require everyone's consent.
- **On Zoom, join first.** The notetaker comes in only while the person who sent it is in the meeting, and it waits up to 10 minutes. The host must click **Allow** when Zoom asks to record.
- **Until Zoom approves the app, host meetings from the company's Zoom account.** An unapproved app joins only meetings hosted in the account that owns it. Google Meet and Teams aren't affected. Submit the app for review if staff join meetings hosted by others ([NOTETAKER.md](../NOTETAKER.md#zoom-app-review-answers-for-the-form)).
- **Show only the platforms the company uses** (`NOTETAKER_PLATFORMS`). People then aren't offered a Zoom connection they don't need.
- **Book on Google Meet or Zoom.** Cal Video and phone calls can't be recorded.
- **Pick the client before sending.** Choosing them under **With** files the meeting on their CRM record and their company's, where the team can find it.
- **Check the summary before sending it to guests.** It's written by AI from the transcript, so check names and numbers. **Send to participants** shows it to you first.
- **Share as little as needed.** Sharing is off until someone turns it on. Prefer **only people I invite** and the shortest time that works.
- **Plan memory for calls at once.** Each bot uses up to 2 GB of RAM and 2 CPUs. Set `NOTETAKER_MAX_BOTS` in `notetaker/.env` (default 3) to what the server can hold, then run `scripts/notetaker-sync.sh` again.
- **Keep Attendee internal.** Attendee's licence forbids offering it as a service. Only the gateway is public; never publish Attendee's own ports or API ([NOTETAKER.md](../NOTETAKER.md#licence)).

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **The reason shows in red under the meeting**, with what to do. The common ones are in [NOTETAKER.md](../NOTETAKER.md#if-something-goes-wrong).
- **The contact search says the CRM link isn't set up:** store the CRM key (server step 4) and restart the workspace's Caddy.
- **No summary:** the Anthropic key isn't stored (server step 5). Then click **Try again** on the meeting page.
- **No recap email:** check spam for "Meeting recap". The workspace needs its mail login; run `scripts/notetaker-sync.sh` again after changing it.
- **Google Meet turns the notetaker away:** send it again. If it keeps happening, the host admits it from the lobby.

</details>
