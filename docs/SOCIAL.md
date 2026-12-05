# Social media (TryPost)

TryPost plans and publishes posts on X, LinkedIn (profiles and pages), Facebook pages, Instagram and, when switched on, YouTube: drafts, a calendar and queue, approvals, notes, an AI writer (Claude), a REST API and an MCP server. Profile `social`, at `SOCIAL_HOST` (`social.<DOMAIN>`), behind the workspace's sign-in. The compose file is `stack/social.yaml`.

## Switch it on (per workspace)

`scripts/new-workspace.sh` does steps 1, 3 and 4 itself when `--profiles` includes `social` (or `all`), with `--admin-email` as the owner. To add the AI keys of step 2 afterwards, store them, then run `scripts/setup-social.sh` again.

1. Add `social` to `COMPOSE_PROFILES` in `.env`, then run `scripts/gen-secrets.sh --add-missing`.
2. Optional: store the company's Anthropic key as `SOCIAL_ANTHROPIC_API_KEY` for the AI writer, the weekly posts and Claude in Social approvals, and an OpenAI key as `SOCIAL_OPENAI_API_KEY` for AI pictures (see "Brand voice and branded images"). Copy each key to the clipboard, then run:

   ```bash
   pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh SOCIAL_ANTHROPIC_API_KEY'
   pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh SOCIAL_OPENAI_API_KEY'
   ```
3. Run `scripts/setup-social.sh --admin-email <the company admin's Authentik email>`. It creates the database, writes the key pair for API keys and MCP tokens (`SOCIAL_PASSPORT_*`), starts TryPost and makes that person the owner of the company's TryPost workspace. With `flows` on, it also imports the content workflows into n8n and sets up the Social workflows (see "Social in chat" below).
4. Run `docker compose up -d --no-deps caddy mcp launcher-photos` so Caddy picks up `SOCIAL_HOST` and `SOCIAL_SSO_KEY`, the Claude connector loads its Social tools, and the hub and People list Social.

## Giving someone Social

Two steps, because TryPost keeps its own team:

1. **People** (in the launcher): set **Social** to **Member** for them. Member and Admin are the same here; workspace admins always have it. They then see the **Social** icon in the hub and may pass Social's sign-in. Without it, Social answers "You don't have access to this app".
2. **In Social**, a Social admin invites their email: **Settings → Members → Send Invite**, choosing their role and whether their posts need approval. The next time they open Social they land on the invite and accept it. No TryPost password is involved.

Until step 2, opening Social shows "You don't have a Social account yet. Ask your workspace admin to invite you." To take Social away, set it to **No access** in People (they can't open it any more) and remove them in **Settings → Members**.

## Signing in

- People open Social from the hub or at `https://social.<domain>` and sign in through Authentik only. TryPost's sign-in page signs them into the TryPost account with the same email.
- **Publishing: Needs approval** on an invite (or a member) sends that member's scheduled posts to **Publish → Approvals**. Admins always publish directly.
- Break-glass: `https://social.<domain>/login?local=1` shows TryPost's own sign-in form (the first admin's password is `SOCIAL_ADMIN_PASSWORD` in the workspace's `.env`, made by `scripts/gen-secrets.sh --add-missing`).

## Connecting networks

Each network needs a developer app. Store its ID and secret from the clipboard, one at a time, with `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh <NAME>'`, then `docker compose up -d social`. In TryPost, **Connect channels** then lists that network. `SOCIAL_<NETWORK>_ENABLED=false` hides one; Threads and YouTube are off unless `SOCIAL_THREADS_ENABLED=true` or `SOCIAL_YOUTUBE_ENABLED=true`.

| Network | Where | App and products | Callback URL(s) | Scopes TryPost asks for | `.env` |
|---|---|---|---|---|---|
| X | developer.x.com → Developer Console → Project → App | OAuth 2.0 user authentication, type "Web App", read and write | `https://social.<domain>/accounts/x/callback` | `tweet.read tweet.write users.read media.write offline.access` | `SOCIAL_X_CLIENT_ID`, `SOCIAL_X_CLIENT_SECRET` |
| LinkedIn | linkedin.com/developers → Create app (linked to the company's LinkedIn Page, verified by a Page admin) | **Sign In with LinkedIn using OpenID Connect**, **Share on LinkedIn** (profiles), **Community Management API** (pages; LinkedIn reviews the request) | `https://social.<domain>/accounts/linkedin/callback` (profiles and pages) | profiles: `openid profile email w_member_social`; pages: also `w_organization_social r_organization_social rw_organization_admin` | `SOCIAL_LINKEDIN_CLIENT_ID`, `SOCIAL_LINKEDIN_CLIENT_SECRET` |
| Facebook and Instagram | developers.facebook.com → Create app → type **Business**, connected to the company's Business Portfolio | **Facebook Login for Business**; the Pages use case and Instagram API with Facebook Login | `https://social.<domain>/accounts/facebook/callback` and `https://social.<domain>/accounts/instagram-facebook/callback` | Facebook: `public_profile pages_show_list pages_read_engagement pages_manage_posts read_insights business_management`; Instagram: `instagram_basic instagram_content_publish instagram_manage_insights` plus the page ones | `SOCIAL_FACEBOOK_CLIENT_ID`, `SOCIAL_FACEBOOK_CLIENT_SECRET` |
| Threads (optional) | the same Meta app → add the Threads use case | | `https://social.<domain>/accounts/threads/callback` | | `SOCIAL_THREADS_CLIENT_ID`, `SOCIAL_THREADS_CLIENT_SECRET` |
| YouTube (optional) | console.cloud.google.com → a project for the company → **APIs & Services → Library** → enable **YouTube Data API v3** → **OAuth consent screen** → **Clients → Create client**, type **Web application** | User type **Internal** when the YouTube channel is managed by an account in the company's Google Workspace organization (only its members can authorize, and Google doesn't review the app). **External** in **Testing** mode works for listed test users, but their sign-in expires after 7 days and the channel must be reconnected; External in production needs Google's verification | **Authorized redirect URI** `https://social.<domain>/accounts/youtube/callback` | `youtube.upload youtube.readonly youtube.force-ssl yt-analytics.readonly` | `SOCIAL_GOOGLE_CLIENT_ID`, `SOCIAL_GOOGLE_CLIENT_SECRET`, `SOCIAL_YOUTUBE_ENABLED=true` |

Notes:

- Instagram needs a professional (business or creator) account linked to a Facebook Page.
- The person connecting a LinkedIn Page or Facebook Page must be an admin of that page.
- A Meta app used only by people with a role on the app (its admins, developers, testers) works without App Review. Anyone else needs App Review, Advanced Access and Business Verification.
- X bills API use per request from prepaid credits (Developer Console → Billing).
- YouTube: the Google client is used only for YouTube; signing in to TryPost with Google stays off. The YouTube Data API allows 100 video uploads a day per Google Cloud project by default (the Video Uploads quota). Check the video's privacy setting in TryPost before scheduling: an upload with no setting is public.
- YouTube videos are uploaded from a temporary file in 10 MB pieces, so a queue worker's memory stays well under the 1 GB limit, but the container needs free disk for the video (up to 1 GB by default) while it uploads.

## The REST API

**Settings → API → Generate API Key** (TryPost admins only). Send it as `Authorization: Bearer <key>` to `https://social.<domain>/api/…` or, inside the workspace, `http://social/api/…`. A key works only while its owner is a TryPost admin, so its posts publish directly; create posts with `"status": "draft"` when a person should check them first.

- `GET /api/social-accounts`: connected channels.
- `POST /api/posts`: `{ "social_account_id", "content", "status": "draft" | "scheduled", "scheduled_at" }`, one channel per post.
- `PUT /api/posts/{id}`, `POST /api/posts/{id}/approve`, `POST /api/posts/{id}/reject`, `POST /api/posts/{id}/notes` (`{ "body" }`; the team gets an email).
- `GET/POST /api/ideas`, labels, signatures, analytics.

## The MCP server

`https://social.<domain>/mcp/trypost`. In Claude, add it as a custom connector; Claude registers itself, then the person signs in (Authentik, then TryPost's **Authorize** page, which picks the TryPost workspace). It has tools for posts, approvals, ideas, labels, queue slots and analytics. API keys don't work here; each person authorizes with their own account.

## Drafting, scheduling, approving and editing from Claude

With the `assistant` profile, the workspace's Claude connector lists channels, the calendar and ideas; saves drafts per channel with UTM-tagged links; schedules the drafts a person names; lists posts waiting for approval, approves or rejects the numbers a person names, saves review notes, and changes a post's text from pasted text, each as that person. See docs/ASSISTANT.md, "Social media: drafts, scheduling, approvals and edits".

## Social in chat (n8n)

With `flows` and `chat` on, `scripts/setup-social.sh` also sets up these workflows (in `stack/n8n/provisioning/social/`, switched on), plus **Social · Approvals in chat** and **Social · Weekly posts** (sections below):

- **Social · Alerts in chat**: posts to the Chat channel `social` (a private channel named "Social media" that the script makes) when a post is waiting for approval (only while there is no Social approvals channel; then it goes there), is published, fails to publish, or is removed on the network, with the channel, the start of the text and a link to the post in TryPost. TryPost sends events to `https://flows.<domain>/webhook/social-events` (a webhook the script adds in TryPost, signed; n8n checks the signature), and every 5 minutes the workflow also looks for posts waiting for approval, which covers drafts scheduled by members who need approval. Each post is announced once.
- **Social · Weekly digest**: Mondays at 8:00 (`TIME_ZONE`), last week's results per channel (posts, reactions, comments, impressions, clicks, from TryPost's analytics) and this week's scheduled posts.
- **Social · Wins to post ideas**: when someone presses **Landed a sale** on the launcher, the celebration posted in the Chat channel `celebrations` (`scripts/setup-celebrations.sh`) becomes a TryPost idea "Share the win: <name> landed a sale", with a reminder to check that the customer is happy to be named. Runs every 5 minutes; nothing happens without the celebrations channel.

The script also writes `SOCIAL_FLOWS_API_KEY` (a TryPost API key named "Automations (n8n)", owned by the admin) and `SOCIAL_CHAT_TOKEN` (the **social** chat bot's token) to `.env`, and the workflows' settings to `/home/node/.n8n/social/settings.json` in n8n. Re-run it after changing `TIME_ZONE`, `FLOWS_HOST`, `SOCIAL_ANTHROPIC_API_KEY`, `SOCIAL_QUOTE_PAGES` or the `SOCIAL_WEEKLY_*` settings, after setting up celebrations, or to repair a revoked key or token. Without chat, the workflows are imported switched off and no webhook is made.

It also makes the **Automations** member in Social (`social-automations@<domain>`, no sign-in, no emails), whose posts always need approval: the weekly posts and chat requests are made as this member. Don't change it to publish directly or make it an admin; the weekly posts and Social approvals stop (with an error in n8n) until the script is re-run.

TryPost's webhook goes to the flows host's public address; TryPost refuses private addresses. To see deliveries, open `https://social.<domain>/settings/workspace/webhooks` in TryPost (workspace settings, Webhooks). After 5 failed deliveries in a row TryPost pauses the webhook and emails the owner; re-running the script turns it back on.

## Brand voice and branded images

- **Brand voice:** workspace admins describe how the company sounds in **People → Branding → Brand voice** (docs/BRANDING.md). Claude uses it when it drafts posts, in the weekly posts, in requests in Social approvals, in "Content · New blog post to social drafts", and in Social's own AI writer and idea generator.
- **Images:** the `social-images` service makes images in the company's brand (logo, colours, font and corners from People → Branding), in three sizes: square 1080 × 1080, Instagram portrait 1080 × 1350, and landscape 1200 × 675 (X, LinkedIn, Facebook).
  - **Cards** (free): tip, quote, stat, announcement and blog cover.
  - **Styles:** every image comes in one of six looks, each in the brand's colours:
    - **card:** the text on a white card with a brand-colour header; usual for quotes;
    - **bold:** the brand colour edge to edge with large type; usual for numbers and AI pictures;
    - **blueprint:** a deep blue (Accent 2 when set) with a grid and the text in a box; usual for tips;
    - **night:** near-black with a light brand shade; usual for news;
    - **cream:** a soft brand tint with a quote mark and side rule; usual for blog covers;
    - **stripes:** near-black with brand-colour diagonal stripes, for alerts and important notices.

    Each kind has a second look, used when the last image had the usual one, so two images in a row differ. Stripes is used at most once in four images unless someone asks for it. To choose a look, name it: "make it striped" in a request, a 🚫 fix ("use the dark one"), or `style` in Claude's `social_make_image`.
  - **AI pictures** (optional): a photo or illustration from OpenAI's image API, always in the brand frame, with the company's real logo beside it. Every picture is asked to have no text, signs or logos. `SOCIAL_PICTURE_RULES` adds the workspace's own rules to every picture, as one line of plain sentences (for example `"Show people in a bright, modern office. No pets."`); Claude follows them when it describes a picture too. Check each one before you approve it. Put the company's OpenAI key in `SOCIAL_OPENAI_API_KEY` and run `docker compose up -d social-images`. Each picture is billed to that account. `SOCIAL_AI_PICTURES_PER_DAY` (default 20) limits them for the whole workspace; `SOCIAL_OPENAI_IMAGE_MODEL` and `SOCIAL_OPENAI_IMAGE_QUALITY` choose the model and quality. Without a key, everything else works with cards.
- In Claude, ask for an image and then for drafts with it (docs/ASSISTANT.md).
- **Social's emails** (approval requests, published, failed, invites) show the company's logo (People → Branding, a PNG) and `COMPANY_NAME`, with "Manage notifications" as their only footer. After a TryPost upgrade, if `docker compose logs social` shows `ERROR: TryPost's mail/... isn't the version stack/social/mail.sha256 lists`, that email keeps TryPost's own header and footer until `stack/social` is updated for that version.
- **Social's own AI writer** gets the brand voice too. After a TryPost upgrade, if `docker compose logs social` shows `ERROR: TryPost's prompts/... isn't the version stack/social/prompts.sha256 lists`, Social's writer runs without the voice until `stack/social` is updated for that version; everything else keeps working.

## Weekly posts

With `flows` and `chat` on, the **Social · Weekly posts** workflow fills a week's free queue slots on each connected X, Facebook, Instagram and LinkedIn channel that has posting times (Social: the channel's **Queue** settings). YouTube is left out.

- **When:** every Monday from 7:00 (`TIME_ZONE`) it drafts the **following** week, once, so there's a week to review. Any time, write in **Social approvals** "Create next week's posts" (or "this week's posts", or name a week); it starts within two minutes and answers in that thread. The first Monday after setup drafts the week after the next one, so draft the coming week by asking.
- **Topics:** ideas in the first stage of the Ideas board (**To Do**) first, oldest first; each idea used moves to the next stage. Then WordPress posts from the last two weeks, when `SOCIAL_WEEKLY_BLOG_URL` is set (leave it empty while "Content · New blog post to social drafts" is on, or a blog post is drafted twice).
- **Researched facts:** with `SOCIAL_SOURCE_SITES` set, about a third of each week's topics (at least one) are facts Claude finds with web search and fetch, kept to the company's own site (from `SOCIAL_QUOTE_PAGES` and `SOCIAL_WEEKLY_BLOG_URL`) and those sites. Each fact comes with its page and the sentence it was copied from; one whose page wasn't opened or isn't on an allowed site is dropped. The post names the source and links to it. Research keeps to the company's subject as the brand voice describes it (no awareness days, tragedies, politics or fear), and needs a brand voice. List only sites you trust, such as government bodies and nonprofits, never competitors.
- **Posts:** Claude writes each topic for each network in the brand voice and picks a style for its image, with one image per topic in each network's size (an AI picture for up to `SOCIAL_WEEKLY_AI_PICTURES` topics a week, default 2, when AI pictures are on; cards otherwise). Links to the company's own sites get UTM tags, and with Links on (the `links` profile, [apps/links.md](apps/links.md)) each becomes a short link to that tagged address, one per network; links to sources don't. On X, which charges far more through its API for a post with a link, only links to the company's own sites are kept: an outside source is named in words instead ("Source: …"). Facebook, Instagram and LinkedIn keep source links.
- **Approval:** every post is made by the **Automations** member of Social, whose posts always need approval, so each one waits in its queue slot under **Publish → Approvals**, and in the **Social approvals** channel. Nothing is published until someone approves it.
- **One day per topic:** each topic goes out on every network the same day: each network's free queue slot that day, or, where a network has none that day, the topic's first time that day. The same holds for post requests and added versions.
- **Limits:** at most `SOCIAL_WEEKLY_MAX_POSTS` posts a week (default 12) and 7 topics. A post over its channel's text limit is tried without link tracking (not with Links on: short links stay), then shortened by Claude (links, facts, numbers and quotes kept as they are); one still too long is left out.
- **Summary:** a message in the Chat channel `social` lists each post with its time, channel and a link, and what was left out and why.
- It needs the n8n credential **Anthropic**: `scripts/setup-social.sh` makes it from `SOCIAL_ANTHROPIC_API_KEY` when there is none, and research uses `SOCIAL_ANTHROPIC_API_KEY` itself (web search is billed per search). **Run now** in n8n drafts the following week.

## Social approvals (chat)

**Who's in the channels:** the channels `social` and Social approvals follow People: giving someone **Social** adds their Chat account to both, and taking it away takes them out of both (their Chat account and messages stay). Someone without a Chat account yet is added once Chat makes one. The social bot stays in both.

A private chat channel, **Social approvals**, made by `scripts/setup-social.sh` with the `social` bot and the Social owner (`--admin-email`) in it. Add the other approvers to the channel in Chat. Only people who can approve posts in Social (the owner, admins, and members not set to "Needs approval"), matched by email, can act in it; everyone else is ignored.

- **Posts waiting for approval** appear here (not in `social`), one message per topic: posts made together for several channels share one message. It lists where they go, then one block per channel version: the network and account (for example "X · @acme" or "Facebook · Acme"), the time in the workspace's time zone, a link to the post in Social, the exact text as it will publish, and how tags work there. Each version's image is attached, named after its network.
- **Tags:** an @handle links on X and in Instagram captions. On LinkedIn and Facebook, names show as plain text (Social sends no LinkedIn mentions).
- **✅ (`:white_check_mark:`) on the message** approves every version in it. If anything changed in Social since the message went out, nothing is approved: the current version is posted as a new message and the thread says why. Each approved post gets the note "Approved in chat by <name>". Taking the ✅ away before the posts go out puts them back to waiting for approval; where Social can't, the thread says so and links to the posts.
- **🚫 (`:no_entry_sign:`)** keeps the posts unpublished and asks what to change. Reply in the thread: wording on a network, a new image, a different quote or time. Claude (with `SOCIAL_ANTHROPIC_API_KEY`) proposes a change in the brand voice; once you clearly agree, it changes the posts in Social (they stay waiting for approval), posts the new versions as a new message, and the old thread says "Replaced by the new version" with a link. Act on the new message from then on.
- **"add an X version"** (or LinkedIn, Facebook, Instagram) in the thread, even after approval: that network's version of the same topic, with the same card and link, in its next free slot that week, comes here as its own approval message. The approved posts stay as they are. To do it for a whole week: "Add X versions of next week's posts".
- **"drop it"** (or "reject them", "don't post this") in the thread rejects the posts and deletes them from Social, so no drafts are left behind. One Social won't delete stays as a draft, and the reply says which.
- The channel is checked every minute by **Social · Approvals in chat**, so reactions and replies take up to a minute.
- Approvers are matched by the email on their chat account, so Chat must show email addresses (System Console → Site Configuration → Users and Teams → **Show Email Address**: true, the default).

### Asking for posts

Write a new message in Social approvals (not a reply), for example "Create a post and tag Globex, quoting them".

- Claude finds the company in the CRM (its record, notes and people) and, for quotes, in the website pages listed in `SOCIAL_QUOTE_PAGES` (for example `https://www.example.com/customers`). A quote must be found word for word there; otherwise, or when the request is unclear or the company isn't found, Claude asks in the thread. Answer there.
- It writes one post per connected X, Facebook, Instagram and LinkedIn channel in the brand voice, makes the image (a quote card for quotes: the quote, the customer's company name, and your logo and colours), and puts each post in the channel's next free queue slot, or at the time you named. An AI picture only when you ask for a picture, one per request. The customer's own logo isn't added to images.
- **Handles for tags** come from the company's CRM record: the X and LinkedIn fields Twenty has, and the **Instagram** and **Facebook** fields `scripts/setup-social.sh` adds to companies. A missing handle means no tag, and the thread says so.
- The thread then links to the approval message, which works as above.

## Blog posts and the content workflows (n8n)

Optional, if the company's website runs WordPress. Two workflows in `stack/n8n/content/`, imported switched off:

- **Content · Blog draft from a topic**: topic in, Claude writes the post, WordPress gets a **draft** with title, slug, excerpt, category and Yoast SEO title, description and focus keyword. A person edits and publishes it in WordPress. It starts from a webhook that checks the "Assistant webhook secret", so tagging it `assistant` lets people ask for a draft from Claude (Automations). Inputs: `topic`, `audience`, `notes`, `category`.
- **Content · New blog post to social drafts**: every 15 minutes it reads posts published since the last run, Claude writes an X, a LinkedIn and a Facebook version in the brand voice, and TryPost gets one **draft** per connected channel with a note linking the blog post. The blog link in each draft carries `utm_source=<network>&utm_medium=social&utm_campaign=<the post's slug>`. A person checks and schedules them in TryPost.

Set up (only if the company's website runs WordPress):

1. In WordPress: **Users → Profile → Application Passwords**, for a user who can edit posts.
2. In n8n, fill in the credentials the workflows use: **WordPress site** (site URL, user, application password), **Anthropic** (API key), **TryPost API key** (Header Auth: name `Authorization`, value `Bearer <key>`).
3. In each workflow's **Settings** node, set `wordpress_url` (the site's address) and `trypost_api_url` (`http://social/api`).
4. For the SEO fields, the site needs Yoast SEO and this plugin (for example `wp-content/mu-plugins/rest-seo-fields.php`), which lets the REST API write Yoast's fields:

   ```php
   <?php
   add_action('init', function () {
       foreach (['_yoast_wpseo_title', '_yoast_wpseo_metadesc', '_yoast_wpseo_focuskw'] as $key) {
           register_post_meta('post', $key, [
               'type' => 'string', 'single' => true, 'show_in_rest' => true,
               'auth_callback' => fn () => current_user_can('edit_posts'),
           ]);
       }
   });
   ```

   Without it the draft is still made; the SEO fields stay empty.
5. Run each workflow once with **Test run**, then switch them on.

TryPost can also follow the blog's feed itself: **Create → Feeds → Add feed** (`https://<site>/feed/`). New articles show there with **Create post**; nothing is drafted automatically. Feeds must be public addresses.

## Running it

- Memory: about 0.5 GB at idle (`mem_limit` 1 GB), plus about 10 MB for `social-redis`, up to 128 MB for `social-images` and up to 768 MB for `social-gotenberg` (Chromium starts on the first image and stops after 10 idle minutes). Queue workers: `SOCIAL_WORKERS` (default 3), each up to 256 MB; they take every queue, including each switched-on network's publishing queue (YouTube's too).
- Data: Postgres database `social` (nightly dump) and the `social_storage` volume (uploaded media).
- Logs: `docker compose logs social`.
- Upgrades: change `TRYPOST_VERSION` in `versions.env`. Migrations run when the container starts.
- After a change to `stack/social/sso.php` or `stack/social/automations.php`, run `docker compose restart social` (TryPost's PHP caches files until it restarts).
