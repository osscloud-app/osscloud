// Help desk webhook (message.created, signed with crmSync.secret): reads the
// message, stops the listed campaigns for a contact who wrote in, and gives a
// contact named after their email address the first and last name from marketing.

const { config } = require('./config.js');
const { client } = require('../lib/http.js');
const { mautic, fieldsOf } = require('./mautic.js');
const { twenty } = require('./twenty.js');
const N = require('./notes.js');
const { stop } = require('./stop.js');
const { readReply } = require('./reply.js');
const { chatFor } = require('./chat.js');
const { remember } = require('./remind.js');

// Bytes (Uint8Array) -> text, UTF-8.
function utf8(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return decodeURIComponent(escape(s));
}

function signed(crypto, secret, bytes, header) {
  if (!secret) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(bytes).digest('hex');
  const got = String(header || '');
  let diff = got.length ^ want.length;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i % (got.length || 1));
  return diff === 0;
}

// True when the help desk named the contact after the email's local part.
function namedFromEmail(author, email) {
  const first = String(author.first_name || '').trim().toLowerCase();
  return !String(author.last_name || '').trim() && first === email.split('@')[0];
}

// Text fields as a multipart/form-data body.
function multipart(fields) {
  const boundary = '----crmsync-' + Math.random().toString(16).slice(2);
  const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
  return { body: Buffer.from(parts.join('') + `--${boundary}--\r\n`, 'utf8'), type: `multipart/form-data; boundary=${boundary}` };
}

// Sets the help desk contact's name from the marketing contact with the same email.
async function fillName(deps, ctx, author, email) {
  const hd = deps.settings.libredesk || {};
  if (!author.id || !hd.token || !namedFromEmail(author, email)) return null;
  const found = (await ctx.m.byEmail(email))[0];
  const f = found ? fieldsOf(found) : null;
  const first = f ? String(f.firstName).trim() : '';
  if (!first) return null;
  const last = String(f.lastName).trim();
  ctx.log({ [ctx.dry ? 'do' : 'did']: 'name help desk contact', email, name: [first, last].filter(Boolean).join(' ') });
  if (ctx.dry) return null;
  const call = client(deps.request, { base: hd.url, host: hd.host, name: 'help desk', headers: { Authorization: 'token ' + hd.token } });
  const cur = ((await call('GET', `/api/v1/contacts/${author.id}`)).body || {}).data || {};
  // PUT replaces every field, so the others go back as they are.
  const keep = ['email', 'phone_number', 'phone_number_country_code', 'country', 'avatar_url'];
  const fields = { first_name: first, last_name: last };
  for (const k of keep) if (cur[k]) fields[k] = cur[k];
  const mp = multipart(fields);
  await call('PUT', `/api/v1/contacts/${author.id}`, { body: mp.body, headers: { 'Content-Type': mp.type } });
  return { first, last };
}

// deps: {settings, request, crypto, fs, bytes, headers, now}
async function handle(deps) {
  const cfg = config(deps.settings);
  if (!cfg.enabled) return { skipped: 'CRM sync is off' };
  if (!signed(deps.crypto, cfg.secret, deps.bytes, (deps.headers || {})['x-libredesk-signature'])) return { skipped: 'bad signature' };
  const body = JSON.parse(utf8(deps.bytes));
  const p = body.payload || {};
  if (body.event !== 'message.created' || p.type !== 'incoming' || p.sender_type !== 'contact' || p.private) {
    return { skipped: 'not an incoming contact message', event: body.event };
  }
  const email = String((p.author && p.author.email) || '').trim().toLowerCase();
  if (!email) return { skipped: 'no sender email' };
  const subject = (p.conversation && p.conversation.subject) || p.subject || '';
  if (N.isAuto(subject, email)) return { skipped: 'automatic reply', email };
  const actions = [];
  const campaigns = {};
  const m = mautic(deps.request, deps.settings);
  const ctx = {
    m, t: twenty(deps.request, deps.settings), cfg, dry: cfg.dryRun, now: deps.now || Date.now,
    say: cfg.dryRun ? null : chatFor(deps.request, cfg),
    remember: cfg.dryRun || !deps.fs || !deps.settings.cacheDir ? null
      : (id) => remember(deps.fs, deps.settings.cacheDir, id, new Date((deps.now || Date.now)()).toISOString()),
    log: (a) => actions.push(a),
    campaign: async (id) => (campaigns[id] = campaigns[id] || await m.campaign(id)),
  };
  if (!cfg.assigneeId && cfg.assignee) {
    cfg.assigneeId = ((await ctx.t.members()).find((x) => x.email === cfg.assignee.toLowerCase()) || {}).id || '';
  }
  try {
    await fillName(deps, ctx, p.author || {}, email);
  } catch (e) {
    actions.push({ error: 'name help desk contact', email, message: e.message });
  }
  const host = deps.settings.libredesk && deps.settings.libredesk.host;
  const link = host && p.conversation_uuid ? `https://${host}/inboxes/all/conversation/${p.conversation_uuid}` : '';
  const read = () => readReply(deps.request, cfg, { who: email, subject, text: p.text_content || '' });
  const r = await stop(ctx, { email, kind: 'helpdesk', subject, link, read });
  const dir = deps.settings.cacheDir;
  if (r.person && !ctx.dry && deps.fs && dir) {
    deps.fs.appendFileSync(`${dir}/crmsync-linked.jsonl`, JSON.stringify({ contact: r.contact, person: r.person }) + '\n', { mode: 0o600 });
  }
  return { ...r, dryRun: ctx.dry, actions };
}

module.exports = { handle, signed, utf8, namedFromEmail };
