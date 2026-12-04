// "Landed a sale" celebrations in the chat's celebrations channel -> a
// "Share the win" idea in TryPost, once per celebration.

const L = require('./lib.js');

const SALE = /^🏆 \*\*(.+?)\*\* landed a sale(?: · ([^\n]+))?/u;
const SETTLE_MS = 90 * 1000;
const KEEP_MS = 14 * 864e5;

// A celebration post -> { who, note } or null.
function parse(message) {
  const m = SALE.exec(String(message || ''));
  return m ? { who: m[1].trim(), note: (m[2] || '').trim() } : null;
}

function idea(win, when, tz) {
  const day = L.local(when, tz, when).replace(/,.*$/, '');
  return {
    title: `Share the win: ${win.who} landed a sale`.slice(0, 255),
    body: `${win.who} landed a sale${win.note ? `: ${win.note}` : ''} (${day}).\n\n`
      + 'Before posting about it, check that the customer is happy to be named.\n\n'
      + 'From the Celebrations channel in Chat.',
  };
}

// One pass over the celebrations channel. -> { added, seen }
async function run({ settings, fs, request, now = Date.now() }) {
  if (!settings) throw new Error('Social workflows are not set up: run scripts/setup-social.sh');
  const c = settings.chat || {};
  if (!c.token || !c.celebrationsChannelId) return { skipped: 'no celebrations channel' };
  const { tp, chat } = L.apis(settings, request);
  const state = L.store(fs, 'wins.json', settings.stateDir);
  const st = state.load();
  st.done = st.done || {};
  const since = Math.max(Number(st.since) || 0, now - 2 * 864e5);
  const r = await chat('GET', `/api/v4/channels/${c.celebrationsChannelId}/posts`, { query: { since } });
  const all = Object.values((r.body && r.body.posts) || {});
  const posts = all
    .filter((p) => !p.delete_at && !p.type && (!c.celebrationsBotId || p.user_id === c.celebrationsBotId))
    .sort((a, b) => a.create_at - b.create_at);
  let added = 0;
  let stage;
  let wait = null;
  for (const p of posts) {
    if (st.done[p.id]) continue;
    const win = parse(p.message);
    if (!win) continue;
    if (now - p.create_at < SETTLE_MS) { wait = wait == null ? p.create_at : Math.min(wait, p.create_at); continue; }
    if (stage === undefined) {
      const s = (await tp('GET', '/api/idea-stages', { ok: [403, 404] })).body;
      stage = Array.isArray(s) && s.length ? s[0].id : null;
    }
    const body = idea(win, p.create_at, settings.timezone || 'UTC');
    if (stage) body.idea_stage_id = stage;
    await tp('POST', '/api/ideas', { json: body });
    st.done[p.id] = now;
    added += 1;
  }
  st.since = (wait != null ? wait : now) - 5 * 60_000;
  for (const [k, v] of Object.entries(st.done)) if (now - v > KEEP_MS) delete st.done[k];
  state.save(st);
  return { added, seen: posts.length };
}

module.exports = { parse, idea, run };
