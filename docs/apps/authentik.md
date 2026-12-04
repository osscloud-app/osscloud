# Sign-in and People (Authentik)

One sign-in for every app, and the **People** page in the launcher, where the company's admin adds people, picks their apps and deactivates leavers. Authentik decides who has which app; n8n creates, updates and deactivates the accounts in each app to match. Host `auth.`. Always on (core).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up sign-in and People for one workspace of this stack, following docs/apps/authentik.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env, restarts a service or turns provisioning live. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way. Run provisioning in dry run first and show me what it would change.

When it's done:
- check the "Check it worked" list on the page;
- give me the command that makes the company admin's one-time sign-in link (Server steps, step 2), so I run it myself and the link stays out of this chat;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, how it works, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me add our people to our workspace. I'm signed in to the launcher in this browser as the workspace admin.

First ask me for the list of people: name, work email, and which apps each one needs (and whether they're a member or an admin of each app).

Then open People from the launcher's left rail. For each person:
1. Click "Add a person", enter their name and email, and pick their apps (Member or Admin for each).
2. Leave the option to email them a password link ticked, if it's there.
3. Save, and check their row: "Invited" means the link is on its way.

Add one person, show me the result, and wait for my OK before adding the rest. Ask before deactivating anyone. At the end, tell me who was added, which apps each got, and any row marked "Needs you" or "Problem", with what its tile says.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **The platform admin's email** (`PLATFORM_ADMIN_EMAIL` in `edge/.env`). It belongs to `akadmin`, the account that runs the platform.
- **The company admin's name and work email** (`--admin-email`, `--admin-name`). They manage their own people only.
- **Mail sending set up** for the workspace ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)), so password links can be emailed. Without it, the People page shows the link to copy instead.
- The `flows` profile (n8n) in `COMPOSE_PROFILES`: provisioning runs there.

</details>

<details>
<summary><b>Server steps</b></summary>

`scripts/new-workspace.sh` does all of this for a new workspace. For an existing one, in the workspace folder on the server:

1. Set the two admins: `scripts/set-admins.sh --platform-email <platform admin email> --admin-email <company admin email> --admin-name "<their name>"`. Safe to re-run.
2. Make a one-time sign-in link for the company's admin and send it to them: `docker compose exec authentik-server ak create_recovery_key 1440 <their email>` prints a path starting `/recovery/use-token/`, and the link is `https://<AUTH_HOST>` followed by that path. It works for 24 hours. It signs them in once; they then set a password in Authentik's settings (the gear icon at the top right → **Change password**).
3. Turn on provisioning: `scripts/setup-provisioning.sh`. On a workspace that already has people, it starts in dry run and puts everyone (except the platform admin) into the groups of the apps they can use today, admins as app admins, so nobody loses access.
4. Check the People page in the launcher, remove what people shouldn't have, then run `scripts/setup-provisioning.sh --live`.

Other switches: `--dry-run [app]` reports what would change, `--pause <app>` / `--resume <app>` leaves one app alone, `--sync-now` syncs everyone now and says what happened, `--status` shows where it stands.

### Check it worked

- `scripts/setup-provisioning.sh --status` says live.
- The company's admin signs in at `https://apps.<domain>` and sees **People** in the left rail.
- A person added in People shows "Ready" (or "Invited", or "At first sign-in") in each app's column within a minute.

</details>

<details>
<summary><b>In the app</b></summary>

- **Two admins per workspace.** `akadmin` is the platform admin (email from `PLATFORM_ADMIN_EMAIL` in `edge/.env`, password `AUTHENTIK_BOOTSTRAP_PASSWORD` in the workspace's `.env`). The company's admin (`--admin-email`) is in group `admins` and manages their own people only.
- **Do each app's first-run steps as the company's admin**, not as the platform admin. Provisioning only manages people who have the app in Authentik, and akadmin has no apps by default.
- **People and their apps:** the company's admin uses the **People** page in the launcher: add someone, pick their apps (member or admin per app), deactivate leavers. n8n then creates, updates or deactivates their account in every app within a minute, and never deletes anyone.
- **Password links:** a new person gets an email to set their password. If it never came, use **Password link** in their row to send or show a new one.
- **Admin pages** (Authentik's admin interface and the other tailnet-only pages) open only from the tailnet: see [OPERATIONS.md](../OPERATIONS.md#admin-pages).

</details>

<details>
<summary><b>How it works</b></summary>

- **Single sign-on:** every app signs in through Authentik.
  - Documenso, Invoice Ninja, Mautic, the help desk, the status page and Social use their own single sign-on.
  - Chat (Mattermost) and Projects (Plane) use their free "GitLab" login, which `sso-bridge` turns into an Authentik sign-in. No GitLab account is involved.
  - The CRM (Twenty) and Booking (Cal.com) sign people in behind the launcher's sign-in gate.
  - Vaultwarden signs in through Authentik too, but still asks for each person's master password.
  - n8n keeps its own login, and its editor is tailnet-only.
- **App groups:** Authentik holds a group per app (`app-<app>`) and per app admin (`app-<app>-admin`). The People page edits those groups; it never touches the apps directly.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Start provisioning in dry run.** On a workspace that already has people, read what it would do on the People page before going live. "Trial run" rows show what would change.
- **Deactivate leavers; never delete them.** Provisioning only deactivates, so their history in each app stays. A large number of deactivations at once is refused; `--allow-bulk` lifts the limit for one hour.
- **Give app access in People, not in the app.** The next sync undoes accounts and invitations made by hand in an app.
- **Check the blueprints applied after an update.** A restart of Authentik's server and worker in the same step can interrupt a blueprint while its status still says "successful". The failure only shows when someone signs in ("Client ID Error"). The steps are in "Check the blueprints applied" below.
- **On a slow machine, raise the worker's time limit.** The provisioning blueprint can take longer than Authentik's 10-minute task limit. Every attempt then ends "Time limit exceeded". In the workspace folder, make `compose.override.yaml` with:
  ```yaml
  services:
    authentik-worker:
      environment:
        AUTHENTIK_WORKER__TASK_DEFAULT_TIME_LIMIT: "minutes=30"
  ```
  If `.env` sets `COMPOSE_FILE`, add `:compose.override.yaml` to its end (for example `COMPOSE_FILE=compose.yaml:compose.calls.yaml:compose.override.yaml`). Then run `docker compose up -d authentik-worker`.
- **Keep the platform admin out of company work.** akadmin is for sign-in settings and support. Everything a company does day to day, its own admin does.

### Check the blueprints applied

In the workspace folder on the server:

1. List the stack's blueprints with the time each was last applied:
   ```bash
   docker compose exec authentik-worker ak shell -c "from authentik.blueprints.models import BlueprintInstance as B; [print(b.name, b.last_applied, b.status) for b in B.objects.filter(name__startswith='OSS stack')]"
   ```
   Or, in Authentik's admin interface, open Customization → Blueprints.
2. Each "OSS stack" blueprint's last-applied time should be after the last restart. An older time means its apply was cut short.
3. For each stale one, queue the worker's apply task for its file (`stack-core.yaml`, `stack-sso.yaml`, `stack-provisioning.yaml` or `stack-recovery.yaml`), one file at a time. If the worker is still applying that file, wait for it first. This one queues `stack-core.yaml` with a 40-minute time limit:
   ```bash
   docker compose exec -e BP_PATH=custom/stack-core.yaml authentik-worker ak shell -c "import os; from authentik.blueprints.models import BlueprintInstance as B; from authentik.blueprints.v1.tasks import apply_blueprint; b = B.objects.get(path=os.environ['BP_PATH']); print(apply_blueprint.send_with_options(args=(str(b.pk),), rel_obj=b, time_limit=40*60*1000).message_id)"
   ```
   `ak apply_blueprint` applies the file too, but doesn't record it, so the blueprint keeps showing as stale.
4. List them again once the task has ended. Each time should be after the restart.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"Client ID Error" when signing in to an app:** that app's sign-in client wasn't made. Follow "Check the blueprints applied" under Best practices.
- **Someone's app column says "Needs you":** one step must be done in the app itself (for example, the CRM or Projects workspace doesn't exist yet). Click the tile for what.
- **"Problem":** the last try failed. It's retried every hour and admins get an email. `scripts/setup-provisioning.sh --sync-now` retries now and says why.
- **The company's admin lost their password:** make a new one-time link with `ak create_recovery_key` and send it (Server steps, step 2), or they use **Forgot password?** on the sign-in page.

</details>
