# Launcher and hub

The launcher is each workspace's home page and app rail (`apps.`), an installable app with every other app opening inside it. The hub (`hub.<base>`) holds all the workspaces a person belongs to, with notifications and badges across them. Always on (core).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up the launcher's extras for one workspace of this stack, following docs/apps/launcher.md: the photo of the day, the Celebrations chat channel and notifications.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask which of those extras I want, and for each value under "What you need first" that applies, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" for the extras I chose, in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me set up our workspace's launcher. I'm signed in to it in this browser as the workspace admin.

First ask me for:
- the launcher's address (for example apps.acme.example) and the hub's address (for example hub.example.com);
- our logo file, square icon file and brand colour, if we have them;
- a short welcome announcement for staff.

Then:
1. People → Branding: upload the logo and icon, set the brand colour, and show me the preview, including the readability notes for light and dark. Wait for my OK before saving.
2. On the home page, post the welcome announcement with the + on the Announcements tile. Show me the text and wait for my OK before posting: everyone in the workspace sees it.
3. Open the account menu and turn on notifications on this device, inside the hub. Let me answer the browser's permission prompt myself.
4. Write me a short note for staff, with our real addresses filled in. It should say:
   - open the hub at https://<hub address>, add our workspace and sign in once;
   - install it as an app from the browser's install button (on iPhone or iPad, Share → Add to Home Screen);
   - turn on notifications from the account menu.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Optional, photo of the day:** the company's own free Unsplash key and its Unsplash app's name ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#3-unsplash)).
- **Optional, Celebrations posted to Chat:** the `chat` profile running.
- **Notifications:** the front door's key pair (`PUSH_VAPID_*` in `edge/.env`), made once by `scripts/edge-sync.sh`. `scripts/new-workspace.sh` copies it into each new workspace.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. **Photo of the day:** with the Access Key in the clipboard, `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-unsplash.sh --app-name <Unsplash app name>'`. It sets `UNSPLASH_ACCESS_KEY` and `UNSPLASH_APP_NAME` and restarts `launcher-photos`. `--off` removes it.
2. **Celebrations in Chat:** run `scripts/setup-celebrations.sh`. It makes the public "celebrations" channel and its bot, writes `CELEBRATE_CHAT_TOKEN` and `CELEBRATE_CHAT_CHANNEL_ID`, and restarts `launcher-photos`. Safe to re-run.
3. **Notifications in a workspace that doesn't have them yet** (`scripts/set-key.sh --check PUSH_VAPID_PUBLIC` says it's empty):
   1. Run `scripts/gen-secrets.sh --add-missing`. It appends `NOTIFY_API_KEY` and any other new settings.
   2. Copy the front door's key pair into the workspace. The keys never show on screen:
      ```bash
      for k in PUSH_VAPID_PUBLIC PUSH_VAPID_PRIVATE; do
        grep "^$k=" /opt/oss/edge/.env | tail -1 | cut -d= -f2- | tr -d '"' | scripts/set-key.sh "$k"
      done
      ```
      If `edge/.env` has no key pair yet, run `scripts/vapid-keys.sh` in `/opt/oss` first.
   3. Run `docker compose up -d`, then `scripts/setup-chat-notify.sh`.
4. **Quick-action catalogue and defaults:** edit `launcher/home.json` on the server. No restart is needed.

### Check it worked

- `docker compose logs launcher-photos` says what photos it fetched.
- A celebration started on the home page shows up in the Celebrations channel.
- With notifications on, a Chat DM reaches the device with the hub closed.

</details>

<details>
<summary><b>In the app</b></summary>

- **Hub:** staff open `https://hub.<base>/#<id>`, where `<base>` is the server's base domain and `<id>` the workspace's id ([INSTALL.md](../INSTALL.md)), for example `https://hub.example.com/#acme`. It's installable as an app. They add each workspace they belong to and sign in to each once.
- **Branding:** workspace admins set the logo, icon, colours, font and corners once, in **People → Branding**. See [BRANDING.md](../BRANDING.md).
- **Photo of the day:** it refreshes monthly. People choose a photo theme on the home page; edit the list with `UNSPLASH_THEMES` (`Label=search terms;…`, about 6 at most). Each person can also type their own theme once a day; new searches are capped with `UNSPLASH_SEARCHES_PER_HOUR` (default 20). Until a key is set, the page shows a built-in dusk illustration (`launcher/backdrops/dusk.svg`).
- **Announcements:** admins post them from the home page (the **+** on the Announcements tile) for everyone in the workspace, and delete them there too.
- **Celebrations:** anyone can press a button on the tile under the clocks (Landed a sale, High five, Cheers, Fireworks). That starts a 60-second celebration on everyone's launcher, and others can join in. Each one is posted to the **Celebrations** chat channel when `CELEBRATE_CHAT_TOKEN` and `CELEBRATE_CHAT_CHANNEL_ID` are set. People who missed one can replay it for 24 hours.
- **Clocks, weather places and quick actions** are each person's own (pencil on each tile), saved in their browser.
- **Notifications:** each person turns them on in the launcher's account menu, inside the hub. They get a notification on that device for Chat DMs and mentions in every workspace, even when the hub is closed. On iPhone or iPad, they add the hub to the Home Screen first.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Install the hub as an app.** Notifications, the badge and offline start work best that way, and on iPhone and iPad notifications only work from the Home Screen.
- **Turn notifications on per device.** Each phone and computer asks once. People who use two devices turn it on in both.
- **Keep the push key pair's private half in the password manager.** It's made once for the whole server; losing it means everyone turns notifications on again.
- **Use the company's own Unsplash key.** The free key allows 50 requests an hour, enough for one workspace. Without one, the built-in illustration is a fine default.
- **Keep the quick-action catalogue short.** People only see actions for apps they can use; a dozen is plenty to pick from.
- **Set branding once, early.** Every app picks it up, and re-running `scripts/setup-brand.sh` after an upgrade re-applies it.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **No notifications on iPhone:** the hub must be added to the Home Screen and opened from there before turning them on.
- **The home page keeps the illustration:** no Unsplash key, or it was refused. `docker compose logs launcher-photos` says which.
- **Celebrations don't reach Chat:** run `scripts/setup-celebrations.sh` again; it re-creates the bot's token if it's missing.
- **The install button doesn't show (local dev):** service workers only work once the local certificate is trusted ([INSTALL.md](../INSTALL.md), "Try it on your own computer", step 7).

</details>
