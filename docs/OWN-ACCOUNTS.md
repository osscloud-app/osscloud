# The company's own accounts

These outside services need an account. The company makes its own, in its own name, and the workspace uses only the company's keys. This page covers the first three; the AI keys are on the pages of the apps that use them.

| Service | What it's for | Without it | The company hands over | Stored in |
|---|---|---|---|---|
| [Email sending](#1-email-sending) (Amazon SES or another SMTP provider) | Every app's mail: sign-in links, invitations, invoices, bookings, recaps | No mail at all. Needed before go-live | SMTP server, user name, password, From address | `SMTP_*` in the workspace's `.env` |
| [Zoom](#2-zoom) (two apps) | Zoom links on bookings; the notetaker joining Zoom calls | No Zoom in Booking; no Connect Zoom in the notetaker | Booking: nothing (they paste it into Booking themselves). Notetaker: client ID and secret | Booking: Cal.com's database. Notetaker: `NOTETAKER_ZOOM_*` in the workspace's `.env` |
| [Unsplash](#3-unsplash) | The photo of the day on the launcher's home page | A built-in illustration instead | Access Key and the app's name | `UNSPLASH_*` in the workspace's `.env` |
| AI: Anthropic and OpenAI (optional) | AI in the [help desk](apps/helpdesk.md), [Social](apps/social.md) and [CRM sync](apps/marketing.md#crm-sync) | Those AI features stay off | An Anthropic API key; for Social's pictures, an OpenAI API key | `HELPDESK_ANTHROPIC_API_KEY`, `SOCIAL_ANTHROPIC_API_KEY`, `SOCIAL_OPENAI_API_KEY`, `CRM_SYNC_ANTHROPIC_API_KEY` in the workspace's `.env`. The help desk's OpenAI key goes in its own admin pages. |

In the steps below, the company is Acme Inc, its domain `acme.example`, its workspace `acme`, the server `server.example.com` and its notetaker `notetaker.example.com`. Use your own names.

## Handing over keys

**The company** puts each key in a password manager item shared with the server operator, for example an item in a collection of the workspace's **Passwords** app, or a Bitwarden Send that expires after one view. **Never by email, chat or a ticket**, and never as a screenshot.

**The server operator** copies the key from that item to the clipboard and pipes it to a script with `pbpaste` (macOS; on Linux, `wl-paste` or `xclip -o -selection clipboard`). The scripts read it from stdin, check its shape and write it into the workspace's `.env` on the server (mode 600, readable by root only). A key never appears on a command line, in shell history or in a log. After storing it, clear the clipboard and delete the Send.

Each script refuses something that doesn't look like the key it expects, and stores nothing then. A key without a script of its own goes in with `scripts/set-key.sh <NAME>`, for any setting `.env.example` lists, for example `pbpaste | ssh server.example.com 'cd /srv/workspaces/acme && scripts/set-key.sh HELPDESK_ANTHROPIC_API_KEY'`.

---

## 1. Email sending

Mail goes out from a subdomain of the company's own domain, `no-reply@mail1.acme.example` (`MAIL_SUBDOMAIN`), so the company's own mailboxes and reputation are untouched. The company picks one of two options.

### Option A: Amazon SES in the company's own AWS account

Done by someone at the company with admin access to its AWS account and its DNS.

1. **Region.** Sign in to the AWS console. In the region menu (top right), pick the region the company wants mail sent from, ideally the one its server is in. Note the region code, for example `eu-west-1`.
2. **Domain identity.** Open **Amazon SES → Configuration → Identities → Create identity**.
   - **Identity type:** Domain. **Domain:** `mail1.acme.example`.
   - Tick **Use a custom MAIL FROM domain**, enter `send` (so `send.mail1.acme.example`), and **Behavior on MX failure:** Use default MAIL FROM domain.
   - **Advanced DKIM settings:** Easy DKIM, RSA_2048_BIT.
   - Click **Create identity**.
3. **DNS records,** at the company's DNS provider. SES lists them on the identity's page (**Publish DNS records**); copy them exactly:
   - three DKIM CNAME records;
   - an MX record on `send.mail1` → `feedback-smtp.<region>.amazonses.com`, priority 10;
   - a TXT record on `send.mail1`: `v=spf1 include:amazonses.com ~all`;
   - a TXT record on `_dmarc.mail1`: `v=DMARC1; p=none; rua=mailto:dmarc@acme.example` (change `p=none` to `p=quarantine` once mail has gone out cleanly for a couple of weeks).
   - If the company already has a `_dmarc` record for `acme.example`, leave it; there must be only one per name.
   
   Wait until the identity says **Verified** (minutes to a few hours).
4. **Production access.** A new SES account only delivers to addresses it has verified. Open **SES → Account dashboard → Request production access**: mail type **Transactional**, the company's website, and a sentence such as "Sign-in links, invitations, invoices and booking confirmations from our own business apps, to our staff and customers." AWS answers within about a day.
5. **Bounces and complaints.** Open **Amazon SNS → Topics → Create topic**: Standard, name `ses-feedback`. Then **Create subscription**: protocol Email, endpoint an address someone at the company reads, and confirm it from that inbox. Back in **SES → Identities → mail1.acme.example → Notifications → Edit** (Feedback notifications): set **Bounce** and **Complaint** to the `ses-feedback` topic, tick **Include original email headers**, and turn **Email feedback forwarding** off (`no-reply@` has no mailbox).
6. **SMTP login.** Open **SES → SMTP settings** and note the **SMTP endpoint** (`email-smtp.<region>.amazonaws.com`). Click **Create SMTP credentials**, name the user `ses-smtp-acme`, **Create user**, then **Download .csv file**. The password is shown only once.
7. **Limit the login to this domain** (recommended). In **IAM → Users → ses-smtp-acme**: remove it from any group, remove its policies, then **Add permissions → Create inline policy → JSON**:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": "ses:SendRawEmail",
       "Resource": "*",
       "Condition": { "StringLike": { "ses:FromAddress": "*@mail1.acme.example" } }
     }]
   }
   ```
   Name it `send-as-mail1` and save. The login can now send only as `@mail1.acme.example`.
8. **Hand over** (see [Handing over keys](#handing-over-keys)): the CSV file's text, the SMTP endpoint, and the From address `no-reply@mail1.acme.example`.

The server operator needs no access to the company's AWS account.

### Option B: another SMTP provider

Any provider that gives an SMTP login works if it:
- accepts **STARTTLS** on port 587 (or 2587, 2525, 25). The apps don't use implicit TLS (port 465);
- lets the company **authenticate its sending domain** (DKIM and SPF records for `mail1.acme.example`);
- gives a password without spaces, quotes, `$`, `#`, `\` or `` ` `` (most API-key style passwords qualify; if not, make another).

Done by someone at the company:

1. In the provider, add the sending domain `mail1.acme.example` and publish the DNS records it shows (DKIM, SPF or a return-path CNAME), plus a DMARC TXT record on `_dmarc.mail1`: `v=DMARC1; p=none; rua=mailto:dmarc@acme.example`. Wait until the provider says the domain is verified.
2. Create an SMTP login (often an "SMTP key" or "API key" used as the password) that can send only, if the provider offers that.
3. Turn on the provider's bounce and complaint suppression, and point its alerts at someone at the company.
4. **Hand over:** SMTP server, port, user name, password, and the From address `no-reply@mail1.acme.example`.

### Enter it (server operator)

On your workstation, in a checkout of this repo, with the item's content in the clipboard:

SES (the CSV's text in the clipboard):
```bash
pbpaste | scripts/set-smtp.sh acme - no-reply@mail1.acme.example server.example.com email-smtp.<region>.amazonaws.com
```

Another provider (the password in the clipboard):
```bash
pbpaste | scripts/set-smtp.sh acme --user <smtp user name> no-reply@mail1.acme.example server.example.com smtp.provider.example --port 587
```

It writes `SMTP_HOST`, `SMTP_PORT` (when given), `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` and `SMTP_FROM_NAME` (the company's name) into `/srv/workspaces/acme/.env` over SSH's input. Then apply it:

```bash
ssh server.example.com 'cd /srv/workspaces/acme && scripts/setup-provisioning.sh'
```

If the workspace has the help desk, run `scripts/setup-helpdesk.sh` there too; with the notetaker, run `scripts/notetaker-sync.sh` in the platform checkout so recap emails use the new login.

**Check it:** in the workspace folder, `docker compose exec authentik-worker ak test_email admin@acme.example` should arrive with SPF, DKIM and DMARC passing (in Gmail: ⋮ → Show original).

Mautic's bulk mail is set up inside Mautic, against its own bulk subdomain (`news1`, kept apart from `mail1` by [R10 and R11](REQUIREMENTS.md)); with SES, the same account gets a second identity, an IAM user with an access key and an SNS topic for bounces ([Email marketing: bulk mail](apps/marketing.md#bulk-mail-amazon-ses)).

---

## 2. Zoom

Two separate Zoom apps, both made in the **company's own Zoom account** by one of its Zoom admins at [marketplace.zoom.us](https://marketplace.zoom.us) (**Develop → Build App → General App**). While an app is unpublished, only people in that Zoom account can use it; for meetings hosted by other Zoom accounts, Zoom must review and approve it.

### Booking's Zoom app (Cal.com)

Follow [Booking: Google Meet and Zoom](apps/booking.md#google-meet-and-zoom). The company's Cal.com admin pastes the client ID and secret into **Settings → Admin → Apps → Conferencing → Zoom** themselves, so nothing is handed over. Redirect URL: `https://book.acme.example/api/integrations/zoomvideo/callback`.

### The notetaker's Zoom app

Only for a workspace that runs the notetaker (see its licence note in [docs/NOTETAKER.md](NOTETAKER.md#licence)), and only if the company meets on Zoom (`zoom` in `NOTETAKER_PLATFORMS`).

1. **Create:** Develop → Build App → **General App**. Under **Basic Information**:
   - **App name:** "Acme Notetaker". It must match the name the bot joins as (`NOTETAKER_BOT_NAME`, default "<COMPANY_SHORT> Notetaker").
   - **Management:** User-managed.
   - **OAuth redirect URL:** `https://notetaker.example.com/zoom/callback` (the server operator gives the exact host, `NOTETAKER_HOST`). Add the same address to the **OAuth allow list**.
2. **Features → Embed → Meeting SDK:** on.
   - **"Are you developing a meeting bot or AI notetaker use case?"** on.
   - "Request anonymous join exception": off. "Use device OAuth": off.
3. **Scopes:** add `user:read:user` and `user:read:token`, nothing else.
4. **App Credentials:** copy the **Development** client ID and client secret.
5. **Hand over:** the client ID and secret.
6. **For meetings hosted outside the company's Zoom account:** submit the app for review (answers: [docs/NOTETAKER.md](NOTETAKER.md#zoom-app-review-answers-for-the-form)). Zoom's form asks for four public pages; the server operator makes them (below). Once approved, hand over the **Production** client ID and secret and enter them the same way.

**Enter it (server operator),** with the secret in the clipboard:
```bash
pbpaste | ssh server.example.com 'cd /opt/oss && scripts/notetaker-sync.sh --zoom-app acme <client id>'
```

It stores `NOTETAKER_ZOOM_CLIENT_ID` and `NOTETAKER_ZOOM_CLIENT_SECRET` in the workspace's `.env`, then syncs: the workspace's notetaker project gets this app, and its Notetaker page's **Connect Zoom** uses it. Switching apps disconnects everyone's Zoom in that workspace; each person clicks **Connect Zoom** once more. The sync output names each workspace's Zoom app.

**The public pages for Zoom's review (server operator),** on the notetaker's server:

1. In `/opt/oss/notetaker/gateway/pages/`, copy each template to the workspace's name: `example-privacy.html` to `acme-privacy.html`, and the same for `example-terms.html`, `example-support.html` and `example-docs.html`.
2. Edit each copy: replace "Example Co", `example.com` and every `<…>` placeholder with the company's details.
3. Check they're served: `curl -sI https://notetaker.example.com/acme/privacy` should answer `200`. Do the same for `/acme/terms`, `/acme/support` and `/acme/docs`. No restart is needed.

These four addresses go in Zoom's form. Booking's own Zoom app uses `example-booking-*.html` the same way, served at `/acme/booking/privacy` and so on.

A workspace without its own app uses the server's app (`ZOOM_CLIENT_ID` in `notetaker/.env`) if the server has one; the sync says which it uses. With neither, Connect Zoom says Zoom isn't set up for the workspace; Google Meet and Teams still work.

---

## 3. Unsplash

The home page shows a photo of the day from Unsplash, loaded through the server. Unsplash's free key allows 50 requests an hour, enough for one workspace.

Done by someone at the company:

1. Go to [unsplash.com/developers](https://unsplash.com/developers) and click **Register as a developer** (or sign in), using a company address.
2. **Your apps → New Application.** Accept the API use and guidelines, then name it, e.g. "Acme Launcher", with a one-line description ("Photo of the day on our staff home page").
3. On the app's page, under **Keys**, copy the **Access Key**. The Secret Key isn't needed.
4. **Hand over:** the Access Key and the app's name.

**Enter it (server operator),** with the Access Key in the clipboard:
```bash
pbpaste | ssh server.example.com 'cd /srv/workspaces/acme && scripts/set-unsplash.sh --app-name acme_launcher'
```

`--app-name` is the app's name in lower case with `_` for spaces; Unsplash's referral links on each photo carry it. The script stores `UNSPLASH_ACCESS_KEY` and `UNSPLASH_APP_NAME` and restarts `launcher-photos`, which fetches the month's photos with the new key (`docker compose logs launcher-photos` says what it got).

**No key:** the home page shows its built-in illustration and people can't search for their own theme. That's a fine default. To go back to it: `scripts/set-unsplash.sh --off` in the workspace folder. Photos fetched with an earlier key are dropped when the key changes or is removed.

---

## Checklist for the company

- [ ] **Mail:** SES identity (or provider domain) verified for `mail1.<domain>`, DMARC record added, production access granted; SMTP login in the shared item, with the server name and From address.
- [ ] **Booking's Zoom app:** made, and its keys pasted into Booking (Cal.com admin).
- [ ] **Notetaker's Zoom app** (if the workspace has the notetaker and uses Zoom): client ID and secret in the shared item.
- [ ] **Unsplash** (optional): Access Key and app name in the shared item.
