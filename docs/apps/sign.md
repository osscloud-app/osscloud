# Sign (Documenso)

Send documents for e-signature. Replaces DocuSign and Dropbox Sign. Lives at `sign.<DOMAIN>`, or `sign.<company domain>` with `--company-domain` (a `scripts/new-workspace.sh` option, see [INSTALL.md](../INSTALL.md)). Profile `sign`.

Staff sign in through Authentik only, and Documenso makes their account on their first sign-in. Signers never need an account.

## Set it up with Claude

Open this repository in Claude Code on your computer and paste this prompt. Claude asks for each value it needs, shows every command before it runs it, and takes keys from your clipboard, never the chat ([how the prompts work](README.md)).

```text
Set up Sign (Documenso) for one workspace of this stack, following docs/apps/sign.md.

First ask me which workspace, the server's SSH name, the workspace's folder on the server (usually /srv/workspaces/<workspace>) and the platform checkout's folder (usually /opt/oss), and where the document-signing certificate file (.p12 or .pfx) is on my computer, if we have one yet.

Then follow "Server steps" in order. Show me each command before you run it, and wait for my OK before anything that changes .env, replaces a file or restarts a service. Keys, secrets and passwords never go on a command line or into this chat. For each one, ask me to copy it from the password manager to my clipboard, then run the page's pbpaste command for it, which sends the clipboard over SSH to a script on the server; then clear my clipboard with pbcopy < /dev/null. If the server has no scripts/set-key.sh, its workspace is on an older release: stop and tell me, rather than typing the key some other way.

When it's done, check the "Check it worked" list on the page. Then tell me what's left, word for word from "In the app".
```

Everything below is what the prompt works from. Click a section to open it: the company admin's prompt for Claude in Chrome (for after the server part), what to have ready, the server steps and how to check them, the steps in the app, best practices, and fixes for common problems.

<details>
<summary><b>For the company's admin: paste into Claude in Chrome</b></summary>

```text
Help me check our e-signature app (Documenso). It's already installed.

First ask me for its address (for example sign.acme.example) and an email address of mine to send a test document to.

Then:
1. Open the address and sign in with "Company sign-in". Let me type my password or code myself if asked.
2. Upload a one-page test PDF I choose, add me as the signer with one signature field, and show me the summary before sending. Send it only after my OK.
3. Tell me to open the email and sign it. When I say it's signed, download the signed PDF and tell me what the signature panel says about the certificate.

Ask before anything that sends, publishes or deletes. At the end, tell me what's done and what's left.
```

</details>

<details>
<summary><b>What you need first</b></summary>

- **Host:** `SIGN_HOST`. The default, `sign.<DOMAIN>`, needs nothing else. With `--company-domain` it's `sign.<company domain>`, and the company adds its CNAME to `server.<base>` from the workspace's Next list ([INSTALL.md](../INSTALL.md), Server steps, step 8).
- **Mail sending** set up for the workspace ([OWN-ACCOUNTS.md](../OWN-ACCOUNTS.md#1-email-sending)): signing requests go by email.
- **For production, a document-signing certificate** from a trusted certificate authority, as a PKCS#12 file (`.p12` or `.pfx`), plus its passphrase. `scripts/gen-secrets.sh` makes a self-signed one, valid for three years. It's fine for testing, but PDF readers show its signatures as untrusted.

</details>

<details>
<summary><b>Server steps</b></summary>

In the workspace folder on the server:

1. Run `scripts/gen-secrets.sh --add-missing`, so `.env` has Sign's settings and fresh secrets. Make sure `sign` is in `COMPOSE_PROFILES` and run `docker compose up -d`.
2. **Replace the certificate** before the first real document. Skip this step while the company has no certificate yet; the self-signed one stays in use.
   1. From your computer, copy the CA's certificate file over the self-signed one. The file isn't in git.
      ```bash
      scp <certificate file> <server>:<workspace folder>/stack/documenso/cert.p12
      ```
   2. On the server, in the workspace folder, make it readable by the container: `chmod 644 stack/documenso/cert.p12`. The passphrase protects it.
   3. Store its passphrase from the clipboard: `pbpaste | ssh <server> 'cd <workspace folder> && scripts/set-key.sh DOCUMENSO_SIGNING_PASSPHRASE'`. A passphrase with spaces, quotes, `$`, `#`, `\` or a backtick is refused; re-export the certificate with a simpler one.
   4. Run `docker compose up -d --no-deps --force-recreate documenso`.
3. Run `scripts/setup-provisioning.sh`, so People can give Sign.
4. **Optional: one organisation for everyone.** Once the company's organisation exists in Documenso (step 4 of "In the app"), put its name or its url slug (the part after `/o/` in its address) in `.env` as `DOCUMENSO_ORGANISATION`, for example `DOCUMENSO_ORGANISATION=acme`, and run `scripts/setup-provisioning.sh` again. The url slug is safer: it can't be shared by two organisations, and renaming the organisation doesn't change it.

### Check it worked

- `https://<SIGN_HOST>/signin` goes straight to the company's sign-in page.
- With `DOCUMENSO_ORGANISATION` set: `scripts/setup-provisioning.sh` prints `organisation members: add, remove (<the value>)`, and after the next sync (hourly, or when someone's access changes) everyone with Sign who has signed in once is listed at `https://<SIGN_HOST>/o/<url slug>/settings/members`.
- A test document sent to yourself arrives by email, can be signed, and the signed PDF opens with a valid signature.

</details>

<details>
<summary><b>In the app</b></summary>

1. Give people **Sign** in People. Their account appears the first time they sign in.
2. Brand colours come from the workspace's branding, **People → Branding** ([BRANDING.md](../BRANDING.md)). Other colours an admin sets in Documenso are kept.
3. The admin page, `https://<SIGN_HOST>/admin`, answers only on the tailnet ([OPERATIONS.md](../OPERATIONS.md#admin-pages)). Documenso's own admin role is given by hand. Provisioning makes everyone a member.
4. To share templates and documents in one place, make an organisation in Documenso and give it the company's name. Whoever makes it is its owner. Then set `DOCUMENSO_ORGANISATION` (Server steps, step 4). From then on:
   - Everyone given Sign in People joins it as a **Member** once their account exists, so at the first sync after their first sign-in. Making someone a Manager or Admin of it is done in Documenso and is kept.
   - When their Sign access is removed, they're taken out of it as well as switched off. Their documents stay. Its owner is never taken out.
   - Its members are listed at `https://<SIGN_HOST>/o/<url slug>/settings/members`.
   - On the People page, a Sign problem saying `no Sign organisation named ...` means the value doesn't match: check the name, or the url slug at `https://<SIGN_HOST>/o/<url slug>/settings/general`.

</details>

<details>
<summary><b>Best practices</b></summary>

- **Use a certificate from a trusted CA in production.** Signatures made with the self-signed one are valid but show as "unknown signer" in PDF readers. Buy a document-signing certificate in the company's legal name.
- **Keep the certificate and its passphrase in the password manager.** Note its expiry date and renew it before then; documents signed earlier stay valid.
- **Export the certificate with the classic algorithms.** Documenso's signer reads PKCS#12 files made the classic way. If signing fails after a swap, re-export the file with OpenSSL 3's `-legacy` option.
- **Put Sign on the company's own domain** (`sign.acme.example`). Signers then see the company's name in links and emails, not the server's.
- **Deactivate leavers in People.** Their account is disabled and their sessions end, they leave the organisation, and their documents and signatures stay.
- **Signers need nothing.** Don't ask outside signers to make an account; the email link is enough.

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **Signing fails, or Documenso won't start after the certificate swap:** the passphrase in `.env` doesn't match, or the file uses algorithms the signer can't read. Check the passphrase, re-export with `-legacy` if needed, and recreate the container.
- **Locked out** (Authentik sign-in broken): email and password sign-in is off. As a break-glass, set `NEXT_PUBLIC_DISABLE_EMAIL_PASSWORD_SIGNIN` and `NEXT_PUBLIC_DISABLE_EMAIL_PASSWORD_SIGNUP` to `"false"` in `stack/documenso.yaml`, then recreate `documenso`. Undo it afterwards: it's a change to a tracked file, and the next upgrade expects a clean checkout.
- **Single sign-on fails on a local dev stack:** run `scripts/trust-local-ca.sh`, so Documenso trusts the front door's local certificate.

</details>
