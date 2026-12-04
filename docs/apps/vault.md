# Passwords (Vaultwarden)

Shared company passwords, used through the official Bitwarden apps and browser extensions. Replaces 1Password, LastPass and shared spreadsheets. Host `vault.`; its `/admin` page is tailnet-only. Profile `vault`.

## Set it up with Claude

The server needs nothing beyond the workspace. Sign in to the launcher in Chrome, open Claude in Chrome and paste this prompt ([how the prompts work](README.md)).

```text
Help me set up our company's password manager (Vaultwarden, used with the Bitwarden apps). I have Passwords in our workspace, and I'm signed in to the launcher in this browser.

First ask me for the password manager's address (for example vault.acme.example) and our company's name.

Then:
1. Open https://<that address> and choose "Use single sign-on". Sign in with my work account. Then stop and let me choose my master password myself. Remind me that nobody can recover it, so I should keep it somewhere safe.
2. In the web vault, create an organisation named after our company. Ask me which collections we want (for example "Shared", "Finance", "Marketing") and create them.
3. Ask me who should be in the organisation (people who have Passwords in People) and which collections each one gets. In the organisation's Members, invite each by their work email, with those collections. Show me the list and wait for my OK before sending the invitations. Remind me to come back and Confirm each person once they've accepted.
4. Write me a short note I can send to staff, with our real address filled in. It should say:
   - accept the invitation emails (one for the password manager, one for our organisation), sign in with "Use single sign-on", and choose a master password nobody can recover;
   - install the Bitwarden browser extension and, on phones, Bitwarden Password Manager;
   - on the first screen, change "Logging in on: bitwarden.com" to Self-hosted with our address, or sign-in fails with "Invalid SSO identifier";
   - on phones, enter the email, tap Continue, then "Enterprise single sign-on" under the master password field; the organization identifier is 00000000-01DC-01DC-01DC-000000000000;
   - then turn on Face ID or PIN unlock in Settings → Account security.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

Everything below is what the prompt works from. Click a section to open it: what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>What you need first</b></summary>

- Nothing: Passwords comes with the workspace. `VAULTWARDEN_ADMIN_TOKEN` in `.env` opens the admin page.

</details>

<details>
<summary><b>Server steps</b></summary>

1. Nothing beyond the workspace. People given Passwords in People get an invitation from provisioning.

### Check it worked

- Someone given Passwords gets an invitation and can sign in at `https://vault.<domain>` with "Use single sign-on".

</details>

<details>
<summary><b>In the app</b></summary>

People given Passwords get an invitation. They sign in with "Use single sign-on" (Authentik), then set a **master password**. It encrypts their vault, can't be recovered by an admin, and Authentik never sees it.

The invitation from People gives a person a vault of their own, not access to the company's shared passwords. The company admin adds them to the organisation:

1. In the web vault, create an organisation for the company, and its collections.
2. In the organisation's **Members**, invite each person by their work email and pick the collections they get.
3. Once they've accepted, **Confirm** them in Members. Until then they can't see the collections.

**Browsers, desktop and phones** use the official Bitwarden apps and extensions:

1. On their first screen, change "Logging in on: bitwarden.com" to **Self-hosted** with server URL `https://vault.<domain>`. Otherwise they talk to Bitwarden's own cloud and say "Invalid SSO identifier".
2. Then "Use single sign-on" with the identifier `00000000-01DC-01DC-01DC-000000000000` (Vaultwarden's fixed one; the web vault fills it in by itself).

**Phones:** Vaultwarden has no app of its own, so install **Bitwarden Password Manager**.

1. The first screen has no single sign-on button: enter the email, tap **Continue**, then tap **Enterprise single sign-on** under the master password field. The **Organization identifier** is the one above.
2. Afterwards, **Settings → Account security → Unlock with Face ID** (or **Unlock with PIN Code**) saves typing the master password each time.

**Admin page:** `https://vault.<domain>/admin` (tailnet-only, see [OPERATIONS.md](../OPERATIONS.md#admin-pages)) takes `VAULTWARDEN_ADMIN_TOKEN` from `.env`.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Switch every app to Self-hosted first.** It's the step people miss. Out of the box, the Bitwarden apps talk to Bitwarden's own cloud, and every sign-in fails with "Invalid SSO identifier".
- **The master password can't be reset.** Tell people before they choose it. An admin can remove and re-invite someone, but their own vault items are lost.
- **Share through the organisation's collections**, never by copying passwords into chat or email. When someone leaves, deactivating them in People ends their access to what's shared.
- **Turn on Face ID or PIN unlock on phones.** People are then far less tempted to pick a short master password.
- **Keep the stack's own keys here.** API keys and client secrets handed over for other apps (SES, Zoom, Google, Anthropic) go in a shared collection, or in a Bitwarden Send for a one-off handover ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#handing-over-keys)).

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **"Invalid SSO identifier":** the app is still on bitwarden.com. Change it to Self-hosted with `https://vault.<domain>`.
- **No single sign-on button on the phone:** enter the email and tap Continue first. **Enterprise single sign-on** sits under the master password field.
- **Someone forgot their master password:** it can't be recovered. An admin removes them from the organisation and they're invited again with a new vault.

</details>
