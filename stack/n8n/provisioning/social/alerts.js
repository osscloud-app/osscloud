// Social alerts in chat: TryPost webhook events (published, failed, removed
// on the network, created waiting for approval) and a check for posts
// waiting for approval. Each post is announced once per state. With the
// Social approvals channel set up, posts waiting for approval go there
// instead (approvals.js), not to ~social.

const crypto = require('crypto');
const L = require('./lib.js');

const KEEP_MS = 30 * 864e5;

// TryPost's X-Webhook-Signature: HMAC-SHA256 of the raw body, in hex.
function verify(secret, raw, signature) {
  if (!secret || !raw || !signature) return false;
  const want = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const got = String(signature).trim().toLowerCase();
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

const channelOf = (p) => p.display_name || (p.social_account && p.social_account.display_name) || L.network(p.platform);

// The chat message for one post -> text.
function message(kind, p, s, now = Date.now()) {
  const tz = s.timezone || 'UTC';
  const link = `https://${s.trypost.host}/posts/${p.id}/edit`;
  const where = `**${channelOf(p)}** (${L.network(p.platform)})`;
  const at = L.ms(p.scheduled_at);
  const text = p.content ? `\n> ${L.quote(p.content)}` : '';
  if (kind === 'approval') {
    const who = (p.approval_requested_by && p.approval_requested_by.name) || (p.author && p.author.name);
    return `:hourglass_flowing_sand: **Waiting for approval** on ${where}${at ? `, for ${L.local(at, tz, now)}` : ''}${text}\n`
      + `${who ? `Asked by ${who} · ` : ''}[Review it in Social](${link})`;
  }
  if (kind === 'published') {
    return `:white_check_mark: **Published** on ${where}${text}\n`
      + `${p.platform_url ? `[See it on ${L.network(p.platform)}](${p.platform_url}) · ` : ''}[Open in Social](${link})`;
  }
  if (kind === 'failed') {
    return `:warning: **Didn't publish** on ${where}${p.error_message ? `: ${L.quote(p.error_message, 300)}` : ''}${text}\n[Open in Social](${link}) to fix it and try again`;
  }
  return `:wastebasket: **Removed on ${L.network(p.platform)}**: a published post on ${where} is no longer there${text}\n[Open in Social](${link})`;
}

function prune(st, now) {
  for (const [k, v] of Object.entries(st)) if (now - v > KEEP_MS) delete st[k];
}

// One webhook delivery. Throws on a bad signature. -> { posted, kind } or { skipped }
async function onEvent({ settings, fs, request, raw, signature, now = Date.now() }) {
  if (!settings) throw new Error('Social workflows are not set up: run scripts/setup-social.sh');
  if (!verify(settings.webhookSecret, raw, signature)) throw new Error('bad signature');
  const ev = JSON.parse(raw);
  const p = ev.data || {};
  const kind = ev.type === 'post.created' ? (p.status === 'pending_approval' ? 'approval' : null)
    : { 'post.published': 'published', 'post.failed': 'failed', 'post.deleted_on_network': 'removed' }[ev.type] || null;
  if (!kind || !p.id) return { skipped: ev.type };
  if (kind === 'approval' && settings.chat.approvalsChannelId) return { skipped: 'approvals channel' };
  const { chat } = L.apis(settings, request);
  if (!chat || !settings.chat.channelId) return { skipped: 'no chat channel' };
  const state = L.store(fs, 'alerts.json', settings.stateDir);
  const st = state.load();
  const key = `${kind}:${p.id}`;
  if (st[key] || st['event:' + ev.id]) return { skipped: 'already posted', kind };
  await L.say(chat, settings.chat.channelId, message(kind, p, settings, now));
  st[key] = now;
  if (ev.id) st['event:' + ev.id] = now;
  prune(st, now);
  state.save(st);
  return { posted: true, kind, post: p.id };
}

// Posts waiting for approval that weren't announced yet. -> { posted, waiting }
async function pending({ settings, fs, request, now = Date.now() }) {
  if (!settings) throw new Error('Social workflows are not set up: run scripts/setup-social.sh');
  const { tp, chat } = L.apis(settings, request);
  if (!chat || !settings.chat.channelId) return { skipped: 'no chat channel' };
  if (settings.chat.approvalsChannelId) return { skipped: 'approvals channel' };
  const list = await L.posts(tp, { enough: (page) => page.some((p) => { const t = L.ms(p.scheduled_at); return t != null && t < now - 864e5; }) });
  const waiting = list.filter((p) => p.status === 'pending_approval');
  const state = L.store(fs, 'alerts.json', settings.stateDir);
  const st = state.load();
  let posted = 0;
  for (const p of waiting) {
    const key = `approval:${p.id}`;
    if (st[key]) continue;
    await L.say(chat, settings.chat.channelId, message('approval', p, settings, now));
    st[key] = now;
    posted += 1;
  }
  const ids = new Set(waiting.map((p) => p.id));
  for (const k of Object.keys(st)) {
    if (k.startsWith('approval:') && !ids.has(k.slice(9)) && now - st[k] > 10 * 60_000) delete st[k];
  }
  prune(st, now);
  state.save(st);
  return { posted, waiting: waiting.length };
}

module.exports = { verify, message, onEvent, pending };
