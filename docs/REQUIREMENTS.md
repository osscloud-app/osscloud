# Requirements

The requirements the stack meets. Other files cite them by number (R1, R3, ...),
so the numbers never change.

| # | Requirement |
|---|---|
| R1 | **Data residency.** Servers and databases stay in the region or country the admin chooses. |
| R3 | **No per-user licence costs.** No app or feature the stack relies on needs a per-user licence; an app that would is left out or worked around. |
| R4 | **Roles flow from Authentik.** No manual role management across apps: one place decides who has which app and role. |
| R5 | **On deprovision, deactivate users. Never delete them.** A deactivated user can't sign in, and their records, history and ownership stay. |
| R6 | **No separate handover docs.** A workspace can run on its own: its server and this repository's docs are all it needs, and its own admin can patch it. |
| R8 | **The launcher is an installable PWA**, so people open one app on their phone or desktop. |
| R10 | **At least two mail subdomains:** one for transactional mail, one for bulk, so bulk-mail complaints don't affect password resets and invoices. |
| R11 | **Mail subdomains are numbered or dated** (`mail1`/`mail2`/`mail3`, or `go2026`/`go2027`), so a burned one can be rotated out without renaming anything else. |

## Where data leaves the server (R1)

- **Backups** are encrypted on the server before upload.
- **The notetaker** sends only transcript text, to Claude (Anthropic's API), for summaries.
- **Mail** goes through the company's own SMTP provider (`SMTP_*`, for example Amazon SES): every email the apps send, with its recipients and content.
- **Email check** (optional, `SES_VALIDATE_*`): the AI assistant's marketing tools send each new address to Amazon SES to check it.
- **AI features** (optional, each only with its own key): the help desk's reply drafts and summaries (`HELPDESK_ANTHROPIC_API_KEY`), the email-to-CRM sync's reading of signatures and replies (`CRM_SYNC_ANTHROPIC_API_KEY`) and Social's post writing (`SOCIAL_ANTHROPIC_API_KEY`) send that text to Claude (Anthropic's API).
- **AI pictures** for Social posts (optional, `SOCIAL_OPENAI_API_KEY`) send the picture's description to OpenAI's image API.
- **The AI assistant** (`assistant` profile): the AI apps' servers (Claude, ChatGPT, Copilot Studio) call the workspace and see what each tool returns.
- **Launcher photos** (optional, `UNSPLASH_ACCESS_KEY`): the server sends only photo search terms to Unsplash.
- **Push notifications** for Chat reach phones and browsers through the
  browser makers' push services (Google, Apple, Mozilla, Microsoft). They
  carry only the sender, the channel and the kind of message, never the text,
  and they're encrypted end to end for the browser.
