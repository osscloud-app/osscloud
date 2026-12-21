# OSS business stack

Self-hosted, open-source replacements for the SaaS a small business usually pays for per user: CRM, team chat, scheduling, automation, e-signatures, invoicing, projects, email marketing, passwords, a status page and a help desk. Everything runs on one VPS behind Caddy, with Authentik as the single identity source and an installable launcher PWA.

Terms used here (**workspace**, **hub**, **front door**, `<base>`) are explained at the top of [docs/INSTALL.md](docs/INSTALL.md). The **tailnet** is your private Tailscale network: admin pages and SSH answer only devices on it.

## What's in the box

Each app belongs to a **profile**. `COMPOSE_PROFILES` in a workspace's `.env` decides which apps run (`--profiles` sets it when the workspace is created). Core always runs: Caddy, Postgres, Valkey, Authentik and the launcher.

| Profile | App | Replaces | Host | Set up |
|---|---|---|---|---|
| core | Authentik | n/a | `auth.` | [setup](docs/apps/authentik.md) |
| core | Launcher (PWA) | n/a | `apps.` | [setup](docs/apps/launcher.md) |
| `crm` | Twenty | HubSpot, Salesforce, Pipedrive | `crm.` | [setup](docs/apps/crm.md) |
| `chat` | Mattermost Team Edition | Slack, Microsoft Teams chat | `chat.` | [setup](docs/apps/chat.md) |
| `booking` | Cal.com | Calendly, Acuity | `book.` | [setup](docs/apps/booking.md) |
| `flows` | n8n | Zapier, Make | `flows.` (editor is tailnet-only) | [setup](docs/apps/flows.md) |
| `sign` | Documenso | DocuSign, Dropbox Sign | `sign.` | [setup](docs/apps/sign.md) |
| `invoice` | Invoice Ninja | FreshBooks, QuickBooks or Xero invoicing | `invoice.` | [setup](docs/apps/invoice.md) |
| `pm` | Plane | Jira, Asana, Linear | `pm.` | [setup](docs/apps/pm.md) |
| `marketing` | Mautic | Mailchimp, ActiveCampaign | `mkt.` | [setup](docs/apps/marketing.md) |
| `vault` | Vaultwarden (Bitwarden-compatible) | 1Password, LastPass, shared spreadsheets | `vault.` (`/admin` is tailnet-only) | [setup](docs/apps/vault.md) |
| `status` | Kener (off by default) | Atlassian Statuspage | `status.` (admin in the hub) | [setup](docs/apps/status.md) |
| `helpdesk` | Libredesk (off by default) | HelpDesk, Zendesk, Help Scout | `support.` (agents in the hub) | [setup](docs/apps/helpdesk.md) |
| `social` | TryPost (off by default) | Hootsuite, Buffer | `social.` (in the hub) | [setup](docs/apps/social.md) |
| `tables` | Teable (off by default) | Airtable, shared spreadsheets | `tables.` (in the hub) | [setup](docs/apps/tables.md) |
| `rooms` | Deal rooms, a small website per deal (off by default) | Dock, Trumpet, GetAccept | `rooms.` (in the hub) | [setup](docs/apps/rooms.md) |
| `links` | Shlink short links and QR images (off by default) | Bitly | `links.` (in the hub), short links on `LINKS_SHORT_HOST` | [setup](docs/apps/links.md) |
| `assistant` | AI assistant (off by default) | per-app AI add-ons, Zapier AI | `mcp.` (the AI apps' servers call it) | [setup](docs/apps/assistant.md) |
| `notetaker` | Notetaker (Attendee): records Zoom, Google Meet and Teams calls, runs apart from the workspaces (off by default) | Fathom | `NOTETAKER_HOST` | [setup](docs/apps/notetaker.md) |

## Get started

1. **Have ready** a server, a domain on Cloudflare, a Tailscale account and a backup bucket: the full list is under "What you need first" in [docs/INSTALL.md](docs/INSTALL.md).
2. **Install:** run it locally or deploy it to a server: [docs/INSTALL.md](docs/INSTALL.md).
3. **Set up each app:** [docs/apps/](docs/apps/README.md). Each app's page has a prompt to paste into Claude Code for the server steps and one to paste into Claude in Chrome for the steps in the app, plus best practices.
4. **Run it:** admin pages, backups, alerts and updates: [docs/OPERATIONS.md](docs/OPERATIONS.md). Releases and patching in detail: [docs/UPDATES.md](docs/UPDATES.md).

More:
- **Requirements (R1, R3, ...):** [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)
- **Outside accounts a workspace needs (mail sending, Zoom, Unsplash) and how they're entered:** [docs/OWN-ACCOUNTS.md](docs/OWN-ACCOUNTS.md)
- **A standby server for one workspace:** [docs/STANDBY.md](docs/STANDBY.md)

## Repository layout

```
compose.yaml            includes every file under stack/
stack/*.yaml            one file per app, plus infra.yaml (Caddy, Postgres, MySQL, Valkey, S3)
stack/initdb/           one DB + user per app, created on first start
stack/authentik/        blueprints: groups, forward-auth, per-app SSO, provisioning, password recovery
stack/n8n/              provisioning: workflows + the code they run
stack/mcp/              the AI assistant's MCP server and its tools
caddy/Caddyfile         TLS, forward-auth, public-path rules, CVE mitigations
edge/                   the front door: the Caddy that holds ports 80 and 443, and workspaces.list
hub/                    the hub: one page with every workspace a person belongs to (static files)
notetaker/              the call notetaker: Attendee patches, its gateway and local transcription
launcher/               the PWA shell: left app rail, apps open inside it (static files, no build step)
scripts/                gen-secrets.sh, check-versions.sh, setup-provisioning.sh, make-icons.py, ...
ops/                    systemd units for backups and the health watch, backup settings template, minimum versions
fleet/                  servers.example: the list of servers scripts/fleet.sh manages
releases/               release notes, one file per release tag; next/ holds the changes not yet released
versions.env            every image version, fixed by each release
```

## Licence

Copyright (C) 2026 the OSS Cloud authors.

The code in this repository is free software under the **GNU Affero General Public License, version 3** ([LICENSE](LICENSE)). That covers the scripts, Compose files, Caddy configuration, launcher, hub, provisioning, notetaker gateway and docs. You can use, change and share it. If you run a changed version for other people over a network, you must offer them its source code under the same licence.

The licence does not cover the name "OSS Cloud". You may say your work is based on this project, but you may not offer a copy or a service under that name, or one that could be mistaken for it, without the authors' permission.

The apps the stack runs (Authentik, Twenty, Mattermost and the rest) are not part of this licence. Each runs from its maker's own image, under its own licence, and some keep features for a paid edition. Two parts of this repository modify other projects and keep those projects' licences:
- `notetaker/attendee-patches/`: changes to Attendee, under its Elastic License 2.0.
- `stack/plane/web.Caddyfile`: adapted from Plane's own Caddyfile, under Plane's AGPL-3.0.

