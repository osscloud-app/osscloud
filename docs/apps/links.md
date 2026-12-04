# Links (Shlink)

Short links with click counts and QR images. The staff app is at `LINKS_HOST` (`links.<domain>`); the short links themselves are on `LINKS_SHORT_HOST`, best a short domain of the company's own (`acme.link/spring`). Social posts and the assistant make short links on their own. Replaces Bitly. Off by default (profile `links`).

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Links for one workspace of this stack, following docs/apps/links.md.

First ask me which workspace, the server's SSH name and the workspace's folder on the server (usually /srv/workspaces/<workspace>). Then ask for each value under "What you need first" on that page, one at a time. Explain each value in a sentence.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env or restarts a service. Keys, secrets and passwords never go on a command line or into this chat.

When it's done:
- check the "Check it worked" list on the page;
- list what's left for the company's admin, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me start using Links (short links). It's installed, and I'm signed in to it in this browser (the Links icon in the hub).

First ask me which web pages I share most (the booking page, a price list, a sign-up form) and where (flyers, signs, email signatures, slides).

Then, for each page:
1. Make a short link with a short custom code I agree to (for example "book" or "prices"), a title, and a tag for where it's used.
2. Show me the short link and its QR image.

Don't delete anything. At the end, list the links you made.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **A short domain, optional but best:** a short name the company owns just for links (`acme.link`, `acme.to`), as `LINKS_SHORT_HOST`. Its DNS: an A and AAAA record to the server (or a CNAME where the DNS host allows one at the top of a domain). Without one, links are on `l.<domain>`.
- **The company's website**, as `LINKS_HOME_URL`: the short domain's home page and unknown codes go there.
- **Countries, optional:** a free MaxMind license key (maxmind.com, GeoLite2) as `LINKS_GEOLITE_KEY` (`scripts/set-key.sh`). Without it, clicks have no country.
- About 500 MB of free memory on the server.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Add `links` to `COMPOSE_PROFILES` in `.env`, set `LINKS_SHORT_HOST` and `LINKS_HOME_URL`, and run `scripts/gen-secrets.sh --add-missing`.
2. With a short domain: in the platform checkout, add it to the end of the workspace's line in `edge/workspaces.list` and run `scripts/edge-sync.sh` once its DNS answers. New workspaces take `--short-domain acme.link` in `scripts/new-workspace.sh`.
3. Run `scripts/setup-links.sh`. It makes the database, starts Shlink, checks the API key and gives it to Caddy, Social and the assistant.

### Check it worked

- `docker compose ps links links-redis links-web` shows all three healthy.
- People has a **Links** column. Give it to yourself, then open the **Links** icon in the hub and make a link.
- `curl -sI https://<short host>/<code>` answers `302` with the long address in `Location`; the click shows in Links.
- `https://<short host>/rest/health` answers `404`: the API isn't on the short domain.

</details>

<details>
<summary><b>In the app</b></summary>

In People, give Links to the people who make links. In Links, make the links the company shares most with short custom codes (`/book`, `/prices`), and use their QR images on print.

</details>

<details>
<summary><b>How it works</b></summary>

- **Two hosts:** the short domain only redirects (`302`, not cached, so a changed destination applies at once). The staff app at `LINKS_HOST` is behind the sign-in and People's **Links** access; Caddy adds the API key to its calls, so browsers never hold it.
- **Clicks:** every visit is counted, with bots marked apart, the site it came from, the browser, and with `LINKS_GEOLITE_KEY` the country. Addresses are anonymized.
- **Changing a link:** edit its long address in Links (or ask Claude); the short link and its QR image keep working everywhere they were posted or printed.
- **Social posts:** with `social` on, each link to the company's own sites in a post becomes a short link to the address with its UTM tags, one per network and campaign, tagged `social`, the network and the campaign. Instagram captions get the short address without `https://`, so people can type it. In Links, filter by a campaign's tag to compare networks, or ask Claude for the campaign's clicks.
- **The assistant** (Claude assistant in People): makes, finds and changes links, reads their clicks (by day, site and country, or per tag) and draws QR images ([ASSISTANT.md](../ASSISTANT.md)).
- **QR images:** in Links, from a link's menu; or ask Claude for a small, medium or large PNG.

</details>

<details>
<summary><b>Best practices</b></summary>

- Use a custom code for anything printed (`/book`), and tag each link with where it's used (`flyer`, `booth`, `signature`).
- Point print and QR images at a short link, never straight at a page: the page can move without reprinting.
- Keep the short domain only for links: no website or email on it.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **The staff app asks for a server or shows "could not connect":** Caddy doesn't have the key yet. Run `scripts/setup-links.sh` again; it recreates Caddy when needed.
- **A short link shows the company's site instead of the page:** the code doesn't exist on that domain. Check it in Links.
- **Social posts still have long links:** `scripts/setup-links.sh` gives the key to Social only when n8n is running; run it again, or `scripts/setup-social.sh`.
- **No countries:** set `LINKS_GEOLITE_KEY` and run `docker compose up -d links`; the country file downloads on start.

</details>
