# Phone (Asterisk)

Calls to and from customers' phones, from the launcher. A seller clicks a phone number in the CRM, or dials from the phone button in the launcher (in an app's header, beside Reload, and on the home page); the call goes out from the seller's own number. A seller can have numbers in more than one country or region: each call shows the one in the country (or region) it goes to. Customers who call those numbers back ring the seller's open launchers, or leave a voicemail.

Every call is recorded after a short notice, transcribed on the server, summed up and filed as a note on the customer in the CRM. Answered calls of two minutes or more also get a private **coaching scorecard** against the team's playbook. During a call, the panel's **Guide** shows that playbook as a call flow, questions, objection answers and the close, and picks up where the last call to the same customer left off. Voicemails and missed calls become a **Call back** task in the CRM.

It runs once per server, next to the Notetaker, whose gateway transcribes and files the calls: set up the [Notetaker](notetaker.md) first. More detail on the recordings, transcripts and summaries: [NOTETAKER.md](../NOTETAKER.md#phone-calls).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the Phone on one server of this stack and turn it on for one workspace, following docs/apps/phone.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Check that the Notetaker is already running on that server (docs/apps/notetaker.md); if not, stop and tell me. Then ask for each value under "What you need first" on docs/apps/phone.md, one at a time, except passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes a .env file, the firewall, or restarts a service. Passwords never go on a command line or into this chat: for each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it; then clear my clipboard with pbcopy < /dev/null.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me get our team ready to use the Phone. The server side is done.

First ask me for our launcher's address and who should use the Phone.

Then:
1. On the People page in the launcher, give the Phone to each person I named, and Phone admin to whoever coaches the team. Show me the changes and wait for my OK before saving.
2. Open the Phone tile (Conversations → Playbook). Show me the coaching playbook and help me write ours: what a good call does, in order (opening, questions to ask, how we answer common objections, the next step we aim for). Wait for my OK before saving.
3. Tell everyone with the Phone: allow the microphone the first time they call, and keep the launcher open to take calls.

Ask before anything that saves, sends or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **The Notetaker** running on the server, with the workspace's CRM key and an Anthropic key ([notetaker.md](notetaker.md)): it transcribes, sums up, coaches and files the calls.
- **A SIP carrier account** in the company's name that offers TLS and encrypted audio (SRTP) and lets each line register on its own. For each seller: a **carrier login** (a sub-account) with encryption turned on, its **password**, and **one or more phone numbers**, each routed to that seller's login and placed on the same carrier server the lines register with. Set each login's outgoing caller ID to "as sent by the phone system". Turn on the carrier's outgoing name (CNAM) and any emergency-address registration it requires for each number.
- **The carrier's server name** for encrypted lines; some carriers list a separate one for TLS (`tls.carrier.example`).
- **An address for the phone's websocket**, for example `phone.acme.example`: a CNAME to the server.
- **The recording notice and voicemail greeting**, if the defaults don't suit (`PHONE_NOTICE`, `PHONE_VOICEMAIL`).

</details>

<details>
<summary><b>Server steps</b></summary>

Run these on your own computer. Each one runs over SSH on the server: `<server>` is its SSH name, `/opt/oss` the platform checkout and `/srv/workspaces/<workspace id>` the workspace folder.

1. **Address:** make `phone/.env` and set `PHONE_HOST`:
   ```bash
   ssh <server> 'cd /opt/oss && cp -n phone/.env.example phone/.env && chmod 600 phone/.env'
   ```
   ```bash
   ssh <server> 'cd /opt/oss && sed -i "s/^PHONE_HOST=.*/PHONE_HOST=phone.acme.example/" phone/.env'
   ```
   The sync in step 4 adds the DNS record (a CNAME to the server, DNS only) if `CLOUDFLARE_API_TOKEN` in `edge/.env` can reach the name's zone; otherwise add it yourself.
2. **The workspace's lines.** In `/srv/workspaces/<workspace id>/.env`, set the carrier's server and one line per seller: the seller's email, their carrier login, then their numbers in international format (`+`, the country code, the number), the main one first:
   ```text
   PHONE_CARRIER_SERVER=sip.carrier.example
   PHONE_LINE_1=pat@acme.example acme-pat +12125550100 +442079460000
   PHONE_LINE_2=sam@acme.example acme-sam +12125550101
   ```
   Sellers can call the countries their numbers are in. To allow more, list their country codes: `PHONE_DIAL_CODES=33 49`; those calls show the seller's main number. If the carrier wants something before the country code (`+`, `00` or `011`), set `PHONE_CARRIER_PREFIX` to it.
3. **Each line's carrier password.** Copy it, then (with the line's number):
   ```bash
   pbpaste | ssh <server> 'cd /opt/oss && scripts/phone-sync.sh --line-secret <workspace id> 1'
   ```
   That also runs the sync below. Repeat for each line; a line without its password is skipped until it has one.
4. **Start it.** Builds the call server (about 10 minutes the first time), writes its config, speaks the notice and greeting, and updates the front door:
   ```bash
   ssh <server> 'cd /opt/oss && scripts/phone-sync.sh'
   ```
   It prints each line's registration and the firewall lines to add once: the call audio ports (UDP) open to all, the TLS port only to the carrier's servers, and the websocket's private port for the front door.
5. **Restart the workspace's Caddy and the launcher's helper**, so the Phone tile and the CRM's click-to-call turn on:
   ```bash
   ssh <server> 'cd /srv/workspaces/<workspace id> && docker compose up -d caddy launcher-photos'
   ```

Run `scripts/phone-sync.sh` again after changing any `PHONE_*` setting.

### Check it worked

- `docker compose -f phone/compose.yaml exec asterisk asterisk -rx 'pjsip show registrations'` shows each line **Registered**.
- A seller with the Phone sees the phone button beside Reload in an app's header, and on the home page. Dial `*43`: the echo test plays back what they say.
- A test call to your own mobile: it shows the right number, the notice plays when you answer, and both sides hear each other. A few minutes after hanging up, the call is under **Phone** with its transcript and summary, and on the CRM person if your mobile is on one.
- Call the seller's number from your mobile with the launcher closed: you get the voicemail greeting, and a **Call back** task appears in the CRM.

</details>

<details>
<summary><b>In the app</b></summary>

- **People:** tick **Phone** for each seller with a line; **Phone admin** for whoever coaches. Admins see every call and scorecard and set the playbook.
- **Conversations** (the Phone and Notetaker tiles): Meetings, Calls and Playbook tabs. Calls is a table to review calls: search names, numbers and what was said; views (Answered, Missed, Voicemail, Scored); a filter under each column; sort by any column; pages with a page-number box. Mine or Team (Phone admins see every call; others, calls filed on a CRM contact that the seller hasn't hidden with **Hide from team** on the call's page).
- **Phone tile → Conversations → Playbook:** write what a good call does for this team, with a part for each kind of call you make: first calls to a prospect, follow-ups once a meeting is booked or held, and calls to existing customers. Answered calls of two minutes or more are scored against it, and the Guide is made from it a minute or two after saving.
- **Guide (in the phone panel):** the playbook during a call. It opens on the part for where the customer is, shows **Last time** (what the last conversation covered, when they asked to be called back, attempts since), starts after the step the last conversation reached, and ticks the questions they already answered. **Guide** in the panel's header shows or hides it.
- **Each seller:** allow the microphone the first time; keep the launcher open (installed as an app, or a pinned tab) to take calls.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Keep the notice on.** Some places require everyone's consent to record; the notice plays to the customer on every call. `PHONE_NOTICE=off` in the workspace's `.env` (then `scripts/phone-sync.sh`) plays none; telling customers about recording is then up to the sellers.
- **Click numbers in the CRM rather than typing them.** The call is then filed on that person even if the number isn't their main one.
- **Calling someone again is scored from where it picked up.** Steps and questions covered on earlier calls aren't marked down.
- **Coach from the scorecard, not instead of listening.** It's written by AI from the transcript. Its tips link to the moment they're about; listen there.
- **Scorecards are private.** Only the seller and Phone admins see them; the CRM note has the summary only.
- **Only the countries you list can be called.** A seller can call the countries of their own numbers and `PHONE_DIAL_CODES`; premium-rate prefixes and the others in `phone/regions.txt` are refused, so a lost login can't run up a bill. Regions inside a country code (for example the countries that share +1) are in the same file.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **The Phone button shows offline:** the line isn't signed in. Check the browser can reach `wss://<PHONE_HOST>/ws`, and that the call server is running. A seller without a line in `.env` gets no button at all.
- **Calls connect but there's no sound:** the call audio ports (UDP) aren't open in the firewall, or the network blocks UDP.
- **A line shows Rejected in `pjsip show registrations`:** its carrier password is wrong (store it again, step 3), or the carrier doesn't allow TLS for that login.
- **The customer sees the wrong number:** set the carrier login's outgoing caller ID to "as sent by the phone system", so the call server's choice of number is used.
- **No transcript:** Whisper (the Notetaker's) wasn't running; click **Try again** on the call page.

</details>
