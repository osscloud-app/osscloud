// notify: this workspace's push service.
//
// Mattermost's "push notification server" points here. For each session that
// has a device id, Mattermost decides whether to notify (DMs, mentions,
// mutes, Do Not Disturb, the person's own settings) and POSTs the push to
// /api/v1/send_push. notify turns it into a Web Push to the browser behind that
// device: the hub (hub.<base>), which shows it as an OS notification.
//
// Devices are registered by the launcher (through Caddy, which adds the
// person's Authentik identity and LAUNCHER_API_KEY):
//   POST /push/subscribe {subscription}  -> {deviceId, id, secret}
//   POST /push/forget    {id, secret}    -> 204 (also: sign-out, hub removal)
//   GET  /push/state?id=                 -> {badge, device} unread Chat mentions;
//                                           whether that device is still known
//   POST /push/state     {badge}         -> {badge} sets the stored unread Chat mentions
//   GET  /push/helpdesk                  -> {count} the person's Help desk tickets:
//                                           open and assigned to them, plus open
//                                           and unassigned (null: no Help desk,
//                                           or they're not an agent there)
// The launcher hands deviceId to Mattermost (a web plugin attaches it to
// the person's Mattermost session).
//
// Pushes for any other device (the Mattermost mobile apps) are sent on
// unchanged to the push proxy at MOBILE_PUSH_URL. Unset: they are refused.
//
// Internal only (Docker network; Caddy doesn't route these):
//   POST /api/v1/send_push   Mattermost's push protocol
//   POST /api/v1/ack         passed on to MOBILE_PUSH_URL, if set
//   POST /notify             {to:[email|username], app, title, body, path}
//                            other apps or n8n; needs NOTIFY_API_KEY
//
// No message text ever leaves the server: Mattermost is set to send generic
// pushes, and notify builds the text from the sender and channel only.
// Web Push payloads are encrypted for the browser (RFC 8291), so the push
// services (Google, Apple, Mozilla, Microsoft) only see ciphertext.
//
// No npm dependencies: node:crypto does the encryption and the VAPID JWT.
//   node notify.mjs --gen-vapid   prints a new key pair for edge/.env
'use strict';

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s || ''), 'base64url');

if (process.argv[2] === '--gen-vapid') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  console.log(`PUSH_VAPID_PUBLIC=${b64u(ecdh.getPublicKey())}`);
  console.log(`PUSH_VAPID_PRIVATE=${b64u(ecdh.getPrivateKey())}`);
  process.exit(0);
}

const env = process.env;
const PORT = Number(env.PORT || 8080);
const DATA = path.join(env.DATA_DIR || '/data', 'devices.json');
const WS = env.WORKSPACE_ID || '';
const WS_SHORT = env.COMPANY_SHORT || WS.toUpperCase();
const LAUNCHER_KEY = env.LAUNCHER_API_KEY || '';
const NOTIFY_KEY = env.NOTIFY_API_KEY || '';
const VAPID_PUBLIC = env.PUSH_VAPID_PUBLIC || '';
const VAPID_PRIVATE = env.PUSH_VAPID_PRIVATE || '';
const VAPID_SUBJECT = env.PUSH_VAPID_SUBJECT || '';
const MAX_BODY = 16 * 1024;
// Help desk (Libredesk): its API key (the System user's, the
// one n8n uses) and address on the workspace network. Empty = no Help desk.
const HD_TOKEN = env.HELPDESK_API_TOKEN || '';
const HD_URL = env.HELPDESK_URL || 'http://helpdesk:9000';
const MAX_DEVICES_PER_USER = 20;
// Push proxy for the Mattermost mobile apps' devices (https only). Empty = off.
const MOBILE_PUSH_URL = (() => {
  const v = String(env.MOBILE_PUSH_URL || '').trim().replace(/\/+$/, '');
  if (!v) return '';
  try {
    if (new URL(v).protocol === 'https:') return v;
  } catch { /* falls through */ }
  console.log(new Date().toISOString(), 'MOBILE_PUSH_URL is not an https URL; mobile push is off');
  return '';
})();
// Mattermost's device id for these devices: "android_rn:" + this prefix + id.
// Mattermost only accepts its own platform names; it strips the platform
// before calling notify.
const MM_PLATFORM = 'android_rn';
const DEV_PREFIX = 'oss-';

// Only real push services: a subscription's endpoint is a URL the server
// POSTs to.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/,
  /^push\.services\.mozilla\.com$/, /^(web\.)?push\.apple\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];

const log = (...a) => console.log(new Date().toISOString(), ...a);

// --- VAPID ----------------------------------------------------------------------
let vapidKey = null;
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  const pub = unb64u(VAPID_PUBLIC);
  if (pub.length !== 65 || unb64u(VAPID_PRIVATE).length !== 32) {
    log('PUSH_VAPID_PUBLIC/PRIVATE are not a P-256 key pair; push is off');
  } else {
    vapidKey = crypto.createPrivateKey({
      format: 'jwk',
      key: { kty: 'EC', crv: 'P-256', d: VAPID_PRIVATE, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    });
  }
} else {
  log('PUSH_VAPID_PUBLIC/PRIVATE not set; push is off');
}

const jwtCache = new Map(); // audience -> { token, exp }
function vapidHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  let c = jwtCache.get(aud);
  if (!c || c.exp - now < 3600) {
    const exp = now + 12 * 3600;
    const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64u(JSON.stringify({ aud, exp, sub: VAPID_SUBJECT || 'mailto:push@invalid' }));
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: vapidKey, dsaEncoding: 'ieee-p1363' });
    c = { token: `${head}.${claims}.${b64u(sig)}`, exp };
    jwtCache.set(aud, c);
  }
  return `vapid t=${c.token}, k=${VAPID_PUBLIC}`;
}

// --- Web Push encryption (RFC 8291, aes128gcm content coding RFC 8188) ------------
function encrypt(sub, plaintext) {
  const uaPublic = unb64u(sub.keys.p256dh);
  const authSecret = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const hkdf = (ikm, s, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
  const ikm = hkdf(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // One record: the payload, then the 0x02 "last record" delimiter.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// -> 'ok' | 'gone' (subscription no longer exists) | 'fail'
async function webPush(sub, payload, { ttl = 86400, urgency = 'normal' } = {}) {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        TTL: String(ttl), Urgency: urgency,
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
        Authorization: vapidHeader(sub.endpoint),
      },
      body: encrypt(sub, JSON.stringify(payload)),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'ok';
    if (res.status === 404 || res.status === 410) return 'gone';
    log('push service answered', res.status, new URL(sub.endpoint).host, (await res.text()).slice(0, 200));
    return 'fail';
  } catch (err) {
    log('push failed', new URL(sub.endpoint).host, err.message);
    return 'fail';
  }
}

// --- store ------------------------------------------------------------------------
// { devices: { <id>: {secret, uid, username, email, sub, created, lastOk} },
//   badges: { <uid>: {n, at} } }   badge = unread Chat mentions (from Mattermost)
let db = { devices: {}, badges: {} };
let writing = Promise.resolve();
async function loadDb() {
  try {
    const d = JSON.parse(await fs.readFile(DATA, 'utf8'));
    db = { devices: d.devices || {}, badges: d.badges || {} };
  } catch (err) {
    if (err.code !== 'ENOENT') log('could not read', DATA, err.message);
  }
}
function saveDb() {
  const snapshot = JSON.stringify(db);
  writing = writing.then(async () => {
    const tmp = `${DATA}.tmp`;
    await fs.writeFile(tmp, snapshot, { mode: 0o600 });
    await fs.rename(tmp, DATA);
  }).catch((err) => log('could not write', DATA, err.message));
  return writing;
}
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// --- HTTP helpers -------------------------------------------------------------------
function send(res, status, obj) {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}
async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch {
    throw Object.assign(new Error('bad json'), { status: 400 });
  }
}
const clean = (s, n = 80) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const fromLauncher = (req) => LAUNCHER_KEY && same(req.headers['x-launcher-key'] || '', LAUNCHER_KEY);
function identity(req) {
  const uid = clean(req.headers['x-authentik-uid'], 200);
  if (!uid) return null;
  return { uid, username: clean(req.headers['x-authentik-username'], 150), email: clean(req.headers['x-authentik-email'], 200).toLowerCase() };
}
function validSub(s) {
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1024) return null;
  let u;
  try { u = new URL(s.endpoint); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || !PUSH_HOSTS.some((re) => re.test(u.hostname))) return null;
  const p256dh = String(s.keys?.p256dh || ''); const auth = String(s.keys?.auth || '');
  if (unb64u(p256dh).length !== 65 || unb64u(auth).length !== 16) return null;
  return { endpoint: u.href, keys: { p256dh, auth } };
}

// --- launcher API (through Caddy) ------------------------------------------------------
async function subscribe(req, res) {
  if (!fromLauncher(req)) return send(res, 403, { error: 'forbidden' });
  const who = identity(req);
  if (!who) return send(res, 401, { error: 'signed_out' });
  if (!vapidKey) return send(res, 503, { error: 'push_off' });
  const sub = validSub((await readJson(req)).subscription);
  if (!sub) return send(res, 400, { error: 'bad_subscription' });
  // One device per browser subscription. The same browser signing in as
  // someone else takes the device over: it's theirs now.
  let id = Object.keys(db.devices).find((k) => db.devices[k].sub.endpoint === sub.endpoint);
  if (!id) {
    const mine = Object.entries(db.devices).filter(([, d]) => d.uid === who.uid)
      .sort((a, b) => (a[1].lastOk || a[1].created) - (b[1].lastOk || b[1].created));
    while (mine.length >= MAX_DEVICES_PER_USER) delete db.devices[mine.shift()[0]];
    id = crypto.randomBytes(16).toString('hex');
  }
  const secret = crypto.randomBytes(24).toString('base64url');
  const prev = db.devices[id];
  db.devices[id] = { ...who, sub, secret: sha(secret), created: prev?.created || Date.now(), lastOk: prev?.lastOk || 0 };
  await saveDb();
  log('device', prev ? 'renewed' : 'added', id.slice(0, 8), who.username);
  send(res, 200, { id, secret, deviceId: `${MM_PLATFORM}:${DEV_PREFIX}${id}` });
}

// No identity needed (the hub calls this from outside the sign-in gate when a
// workspace is removed): the device's secret is the proof.
async function forget(req, res) {
  if (!fromLauncher(req)) return send(res, 403, { error: 'forbidden' });
  let b;
  try { b = await readJson(req); } catch { b = {}; }
  const id = String(b.id || '');
  const d = db.devices[id];
  if (d && same(d.secret, sha(b.secret || ''))) {
    delete db.devices[id];
    await saveDb();
    log('device forgotten', id.slice(0, 8), d.username);
  }
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

function state(req, res) {
  if (!fromLauncher(req)) return send(res, 403, { error: 'forbidden' });
  const who = identity(req);
  if (!who) return send(res, 401, { error: 'signed_out' });
  // ?id=<device>: whether the launcher's device is still known (it registers
  // again if not, e.g. after the push service dropped it).
  const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
  const d = id ? db.devices[id] : null;
  send(res, 200, { push: Boolean(vapidKey), badge: db.badges[who.uid]?.n ?? null, device: Boolean(d && d.uid === who.uid) });
}

// Stores the person's unread Chat mentions as the launcher sees them in Chat.
async function setState(req, res) {
  if (!fromLauncher(req)) return send(res, 403, { error: 'forbidden' });
  const who = identity(req);
  if (!who) return send(res, 401, { error: 'signed_out' });
  const n = (await readJson(req)).badge;
  if (!Number.isInteger(n) || n < 0 || n > 9999) return send(res, 400, { error: 'bad_badge' });
  if (db.badges[who.uid]?.n !== n) {
    db.badges[who.uid] = { n, at: Date.now() };
    await saveDb();
  }
  send(res, 200, { badge: n });
}

// --- Help desk badge -------------------------------------------------------------------
// The launcher asks every minute while it's on screen. Each answer is kept
// 20 s per person, and Libredesk's agents (email -> id) 5 min, so a hub left
// open costs Libredesk two small queries a minute at most.
const hd = { agents: new Map(), agentsAt: 0, counts: new Map() };
const HD_COUNT_MS = 20_000;
const HD_AGENTS_MS = 5 * 60_000;
const HD_AGENTS_MISS_MS = 60_000;

async function hdGet(pathAndQuery) {
  const res = await fetch(HD_URL + pathAndQuery, {
    headers: { Authorization: `token ${HD_TOKEN}`, Accept: 'application/json', 'X-Forwarded-Proto': 'https' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`helpdesk ${res.status}`);
  return (await res.json()).data;
}

// Libredesk agent id for an Authentik email (provisioning makes them with the
// same email, lowercased). An unknown email reloads the list at most once a
// minute, so a new agent shows up without a restart.
async function hdAgentId(email) {
  const now = Date.now();
  const stale = now - hd.agentsAt > HD_AGENTS_MS;
  const missed = !hd.agents.has(email) && now - hd.agentsAt > HD_AGENTS_MISS_MS;
  if (stale || missed) {
    const list = await hdGet('/api/v1/agents/compact?type=agent&enabled=true');
    hd.agents = new Map((Array.isArray(list) ? list : [])
      .filter((a) => a && a.enabled !== false && a.email)
      .map((a) => [String(a.email).toLowerCase(), a.id]));
    hd.agentsAt = now;
  }
  return hd.agents.get(email) ?? null;
}

// Open tickets that are the person's to handle: assigned to them, or to
// nobody. Snoozed, resolved and closed ones don't count, so the number drops
// as soon as a ticket is dealt with or someone else takes it.
async function hdCount(email) {
  const id = await hdAgentId(email);
  if (!Number.isInteger(id)) return null;
  const filters = {
    logic: 'AND',
    rules: [
      { model: 'conversation_statuses', field: 'name', operator: 'equals', value: 'Open' },
      { logic: 'OR', rules: [
        { model: 'conversations', field: 'assigned_user_id', operator: 'equals', value: String(id) },
        { model: 'conversations', field: 'assigned_user_id', operator: 'not set' },
      ] },
    ],
  };
  const q = new URLSearchParams({ page: '1', page_size: '1', filters: JSON.stringify(filters) });
  const page = await hdGet(`/api/v1/conversations/all?${q}`);
  return Number.isInteger(page?.total) ? page.total : 0;
}

async function helpdeskState(req, res) {
  if (!fromLauncher(req)) return send(res, 403, { error: 'forbidden' });
  const who = identity(req);
  if (!who) return send(res, 401, { error: 'signed_out' });
  if (!HD_TOKEN || !who.email) return send(res, 200, { count: null });
  const hit = hd.counts.get(who.email);
  if (hit && Date.now() - hit.at < HD_COUNT_MS) return send(res, 200, { count: hit.n });
  let n = null;
  try {
    n = await hdCount(who.email);
  } catch (err) {
    log('helpdesk count failed:', err.message);
    // Keep showing the last count rather than dropping the badge.
    return send(res, 200, { count: hit ? hit.n : null });
  }
  hd.counts.set(who.email, { n, at: Date.now() });
  if (hd.counts.size > 500) hd.counts.delete(hd.counts.keys().next().value);
  send(res, 200, { count: n });
}

// --- Mattermost push protocol ---------------------------------------------------------
// Text: who and where, never what. Mattermost's own (generic) message is only
// read to tell a mention from other messages.
function chatText(p) {
  const sender = clean(p.sender_name, 60).replace(/^@/, '') || 'Someone';
  const dm = !p.team_id;
  const channel = clean(p.channel_name, 60);
  const group = dm && channel && !channel.startsWith('@');
  const title = dm ? (group ? `${sender} in ${channel}` : sender) : `${sender} in ${channel || 'a channel'}`;
  let what;
  if (p.root_id && p.is_crt_enabled) what = 'Replied in a thread';
  else if (/mentioned you|mentioned @/i.test(String(p.message || ''))) what = 'Mentioned you';
  else if (dm) what = group ? 'New group message' : 'Sent you a message';
  else what = 'New message';
  return { title, body: `${what} · ${WS_SHORT} Chat` };
}

// POSTs body to the mobile push proxy. -> its JSON answer, or null.
async function mobileProxy(route, body) {
  try {
    const r = await fetch(`${MOBILE_PUSH_URL}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    try { return JSON.parse(text); } catch {
      log('mobile push proxy answered', r.status, 'without JSON');
      return null;
    }
  } catch (err) {
    log('mobile push failed:', err.message);
    return null;
  }
}

async function mmPush(req, res) {
  const p = await readJson(req);
  const own = String(p.device_id || '').startsWith(DEV_PREFIX);
  if (!own && MOBILE_PUSH_URL) {
    const a = await mobileProxy('/api/v1/send_push', p);
    const status = ['OK', 'REMOVE', 'FAIL'].includes(a?.status) ? a.status : 'FAIL';
    if (status !== 'OK') log('mobile push', status, p.platform || '?', clean(a?.error, 200));
    return send(res, 200, status === 'FAIL' ? { status, error: clean(a?.error, 200) || 'mobile push' } : { status });
  }
  const id = own ? String(p.device_id).slice(DEV_PREFIX.length) : '';
  const d = db.devices[id];
  // Unknown device: tell Mattermost to drop it from the session.
  if (!d) return send(res, 200, { status: 'REMOVE' });
  if (p.badge !== undefined || p.type === 'clear' || p.type === 'update_badge') {
    db.badges[d.uid] = { n: Math.max(0, Number(p.badge) || 0), at: Date.now() };
    saveDb();
  }
  // Only new messages become notifications. "clear" and badge updates stay
  // here (the launcher reads the badge from /push/state).
  if (p.type !== 'message' || !vapidKey) return send(res, 200, { status: 'OK' });
  const { title, body } = chatText(p);
  const payload = {
    v: 1, ws: WS, kind: 'message', app: 'chat', title, body,
    tag: `${WS}:chat:${clean(p.channel_id, 40)}`,
    path: /^[a-z0-9]{26}$/.test(p.post_id || '') ? `/_redirect/pl/${p.post_id}` : '',
    badge: db.badges[d.uid]?.n,
  };
  const r = await webPush(d.sub, payload, { urgency: 'high' });
  if (r === 'gone') {
    delete db.devices[id];
    await saveDb();
    log('device gone', id.slice(0, 8), d.username);
    return send(res, 200, { status: 'REMOVE' });
  }
  if (r === 'ok') { d.lastOk = Date.now(); saveDb(); }
  send(res, 200, r === 'ok' ? { status: 'OK' } : { status: 'FAIL', error: 'push service' });
}

// --- other apps (n8n, webhooks) ---------------------------------------------------------
async function notifyApi(req, res) {
  const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!NOTIFY_KEY || !same(key, NOTIFY_KEY)) return send(res, 403, { error: 'forbidden' });
  if (!vapidKey) return send(res, 503, { error: 'push_off' });
  const b = await readJson(req);
  const to = new Set((Array.isArray(b.to) ? b.to : [b.to]).map((x) => clean(x, 200).toLowerCase()).filter(Boolean));
  const app = /^[a-z]{2,20}$/.test(b.app || '') ? b.app : '';
  const title = clean(b.title, 120);
  if (!to.size || !app || !title) return send(res, 400, { error: 'need to, app and title' });
  const p = String(b.path || '');
  const payload = {
    v: 1, ws: WS, kind: 'message', app, title, body: clean(b.body, 200),
    tag: `${WS}:${app}:${clean(b.tag, 60) || crypto.randomBytes(6).toString('hex')}`,
    path: p.startsWith('/') && !p.startsWith('//') ? p.slice(0, 500) : '',
  };
  let sent = 0;
  for (const [id, d] of Object.entries(db.devices)) {
    if (!to.has(d.email) && !to.has(d.username.toLowerCase())) continue;
    const r = await webPush(d.sub, payload, { urgency: 'high' });
    if (r === 'gone') delete db.devices[id];
    if (r === 'ok') { d.lastOk = Date.now(); sent++; }
  }
  await saveDb();
  send(res, 200, { sent });
}

// --- server -----------------------------------------------------------------------------
const routes = {
  'POST /api/v1/send_push': mmPush,
  'POST /api/v1/ack': async (req, res) => {
    const b = await readJson(req);
    if (MOBILE_PUSH_URL) await mobileProxy('/api/v1/ack', b);
    send(res, 200, { status: 'OK' });
  },
  'POST /push/subscribe': subscribe,
  'POST /push/forget': forget,
  'GET /push/state': state,
  'POST /push/state': setState,
  'GET /push/helpdesk': helpdeskState,
  'POST /notify': notifyApi,
  'GET /healthz': (req, res) => send(res, 200, { ok: true, push: Boolean(vapidKey) }),
};

await loadDb();
http.createServer(async (req, res) => {
  const route = routes[`${req.method} ${new URL(req.url, 'http://x').pathname}`];
  if (!route) return send(res, 404, { error: 'not_found' });
  try {
    await route(req, res);
  } catch (err) {
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'server_error' });
    if (!err.status) log('error', req.method, req.url, err.stack);
  }
}).listen(PORT, () => log(`notify for workspace ${WS || '?'} on :${PORT}${vapidKey ? '' : ' (push off)'}${MOBILE_PUSH_URL ? `, mobile push via ${new URL(MOBILE_PUSH_URL).host}` : ''}`));
