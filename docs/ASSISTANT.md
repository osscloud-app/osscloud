# AI assistant

With this connector, people can chat in Claude, ChatGPT, Microsoft Copilot Studio or VS Code and have it read and change data across their workspace's apps. Some examples:

- "Who is ann@globex.example and what do we have on her?"
- "Add a note on her CRM record about today's call, and a follow-up task for Friday."
- "Turn help desk ticket K7Q2MX into a Projects issue in Onboarding, linked back to the ticket."
- "What has Globex booked this month?"
- "Draft an invoice for Globex for 2 hours of consulting at 150."
- "Post a short summary in #sales."
- "Is anything down on the status page?"
- "What social posts are waiting for approval? Check them against our rules." Then: "Approve 1 and 3, reject 2."
- "Draft a LinkedIn and an X post about our new guide at https://acme.example/guide." Then: "Schedule 1 in the queue and 2 on Tuesday at 9."

Each person signs in with their work account. The AI app only gets the apps they have in People. The code is in `stack/mcp/`.

## Switch it on (per workspace)

1. Add `assistant` to `COMPOSE_PROFILES` in `.env`, and run `scripts/gen-secrets.sh --add-missing` to get `MCP_OIDC_SECRET`, the other AI apps' `MCP_*_OIDC_SECRET`, `MCP_N8N_SECRET` and `MCP_CALCOM_DB_PASSWORD`. To turn an AI app off, leave its secret empty. `MCP_HOST` defaults to `mcp.<DOMAIN>`. The front door's wildcard already covers it, so no DNS or edge change is needed.
2. Run `scripts/setup-mcp.sh`. It:
   - restarts Authentik if needed, so it picks up the AI apps' sign-in clients;
   - makes the Assistant bot in Chat;
   - switches on Email marketing's API and makes its `mautic-api` user, so the Email marketing tools work with or without Automations;
   - sets up Booking's read-only access through n8n;
   - starts the server;
   - lists the keys still missing.
   
   After an Authentik restart, check that its blueprints applied: in Authentik's admin page (`https://auth.<domain>/if/admin/`), open System → Blueprints and check that "OSS stack - app SSO" and "OSS stack - provisioning" were last applied just now. That page answers only on the tailnet: see [Admin pages](OPERATIONS.md#admin-pages). The script stops and says so if the client isn't there.
3. Make the missing keys and store each one from the clipboard with `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh <NAME>'`, then run `docker compose up -d mcp`. An app without its key simply has no tools.

   | App | Key | Where to make it |
   |---|---|---|
   | CRM | `TWENTY_API_KEY` | Twenty → Settings → APIs & Webhooks (the notetaker uses the same key) |
   | Projects | `PLANE_TOKEN`, `PLANE_WORKSPACE` | Plane, as a workspace admin → Profile settings → API tokens; the slug is in the URL (`pm.<domain>/<slug>/…`) |
   | Sign | `DOCUMENSO_API_TOKEN` | Documenso → Team settings → API tokens |
   | Status page | `KENER_API_KEY` | Kener → Manage → API keys |
   | Automations | `N8N_API_KEY` | n8n → Settings → n8n API |

   The help desk, Invoices, email marketing, Chat, Booking, Notetaker (`NOTETAKER_KEY`, as the launcher uses it) and People use keys the stack already has.
4. In People, give "AI assistant" to whoever should use it.

## Connect an AI app (each person, once)

The assistant works in Claude, ChatGPT, Microsoft Copilot Studio and VS Code. Each app has its own address and OAuth client; a connection made for one app doesn't work at another's address. `scripts/setup-mcp.sh` prints each app's details, and `scripts/setup-mcp.sh --show-secret <app>` prints only that app's client secret (`claude`, `chatgpt`, `copilot` or `vscode`). An app whose secret is empty in `.env` can't sign in.

| App | Connector URL | Client ID | Client secret in `.env` |
|---|---|---|---|
| Claude (web, desktop, mobile, Claude Code) | `https://mcp.<domain>/mcp` | `mcp` | `MCP_OIDC_SECRET` |
| ChatGPT | `https://mcp.<domain>/chatgpt` | `mcp-chatgpt` | `MCP_CHATGPT_OIDC_SECRET` |
| Microsoft Copilot Studio | `https://mcp.<domain>/copilot` | `mcp-copilot` | `MCP_COPILOT_OIDC_SECRET` |
| VS Code (GitHub Copilot) | `https://mcp.<domain>/vscode` | `mcp-vscode` | `MCP_VSCODE_OIDC_SECRET` |

Add one connector per workspace (Acme and Globex separately). The app opens the workspace's sign-in page and asks for consent. After that the connector stays signed in, renewing its sign-in for up to 30 days at a time.

### Claude

In Claude: Settings → Connectors → Add custom connector. Enter the URL, choose "Use your own OAuth client", and enter the client ID and secret. For a team or enterprise plan, an owner can add the connector once for everyone, and each person still signs in themselves.

In Claude Code, add it with the same client. It asks for the secret, and keeps it in the keychain:

```bash
claude mcp add --transport http --client-id mcp --client-secret --callback-port 33418 globex https://mcp.<domain>/mcp
```

Then run `/mcp` → the server → Authenticate, and sign in in the browser. Its callback, `http://localhost:33418/callback`, is allowed. Authentik accepts any localhost port, so another `--callback-port` works too.

### ChatGPT

Custom MCP apps need ChatGPT's developer mode, which only some plans have; turn it on in ChatGPT's settings. Then add a custom app (connector):

- **MCP server URL:** `https://mcp.<domain>/chatgpt`
- **Authentication:** OAuth. In the advanced OAuth settings, enter the client ID and secret, and leave the registration URL empty.

ChatGPT's callback (`https://chatgpt.com/connector_platform_oauth_redirect`, or `https://chatgpt.com/connector/oauth/<id>`) is already allowed.

### Microsoft Copilot Studio

In the agent, add a tool and choose Model Context Protocol:

- **Server URL:** `https://mcp.<domain>/copilot`
- **Authentication:** OAuth 2.0, type **Manual**
- **Client ID** and **Client secret**
- **Authorization URL:** `https://auth.<domain>/application/o/authorize/`
- **Token URL template** and **Refresh URL:** `https://auth.<domain>/application/o/token/`
- **Scopes:** `openid email profile offline_access`

Copilot Studio's callback on `https://global.consent.azure-apim.net/redirect/…` is already allowed. Each person then creates their own connection when the agent first uses a tool.

### VS Code (GitHub Copilot)

Add an HTTP MCP server (Command Palette → **MCP: Add Server**) with the URL `https://mcp.<domain>/vscode`. When it starts, VS Code asks for the client ID and secret, because the server offers no automatic client sign-up, and keeps the secret in its secret storage. Then sign in in the browser. VS Code's callbacks (`http://127.0.0.1:33418/` and `https://vscode.dev/redirect`) are allowed; any local port works.

## What the assistant can do

Tools show only for apps the person has in People. **Bold** ones change something. Each one needs your yes, word for word: the assistant shows what will change, asks, and passes your reply with the call. The server refuses a change without one. Nothing is deleted, except a marketing campaign that is inactive and that no contact has ever entered.

| App | Tools |
|---|---|
| Everywhere | `lookup_contact`: one answer from CRM, help desk, bookings, invoices, signing and marketing |
| CRM | `crm_search`, `crm_get`, **`crm_create_person`**, **`crm_create_company`**, **`crm_add_note`**, **`crm_create_task`** (assigned to you, or to the CRM member you name), **`crm_create_opportunity`**, **`crm_set_company_status`**, **`crm_set_opportunity_stage`**, `crm_list_tasks` (open tasks, yours by default, or a member's, everyone's or unassigned, soonest due first), **`crm_update_task`** (mark done, move the due date, hand on, rename) |
| Help desk | `helpdesk_search`, `helpdesk_get_conversation`, `helpdesk_search_articles`, **`helpdesk_add_private_note`**, **`helpdesk_add_customer_note`**, **`helpdesk_set_status`**, **`helpdesk_assign`** |
| Booking | `booking_list` (your bookings; Booking admins see everyone's), `booking_event_types` (with links to send) |
| Invoices | `invoice_find_client`, `invoice_list`, `invoice_get`, **`invoice_create_client`**, **`invoice_create_draft`**, **`quote_create_draft`** |
| Sign | `sign_list_templates`, `sign_list_documents`, **`sign_create_draft`** |
| Projects | `projects_list`, `projects_search_issues`, `projects_get_issue`, **`projects_create_issue`**, **`projects_comment`**, **`projects_add_link`**, **`projects_set_state`**, **`projects_update_issue`** (title, description, priority, due date, assignees and labels by name) |
| Chat | `chat_list_channels`, `chat_read_channel` (your channels only), **`chat_post`** (as the Assistant bot, saying it's from you) |
| Email marketing | Contacts, segments, emails, campaigns, forms, assets (files to download), landing pages, categories and contact fields: see [Email marketing tools](#email-marketing-tools) below |
| Tables | `tables_list`, `tables_describe`, `tables_find_records`, **`tables_add_record`**, **`tables_update_record`**, **`tables_create_table`**, **`tables_add_field`**, **`tables_update_field`** (name and description), **`tables_add_choices`**. Anyone in the Tables space can read; Owners, Creators and Editors can add and change records; Owners and Creators can make tables and add or change fields. No tool deletes records, fields or tables, or changes a field's type |
| Links (`links` profile) | `links_find`, `links_stats` (clicks by day, site and country, for a link or a tag such as a campaign), `links_qr` (a PNG QR image), **`links_create`** (optional custom code, title and tags), **`links_update`** (destination, title or tags; the short link stays) |
| Status page | `status_current`, `status_incidents`; status page admins: **`status_create_incident`**, **`status_update_incident`** |
| Automations (workspace admins) | `automation_list`, **`automation_run`** |
| People (workspace admins) | `people_list`, `people_get` (read only) |
| Deal rooms (`rooms` profile; people with the CRM) | `rooms_list` (search, column filters, sorting), `room_get`, `room_templates`, `room_blocks`, `room_versions`, `room_activity`, **`room_create`** (from a template), **`room_update`** (the page's blocks, or an onboarding room's Onboarding or Support tab; drafts only: the assistant gives the preview link), **`room_style`** (the room's design, or one block's look), **`room_apply_template`**, **`room_add_file`** (from a public https address; a PDF for one tab, or every tab), **`room_update_file`**, **`room_remove_file`**, **`room_add_person`** (adds them to People; returns the room link; nothing is sent), **`room_send_proposal`** (the proposal email: shows the draft, sends only when you say), **`room_reset_link`**, **`room_remove_person`**, **`room_publish`** (only when you ask; an onboarding room's tabs must be ready to share, or you say to publish anyway), **`room_discard_changes`** (back to the last published version; only when you ask), **`room_outcome`** (won, lost, close or reopen), **`room_onboarding`** (draft a tab before the win, start one again, start the tabs, show or hide one; open the team's tab layout or a template's), **`room_settings`** (the Onboarding and Support tabs after a win), **`room_invitation`** (approve or decline a customer's invitation or an access request), **`room_archive`** (close without changing the deal), **`room_save_template`**, **`room_delete_template`**, **`room_link_deal`** (a CRM deal, optionally with its people), **`room_unlink_deal`**, `room_deal_people`, **`room_add_deal_people`**, **`room_chat`** (read it; turn the chat box on or off), **`room_acceptance`** (where Accept and sign stands; check now, or clear an unsigned one), `room_library`, **`room_library_add`**, **`room_library_remove`**, **`room_add_from_library`**, **`room_my_defaults`**, `room_on_now` ([apps/rooms.md](apps/rooms.md)) |
| Sales setup (workspace admins) | `sales_setup_get`, `sales_setup_change` (proposes only), **`sales_setup_confirm`**, `sales_setup_history`, `sales_setup_undo` (proposes only); see below |
| Social media (TryPost) | `social_connect`, `social_channels`, `social_calendar`, `social_list_drafts`, `social_list_pending`, `social_find`, `social_ideas`, `social_brand` (brand voice and the images it can make), **`social_draft`** (drafts only), **`social_make_image`** (branded cards; AI pictures after a yes to their cost), **`social_schedule`**, **`social_review`** (notes only), **`social_approve`**, **`social_edit`**, **`social_add_idea`**, `social_results` (a period against the one before, top posts, each channel), `social_channel_insights` (one channel, with its best posts), `social_post_results` (one published post) |
| Notetaker | `notetaker_list_meetings` (yours, or the team's filed on a CRM contact; with words, the moments they were said), `notetaker_get_meeting` (a meeting or phone call from that list: summary and action items, and the transcript if asked), **`notetaker_send`** (into a Zoom, Meet or Teams meeting, optionally filed on a CRM person or company) |
| Phone | `phone_list_calls` (yours, or the team's for Phone admins), `phone_get_call` (summary, action items, your coaching scorecard, and the transcript if asked) |

**Limits:**
- **Nothing is sent to customers from chat.** Invoices, quotes and signing requests are drafts: open the link, check, and send from the app. There are no tools for help desk replies or new tickets. Adding someone to a marketing segment can start that segment's campaigns, so check the segment first. Marketing emails are saved unpublished, with an unsubscribe link: check and publish them in Email marketing. A published email can't be changed from chat.
- **No Passwords (Vaultwarden) tools.**
- **People access is read-only.** Access is changed on the People page.
- **Every change is marked "via <AI app> for <name>"** in the app (for example "via ChatGPT for Ann Lee"), except status page updates, signing drafts and Tables records (shown in Tables as made by "Tables (service)"), which are recorded only in the audit log.
- **Every call is logged** in the `mcp_data` volume, `audit-YYYY-MM.jsonl`: who, from which AI app (`via`), which tool, the arguments, your yes (`args.user_reply`) for a change, whether it worked.

### Email marketing tools

**Read:**
- `marketing_find_contact`, `marketing_list_segments`, `marketing_list_campaigns`, `marketing_list_emails`.
- `marketing_get_campaign`: its steps, with ids.
- `marketing_get_email`: with its HTML, so a change keeps links and layout.

**Contacts:**
- **`marketing_create_contact`**, and **`marketing_import_contacts`** for up to 100 at once, matched by email, optionally into a segment. Both take name, company, job title, phones, website, LinkedIn, address, city, state or region of any country Mautic lists (a name or an ISO code like NY or NSW, read for the contact's country), postal code and country (a name or a code like DE).
- When `SES_VALIDATE_*` is set, both check new addresses with Amazon SES and save bad ones as Do Not Contact, tagged `email-check-failed`.
- **`marketing_update_contact`**.
- **`marketing_add_notes`**: a note on each of up to 100 contacts, matched by email, for example from a spreadsheet. Rows matching no contact or more than one are skipped and listed.

- **`marketing_set_do_not_contact`**: stops all marketing email to a contact (Do Not Contact, reason manual, with why and who), for example when they asked by phone. Takes off only a Do Not Contact added by hand: an unsubscribe, a bounce or the email check's block stays.

**Results:**
- `marketing_email_stats`: one email's sent, opened (and open rate), clicks in all and per link, failed sends, unsubscribed and bounced. Opens count only when the reader's app loads images, so they're low.
- `marketing_campaign_stats`: contacts who entered a campaign, are still in it or were taken out, and each of its emails' results.
- `marketing_email_activity`: per contact, for one email or for every email a contact was sent: when it was sent, when they first and last opened it and how often, and each link they clicked and when, in the workspace time zone. Can list only those who opened, didn't open or clicked. A click within 2 minutes of the send is marked as a likely mail scanner.

**Segments:**
- **`marketing_add_to_segment`**.
- **`marketing_create_segment`**: no filters, only the contacts added to it, in a category.

**Emails:**
- **`marketing_create_email`**: a template email for campaigns, or a segment email for the segments you name, optionally with a send time (see [Send times in Email marketing](#send-times-in-email-marketing)), in a category.
- **`marketing_update_email`**: unpublished emails only.
- Both set the email's plain-text version from its body. Both give it a sender when it has none: the name and address you say, or else those of the newest email sent as the signed-in person, or of the newest email with a sender.
- These two and `marketing_get_email` flag a postal address in the body that the `{unsubscribe_text}` footer would repeat. They compare with the footer text `scripts/setup-mautic.sh` copies to the assistant, so re-run it after changing the footer in Email marketing.

**Campaigns:**
- **`marketing_create_campaign`**: saved inactive. A segment, then emails with waits in days or set dates, optionally held to certain hours and days. The assistant asks whether it's cold outreach and, if so, puts it in the "Daily limit" category.
- **`marketing_update_campaign`**: name, description, category.
- A new campaign goes in a category: the one you name, or "Daily limit" for cold outreach.
- **`marketing_set_campaign_daily_limit`**: puts a campaign in the "Daily limit" category, or moves it out to the category you name.
- **`marketing_add_campaign_followup`** (inactive campaigns): another email a number of days after one of its emails is sent, or for people who clicked, or didn't click, it. Each email once per campaign.
- **`marketing_add_campaign_task`** (inactive campaigns): a CRM task for each contact who reaches the step (see [CRM tasks from a campaign](#crm-tasks-from-a-campaign)).
- **`marketing_update_campaign_step`** (inactive campaigns): a step's wait or date, its hours and days, its email, or a task step's title, details, due days and assignee.
- **`marketing_remove_campaign_step`** (inactive campaigns): a step, and the steps under it only when you say so.
- **`marketing_deactivate_campaign`**: stops a campaign. Activating it is done in Email marketing.
- **`marketing_delete_campaign`**: only an inactive campaign no contact has ever entered. Its emails and segments are kept.

**Contact fields:**
- `marketing_list_fields`: built-in and custom contact fields, with alias, label, type, group, and the choices of select and yes/no fields.
- **`marketing_create_field`** (Email marketing admins only): a custom field of type text, textarea, number, select, multiselect or boolean (yes/no), with choices for select and multiselect, in a group (core, personal, professional, social). A field whose alias exists already is returned unchanged. Fields aren't deleted from chat.

**Forms:**
- `marketing_list_forms`, `marketing_get_form`: each form's id, alias, fields in order (alias, type, label, required, the contact field it saves to, choices), actions, what happens after a submit, and its `submit_url`.
- **`marketing_create_form`**: a standalone form, in a category, with any actions. Each field is text, textarea, email, tel, number, url, date, select, checkboxes, radio or hidden, and can be required, save to a contact field, and have choices, a default value, help text and a placeholder. Two more types are spam checks, one of each per form, with only a label: turnstile (Cloudflare Turnstile, refused until the Turnstile plugin has its keys) and honeypot (a hidden field, alias `homepage`, that refuses submissions that fill it in). A form posted from a public page gets both. An email field saves to the contact's email unless told otherwise. A select saved to a contact field with choices uses that field's choices. A submit button is added last. After a submit the form shows the message given, or goes back to the page. It's published unless you say otherwise, so it takes submissions at once. A form with the same name is returned instead of made again.
- **`marketing_update_form`**: name, description, category, message or redirect address, submit button text, published; add fields (before the submit button), change fields by alias, or remove fields; add actions or remove them by id. A field's alias and type aren't changed. To change a type, remove the field and add it again; its past answers are deleted with it. Actions it doesn't remove are kept.
- After a submit a form shows a message, goes to an https address (such as a landing page), or goes back to the page.
- Form actions, run on every submission in order: send a template email to the person who sent the form (only while that email is published; it goes even to people marked Do Not Contact, since they asked), add them to a segment, or start a file download (an asset).
- A website posts to `https://<marketing host>/form/submit?formId=<id>` with `mauticform[formId]` and each field as `mauticform[<alias>]`. If Email marketing renames an alias (a reserved word such as `order` becomes `f_order`), the result says so.
- Contact fields a form saves to must exist first: add them with `marketing_create_field`.

**Assets (files to download):**
- `marketing_list_assets`: each asset's id, title, category, file type and size, downloads, `download_url` and `email_token`.
- **`marketing_create_asset`**: downloads a file from an https address (up to 50 MB: PDF, Word, Excel, PowerPoint, images, text and other common types) and adds it as an asset, in a category. It's published unless you say otherwise. People get the file under the name you give, or the address's file name. A file on your computer needs a public address first, or is added in Email marketing under Components > Assets.
- **`marketing_update_asset`**: title, description, category, published, or a new file from an https address. The asset keeps its id, link and download counts, so links already sent get the new file. The replaced file stays in Email marketing's file folder.
- Link `download_url`, or put `email_token` (`{assetlink=<id>}`) in an email or landing page, so each download counts in Email marketing, and against the contact when it comes from an email or a known visitor. Add `?stream=1` to open the file in the browser instead of saving it.

**Landing pages:**
- `marketing_list_pages`, `marketing_get_page` (with its HTML): title, alias, category, published, visits and `url` (`https://<marketing host>/<alias>`).
- **`marketing_create_page`**: a whole HTML document (`<!doctype html>` to `</html>`) saved in code mode, at its alias, in a category; optionally kept out of search engines (for thank-you pages). It's published unless you say otherwise. A page with the same alias is returned instead of made again.
- **`marketing_update_page`**: title, HTML, category, description, search listing, published. The alias stays, so links keep working.

**Categories:**
- Every new email, campaign, form, segment, asset and landing page goes in a category. `marketing_list_categories` lists them by kind, with the ones for any kind of item. **`marketing_create_category`** adds one for one kind, or for every kind, with an optional description and colour; one with the same name and kind is returned instead of made again.
- Campaigns in "Daily limit" take at most the number of new contacts a day set in Email marketing under Configuration > Campaign Settings > Daily Limit for New Contacts. The assistant makes that category the first time it's needed.

## Send times in Email marketing

Ask the assistant for a time, for example "a segment email to the newsletter list on 15 January at 9 am", or "in campaign 4, send the second email two days later, between 9 and 9:30 on weekdays".

- **Segment emails:** The assistant saves the email unpublished, for its segments, with **Activate at** set to the send time. Nothing goes out until someone publishes it in Email marketing. If it is published after that time, it starts sending straight away. It also goes to people added to those segments later, until it is unpublished.
- **Campaign steps:** a step waits a number of days, or runs on a set date and time (`send_on`). Contacts who reach a dated step after its time get it straight away. A step on a not-clicked path always waits in days. A step can also be held to hours (`between`, such as `09:00-09:30` for about 9 am) and days (`days`, such as weekdays). A wait that ends outside them runs at the next allowed time. Email marketing applies no hours or days to a step straight after a click check's not-clicked path, so there the assistant adds a **Wait for a click** step (a tag change with no tags, so it changes nothing) that holds the wait, with the step under it keeping the hours and days. The assistant shows the two as one step and removes them together.
- **Time zones:** dates and times are in the workspace's `TIME_ZONE` unless you name another. Hours and days are in each contact's own time zone when Email marketing has one, otherwise in `TIME_ZONE`. `scripts/setup-mautic.sh` makes `TIME_ZONE` Mautic's default time zone.
- Steps set to a single hour in Email marketing (**at a specific time**) run straight away once that hour has passed for the day. The assistant shows them as `at_hour` but sets hours as a range.

## CRM tasks from a campaign

Ask the assistant for call or follow-up tasks inside a campaign, for example "in campaign 4, a call task 3 days after the intro email and another a week after it, both for me, with this script". The assistant adds a step to the inactive campaign for each task. When a contact reaches a step, a task is made on their CRM person:

- It goes to the CRM member named (by default the person who asked), due on the day the step runs (or a set number of days later).
- A step can run a set number of days after people join the campaign, after an email is sent, or after a contact clicks (or doesn't click) a link in an email.
- A contact who isn't in the CRM yet is added. A contact who already has an open task with the same title doesn't get a second one.
- The step is a **Send a webhook** action in Email marketing, called **CRM task: <title>**. Its data holds the title, details, due days and assignee; change them there if you need to (a % in the text shows there as %25). Leave its URL and **X-Hook-Key** header as they are.
- Contacts taken out of the campaign (by hand, or when the CRM sync stops their series) get no more task steps.
- Needs the CRM and `MCP_N8N_SECRET` set up for the assistant. The person adding steps needs CRM and Email marketing in People. Every call is in the audit log as `crm_task_hook`; if the CRM can't be reached, Email marketing marks the step failed for that contact.

## Social media: drafts, scheduling, approvals and edits

Needs the `social` profile (docs/SOCIAL.md), `MCP_SOCIAL_KEY` in `.env` (`scripts/gen-secrets.sh --add-missing`), then `docker compose up -d mcp caddy`. People need Social and AI assistant in People.

- **Connect once:** the first time, the assistant gives a link. Open it, click **Authorize** in TryPost, then ask again. This connects the person's own TryPost account; the company's X, LinkedIn, Facebook and Instagram channels are already connected in TryPost, and nobody connects a personal social account.
- **Channels and calendar:** "which channels do we have?" lists each with its network and text limit. "What's on this week?" shows the posts from Monday to Sunday (or the dates you give) with time, channel, status and text, the free queue slots of channels with posting times, and the last 7 days' results per channel. Times are in the workspace's `TIME_ZONE`.
- **Draft:** ask for posts and say which channels. The assistant writes a text for each channel and saves them in TryPost as **drafts**; nothing is published or scheduled. Links get `utm_source=<network>`, `utm_medium=social` and `utm_campaign=<name>` (the campaign name you give, or `social-<today's date>`); links that already have `utm_` tags are left alone. With Links on (the `links` profile), each link becomes a short link to that tagged address, tagged `social`, the network and the campaign. On Instagram, whose captions don't link, each link is written as its bare address (`example.com/demo`, or the short link's). A text over the channel's limit (after tagging) is refused and nothing is saved. The assistant shows each draft with a number and its exact final text. An image can be added by its public https address.
- **Schedule:** "show my drafts" lists your drafts (or the whole team's, if you ask) with numbers. Reply with the numbers and times, for example "schedule 1 in the queue and 2 on 4 May at 9". Only what the reply names is scheduled; "queue" takes the channel's next free slot (the channel needs posting times in TryPost). If your posts need approval in TryPost, they go to **Approvals** instead and publish only once approved; the assistant says so.
- **Brand voice:** before writing posts the assistant reads the company's brand voice (People → Branding → Brand voice) and writes in it. Ask "what's our brand voice?" to see it.
- **Images:** ask for a branded image: a tip, quote, stat, announcement or blog cover card with the company's logo, colours and font, in square (1080 × 1080), Instagram portrait (1080 × 1350) and landscape (1200 × 675) sizes. The assistant shows a preview. Ask it to put the image on the drafts, and each channel gets the size that suits it. Cards are free.
- **AI pictures:** where `SOCIAL_OPENAI_API_KEY` is set, the assistant can also make a picture (a photo or illustration from a description) in the brand frame, with the real logo beside it. Each one is billed to the company's OpenAI account, so the assistant asks before making one; one per request, and `SOCIAL_AI_PICTURES_PER_DAY` a day for the workspace.
- **Results:** "how did our posts do this month?" gives the period's posts, followers, reactions, comments, impressions, clicks and engagement against the period before, the top posts and each channel's results. Ask about one channel for its best posts, or about one post. TryPost reads results from the networks about once a day.
- **Ideas:** "what ideas do we have?" lists the ideas board with stages. "Add an idea: …" adds one, with notes and a stage if you name one.
- **Approve:** ask what's waiting. The assistant lists each post with a number, its channel, when it publishes, and its exact text and media. Reply with the numbers, for example "approve 1 and 3, reject 2 because the link is wrong". Only what the reply names is approved or rejected. TryPost decides who may approve: the owner, admins and members not set to "Needs approval".
- **Review:** "check them against our rules" saves the assistant's findings as notes on the posts. Put the rules in the project's or custom instructions of the AI app.
- **Change a post:** paste its text into the chat and say what to change. The assistant finds it (curly quotes, spacing and partial text are fine), shows the new text, and changes it only after you say yes. A scheduled post then goes back to waiting for approval (label "Edited, needs approval" in TryPost) and won't publish until someone approves it again; it keeps its time.
- **Every draft, schedule, approval, rejection and edit adds a note on the post** with who did it and their reply.
- A numbered list is valid for 30 minutes. A post that changed since it was listed is skipped; ask for the list again.
- **Sign-ins** are kept encrypted in the `mcp_data` volume (`social.json`). `social_connect` with "reconnect" makes a new link.

## Sales setup

The sales setup is what the sales flows work from: the team, deal stages and how long a deal may sit in each, which tasks count as sales steps, when customers can be called, and whether each flow is off, in trial or on. A new workspace starts blank, with every flow off.

- **With the assistant:** a workspace admin asks something like "set up our sales flow". The assistant goes one part at a time, offers the usual answer, and fills in what it can look up (people from People). For each part it shows a card of what would change and saves it only after you say yes. Later changes work the same way ("Ann works Tuesdays to Saturdays now"), and so does undoing one ("undo the last change").
- **On the page:** People > **Sales** shows every part with its current answers and the list of changes. **Edit** a part and **Save**; **Undo** on a change puts back what it changed. Empty fields start with the usual answer when you edit them.
- **Trial:** a flow set to trial posts in chat what it would do, without doing it.
- Every saved change keeps who made it, when, and whether it came from an AI app (which one) or the page. A change can't be undone once its fields have been changed again; change them directly instead.
- Needs the assistant (this page): without it the Sales tab says so. The setup is kept in the `sales_setup` volume (`sales-setup.json`, with every change in `sales-setup-history.jsonl`), which Deal rooms reads too; a setup saved before this was in `mcp_data` and is copied over on the first start, and `LAUNCHER_API_KEY` must be in `.env` (it already is when the launcher works). After an update, run `docker compose up -d mcp caddy`.

## Add a job of your own (Automations)

For something multi-step ("onboard a client: CRM company, Plane project, welcome post in #ops"), build it in n8n instead of new code:

1. Start the workflow with a **Webhook** node: method POST, Authentication "Header Auth" with the credential **Assistant webhook secret**, and Respond "Using 'Respond to Webhook' node".
2. Describe the inputs it expects in the Webhook node's **Notes**. The assistant reads them, for example `input: { company: string, owner_email: string }`.
3. The body arrives as `{ input, requested_by: { name, email }, via }`, where `via` is `claude`, `chatgpt`, `copilot` or `vscode`.
4. Tag the workflow `assistant` and publish it. It shows in `automation_list` for workspace admins.

## Troubleshooting

- **The connector says it can't sign in or find the authorization server:** check that `https://mcp.<domain>/.well-known/oauth-protected-resource` answers (for another app, add its path: `/.well-known/oauth-protected-resource/chatgpt`). If the app can't find Authentik's metadata, set `MCP_AS_SHIM=1` and run `docker compose up -d mcp`.
- **"The AI assistant isn't switched on for you":** the person needs "AI assistant" in People.
- **Signed in, but every call is refused:** the connector uses another app's address or client ID. Each app's address and client ID go together (the table under Connect an AI app).
- **An app's tools are missing:** its key isn't in `.env` (re-run `scripts/setup-mcp.sh` to see which), or the person doesn't have that app.
- **"The app refused this (its key may need more access)":** the key exists but lacks a permission in that app.
- **Social: the link opens TryPost's calendar instead of Authorize:** run `docker compose restart social` (after a change to `stack/social/sso.php`), then ask for a new link.
- **Logs:** run `docker compose logs mcp`. Each connection is logged as "connected: <email> from <AI app> (<n> tools)".
- **Testing with the MCP Inspector:** set `MCP_ALLOWED_ORIGINS=http://localhost:6274` (browsers send an Origin header, and the AI apps' servers don't).
