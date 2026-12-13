# Booking (Cal.com)

Public booking pages, from cal.diy, the MIT-licensed community build of Cal.com. Replaces Calendly and Acuity. Lives at `book.<DOMAIN>`, or `book.<company domain>` with `--company-domain` (a `scripts/new-workspace.sh` option, see [INSTALL.md](../INSTALL.md)). Profile `booking`.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Booking for one workspace of this stack, following docs/apps/booking.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done, check the "Check it worked" list on the page. Then list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app (first run, Google Calendar, and Google Meet and Zoom), best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me set up our booking app (Cal.com). It's already installed.

First ask me for:
- the booking app's address (for example book.acme.example);
- my work email, and the username I want in my booking links (for example alex);
- whether we use Google Workspace, and if so, our Google OAuth client ID, secret and redirect URI if we have them yet (I'll paste them myself; just tell me if I have them);
- whether we meet on Google Meet, Zoom or both, and whether our Zoom app's client ID and secret are ready.

Then:
1. Sign up: open the booking address + /signup, choose "Continue with Email", and fill in my username and email. Let me type the password myself: it must be at least 15 characters, with upper and lower case and a number. Let me tick the privacy-policy box myself. At "Select plan", choose "For personal use" (the prices shown are for Cal.com's hosted service; ours has no billing). Fill in my name at "Add your details", and click "Skip for now" at "Connect your calendar".
2. Admin access: open Settings. If there's no Admin section yet, stop and tell me: admin rights arrive from the People page within a few minutes. When it's there, go to Settings → Security and turn on two-factor authentication. Let me type my password, add the account to my authenticator app, enter the 6-digit code and save the backup codes myself. If I'm not signed out afterwards, sign out and back in. Check that Settings → Admin opens.
3. Google Calendar, if we use Google Workspace and I have the keys: Settings → Admin → Apps → Calendar → Google Calendar, switch it on. In the box that opens, let me paste client_id, client_secret and redirect_uris myself, then click Save. If I don't have the keys yet, skip steps 3, 4 and 6 and list them as left to do.
4. Google Meet, if we use it (needs step 3): Settings → Admin → Apps → Conferencing → Google Meet, switch it on. In the box that opens, let me paste the same client ID, secret and redirect URI as for Google Calendar, then click Save.
5. Zoom, if we use it and the keys are ready: Settings → Admin → Apps → Conferencing → Zoom, switch it on and let me paste the client ID and secret myself. If they aren't ready, skip it and list it as left to do.
6. Open the booking address + /apps/google-calendar in a normal browser tab of its own, not inside our workspace's app window, and click Install. Let me choose my Google account and approve access myself. Do the same for Google Meet if we use it. Then in Settings → My account → Calendars, choose which calendars are checked for conflicts and which one gets new bookings.
7. Zoom, if it was switched on in step 5: open the booking address + /apps/zoom in a normal browser tab of its own and click Install. Let me sign in to Zoom and approve access myself.
8. Open the "30 min meeting" event type that sign-up made, set its Location to the video app I picked, save, and show me its public link.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Host:** `BOOK_HOST`. The default, `book.<DOMAIN>`, needs nothing else. With `--company-domain` it's `book.<company domain>`, and the company adds its CNAME to `server.<base>` from the workspace's Next list ([INSTALL.md](../INSTALL.md), Server steps, step 8).
- **Mail sending** set up for the workspace ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)): sign-up and booking emails need it.
- **For Google Calendar or Meet:** someone in the company's Google Workspace who can make a Google Cloud project ([Google Calendar](#google-calendar)).
- **For Zoom:** a Zoom admin in the company's own Zoom account ([Google Meet and Zoom](#google-meet-and-zoom)).
- **Only if Zoom must review the Booking Zoom app** (Server steps, step 3):
  - the notetaker running for this workspace, with `NOTETAKER_HOST` set ([notetaker.md](notetaker.md)); it serves the app's public pages;
  - for those pages: the company's legal name, its support and privacy email addresses and phone number, the address of its own privacy statement, the country the server is in, and the date the pages take effect.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Run `scripts/gen-secrets.sh --add-missing`, so `.env` has Booking's settings and fresh secrets. Make sure `booking` is in `COMPOSE_PROFILES` and run `docker compose up -d`.
2. Run `scripts/setup-provisioning.sh`. Provisioning makes accounts for people given Booking in People, and makes the company's admin a Cal.com admin at the next sync.
3. **Only if Zoom must review the company's Booking Zoom app** (staff on other Zoom accounts): in the platform checkout, copy `notetaker/gateway/pages/example-booking-*.html` to `<workspace>-booking-*.html` in the same folder. In each copy, replace Example Co, `book.example.com`, the example email addresses, phone number and privacy statement link, and the `<country>` and `<date>` marks with the company's own (What you need first). They're served at `https://<NOTETAKER_HOST>/<workspace>/booking/<page>` and kept out of git.

### Check it worked

- `https://<BOOK_HOST>` shows Cal.com's sign-in page.
- After the admin signs up, the People page shows Booking's status for them.

</details>

<details>
<summary><b>In the app</b></summary>

### First run

1. **Sign up** with the link on the People page (Booking's status), or `https://<book host>/signup?email=<admin email>`. At "Select plan" choose **For personal use**. The prices are Cal.com's hosted service; a self-hosted copy has no billing. Skip "Connect your calendar" for now.
2. **Booking links** are personal: `https://<book host>/<username>/<event>`. A page can be shared by several people (see [Shared pages](#shared-pages)), and group links `https://<book host>/<a>+<b>` show times when all of them are free. There are no team pages or reminder workflows.
3. **Admin access:** provisioning makes the company's admin a Cal.com admin at the next sync. Cal.com then shows "You are admin but you do not have a password length of at least 15 characters or no 2FA yet". It keeps **Settings → Admin** locked until both are true:
   - a password of 15+ characters (upper and lower case and a number);
   - two-factor on (**Settings → Security**).

   It checks only when you sign in, so **sign out and back in** afterwards.
4. **Google Calendar** (for companies on Google Workspace; Cal.com ships with it switched off): see [Google Calendar](#google-calendar).
5. **Video locations:** Google Meet and Zoom are switched off too, so an event type offers neither until they're set up: see [Google Meet and Zoom](#google-meet-and-zoom).

### Google Calendar

Cal.com reads busy times from Google and writes bookings into it only once Google Calendar is switched on with the company's own Google OAuth app. Without it, bookings still arrive as emailed invites, but Cal.com can't see existing meetings. A stopgap: each person adds their Google calendar's **Secret address in iCal format** under Apps → ICS Feed (read-only, busy times only).

One OAuth app per Google Workspace company, made by someone in that company's Google Workspace:

1. **Project:** console.cloud.google.com → New project (in the company's organization) → enable the **Google Calendar API**.
2. **Consent screen** (Google Auth Platform): audience **Internal**, so only the company's accounts can use it and Google doesn't need to review it. Add the company domain under Branding → Authorized domains, and the scopes `.../auth/calendar.readonly` and `.../auth/calendar.events` under Data Access.
3. **Client:** Clients → Create client → **Web application**.
   - JavaScript origin: `https://<book host>`
   - Redirect URI: `https://<book host>/api/integrations/googlecalendar/callback`
   - Copy the client ID and secret into the password manager straight away; Google may not show the secret again.
4. **Cal.com:** as an active Cal.com admin (First run, step 3), **Settings → Admin → Apps → Calendar → Google Calendar**: switch it on and paste the client ID, secret and redirect URI.
5. **Each person connects their own calendar:** Apps → Google Calendar → Install, then **Settings → My account → Calendars** to choose which calendars are checked for conflicts and which one gets new bookings.

**Do the Install in a normal browser tab, not inside the hub.** Google refuses to show its sign-in page inside another page, so inside the hub it fails with a 403. Open `https://<book host>/apps/google-calendar` in its own tab (or the app bar's "Open in new tab"), install, then go back to the hub. The same goes for any "Connect your Google account" button inside the hub. If Google says **org_internal**, the browser is signed in to a Google account outside the company: pick the work account.

### Google Meet and Zoom

An event type's **Location** list only offers video apps that a Cal.com admin has switched on and the person has installed. Cal.com ships with all of them off.

**Google Meet** makes the link through Google Calendar. Switching it on asks for the same client ID, secret and redirect URI as Google Calendar.

1. Set up [Google Calendar](#google-calendar) first.
2. As an active Cal.com admin: **Settings → Admin → Apps → Conferencing → Google Meet**, switch it on and enter the same keys as for Google Calendar.
3. **Each person:** Apps → Google Meet → Install, and in **Settings → My account → Calendars** send new bookings to their Google calendar. Without that, there's no Meet link.

**Zoom** needs one Zoom app per company, made in the company's own Zoom account. The notetaker has a second one of its own: [OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#2-zoom). Unpublished, the app only works for people in that Zoom account. For staff on their own Zoom accounts, Zoom has to approve it. Its listing needs public privacy, terms, support and docs pages (Server steps, step 3).

1. **App:** marketplace.zoom.us → Develop → Build App → **General app**, **User-managed**. Name it e.g. "<Company> Booking". Keep it separate from the Notetaker's Zoom app.
2. **OAuth** (Basic information, Development):
   - Redirect URL: `https://<book host>/api/integrations/zoomvideo/callback`
   - Tick **Use strict mode for redirect URLs** (it puts the same URL on the allow list).
3. **Scopes:** `meeting:write:meeting`, `meeting:read:meeting`, `meeting:update:meeting`, `meeting:delete:meeting`, `meeting:read:list_meetings`, `user:read:settings`. Zoom then shows "Ready for local test". The **Development** credentials are the ones to use, and the app doesn't need to be submitted.
4. Copy the Development client ID and secret into the password manager.
5. **Cal.com:** as an active Cal.com admin, **Settings → Admin → Apps → Conferencing → Zoom**: switch it on and paste the client ID and secret. Cal.com stores them as plain JSON in its database (`App` table), so they are in its backups too.
6. **Each person:** Apps → Zoom → Install, in a normal browser tab rather than inside the hub, as with Google Calendar.

Then pick **Zoom Video** or **Google Meet** under the event type's Location. Cancelling a booking deletes its Zoom meeting and calendar event.

### Shared pages

One booking page for several people, where each booking goes to one of them and can be handed to another without the guest noticing.

1. **Share a page** (a Booking admin): open the event type, **People on this page**, add the people, then choose:
   - **Anyone is free**: a time shows when at least one of them is free. Each booking goes to someone free then, taking turns: whoever has gone longest without a new booking.
   - **Everyone is free**: a time shows only when all of them are free, and everyone joins each meeting.
   - **What guests see**: a name and logo for the page, such as the company's. Where guests pick a time they see these instead of a person, and the browser tab leaves out the app's name. Once booked, the confirmation and invite name the person they're meeting. Any page can have one, shared or not.
2. **Each person's own hours count.** Their working hours (Availability) and connected calendars decide when they're free.
3. **The page's link** stays the owner's: `https://<book host>/<owner>/<event>`. People on it see it under **Event types → Shared with me**, with Copy link and Preview, without being able to change it.
4. **Join links.** Guests get `https://<short host>/j/<booking>` (`JOIN_LINK_BASE` in `.env`) in place of the meeting address: in the email, the calendar invite and the booking page. From 15 minutes before the start it opens the booking's current meeting; earlier, the booking page.
5. **Hand a booking on** (people on the page, or Booking admins), in any of these ways:
   - In Booking: **Bookings → ⋯ → Reassign**, pick the person, **Change owner**.
   - In Chat: with `BOOKING_CHAT_CHANNEL` set in `.env` and `scripts/setup-booking-chat.sh` run, each new booking on a shared page is posted there with **Take it** and **Give to…**. The page's people are added to the channel when its first booking is posted. Each handover, move or cancellation is replied in the booking's thread.
   - With Claude: "give Ann's demo on Tuesday to Lee" (`booking_set_owner`, which asks first).

   The new holder gets their own meeting and calendar event, and the old ones are removed. The guest isn't emailed, and their join, reschedule and cancel links keep working. Both people get an email. The notetaker moves to the new holder's meeting, and with [CRM sync](marketing.md) on the page, its task and opportunity move to them too.
6. **A guest who reschedules** keeps the same holder when that person is free then.
7. **A combined page at its own address** (a Booking admin): to book several people at an address that names none of them, such as `https://<book host>/acme/demo`, open any personal page, **People on this page → A combined page at its own address**, type the address (`acme`) and the page name (`demo`), then **Make combined page**.
   - It's a copy: the title, description, length, questions and meeting app start as the original page's, and are changed on the copy alone. It starts with the same people; add or remove people as above. Everyone's own pages, like `/<their username>/demo`, stay as they are.
   - The address belongs to an account that owns the page and can't sign in. Only Booking admins can change the address (**Page address → Change address**). Admins find every combined page under **Event types → Shared with me → Edit**.
   - A combined page always has at least one person, and opens only at its own address.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Connect Google and Zoom in a normal tab.** Google and Zoom refuse to sign in inside another page. Every "Install" or "Connect" for them belongs in its own browser tab, never inside the hub.
- **Make the Google app Internal.** Only the company's own accounts can use it, and Google doesn't review it. One Google Cloud project can serve both Booking and the CRM's Gmail and Calendar sync.
- **Save OAuth secrets the moment they're shown.** Google and Zoom may not show a secret again. Put it in the password manager before leaving the page.
- **Keep Booking's Zoom app separate from the notetaker's.** They need different scopes. Only one of them may ever need Zoom's review.
- **Use the Development credentials while only the company's own Zoom account uses Booking.** Switch to Production only after Zoom approves the app, then reinstall it for each person.
- **Use a shared page for a team's demos.** Point the website's "Book a demo" button at it, give it the company's name and logo under **What guests see**, and make sure everyone on it has connected the meeting app the page uses: a booking can't be handed to someone who hasn't.
- **Turn on two-factor for every admin first.** Settings → Admin stays locked without it, and an admin account is worth protecting anyway.
- **Treat backups as secret.** Cal.com keeps the Zoom and Google app keys in its database, so a database dump holds them.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Settings → Admin is locked:** the admin needs a 15+ character password and two-factor on, then must sign out and back in.
- **Google shows a 403 when connecting:** the Install was done inside the hub. Open the booking app in its own tab and install there.
- **Google says org_internal:** the browser is signed in to a Google account outside the company. Switch to the work account.
- **An event type offers no Google Meet or Zoom:** an admin hasn't switched that app on, or the person hasn't installed it.
- **No Meet link on a booking:** the person's new bookings aren't going to their Google calendar (Settings → My account → Calendars).
- **"Error adding google credentials … JSON" in the logs at start:** harmless. The keys live in the database, not in the environment.
- **Change owner says the person "hasn't connected the meeting app":** they need the page's video app (Zoom, or Google Calendar for Meet) installed before a booking can move to them.
- **After a handover the old holder still has the event in their calendar:** the booking was made on an earlier Booking version, when Google's "Rate Limit Exceeded" could stop Booking keeping the event's id. Delete that event in their Google Calendar and choose **Don't send**, so the guest isn't emailed. Booking now retries rate-limited calls and keeps the event.
- **A rescheduled booking isn't in the host's calendar and has no Meet link:** the booking had lost its calendar event's id (made on an earlier Booking version). Booking now makes the event again when such a booking is rescheduled. For one rescheduled before that, cancel and rebook it, or add the event by hand.
- **A join link opens the booking page, not the meeting:** it's more than 15 minutes before the start, or the booking has no meeting (its location's app isn't set up, so the email to the holder said "[Action Required]").
- **People on a shared page don't see it:** it's under **Event types → Shared with me**; only the owner sees it under their own events.
- **A person's own page and a shared page have the same address name:** `https://<book host>/<their username>/<event>` opens the person's own page. The shared page also opens there for each person on it only when they have no page of that name.
- **"That address is a person's username":** an address can't be a Booking username. Choose another, such as the company's short name.
- **No Chat posts for new bookings:** `BOOKING_CHAT_CHANNEL` is empty, or `scripts/setup-booking-chat.sh` hasn't been run since; only pages shared by several people are posted.

</details>
