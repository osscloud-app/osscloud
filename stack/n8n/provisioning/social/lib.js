// Shared by the Social workflows: settings, TryPost's REST API, chat posts,
// a small state file, and times in the workspace's time zone.

const { client } = require('../lib/http.js');

const DIR = '/home/node/.n8n/social';

// Settings written by scripts/setup-social.sh (social/setup.js), or null.
function readSettings(fs, dir = DIR) {
  try { return JSON.parse(fs.readFileSync(dir + '/settings.json', 'utf8')); } catch (e) { return null; }
}

// TryPost's REST API (as the automations key) and the chat bot -> { tp, chat }.
function apis(settings, request) {
  const t = settings.trypost || {};
  const c = settings.chat || {};
  return {
    tp: client(request, { base: t.url || 'http://social:80', host: t.host, name: 'Social', headers: { Authorization: 'Bearer ' + t.apiKey } }),
    chat: c.token ? client(request, { base: c.url || 'http://mattermost:8065', host: c.host, name: 'Chat', headers: { Authorization: 'Bearer ' + c.token } }) : null,
  };
}

async function say(chat, channelId, message, rootId = '') {
  const r = await chat('POST', '/api/v4/posts', { json: { channel_id: channelId, message, ...(rootId ? { root_id: rootId } : {}) } });
  return r.body && r.body.id;
}

// A link's host name without www., lower case, or ''.
function hostOf(link) {
  const u = parseUrl(link);
  return u ? u.hostname.toLowerCase().replace(/^www\./, '') : '';
}

// Whether a host is one of the listed sites or under one of them.
const onSite = (host, sites) => !!host && sites.some((s) => host === s || host.endsWith(`.${s}`));

// The company's own web hosts: its quote pages, its blog and any extra link,
// each with its parent domain (blog.acme.example -> acme.example).
function ownHosts(settings, extra = []) {
  const links = [...((settings && settings.quotePages) || []), ((settings && settings.weekly) || {}).blogUrl, ...extra];
  const out = new Set();
  for (const h of links.map(hostOf).filter(Boolean)) {
    out.add(h);
    const parts = h.split('.');
    if (parts.length >= 3 && !['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].includes(parts[parts.length - 2])) out.add(parts.slice(1).join('.'));
  }
  return [...out];
}

// Links (Shlink), when its key is set: (longUrl, tags) -> the short link,
// the same one again for the same address and tags. Else null.
function shortener(settings, request) {
  const k = (settings && settings.links) || {};
  if (!k.key) return null;
  const api = client(request, { base: k.url || 'http://links:8080', name: 'Links', headers: { 'X-Api-Key': k.key } });
  const made = new Map();
  const short = async (longUrl, tags = []) => {
    const key = JSON.stringify([longUrl, tags]);
    if (!made.has(key)) {
      const r = await api('POST', '/rest/v3/short-urls', { json: { longUrl, tags: tags.filter(Boolean), findIfExists: true } });
      if (!r.body || !r.body.shortUrl) throw new Error('Links gave no short link');
      made.set(key, r.body.shortUrl);
    }
    return made.get(key);
  };
  short.host = k.host || '';
  return short;
}

// A short link's length (https://<host>/ and a 5-character code), or 0 without Links.
const shortLen = (settings) => {
  const k = (settings && settings.links) || {};
  return k.key && k.host ? `https://${k.host}/`.length + 5 : 0;
};

// A JSON file in the settings folder, written whole.
function store(fs, name, dir = DIR) {
  const file = `${dir}/${name}`;
  return {
    load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return {}; } },
    save(s) {
      fs.writeFileSync(file + '.tmp', JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
    },
  };
}

// Pages of GET /api/posts (newest scheduled first) until `enough(page)` or `max` pages.
async function posts(tp, { max = 8, enough = () => false } = {}) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const r = await tp('GET', '/api/posts', { query: { page } });
    const data = (r.body && r.body.data) || [];
    out.push(...data);
    const last = r.body && r.body.meta ? r.body.meta.last_page : 1;
    if (!data.length || page >= last || enough(data)) break;
  }
  return out;
}

const NETWORKS = {
  x: 'X', linkedin: 'LinkedIn', 'linkedin-page': 'LinkedIn', facebook: 'Facebook', instagram: 'Instagram',
  'instagram-facebook': 'Instagram', threads: 'Threads', youtube: 'YouTube', tiktok: 'TikTok', pinterest: 'Pinterest',
  bluesky: 'Bluesky', mastodon: 'Mastodon',
};
const network = (p) => NETWORKS[p] || p || 'the network';

// Text safe to quote in a chat message: one line, no @channel style mentions.
function quote(text, n = 200) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length > n) t = t.slice(0, n - 1) + '…';
  return t.replace(/@(all|channel|here)\b/gi, '@​$1');
}

// A time from TryPost ("Y-m-d H:i:s" in UTC, or ISO 8601) -> ms, or null.
function ms(s) {
  if (!s) return null;
  const v = String(s);
  const t = Date.parse(v.includes('T') ? v : v.replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? null : t;
}

function wall(t, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short', month: 'short',
    year: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const n = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: '2-digit' }).format(new Date(t));
  return { y: +p.year, mo: +n, mon: p.month, d: +p.day, h: p.hour, mi: p.minute, wd: p.weekday };
}

// ms -> "2027-06-01", the date in the time zone.
const dayOf = (t, tz) => { const w = wall(t, tz); return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`; };

// One topic's times, all on one day: each channel's first unused free slot
// on the day of `anchor` (default: the earliest unused slot of any channel),
// or, for a channel with none that day, the anchor time itself.
// free: [{ a, slots: [iso] }]; taken: Set of "channel id|slot" already used.
// -> { day, times: [{ a, slot } | { a, at }] } or null when no slot is left.
function sameDay(free, tz, taken, anchor = null) {
  const open = (f) => f.slots.filter((x) => !taken.has(`${f.a.id}|${x}`));
  let t = anchor;
  if (t == null) {
    const all = free.flatMap((f) => open(f)).map((x) => Date.parse(x)).filter(Number.isFinite);
    if (!all.length) return null;
    t = Math.min(...all);
  }
  const day = dayOf(t, tz);
  const times = [];
  for (const f of free) {
    const slot = open(f).find((x) => dayOf(Date.parse(x), tz) === day);
    if (slot) { taken.add(`${f.a.id}|${slot}`); times.push({ a: f.a, slot }); } else times.push({ a: f.a, at: new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z') });
  }
  return { day, times };
}

// ms -> "Tue Jun 1, 09:00" in the time zone, with the year when it isn't now's.
const local = (t, tz, now = Date.now()) => {
  const w = wall(t, tz);
  return `${w.wd} ${w.mon} ${w.d}${w.y !== wall(now, tz).y ? ` ${w.y}` : ''}, ${w.h}:${w.mi}`;
};

// A wall-clock time in the time zone -> ms.
function atLocal(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = (t) => { const w = wall(t, tz); return Date.UTC(w.y, w.mo - 1, w.d, +w.h % 24, +w.mi) - Math.floor(t / 60000) * 60000; };
  const first = guess - off(guess);
  return guess - off(first);
}

// A wall-clock midnight in the time zone -> ms.
const midnight = (y, mo, d, tz) => atLocal(y, mo, d, 0, 0, tz);

// "2027-06-01 09:00" in the time zone -> ms, or null.
function parseLocal(s, tz) {
  const m = String(s || '').trim().match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return atLocal(y, mo, d, h, mi, tz);
}

// The Monday-to-Sunday week holding t, shifted by `weeks` -> { start, end (ms), from, to (YYYY-MM-DD), label }.
function week(t, tz, weeks = 0) {
  const w = wall(t, tz);
  const day = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  const mon = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 864e5 + weeks * 7 * 864e5);
  const sun = new Date(mon.getTime() + 6 * 864e5);
  const iso = (x) => x.toISOString().slice(0, 10);
  const start = midnight(mon.getUTCFullYear(), mon.getUTCMonth() + 1, mon.getUTCDate(), tz);
  const next = new Date(mon.getTime() + 7 * 864e5);
  const end = midnight(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), tz);
  const short = (x) => x.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  return { start, end, from: iso(mon), to: iso(sun), label: `${short(mon)} to ${short(sun)}` };
}

// An absolute http(s) address, or a path on `base`'s host, split up ->
// { protocol, hostname, host, origin, pathname, search } or null.
function parseUrl(s, base) {
  const t = String(s || '').trim();
  const m = /^(https?):\/\/([^/?#:@\s]+)(?::(\d+))?([^?#\s]*)(\?[^#\s]*)?(#\S*)?$/i.exec(t);
  if (!m) {
    if (base && t.startsWith('/') && !t.startsWith('//')) {
      const b = parseUrl(base);
      const p = /^([^?#\s]*)(\?[^#\s]*)?/.exec(t);
      return b && p ? { ...b, pathname: p[1] || '/', search: p[2] || '' } : null;
    }
    return null;
  }
  const protocol = `${m[1].toLowerCase()}:`;
  const hostname = m[2].toLowerCase();
  const host = m[3] ? `${hostname}:${m[3]}` : hostname;
  return { protocol, hostname, host, origin: `${protocol}//${host}`, pathname: m[4] || '/', search: m[5] || '' };
}

// The brand voice as a prompt block from the social images service, or ''
// when it isn't set up, isn't set or doesn't answer. With pictures, the
// workspace's picture rules follow it.
async function brandVoice({ settings, request, pictures = false }) {
  const im = settings && settings.images;
  if (!im || !im.key) return '';
  try {
    const call = client(request, { base: im.url || 'http://social-images:8080', name: 'Social images', headers: { 'X-Render-Key': im.key } });
    const r = await call('GET', '/brand', { timeout: 10000 });
    const b = r.body || {};
    const voice = typeof b.voice_prompt === 'string' ? b.voice_prompt : '';
    return pictures ? [voice, pictureRules(b.picture_rules)].filter(Boolean).join('\n\n') : voice;
  } catch (e) {
    return '';
  }
}

// The workspace's picture rules as a prompt line, or ''.
function pictureRules(rules) {
  const t = typeof rules === 'string' ? rules.trim() : '';
  return t ? `Every picture description follows these rules:\n"""\n${t}\n"""` : '';
}

// The style for an image of a kind, from the images service's styles
// ({ name: { usual_for, second_for } }) and the last styles used, oldest
// first: the wanted one when a person asked for it; else Claude's pick
// unless it repeats the last image or uses stripes twice in four; else the
// kind's usual style, or its second when the last image used the usual one
// (stripes only when none of the last three used it).
// -> a style name, or undefined when the service lists none.
const RARE = 'stripes';
function pickStyle({ kind, wanted, asked = false, styles, recent = [] }) {
  const names = Object.keys(styles || {});
  if (!names.length) return undefined;
  const last = recent[recent.length - 1];
  if (wanted && names.includes(wanted)) {
    if (asked) return wanted;
    const rareAgain = wanted === RARE && recent.slice(-3).includes(RARE);
    if (wanted !== last && !rareAgain) return wanted;
  }
  const usual = names.find((n) => (styles[n].usual_for || []).includes(kind));
  const second = names.find((n) => (styles[n].second_for || []).includes(kind));
  const rareSoon = recent.slice(-3).includes(RARE);
  if (usual && usual === last && second && !(second === RARE && rareSoon)) return second;
  return usual || second;
}

// The last six styles used for images, oldest first, kept across runs.
function styleLog(fs, dir) {
  const st = store(fs, 'styles.json', dir);
  return {
    recent: () => (st.load().recent || []).slice(-6),
    add: (style) => { if (!style) return; const v = st.load(); v.recent = [...(v.recent || []), style].slice(-6); st.save(v); },
  };
}

module.exports = { dayOf, sameDay, hostOf, onSite, ownHosts, shortener, shortLen, pickStyle, pictureRules, styleLog, DIR, readSettings, apis, say, store, posts, network, quote, ms, local, week, brandVoice, parseLocal, parseUrl };
