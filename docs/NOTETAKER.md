# Notetaker

The notetaker records Zoom, Google Meet and Microsoft Teams calls. After each call it makes a transcript, a summary with action items and topic chapters, files them in the CRM and emails a recap, like Fathom. People use it from the **Notetaker** tile in their launcher.

- [For everyone: how to use it](#for-everyone-how-to-use-it)
- [For admins: setting it up](#for-admins-setting-it-up)
- [Zoom app review: answers for the form](#zoom-app-review-answers-for-the-form)
- [Running it](#running-it)

---

## For everyone: how to use it

**Notetaker** in the launcher opens **Meetings**: your meetings as a grid (thumbnail, length, type, who it was with), newest first, with a search box that looks through every transcript. **Team meetings** shows the meetings filed on a CRM contact, for everyone with CRM access. Setup is behind the gear (**Settings**). Your company's pages show only the platforms it uses.

### 1. Connect your Zoom account (once, Zoom only)

1. Open **Notetaker** in the launcher, then the gear (**Settings**).
2. Under **Zoom**, click **Connect Zoom**. Zoom opens in a new tab.
3. Sign in to Zoom with the account you host your meetings from, if it asks.
4. Zoom lists what the notetaker may do: see your name and email, and join meetings **on your behalf**. Click **Allow**.
5. The tab says **"Zoom is connected"**. Close it and go back to the launcher. Settings now shows **Connected**.

The notetaker can only join meetings that you are in. It can't join on its own, read your other meetings or change your Zoom account. To undo it, click **Disconnect Zoom**, or remove the app in Zoom (zoom.us → **Manage** → **Added Apps**).

Google Meet and Teams need no connection.

### 2. Record a meeting

1. **Join the meeting yourself first.** On Zoom, the notetaker can only come in while you are there. It waits up to 10 minutes for you.
2. On **Meetings**, click **+ Send notetaker** and paste the meeting's link.
3. If the meeting is with a client, type their name under **With** and pick them from the list. The meeting is then added as a note on their CRM record (and their company's), and shows under **Team meetings**. This step is optional.
4. Click **Send**. It arrives within a minute, named after the company (for example **Acme Notetaker**), and shows under **Now and coming up**.
5. **Zoom:** when Zoom asks whether the notetaker may record, click **Allow**. If you miss the prompt, open **Participants**, hover over the notetaker, then **More** → **Allow to record**.
   **Google Meet and Teams:** if it waits in the lobby, click **Admit**.
6. Tell the others on the call that it's being recorded. Several US states require everyone's consent.
7. The notetaker leaves when the meeting ends, or when you click **Stop**. A minute later the meeting appears in the grid. If it couldn't record, the reason is under it in red.

### 3. After the meeting

- **Transcript:** made on the workspace's server, usually a couple of minutes after the call plus about 40% of its length (a one-hour call takes about 25 minutes). Each line says who spoke.
- **Summary:** then Claude writes the meeting's purpose, key takeaways, topics, and action items with who agreed to them, each with the moment it was said. It also gives the meeting a title and a type (by default Discovery, Sales demo, Onboarding, Customer check-in or Internal; set your own list in `NOTETAKER_MEETING_TYPES` in `notetaker/.env`, comma separated, and run `scripts/notetaker-sync.sh`). Only the transcript's text goes to Anthropic, never the recording.
- **Email:** you get the recap by email; each time in it opens the recording at that moment.
- **CRM:** if the meeting has a contact (or is a booking), the summary, action items (as a checklist) and topics go into the note on their record, each with a link to its moment.
- **Open** the meeting from the grid (or the link in the email or CRM note):
  - the video stays at the top while you read;
  - **Summary:** every line (purpose, takeaways, topics, next steps) plays its moment when clicked;
  - **Action items** on the right, each with its time and owner;
  - **Transcript:** follows the video, every line clickable, with search;
  - **Download** for the video file;
  - **Delete** (only for the person who sent the notetaker): deletes the recording, transcript and summary for good, for everyone. Its CRM note is deleted too unless you untick that.
- **Send to participants:** emails the recap to the meeting's guests. You see it first:
  - the recipients: the booking's guests and the CRM contact are filled in, and you add anyone else (Zoom and Meet don't share participants' email addresses);
  - the subject and text, which you can edit. The summary is written by AI, so check names and numbers.
  - Each person gets their own email from "*your name* via *company*", and replies come to you.
  - **Include a link to the recording** (ticked unless you unticked it last time): the email gets the meeting's share link (below). If sharing is off, this turns on a link for only the people you send it to, for 30 days; they open it with a code sent to their email. If the link is invite-only, they're added to it.
- **Share** (only for the person who sent the notetaker): lets people outside the workspace watch this one meeting. Nothing is shared until you turn it on (here, or by sending the recap with the link).
  - Choose **anyone with the link**, or **only people I invite**: they type their email on the link's page and get a 6-digit code by email (10 minutes).
  - Choose how long the link works: 7, 30 (default) or 90 days. Changing these keeps the same link.
  - The link opens a page with the video, summary and transcript only: no download, nothing else in the workspace, nothing they can change.
  - **Opened by** shows when it was opened, and by which invited address.
  - **Turn off sharing** stops the link at once, also for someone watching. Turning it on again makes a new link. Deleting the meeting ends it too.
- **Hide from team** (only for the person who sent the notetaker): keeps the meeting to yourself. Colleagues can't open it, and it leaves **Team meetings**, their searches, the customer's history before a call and what they can ask Claude about. Workspace admins still see it. Its CRM note is taken off the record unless you untick that. The meeting is marked **Hidden from the team** for you; **Show to team** undoes it and files the CRM note again. Share links you turned on keep working.

- **In Claude** (with the Claude assistant, [ASSISTANT.md](ASSISTANT.md)): ask about your meetings, for example "what did Globex say about pricing?" or "what are the action items from yesterday's demo?". Claude sees the same meetings you do on the Notetaker page: their summaries, and the transcript when it needs it. It can also send the notetaker into a meeting from its link, after you say yes. What it reads goes into your Claude chat.

The summary can be wrong where the transcript misheard someone. Check anything important against the recording.

### Booking meetings are recorded automatically

When someone books a meeting with you in **Booking** (Cal.com), the notetaker joins it a minute before it starts. You don't need to do anything.

- **Your event types need a Google Meet (or Zoom) location.** In Booking, go to **Event types**, open each one, and under **Location** choose Google Meet. Cal Video and phone calls can't be recorded.
- **When the meeting ends,** the recording is filed on the guest's CRM record and their company's. A guest who isn't in the CRM yet is added as a new person. Colleagues invited to the same booking are left out. A meeting that wasn't recorded (nobody admitted the notetaker, say) files nothing.
- **Moved or cancelled bookings:** the notetaker follows the new time, or doesn't come.
- **To skip one meeting,** click **Skip** next to it under **Now and coming up**. **To stop it altogether,** untick **Record my Booking meetings** in Settings.
- **Zoom bookings** need your Zoom account connected (step 1), and on Zoom you still click **Allow** when it asks to record.
- **Say it's recorded:** add "This meeting is recorded." to each event type's description.

If a booking couldn't be recorded (a Cal Video location, say), the reason appears in red in Settings.

### If something goes wrong

When a meeting couldn't be recorded, the reason is shown in red under it, with what to do.

| What you see | What to do |
|---|---|
| "This meeting is hosted outside your company's Zoom account" | If your Zoom app isn't approved and published yet, host the meeting from your company Zoom account. (Zoom's code 63.) |
| "The meeting never started: it was waiting for its host" | Start the meeting, or ask the host to, then send it again. |
| "You weren't in the Zoom meeting" | Join with the Zoom account you connected first, then send it again. |
| "Connect your Zoom account first" | Do step 1 (Settings → Connect Zoom), then send it again. |
| The notetaker never appears in Zoom | Join with the **same Zoom account you connected**, and stay in the meeting. |
| "Recording was not allowed" | The host declined Zoom's prompt. Send it again and click **Allow**. |
| Google Meet "can't join this video call" | Google sometimes turns guests away. Send it again. If it keeps happening, ask the host to admit it. |
| The client isn't in the search | Add them in the CRM first (People or Companies), or send without a contact. |
| A Zoom meeting hosted by someone outside the company | Works only once your Zoom app is approved (below). Until then, use it for meetings you host. |
| "Making the transcript…" for a long time | A long meeting takes a while; two at once take twice as long. If it still says so after a few hours, it gives up and you get the recording without a transcript. |
| "The summary couldn't be written" | Click **Try again** on the meeting page. |
| No email | Check spam for "Meeting recap". The workspace needs its mail login (SMTP_*), see below. |

### Phone calls

Calls made and taken with the launcher's **Phone** ([apps/phone.md](apps/phone.md)) go through the same steps as meetings:

- **Transcript:** each side of the call is transcribed on its own, so every line says who spoke: the seller by name, the customer by their CRM name or number.
- **Summary:** as for a meeting, with call types (by default Cold call, Follow-up, Discovery, Demo, Customer check-in, Support or Voicemail; set your own in `NOTETAKER_CALL_TYPES` in `notetaker/.env`).
- **CRM note:** on the person the seller clicked, or the CRM person whose main phone is that number, and their company. Calls that weren't answered get a one-line note. A voicemail or missed call also gets a **Call back** task for the seller.
- **Coaching:** answered calls of two minutes or more (`PHONE_COACH_MIN_S`) get a scorecard against the playbook (Conversations → Playbook), shown beside the transcript on the call's page: how the call ended, a score out of 10, each part of the call out of 5 (each opens to its comment and moment), what went well and what to try next time with what could have been said, and talk share against a target (`PHONE_TALK_TARGET`, default 45%). Only the seller and Phone admins see it; it's never in the CRM or an email.
- **Where it got to:** after each answered call, Claude notes how far through the Guide it went, how it ended (call back, meeting booked, not interested…) and the customer's answers to the playbook's questions. The next call to the same CRM person or number shows these in the Guide, and its scorecard takes them into account.
- **Open** a call from the **Phone** tile (or the link in the CRM note): the recording (sound only), the summary, the transcript and the **Coaching** tab. **Call back** dials the number. **Delete** removes the recording, transcript, summary and scorecard, and the CRM note unless you untick it.
- **Hide from team:** as for a meeting. Colleagues no longer see the call, and it isn't counted in the customer's history on their next call. Phone admins still see it, with its scorecard.
- **Kept:** each call's recording stays on the server's storage (the call server's `phone_recordings` volume) for `PHONE_KEEP_RECORDINGS_DAYS` (default 365), then is removed; its transcript, summary and scorecard stay until someone deletes the call. Each side's separate recording is removed once the transcript is made. Only the transcript's text goes to Anthropic.

---

## For admins: setting it up

Done once per server. Run the commands below on your own computer: each one runs over ssh on the server. `<server>` is your ssh name for it, `<platform checkout>` is the platform's folder there (`/opt/oss` by default; run `git pull` in it first), and `<workspace folder>` is a workspace's folder (`/srv/workspaces/<workspace id>`).

### Before you start: the address

1. Make the notetaker's settings file from the example:

   ```bash
   ssh <server> 'cd <platform checkout> && cp -n notetaker/.env.example notetaker/.env && chmod 600 notetaker/.env'
   ```

2. Set `NOTETAKER_HOST` to the notetaker's public address, for example `notetaker.acme.example`. The example file's `notetaker.example.com` is only a placeholder:

   ```bash
   ssh <server> 'cd <platform checkout> && sed -i "s/^NOTETAKER_HOST=.*/NOTETAKER_HOST=notetaker.acme.example/" notetaker/.env'
   ```

   The sync adds its DNS record (a CNAME to the server, DNS only) when the domain above it (`acme.example` here) is a Cloudflare zone that the front door's `CLOUDFLARE_API_TOKEN` can reach. Otherwise, add that CNAME yourself.

### 1. Start it

```bash
ssh <server> 'cd <platform checkout> && scripts/notetaker-sync.sh'
```

The script:
- fills `notetaker/.env` with fresh secrets;
- checks out Attendee at `ATTENDEE_REF`, applies the patches in `notetaker/attendee-patches/` (sharper video, Meet join retries, gap-free Zoom audio), builds it (about 5 minutes the first time) and starts it, with Whisper;
- gives the workspace its own Attendee project and key (with after-meeting transcription on), and writes `NOTETAKER_HOST` and `NOTETAKER_KEY` into the workspace's `.env`; copies the workspace's mail login for recap emails;
- if the workspace has Booking, adds one Cal.com webhook (an instance-wide "platform" webhook named `notetaker`) that sends every booking, signed with the workspace's own secret (`NOTETAKER_CALCOM_SECRET`), to the gateway;
- adds the DNS record (see "Before you start");
- updates the front door.

Then restart the workspace's Caddy once, so it reads its key. The **Notetaker** tile appears in the workspace's launcher.

```bash
ssh <server> 'cd <workspace folder> && docker compose up -d caddy'
```

**Check it worked:**

1. List the notetaker's containers. Each should be `running` (or `healthy`); `gateway-init` and `whisper-model` run once and exit.

   ```bash
   ssh <server> 'cd <platform checkout> && docker compose -f notetaker/compose.yaml ps'
   ```

2. Open `https://<NOTETAKER_HOST>` (for example `https://notetaker.acme.example`) in a browser. It should answer over HTTPS.
3. Open a workspace's launcher as an admin. The **Notetaker** tile is there.

### 2. The Zoom app (marketplace.zoom.us)

Only for a company that meets on Zoom. One app per company, made in the company's own Zoom account: steps for the company and the command to store it are in [docs/OWN-ACCOUNTS.md](OWN-ACCOUNTS.md#the-notetakers-zoom-app). Everyone in that workspace connects to it; it is not one app per person. Storing it runs the sync again.

```bash
pbpaste | ssh <server> 'cd <platform checkout> && scripts/notetaker-sync.sh --zoom-app <workspace id> <client id>'
```

The server can also have an app of its own, which workspaces without one use. It's made the same way, in the server admin's own Zoom account:

1. **Develop → Build App → General App.**
2. **Basic Information:**
   - **OAuth redirect URL:** `https://<NOTETAKER_HOST>/zoom/callback` (for example `https://notetaker.acme.example/zoom/callback`)
   - Add the same address to the **OAuth allow list**.
3. **Features → Embed → Meeting SDK:** on.
   - **"Are you developing a meeting bot or AI notetaker use case?"** on. Zoom then requires the OBF token, which the notetaker uses.
   - "Request anonymous join exception": off.
   - "Use device OAuth": off.
4. **Scopes:** `user:read:user` and `user:read:token`.
5. Set the **Client ID** as `ZOOM_CLIENT_ID` in `notetaker/.env`. It isn't secret:
   ```bash
   ssh <server> 'cd <platform checkout> && sed -i "s/^ZOOM_CLIENT_ID=.*/ZOOM_CLIENT_ID=<client id>/" notetaker/.env'
   ```
6. Copy the **Client Secret** to the clipboard and store it. It never goes through chat. Storing it runs the sync again:
   ```bash
   pbpaste | ssh <server> 'cd <platform checkout> && scripts/notetaker-sync.sh --zoom-secret'
   ```

If a Zoom app isn't approved yet (see the review answers below), only people **in the Zoom account that owns the app** can connect, and the bot joins only that account's meetings. Google Meet and Teams aren't affected. The sync prints which Zoom app the workspace uses. Switching a workspace to another app disconnects its people's Zoom; each connects again once.

### 3. Connect the workspace's CRM (for the contact picker)

In the workspace's CRM:
1. Go to **Settings → APIs & Webhooks → + Create API key**.
2. Name it **Notetaker**, with no expiry or the longest allowed.
3. Copy the key, then run:

```bash
pbpaste | ssh <server> 'cd <platform checkout> && scripts/notetaker-sync.sh --twenty-key <workspace id>'
```

```bash
ssh <server> 'cd <workspace folder> && docker compose up -d caddy'
```

Without a key, people can still record meetings, but the contact search says the CRM link isn't set up.

### 4. Summaries (Claude)

Create an API key in the Anthropic Console (the company's account), copy it, then:

```bash
pbpaste | ssh <server> 'cd <platform checkout> && scripts/notetaker-sync.sh --anthropic-key'
```

It's stored in `notetaker/gateway.env` (only the gateway reads it; Attendee and the bots never see it). Without it, meetings still get a transcript, but no summary. The model is `NOTETAKER_SUMMARY_MODEL` in `notetaker/.env` (default `claude-opus-5-5`). Each meeting is one request: about 15,000 input tokens per hour of meeting, so a few cents each.

### Transcripts (Whisper)

Nothing to set up: `notetaker-sync.sh` builds `whisper` (whisper.cpp on the CPU, `notetaker/whisper/`), and `whisper-model` downloads its model (`WHISPER_CPP_MODEL`, default `small-q5_1`, 190 MB) from Hugging Face the first time, checked against its checksum. After a meeting, Attendee sends each speaker's saved audio to the gateway's internal port, which passes it to Whisper one clip at a time. Whisper sits on its own network with the gateway and has no internet access. `NOTETAKER_LANGUAGE` (default `en`) is the meetings' language; leave it empty to let Whisper guess for each clip. For fewer mistakes at about four times the time, set `WHISPER_CPP_MODEL=large-v3-turbo-q5_0` in `notetaker/.env` and run the sync again.

### Recap emails

The gateway sends with the workspace's own SMTP login (`SMTP_*` in the workspace's `.env`, set by `scripts/set-smtp.sh`). `notetaker-sync.sh` copies it into `notetaker/workspaces.json`; run the sync again after changing it.

### Booking (automatic recording)

Nothing to set up beyond the sync: it registers the webhook in the workspace if it has Booking. Bookings are joined only for hosts who have **Notetaker** on the People page; the launcher tells the gateway who has it each time someone opens it. People switch it off for themselves in Notetaker → Settings.

### Which platforms the company uses

Set `NOTETAKER_PLATFORMS` in the workspace's `.env` to the platforms that company meets on: `zoom`, `google_meet`, `teams`, comma-separated (empty means all three). The Notetaker pages then show only those. Without `zoom` there's no Zoom section in Settings, and links for other platforms are refused. Run `scripts/notetaker-sync.sh` after changing it.

For example, a company that meets only on Google Meet sets `NOTETAKER_PLATFORMS=google_meet`; one on Zoom and Meet sets `zoom,google_meet`.

### Who can use it

- **People with Notetaker ticked on the People page** (Authentik group `app-notetaker` or `app-notetaker-admin`), and the workspace's admins, in a workspace that has `NOTETAKER_HOST` and `NOTETAKER_KEY` set. Nobody else sees the tile, and the gateway refuses them.
- **The contact picker:** only people with CRM access (`app-crm`, `app-crm-admin` or `admins`), the same rule as the CRM itself.
- **A recording filed on a contact:** anyone in the workspace with CRM access can download it. Other recordings: only the person who sent the notetaker.
- **A hidden meeting or call** (Hide from team): only the person who recorded it, plus workspace admins for meetings and Phone admins (and workspace admins) for calls.
- **People outside the workspace:** only through a share link the person who sent the notetaker turned on for that meeting. The workspace's Caddy lets `/notetaker-share.html` and `/notetaker-share/*` through without sign-in; the gateway checks the link.

### Licence

Attendee is under the **Elastic License 2.0** (ELv2), which forbids offering Attendee itself to others as a hosted or managed service. People use the notetaker's pages, and only the gateway talks to Attendee. Keep it that way:

- **Attendee stays internal.** Its API, admin, database and storage listen only on the server (`127.0.0.1` ports, Compose networks); the front door serves the gateway alone at `NOTETAKER_HOST`. Never publish Attendee's own ports or give anyone its API key.
- **Its notices stay.** Keep Attendee's licence and copyright notices, and don't change code that enforces licence limits. `notetaker/attendee-patches/` touches neither.
- **No bot API for others.** Don't offer Attendee's API, or a thin wrapper of it, as a service.

Attendee is pinned to a commit (`ATTENDEE_REF`), so a licence change in a later release only applies once you move to it: read the new licence first (`check-advisories.py` reports licence changes).

---

## Zoom app review: answers for the form

Needed before the bot can join Zoom meetings hosted by **other** Zoom accounts. Attendee's guide: [zoom_app_review.md](https://github.com/attendee-labs/attendee/blob/main/docs/zoom_app_review.md). Submit from the app's page in the Zoom Marketplace. No public listing is needed, only approval. The answers are written in the company's voice; fill in the `<…>` parts.

- **App name:** Acme Notetaker (or the company's name).
- **Short description:** Records meetings for our own staff, with the host's permission, makes a transcript and an AI summary with action items and chapters, and files them on the right client record in our CRM.
- **How the app uses the Meeting SDK:** Our notetaker joins a meeting as a visible participant named "<Company> Notetaker", **only** when a staff member who authorized the app sends it and is in the meeting (OBF token): from the Notetaker page, from a booking, or by asking the company's Claude assistant, which sends it only after that staff member says yes in the chat. It asks the host for permission to record, through Zoom's own prompt, and only then receives the meeting's raw audio and video (each speaker's audio separately, and the active speaker's or shared screen's video), which it saves as a recording. Nothing is recorded or transcribed before the host clicks Allow. It never joins on its own, never starts meetings, and never sends audio or video into a meeting.
- **Scopes and why:**
  - `user:read:user`: identify which staff member connected, so the bot can join on their behalf.
  - `user:read:token`: request the on-behalf-of (OBF) token Zoom requires for Meeting SDK bots.
  - No other Zoom APIs are used. Transcripts and summaries come from our own recording, not from Zoom's cloud recording or Zoom's transcripts, so they need no further scope. Neither does the video resolution: the bot asks the Meeting SDK's raw-data renderer for 1080p video (720p if Zoom refuses) under the same recording permission.
- **Data storage:** Recordings and transcripts are stored on our own server in <country> and are reachable by signed-in staff of the same company. A staff member can share one meeting's recording, summary and transcript with its participants through a link that is off by default, expires within 90 days, can be limited to invited email addresses (one-time code by email) and can be turned off at any time. Transcripts are made on that server (open-source Whisper); audio and video never leave it. To write the summary, only the transcript's text is sent to Anthropic's Claude API (United States), which doesn't train on it. Staff who use the company's Claude assistant (Claude with our own connector, signed in with their work account, on our Claude <Team or Enterprise> plan) can also ask Claude about a meeting they can already open; Claude then reads that meeting's summary and, when it needs it, its transcript text into that staff member's Claude conversation, which is kept in their Claude account until it is deleted (<the plan's retention setting>). Audio and video never go to Claude. Recap emails go through our own mail provider (<provider, region>). Nothing is sold. Encrypted backups (encrypted on our server) are kept with <backup storage provider, region>. People can disconnect at any time from the Notetaker page (which deletes the stored Zoom tokens), or by removing the app in Zoom (Zoom then revokes them).
- **AI use** (the Marketplace's AI questions):
  - **What:** after the meeting, speech recognition turns the recording's audio into a transcript, then a large language model writes a summary, action items with owners, and topic chapters. Staff see them on the meeting page and in their CRM note.
  - **Models:** speech recognition by open-source Whisper (OpenAI's `small` model, through whisper.cpp) on our own server in <country>; the audio never leaves it. Summaries by Anthropic's Claude (`claude-opus-5-5`) through the Anthropic API, processing in the United States (`inference_geo: "us"`). Only the transcript text is sent, with speakers' display names; never audio, video, or email addresses.
  - **Questions in Claude:** staff can also ask the company's Claude assistant about their meetings ("what are the action items from the Globex call?"). It sees only the meetings that staff member can open on the Notetaker page, and reads their summary and transcript text, with speakers' display names, into that person's Claude conversation (Anthropic, <processing region>). Nothing is read until a staff member asks.
  - **Training:** no Zoom data, recording or transcript is used to train any model, by us or by Anthropic. Anthropic's commercial terms forbid training on API data (it deletes inputs and outputs within 30 days) and on our Claude <Team or Enterprise> plan's conversations.
  - **People stay in charge:** the summary is labelled as written by AI. Claude's answers about a meeting appear only to the staff member who asked. It is emailed only to the staff member who sent the notetaker. Participants get a recap only when that person reviews it, can edit it, and clicks Send, and can watch the recording only if that person shares it (a share link, or the link included when sending the recap).
  - **Consent:** recording, and so transcription, starts only after the host allows it in Zoom's own prompt. The bot is a visible, named participant.
- **Technology:** Python (Django, Celery) and Node.js on Docker, Postgres, S3-compatible storage on the same server, whisper.cpp (open-source Whisper) for transcripts, Anthropic's API for summaries, and our own MCP connector for the company's Claude assistant (signed in through the same identity provider; every call is logged). Sign-in: our own identity provider (Authentik).
- **Test account:** give Zoom a staff test account in the workspace and a Zoom test user that has authorized the app.

---

## Running it

| | |
|---|---|
| Containers | `docker compose -f notetaker/compose.yaml ps` (project `notetaker`) |
| Logs | `docker compose -f notetaker/compose.yaml logs -f gateway launcher worker` |
| A bot's own log | `docker ps --filter label=attendee.type=ephemeral-bot`, then `docker logs <name>` (removed when the bot ends) |
| Admin dashboard | `ssh -L 58000:127.0.0.1:58000 <server>`, then http://localhost:58000 (create an account the first time) |
| Bots at once | `NOTETAKER_MAX_BOTS` in `notetaker/.env` (default 3; each up to 2 GB RAM, 2 CPUs: `NOTETAKER_BOT_CPU_QUOTA`) |
| Video quality | `NOTETAKER_ZOOM_RESOLUTION` (1080p, falls back to 720p), `NOTETAKER_X264_PRESET` (Zoom) / `NOTETAKER_MEET_X264_PRESET` (Meet, Teams) / `NOTETAKER_X264_QUALITY` / `_MAX_KBPS` / `_THREADS` (Zoom encoder threads, default 2), `NOTETAKER_MEET_FRAME_QUEUE`, `NOTETAKER_MEET_AUDIO_BUFFER_MS` (Meet sound buffer, default 250) in `notetaker/.env` (from the patches; no rebuild needed, they reach new bots after `docker compose -f notetaker/compose.yaml up -d launcher`) |
| Update Attendee | change `ATTENDEE_REF` to a newer commit, then run `scripts/notetaker-sync.sh`. It stops if a patch in `notetaker/attendee-patches/` no longer applies: update the patch first |
| A meeting's progress | `docker compose -f notetaker/compose.yaml logs gateway \| grep <bot id>` (ended, transcribing, transcript ready, summary ready, filed note, recap sent) |
| Transcription | `docker compose -f notetaker/compose.yaml logs whisper` (and `whisper-model` for the model download); the gateway logs each clip (`transcribed … KB in … s`) |
| Thumbnails | `frames` (Attendee's image, `notetaker/frames/frames.py`) grabs one frame and the length of each recording for the grid, stored in `notetaker_gateway` (`/data/thumbs/`) |
| Recordings | Docker volume `notetaker_recordings`; transcripts and summaries in `notetaker_gateway` (`/data/meetings/<bot id>.json`). Both, and Attendee's database, are in the nightly backup (`scripts/backup.sh`). |
| Lists and search | Every meeting and call in `notetaker_gateway` (`/data/conversations.db`, SQLite, with a full-text index of the transcripts); `state.json` keeps each person's newest 200. The backup takes a consistent copy first (`conversations.snapshot.db`); to restore, put that copy back as `conversations.db` with the gateway stopped. |
