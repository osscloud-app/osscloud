# Email marketing (Mautic)

Campaigns, segments, forms, pop-ups (focus items) and dynamic web content for the company's websites. Replaces Mailchimp and ActiveCampaign. Lives at `MKT_HOST`: `mkt.<DOMAIN>`, or `go.<company domain>` with `--company-domain` (a `scripts/new-workspace.sh` option, see [INSTALL.md](../INSTALL.md)). Profile `marketing`. Sign-in is through Authentik.

Bulk mail goes out through the company's own Amazon SES account, from a sending subdomain of its own: `news1` on this page. The image adds an SES mailer, a captcha plugin (Cloudflare Turnstile, hCaptcha, reCAPTCHA) and daily sending limits.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Email marketing (Mautic) for one workspace of this stack, following docs/apps/marketing.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss). Then ask for each value under "What you need first" on that page, one at a time, except keys and passwords. Explain each value in a sentence. Ask me whether to set up the address check and the CRM sync too.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way. The address-check key goes in with the page's pbpaste or CSV form. The CRM sync starts in dry run: show me its report and wait for my OK before --live.

When it's done:
- check the "Check it worked" list on the page;
- list the DNS records and AWS steps the company still has to do;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app (bulk mail through Amazon SES, daily limits, website forms with Turnstile), how the CRM sync works, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me finish setting up our email marketing app (Mautic). It's already installed, and I'm signed in to it in this browser as an admin.

First ask me for:
- the Mautic address (for example go.acme.example);
- the bulk sending subdomain (for example news1.acme.example);
- the From name and address (for example Acme <hello@news1.acme.example>);
- the Reply-To address: a mailbox someone reads, ideally one connected to our CRM or help desk;
- our postal address for email footers;
- our AWS region and SNS topic ARN for bounces, if we send through Amazon SES;
- whether we use Cloudflare Turnstile on our website forms.

Then, in Mautic:
1. Settings (gear) → Configuration → Email Settings. Set the mailer DSN: scheme mautic+ses+api, host default, options region=<region> and sns_topic_arn=<topic ARN>. Stop and let me type the access key ID (user) and secret (password) myself. Set the From name and address and the Reply-To address. Save, then send the test email and tell me whether it arrived.
2. In the same Email Settings, under Segment Email Sending, set "Segment emails per day" to 50 for now. In Configuration → Campaign Settings, set "New contacts per campaign per sending day" to 50.
3. Settings → Categories: make sure a campaign category named "Daily limit" exists.
4. Check that every form asks for first name, last name and email, all required. List the ones that don't and ask before changing them.
5. Make sure each email's footer has our postal address and an unsubscribe link. List any email missing them and ask before changing it.
6. If we use Turnstile: Settings → Plugins → Cloudflare Turnstile. Let me paste the site key and secret key myself, then publish the plugin. Don't add the Turnstile field to any form yet: tell me it goes on only after our website sends the token, and that the assistant can add it then.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Host:** `MKT_HOST`. The default, `mkt.<DOMAIN>`, needs nothing else. With `--company-domain` it's `go.<company domain>`, and the company adds its CNAME to `server.<base>` from the workspace's Next list ([INSTALL.md](../INSTALL.md), Server steps, step 8).
- **The websites** that show Mautic forms, pop-ups or dynamic content: `MKT_EMBED_ORIGINS`, space-separated (e.g. `https://acme.example https://www.acme.example`). `new-workspace.sh` fills it from `--company-domain`.
- **A bulk sending subdomain** the company doesn't use already, with a number: `news1` (then `news2`, `news3` if one is burned). It's separate from the transactional `mail1` ([INSTALL.md](../INSTALL.md), Server steps, step 9, and Best practices).
- **In the company's AWS account** (Amazon SES), made by someone at the company: the verified `news1` identity, an SNS topic for its bounces and complaints, and an IAM user with an access key that can send only as `@news1`. The steps are under [Bulk mail](#bulk-mail-amazon-ses).
- **Optional, address check:** a second IAM user that can only check addresses, as an access-key CSV.
- **Optional, Turnstile:** a free Cloudflare Turnstile widget for the website's hostnames and the Mautic host.
- **Optional, CRM sync:** the CRM and Automations apps, the CRM's API key for provisioning (`PROVISION_TWENTY_API_KEY`), the email of the CRM member who gets the tasks, and the ids of the forms, segments, stages and campaigns it should follow (Server steps, step 6).
- **For the address check, and for the CRM sync's bookings:** the AI assistant set up in this workspace ([assistant.md](assistant.md)).

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Run `scripts/gen-secrets.sh --add-missing`, so `.env` has Mautic's settings and fresh secrets. Make sure `marketing` is in `COMPOSE_PROFILES` and `MKT_EMBED_ORIGINS` is set, then run `docker compose up -d`.
2. Run `scripts/setup-mautic.sh`. It does five things:
   - installs Mautic;
   - turns on SAML sign-in through Authentik;
   - sets its CORS origins from `MKT_EMBED_ORIGINS`;
   - sets its default time zone from `TIME_ZONE`;
   - makes the unsubscribe link open a page with an unsubscribe button, so an email scanner that opens every link doesn't unsubscribe anyone.

   It's safe to re-run.
3. Run `scripts/setup-provisioning.sh`, so People can give Email marketing.
4. **After changing `MKT_EMBED_ORIGINS`:** run `docker compose up -d caddy` and `scripts/setup-mautic.sh` again. Caddy lets those sites frame Mautic's form replies, and Mautic accepts their tracking calls.
5. **Optional, address check** for contacts Claude adds: on your workstation, with the IAM access-key CSV (or its text in the clipboard), run:
   - `scripts/set-email-check.sh <workspace> <access-keys.csv> <ssh-host> <region>`, or
   - `pbpaste | scripts/set-email-check.sh <workspace> - <ssh-host> <region>`.

   Then run `docker compose up -d mcp` in the workspace folder. This needs the AI assistant.
6. **Optional, CRM sync.** How it behaves is under "How it works".
   1. Check that `crm`, `marketing` and `flows` are in `COMPOSE_PROFILES`, `PROVISION_TWENTY_API_KEY` is set (`scripts/set-key.sh --check PROVISION_TWENTY_API_KEY`), and `scripts/setup-provisioning.sh` has run.
   2. Set the `CRM_SYNC_*` values in `.env`. Empty means not used, or the default. The ids come from Email marketing's lists of forms, segments, stages and campaigns.
      - **Needed:** `CRM_SYNC_ASSIGNEE`, the CRM member who gets the tasks, and at least one of `CRM_SYNC_FORMS`, `CRM_SYNC_SEGMENTS`, `CRM_SYNC_MIN_STAGE` or `CRM_SYNC_EMAILED_CATEGORIES`. Without one of those, only contacts tagged `crm` by hand reach the CRM.
      - **Usually set:** `CRM_SYNC_STOP_CATEGORIES` or `CRM_SYNC_STOP_CAMPAIGNS` (series that stop when someone responds), `CRM_SYNC_TASK_STAGE` and `CRM_SYNC_WON_STAGE`.
      - **Optional:** the rest in `.env.example`, such as `CRM_SYNC_DEAL_BOOKINGS` (needs the AI assistant), `CRM_SYNC_TYPES` and `CRM_SYNC_CLICK_CALLS`.
   3. **With `CRM_SYNC_DEAL_BOOKINGS`:** in the CRM, Settings → Data model → Opportunities → Stage, add an option named Lost (value `LOST`). The CRM has no such stage of its own. Or set `CRM_SYNC_LOST_CRM_STAGE` to the stage the company uses for lost deals.
   4. **Optional, reading replies and signatures:** with the Anthropic key in the clipboard, `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh CRM_SYNC_ANTHROPIC_API_KEY'`.
   5. Run `scripts/setup-crm-sync.sh`. It adds:
      - the CRM fields (including Status, and Type when `CRM_SYNC_TYPES` is set);
      - the view;
      - the Email marketing field `crm_id`;
      - the stop categories;
      - the help desk webhook.

      It starts in dry run: nothing is written, and `scripts/setup-crm-sync.sh --report` shows what each pass would do.
   6. When the report looks right, run `scripts/setup-crm-sync.sh --live`.

   After changing a `CRM_SYNC_*` value, run `scripts/setup-crm-sync.sh` again. `--off` stops both workflows; what's already in the CRM stays.

### Check it worked

- `https://<MKT_HOST>` signs a person who has Email marketing in People straight in through Authentik.
- A Mautic form on one of the `MKT_EMBED_ORIGINS` sites submits and shows its thank-you message.
- With the address check: the `mcp` log says the email check is on.

</details>

<details>
<summary><b>In the app</b></summary>

### Bulk mail (Amazon SES)

Set up bulk mail on its own subdomain (`news1`):

1. In SES, verify `news1.<company domain>` like the transactional identity: Easy DKIM, MAIL FROM `send.news1.<company domain>`, `_dmarc.news1`. Send its bounce and complaint notifications, with original headers, to an SNS topic of their own. Subscribe `https://<MKT_HOST>/mailer/callback` to that topic over HTTPS; Mautic confirms the subscription itself.
2. Make an IAM user with an access key. Its policy allows `ses:SendEmail` and `ses:SendRawEmail` only with `ses:FromAddress` `*@news1.<company domain>`, plus `ses:GetAccount`.
3. In Mautic, Configuration → Email Settings:
   - DSN scheme `mautic+ses+api`;
   - user and password: the access key ID and secret;
   - host `default`;
   - options `region=<region>` and `sns_topic_arn=<topic ARN>`.

   Set the From and Reply-To there too.
4. Optional, Amazon SES only: block mail to bad addresses before it's sent.
   - **Every send (Auto Validation):**
     - Make a configuration set for the bulk identity and turn on its Auto Validation (override the account setting, threshold "SES managed").
     - Make it the identity's default configuration set. Leave Auto Validation off at the account level, so transactional mail isn't affected.
     - SES then suppresses a send to an address that fails. It reports it as a permanent bounce (`EmailValidationSuppressed`) that doesn't count toward the account's bounce rate.
     - If the identity's notifications don't carry the configuration set's Bounce events, send those to the bulk SNS topic too, so Mautic marks the contact Do Not Contact.
   - **Contacts Claude adds:**
     - Make an IAM user whose policy allows only `ses:GetEmailAddressInsights`, and create an access key. Store it with `scripts/set-email-check.sh` (Server steps, step 5).
     - Claude's `marketing_create_contact` and `marketing_import_contacts` then check each address first.
     - **Undeliverable, throwaway or made-up address:** still saved, but marked Do Not Contact (reason Manual, with why), tagged `email-check-failed` and kept out of the segment. Contacts with that tag aren't checked again.
     - **Risky address** (might not be delivered, might be made up, role addresses like `info@`): added, and flagged in Claude's answer.
     - SES can't tell whether a mailbox exists on domains whose mail server accepts or hides every address (Google Workspace, for example). A made-up address there is only flagged.
     - Each check costs about $0.01.
5. Warm the bulk subdomain up before the first campaign:
   - Start at 50–100 emails a day, to contacts who have engaged recently.
   - Double the volume every few days, as long as bounces and complaints stay under 1%.
   - Expect 4–6 weeks to reach thousands a day.
   - Mail to your own addresses doesn't count: it builds no reputation.

### Daily limits

Two limits keep a warm-up on schedule. Both are off at 0.

- **Segment emails:** Configuration → Email Settings → Segment Email Sending, **Segment emails per day**. At most that many segment emails go out in any 24 hours, counted across all segment emails, sent every hour at 30 past. The Send button in the email list shows a notice instead, so sending happens only on schedule.
- **Campaigns:** Configuration → Campaign Settings, **New contacts per campaign per sending day**. Only campaigns in the category **Daily limit** are limited. They take new contacts from their segments only on days their first email can go, before its hours end, and no more than the limit a day. The rest join later. Contacts already in a campaign carry on as scheduled, so a campaign's total volume keeps growing as follow-ups add up.

### Forms on the website, and Turnstile

- Forms, focus items (pop-ups) and dynamic web content work only on the sites in `MKT_EMBED_ORIGINS`.
- **Give every public form a honeypot.** It's a hidden field that people never see and spam bots fill in; Mautic refuses any submission that fills it. Ask the assistant (for example "add a honeypot to form 4"): it adds a field labelled **Homepage**, alias `homepage`, before the submit button. It needs no keys and works on its own.
- **Optional: block form spam with Cloudflare Turnstile.**
  1. In Cloudflare, add a Turnstile widget (free) for the website's hostnames and the Mautic host.
  2. In Mautic, Settings → Plugins → **Cloudflare Turnstile**: enter the site key and secret key, and publish it. Until then Mautic refuses a Turnstile field, and so does the assistant.
  3. For a form on the company's own website, render Turnstile inside the form so its token posts as `cf-turnstile-response`. A form on a Mautic landing page shows the widget itself, so skip this step for those.
  4. Then ask the assistant to add the Turnstile spam check to each form (for example "add Turnstile and a honeypot to forms 4, 5 and 6"). It adds a **Spam check** field, alias `turnstile`, before the submit button. From then on Mautic refuses submissions without a valid token, so do this only after the website sends one.

</details>

<details>
<summary><b>How it works</b></summary>

### CRM sync

Copies sales contacts from Email marketing (Mautic) into the CRM (Twenty), with what they did, and takes people out of email series when they respond. It runs every 5 minutes in n8n (workflows "CRM sync" and "CRM sync · help desk replies"). It's off until it's set up in a workspace (Server steps, step 6).

- **Who gets a CRM person:** contacts who:
  - fill in a form in `CRM_SYNC_FORMS`;
  - are in a segment in `CRM_SYNC_SEGMENTS`;
  - reach the stage `CRM_SYNC_MIN_STAGE` or higher;
  - are sent an email by a campaign in a category named in `CRM_SYNC_EMAILED_CATEGORIES`;
  - or are tagged `crm` by hand.

  They get a person, a company matched by email domain (not for free-mail addresses), and a "Marketing history so far" note. Others stay in Email marketing until they qualify.
- **Companies for everyone in the CRM:** each pass, anyone in the CRM with a work email and no company, however they were added (by hand, by the assistant), is linked to the company for their email's domain, made if missing. Free-mail addresses are left alone. Each email address is linked once, so a company someone clears by hand stays cleared until the email changes.
- **Fields on the person:** marketing stage, points, last activity, lead source, emails opened (how many different emails), email clicks, last opened, last clicked, warm, unsubscribed, and a link to the contact in Email marketing. The People view "Warmest first" sorts by clicks, then opens.
- **Notes:** one per form fill, download, link click in an email, and stage change. Opens and page visits only update the fields.
- **Tasks** go to `CRM_SYNC_ASSIGNEE`, due the next day:
  - when someone turns warm (`CRM_SYNC_HOT_CLICKS` clicks, default 1, or `CRM_SYNC_HOT_OPENS` different emails opened, default 2);
  - when they reach `CRM_SYNC_TASK_STAGE`;
  - when a series is stopped.

  With `CRM_SYNC_CLICK_CALLS=yes`, a click on a link in an email from a campaign in `CRM_SYNC_EMAILED_CATEGORIES` makes a "Call: <name> clicked "<email>"" task, due that day, once per email. For those clicks it takes the place of the warm task. A contact who has unsubscribed gets no call task.
- **Email scanners:** some company mail systems open every link in an email seconds after it arrives. Clicks within `CRM_SYNC_SCANNER_SECONDS` (default 120; 0 = off) of the email being sent are skipped: no note, no click count and no task.
- **Tasks in chat** (optional, `CRM_SYNC_CHAT_CHANNEL`): each new task is also posted to that chat channel by the CRM bot, with the title linking to the task in the CRM, a mention of the assignee and the task's details, without link previews. Setup makes the channel (public) if it isn't there, adds the bot to it, and keeps its token in `CRM_SYNC_CHAT_TOKEN`. Add the team to the channel in Chat. A failed post leaves the task as it is and shows in `--report`.
- **Outstanding tasks email** (optional, `CRM_SYNC_REMIND_TO`, addresses comma-separated): on weekdays at 8:00 in the workspace's time zone, one email to those addresses lists the sync's tasks still To do more than `CRM_SYNC_REMIND_HOURS` (default 48) after they were made, oldest first: each task's title linking to it in the CRM, when it was made, days outstanding, who it's assigned to, phone and email. Tasks In progress or Done are left out; no email is sent when none qualify, and a task stays in it each day until it's moved. It uses the workspace's brand colours and logo (People > Branding) and its outgoing mail (`SMTP_*`).
- **Stopping series:** two kinds of campaigns stop: those in `CRM_SYNC_STOP_CAMPAIGNS`, and every campaign in a category named in `CRM_SYNC_STOP_CATEGORIES` (setup makes the categories). They stop for anyone who:
  - writes to the help desk;
  - emails someone whose Gmail is connected in the CRM;
  - fills in a form (except forms in `CRM_SYNC_STOP_IGNORE_FORMS`, and not the campaign that form starts);
  - or is a guest on a new event in a calendar connected in the CRM.

  They're removed from the campaign by hand, so its segment doesn't add them back. They're tagged `event:replied`, `event:responded` or `event:meeting`. Automatic replies (out of office, bounces) are ignored.
- **Reading replies** (optional, `CRM_SYNC_ANTHROPIC_API_KEY`): a reply from an Email marketing contact, to a connected mailbox or the help desk, is read by Claude (Haiku), with quoted history left out.
  - A no thanks stops the series as above, adds the tag `event:declined` and a CRM note "Declined: <name>" saying no reply is needed, and makes no follow-up task.
  - A request to stop emailing also marks the contact Do Not Contact for email and adds `event:unsubscribe`.
  - An automatic reply Claude spots (out of office, left the company) stops nothing.
  - Any other reply makes the usual follow-up task, with what the sender said.

  Without the key, or if Claude can't be reached, every reply makes the task. Mailboxes need sharing set to **Everything** for the text to be visible.
- **Help desk names:** when someone writes to the help desk and their help desk contact is named after their email address (a form email gives no name), the sync sets their first and last name from Email marketing.
- **Won deals:** an opportunity that reaches `CRM_SYNC_WON_CRM_STAGE` (default `CUSTOMER`) puts its point of contact on the stage `CRM_SYNC_WON_STAGE` in Email marketing.
- **New people per pass:** at most `CRM_SYNC_BATCH` (default 50), added in the first 2½ minutes of a pass; the rest follow in the next passes. CRM calls are kept to 80 a minute. A call the CRM turns away for going over its limit is tried again after 20 seconds.
- **Bookings:** a booking on a booking page listed in `CRM_SYNC_DEAL_BOOKINGS` (its slug, any owner) does five things:
  - adds the guest to Email marketing and the CRM;
  - puts them on the stage `CRM_SYNC_DEMO_STAGE` (never lower);
  - stops their series;
  - makes one "Demo booked" task with the booking form's answers;
  - unless they're already a customer or have an open opportunity (one not at `CRM_SYNC_WON_CRM_STAGE` or `CRM_SYNC_LOST_CRM_STAGE`, default `LOST`), opens an opportunity named after their company (or them) and the booking page, at `CRM_SYNC_DEAL_STAGE` (default `MEETING`), with a note.

  A cancelled booking adds a note to that opportunity. Bookings are read through the assistant's booking workflow, so the assistant must be on (`scripts/setup-mcp.sh`).
- **Status** (people and companies: Lead, Customer, Former customer, Partner):
  - A new person starts with their company's status, or Customer if they're at `CRM_SYNC_WON_STAGE`, else Lead. Companies the sync makes start as Lead.
  - A company set to Customer moves its people to Customer, puts them on `CRM_SYNC_WON_STAGE` and takes them out of the stopped series, without a task. So does Customer on a person.
  - A contact reaching `CRM_SYNC_WON_STAGE` in Email marketing, or a won opportunity, makes the person and their company Customer.
  - Former customer, Partner and Lead never move the marketing stage down.
  - The assistant can set a company's status (`crm_set_company_status`).
- **Email signatures** (optional, `CRM_SYNC_ANTHROPIC_API_KEY`): Claude (Haiku) reads the emails that CRM people send to a mailbox connected in the CRM, for the sender's own signature. Quoted replies are left out.
  - **Filled when empty:** the person's job title, direct or mobile phone, personal LinkedIn (`/in/` links only) and city; the company's LinkedIn page, and its website when it matches the email domain; and the Email marketing contact's position, phone, mobile and city.
  - **Never overwritten:** a different value goes into a note, as do office and main numbers. Fax numbers and other social links are ignored.
  - **How much it reads:** up to 20 people a run. A person is read again only when a newer email has a changed signature. The first run looks back `CRM_SYNC_ENRICH_DAYS` (default 90).
  - **Phone numbers:** one written without a country code gets `CRM_SYNC_PHONE_CALLING_CODE` (for example `+44`); with that unset, such numbers go into the note instead. If the CRM refuses a number, the other details are still filled and the number goes into the note.
  - Mailboxes need sharing set to **Everything** for the text to be visible.
- **Type** (optional):
  - `CRM_SYNC_TYPES` lists the choices for a Type field on people and companies. `CRM_SYNC_TYPE_FIELD` names the Email marketing contact field that holds the same choices (by label).
  - A change on either side is copied to the other within a pass. If both changed, the newer edit wins. Clearing it in the CRM clears it in Email marketing.
  - Contacts with no type get one from `CRM_SYNC_SEGMENT_TYPES` (segment id:type), written to both sides.
  - If a segment filters on that field and feeds a campaign, exclude the segments you map here, or their members join that campaign.

For replies to reach the sync, the series' emails must be sent from (or reply to) a mailbox connected in the CRM, or the help desk's support address. To tell automatic replies apart, the sync needs to see email subjects. In the CRM, set each connected mailbox's sharing to **Subject** or **Everything** (Settings → Accounts). With subjects hidden, every reply stops the series, and the task says the subject couldn't be checked.

A new email series stops on responses when it's in one of the stop categories: pick the category when creating the campaign in Email marketing.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Keep bulk mail on its own numbered subdomain.**
  - Use `news1`, never the company's main domain or the transactional `mail1`. A burned bulk subdomain then never takes sign-in links and invoices down with it.
  - Keep `news2` and `news3` unused as spares.
  - Pick a name the company doesn't already use for other mail.
- **Give the bulk identity its own SNS topic, IAM user and policy.** The policy lets the key send only as that subdomain.
- **Check authentication on a real send.** In Gmail, open ⋮ → Show original: SPF, DKIM and DMARC should all say PASS.
  - Passing doesn't guarantee the inbox; a new subdomain still has to earn its reputation.
  - Make sure the DMARC report address (`rua=`) exists, or the reports bounce.
- **Warm up slowly, and let the daily limits enforce it.**
  - Start low and raise the limits by hand every few days while bounces and complaints stay under 1%.
  - Put outreach campaigns in the **Daily limit** category.
  - Remember that follow-up emails aren't limited, so a campaign's daily volume grows for weeks after its new-contact limit is set.
- **Turn on SES Auto Validation for the bulk configuration set only.** At the account level it would also hold back transactional mail.
- **Every email needs the company's postal address and an unsubscribe link in its footer.** Mailbox providers and the law expect both. The image builds each email's plain-text part from its HTML.
- **Set Reply-To to a mailbox someone reads.** Ideally it's one connected to the CRM or the help desk, so replies reach the CRM sync and stop the series.
- **Ask for first name, last name and email on every form, all required.** The CRM and the help desk then get real names instead of email addresses.
- **Use the redirect action on focus-item (pop-up) forms.** A pop-up form has no box for its thank-you message, so Mautic falls back to a browser alert. Redirect to a thank-you landing page instead.
- **Add the Turnstile field only after the website sends the token.** From then on, forms without a token are refused. A honeypot can go on any public form at once.
- **Make dynamic web content and point triggers in Mautic's own screens.** Mautic's API strips the HTML from dynamic web content. It also saves point-action settings empty, so a point rule made that way fires on every form, page or asset.
- **Stages only move up.** Mautic never moves a contact to a lower stage.
- **Don't stop a series for low-intent forms.** List newsletter sign-ups and downloads in `CRM_SYNC_STOP_IGNORE_FORMS`, so a second download doesn't end a sales series.
- **Keep outreach segments apart from welcome-series segments.** Exclude one from the other, or people join both.
- **Start the CRM sync in dry run** and read `--report` before `--live`.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **A form on the website submits but shows no thank-you message** (or no download): the site isn't in `MKT_EMBED_ORIGINS`. Add it, then run `docker compose up -d caddy` and `scripts/setup-mautic.sh`.
- **A pop-up form fails with "Variable fieldSettings does not exist":** the workspace runs an old image. The stack's Mautic image passes plugin fields' settings to pop-ups, so update the workspace to the current release.
- **Bounces don't mark contacts Do Not Contact:** check the SNS topic's HTTPS subscription to `https://<MKT_HOST>/mailer/callback` is confirmed, and that the identity sends Bounce and Complaint there with original headers.
- **Emails sit unsent with a daily limit on:** segment emails go out only at 30 past each hour, and only within the day's limit. Campaign emails in the Daily limit category wait for their first email's days and hours.
- **Every reply stops a series, even out-of-office:** the CRM can't see email subjects. Set the connected mailbox's sharing to Subject or Everything.

</details>
