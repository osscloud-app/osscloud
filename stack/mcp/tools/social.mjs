// Social media (TryPost): channels, calendar, drafts, scheduling, ideas,
// approvals and edits, as the person (their own TryPost sign-in,
// lib/social.mjs). TryPost applies its own roles and approval rules.
//
// Every change to an existing post refers to a numbered list the person was
// shown (kept 30 minutes) and is refused if the post changed since. An
// approval or a schedule names each number in the person's own reply. An
// edit to a scheduled post saves it as a draft labelled "Edited, needs
// approval"; it is scheduled again only by an approval here.
// Each change adds a note on the post saying who did it in the chat.
//
// With the social images service: the brand voice (social_brand), and
// branded cards and AI pictures (social_make_image) that social_draft
// uploads to TryPost as the person, in the size that suits each channel.

import { fail, clip, str, int, via } from './util.mjs';
import { IMAGES } from '../lib/rpc.mjs';
import { HttpError } from '../lib/apps.mjs';
import {
  score, fingerprint, norm, shortLinks, linkShortener, utmSource, slug, fromTryPost, localTime, localDate, iso, parseWhen, parseDate, fromLocal, weekOf,
} from '../lib/social.mjs';

export const EDITED_LABEL = 'Edited, needs approval';
const EDITED_COLOR = '#F59E0B';
const NETWORKS = ['x', 'linkedin', 'linkedin-page', 'facebook', 'instagram', 'instagram-facebook', 'threads', 'youtube'];

const social = (ctx) => ctx.apps.social;
const tz = (ctx) => social(ctx).timezone || 'UTC';
const call = (ctx, name, args) => social(ctx).tool(ctx.user, name, args);
const items = (r, key) => (Array.isArray(r) ? r : Array.isArray(r && r[key]) ? r[key] : Array.isArray(r && r.data) ? r.data : []);

async function pages(ctx, args, max = 4) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const r = await call(ctx, 'list-posts-tool', { ...args, page });
    out.push(...items(r, 'posts'));
    if (!r || !r.last_page || page >= r.last_page) break;
  }
  return out;
}

async function editedLabel(ctx, create) {
  const r = await call(ctx, 'list-labels-tool', {});
  const found = items(r, 'labels').find((l) => l.name === EDITED_LABEL);
  if (found || !create) return found || null;
  const made = await call(ctx, 'create-label-tool', { name: EDITED_LABEL, color: EDITED_COLOR });
  return made.label || made;
}

const hasLabel = (p, label) => !!label && (p.labels || []).some((l) => l.id === label.id);

function view(ctx, p, label) {
  return {
    channel: p.display_name || undefined,
    network: p.platform,
    status: hasLabel(p, label) && p.status === 'draft' ? 'edited, needs approval' : p.status,
    publishes: p.scheduled_at ? p.scheduled_at : p.schedule_mode === 'queue' ? 'next free queue slot' : 'not scheduled',
    local_time: p.scheduled_at ? `${localTime(fromTryPost(p.scheduled_at), tz(ctx))} (${tz(ctx)})` : undefined,
    author: p.author && p.author.name,
    approval_asked_by: p.approval_requested_by ? p.approval_requested_by.name : undefined,
    text: p.content || '',
    media: (p.media || []).map((m) => ({ type: m.type, url: m.url, alt: m.alt || undefined })),
    url: `https://${social(ctx).host}/posts/${p.id}/edit`,
  };
}

async function fresh(ctx, id) {
  const r = await call(ctx, 'get-post-tool', { post_id: id });
  return r.post || r;
}

const note = (ctx, id, body) => call(ctx, 'create-post-note-tool', { post_id: id, body: clip(body, 1900) }).catch(() => null);
const quote = (s) => `"${clip(String(s).replace(/\s+/g, ' '), 300)}"`;
const when = (ctx, ms) => (ms == null ? null : `${localTime(ms, tz(ctx))} (${tz(ctx)})`);

async function accounts(ctx) {
  const out = [];
  for (let page = 1; page <= 4; page++) {
    const r = await call(ctx, 'list-social-accounts-tool', { page });
    out.push(...items(r, 'social_accounts'));
    if (!r || !r.last_page || page >= r.last_page) break;
  }
  return out;
}

const channelView = (a) => ({
  channel: a.display_name,
  network: a.platform,
  username: a.username || undefined,
  connected: a.status === 'connected',
  status: a.status,
  text_limit: a.max_content_length ?? null,
  queue: a.has_posting_schedule ? 'has queue posting times' : 'no queue posting times',
  timezone: a.timezone || undefined,
});

// The one channel a name, @username or network names; throws otherwise.
function pickChannel(list, name) {
  const q = norm(name).replace(/^@/, '');
  const alias = { twitter: 'x' }[q] || q;
  const match = (f) => list.filter(f);
  let m = match((a) => norm(a.display_name) === q);
  if (!m.length) m = match((a) => a.username && norm(a.username).replace(/^@/, '') === q);
  if (!m.length) m = match((a) => a.platform === alias || utmSource(a.platform) === alias);
  if (m.length === 1) return m[0];
  const names = (m.length ? m : list).map((a) => `${a.display_name} (${a.platform})`).join(', ');
  throw fail(m.length
    ? `"${name}" fits more than one channel: ${names}. Use the channel's name.`
    : `No channel called "${name}". The channels are: ${names || 'none connected'}.`);
}

// Numbers named in the reply, checked against a numbered list.
function named(snap, wanted, reply, what) {
  if (!wanted.length) throw fail(`Name at least one number to ${what}.`);
  if (new Set(wanted).size !== wanted.length) throw fail('A number appears twice.');
  const said = new Set((String(reply).match(/\d+/g) || []).map(Number));
  const unsaid = wanted.filter((n) => !said.has(n));
  if (unsaid.length) throw fail(`The person's reply doesn't name ${unsaid.join(', ')}. Ask them to say which numbers to ${what}.`);
  const missing = wanted.filter((n) => !snap.some((i) => i.n === n));
  if (missing.length) throw fail(`${missing.join(', ')} isn't in that list.`);
}

const mine = (ctx, p) => !!(p.author && p.author.name && norm(p.author.name) === norm(ctx.user.name));

// A date range in the workspace's time zone -> { from, to (dates), start, end (ms) }.
function range(ctx, from, to) {
  const [wf, wt] = weekOf(social(ctx).now(), tz(ctx));
  const a = parseDate(from || wf);
  if (!a) throw fail('from must be a date like 2027-05-03.');
  let b = parseDate(to || (from ? '' : wt));
  if (to && !b) throw fail('to must be a date like 2027-05-09.');
  if (!b) {
    const t = new Date(Date.UTC(a[0], a[1] - 1, a[2] + 6));
    b = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
  }
  const start = fromLocal(a[0], a[1], a[2], 0, 0, tz(ctx));
  const end = fromLocal(b[0], b[1], b[2] + 1, 0, 0, tz(ctx));
  if (end <= start) throw fail('to must be on or after from.');
  if (end - start > 93 * 864e5) throw fail('Ask for at most three months at a time.');
  const day = (x) => `${x[0]}-${String(x[1]).padStart(2, '0')}-${String(x[2]).padStart(2, '0')}`;
  return { from: day(a), to: day(b), start, end };
}

const metric = (row, k) => (row && row[k] && row[k].value != null ? row[k].value : null);

// --- results (TryPost's analytics) ---------------------------------------------

const PERIODS = ['7d', '30d', 'mtd'];
const periodInput = {
  period: { type: 'string', enum: PERIODS, description: '7d (last 7 days), 30d (last 30 days, the default) or mtd (this month so far)' },
  from: str('Or a first day, YYYY-MM-DD (with to)', 10),
  to: str('Last day, YYYY-MM-DD', 10),
};
// The TryPost range arguments for a period or a from/to pair.
function periodArgs(ctx, { period, from, to }) {
  if (from || to) {
    if (!from || !to) throw fail('Give both from and to, or a period.');
    const r = range(ctx, from, to);
    return { range: 'custom', start: r.from, end: r.to };
  }
  return { range: period || '30d' };
}
// A note when TryPost reports other days than the custom range asked for.
function rangeNote(args, got, bounds) {
  if (args.range !== 'custom' || !got || (got.start === args.start && got.end === args.end)) return undefined;
  const has = bounds && bounds.min && bounds.max ? `it has results only from ${bounds.min} to ${bounds.max}` : 'it has no results yet, so it shows the last 30 days';
  return `You asked for ${args.start} to ${args.end}; TryPost showed ${got.start} to ${got.end} because ${has}.`;
}
// A row of TryPost results without pictures and account badges; { value, previous, change } kept as is.
function slim(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v == null || /avatar|thumbnail|verified|media|series|chart/i.test(k)) continue;
    if (typeof v !== 'object') out[k] = typeof v === 'string' ? clip(v, 300) : v;
    else if (!Array.isArray(v) && ('value' in v || 'previous' in v)) out[k] = { value: v.value ?? null, previous: v.previous ?? null, change: v.change ?? undefined };
    else if (!Array.isArray(v) && Object.keys(v).length <= 30) out[k] = slim(v);
  }
  return out;
}
const rowsOf = (v) => (Array.isArray(v) ? v : Array.isArray(v && v.data) ? v.data : []);

// --- brand voice and images (the social images service) --------------------------

const KINDS = ['tip', 'quote', 'stat', 'announcement', 'blog_cover', 'picture'];
const SIZES = ['square', 'portrait', 'landscape'];
const STYLE_NAMES = ['cream', 'bold', 'blueprint', 'stripes', 'card', 'night'];
const MAX_AI_PER_CALL = 1;

// The image size that suits a network: Instagram portrait, X, LinkedIn,
// Facebook and Threads landscape, others square.
export const sizeFor = (platform) => (/^instagram/.test(platform) ? 'portrait'
  : ['x', 'linkedin', 'linkedin-page', 'facebook', 'threads'].includes(platform) ? 'landscape' : 'square');

// A call to the images service; its refusals become messages for the chat.
async function images(ctx, method, p, opts = {}) {
  const call = social(ctx).images;
  if (!call) throw fail('Branded images aren\'t set up in this workspace.');
  try {
    return (await call(method, p, opts)).body;
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400) throw fail((e.body && e.body.message) || `The images service refused this (${e.status}).`);
    if (e instanceof HttpError) throw fail('The images service didn\'t answer. Try again in a moment.');
    throw e;
  }
}

export default [
  {
    name: 'social_connect', app: 'social', title: 'Connect Social (TryPost)',
    description: 'Check whether the person\'s own TryPost sign-in is connected, and what they may do there. If not, returns a link: the person opens it, signs in if asked and clicks Authorize, then asks again. This is their TryPost login, never a personal social media account: the company\'s channels are already connected in TryPost.',
    input: { properties: { reconnect: { type: 'boolean', description: 'Make a new link even if connected' } } },
    async run({ reconnect = false }, ctx) {
      if (reconnect) social(ctx).forget(ctx.user);
      if (social(ctx).connected(ctx.user)) {
        try {
          const w = await call(ctx, 'get-workspace-tool', {});
          const me = w.me || {};
          return {
            connected: true,
            workspace: w.name,
            can_approve: !!me.publishes_directly,
            needs_approval: !!me.requires_approval,
            admin: !!me.is_admin,
          };
        } catch (e) {
          if (social(ctx).connected(ctx.user)) throw e;
        }
      }
      return {
        connected: false,
        link: await social(ctx).connect(ctx.user),
        tell_the_person: 'Open this link (valid 10 minutes), click Authorize in TryPost, then come back and ask again.',
      };
    },
  },
  {
    name: 'social_list_pending', app: 'social', title: 'Posts waiting for approval',
    description: 'Numbered list of the company\'s social posts waiting for approval, including posts edited here since their approval. Each shows the channel, when it publishes, and the exact text and media that would be published. Show the person every item exactly as listed, with its number. Keep the review_id for social_review and social_approve (valid 30 minutes). Review each against the company\'s posting rules if the person asks.',
    input: { properties: { network: { type: 'string', enum: NETWORKS, description: 'Only this network' } } },
    async run({ network }, ctx) {
      const w = await call(ctx, 'get-workspace-tool', {});
      const label = await editedLabel(ctx, false);
      const posts = await pages(ctx, { status: 'pending_approval' });
      if (label) posts.push(...await pages(ctx, { status: 'draft', labels: [label.id] }, 2));
      const list = posts.filter((p) => !network || p.platform === network);
      const shown = list.map((p, i) => ({ n: i + 1, ...view(ctx, p, label) }));
      const review_id = social(ctx).remember(ctx.user, 'review', list.map((p, i) => ({
        n: i + 1, id: p.id, fp: fingerprint(p), edited: hasLabel(p, label) && p.status === 'draft',
      })));
      return {
        review_id,
        you_can_approve: !!(w.me && w.me.publishes_directly),
        count: shown.length,
        posts: shown,
      };
    },
  },
  {
    name: 'social_review', app: 'social', write: true, title: 'Note a review on posts',
    description: 'Save review notes on posts from social_list_pending (by their numbers). Notes are internal to the team and never published. This changes no post\'s status.',
    input: {
      properties: {
        review_id: str('review_id from social_list_pending', 40),
        findings: {
          type: 'array', maxItems: 30, minItems: 1,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              n: int('The post\'s number in the list', 1, 200),
              verdict: { type: 'string', enum: ['fits the rules', 'needs changes', 'should not be posted'] },
              note: str('What to change, or why', 1500),
            },
            required: ['n', 'verdict', 'note'],
          },
        },
      },
      required: ['review_id', 'findings'],
    },
    async run({ review_id, findings }, ctx) {
      const snap = social(ctx).recall(ctx.user, 'review', review_id);
      const out = [];
      for (const f of findings) {
        const item = snap.find((i) => i.n === f.n);
        if (!item) { out.push({ n: f.n, saved: false, why: 'no such number in that list' }); continue; }
        await call(ctx, 'create-post-note-tool', { post_id: item.id, body: clip(`Review (${f.verdict}): ${f.note}\nby ${ctx.user.name} with ${via(ctx)}`, 1900) });
        out.push({ n: f.n, saved: true });
      }
      return { notes: out };
    },
  },
  {
    name: 'social_approve', app: 'social', write: true, title: 'Approve or reject posts',
    description: 'Approve and/or reject posts from social_list_pending, by number, only after the person has seen that list and replied naming the numbers (e.g. "approve 1, 2 and 4, reject 3"). Pass their reply word for word as user_reply. Never call this on your own judgement or with numbers the person didn\'t name. Approved posts publish at the time shown in the list. A post that changed since the list is skipped.',
    input: {
      properties: {
        review_id: str('review_id from social_list_pending', 40),
        approve: { type: 'array', maxItems: 50, items: int('Number from the list', 1, 200), description: 'Numbers to approve' },
        reject: { type: 'array', maxItems: 50, items: int('Number from the list', 1, 200), description: 'Numbers to reject' },
        reason: str('Why the rejected ones were rejected (saved as a note)', 1000),
        user_reply: str('The person\'s reply, word for word', 1000),
      },
      required: ['review_id', 'user_reply'],
    },
    async run({ review_id, approve = [], reject = [], reason, user_reply }, ctx) {
      const snap = social(ctx).recall(ctx.user, 'review', review_id);
      const wanted = [...approve, ...reject];
      if (!wanted.length) throw fail('Name at least one number to approve or reject.');
      if (new Set(wanted).size !== wanted.length) throw fail('A number appears twice or in both approve and reject.');
      const said = new Set((String(user_reply).match(/\d+/g) || []).map(Number));
      const unsaid = wanted.filter((n) => !said.has(n));
      if (unsaid.length) throw fail(`The person's reply doesn't name ${unsaid.join(', ')}. Ask them to say which numbers to approve or reject.`);
      const missing = wanted.filter((n) => !snap.some((i) => i.n === n));
      if (missing.length) throw fail(`${missing.join(', ')} isn't in that list.`);

      const w = await call(ctx, 'get-workspace-tool', {});
      if (!(w.me && w.me.publishes_directly)) throw fail('TryPost doesn\'t let you approve posts in this workspace. Ask a workspace admin.');
      const label = await editedLabel(ctx, false);
      const results = [];
      for (const n of wanted) {
        const item = snap.find((i) => i.n === n);
        const yes = approve.includes(n);
        if (item.used) { results.push({ n, done: false, why: 'already handled from this list' }); continue; }
        let p;
        try { p = await fresh(ctx, item.id); } catch (e) { results.push({ n, done: false, why: e.userMessage || 'not found' }); continue; }
        if (fingerprint(p) !== item.fp) { results.push({ n, done: false, why: 'changed since the list; call social_list_pending again' }); continue; }
        try {
          if (!item.edited) {
            await call(ctx, yes ? 'approve-post-tool' : 'reject-post-tool', { post_id: item.id });
          } else if (yes) {
            if (!p.scheduled_at) { results.push({ n, done: false, why: 'it has no publish time; set one in TryPost' }); continue; }
            await call(ctx, 'update-post-tool', {
              post_id: item.id, status: 'scheduled', scheduled_at: p.scheduled_at,
              label_ids: (p.labels || []).filter((l) => !label || l.id !== label.id).map((l) => l.id),
            });
          } else {
            await call(ctx, 'update-post-tool', { post_id: item.id, label_ids: (p.labels || []).filter((l) => !label || l.id !== label.id).map((l) => l.id) });
          }
        } catch (e) {
          results.push({ n, done: false, why: e.userMessage || 'Social refused it' });
          continue;
        }
        item.used = true;
        await note(ctx, item.id, `${yes ? 'Approved' : 'Rejected'} in the ${via(ctx)} chat by ${ctx.user.name}: ${quote(user_reply)}${!yes && reason ? `\nReason: ${reason}` : ''}`);
        const after = await fresh(ctx, item.id).catch(() => null);
        results.push({ n, done: true, action: yes ? 'approved' : 'rejected', status: after ? after.status : undefined, publishes: after ? after.scheduled_at : undefined });
      }
      return { results };
    },
  },
  {
    name: 'social_find', app: 'social', title: 'Find a post from its text',
    description: 'Find the company\'s draft, waiting or scheduled social post whose text the person pasted. Matching ignores case, curly quotes, extra spaces and line breaks, and works on part of the text. Returns up to 3 numbered matches with their exact text; show them and ask which one if there is more than one. Keep the find_id for social_edit (valid 30 minutes).',
    input: {
      properties: {
        text: str('The text the person pasted', 5000),
        network: { type: 'string', enum: NETWORKS, description: 'Only this network' },
      },
      required: ['text'],
    },
    async run({ text, network }, ctx) {
      const label = await editedLabel(ctx, false);
      const posts = [];
      for (const status of ['draft', 'pending_approval', 'scheduled']) posts.push(...await pages(ctx, { status }));
      const ranked = posts
        .filter((p) => !network || p.platform === network)
        .map((p) => ({ p, s: score(text, p.content) }))
        .filter((x) => x.s.score >= 0.45)
        .sort((a, b) => b.s.score - a.s.score)
        .slice(0, 3);
      const shown = ranked.map(({ p, s }, i) => ({
        n: i + 1,
        match: s.match,
        score: Math.round(s.score * 100) / 100,
        ...view(ctx, p, label),
        same_post_on: posts.filter((o) => o.post_group_id && o.post_group_id === p.post_group_id && o.id !== p.id).map((o) => o.display_name || o.platform),
      }));
      const find_id = social(ctx).remember(ctx.user, 'find', ranked.map(({ p }, i) => ({ n: i + 1, id: p.id, fp: fingerprint(p) })));
      return { find_id, count: shown.length, matches: shown };
    },
  },
  {
    name: 'social_edit', app: 'social', write: true, title: 'Change a post\'s text',
    description: 'Replace the text of one post from social_find, by its number. First show the person the exact new text and which channel it is for; call this only after they say yes, and pass their reply word for word as user_reply. A scheduled post goes back to waiting for approval (approve it again with social_list_pending and social_approve); a waiting post stays waiting; a draft stays a draft. Published posts can\'t be changed.',
    input: {
      properties: {
        find_id: str('find_id from social_find', 40),
        n: int('The post\'s number in social_find\'s result', 1, 3),
        new_text: str('The full new text, exactly as shown to the person', 5000),
        user_reply: str('The person\'s yes, word for word', 1000),
      },
      required: ['find_id', 'n', 'new_text', 'user_reply'],
    },
    async run({ find_id, n, new_text, user_reply }, ctx) {
      const snap = social(ctx).recall(ctx.user, 'find', find_id);
      const item = snap.find((i) => i.n === n);
      if (!item) throw fail(`${n} isn't in that search.`);
      if (item.used) throw fail('That post was already changed from this search. Call social_find again.');
      const p = await fresh(ctx, item.id);
      if (fingerprint(p) !== item.fp) throw fail('That post changed since the search. Call social_find again and show it to the person.');
      if (!['draft', 'pending_approval', 'scheduled'].includes(p.status)) throw fail(`That post is ${p.status} and can't be changed.`);
      if (String(new_text) === String(p.content || '')) throw fail('The new text is the same as the old.');

      if (p.status === 'scheduled') {
        const label = await editedLabel(ctx, true);
        const ids = [...new Set([...(p.labels || []).map((l) => l.id), label.id])];
        await call(ctx, 'update-post-tool', { post_id: item.id, content: new_text, status: 'draft', label_ids: ids });
      } else {
        await call(ctx, 'update-post-tool', { post_id: item.id, content: new_text });
      }
      item.used = true;
      const after = await fresh(ctx, item.id);
      await note(ctx, item.id, `Text changed in the ${via(ctx)} chat by ${ctx.user.name}: ${quote(user_reply)}`);
      const label = await editedLabel(ctx, false);
      return {
        changed: true,
        ...view(ctx, after, label),
        next: after.status === 'draft' && hasLabel(after, label)
          ? 'Waiting for approval again: it was scheduled, so it won\'t publish until approved with social_list_pending and social_approve.'
          : after.status === 'pending_approval' ? 'Still waiting for approval.' : 'Saved as a draft.',
      };
    },
  },
  {
    name: 'social_channels', app: 'social', title: 'Social channels',
    description: 'The company\'s social channels in TryPost: name, network, whether it is connected, its text limit (characters) and whether it has queue posting times. Use the channel names with social_draft.',
    input: { properties: {} },
    async run(args, ctx) {
      const list = await accounts(ctx);
      return { count: list.length, channels: list.map(channelView) };
    },
  },
  {
    name: 'social_calendar', app: 'social', title: 'Social calendar',
    description: 'The company\'s social posts in a date range (default: this week, Monday to Sunday, in the workspace\'s time zone), with each post\'s time, channel, status and text, counts by status, the free queue slots of channels with posting times, and the last 7 days\' results per channel. For drafts to schedule, use social_list_drafts.',
    input: {
      properties: {
        from: str('First day, YYYY-MM-DD (default: this Monday)', 10),
        to: str('Last day, YYYY-MM-DD (default: from + 6 days)', 10),
        status: { type: 'string', enum: ['scheduled', 'pending_approval', 'published', 'failed', 'draft'], description: 'Only this status' },
        network: { type: 'string', enum: NETWORKS, description: 'Only this network' },
      },
    },
    async run({ from, to, status, network }, ctx) {
      const r = range(ctx, from, to);
      const statuses = status ? [status] : ['scheduled', 'pending_approval', 'published', 'failed', 'draft'];
      const label = await editedLabel(ctx, false);
      const posts = [];
      for (const s of statuses) posts.push(...await pages(ctx, { status: s }));
      const at = (p) => fromTryPost(p.status === 'published' ? p.published_at || p.scheduled_at : p.scheduled_at);
      const inRange = posts
        .filter((p) => !network || p.platform === network)
        .filter((p) => { const t = at(p); return t != null && t >= r.start && t < r.end; })
        .sort((a, b) => at(a) - at(b));
      const counts = {};
      for (const p of inRange) counts[p.status] = (counts[p.status] || 0) + 1;

      const list = await accounts(ctx);
      const free = [];
      for (const a of list.filter((x) => x.has_posting_schedule && (!network || x.platform === network))) {
        const s = await call(ctx, 'list-free-slots-tool', { account_id: a.id }).catch(() => null);
        const slots = items(s, 'slots').map((x) => Date.parse(x)).filter((t) => t >= r.start && t < r.end).slice(0, 5);
        free.push({ channel: a.display_name, next_free_slots: slots.map((t) => when(ctx, t)) });
      }

      let results;
      try {
        const rep = await call(ctx, 'get-analytics-report-tool', { range: '7d' });
        const rows = Array.isArray(rep.performance) ? rep.performance : [];
        results = {
          range: rep.range ? `${rep.range.start} to ${rep.range.end}` : 'last 7 days',
          channels: rows.filter((x) => !network || x.platform === network).map((x) => ({
            channel: x.name || x.username, network: x.platform,
            posts: metric(x, 'posts'), reactions: metric(x, 'reactions'), comments: metric(x, 'comments'),
            impressions: metric(x, 'impressions'), clicks: metric(x, 'clicks'), engagement_rate: metric(x, 'engagement_rate'),
          })),
        };
        if (!results.channels.length) results.note = 'No results yet: TryPost reads them from the networks once a day.';
      } catch (e) {
        results = { unavailable: e.userMessage || 'TryPost didn\'t give results' };
      }

      return {
        range: { from: r.from, to: r.to, timezone: tz(ctx) },
        counts,
        posts: inRange.map((p) => ({
          id: p.id,
          when: when(ctx, at(p)),
          channel: p.display_name || undefined,
          network: p.platform,
          status: hasLabel(p, label) && p.status === 'draft' ? 'edited, needs approval' : p.status,
          text: clip(p.content || '', 280),
          error: p.status === 'failed' ? p.error_message || undefined : undefined,
          url: `https://${social(ctx).host}/posts/${p.id}/edit`,
        })),
        free_queue_slots: free,
        results,
      };
    },
  },
  {
    name: 'social_list_drafts', app: 'social', title: 'Social drafts',
    description: 'Numbered list of social drafts (by default the person\'s own), each with its channel, time if set, and exact text. Show the person every item exactly as listed, with its number. Keep the review_id for social_schedule (valid 30 minutes). Drafts labelled "Edited, needs approval" are left out: those go through social_list_pending.',
    input: {
      properties: {
        whose: { type: 'string', enum: ['mine', 'everyone'], description: 'mine (default) or everyone\'s drafts' },
        network: { type: 'string', enum: NETWORKS, description: 'Only this network' },
      },
    },
    async run({ whose = 'mine', network }, ctx) {
      const label = await editedLabel(ctx, false);
      const list = (await pages(ctx, { status: 'draft' }))
        .filter((p) => !hasLabel(p, label))
        .filter((p) => !network || p.platform === network)
        .filter((p) => whose === 'everyone' || mine(ctx, p));
      const review_id = social(ctx).remember(ctx.user, 'drafts', list.map((p, i) => ({ n: i + 1, id: p.id, fp: fingerprint(p) })));
      return {
        review_id,
        count: list.length,
        posts: list.map((p, i) => ({ n: i + 1, ...view(ctx, p, label) })),
        note: !list.length && whose === 'mine' ? 'No drafts by this person. Ask with whose: everyone for the whole team\'s.' : undefined,
      };
    },
  },
  {
    name: 'social_brand', app: 'social', needs: 'images', title: 'Brand voice and images',
    description: 'The company\'s brand voice for social posts (what it does, who it is for, tone, words to use and to avoid, default hashtags, call to action and example posts), and the branded images social_make_image can make. Call it before writing any post, and write every post in this voice. If no voice is set, say so and write plainly; workspace admins set it in People → Branding → Brand voice.',
    input: { properties: {} },
    async run(args, ctx) {
      const b = await images(ctx, 'GET', '/brand');
      return {
        company: b.company || undefined,
        voice: b.voice || null,
        how_to_write: b.voice_prompt || 'No brand voice is set yet. Workspace admins set it in People → Branding → Brand voice.',
        images: {
          kinds: b.kinds,
          styles: b.styles || undefined,
          sizes: b.sizes,
          sizes_by_network: 'Instagram: portrait. X, LinkedIn, Facebook and Threads: landscape. Others: square.',
          ai_pictures: b.ai_pictures
            ? `Available, at a cost billed to the company's OpenAI account; ${b.ai_left_today} left today.`
            : 'Not available in this workspace: use the cards.',
          picture_rules: b.picture_rules || undefined,
          logo: b.brand && b.brand.logo ? 'The company\'s logo is on every image.' : 'No logo is set: images carry the company name.',
        },
      };
    },
  },
  {
    name: 'social_make_image', app: 'social', needs: 'images', write: true, title: 'Make a branded image',
    description: 'Make an image for social posts in the company\'s brand (logo, colours, font, corners): a card (tip, quote, stat, announcement, blog_cover) with the text you give, or an AI picture in a branded frame with the company\'s real logo in the frame (kind picture, or blog_cover with ai_prompt). Cards are free. AI pictures cost money: each one is billed to the company\'s OpenAI account, at most one per call and a few a day. Make one only when the person wants a picture: tell them first that it costs money, and pass their yes word for word as user_reply. Describe only the picture in ai_prompt: no text, no logos. The kinds\' fields and limits are in social_brand. Each kind has a usual style; pass style for another look (social_brand lists them; stripes suits alerts and important notices, sparingly). Makes the sizes asked for (default all three) and shows a preview; returns image_id (valid 30 minutes) for social_draft. Nothing is saved or posted.',
    input: {
      properties: {
        kind: { type: 'string', enum: KINDS, description: 'tip, quote, stat, announcement, blog_cover, or picture (an AI picture)' },
        fields: {
          type: 'object', additionalProperties: false, description: 'The card\'s text (social_brand lists each kind\'s fields)',
          properties: {
            title: str('Title or label', 110), text: str('Main text, or the caption of a picture', 240), author: str('Who said the quote', 80),
            role: str('Their role or company', 80), value: str('The number on a stat card, e.g. 72%', 12), source: str('Where the number comes from', 100),
            date: str('Date on an announcement', 40),
          },
        },
        style: { type: 'string', enum: STYLE_NAMES, description: 'The look: cream, bold, blueprint, stripes, card or night (default: the kind\'s usual one)' },
        sizes: { type: 'array', maxItems: 3, items: { type: 'string', enum: SIZES }, description: 'square 1080×1080, portrait 1080×1350 (Instagram), landscape 1200×675 (X, LinkedIn, Facebook); default all three' },
        ai_prompt: str('For an AI picture: what the picture shows, without text or logos, following the picture rules social_brand lists', 1000),
        user_reply: str('For an AI picture: the person\'s yes to its cost, word for word', 1000),
      },
      required: ['kind'],
    },
    async run({ kind, fields = {}, sizes, style, ai_prompt, user_reply }, ctx) {
      const ai = !!(ai_prompt && String(ai_prompt).trim());
      if (kind === 'picture' && !ai) throw fail('A picture needs ai_prompt: describe what it shows.');
      if (ai && !String(user_reply || '').trim()) {
        throw fail('AI pictures are billed to the company\'s OpenAI account. Tell the person, and call again with their yes word for word as user_reply.');
      }
      const r = await images(ctx, 'POST', '/render', {
        json: { kind, fields, sizes: sizes && sizes.length ? sizes : SIZES, ...(style ? { style } : {}), ...(ai ? { ai_prompt: String(ai_prompt).trim() } : {}), preview: true },
        timeout: 200000,
      });
      const files = {};
      for (const i of r.images || []) files[i.size] = { data: Buffer.from(i.data, 'base64'), type: i.type, width: i.width, height: i.height };
      if (!Object.keys(files).length) throw new Error('Social images: no image came back');
      const image_id = social(ctx).keepImage(ctx.user, { kind, alt: r.alt || '', files, ai: !!r.ai_picture });
      const out = {
        image_id,
        kind,
        style: r.style || style || undefined,
        sizes: Object.entries(files).map(([size, f]) => `${size} ${f.width}×${f.height}`),
        alt_text: r.alt || undefined,
        cost: r.ai_picture ? `${MAX_AI_PER_CALL} AI picture, billed to the company's OpenAI account.` : 'None (a card).',
        next: 'Show the person the preview. To use it, pass image_id to social_draft; each channel gets the size that suits it.',
      };
      if (r.preview && r.preview.data) out[IMAGES] = [{ data: r.preview.data, mimeType: r.preview.type || 'image/jpeg' }];
      return out;
    },
  },
  {
    name: 'social_draft', app: 'social', write: true, title: 'Draft social posts',
    description: 'Save drafts in TryPost, one per channel, with the text written for each channel in the company\'s brand voice (social_brand), and optionally an image: an image_id from social_make_image (each channel gets the size that suits it) or a public image URL. Never publishes or schedules. Links get utm_source=<network>, utm_medium=social and utm_campaign=<campaign> unless they already have utm_ tags; with Links (short links) set up, each link becomes a short link to that tagged address. Each text must fit the channel\'s text limit (social_channels) after tagging. Returns each draft numbered with its exact final text and a review_id: show them to the person; social_schedule schedules the numbers they name.',
    input: {
      properties: {
        drafts: {
          type: 'array', minItems: 1, maxItems: 10,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              channel: str('The channel\'s name from social_channels (or its network when there is one channel on it)', 200),
              text: str('The post text for this channel, plain text', 5000),
              image_id: str('Optional: an image_id from social_make_image', 40),
              image_size: { type: 'string', enum: SIZES, description: 'Optional: which size of that image (default: the one that suits the network)' },
              image_alt: str('Optional: alt text for the image (default: from the image\'s text)', 400),
              image_url: str('Optional, instead of image_id: a public https URL of a JPEG, PNG, GIF or WebP image', 2000),
            },
            required: ['channel', 'text'],
          },
        },
        campaign: str('utm_campaign for the links: a short name like spring-guide (default: social-<today\'s date>)', 60),
      },
      required: ['drafts'],
    },
    async run({ drafts, campaign }, ctx) {
      const list = await accounts(ctx);
      const tag = slug(campaign) || `social-${localDate(social(ctx).now(), tz(ctx))}`;
      const short = linkShortener(ctx.apps.links);
      const planned = await Promise.all(drafts.map(async (d) => {
        const a = pickChannel(list, d.channel);
        if (d.image_url && d.image_id) throw fail(`Give ${a.display_name} either image_id or image_url, not both.`);
        if (d.image_url && !/^https:\/\/[^\s]+$/i.test(d.image_url)) throw fail(`The image for ${a.display_name} must be a public https URL.`);
        let made = null;
        if (d.image_id) {
          const img = social(ctx).image(ctx.user, d.image_id);
          const want = d.image_size || sizeFor(a.platform);
          const size = img.files[want] ? want : d.image_size ? null : Object.keys(img.files)[0];
          if (!size) throw fail(`That image has no ${want} size. Make it again with social_make_image and sizes including ${want}.`);
          made = { file: img.files[size], size, alt: clip(d.image_alt || img.alt || '', 400), kind: img.kind };
        }
        const t = await shortLinks(String(d.text).trim(), { source: utmSource(a.platform), campaign: tag }, short);
        if (!t.text) throw fail(`The text for ${a.display_name} is empty.`);
        return { a, text: t.text, links: t.links, image: d.image_url || null, made, length: [...t.text].length, limit: a.max_content_length || null };
      }));
      const over = planned.filter((p) => p.limit && p.length > p.limit);
      if (over.length) {
        throw fail(`Too long, nothing saved: ${over.map((p) => `${p.a.display_name} is ${p.length} characters with its tagged links, ${p.length - p.limit} over its limit of ${p.limit}`).join('; ')}. Shorten those and try again.`);
      }
      for (const p of planned) {
        if (!p.made) continue;
        const ext = p.made.file.type === 'image/png' ? 'png' : 'jpg';
        p.media = [{ upload_token: await social(ctx).upload(ctx.user, { data: p.made.file.data, type: p.made.file.type, name: `${p.made.kind}-${p.made.size}.${ext}` }), ...(p.made.alt ? { alt: p.made.alt } : {}) }];
      }
      const r = await call(ctx, 'create-posts-tool', {
        status: 'draft',
        destinations: planned.map((p) => ({
          social_account_id: p.a.id, content: p.text,
          ...(p.media ? { media: p.media } : p.image ? { media: [{ url: p.image }] } : {}),
        })),
      });
      const made = items(r, 'posts');
      if (made.length !== planned.length) throw new Error(`Social: create-posts-tool made ${made.length} of ${planned.length} drafts`);
      const out = [];
      for (const [i, p] of made.entries()) {
        await note(ctx, p.id, `Drafted in the ${via(ctx)} chat by ${ctx.user.name}.`);
        const pre = await call(ctx, 'preview-post-tool', { post_id: p.id }).catch(() => null);
        out.push({
          n: i + 1,
          channel: p.display_name || planned[i].a.display_name,
          network: p.platform,
          status: p.status,
          text: pre && typeof pre.sanitized_content === 'string' ? pre.sanitized_content : p.content,
          characters: pre && pre.sanitized_length != null ? pre.sanitized_length : planned[i].length,
          limit: pre && pre.max_content_length != null ? pre.max_content_length : planned[i].limit,
          links_tagged: planned[i].links,
          image: planned[i].made ? `${planned[i].made.kind} image, ${planned[i].made.size} ${planned[i].made.file.width}×${planned[i].made.file.height}` : planned[i].image || undefined,
          url: `https://${social(ctx).host}/posts/${p.id}/edit`,
        });
      }
      const review_id = social(ctx).remember(ctx.user, 'drafts', made.map((p, i) => ({ n: i + 1, id: p.id, fp: fingerprint(p) })));
      return { review_id, campaign: tag, drafts: out, next: 'Nothing is published or scheduled. Show each draft as listed; to schedule, ask which numbers and when.' };
    },
  },
  {
    name: 'social_schedule', app: 'social', write: true, title: 'Schedule social drafts',
    description: 'Schedule drafts from social_list_drafts or social_draft, by number, at a time or in the channel\'s next free queue slot, only after the person has seen that list and replied naming the numbers (e.g. "schedule 1 and 3 Tuesday at 9"). Pass their reply word for word as user_reply. Never call this on your own judgement or with numbers the person didn\'t name. A draft that changed since the list is skipped. If TryPost needs approval for this person\'s posts, they go to Approvals instead and publish only once approved.',
    input: {
      properties: {
        review_id: str('review_id from social_list_drafts or social_draft', 40),
        posts: {
          type: 'array', minItems: 1, maxItems: 30,
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              n: int('Number from the list', 1, 200),
              at: str('When: "queue" for the channel\'s next free queue slot, or a time like 2027-05-04 09:00 in the workspace\'s time zone (or with Z or an offset)', 40),
            },
            required: ['n', 'at'],
          },
        },
        user_reply: str('The person\'s reply, word for word', 1000),
      },
      required: ['review_id', 'posts', 'user_reply'],
    },
    async run({ review_id, posts, user_reply }, ctx) {
      const snap = social(ctx).recall(ctx.user, 'drafts', review_id);
      named(snap, posts.map((x) => x.n), user_reply, 'schedule');
      const results = [];
      for (const { n, at } of posts) {
        const item = snap.find((i) => i.n === n);
        if (item.used) { results.push({ n, done: false, why: 'already scheduled from this list' }); continue; }
        let p;
        try { p = await fresh(ctx, item.id); } catch (e) { results.push({ n, done: false, why: e.userMessage || 'not found' }); continue; }
        if (fingerprint(p) !== item.fp) { results.push({ n, done: false, why: 'changed since the list; call social_list_drafts again' }); continue; }
        if (p.status !== 'draft') { results.push({ n, done: false, why: `it is ${p.status} now, not a draft` }); continue; }
        const args = { post_id: item.id, status: 'scheduled' };
        if (String(at).trim().toLowerCase() === 'queue') {
          if (p.social_account && p.social_account.has_posting_schedule === false) {
            results.push({ n, done: false, why: 'its channel has no queue posting times; give a time instead' });
            continue;
          }
          args.queue = 'next';
        } else {
          const t = parseWhen(at, tz(ctx));
          if (t == null) { results.push({ n, done: false, why: `can't read the time "${at}"; use 2027-05-04 09:00` }); continue; }
          if (t < social(ctx).now() + 60_000) { results.push({ n, done: false, why: `${when(ctx, t)} has passed` }); continue; }
          args.scheduled_at = iso(t);
        }
        try {
          await call(ctx, 'update-post-tool', args);
        } catch (e) {
          results.push({ n, done: false, why: e.userMessage || 'Social refused it' });
          continue;
        }
        item.used = true;
        await note(ctx, item.id, `Scheduled in the ${via(ctx)} chat by ${ctx.user.name}: ${quote(user_reply)}`);
        const after = await fresh(ctx, item.id).catch(() => null);
        const waiting = after && after.status === 'pending_approval';
        results.push({
          n, done: true,
          channel: (after && after.display_name) || p.display_name,
          status: after ? after.status : undefined,
          publishes: after && after.scheduled_at ? when(ctx, fromTryPost(after.scheduled_at)) : undefined,
          approval: waiting ? 'Sent to Approvals: it publishes only after an approver approves it.' : undefined,
        });
      }
      return { results };
    },
  },
  {
    name: 'social_ideas', app: 'social', title: 'Social post ideas',
    description: 'The company\'s social post ideas in TryPost (newest first), with their stage and notes, and the stages of the ideas board.',
    input: { properties: { stage: str('Only ideas in this stage (its name)', 100) } },
    async run({ stage }, ctx) {
      const stages = items(await call(ctx, 'list-idea-stages-tool', {}), 'stages');
      const args = {};
      if (stage) {
        const s = stages.find((x) => norm(x.name) === norm(stage));
        if (!s) throw fail(`No stage "${stage}". The stages are: ${stages.map((x) => x.name).join(', ') || 'none'}.`);
        args.stages = [s.id];
      }
      const ideas = [];
      for (let page = 1; page <= 2; page++) {
        const r = await call(ctx, 'list-ideas-tool', { ...args, page });
        ideas.push(...items(r, 'ideas'));
        if (!r || !r.last_page || page >= r.last_page) break;
      }
      const name = (id) => (stages.find((x) => x.id === id) || {}).name || 'no stage';
      return {
        stages: stages.map((x) => ({ name: x.name, ideas: x.ideas_count })),
        count: ideas.length,
        ideas: ideas.map((i) => ({ title: i.title || undefined, notes: i.body ? clip(i.body, 600) : undefined, stage: name(i.idea_stage_id), added: i.created_at })),
        url: `https://${social(ctx).host}/create/ideas`,
      };
    },
  },
  {
    name: 'social_add_idea', app: 'social', write: true, title: 'Add a social post idea',
    description: 'Add an idea to the ideas board in TryPost: a title, notes and optionally a stage (by name, from social_ideas). Ideas are never published.',
    input: {
      properties: {
        title: str('The idea\'s title', 255),
        notes: str('Notes: what to post, angle, links', 5000),
        stage: str('The stage\'s name (default: no stage)', 100),
      },
      required: ['title'],
    },
    async run({ title, notes, stage }, ctx) {
      const args = { title: String(title).trim(), body: `${notes ? String(notes).trim() + '\n\n' : ''}Added by ${ctx.user.name} with ${via(ctx)}.` };
      if (!args.title) throw fail('Give the idea a title.');
      let stageName = 'no stage';
      if (stage) {
        const stages = items(await call(ctx, 'list-idea-stages-tool', {}), 'stages');
        const s = stages.find((x) => norm(x.name) === norm(stage));
        if (!s) throw fail(`No stage "${stage}". The stages are: ${stages.map((x) => x.name).join(', ') || 'none'}.`);
        args.idea_stage_id = s.id;
        stageName = s.name;
      }
      const r = await call(ctx, 'create-idea-tool', args);
      const idea = r.idea || r;
      return { added: true, title: idea.title || args.title, stage: stageName, notes: idea.body || args.body, url: `https://${social(ctx).host}/create/ideas` };
    },
  },
  {
    name: 'social_results', app: 'social', title: 'How social posts did',
    description: 'The company\'s social results for a period (default the last 30 days), against the period before: posts, followers, reactions, comments, impressions, clicks, engagement rate and more, the top posts by reactions and by comments, and each channel\'s results. Optionally for one channel only. TryPost reads results from the networks about once a day.',
    input: { properties: { ...periodInput, channel: str('Only this channel: its name, @username or network', 100) } },
    async run(a, ctx) {
      const args = periodArgs(ctx, a);
      if (a.channel) args.channels = [pickChannel(await accounts(ctx), a.channel).id];
      const rep = await call(ctx, 'get-analytics-report-tool', args);
      const top = rep.top_posts || {};
      return {
        range: rep.range ? `${rep.range.start} to ${rep.range.end}` : args.range,
        range_note: rangeNote(args, rep.range, rep.bounds),
        compared_with: rep.previous_range ? `${rep.previous_range.start} to ${rep.previous_range.end}` : undefined,
        summary: slim(rep.summary || {}),
        top_posts: { by_reactions: rowsOf(top.reactions).slice(0, 5).map(slim), by_comments: rowsOf(top.comments).slice(0, 5).map(slim) },
        channels: rowsOf(rep.performance).map(slim),
        coverage: slim(rep.coverage),
      };
    },
  },
  {
    name: 'social_channel_insights', app: 'social', title: 'One social channel\'s results',
    description: 'One channel\'s results for a period (default the last 30 days) against the period before, the metrics it reports, and its best posts ranked by a metric (default the first one it reports), with links.',
    input: {
      properties: {
        channel: str('The channel: its name, @username or network', 100),
        ...periodInput,
        sort: str('Rank the posts by this metric, e.g. reactions, comments, impressions, clicks', 40),
      },
      required: ['channel'],
    },
    async run(a, ctx) {
      const ch = pickChannel(await accounts(ctx), a.channel);
      const args = { account_id: ch.id, ...periodArgs(ctx, a), ...(a.sort ? { sort: String(a.sort).trim().toLowerCase() } : {}) };
      const [ins, pubs] = await Promise.all([
        call(ctx, 'get-channel-insights-tool', args),
        call(ctx, 'list-channel-publications-tool', args).catch(() => null),
      ]);
      return {
        channel: ch.display_name, network: ch.platform,
        range_note: rangeNote(args, ins.summary && ins.summary.range, ins.summary && ins.summary.bounds),
        filters: slim(ins.filters),
        metrics: ins.available_metrics || undefined,
        summary: slim(ins.summary || {}),
        best_posts: rowsOf(pubs && pubs.publications).slice(0, 10).map((x) => ({
          rank: x.rank, text: clip(x.excerpt || '', 280), published_at: x.published_at, link: x.permalink || undefined,
          post_id: x.post_id || undefined, metrics: slim(x.metrics),
        })),
      };
    },
  },
  {
    name: 'social_post_results', app: 'social', title: 'How one social post did',
    description: 'The latest results of one published post (post_id from social_calendar or social_channel_insights): reactions, comments, saves, reach, views and watch time where the network gives them. They may lag the network by up to a day.',
    input: { properties: { post_id: str('The post\'s id', 40) }, required: ['post_id'] },
    async run({ post_id }, ctx) {
      const r = await call(ctx, 'get-post-metrics-tool', { post_id });
      return { post_id, ...slim(r) };
    },
  },
];
