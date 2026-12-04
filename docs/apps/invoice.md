# Invoices (Invoice Ninja)

Invoices, quotes, payments and a client portal. Replaces invoicing in FreshBooks, QuickBooks or Xero. Lives at `invoice.<domain>`, or `billing.<company domain>` with `--company-domain`. Profile `invoice`.

Staff sign in through Authentik. Invoice Ninja lets in only people it already knows by email, so provisioning creates them first.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Invoices (Invoice Ninja) for one workspace of this stack, following docs/apps/invoice.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss).

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done, check the "Check it worked" list on the page. Then list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me set up our invoicing app (Invoice Ninja). It's already installed, and I'm signed in to it in this browser as the owner.

First ask me for:
- the company's legal name, address, tax number and logo file;
- our currency, and any other currencies we bill in;
- our tax rates;
- our payment terms (for example 30 days);
- the invoice number pattern we want;
- whether customers should pay online by card through Stripe.

Then, in Invoice Ninja's Settings:
1. Company Details: fill in the name, address, tax number and logo.
2. Localization: set the currency, language and date format.
3. Tax Settings: add our tax rates, and set Invoice Tax Rates to the most taxes one customer pays (Two Tax Rates for two). Then, in Group Settings, make a group for each set of taxes we charge, plus one called No tax: in each group's Configure Settings → Tax Settings, turn on its Default Tax Rate rows and pick the taxes (No tax: the first row on, nothing picked). Deal rooms take a customer's tax from their group.
4. Invoice settings: set the payment terms and the number pattern.
5. If we take card payments: Online Payments → add a Stripe gateway. Stop and let me paste the Stripe keys myself. Start with Stripe's test keys. Then make a $1 test invoice to me and stop: I'll pay it myself with Stripe's test card 4242 4242 4242 4242. When I say it's paid, check it shows as paid, and remind me to switch to live keys afterwards.

Don't change the owner account's own password or email. Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Host:** `INVOICE_HOST`. With a company domain, a CNAME `billing` to the server's name at the company's DNS provider.
- **The owner account's email:** `INVOICENINJA_ADMIN_EMAIL`, the company's admin. `new-workspace.sh` sets it from `--admin-email`.
- **Mail sending** set up for the workspace ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)), so invoices come from the company's own domain.
- **Optional, card payments:** a Stripe account in the company's name.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Make sure `invoice` is in `COMPOSE_PROFILES`. If you just added it, run `scripts/gen-secrets.sh --add-missing` for its new settings. Then run `docker compose up -d`. Invoice Ninja makes its owner account from `INVOICENINJA_ADMIN_EMAIL` and `INVOICENINJA_ADMIN_PASSWORD` on first start.
2. Run `scripts/setup-provisioning.sh`, so People can give Invoices.
3. On a local dev stack only: `scripts/trust-local-ca.sh`, so single sign-on trusts the front door's local certificate.

### Check it worked

- `https://<INVOICE_HOST>` answers with Invoice Ninja's sign-in page and a valid certificate.
- The company's admin opens Invoices from the hub and lands in Invoice Ninja, signed in.
- Someone given Invoices in People can sign in within a minute of being added.

</details>

<details>
<summary><b>In the app</b></summary>

1. **Owner:** Invoice Ninja's owner account is the company's admin (`--admin-email`). Everyone else is created by provisioning when they're given Invoices. Single sign-on only links to existing Invoice Ninja users.
2. **Members** get view, create and edit rights on everything. Rights an admin later changes in Invoice Ninja are kept. Invoices Admin in People makes someone an Invoice Ninja admin.
3. **Branding:** colours and logo on invoices, quotes, emails and the client portal come from **People → Branding** ([BRANDING.md](../BRANDING.md)). The logo needs a PNG. The client portal and payment page also take the brand's font and corners and the workspace's page colours, light or dark: dark when the customer's device is (or a signed-in team member's Appearance is Dark). Stripe's card field stays light in dark mode.
4. Fill in the company's details, currency, taxes, payment terms and number pattern in Settings.
5. **Card payments:** add a Stripe gateway in Settings → Online Payments.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Leave the owner account's password alone.** Provisioning signs in to Invoice Ninja as the owner with `INVOICENINJA_ADMIN_PASSWORD`. If it's changed in the app, provisioning can't create or lock anyone.
- **Add people through People only.** Single sign-on lets in only accounts Invoice Ninja already has.
- **Deactivate leavers in People.** Their account is locked, and their invoices and history stay. Never "detach" or delete a user in Invoice Ninja: detaching removes the account for good.
- **Put Invoices on the company's own domain** (`billing.acme.example`). Customers then see the company's name in invoice links, the client portal and payment pages.
- **Start Stripe in test mode.** Pay a test invoice with card `4242 4242 4242 4242`, check it's marked paid, then switch to live keys.
- **Check Stripe's webhook after changing keys.** Invoice Ninja registers its Stripe webhook only when the gateway is first saved. After switching to live keys or another Stripe account, check that Stripe → Developers → Webhooks has an endpoint on the Invoices host. Add it by hand if not, or payments won't mark invoices paid.
- **Give Stripe a payout bank account in each currency you bill in.** Otherwise Stripe converts every payment, for a fee.
- **Set reminders and recurring invoices early.** For subscriptions, send the recurring invoice ahead of the renewal date (for example 30 days), so it's paid before service lapses.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Someone can't sign in:** they don't have Invoices in People yet, or the sync hasn't run. Run `scripts/setup-provisioning.sh --sync-now`.
- **Provisioning says it can't sign in to Invoice Ninja:** the owner's password no longer matches `INVOICENINJA_ADMIN_PASSWORD`. Hand the password to the company's admin without showing it:
  1. On your computer, copy it from the server to your clipboard:
     ```bash
     ssh <server> 'cd <workspace folder> && grep ^INVOICENINJA_ADMIN_PASSWORD= .env | cut -d= -f2- | tr -d "\n"' | pbcopy
     ```
  2. Paste it into a password manager entry shared with the company's admin, then clear the clipboard: `pbcopy < /dev/null`.
  3. The admin copies it from the password manager and sets it as their password in Invoice Ninja, under their own account settings.
- **Online payments don't mark invoices paid:** Stripe's webhook to the Invoices host is missing or uses an old signing secret.
- **Single sign-on fails on a local dev stack:** run `scripts/trust-local-ca.sh`.

</details>
