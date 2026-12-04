// Post requests in the Social approvals channel: an approver's new message
// (for example "a post tagging Acme, quoting them") becomes one post
// per connected X, Facebook, Instagram and LinkedIn channel, written by
// Claude in the brand voice, with a branded image, each waiting for approval
// in its channel's next free queue slot or at the time asked for. The named
// company comes from the CRM (its record, notes and people) and quotes from
// the CRM notes and the website pages in the settings; a quote that isn't
// found word for word there, or an unclear request, gets a question in the
// thread instead. Tags use the handles on the CRM company record only.

const crypto = require('crypto');
const L = require('./lib.js');
const W = require('./weekly.js');
const A = require('./approvals.js');
const { client } = require('../lib/http.js');

const MAX_TURNS = 6;
const FIELDS = { x: 'xLink', linkedin: 'linkedinLink', instagram: 'instagramLink', facebook: 'facebookLink' };

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[‘’‚‛′`´]/g, "'").replace(/[“”„‟″«»]/g, '"')
  .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const strip = (h) => String(h || '').replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, '\'').replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"').replace(/&[a-z#0-9]+;/gi, ' ')
  .replace(/\s+/g, ' ').trim();
const exact = (q) => `"${String(q).replace(/["\\]/g, '')}"`;
const like = (q) => `"%${String(q).replace(/["\\%_]/g, '')}%"`;
const first = (d) => (d && d.data ? Object.values(d.data)[0] : null);
const rows = (d) => { const v = first(d); return Array.isArray(v) ? v : v && v.edges ? v.edges.map((e) => e.node) : []; };

// A profile link on a company record -> @handle, or null.
function handleFromLink(network, link) {
  const u = L.parseUrl(link);
  if (!u) return null;
  const host = u.hostname.replace(/^www\./, '');
  const name = u.pathname.split('/').filter(Boolean)[0] || '';
  const ok = /^[A-Za-z0-9._]{1,30}$/.test(name);
  if (network === 'x' && ['x.com', 'twitter.com'].includes(host) && ok && !['i', 'home', 'intent', 'share'].includes(name)) return `@${name}`;
  if (network === 'instagram' && host === 'instagram.com' && ok && !['p', 'reel', 'explore'].includes(name)) return `@${name}`;
  return null;
}

// A channel as people know it: "X · @acme", "Facebook · Acme".
function channelName(a) {
  const user = a.username && W.NETWORKS[a.platform] !== 'facebook' ? `@${String(a.username).replace(/^@/, '')}` : a.display_name;
  return user ? `${L.network(a.platform)} · ${user}` : L.network(a.platform);
}

// What a post shows for the company on each network: an @handle where tags
// link (X, Instagram) and the record has one, else the plain name.
function tagFor(network, company) {
  if (!company) return '';
  if (network === 'x' || network === 'instagram') return company.handles[network] || company.name;
  return company.name;
}

async function lookup(ctx, name) {
  const crm = ctx.settings.crm || {};
  if (!crm.key) return { error: 'The CRM isn\'t connected to Social in this workspace, so I can\'t look the company up.' };
  const call = client(ctx.request, { base: crm.url || 'http://twenty-server:3000', host: crm.host, name: 'CRM', headers: { Authorization: 'Bearer ' + crm.key } });
  const found = rows((await call('GET', '/rest/companies', { query: { filter: `name[ilike]:${like(name)}`, limit: 6, depth: 0 } })).body);
  const same = found.filter((c) => norm(c.name) === norm(name));
  const pick = same.length === 1 ? same[0] : found.length === 1 ? found[0] : null;
  if (!pick) {
    return found.length
      ? { error: `"${name}" fits more than one company in the CRM: ${found.slice(0, 5).map((c) => c.name).join(', ')}. Which one?` }
      : { error: `I couldn't find "${name}" in the CRM. What is it called there?` };
  }
  const notes = rows((await call('GET', '/rest/noteTargets', { query: { filter: `targetCompanyId[eq]:${exact(pick.id)}`, depth: 1, limit: 20 }, ok: [400] })).body)
    .map((t) => t.note).filter(Boolean).map((n) => `${n.title || ''}\n${(n.bodyV2 && n.bodyV2.markdown) || ''}`.trim().slice(0, 3000));
  const people = rows((await call('GET', '/rest/people', { query: { filter: `companyId[eq]:${exact(pick.id)}`, depth: 0, limit: 20 }, ok: [400] })).body)
    .map((p) => `${[p.name && p.name.firstName, p.name && p.name.lastName].filter(Boolean).join(' ')}${p.jobTitle ? `, ${p.jobTitle}` : ''}`);
  const handles = {};
  for (const [n, f] of Object.entries(FIELDS)) {
    const v = pick[f] && pick[f].primaryLinkUrl;
    const h = handleFromLink(n, v);
    if (h) handles[n] = h;
  }
  return { company: { id: pick.id, name: pick.name, handles, notes, people } };
}

// The website pages from the settings: the parts that mention the company.
async function pages(ctx, name) {
  const out = [];
  for (const url of (ctx.settings.quotePages || []).slice(0, 5)) {
    const u = L.parseUrl(url);
    if (!u || u.protocol !== 'https:') continue;
    const site = client(ctx.request, { base: u.origin, name: 'Website' });
    const r = await site('GET', u.pathname + u.search, { headers: { Accept: 'text/html' }, ok: [301, 302, 403, 404, 410], timeout: 20000 }).catch(() => null);
    if (!r || r.status !== 200 || typeof r.body !== 'string') continue;
    const text = strip(r.body);
    const parts = [];
    const lower = text.toLowerCase();
    let i = lower.indexOf(name.toLowerCase());
    while (i >= 0 && parts.length < 4) {
      parts.push(text.slice(Math.max(0, i - 900), i + 900));
      i = lower.indexOf(name.toLowerCase(), i + 900);
    }
    if (parts.length) out.push({ url, text: parts.join('\n…\n') });
  }
  return out;
}

const EXTRACT = [
  'You read a request for social media posts, written in a chat channel by someone who approves the company\'s posts.',
  'Return only a JSON object: {"company": the name of the customer or company to feature or tag, exactly as written, or null; "quote": true if they want a quote from that company; "picture": true only if they ask for a photo or picture; "customer_logo": true if they ask for the customer\'s logo; "style": the image style they name (cream, bold, blueprint, stripes, card or night; "striped" is stripes, "dark" is night, "orange" or "brand colour" is bold, "blue" or "grid" is blueprint, "white card" or "panel" is card), else null; "when": "YYYY-MM-DD HH:MM" if they name a time, in the time zone given, else null; "week": when they ask for a whole week\'s posts ("create next week\'s posts"), "this", "next" or the "YYYY-MM-DD" of a day in the week they name, else null; "add": when they ask for versions on more networks of the posts already planned that week ("add X versions of next week\'s posts"), those networks as a list of x, linkedin, facebook, instagram, else null; "about": a short title for the request; "question": a question to ask if the request is unclear, else null}.',
].join('\n');

const WRITE = [
  'You write social media posts for a company, from a request in its approvals chat. A person approves every post before it is published.',
  'Use only facts from the request, the CRM record and the website excerpts. Never invent quotes, names, handles, numbers or results.',
  'Where the posts name or tag the featured company, write {tag} exactly; it is replaced with the right handle or name for each network. Never write an @handle yourself.',
  'A quote must be copied word for word from the CRM notes or the website excerpts, with who said it if the source says.',
  'If something needed is missing or unclear, ask instead of guessing.',
  'Return only a JSON object: {"question": a question for the requester, or null; "quote": {"text", "author", "source"} or null; "posts": {network: text} for each network listed; "card": the image, {"kind": quote|tip|stat|announcement|blog_cover, plus that card\'s fields, and "style": stripes only for a warning or caution, else leave it out}; "picture": a description of a photo for the posts with no text or logos, only if a picture was asked for, else null; "alt": one sentence describing the image}.',
].join('\n');

async function ask(ctx, root, req, text) {
  req.status = 'asked';
  await A.say(ctx, text, root);
}

async function handle(ctx, root, req) {
  req.turns = (req.turns || 0) + 1;
  if (req.turns > MAX_TURNS) { req.status = 'failed'; await A.say(ctx, 'This thread is getting long: post the request again as a new message, with the details.', root); return; }
  const tz = ctx.settings.timezone || 'UTC';
  const posts = await A.thread(ctx, root);
  const today = `Today is ${L.local(ctx.now, tz, ctx.now)} (${tz}).`;
  let want;
  try {
    want = await ctx.claude(EXTRACT, A.conversation(ctx, posts, `${today} The request and any replies follow.`), 800);
  } catch (e) { await ask(ctx, root, req, `I couldn't read that request: ${e.message}.`); return; }
  if (want.question) { await ask(ctx, root, req, String(want.question).slice(0, 2000)); return; }

  // A whole week: the weekly posts take it from the queue within a few minutes.
  if (want.week) {
    const w = String(want.week);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(w) ? L.week(L.parseLocal(`${w} 12:00`, tz) || ctx.now, tz, 0) : L.week(ctx.now, tz, w === 'this' ? 0 : 1);
    if (from.end <= ctx.now) { await ask(ctx, root, req, `The week of ${from.label} is over. Which week?`); return; }
    const add = Array.isArray(want.add) ? want.add.map((n) => String(n).toLowerCase()).filter((n) => ['x', 'linkedin', 'facebook', 'instagram'].includes(n)) : [];
    W.queueWeek(ctx.fs, ctx.settings, { root, from: from.from, at: ctx.now, ...(add.length ? { add } : {}) });
    req.status = 'made';
    await A.say(ctx, add.length
      ? `On it: writing ${add.map((n) => L.network(n)).join(' and ')} versions of the topics planned for the week of ${from.label}, each in a free slot that week. They come here for approval in a few minutes.`
      : `On it: drafting the posts for the week of ${from.label}, from the Ideas board, the blog${(ctx.settings.sources || []).length ? ', your website and the source sites' : ''}. Each topic comes here for approval in a few minutes.`, root);
    return;
  }

  let company = null;
  let sites = [];
  if (want.company) {
    const found = await lookup(ctx, String(want.company));
    if (found.error) { await ask(ctx, root, req, found.error); return; }
    company = found.company;
    sites = await pages(ctx, company.name);
  }
  const accounts = (await ctx.s.tp('GET', '/api/social-accounts', { query: { page: 1 } })).body;
  const channels = ((accounts && accounts.data) || []).filter((a) => a.status === 'connected' && W.NETWORKS[a.platform]);
  if (!channels.length) { req.status = 'failed'; await A.say(ctx, 'No X, Facebook, Instagram or LinkedIn channel is connected in Social.', root); return; }
  const when = want.when ? L.parseLocal(want.when, tz) : null;
  if (want.when && (when == null || when < ctx.now + 10 * 60_000)) { await ask(ctx, root, req, `I can't use the time "${want.when}". Which day and time (${tz})?`); return; }

  const networks = [...new Set(channels.map((a) => W.NETWORKS[a.platform]))];
  const limitOf = (n) => Math.min(W.TARGET[n], ...channels.filter((a) => W.NETWORKS[a.platform] === n).map((a) => a.max_content_length || W.TARGET[n]));
  const sources = [
    company ? `Company in the CRM: ${company.name}` : 'No company named.',
    company && company.people.length ? `People there: ${company.people.join('; ')}` : '',
    company && company.notes.length ? `CRM notes:\n${company.notes.map((n) => `"""\n${n}\n"""`).join('\n')}` : '',
    ...sites.map((s) => `Website page ${s.url}:\n"""\n${s.text}\n"""`),
  ].filter(Boolean).join('\n\n');
  const brand = (await ctx.s.images('GET', '/brand')).body || {};
  const picture = !!want.picture && !!brand.ai_pictures;
  const intro = [
    today,
    networks.includes('x') && L.ownHosts(ctx.settings).length ? `On x, link only to the company's own sites (${L.ownHosts(ctx.settings).join(', ')}); name any other source in words instead of linking it.` : '',
    `Networks and their limits (every character counts, links included; tracking is added to links, so keep a post with a link 60 characters under its limit):\n${networks.map((n) => `- "${n}": at most ${limitOf(n)} characters; ${W.HINT[n]}`).join('\n')}`,
    want.quote ? 'They want a quote from the company.' : '',
    want.picture && !picture ? 'They asked for a picture, but AI pictures are off: use a card.' : '',
    `Sources:\n\n${sources}`,
    'The request and any replies follow.',
  ].filter(Boolean).join('\n\n');
  let w;
  try {
    w = await ctx.claude([WRITE, brand.voice_prompt, picture ? L.pictureRules(brand.picture_rules) : ''].filter(Boolean).join('\n\n'), A.conversation(ctx, posts, intro), 3000);
  } catch (e) { await ask(ctx, root, req, `I couldn't write the posts: ${e.message}.`); return; }
  if (w.question) { await ask(ctx, root, req, String(w.question).slice(0, 2000)); return; }

  const pool = norm([company && company.notes.join('\n'), ...sites.map((s) => s.text)].filter(Boolean).join('\n'));
  const quote = w.quote && w.quote.text ? w.quote : null;
  if ((want.quote || (w.card && w.card.kind === 'quote')) && (!quote || !pool.includes(norm(quote.text)) || norm(quote.text).length < 8)) {
    await ask(ctx, root, req, `I couldn't find a quote from ${company ? company.name : 'them'} word for word in the CRM notes${(ctx.settings.quotePages || []).length ? ' or the website pages' : ''}. Paste the exact quote here, or tell me where it is.`);
    return;
  }

  // The image: a quote card for quotes, else Claude's card, or one AI picture when asked for.
  const sizes = [...new Set(channels.map((a) => W.sizeFor(a.platform)))];
  const card = w.card && typeof w.card === 'object' ? w.card : {};
  const specs = [];
  if (picture && typeof w.picture === 'string' && w.picture.trim()) specs.push({ kind: 'picture', fields: {}, ai_prompt: w.picture.slice(0, 900) });
  if (quote) {
    // A person's name with the company under it, or the company's name alone.
    const by = quote.author && pool.includes(norm(quote.author)) ? String(quote.author).slice(0, 80) : '';
    const org = company ? company.name.slice(0, 80) : '';
    const who = by && norm(by) !== norm(org) ? { author: by, ...(org ? { role: org } : {}) } : (org || by) ? { author: org || by } : {};
    specs.push({ kind: 'quote', fields: { text: quote.text.slice(0, 240), ...who } });
  }
  else if (card.kind) specs.push({ kind: card.kind, fields: Object.fromEntries(Object.entries(card).filter(([k, v]) => k !== 'kind' && k !== 'style' && v != null && v !== '')) });
  specs.push({ kind: 'announcement', fields: { title: String(want.about || (company && company.name) || 'News').slice(0, 90) } });
  let img = null;
  let used = null;
  const log = L.styleLog(ctx.fs, ctx.settings.stateDir);
  for (const spec of specs) {
    const asked = typeof want.style === 'string' && want.style ? want.style : null;
    const style = L.pickStyle({ kind: spec.kind, wanted: asked || (typeof card.style === 'string' ? card.style : null), asked: !!asked, styles: brand.styles, recent: log.recent() });
    const r = await ctx.s.images('POST', '/render', { json: { ...spec, ...(style ? { style } : {}), sizes }, ok: [400, 429, 502, 503], timeout: 200000 });
    if (r.status === 200) { img = r.body; used = spec; log.add(r.body.style || style); break; }
  }
  if (!img) { await ask(ctx, root, req, 'I couldn\'t make the image. Try again, or describe a different one.'); return; }

  const group = crypto.randomUUID();
  const campaign = String(company ? company.name : want.about || 'request').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'request';
  const made = [];
  const left = [];
  // Every network the same day: the day of the earliest free slot.
  let day = null;
  if (!when) {
    const free = [];
    for (const a of channels) {
      const r = (await ctx.s.tp('GET', `/api/channels/${a.id}/queue/slots`, { ok: [403, 404] })).body;
      free.push({ a, slots: ((r && r.slots) || []).filter((x) => Date.parse(x) > ctx.now + 30 * 60_000) });
    }
    day = L.sameDay(free, tz, new Set());
  }
  for (const a of channels) {
    const n = W.NETWORKS[a.platform];
    const raw = String((w.posts || {})[n] || '').trim();
    if (!raw) { left.push(`${channelName(a)}: no text`); continue; }
    const plain = n === 'x' ? W.xLinks(raw.split('{tag}').join(tagFor(n, company)), L.ownHosts(ctx.settings)) : raw.split('{tag}').join(tagFor(n, company));
    let text = await W.shortLinks(plain, n, campaign, L.ownHosts(ctx.settings), ctx.s.short);
    if (/(^|[^\w.])@\w/.test(text.replace(/https?:\/\/\S+/g, '')) && !(company && Object.values(company.handles).some((h) => text.includes(h)))) {
      left.push(`${channelName(a)}: it had an @handle that isn't on the CRM record`);
      continue;
    }
    // Over the limit with link tracking: the same text without it (when links aren't short), then shortened by Claude.
    if (a.max_content_length && [...text].length > a.max_content_length && !ctx.s.short) text = plain;
    if (a.max_content_length && [...text].length > a.max_content_length) {
      const short = await W.shorten({ settings: ctx.settings, request: ctx.request, text: ctx.s.short ? text : plain, limit: a.max_content_length, network: n }).catch(() => null);
      if (short) text = short;
    }
    if (a.max_content_length && [...text].length > a.max_content_length) { left.push(`${channelName(a)}: ${[...text].length} characters, over its limit of ${a.max_content_length}`); continue; }
    let at = {};
    if (when) at = { scheduled_at: new Date(when).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    else {
      const t = day && day.times.find((x) => x.a.id === a.id);
      if (!t) { left.push(`${channelName(a)}: no free queue slot (name a time)`); continue; }
      at = t.slot ? { queue_slot: t.slot } : { scheduled_at: t.at };
    }
    const file = img.images.find((i) => i.size === W.sizeFor(a.platform)) || img.images[0];
    try {
      const token = await A.uploadImage(ctx, { data: Buffer.from(file.data, 'base64'), type: file.type, name: `${n}-${file.size}.jpg` });
      const r = await ctx.s.automations('POST', '/oss-automations.php', {
        json: { social_account_id: a.id, content: text, media: [{ upload_token: token, ...(w.alt || img.alt ? { alt: String(w.alt || img.alt).slice(0, 400) } : {}) }], post_group_id: group, ...at },
        ok: [409, 422, 500],
      });
      const p = r.body && r.body.post;
      if (r.status !== 201 || !p || p.status !== 'pending_approval') { left.push(`${channelName(a)}: ${(r.body && r.body.message) || r.status}`); continue; }
      made.push(channelName(a));
    } catch (e) {
      left.push(`${channelName(a)}: ${e.message}`);
    }
  }
  const notes = [];
  if (company) {
    for (const n of ['x', 'instagram']) {
      if (networks.includes(n) && !company.handles[n]) notes.push(`No ${n === 'x' ? 'X' : 'Instagram'} handle on ${company.name}'s CRM record: the ${n === 'x' ? 'X' : 'Instagram'} post names it without a tag.`);
    }
  }
  if (quote) notes.push(`Quote from ${quote.source || 'the CRM notes or website'}.`);
  if (want.customer_logo) notes.push('The customer\'s logo isn\'t added to images; they carry the company\'s own logo.');
  if (img.ai_picture) notes.push('1 AI picture made (billed to the company\'s OpenAI account).');
  if (!made.length) { req.status = 'failed'; await A.say(ctx, `No posts were made: ${left.join('; ')}.`, root); return; }
  const topics = L.store(ctx.fs, 'topics.json', ctx.settings.stateDir);
  const t = topics.load();
  t[group] = { title: String(want.about || (company && company.name) || 'Request').slice(0, 120), notes, at: ctx.now,
    ...(used && !used.ai_prompt ? { card: { kind: used.kind, fields: used.fields, ...(img.style ? { style: img.style } : {}) } } : {}) };
  topics.save(t);
  req.status = 'made';
  req.group = group;
  await A.say(ctx, [`Drafted ${made.length} post${made.length === 1 ? '' : 's'} (${made.join(', ')}). They're waiting for approval; the approval message follows here shortly.`,
    ...notes, left.length ? `Left out: ${left.join('; ')}.` : ''].filter(Boolean).join('\n'), root);
}

module.exports = { handle, tagFor, handleFromLink, lookup, channelName };
