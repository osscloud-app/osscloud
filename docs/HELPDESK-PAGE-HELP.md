# Help desk: help articles per page

The chat widget's Help card can show different articles depending on the page
the visitor is on. **Page rules** are a list of page patterns, each with its
own articles, so a visitor on `app.example.com/projects/42/settings` sees
project-settings help and one on `/billing/invoices` sees billing help. Page
rules need the patched Libredesk image (see
[Keeping it through updates](#keeping-it-through-updates)).

## How it works

**Visitor (chat widget, home screen)**

- The Help card shows "Search articles", then the articles for the page the
  visitor is on, headed "Help for this page".
- No rule matches: the default list (or the 5 most popular), headed
  "Popular articles".
- A page's articles **replace** the defaults; search still covers everything.
- Tapping an article opens it in the widget's reader; Back returns.
- When the page changes, the list follows the next time the home screen shows.
  It never changes under someone reading an article.
- Unpublished articles, or ones missing in the visitor's language, are skipped
  quietly.
- The page decides, not whether the visitor is signed in. The marketing site,
  the app's sign-in pages and the signed-in app each get their own rules, so
  someone on `app.example.com/login` sees sign-in help (reset password) and
  someone on `example.com/pricing` sees plan and pricing articles.

**Admin (in the help desk at `support.<company domain>`, opened from the hub: Admin → Inboxes → each chat inbox → Content → Help center)**

- "Default articles": the list shown when no rule matches.
- "Page rules": each rule has a name, pages (one pattern per line) and up to
  10 articles in drag order. Rules are dragged into order; the first match
  wins.
- An article that's unpublished or deleted shows "Article unavailable" in the
  rule.
- The preview pane has a "Preview as page" field: type an address, see which
  rule matches and what the widget would show.

**Limits:** at most 100 rules per inbox, 20 patterns and 10 articles per rule,
rule names up to 128 characters, patterns up to 2048.

## Page patterns

Page rules match addresses the same way as proactive messages (the chat
inbox's messages that pop up on chosen pages):

- `*` matches anything, including `/`, so ids (`/projects/42`) never go in a
  rule.
- A pattern starting with `/` matches that path on any site; `host/path`
  matches only that host. Each site normally has its own chat inbox (see
  [Two chat inboxes](#two-chat-inboxes)), so plain paths are enough.
- The `?query` and `#fragment` are ignored unless the pattern has a `?`.
- **The first matching rule wins**, top to bottom.

### Example: a SaaS app

Lay rules out by **section first**: one catch-all per section covers every
page from day one, and a page only gets its own rule when its help should
differ from its section's. New pages fall under their section's catch-all
until someone gives them a rule. Specific rules sit directly above their
section's catch-all.

The **App chat** inbox's rules, in order:

| Order | Rule | Patterns | Articles about |
|---|---|---|---|
| 1 | Signed out | `/login*`, `/signup*`, `/reset-password*` | signing in, resetting a password |
| 2 | Project settings | `/projects/*/settings*` | members, permissions, archiving |
| 3 | Projects | `/projects`, `/projects/*` | creating and using projects |
| 4 | Billing | `/billing*` | plans, invoices, payment methods |
| 5 | Account settings | `/settings`, `/settings/*` | profile, notifications, security |
| 6 | Admin | `/admin`, `/admin/*` | managing the organisation's users |
| 7 | Everything else in the app | `/*` | getting started |
| — | Default articles | none in practice: rule 7 takes every other app page | |

What the order has to respect:

- **A specific rule names its section.** `/projects/*/settings*`, never
  `/*/settings*`: `*` crosses `/`, so that would catch every settings page
  in every section, such as `/admin/team/settings`.
- **Specific above general.** Rule 2 must sit above rule 3: `/projects/*` also
  matches `/projects/42/settings`, and the first match wins.
- **Catch-alls go last.** `/*` is the very last rule, or it would take the
  sign-in, billing and settings pages.
- **`/settings/*` doesn't match `/settings` itself** (there's a `/` to match),
  so a section whose top page has no trailing part lists both.

The **Website chat** inbox would have its own short list, for example
`/pricing*` (plans and billing questions), `/docs*` (getting started), then
default articles everywhere else.

### Rules that depend on the visitor

The site can set `LibredeskSettings.pageContext`, a small JSON object such as
`{"area": "workspace", "role": "editor"}`. The widget sends it with the page
address, and a rule's optional "Only when" conditions (`role = viewer, editor`,
one per line) must all match. Rules without conditions match on the page
alone. The admin preview takes a page context too.

## Two chat inboxes

The marketing site and the app can get separate chat (Live Chat) inboxes, each
with its own widget snippet, page rules, default articles, proactive messages
and routing:

- **Website chat:** embedded on the company's website, with rules for
  marketing pages.
- **App chat:** embedded in the web app; its trusted domain is the app's own
  address only. Holds the app's section rules.

Both use the same help center, so an article is written once and picked in
either inbox. Tickets from both land in the same help desk; the inbox shows
where each came from. A visitor's chat history is kept per inbox, so a chat
started on the marketing site doesn't show in the app's widget (it's still on
their contact record for agents).

`stack/helpdesk/setup.mjs` identifies the inboxes by **UUID**, not by name, so
admins can rename them. It records each inbox's UUID in the workspace `.env`
when it makes it (`HELPDESK_WEBSITE_INBOX`, `HELPDESK_APP_INBOX`); for an
existing chat inbox that setup didn't make, set `HELPDESK_WEBSITE_INBOX` to
its UUID by hand. It makes whichever is missing (named "Website chat" and
"App chat"), prints both snippets, and sets each one's trusted domains from
its own setting (`HELPDESK_EMBED_ORIGINS` for the website,
`HELPDESK_APP_EMBED_ORIGINS` for the app). It never renames an existing inbox.

**Embedding in the app:** the web app embeds the App chat inbox's widget
snippet (its own code, not this repository's), and should leave it off pages
where help isn't wanted. Set `HELPDESK_APP_EMBED_ORIGINS` (e.g.
`https://app.example.com`) in the workspace's `.env`; setup applies it to App
chat.

## Where rules are stored

Rules live in the inbox's own config, next to the default articles. An
unpatched Libredesk drops them the next time someone saves the inbox, so the
image check below matters; nightly backups still hold them.

The widget's help request (`GET /api/v1/widget/chat/help`) takes an optional `page_url`
query parameter.
The first matching rule's `article_ids` replace `featured_ids` in the
response, and `page_match: true` is added. Without `page_url`, or with no
match, the response is the default list.

## Keeping it through updates

The changes are commits on top of an upstream Libredesk tag, kept on branch
`oss` of a patched copy of Libredesk, not edits to a running container.

- **Image**: that copy's CI runs the tests, builds (`make build`, then
  upstream's Dockerfile) and pushes `ghcr.io/<owner>/libredesk:2.9.2-ossN`
  (public, so the server needs no registry login). Images are built in CI,
  not on the server.
- **Stack**: `stack/helpdesk.yaml` takes the image from `LIBREDESK_IMAGE` in
  `versions.env` ([UPDATES.md](UPDATES.md#where-things-come-from)). Point it
  at your own build to run that instead. `scripts/check-versions.sh` fails if
  `LIBREDESK_IMAGE` isn't a `ghcr.io/<owner>/libredesk` image, or its tag
  doesn't start with `LIBREDESK_VERSION`.
- **Upgrading Libredesk**: rebase `oss` onto the new tag. If it conflicts or
  the tests fail, the build stops and nothing deploys until the commits are
  refreshed. Then bump `LIBREDESK_VERSION` and `LIBREDESK_IMAGE` together in
  `versions.env`, release (its `releases/<tag>.md` lists `setup: helpdesk`,
  for the ticket-code SQL). The nightly advisories job opens an issue when
  upstream releases.

## Image version

Everything on this page is in the help desk image that `versions.env` names (`LIBREDESK_IMAGE`).
