// One-time setup of a workspace's Help desk (Libredesk).
// Run by scripts/setup-helpdesk.sh inside the notify container (Node, on the
// workspace network), with its settings as JSON on stdin (secrets never on a
// command line). Safe to re-run: each step looks before it changes.
//
// Prints one JSON line on stdout, also when a step fails: {token?, widget?,
// signIn?}. `token` is n8n's API key ("key:secret"), only when it was made
// just now; the shell script saves it even if a later step failed. Progress
// goes to stderr.
// Exit 3: no API key and Libredesk's password sign-in is closed (sign-in goes
// through Authentik only), so nothing could be changed.
// Exit 4: everything else done, but Libredesk couldn't reach Authentik to
// switch on sign-in through it (re-run once Authentik is up).

import fs from 'node:fs';

const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
const base = cfg.base || 'http://helpdesk:9000';
const say = (m) => process.stderr.write(`  ${m}\n`);
const out = {};
const finish = (code) => { process.stdout.write(JSON.stringify(out) + '\n'); process.exit(code); };
const die = (m) => { process.stderr.write(`error: ${m}\n`); finish(1); };

// --- HTTP: API key when there is one, else System's session (cookie + CSRF).
let auth = null;
const jar = {};
function keepCookies(res) {
  for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
async function api(method, path, body, { ok = [] } = {}) {
  const headers = { Accept: 'application/json', 'X-Forwarded-Proto': 'https' };
  if (auth) headers.Authorization = 'token ' + auth;
  else {
    headers.Cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (jar.csrf_token) headers['X-CSRFTOKEN'] = jar.csrf_token;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  keepCookies(res);
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok && !ok.includes(res.status)) die(`${method} ${path} -> ${res.status} ${data && data.message ? data.message : ''}`);
  return { status: res.status, data: data && data.data !== undefined ? data.data : data, message: (data && data.message) || '' };
}

// --- 1. Wait for Libredesk.
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  try { up = (await fetch(base + '/health')).ok; } catch { /* starting */ }
  if (!up) await new Promise((r) => setTimeout(r, 3000));
}
if (!up) die('Libredesk is not answering on ' + base);

// --- 2. Sign in: n8n's API key if it still works, else System's password
// once (Libredesk keeps its password form open while no OIDC provider is on)
// to make that key.
if (cfg.token) {
  auth = cfg.token;
  const me = await api('GET', '/api/v1/agents/me', undefined, { ok: [401, 403] });
  if (me.status !== 200) { auth = null; say('saved API key no longer works; making a new one'); }
}
if (!auth) {
  await api('GET', '/', undefined, { ok: [200, 302, 404] }); // csrf cookie
  const login = await api('POST', '/api/v1/auth/login', { email: 'System', password: cfg.adminPassword }, { ok: [400, 401, 403, 404] });
  if (login.status !== 200) {
    process.stderr.write("Libredesk's password sign-in is closed (sign-in through Authentik only) and there's no working API key.\n");
    finish(3);
  }
  const key = await api('POST', `/api/v1/agents/${login.data.id}/api-key`);
  auth = `${key.data.api_key}:${key.data.api_secret}`;
  out.token = auth;
  say('API key made for n8n (System user)');
}

// --- 3. General settings: address, name, time zone.
const general = (await api('GET', '/api/v1/settings/general')).data;
const want = {
  'app.root_url': `https://${cfg.host}`,
  'app.site_name': `${cfg.company} Help desk`,
  'app.timezone': cfg.timezone,
  'app.lang': 'en-US',
};
if (String(general['app.favicon_url'] || '').includes('localhost')) want['app.favicon_url'] = `https://${cfg.host}/favicon.ico`;
// The address is set once; a later change of site name or time zone in
// Libredesk's admin is kept on a re-run.
if (general['app.root_url'] === want['app.root_url']) { delete want['app.site_name']; delete want['app.timezone']; }
if (Object.entries(want).some(([k, v]) => general[k] !== v)) {
  const body = { ...general, ...want };
  for (const k of ['app.update', 'app.version', 'app.restart_required']) delete body[k];
  await api('PUT', '/api/v1/settings/general', body);
  say(`settings: address https://${cfg.host}, name and time zone`);
} else say('settings: already set');

// --- 4. Mail Libredesk sends itself (password resets, mentions,
// assignments): the workspace's SES login. Replies on tickets go out through
// each email inbox's own mailbox.
if (cfg.smtp && cfg.smtp.password) {
  await api('PUT', '/api/v1/settings/notifications/email', {
    'notification.email.enabled': true,
    'notification.email.host': cfg.smtp.host,
    'notification.email.port': Number(cfg.smtp.port) || 587,
    'notification.email.username': cfg.smtp.user,
    'notification.email.password': cfg.smtp.password,
    'notification.email.email_address': `${cfg.smtp.fromName || cfg.company} <${cfg.smtp.from}>`,
    'notification.email.auth_protocol': 'login',
    'notification.email.tls_type': 'starttls',
    'notification.email.tls_skip_verify': false,
    'notification.email.max_conns': 2,
    'notification.email.max_msg_retries': 2,
    'notification.email.idle_timeout': '15s',
    'notification.email.wait_timeout': '5s',
    'notification.email.hello_hostname': '',
  });
  say(`agent notification mail: ${cfg.smtp.from} through ${cfg.smtp.host}`);
} else say('agent notification mail: off (no SMTP password in .env; scripts/set-smtp.sh)');

// --- 5. Sign-in through Authentik. Caddy and the Authentik client both
// expect provider number 1 (/api/v1/oidc/1/...). Libredesk reads Authentik's
// discovery document as it saves, so Authentik must be up with the "Help
// desk" client (blueprint stack-sso.yaml) by now; if not, the rest still
// runs and the script exits 4 so it can be re-run.
let signInLater = false;
const oidcBody = {
  name: `${cfg.company} sign-in`,
  provider: 'Custom',
  provider_url: cfg.oidcURL || `https://${cfg.authHost}/application/o/libredesk/`,
  client_id: 'libredesk',
  client_secret: cfg.oidcSecret,
  enabled: true,
};
const providers = (await api('GET', '/api/v1/oidc')).data || [];
const saved = !providers.length
  ? await api('POST', '/api/v1/oidc', oidcBody, { ok: [400, 500, 502] })
  : providers.some((x) => x.id === 1)
    ? await api('PUT', '/api/v1/oidc/1', oidcBody, { ok: [400, 500, 502] })
    : die('Libredesk has sign-in providers, but none is number 1');
if (saved.status !== 200) {
  signInLater = true;
  say(`sign-in through Authentik: NOT on yet, Libredesk couldn't read Authentik's settings (${String(saved.message || saved.status).slice(0, 160)})`);
} else if (!providers.length && saved.data.id !== 1) {
  die(`the sign-in provider was made as number ${saved.data.id}, but Caddy and Authentik expect 1`);
} else say(`sign-in through Authentik: ${providers.length ? 'updated' : 'on'}`);
out.signIn = !signInLater;

// --- 6. Help center "help" (Caddy sends the bare address there).
const centers = (await api('GET', '/api/v1/help-centers')).data || [];
let hc = centers.find((c) => c.slug === 'help');
if (!hc) {
  hc = (await api('POST', '/api/v1/help-centers', {
    name: `${cfg.company} Help`,
    slug: 'help',
    page_title: `${cfg.company} Help`,
    meta_description: `Answers and support from ${cfg.company}`,
    default_locale: 'en',
    allowed_locales: ['en'],
  })).data;
  say('help center: made (add articles in Admin -> Help center)');
} else say('help center: already there');

// --- 7. Chat inboxes (the widget and its contact form): one for the
// website and, when HELPDESK_APP_EMBED_ORIGINS is set, one for its web app.
// Each has its own page rules for help articles (docs/HELPDESK-PAGE-HELP.md).
// They're told apart by UUID (saved in .env), never by name: admins rename
// them. With none saved, a workspace's one existing chat inbox is adopted as
// the website's. Trusted domains are only set when an inbox is made.
const inboxes = (await api('GET', '/api/v1/inboxes')).data || [];
const chats = inboxes.filter((i) => i.channel === 'livechat');
const snippet = (uuid) =>
  `<script>window.LibredeskSettings = { baseURL: "https://${cfg.host}", inboxID: "${uuid}" };</script>\n` +
  `<script async src="https://${cfg.host}/widget.js"></script>`;
const makeChat = async (name, origins) => {
  const tpl = structuredClone(cfg.chatTemplate);
  tpl.brand_name = cfg.company;
  tpl.website_url = origins[0] || `https://${cfg.host}`;
  tpl.trusted_domains = origins.map((o) => o.replace(/^https?:\/\//, ''));
  if (hc && hc.id) tpl.help.help_center_id = hc.id;
  return (await api('POST', '/api/v1/inboxes', { name, channel: 'livechat', enabled: true, config: tpl })).data;
};
// Finds the inbox saved in .env, adopts one (website only), or makes it.
// Returns null when .env names an inbox that no longer exists.
const chatInbox = async (label, saved, adopt, name, origins) => {
  if (saved) {
    const found = chats.find((i) => i.uuid === saved);
    if (!found) say(`${label}: inbox ${saved} (from .env) doesn't exist; clear it in .env to make a new one`);
    else say(`${label}: already there ("${found.name}")`);
    return found || null;
  }
  if (adopt) {
    say(`${label}: already there ("${adopt.name}")`);
    return adopt;
  }
  const made = await makeChat(name, origins);
  say(`${label}: made "${name}"`);
  return made;
};
out.inboxes = {};
const site = await chatInbox(
  'website chat', cfg.websiteInbox,
  cfg.websiteInbox ? null : chats.find((i) => i.uuid !== cfg.appInbox),
  'Website chat', cfg.embedOrigins || []);
if (site && site.uuid) {
  out.inboxes.website = site.uuid;
  out.widget = snippet(site.uuid);
}
if ((cfg.appEmbedOrigins || []).length) {
  const app = await chatInbox('app chat', cfg.appInbox, null, 'App chat', cfg.appEmbedOrigins);
  if (app && app.uuid) {
    out.inboxes.app = app.uuid;
    out.appWidget = snippet(app.uuid);
  }
}

// --- 8. "We got your message": a reply with the ticket number to every new
// conversation (email and chat), except from no-reply senders. Made once;
// edit or switch it off in Admin -> Automations. A re-run adds the no-reply
// condition to a rule made before it existed.
const RULE = 'Acknowledge new tickets';
const NO_REPLY = {
  field: 'contact_email', field_type: 'conversation', operator: 'not contains',
  value: 'noreply,no-reply,donotreply,do-not-reply,mailer-daemon,postmaster@',
  case_sensitive_match: false,
};
const rules = (await api('GET', '/api/v1/automations/rules?type=new_conversation')).data || [];
const ack = rules.find((r) => r.name === RULE);
if (!ack) {
  await api('POST', '/api/v1/automations/rules', {
    name: RULE,
    description: 'Replies to every new conversation with its ticket number (scripts/setup-helpdesk.sh)',
    type: 'new_conversation',
    enabled: true,
    events: [],
    rules: [{
      type: 'new_conversation', event: [], execution_mode: 'all', group_operator: 'OR',
      groups: [
        { logical_op: 'AND', rules: [{ field: 'content', field_type: 'conversation', operator: 'set', value: '', case_sensitive_match: false }, NO_REPLY] },
        { logical_op: 'AND', rules: [] },
      ],
      actions: [{
        type: 'send_reply',
        value: [`<p>Hi {{ .Contact.FirstName }}, thanks for contacting ${cfg.company}. We've got your message: it's ticket #{{ .Conversation.ReferenceNumber }}. We'll reply here as soon as we can, and you can add anything by replying.</p>`],
      }],
    }],
  });
  say(`automation "${RULE}": made`);
} else {
  const first = ack.rules?.[0]?.groups?.[0];
  if (first && first.logical_op === 'AND' && !first.rules.some((r) => r.field === 'contact_email')) {
    first.rules.push(NO_REPLY);
    await api('PUT', `/api/v1/automations/rules/${ack.id}`, ack);
    say(`automation "${RULE}": now skips no-reply senders`);
  } else say(`automation "${RULE}": already there`);
}

// --- 9. AI (Claude) for reply drafting and summaries, when a key is set.
if (cfg.anthropicKey) {
  await api('PUT', '/api/v1/ai/config/completion', {
    provider: 'openai', // Libredesk speaks the OpenAI API; Anthropic offers it too
    base_url: 'https://api.anthropic.com/v1',
    api_key: cfg.anthropicKey,
    model: cfg.aiModel || 'claude-sonnet-5-5',
    max_tokens: 1024,
  });
  say(`AI: Claude (${cfg.aiModel || 'claude-sonnet-5-5'})`);
} else say('AI: off (set HELPDESK_ANTHROPIC_API_KEY to turn it on)');

finish(signInLater ? 4 : 0);
