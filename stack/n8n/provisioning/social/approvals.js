// The "Social approvals" chat channel, checked every minute:
// - posts waiting for approval in Social are posted as one message per topic
//   (posts sharing a post_group_id), with each version's exact text, time,
//   link and image;
// - approvers react on that message: ✅ approves every version in it (only
//   if nothing changed in Social since), 🚫 starts a thread where Claude
//   proposes fixes, and "drop it" in the thread rejects and deletes the posts;
// - a new message from an approver is a request for posts (requests.js).
// Approvers are the channel's people who are approvers or admins in Social,
// matched by email. Everyone else, and the bot itself, is ignored.

const crypto = require('crypto');
const L = require('./lib.js');
const W = require('./weekly.js');
const { client } = require('../lib/http.js');

const APPROVE = 'white_check_mark';
const STOP = 'no_entry_sign';
const DROP = /^\s*(?:please\s+)?(?:drop|reject|scrap|cancel|bin|kill)\s+(?:it|this|that|them|these|those|the posts?)\b[\s.!]*$|^\s*(?:don'?t|do not)\s+post\s+(?:it|this|that|them|these)\b[\s.!]*$/i;
const NAMES = { x: 'X', linkedin: 'LinkedIn', 'linkedin-page': 'LinkedIn', facebook: 'Facebook', instagram: 'Instagram', 'instagram-facebook': 'Instagram', threads: 'Threads', youtube: 'YouTube' };
const TAGS = {
  x: 'Tags: an @handle links to that account on X.',
  instagram: 'Tags: an @handle in the caption links to that account on Instagram.',
  linkedin: 'Tags: names show as plain text (Social sends no LinkedIn mentions, so an @ shows as text).',
  facebook: 'Tags: names show as plain text; pages aren\'t tagged.',
};
const LIVE = ['open', 'fixing', 'approved'];
const KEEP_MS = 30 * 864e5;
const LOCK_MS = 10 * 60_000;
const MAX_TEXT = 14000;
const MAX_FILES = 10;
const LIMITS = { announce: 5, actions: 10, claude: 3 };

const family = (p) => W.NETWORKS[p] || String(p || '').replace(/-page$/, '').replace(/^instagram-facebook$/, 'instagram');

// A post's state as shown: text, media, time, status and channel.
const fingerprint = (p) => crypto.createHash('sha256').update(JSON.stringify([
  p.content || '', (p.media || []).map((m) => m.id || m.url || ''), p.scheduled_at || null, p.status, (p.social_account && p.social_account.id) || p.platform,
])).digest('hex').slice(0, 32);

function account(p) {
  const name = NAMES[p.platform] || L.network(p.platform);
  const a = p.social_account || {};
  const user = p.display_username || a.username;
  const who = family(p.platform) === 'facebook' || !user ? (p.display_name || a.display_name || '') : `@${String(user).replace(/^@/, '')}`;
  return who ? `${name} · ${who}` : name;
}

function services(settings, request) {
  const { tp } = L.apis(settings, request);
  const c = settings.chat || {};
  const im = settings.images || {};
  const au = settings.automations || {};
  return {
    tp,
    chat: client(request, { base: c.url || 'http://mattermost:8065', host: c.host, name: 'Chat', headers: { Authorization: 'Bearer ' + c.token } }),
    images: client(request, { base: im.url || 'http://social-images:8080', name: 'Social images', headers: { 'X-Render-Key': im.key || '' } }),
    automations: client(request, { base: au.url || 'http://social:80', host: settings.trypost.host, name: 'Social automations', headers: { 'X-Oss-Automations-Key': au.key || '' } }),
    short: L.shortener(settings, request),
  };
}

// Claude with the workspace's Anthropic key -> the JSON object it answered.
async function claude(ctx, system, messages, maxTokens = 3000) {
  const c = ctx.settings.claude || {};
  if (!c.key) throw new Error('Claude isn\'t set up for Social (SOCIAL_ANTHROPIC_API_KEY)');
  const call = client(ctx.request, { base: 'https://api.anthropic.com', name: 'Claude', headers: { 'x-api-key': c.key, 'anthropic-version': '2023-06-01' } });
  const r = await call('POST', '/v1/messages', { json: { model: c.model || 'claude-opus-5-5', max_tokens: maxTokens, system, messages }, timeout: 120000 });
  const text = ((r.body && r.body.content) || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  try { return JSON.parse(m[0]); } catch (e) { throw new Error('Claude gave no usable answer'); }
}

// --- chat ------------------------------------------------------------------------

async function say(ctx, message, rootId = '', fileIds = []) {
  const r = await ctx.s.chat('POST', '/api/v4/posts', { json: { channel_id: ctx.channel, message, ...(rootId ? { root_id: rootId } : {}), ...(fileIds.length ? { file_ids: fileIds } : {}) } });
  return r.body && r.body.id;
}

const permalink = (ctx, id) => `https://${ctx.settings.chat.host}/${ctx.settings.chat.team || '_redirect'}/pl/${id}`;

async function person(ctx, id) {
  if (!ctx.people[id]) {
    const r = await ctx.s.chat('GET', `/api/v4/users/${id}`, { ok: [404] });
    const u = r.status === 200 ? r.body : {};
    ctx.people[id] = {
      id, email: String(u.email || '').toLowerCase(),
      name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || 'someone',
    };
  }
  return ctx.people[id];
}

const approver = async (ctx, id) => id !== ctx.bot && ctx.approvers.has((await person(ctx, id)).email);

// One file into the channel -> its id.
async function attach(ctx, name, file) {
  const boundary = '----oss-approvals-' + crypto.randomBytes(8).toString('hex');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="channel_id"\r\n\r\n${ctx.channel}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
    file.data, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r = await ctx.s.chat('POST', '/api/v4/files', { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, timeout: 60000 });
  return r.body && r.body.file_infos && r.body.file_infos[0] && r.body.file_infos[0].id;
}

// A post's first image, read from Social -> { data, type } or null.
async function image(ctx, p) {
  const m = (p.media || []).find((x) => x && x.url && (!x.type || x.type === 'image'));
  if (!m) return null;
  const u = L.parseUrl(m.url, `https://${ctx.settings.trypost.host}`);
  if (!u || u.host !== ctx.settings.trypost.host) throw new Error(`the image is at ${L.quote(m.url, 80)}, not in Social`);
  const r = await ctx.s.tp('GET', u.pathname, { binary: true, headers: { Accept: 'image/*' }, ok: [404], timeout: 60000 });
  if (r.status !== 200) return null;
  return { data: r.body, type: String((r.headers || {})['content-type'] || m.mime_type || 'image/jpeg').split(';')[0] };
}

function block(ctx, p) {
  const tz = ctx.settings.timezone || 'UTC';
  const at = L.ms(p.scheduled_at);
  const text = String(p.content || '');
  const fence = text.includes('```') ? '~~~' : '```';
  return [
    `**${account(p)}**`,
    `${at ? `${L.local(at, tz, ctx.now)} (${tz})` : 'Next free queue slot'} · [Open in Social](https://${ctx.settings.trypost.host}/posts/${p.id}/edit)`,
    `${fence}\n${text}\n${fence}`,
    TAGS[family(p.platform)] ? `_${TAGS[family(p.platform)]}_` : '',
  ].filter(Boolean).join('\n');
}

// An image's file name in chat: the network's name, e.g. Facebook.jpg.
const fileName = (p, type) => `${String(NAMES[p.platform] || p.platform).replace(/[^A-Za-z0-9_-]+/g, '') || 'post'}.${type === 'image/png' ? 'png' : 'jpg'}`;

// Posts one approval message for these posts -> its root id.
async function announce(ctx, posts, { group, topic, notes = [] }) {
  const sorted = [...posts].sort((a, b) => (L.ms(a.scheduled_at) || 0) - (L.ms(b.scheduled_at) || 0));
  const title = topic || L.quote(String(sorted[0].content || '').split('\n')[0], 80);
  const head = [
    `#### Waiting for approval: ${L.quote(title, 120)}`,
    `Goes to: ${[...new Set(sorted.map((p) => NAMES[p.platform] || L.network(p.platform)))].join(', ')}`,
    ...notes.map((n) => `_${L.quote(n, 300)}_`),
    `React with :${APPROVE}: to approve every version below, or :${STOP}: if something needs fixing. Reply "drop it" in the thread to reject and delete them.`,
  ].join('\n');
  const parts = [{ text: head, files: [] }];
  for (const p of sorted) {
    let text = block(ctx, p);
    let fid = null;
    try {
      const img = await image(ctx, p);
      if (img) fid = await attach(ctx, fileName(p, img.type), img);
    } catch (e) {
      text += `\n_The image couldn't be attached here (${L.quote(e.message, 120)}); see it in Social._`;
    }
    const last = parts[parts.length - 1];
    if (last.text.length + text.length + 8 > MAX_TEXT || last.files.length + (fid ? 1 : 0) > MAX_FILES) parts.push({ text: '_(continued)_', files: [] });
    const cur = parts[parts.length - 1];
    cur.text += `\n\n---\n${text}`;
    if (fid) cur.files.push(fid);
  }
  const root = await say(ctx, parts[0].text, '', parts[0].files);
  ctx.st.msgs[root] = {
    group, topic: title, status: 'open', at: ctx.now, seen: ctx.now,
    posts: sorted.map((p) => ({ id: p.id, fp: fingerprint(p), platform: p.platform, at: p.scheduled_at, label: account(p) })),
  };
  ctx.st.groups[group] = root;
  ctx.save();
  for (const part of parts.slice(1)) await say(ctx, part.text, root, part.files);
  return root;
}

async function current(ctx, msg) {
  const out = [];
  for (const x of msg.posts) {
    const r = await ctx.s.tp('GET', `/api/posts/${x.id}`, { ok: [403, 404] });
    out.push({ x, p: r.status === 200 ? r.body : null });
  }
  return out;
}

const slotOf = (ctx, p) => (L.ms(p.scheduled_at) ? L.local(L.ms(p.scheduled_at), ctx.settings.timezone || 'UTC', ctx.now) : 'next free slot');

async function note(ctx, id, body) {
  await ctx.s.tp('POST', `/api/posts/${id}/notes`, { json: { body }, ok: [403, 404, 422] }).catch(() => null);
}

// ✅: approves every version, or none when anything changed in Social.
async function approve(ctx, root, msg, who) {
  const now = await current(ctx, msg);
  const changed = now.filter(({ x, p }) => !p || fingerprint(p) !== x.fp);
  if (changed.length) {
    const waiting = now.filter(({ p }) => p && p.status === 'pending_approval').map(({ p }) => p);
    msg.status = 'replaced';
    let why = `Nothing was approved: ${changed.map(({ x, p }) => `${x.label} ${!p ? 'was deleted' : p.status !== 'pending_approval' ? `is ${p.status.replace('_', ' ')} now` : 'changed'}`).join(', ')} in Social since this message.`;
    if (waiting.length) {
      const next = await announce(ctx, waiting, { group: msg.group, topic: msg.topic });
      why += ` The current version is here: ${permalink(ctx, next)}. React on that one.`;
    }
    await say(ctx, why, root);
    return;
  }
  const done = [];
  const failed = [];
  for (const { x, p } of now) {
    const r = await ctx.s.tp('POST', `/api/posts/${x.id}/approve`, { json: {}, ok: [403, 404, 409, 422] });
    if (r.status >= 300) { failed.push(`${x.label}: ${(r.body && r.body.message) || r.status}`); continue; }
    done.push(`${x.label} ${slotOf(ctx, p)}`);
    await note(ctx, x.id, `Approved in chat by ${who.name}.`);
  }
  msg.status = 'approved';
  msg.by = who.name;
  await say(ctx, [done.length ? `Approved: ${done.join(', ')}.` : '', failed.length ? `Not approved: ${failed.join('; ')}.` : ''].filter(Boolean).join('\n'), root);
}

// ✅ taken back: the scheduled posts go back to waiting for approval.
async function unapprove(ctx, root, msg) {
  const back = [];
  const stuck = [];
  const now = await current(ctx, msg);
  if (now.every(({ p }) => !p || ['published', 'publishing', 'failed'].includes(p.status))) { msg.status = 'done'; return; }
  for (const { x, p } of now) {
    if (!p || p.status !== 'scheduled') { stuck.push(x); continue; }
    const r = await ctx.s.automations('POST', '/oss-automations.php', { json: { action: 'unapprove', post_id: x.id }, ok: [404, 409, 422, 500] });
    if (r.status === 200 && r.body && r.body.post && r.body.post.status === 'pending_approval') {
      back.push(x.label);
      x.fp = fingerprint(r.body.post);
    } else {
      stuck.push(x);
    }
  }
  msg.status = back.length ? 'open' : 'done';
  const lines = [];
  if (back.length) lines.push(`Back to waiting for approval: ${back.join(', ')}.`);
  if (stuck.length) lines.push(`Can't be taken back from chat: ${stuck.map((x) => `[${x.label}](https://${ctx.settings.trypost.host}/posts/${x.id}/edit)`).join(', ')}. Change ${stuck.length === 1 ? 'it' : 'them'} in Social.`);
  await say(ctx, lines.join('\n'), root);
}

// Rejects the posts, then deletes them; one that can't be deleted stays as a draft.
async function drop(ctx, root, msg, who) {
  const gone = [];
  const kept = [];
  for (const { x, p } of await current(ctx, msg)) {
    if (!p || p.status !== 'pending_approval') continue;
    const r = await ctx.s.tp('POST', `/api/posts/${x.id}/reject`, { json: {}, ok: [403, 404, 409, 422] });
    if (r.status >= 300) continue;
    const d = await ctx.s.tp('DELETE', `/api/posts/${x.id}`, { ok: [403, 404, 409, 422] });
    if (d.status < 300 || d.status === 404) gone.push(x.label);
    else { kept.push(x.label); await note(ctx, x.id, `Rejected in chat by ${who.name}.`); }
  }
  msg.status = 'dropped';
  const lines = [];
  if (gone.length) lines.push(`Rejected and deleted in Social: ${gone.join(', ')}. They won't be published.`);
  if (kept.length) lines.push(`Rejected, but kept as drafts in Social (they couldn't be deleted): ${kept.join(', ')}.`);
  await say(ctx, lines.length ? lines.join('\n') : 'Nothing here was still waiting for approval.', root);
}

// "add an X version": another network's version of this topic, in its free
// slot the same week, through the weekly posts.
const ADD = /^\s*(?:please\s+)?(?:add|make|write|create)\s+(?:an?\s+)?(x|twitter|linkedin|facebook|instagram)\b(?:\s+(?:version|post|one))?(?:\s+(?:too|as well|for (?:it|this|these)))?[\s.!]*$/i;
async function addNetwork(ctx, root, msg, name) {
  const net = { twitter: 'x' }[name.toLowerCase()] || name.toLowerCase();
  const first = Math.min(...msg.posts.map((x) => L.ms(x.at) || Infinity));
  const week = L.week(Number.isFinite(first) ? first : ctx.now, ctx.settings.timezone || 'UTC', 0);
  W.queueWeek(ctx.fs, ctx.settings, { root, from: week.from, add: [net], groups: [msg.group], at: ctx.now });
  await say(ctx, `On it: writing a${net === 'x' ? 'n' : ''} ${L.network(net)} version of this topic for a free slot in the week of ${week.label}. It comes here for approval in a few minutes.`, root);
}

// --- fixing a message in its thread, with Claude -------------------------------

// A thread's messages from the bot and approvers, oldest first.
async function thread(ctx, root) {
  const r = await ctx.s.chat('GET', `/api/v4/posts/${root}/thread`);
  const posts = (r.body && r.body.posts) || {};
  const all = ((r.body && r.body.order) || Object.keys(posts)).map((id) => posts[id]).filter(Boolean).sort((x, y) => x.create_at - y.create_at);
  const out = [];
  for (const p of all) if (p.user_id === ctx.bot || await approver(ctx, p.user_id)) out.push(p);
  return out;
}

// Chat posts -> alternating Claude messages, starting with the person.
function conversation(ctx, posts, intro) {
  const msgs = [{ role: 'user', content: intro }];
  for (const p of posts) {
    const role = p.user_id === ctx.bot ? 'assistant' : 'user';
    const text = String(p.message || '').slice(0, 4000);
    if (!text) continue;
    const last = msgs[msgs.length - 1];
    if (last.role === role) last.content += `\n\n${text}`;
    else msgs.push({ role, content: text });
  }
  if (msgs[msgs.length - 1].role !== 'user') msgs.push({ role: 'user', content: '(no new message)' });
  return msgs;
}

const FIX_RULES = [
  'You help a company\'s social media approver fix posts that are waiting for approval, in a chat thread. A person approves every post before it is published.',
  'Propose concrete changes: wording on the networks they name, a new image (a card or, only if they ask, a picture), a different quote, or a different time.',
  'Use only facts from the current versions and the conversation. Never invent quotes, handles, names, numbers or results.',
  'On x, link only to the company\'s own sites; name any other source in words instead of linking it.',
  'Set "ready" to true only when the approver has clearly agreed to one specific proposal of yours (for example "yes", "go with that", "looks good, do it"). If anything is unclear, ask, and keep "ready" false.',
  'Return only a JSON object: {"reply": what to say in the thread, "ready": true or false, "texts": {network: the full new text} for changed networks only (networks: x, linkedin, facebook, instagram), "image": null, or {"style": a look the approver names (cream, bold, blueprint, stripes, card or night)} alone to keep the same card in another look, or {"kind": tip|quote|stat|announcement|blog_cover, with every field that card needs written in full (a quote\'s text word for word and who said it), and "style" only when the approver names a look}, or {"picture": a description with no text or logos}, "slot": null or {network or "all": "YYYY-MM-DD HH:MM" in the workspace\'s time zone}}.',
].join('\n');

async function fix(ctx, root, msg) {
  const tz = ctx.settings.timezone || 'UTC';
  const now = await current(ctx, msg);
  const live = now.filter(({ p }) => p && p.status === 'pending_approval');
  if (!live.length) { msg.status = 'done'; await say(ctx, 'None of these posts is waiting for approval any more.', root); return; }
  const voice = await L.brandVoice({ settings: ctx.settings, request: ctx.request, pictures: true });
  const versions = live.map(({ x, p }) => `${family(p.platform)} (${x.label}), ${slotOf(ctx, p)} (${tz}), image: ${(p.media || []).length ? 'yes' : 'none'}:\n"""\n${p.content}\n"""`).join('\n\n');
  const intro = `Current versions waiting for approval (topic: ${msg.topic}):\n\n${versions}\n\nThe thread so far follows.`;
  const posts = (await thread(ctx, root)).filter((p) => p.id !== root);
  const answer = await ctx.claude([FIX_RULES, voice].filter(Boolean).join('\n\n'), conversation(ctx, posts, intro));
  if (!answer.ready) { await say(ctx, String(answer.reply || 'What should change?').slice(0, 4000), root); return; }

  const problems = [];
  const changes = new Map();
  const texts = answer.texts && typeof answer.texts === 'object' ? answer.texts : {};
  for (const { x, p } of live) {
    const change = {};
    const t = texts[family(p.platform)];
    if (typeof t === 'string' && t.trim()) {
      const own = L.ownHosts(ctx.settings);
      const text = await W.shortLinks(family(p.platform) === 'x' ? W.xLinks(t.trim(), own) : t.trim(), family(p.platform), 'social-fix', own, ctx.s.short);
      const limit = p.social_account && p.social_account.max_content_length;
      if (limit && [...text].length > limit) { problems.push(`${x.label}: ${[...text].length} characters, over its limit of ${limit}`); continue; }
      change.content = text;
    }
    const slot = answer.slot && (answer.slot[family(p.platform)] || answer.slot.all);
    if (slot) {
      const t2 = L.parseLocal(slot, tz);
      if (t2 == null || t2 < ctx.now + 5 * 60_000) { problems.push(`${x.label}: can't use the time "${slot}"`); continue; }
      change.scheduled_at = new Date(t2).toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    changes.set(x.id, change);
  }
  if (answer.image && typeof answer.image === 'object' && !problems.length) {
    const wantsAi = typeof answer.image.picture === 'string' && answer.image.picture.trim();
    const aiOk = wantsAi && !(msg.ai >= 1);
    // The card these posts were made with: a change of look, or a field
    // left out, keeps its fields.
    const topicStore = L.store(ctx.fs, 'topics.json', ctx.settings.stateDir);
    const kept = (topicStore.load()[msg.group] || {}).card || null;
    const given = Object.fromEntries(Object.entries(answer.image).filter(([k, v]) => k !== 'kind' && k !== 'style' && k !== 'picture' && v != null && v !== ''));
    const kind = answer.image.kind || (kept && kept.kind);
    const spec = wantsAi
      ? (aiOk ? { kind: 'picture', fields: {}, ai_prompt: answer.image.picture.slice(0, 900) } : null)
      : kind ? { kind, fields: kept && kept.kind === kind ? { ...kept.fields, ...given } : given } : null;
    if (spec && !wantsAi) {
      const listed = ((await ctx.s.images('GET', '/brand', { ok: [404, 500, 502, 503] }).catch(() => null)) || {}).body || {};
      const log = L.styleLog(ctx.fs, ctx.settings.stateDir);
      const named = typeof answer.image.style === 'string' && answer.image.style ? answer.image.style : null;
      const style = L.pickStyle({ kind: spec.kind, wanted: named, asked: !!named, styles: listed.styles, recent: log.recent() });
      if (style) { spec.style = style; log.add(style); }
    }
    if (!spec) problems.push(wantsAi ? 'only one AI picture can be made per message' : 'which card should the image be (a tip, quote, stat, announcement or blog cover, with its text)?');
    else {
      const sizes = [...new Set(live.map(({ p }) => W.sizeFor(p.platform)))];
      const r = await ctx.s.images('POST', '/render', { json: { ...spec, sizes }, ok: [400, 429, 502, 503], timeout: 200000 });
      if (r.status !== 200) problems.push(`the image: ${(r.body && r.body.message) || r.status}`);
      else {
        if (r.body.ai_picture) msg.ai = (msg.ai || 0) + 1;
        else {
          const all = topicStore.load();
          if (all[msg.group]) { all[msg.group].card = { kind: spec.kind, fields: spec.fields, ...(r.body.style || spec.style ? { style: r.body.style || spec.style } : {}) }; topicStore.save(all); }
        }
        for (const { x, p } of live) {
          const img = r.body.images.find((i) => i.size === W.sizeFor(p.platform)) || r.body.images[0];
          const token = await uploadImage(ctx, { data: Buffer.from(img.data, 'base64'), type: img.type, name: `${spec.kind}-${img.size}.jpg` });
          changes.set(x.id, { ...(changes.get(x.id) || {}), media: [{ upload_token: token, ...(r.body.alt ? { alt: r.body.alt } : {}) }] });
        }
      }
    }
  }
  if (problems.length) { await say(ctx, `I couldn't make that change: ${problems.join('; ')}. What should I do instead?`, root); return; }
  for (const { x } of live) {
    const change = changes.get(x.id);
    if (!change || !Object.keys(change).length) continue;
    const r = await ctx.s.tp('PUT', `/api/posts/${x.id}`, { json: change, ok: [403, 404, 409, 422] });
    if (r.status >= 300) problems.push(`${x.label}: ${(r.body && r.body.message) || r.status}`);
  }
  const after = (await current(ctx, msg)).filter(({ p }) => p && p.status === 'pending_approval').map(({ p }) => p);
  if (!after.length) { await say(ctx, `Social didn't keep these posts waiting for approval${problems.length ? ` (${problems.join('; ')})` : ''}. Check them in Social.`, root); msg.status = 'done'; return; }
  msg.status = 'replaced';
  const next = await announce(ctx, after, { group: msg.group, topic: msg.topic, notes: problems.length ? [`Not changed: ${problems.join('; ')}`] : [] });
  ctx.st.msgs[next].ai = msg.ai || 0;
  await say(ctx, `${String(answer.reply || '').slice(0, 2000)}\n\nReplaced by the new version: ${permalink(ctx, next)}`.trim(), root);
}

async function uploadImage(ctx, file) {
  const boundary = '----oss-approvals-' + crypto.randomBytes(8).toString('hex');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
    file.data, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r = await ctx.s.tp('POST', '/api/uploads', { body, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, timeout: 60000 });
  return r.body.upload_token;
}

// --- one pass -------------------------------------------------------------------

function lock(fs, dir, now) {
  const file = `${dir}/approvals.lock`;
  try {
    const age = now - fs.statSync(file).mtimeMs;
    if (age < LOCK_MS) return null;
    fs.unlinkSync(file);
  } catch (e) { /* none */ }
  try { fs.writeFileSync(file, String(now), { flag: 'wx', mode: 0o600 }); } catch (e) { return null; }
  return () => { try { fs.unlinkSync(file); } catch (e) { /* gone */ } };
}

// One check of the channel and of Social. -> what it did
async function run({ settings, fs, request, now = Date.now(), requests = require('./requests.js') }) {
  if (!settings) throw new Error('Social workflows are not set up: run scripts/setup-social.sh');
  const c = settings.chat || {};
  if (!c.token || !c.approvalsChannelId) return { skipped: 'no approvals channel' };
  if (!settings.automations || !settings.automations.key) return { skipped: 'the Automations member isn\'t set up' };
  const dir = settings.stateDir || L.DIR;
  const release = lock(fs, dir, now);
  if (!release) return { skipped: 'another check is running' };
  const state = L.store(fs, 'approvals.json', settings.stateDir);
  const st = { msgs: {}, groups: {}, requests: {}, handled: {}, ...state.load() };
  const ctx = { settings, fs, request, now, st, s: services(settings, request), channel: c.approvalsChannelId, people: {}, save: () => state.save(st) };
  const out = { announced: 0, approved: 0, fixed: 0, dropped: 0, requests: 0 };
  try {
    ctx.bot = st.bot || (st.bot = (await ctx.s.chat('GET', '/api/v4/users/me')).body.id);
    const a = (await ctx.s.automations('GET', '/oss-automations.php', { query: { action: 'approvers' } })).body;
    ctx.approvers = new Set(((a && a.emails) || []).map((e) => String(e).toLowerCase()));
    let actions = 0;
    let claudeCalls = 0;
    const claudeLeft = () => claudeCalls < LIMITS.claude;
    ctx.claude = (system, messages, max) => { claudeCalls += 1; return claude(ctx, system, messages, max); };

    // New messages and thread replies since the last check.
    const since = Math.max(Number(st.since) || 0, now - 2 * 864e5) - 60_000;
    const r = await ctx.s.chat('GET', `/api/v4/channels/${ctx.channel}/posts`, { query: { since } });
    const all = Object.values((r.body && r.body.posts) || {})
      .filter((p) => !p.delete_at && !p.type && p.user_id !== ctx.bot && !st.handled[p.id])
      .sort((x, y) => x.create_at - y.create_at);
    const fixing = new Set();
    for (const p of all) {
      if (actions >= LIMITS.actions) break;
      if (!(await approver(ctx, p.user_id))) { st.handled[p.id] = now; continue; }
      const who = await person(ctx, p.user_id);
      const msg = p.root_id && st.msgs[p.root_id];
      const req = p.root_id && st.requests[p.root_id];
      if (msg) {
        st.handled[p.id] = now;
        const add = ADD.exec(p.message || '');
        if (add && ['open', 'fixing', 'approved'].includes(msg.status)) { await addNetwork(ctx, p.root_id, msg, add[1]); actions += 1; ctx.save(); continue; }
        if (msg.status === 'approved') {
          await say(ctx, 'These are approved and stay as they are. To change them, take back your ✅ first. To add another network, say "add an X version" (or LinkedIn, Facebook, Instagram).', p.root_id);
          actions += 1;
          continue;
        }
        if (!['open', 'fixing'].includes(msg.status)) continue;
        if (DROP.test(p.message || '')) { await drop(ctx, p.root_id, msg, who); out.dropped += 1; actions += 1; ctx.save(); continue; }
        if (msg.status === 'fixing') fixing.add(p.root_id);
      } else if (req) {
        if (!claudeLeft()) continue;
        st.handled[p.id] = now;
        if (req.status === 'asked') { await requests.handle(ctx, p.root_id, req); out.requests += 1; actions += 1; ctx.save(); }
      } else if (!p.root_id) {
        if (!claudeLeft()) continue;
        st.handled[p.id] = now;
        st.requests[p.id] = { status: 'new', at: now, by: who.name };
        await requests.handle(ctx, p.id, st.requests[p.id]);
        out.requests += 1;
        actions += 1;
        ctx.save();
      } else {
        st.handled[p.id] = now;
      }
    }
    const left = all.filter((p) => !st.handled[p.id]);
    st.since = left.length ? Math.min(...left.map((p) => p.create_at)) : now;
    for (const root of fixing) {
      if (actions >= LIMITS.actions || !claudeLeft()) break;
      try { await fix(ctx, root, st.msgs[root]); out.fixed += 1; } catch (e) { await say(ctx, `I couldn't work on that: ${e.message}`, root); }
      actions += 1;
      ctx.save();
    }

    // Reactions on the messages still in play.
    for (const [root, msg] of Object.entries(st.msgs)) {
      if (actions >= LIMITS.actions) break;
      if (!LIVE.includes(msg.status)) continue;
      if (msg.status === 'approved' && msg.posts.every((x) => (L.ms(x.at) || 0) < now)) { msg.status = 'done'; continue; }
      const rr = await ctx.s.chat('GET', `/api/v4/posts/${root}/reactions`, { ok: [404] });
      if (rr.status === 404) { msg.status = 'done'; continue; }
      const reactions = Array.isArray(rr.body) ? rr.body : [];
      const by = async (emoji) => {
        for (const x of reactions) if (x.emoji_name === emoji && await approver(ctx, x.user_id)) return person(ctx, x.user_id);
        return null;
      };
      const yes = await by(APPROVE);
      if (msg.status !== 'approved' && yes) { await approve(ctx, root, msg, yes); out.approved += 1; actions += 1; ctx.save(); continue; }
      if (msg.status === 'approved' && !yes) { await unapprove(ctx, root, msg); actions += 1; ctx.save(); continue; }
      if (msg.status === 'open' && !msg.asked && await by(STOP)) {
        msg.status = 'fixing';
        msg.asked = true;
        await say(ctx, 'These stay unpublished. What should change? Tell me here: wording on a network, a new image, a different quote or time. Say "drop it" to reject and delete them.', root);
        actions += 1;
        ctx.save();
      }
    }

    // Posts waiting for approval that no message shows yet, one message per topic.
    const covered = new Set();
    for (const msg of Object.values(st.msgs)) if (LIVE.includes(msg.status)) for (const x of msg.posts) covered.add(x.id);
    const list = await L.posts(ctx.s.tp, { max: 6, enough: (page) => page.some((p) => { const t = L.ms(p.scheduled_at); return t != null && t < now - 864e5; }) });
    const groups = new Map();
    for (const p of list.filter((x) => x.status === 'pending_approval' && !covered.has(x.id))) {
      const g = p.post_group_id || p.id;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    const topics = L.store(fs, 'topics.json', settings.stateDir).load();
    for (const [g, posts] of groups) {
      if (out.announced >= LIMITS.announce) break;
      const t = topics[g] || {};
      const root = await announce(ctx, posts, { group: g, topic: t.title, notes: t.notes || [] });
      out.announced += 1;
      const req = Object.entries(st.requests).find(([, v]) => v.group === g && !v.linked);
      if (req) {
        req[1].linked = true;
        await say(ctx, `The posts are waiting for approval here: ${permalink(ctx, root)}`, req[0]);
      }
      ctx.save();
    }

    for (const [k, v] of Object.entries(st.handled)) if (now - v > 7 * 864e5) delete st.handled[k];
    for (const [k, v] of Object.entries(st.msgs)) if (now - v.at > KEEP_MS) { delete st.msgs[k]; for (const [g, root] of Object.entries(st.groups)) if (root === k) delete st.groups[g]; }
    for (const [k, v] of Object.entries(st.requests)) if (now - v.at > KEEP_MS) delete st.requests[k];
    ctx.save();
    return out;
  } finally {
    release();
  }
}

module.exports = { run, fingerprint, account, block, announce, say, claude, conversation, uploadImage, permalink, thread, DROP, ADD, TAGS, family };
