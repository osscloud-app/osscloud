// Social media (TryPost): each person's own TryPost sign-in, and calls to
// TryPost's MCP server (/mcp/trypost) as that person.
//
// Sign-in: this server is an OAuth client of TryPost (registered once, PKCE,
// scope mcp:use). connect() gives a one-time link; TryPost sends the browser
// back to https://<MCP_HOST>/social/callback, which Caddy puts behind
// Authentik, and finish() keeps the tokens only if that Authentik person is
// the one who asked. Tokens are stored encrypted (AES-256-GCM, key from
// MCP_SOCIAL_KEY) in <dir>/social.json.
//
// Lists shown to a person are kept for 30 minutes as numbered snapshots
// (post id + fingerprint); approvals and edits are checked against them.
// Images made in the chat are kept in memory for 30 minutes too, and reach
// TryPost through its signed upload links, as the person.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../tools/util.mjs';

const SNAPSHOT_MS = 30 * 60_000;
const CONNECT_MS = 10 * 60_000;

const STALE = {
  review: 'That list is out of date or not yours. Call social_list_pending again and show it to the person.',
  find: 'That search is out of date or not yours. Call social_find again and show the match to the person.',
  drafts: 'That list is out of date or not yours. Call social_list_drafts again and show it to the person.',
};

export function makeSocial({ call, host, mcpHost, dir, key, timezone = 'UTC', now = () => Date.now(), images = null }) {
  const file = path.join(dir, 'social.json');
  const secret = crypto.createHash('sha256').update(String(key)).digest();
  const redirect = `https://${mcpHost}/social/callback`;
  const pending = new Map(); // state -> { sub, email, verifier, until }
  const snapshots = new Map(); // id -> { sub, kind, items, until }
  const made = new Map(); // image id -> { sub, kind, alt, files: { size: { data, type } }, until }

  const load = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { people: {} }; }
  };
  const save = (data) => {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const seal = (obj) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', secret, iv, { authTagLength: 16 });
    const out = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), out]).toString('base64');
  };
  // Layout: 12-byte IV, 16-byte tag, ciphertext.
  const open = (s) => {
    const b = Buffer.from(s, 'base64');
    if (b.length < 28) throw new Error('Social: sealed value too short');
    const d = crypto.createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  };

  async function clientId() {
    const data = load();
    if (data.client && data.client.redirect === redirect) return data.client.id;
    const r = await call('POST', '/oauth/register', { json: { client_name: 'AI assistant', redirect_uris: [redirect] } });
    if (!r.body || !r.body.client_id) throw new Error('Social: client registration gave no client_id');
    data.client = { id: r.body.client_id, redirect };
    save(data);
    return data.client.id;
  }

  function keep(sub, email, t) {
    const data = load();
    data.people[sub] = {
      email,
      tokens: seal({ access: t.access_token, refresh: t.refresh_token || null, until: now() + Number(t.expires_in || 3600) * 1000 }),
    };
    save(data);
  }

  function forget(sub) {
    const data = load();
    if (data.people[sub]) { delete data.people[sub]; save(data); }
  }

  async function refresh(sub, email, t) {
    if (!t.refresh) return null;
    const r = await call('POST', '/oauth/token', {
      form: { grant_type: 'refresh_token', refresh_token: t.refresh, client_id: await clientId(), scope: 'mcp:use' },
      ok: [400, 401],
    });
    if (r.status !== 200 || !r.body || !r.body.access_token) return null;
    keep(sub, email, r.body);
    return r.body.access_token;
  }

  async function token(user, { renew = false } = {}) {
    const p = load().people[user.sub];
    if (!p) return null;
    let t;
    try { t = open(p.tokens); } catch { forget(user.sub); return null; }
    if (renew || t.until - now() < 5 * 60_000) {
      const fresh = await refresh(user.sub, p.email, t);
      if (fresh) return fresh;
      if (t.until <= now() || renew) { forget(user.sub); return null; }
    }
    return t.access;
  }

  // One JSON-RPC answer from a JSON or a server-sent-events body.
  function answer(body) {
    if (body && typeof body === 'object') return body;
    const lines = String(body || '').split('\n').filter((l) => l.startsWith('data:'));
    const raw = lines.length ? lines[lines.length - 1].slice(5).trim() : String(body || '');
    try { return JSON.parse(raw); } catch { return null; }
  }

  let seq = 0;
  async function rpc(access, name, args) {
    return call('POST', '/mcp/trypost', {
      headers: { Authorization: 'Bearer ' + access, Accept: 'application/json, text/event-stream' },
      json: { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } },
      ok: [401, 403],
    });
  }

  // Calls one of TryPost's MCP tools as this person -> its structured result.
  async function tool(user, name, args = {}) {
    let access = await token(user);
    if (!access) throw fail('Social isn\'t connected for you yet. Call social_connect and give the person its link.');
    let r = await rpc(access, name, args);
    if (r.status === 401 || r.status === 403) {
      access = await token(user, { renew: true });
      if (!access) throw fail('Your Social sign-in has expired. Call social_connect for a new link.');
      r = await rpc(access, name, args);
      if (r.status === 401 || r.status === 403) { forget(user.sub); throw fail('Social refused your sign-in. Call social_connect for a new link.'); }
    }
    const a = answer(r.body);
    if (!a) throw new Error(`Social: ${name} gave an unreadable answer`);
    if (a.error) throw fail(`Social: ${a.error.message || 'request refused'}`);
    const res = a.result || {};
    const textOut = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (res.isError) throw fail(`Social: ${textOut || 'refused'}`);
    if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
    try { return JSON.parse(textOut); } catch { return { message: textOut }; }
  }

  return {
    host,
    timezone,
    now,
    // The social images service (brand voice, cards, AI pictures), or null.
    images,

    connected: (user) => !!load().people[user.sub],

    // A one-time sign-in link for this person.
    async connect(user) {
      const id = await clientId();
      const state = crypto.randomBytes(24).toString('base64url');
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      pending.set(state, { sub: user.sub, email: user.email, verifier, until: now() + CONNECT_MS });
      for (const [k, v] of pending) if (v.until <= now()) pending.delete(k);
      const q = new URLSearchParams({
        client_id: id, redirect_uri: redirect, response_type: 'code', scope: 'mcp:use',
        state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      return `https://${host}/oauth/authorize?${q}`;
    },

    // The callback: state from the link, code from TryPost, email from
    // Authentik (Caddy's forward-auth). -> the person's email, or throws.
    async finish({ state, code, email }) {
      const p = pending.get(String(state || ''));
      pending.delete(String(state || ''));
      if (!p || p.until <= now()) throw fail('This sign-in link has expired. Ask the assistant for a new one.');
      if (!email || String(email).toLowerCase() !== p.email) {
        throw fail('This link was made for someone else. Sign in to the AI app and the hub as the same person, then ask the assistant for a new link.');
      }
      if (!code) throw fail('TryPost sent no sign-in code. Ask the assistant for a new link.');
      const r = await call('POST', '/oauth/token', {
        form: { grant_type: 'authorization_code', client_id: await clientId(), redirect_uri: redirect, code, code_verifier: p.verifier },
        ok: [400, 401],
      });
      if (r.status !== 200 || !r.body || !r.body.access_token) throw fail('TryPost refused the sign-in. Ask the assistant for a new link.');
      keep(p.sub, p.email, r.body);
      return p.email;
    },

    forget: (user) => forget(user.sub),

    tool,

    // One file into TryPost's uploads as this person (a signed upload link
    // from request-media-upload-tool) -> its upload token.
    async upload(user, { data, type, name }) {
      const r = await tool(user, 'request-media-upload-tool', {});
      let u;
      try { u = new URL(String(r.upload_url || '')); } catch { u = null; }
      if (!u || u.host !== host || !r.upload_token) throw new Error('Social: request-media-upload-tool gave no usable upload link');
      const mp = multipart(r.field_name || 'media', { data, type, name });
      const res = await call('POST', u.pathname + u.search, { body: mp.body, headers: { 'Content-Type': mp.type }, ok: [409, 413, 422], timeout: 60000 });
      if (res.status >= 300) {
        const why = res.body && (res.body.message || (res.body.errors && Object.values(res.body.errors).flat()[0]));
        throw fail(`Social refused the image${why ? `: ${why}` : ''}.`);
      }
      return (res.body && res.body.upload_token) || r.upload_token;
    },

    // Images made in the chat, kept 30 minutes for the person who made them.
    keepImage(user, rec) {
      for (const [k, v] of made) if (v.until <= now()) made.delete(k);
      const mine = [...made.entries()].filter(([, v]) => v.sub === user.sub);
      if (mine.length >= 4) made.delete(mine[0][0]);
      if (made.size >= 16) made.delete(made.keys().next().value);
      const id = 'img_' + crypto.randomBytes(9).toString('base64url');
      made.set(id, { ...rec, sub: user.sub, until: now() + SNAPSHOT_MS });
      return id;
    },
    image(user, id) {
      const v = made.get(String(id || ''));
      if (!v || v.sub !== user.sub || v.until <= now()) {
        throw fail('That image is out of date or not yours. Call social_make_image again.');
      }
      return v;
    },

    // Numbered snapshots of what a person was shown.
    remember(user, kind, items) {
      const id = crypto.randomBytes(9).toString('base64url');
      snapshots.set(id, { sub: user.sub, kind, items, until: now() + SNAPSHOT_MS });
      for (const [k, v] of snapshots) if (v.until <= now()) snapshots.delete(k);
      return id;
    },
    recall(user, kind, id) {
      const s = snapshots.get(String(id || ''));
      if (!s || s.sub !== user.sub || s.kind !== kind || s.until <= now()) {
        throw fail(STALE[kind] || STALE.find);
      }
      return s.items;
    },
  };
}

// One file as a multipart/form-data body -> { body, type }.
export function multipart(field, { data, type, name }) {
  const boundary = '----oss-social-' + crypto.randomBytes(12).toString('hex');
  const safe = String(name || 'image').replace(/[^A-Za-z0-9._-]/g, '_');
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safe}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

// --- matching pasted text -------------------------------------------------------

// Lower case, NFKC, plain quotes and dashes, no zero-width characters,
// single spaces. `loose` also drops links, emoji and punctuation.
export function norm(s, loose = false) {
  let t = String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[​-‍⁠﻿︎️]/g, '');
  if (loose) {
    t = t.replace(/https?:\/\/\S+/g, ' ')
      .replace(/\p{Extended_Pictographic}/gu, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ');
  }
  return t.replace(/\s+/g, ' ').trim();
}

function grams(s) {
  const g = new Set();
  const t = ` ${s} `;
  for (let i = 0; i < t.length - 2; i++) g.add(t.slice(i, i + 3));
  return g;
}

// Dice coefficient over character trigrams, 0..1.
export function similarity(a, b) {
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const g of x) if (y.has(g)) both += 1;
  return (2 * both) / (x.size + y.size);
}

// How well pasted text matches a post's text -> { score 0..1, match }.
export function score(pasted, content) {
  const a = norm(pasted);
  const b = norm(content);
  if (!a || !b) return { score: 0, match: 'none' };
  if (a === b) return { score: 1, match: 'exact' };
  const la = norm(pasted, true);
  const lb = norm(content, true);
  if (la && la === lb) return { score: 0.97, match: 'exact' };
  const short = Math.min(la.length, lb.length);
  if (short >= 20 && (lb.includes(la) || la.includes(lb))) {
    return { score: 0.8 + 0.15 * (short / Math.max(la.length, lb.length)), match: 'part' };
  }
  return { score: 0.8 * similarity(la, lb), match: 'similar' };
}

// A post's state as shown: text, media, time, status and channel.
export const fingerprint = (p) => crypto.createHash('sha256').update(JSON.stringify([
  p.content || '', (p.media || []).map((m) => m.id || m.url || ''), p.scheduled_at || null, p.status, (p.social_account && p.social_account.id) || p.platform,
])).digest('hex').slice(0, 32);

// --- links and times ------------------------------------------------------------

// The utm_source for a network: linkedin-page -> linkedin, instagram-facebook -> instagram.
export const utmSource = (platform) => String(platform || '').replace(/-page$/, '').replace(/^instagram-facebook$/, 'instagram');

// Lower case letters, digits and dashes, at most 60 characters.
export const slug = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');

// A link as a bare address: no scheme, www., query, fragment or final slash.
const bareLink = (url) => url.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');

// A link with utm_source, utm_medium=social and utm_campaign added, unless it
// has a utm_ parameter.
function withUtm(url, source, campaign) {
  if (/[?&]utm_[a-z]+=/i.test(url)) return url;
  const q = `utm_source=${encodeURIComponent(source)}&utm_medium=social&utm_campaign=${encodeURIComponent(campaign)}`;
  const cut = url.indexOf('#');
  const base = cut < 0 ? url : url.slice(0, cut);
  const frag = cut < 0 ? '' : url.slice(cut);
  const sep = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
  return base + sep + q + frag;
}

const URLS = /https?:\/\/[^\s<>"'()[\]{}]+/g;
const splitTrail = (m) => {
  const trail = (m.match(/[.,;:!?…]+$/) || [''])[0];
  return [trail ? m.slice(0, -trail.length) : m, trail];
};

// Adds utm_source, utm_medium=social and utm_campaign to every web link in the
// text that has no utm_ parameter yet. On Instagram, where captions don't
// link, each link becomes its bare address instead.
// -> { text, links: the tagged links }
export function tagLinks(text, { source, campaign }) {
  const links = [];
  const out = String(text ?? '').replace(URLS, (m) => {
    const [url, trail] = splitTrail(m);
    if (source === 'instagram') return bareLink(url) + trail;
    if (/[?&]utm_[a-z]+=/i.test(url)) return m;
    const tagged = withUtm(url, source, campaign);
    links.push(tagged);
    return tagged + trail;
  });
  return { text: out, links };
}

// Links (Shlink) for social_draft: (longUrl, tags) -> the short link, the
// same one again for the same address and tags. Null without Links.
export function linkShortener(links) {
  if (!links) return null;
  const short = async (longUrl, tags) => {
    const r = await links.call('POST', '/rest/v3/short-urls', { json: { longUrl, tags: tags.filter(Boolean), findIfExists: true } });
    if (!r.body || !r.body.shortUrl) throw new Error('Links gave no short link');
    return r.body.shortUrl;
  };
  short.host = String(links.shortHost || '').toLowerCase();
  return short;
}

// Each web link becomes a short link (short: linkShortener) to the link with
// utm_ tags, tagged social, the network and the campaign; on Instagram written
// as a bare address. Links already on the short host stay. Without `short`,
// the same as tagLinks; a link Links fails on keeps its utm_ tags.
// -> { text, links: the links in the text }
export async function shortLinks(text, { source, campaign }, short) {
  if (!short) return tagLinks(text, { source, campaign });
  const src = String(text ?? '');
  const parts = [];
  const links = [];
  let last = 0;
  for (const m of src.matchAll(URLS)) {
    const [url, trail] = splitTrail(m[0]);
    parts.push(src.slice(last, m.index));
    last = m.index + m[0].length;
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { /* not a URL */ }
    let out = url;
    if (host && host !== short.host) {
      const long = withUtm(url, source, campaign);
      out = (await short(long, ['social', source, campaign]).catch(() => null)) || long;
    }
    links.push(out);
    parts.push((source === 'instagram' ? bareLink(out) : out) + trail);
  }
  parts.push(src.slice(last));
  return { text: parts.join(''), links };
}

// Wall-clock parts of an instant in a time zone.
function wall(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: p.weekday };
}
const offset = (ms, tz) => {
  const w = wall(ms, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
};
const pad = (n) => String(n).padStart(2, '0');

// A wall-clock time in a time zone -> ms since 1970.
export function fromLocal(y, mo, d, h = 0, mi = 0, tz = 'UTC') {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - offset(guess, tz);
  return guess - offset(first, tz);
}

// A TryPost time ("Y-m-d H:i:s", UTC) -> ms, or null.
export const fromTryPost = (s) => {
  if (!s) return null;
  const t = Date.parse(String(s).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? '' : 'Z'));
  return Number.isNaN(t) ? null : t;
};

// ms -> "Tue 2027-05-04 09:00" in the time zone.
export const localTime = (ms, tz) => {
  if (ms == null) return null;
  const w = wall(ms, tz);
  return `${w.wd} ${w.y}-${pad(w.mo)}-${pad(w.d)} ${pad(w.h)}:${pad(w.mi)}`;
};

// ms -> "2027-05-04" in the time zone.
export const localDate = (ms, tz) => {
  const w = wall(ms, tz);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
};

// ms -> the UTC form TryPost takes ("2027-05-04T16:00:00Z").
export const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// "2027-05-04 09:00" or "2027-05-04T09:00" (in the time zone), or a time with
// Z or an offset -> ms, or null.
export function parseWhen(s, tz) {
  const t = String(s ?? '').trim();
  if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d)?(\.\d+)?([zZ]|[+-]\d\d:?\d\d)$/.test(t)) {
    const v = Date.parse(t.replace(' ', 'T'));
    return Number.isNaN(v) ? null : v;
  }
  const m = t.match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::00)?$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (!parseDate(`${m[1]}-${m[2]}-${m[3]}`) || h > 23 || mi > 59) return null;
  return fromLocal(y, mo, d, h, mi, tz);
}

// "2027-05-04" -> [y, m, d], or null.
export function parseDate(s) {
  const m = String(s ?? '').trim().match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? [y, mo, d] : null;
}

// The Monday-to-Sunday week holding the instant, in the time zone -> [from, to] dates.
export function weekOf(ms, tz) {
  const w = wall(ms, tz);
  const day = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  const mon = new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 864e5);
  const sun = new Date(mon.getTime() + 6 * 864e5);
  const f = (x) => `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
  return [f(mon), f(sun)];
}
