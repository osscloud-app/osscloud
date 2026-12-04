// Fills empty CRM person and company fields (and marketing contact fields) from the
// sender's own email signature, read by Claude from messages synced into the CRM.

const { client } = require('../lib/http.js');
const N = require('./notes.js');

const DAY = 24 * 3600 * 1000;
const MODEL = 'claude-haiku-5-5';
const iso = (t) => new Date(t).toISOString();
const time = (v) => Date.parse(v || 0) || 0;

// The message body without quoted history: stops at "On … wrote:", "From:" or
// "-----Original Message-----", and drops ">" lines.
function ownText(text) {
  const out = [];
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    const l = line.trim();
    if (/^On\b.*\bwrote:?$/i.test(l) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(l) || /^From:\s/i.test(l) || /^_{5,}$/.test(l)) break;
    if (l.startsWith('>')) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

// The last lines of the sender's own text, where a signature sits.
const tail = (text, lines = 25) => ownText(text).split('\n').filter((l) => l.trim()).slice(-lines).join('\n');

// A URL with trailing punctuation trimmed, or '' if it isn't http(s).
function cleanUrl(u) {
  let s = String(u || '').trim().replace(/[.,;:!?)\]}>'"]+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const m = s.match(/^(https?):\/\/([^/?#\s:@]+)(:\d+)?([^\s]*)$/i);
  if (!m || !m[2].includes('.') || /\.$/.test(m[2])) return '';
  return `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3] || ''}${m[4] || ''}`.replace(/\/$/, '');
}

// LinkedIn URL kind: 'person' (/in/…), 'company' (/company/…), or '' for anything else.
function linkedinKind(u) {
  const m = cleanUrl(u).match(/^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/(in|company)\/[^/?#]+/i);
  return m ? (m[3].toLowerCase() === 'in' ? 'person' : 'company') : '';
}

// "+1 (212) 555-0100" -> {callingCode: "+1", number: "2125550100"}; null if not 7–15 digits.
function cleanPhone(p) {
  const s = String(p || '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  const m = s.match(/^\+(\d{1,3})[\s.-]/);
  if (m && digits.length - m[1].length >= 7) return { callingCode: '+' + m[1], number: digits.slice(m[1].length) };
  // An 11-digit number starting with 1 is a North American number with its country code.
  if (digits.length === 11 && digits[0] === '1') return { callingCode: '+1', number: digits.slice(1) };
  return { callingCode: '', number: digits };
}
const phoneText = (p) => `${p.callingCode ? p.callingCode + ' ' : ''}${p.number}`;

const hostOf = (u) => { const m = String(u || '').match(/^https?:\/\/([^/?#\s:@]+)/i); return m ? m[1].replace(/^www\./i, '').toLowerCase() : ''; };
const sameSite = (a, b) => !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));

const TOOL = {
  name: 'signature',
  description: 'Details from the sender\'s own email signature. Use null for anything not in it.',
  input_schema: {
    type: 'object',
    properties: {
      job_title: { type: ['string', 'null'] },
      city: { type: ['string', 'null'] },
      company_name: { type: ['string', 'null'] },
      phones: {
        type: 'array',
        items: {
          type: 'object',
          properties: { number: { type: 'string' }, label: { type: 'string', enum: ['direct', 'mobile', 'office', 'main', 'fax', 'other'] } },
          required: ['number', 'label'],
        },
      },
      urls: { type: 'array', items: { type: 'string' }, description: 'Every web address in the signature, as written' },
    },
    required: ['job_title', 'city', 'company_name', 'phones', 'urls'],
  },
};

// Asks Claude for the sender's signature details; returns the tool input or null.
async function extract(request, cfg, who, text) {
  const call = client(request, { base: 'https://api.anthropic.com', name: 'anthropic', headers: { 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' } });
  const r = await call('POST', '/v1/messages', {
    json: {
      model: MODEL,
      max_tokens: 600,
      tools: [TOOL],
      tool_choice: { type: 'tool', name: 'signature' },
      system: 'You read the end of an email and return only what is in the signature of its sender, named below. '
        + 'Ignore anyone else\'s details. Label each phone as written (direct, mobile, office, main, fax, or other if unlabelled). '
        + 'Return web addresses exactly as they appear.',
      messages: [{ role: 'user', content: `Sender: ${who}\n\nEnd of the email:\n${text}` }],
    },
    timeout: 60000,
  });
  const use = ((r.body && r.body.content) || []).find((c) => c.type === 'tool_use');
  return use ? use.input : null;
}

// A value that only says it's missing ("<UNKNOWN>", "N/A", "not provided", ...), read as empty.
const PLACEHOLDER = /^\s*(<[^>]*>|\[[^\]]*\]|unknown|n\/?a|none|null|nil|-+|not (provided|specified|available|listed|given|shown)|no (title|city|phone))\s*\.?\s*$/i;
const real = (v) => {
  const t = String(v == null ? '' : v).trim();
  return t && !PLACEHOLDER.test(t) ? t : '';
};

// What the signature adds, after checks: {person, company, marketing, notes[], filled[], differs[]}.
function plan(sig, p, co, email, opts = {}) {
  const out = { person: {}, company: {}, marketing: {}, filled: [], differs: [], other: [] };
  const fill = (target, field, value, label, current) => {
    if (!value) return;
    if (!current) { out[target][field] = typeof value === 'string' ? value : (({ text, ...rest }) => rest)(value); out.filled.push(`${label}: ${typeof value === 'string' ? value : value.text}`); return; }
    const cur = typeof current === 'string' ? current : current.text;
    const val = typeof value === 'string' ? value : value.text;
    if (String(cur).trim().toLowerCase() !== String(val).trim().toLowerCase()) out.differs.push(`${label} ${val} (CRM has ${cur})`);
  };
  const title = real(sig.job_title).slice(0, 150);
  fill('person', 'jobTitle', title, 'title', p.jobTitle);
  const city = real(sig.city).slice(0, 100);
  if ('city' in p) fill('person', 'city', city, 'city', p.city);

  const withCode = (q) => (q && !q.callingCode && opts.callingCode ? { ...q, callingCode: opts.callingCode } : q);
  const phones = (sig.phones || []).map((x) => ({ label: x.label, p: withCode(cleanPhone(x.number)) })).filter((x) => x.p && x.label !== 'fax');
  const mine = phones.find((x) => x.label === 'direct') || phones.find((x) => x.label === 'mobile') || phones.find((x) => x.label === 'other');
  if (mine && !mine.p.callingCode) out.other.push(`${mine.label} phone ${phoneText(mine.p)}`);
  else if (mine) {
    const curNum = p.phones && p.phones.primaryPhoneNumber;
    const val = { primaryPhoneNumber: mine.p.number, primaryPhoneCallingCode: mine.p.callingCode, text: phoneText(mine.p) };
    if (!curNum) { out.person.phones = { primaryPhoneNumber: val.primaryPhoneNumber, primaryPhoneCallingCode: val.primaryPhoneCallingCode }; out.filled.push(`phone: ${val.text}`); }
    else if (String(curNum).replace(/\D/g, '').slice(-7) !== mine.p.number.slice(-7)) out.differs.push(`phone ${val.text} (CRM has ${curNum})`);
  }
  for (const x of phones.filter((y) => ['office', 'main'].includes(y.label))) out.other.push(`${x.label} phone ${phoneText(x.p)}`);
  const direct = phones.find((x) => x.label === 'direct') || phones.find((x) => x.label === 'other');
  const mobile = phones.find((x) => x.label === 'mobile');
  if (direct) out.marketing.phone = phoneText(direct.p);
  if (mobile) out.marketing.mobile = phoneText(mobile.p);
  if (title) out.marketing.position = title;
  if (city) out.marketing.city = city;

  const domain = String(email).split('@')[1] || '';
  for (const raw of sig.urls || []) {
    const u = cleanUrl(raw);
    if (!u) continue;
    const kind = linkedinKind(u);
    if (kind === 'person') {
      const m = u.match(/^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[^/?#]+/i)[0];
      fill('person', 'linkedinLink', m ? { primaryLinkUrl: m, text: m } : null, 'LinkedIn', p.linkedinLink && p.linkedinLink.primaryLinkUrl ? { text: p.linkedinLink.primaryLinkUrl } : '');
    } else if (kind === 'company') {
      if (co) {
        const m = u.match(/^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/company\/[^/?#]+/i)[0];
        if (!(co.linkedinLink && co.linkedinLink.primaryLinkUrl)) { out.company.linkedinLink = { primaryLinkUrl: m }; out.filled.push(`company LinkedIn: ${m}`); }
      }
    } else if (/(^|\.)(linkedin|facebook|instagram|twitter|x|tiktok|youtube)\.com$/.test(hostOf(u))) {
      continue;
    } else if (co) {
      const host = hostOf(u);
      const have = co.domainName && co.domainName.primaryLinkUrl;
      if (!have && sameSite(host, domain)) { out.company.domainName = { primaryLinkUrl: `https://${host}` }; out.filled.push(`company website: ${host}`); }
      else if (!have && host) out.other.push(`website ${host}`);
    }
  }
  return out;
}

// The enrichment step of a pass. x: {request, memberEmails, report, fail, cursors}
async function enrich(ctx, x) {
  const cfg = ctx.cfg;
  if (!cfg.anthropicKey) return;
  const st = ctx.state;
  st.enriched = st.enriched || {};
  const from = x.cursors.signatures || iso(ctx.now() - cfg.enrichDays * DAY);
  const msgs = await ctx.t.messagesSince(from, 100);
  // Newest visible message per CRM person who sent it, oldest first.
  const byPerson = new Map();
  let cursor = from;
  for (const msg of msgs) {
    if (byPerson.size >= cfg.enrichBatch && !byPerson.has(((msg.messageParticipants || []).find((y) => y.role === 'FROM') || {}).personId)) break;
    if (time(msg.receivedAt) > time(cursor)) cursor = msg.receivedAt;
    const sender = (msg.messageParticipants || []).find((y) => y.role === 'FROM');
    const email = String((sender && sender.handle) || '').toLowerCase();
    const ok = sender && sender.personId && !sender.workspaceMemberId && !x.memberEmails.has(email)
      && msg.subject !== N.HIDDEN && msg.text && msg.text !== N.HIDDEN && !N.isAuto(msg.subject, email);
    if (ok) byPerson.set(sender.personId, { msg, email });
  }
  const counts = { people: 0, filled: 0, noted: 0 };
  for (const [pid, { msg, email }] of byPerson) {
    const sig = tail(msg.text);
    const seen = st.enriched[pid];
    // Again only for a newer message whose signature text changed.
    if (seen && (time(msg.receivedAt) <= time(seen.msgAt) || seen.sig === sig)) continue;
    try {
      const p = await ctx.t.person(pid);
      if (!p) continue;
      const co = p.companyId ? await ctx.t.company(p.companyId) : null;
      const name = [p.name && p.name.firstName, p.name && p.name.lastName].filter(Boolean).join(' ');
      const got = await extract(x.request, cfg, `${name} <${email}>`, sig);
      st.enriched[pid] = { at: iso(ctx.now()), msgAt: msg.receivedAt, sig };
      counts.people += 1;
      if (!got) continue;
      const w = plan(got, p, co, email, { callingCode: cfg.phoneCallingCode });
      const when = N.when(msg.receivedAt, ctx.cfg.timeZone);
      const extra = [];
      if (Object.keys(w.person).length) {
        try {
          await act(ctx, { what: 'fill person', person: pid, fields: Object.keys(w.person) }, () => ctx.t.updatePerson(pid, w.person));
        } catch (e) {
          // A phone the CRM refuses goes into the note; the other fields are written without it.
          if (!w.person.phones) throw e;
          const ph = w.person.phones;
          delete w.person.phones;
          const text = `${ph.primaryPhoneCallingCode ? ph.primaryPhoneCallingCode + ' ' : ''}${ph.primaryPhoneNumber}`;
          w.filled = w.filled.filter((l) => !l.startsWith('phone: '));
          extra.push(`Phone in the signature, not accepted by the CRM: ${text}.`);
          if (Object.keys(w.person).length) await act(ctx, { what: 'fill person', person: pid, fields: Object.keys(w.person) }, () => ctx.t.updatePerson(pid, w.person));
        }
      }
      if (co && Object.keys(w.company).length) await act(ctx, { what: 'fill company', company: co.id, fields: Object.keys(w.company) }, () => ctx.t.updateCompany(co.id, w.company));
      const mid = Number(p.marketingId) || ((await ctx.m.byEmail(email))[0] || {}).id;
      if (mid && Object.keys(w.marketing).length) {
        const c = await ctx.m.contact(mid);
        const all = (c && c.fields && c.fields.all) || {};
        const empty = Object.fromEntries(Object.entries(w.marketing).filter(([k]) => !all[k]));
        if (Object.keys(empty).length) await act(ctx, { what: 'fill marketing contact', contact: mid, fields: Object.keys(empty) }, () => ctx.m.edit(mid, empty));
      }
      const lines = [
        w.filled.length ? `Filled: ${w.filled.join('; ')}.` : '',
        w.differs.length ? `Email signature shows: ${w.differs.join('; ')}.` : '',
        w.other.length ? `Also in the signature: ${w.other.join('; ')}.` : '',
        ...extra,
      ].filter(Boolean);
      if (w.filled.length || w.differs.length || extra.length) {
        const title = w.filled.length ? 'Filled from email signature' : w.differs.length ? 'Email signature shows different details' : 'Details in email signature';
        const md = [`From the signature in "${N.shown(msg.subject) || 'an email'}" (${when}).`, ...lines].join('\n\n');
        if (ctx.dry) ctx.log({ do: 'note', person: pid, title, markdown: md });
        else { await ctx.t.addNote(pid, title, md); ctx.log({ did: 'note', person: pid, title }); }
        if (w.filled.length) counts.filled += 1;
        if (w.differs.length) counts.noted += 1;
      }
    } catch (e) { x.fail(`signature for ${pid}`, e); }
  }
  x.cursors.signatures = cursor;
  for (const [k, v] of Object.entries(st.enriched)) if (time(v.at) < ctx.now() - 365 * DAY) delete st.enriched[k];
  x.report.signatures = counts;
}

async function act(ctx, entry, fn) {
  const { what, ...rest } = entry;
  if (ctx.dry) { ctx.log({ do: what, ...rest }); return; }
  await fn();
  ctx.log({ did: what, ...rest });
}

module.exports = { enrich, ownText, tail, cleanUrl, cleanPhone, linkedinKind, plan };
