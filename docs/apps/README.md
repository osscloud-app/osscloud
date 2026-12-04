# Setting up each app

Before any app, the server and the workspace must exist: see [INSTALL.md](../INSTALL.md).

Each app has its own page. It opens with the prompt that sets the app up: copy it into Claude and it does the setup with you. You don't paste any code or commands. Everything else on the page, including the company admin's prompt, what to have ready, the server steps, the steps in the app, best practices and fixes, is in sections you click to open.

There are two kinds of prompt:

- **For the server operator: paste into Claude Code.** Open this repository in Claude Code on your own computer; it reaches the server over SSH. Claude reads the app's page and asks for each value it needs. It shows every command before running it and waits for your OK before it changes `.env` or restarts anything. Keys never go on a command line, into the chat or onto the screen. You copy each one from the password manager, and Claude pipes your clipboard over SSH to a script on the server:

  ```bash
  pbpaste | ssh server.example.com 'cd /srv/workspaces/acme && scripts/set-key.sh HELPDESK_ANTHROPIC_API_KEY'
  ```

  `scripts/set-key.sh` stores any key `.env.example` lists, and a few keys have a script of their own (mail, Unsplash, the notetaker); each page names the one to use. Claude then clears the clipboard with `pbcopy < /dev/null`. On Linux, use `wl-paste` or `xclip -o -selection clipboard` for `pbpaste`.
- **For the company's admin: paste into Claude in Chrome.** Sign in to the app in Chrome, open Claude in Chrome and paste the prompt. Claude does the clicks. It stops so you can type passwords, keys and verification codes yourself, and it asks before anything that sends, publishes or deletes.

Do the server prompt first. When it's done, it lists what's left for the company's admin.

## Apps

| App | Product | Setup page |
|---|---|---|
| Sign-in and People | Authentik | [authentik.md](authentik.md) |
| Launcher and hub | (this repository) | [launcher.md](launcher.md) |
| CRM | Twenty | [crm.md](crm.md) |
| Chat | Mattermost | [chat.md](chat.md) |
| Booking | Cal.com (cal.diy) | [booking.md](booking.md) |
| Automations | n8n | [flows.md](flows.md) |
| Sign | Documenso | [sign.md](sign.md) |
| Invoices | Invoice Ninja | [invoice.md](invoice.md) |
| Projects | Plane | [pm.md](pm.md) |
| Email marketing | Mautic | [marketing.md](marketing.md) |
| Passwords | Vaultwarden | [vault.md](vault.md) |
| Status page | Kener | [status.md](status.md) |
| Help desk | Libredesk | [helpdesk.md](helpdesk.md) |
| Social | TryPost | [social.md](social.md) |
| Tables | Teable | [tables.md](tables.md) |
| Deal rooms | (this repository) | [rooms.md](rooms.md) |
| Links | Shlink | [links.md](links.md) |
| Phone | Asterisk | [phone.md](phone.md) |
| Claude assistant | MCP server | [assistant.md](assistant.md) |
| Notetaker | Attendee | [notetaker.md](notetaker.md) |
