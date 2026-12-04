// Deal rooms: a small website per deal, at https://<ROOMS_HOST>.
// One process, no npm dependencies, on the stock Node image.
//
// Public, by the room's link: a browser enters with an email on the room's
// People list, and is remembered (a person's own link also opens it):
//   GET  /r/<token>                    the room, as last published
//   GET  /r/<token>/f/<file>           a file of it (PDF, MP4 or image)
//   GET  /r/<token>/f/<file>/view      a PDF opened inside the room
//   POST /r/<token>/e                  visits, sections read, files opened
//   GET  /a/<asset>                    the pages' CSS and scripts
// For the sales team (Caddy adds ROOMS_API_KEY after the Authentik gate;
// the assistant sends the same key with the person it acts for):
//   GET  /manage                       the room list (/ goes here)
//   GET  /manage/rooms/<id>            the room's page editor (Puck)
//   GET  /manage/rooms/<id>/preview    the draft as the customer would see it
//   GET  /manage/rooms/<id>/published  the version customers see now, for the heat map
//   /api/...                           rooms, templates, blocks, people, files,
//                                      publishing, versions, activity
//   GET  /healthz
// Who may manage rooms: workspace admins and people with the CRM in People.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { makeStore, ContentError, outcomeOf } from './lib/store.mjs';
import { schema, roomCss, findBlock, codeDocument, cleanPage, filesOn } from './lib/blocks.mjs';
import { aiEdit, AiError } from './lib/ai.mjs';
import { imageType, imageSize, linksIn, linkedImages, downloadImage, aiPicture, refsIn, swapRefs } from './lib/pictures.mjs';
import { ownHosts } from './lib/fetch-public.mjs';
import { EMBED_HOSTS } from './lib/embeds.mjs';
import { makeApps } from './lib/apps.mjs';
import { makeCrm, mdEscape, chatNoteBody } from './lib/crm.mjs';
import { makeChat, mmEscape, teamChat } from './lib/chat.mjs';
import { makeUploadLimits, receiveUpload } from './lib/uploads.mjs';
import * as msg from './lib/messages.mjs';
import { isPdf } from './lib/files.mjs';
import { makeTeam } from './lib/team.mjs';
import { makeAppearance } from './lib/appearance.mjs';
import { makeSignals } from './lib/signals.mjs';
import { makeDeal, clearStored } from './lib/deal.mjs';
import { makePayment } from './lib/payment.mjs';
import { makeLibrary } from './lib/library.mjs';
import { BUILT_IN, SUPPORT, pageFrom, supportWithHelpdesk } from './lib/templates.mjs';
import { makeMail } from './lib/mail.mjs';
import { makeTimers } from './lib/timers.mjs';
import { makePg } from './lib/pg.mjs';
import { makeBookingHours } from './lib/booking.mjs';
import { makeSupport, signedBy } from './lib/support.mjs';
import { originOf, checkTab, textHash } from './lib/ready.mjs';
import { stepKey } from './lib/blocks.mjs';
import { fill, firstNames, offerLine } from './lib/proposal.mjs';
import { roomPage, viewerPage, notFoundPage, noAccessPage, managePage, editorPage, closedPage, verifyPage, entryPage, openingPage, preparingPage } from './lib/render.mjs';

const env = process.env;
// The workspace's own hosts that linked files and images can come from.
const OWN_HOSTS = ownHosts(env);
const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(env.PORT || 8080);
const KEY = env.ROOMS_API_KEY || '';
const HOST = env.ROOMS_HOST || '';
const SELLER = env.COMPANY_NAME || 'Our team';
const MAX_PDF = Number(env.ROOMS_MAX_PDF_MB || 30) * 1024 * 1024;
const MAX_VIDEO = Number(env.ROOMS_MAX_VIDEO_MB || 300) * 1024 * 1024;
const MAX_IMAGE = 10 * 1024 * 1024;
const AI_KEY = env.ROOMS_ANTHROPIC_API_KEY || '';
const AI_MODEL = env.ROOMS_AI_MODEL || 'claude-opus-5-5';
const PICTURE_KEY = env.ROOMS_OPENAI_API_KEY || '';
const PICTURE_MODEL = env.ROOMS_OPENAI_IMAGE_MODEL || 'gpt-image-2';
const PICTURE_QUALITY = env.ROOMS_OPENAI_IMAGE_QUALITY || 'medium';
const PICTURES_PER_DAY = Number(env.ROOMS_AI_PICTURES_PER_DAY || 20);
const MANAGERS = ['admins', 'authentik Admins', 'app-crm', 'app-crm-admin'];
const ADMINS = ['admins', 'authentik Admins', 'app-crm-admin'];
const ASSETS = { 'tokens.css': 'text/css', 'room.css': 'text/css', 'room.js': 'text/javascript', 'room-app.js': 'text/javascript', 'theme.js': 'text/javascript', 'viewer.js': 'text/javascript', 'pdf.worker.mjs': 'text/javascript', 'emoji.json': 'application/json', 'brand.js': 'text/javascript', 'manage.css': 'text/css', 'manage.js': 'text/javascript', 'editor.css': 'text/css', 'editor.js': 'text/javascript' };

const log = (...a) => console.log(new Date().toISOString(), ...a);
const store = makeStore({ dir: env.DATA_DIR || '/data' });
const timers = makeTimers({ file: path.join(env.DATA_DIR || '/data', 'timers.json'), log });
const words = (v, d) => String(v === undefined ? d : v).split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
const apps = makeApps(env);
const crm = makeCrm(apps.crm, {
  stageOnPublish: env.ROOMS_CRM_STAGE_ON_PUBLISH ?? 'PROPOSAL',
  stageOnSign: env.ROOMS_CRM_STAGE_ON_SIGN ?? 'CUSTOMER',
  won: words(env.ROOMS_CRM_WON_STAGES, 'CUSTOMER'),
  lost: words(env.ROOMS_CRM_LOST_STAGES, 'LOST'),
  log,
});
const chat = String(env.ROOMS_CHAT || 'on').toLowerCase() === 'off' ? null : makeChat(apps.chat, { store, log, roomUrl: (r) => `https://${HOST}/manage/rooms/${r.id}` });
const chatOn = (r) => !!chat && r.chat_on !== false;
const CHAT_HOST = env.CHAT_HOST || '';
// Support questions to the help desk; its answers come back by webhook.
const helpdesk = makeSupport({ app: apps.helpdesk, store, log });

// Booking's schedules, through its read-only database role (setup-rooms.sh).
const booking = env.ROOMS_CALCOM_DB_PASSWORD ? makeBookingHours({ log, pg: makePg({ host: env.ROOMS_CALCOM_DB_HOST || 'postgres', user: env.ROOMS_CALCOM_DB_USER || 'rooms_calcom', password: env.ROOMS_CALCOM_DB_PASSWORD, database: env.ROOMS_CALCOM_DB_NAME || 'calcom' }) }) : null;
const team = makeTeam({ dir: env.DATA_DIR || '/data', timeZone: env.TIME_ZONE || 'UTC', setupFile: env.ROOMS_SALES_SETUP_FILE || '', booking });
const looks = makeAppearance({ dir: env.DATA_DIR || '/data' });
const signals = makeSignals({ crm, chat, team, store, log, ownerOf: (r) => alertTo(r), poolOf: (r) => poolFor(r), roomUrl: (r) => `https://${HOST}/manage/rooms/${r.id}`, cooldownMs: Number(env.ROOMS_SIGNAL_COOLDOWN_MIN || 240) * 60_000 });
const REPLY_MIN = Number(env.ROOMS_SIGNAL_REPLY_MIN || 5);
const library = makeLibrary({ dir: env.DATA_DIR || '/data' });
const EMAIL_GAP_MIN = Number(env.ROOMS_CHAT_EMAIL_GAP_MIN || 15);
const EMAIL_WAIT_MIN = Number(env.ROOMS_CHAT_EMAIL_WAIT_MIN || 2);
const ACCEPT_MIN = Number(env.ROOMS_SIGNAL_ACCEPT_MIN || 30);
const mail = makeMail(env, { log });
const deal = makeDeal({
  defaultTemplate: (r) => team.get(r.owner.email).sign_template,
  apps, crm, chat, signals, store, seller: SELLER, signHost: env.SIGN_HOST || `sign.${HOST.split('.').slice(1).join('.')}`, log,
  roomUrl: (r) => `${link(r.token)}?signed=1`, manageUrl: (r) => `https://${HOST}/manage/rooms/${r.id}`,
  personUrl: (p, r) => link(r.token), mail,
  onSigned: (r) => toOnboarding(store.get(r.id), 'signed'),
  paymentFor: (r) => (payOn(r) && r.payment.client_id ? r.payment.client_id : null),
  invoice: (id) => (payment ? payment.invoiceFor(id) : null),
});
// Customers pay from the room: the invoice made at signing, its Payment tab,
// and where its payment stands.
const PAYMENTS = String(env.ROOMS_PAYMENTS_CHANNEL ?? 'payments').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64);
const paymentsChannel = chat && PAYMENTS && PAYMENTS !== 'off' ? { name: PAYMENTS, display: 'Payments', purpose: 'Every deal room invoice and payment: made, paid, part paid, on its way, reversed or failed. Posted by Deal rooms.' } : null;
const payment = deal ? makePayment({
  inv: apps.invoice.call, store, chat, crm, helpdesk, tell: teamTell, log, invoiceHost: env.INVOICE_HOST || '',
  ledger: paymentsChannel ? (text, o) => chat.toShared(paymentsChannel, text, o) : null,
  roomUrl: (r) => manageUrl(r),
  onPaid: (r) => afterPaid(r),
}) : null;
const payOn = (r) => !!(payment && r && r.payment && r.payment.on);
// A signed deal whose invoice isn't paid yet: customers don't see the
// Onboarding and Support tabs until it is.
const awaitingPay = (r) => !!(r && r.deal && r.deal.status === 'signed' && r.deal.payment && !['paid', 'cancelled'].includes((r.deal.pay || {}).state));
// The taxes a room's prices show: the accepted deal's, else the client's
// while payment is on.
function taxFor(r) {
  if (r.deal && r.deal.payment && r.deal.status !== 'declined') return r.deal.payment.taxes || [];
  return payOn(r) && r.payment.tax_set ? r.payment.taxes || [] : null;
}
// A note for the team: the room's team channel and the CRM deal.
async function teamTell(r, text, title) {
  if (chat && teamChat(r)) await chat.post(r, mmEscape(text), { team: true }).catch((e) => log(`room ${r.id} team post: ${e.message}`));
  if (crm && r.crm_opportunity_id) await crm.note({ opportunity: r.crm_opportunity_id }, title, `${mdEscape(text)}\n\n_Deal rooms_`).catch((e) => log(`room ${r.id} CRM note: ${e.message}`));
}
// The currency of the room's first Price options block.
function roomCurrency(r) {
  let c = '';
  const walk = (list) => (list || []).forEach((b) => {
    if (c) return;
    if (b.type === 'options' && b.props && b.props.currency) { c = String(b.props.currency); return; }
    for (const x of Object.values(b.props || {})) if (Array.isArray(x) && x.length && x[0] && x[0].type) walk(x);
  });
  walk(r.page && r.page.content);
  return c;
}
// What stops a room with payment on from being published.
function paymentGaps(r) {
  if (!payOn(r) || r.kind === 'layout') return [];
  const gap = (reason) => [{ tab: 'payment', block: null, label: 'Room → Payment', reason, hard: true }];
  if (!r.payment.client_id) return gap('Pick the customer in Invoices.');
  if (!r.payment.tax_set) return gap('Put the customer in a tax group in Invoices: a group with its Default Tax Rate set (on with no rate for no tax).');
  return [];
}
// The room's client and tax, read again from Invoices.
async function refreshClient(r) {
  if (!payOn(r) || !r.payment.client_id) return r;
  try {
    const c = await payment.client(r.payment.client_id);
    store.edit(r.id, (x) => { if (x.payment && String(x.payment.client_id) === String(c.id)) x.payment = { ...x.payment, client_name: c.name, currency_id: c.currency_id, group: c.group, taxes: c.taxes, tax_set: c.tax_set }; });
  } catch (e) { log(`room ${r.id}: Invoices client: ${e.message}`); }
  return store.get(r.id);
}
// A template's name followed by "template", unless it already ends with it.
const templateName = (n) => (/\btemplate$/i.test(String(n).trim()) ? n : `${n} template`);
// `?tab=<tab>` from a request's own tab parameter, or nothing.
const tabQuery = (req) => { const t = new URL(req.url, 'http://x').searchParams.get('tab'); return ['onboarding', 'support', 'payment', 'proposal'].includes(t) ? `?tab=${t}` : ''; };
// Runs a side effect in another app; a failure is logged, never shown.
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const quietly = (what, fn) => Promise.resolve().then(fn).catch((e) => log(`${what}: ${e.message}`));
const manageUrl = (r) => `https://${HOST}/manage/rooms/${r.id}`;
const link = (tok) => `https://${HOST}/r/${tok}`;

// --- responses ---------------------------------------------------------------

const FRAMES = ["'self'", ...EMBED_HOSTS].join(' ');
const PAGE_CSP = `default-src 'self'; img-src 'self' data:; media-src 'self'; frame-src ${FRAMES}; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'`;
// The editor (staff only) also allows the inline styles Puck sets.
const EDITOR_CSP = `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src ${FRAMES}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'`;
// An HTML block's own page: anything may run, but in a sandbox with no
// origin, so it can't read the room, its cookies or the address it came from.
const CODE_CSP = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; default-src https: data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'";

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function html(res, status, body, csp = PAGE_CSP, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp,
    'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', ...extra,
  });
  res.end(body);
}

// An HTML block's page (its HTML, CSS and JavaScript), served on its own.
function serveCode(res, props) {
  const doc = codeDocument(props);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CODE_CSP,
    'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(doc);
}

// The address of a published HTML block: signed, so it can't be guessed,
// and without the customer's link in it.
const sign = (...parts) => crypto.createHmac('sha256', `${KEY}:code`).update(parts.join(':')).digest('hex').slice(0, 32);
const codeUrl = (room, version) => (bid) => `/x/${room}/${version}/${bid}/${sign(room, version, bid)}`;

function css(res, text) {
  res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
  res.end(text);
}

function readBody(req, limit = 512 * 1024, { binary = false } = {}) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function json(req) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw Object.assign(new ContentError('Send JSON (Content-Type: application/json).'), { status: 415 });
  try { return JSON.parse((await readBody(req)) || '{}'); } catch { throw new ContentError('Send JSON.'); }
}

// A change to the staff API from another site: refused. Browsers say where
// a request comes from; the assistant's server-side calls say nothing.
function crossSite(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return false;
  const origin = req.headers.origin;
  if (origin && origin !== `https://${HOST}`) return true;
  const site = String(req.headers['sec-fetch-site'] || '');
  return site !== '' && site !== 'same-origin' && site !== 'none';
}

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// --- files -------------------------------------------------------------------

// An image file's type from its first bytes.
function headType(fpath) {
  try {
    const fd = fs.openSync(fpath, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    return imageType(head);
  } catch { return ''; }
}

// Streams a stored file, with byte ranges (video seeking) and 304s for
// files the browser already has. `immutable`: the browser keeps the file
// for a year.
function serveFile(req, res, file, fpath, { download = false, immutable = false } = {}) {
  let st;
  try { st = fs.statSync(fpath); } catch { return send(res, 404, 'not found'); }
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const cache = immutable ? 'private, max-age=31536000, immutable' : 'private, max-age=300';
  const mime = file.kind === 'image' ? headType(fpath) || file.mime : '';
  const type = file.kind === 'video' ? 'video/mp4' : file.kind === 'image' ? mime : 'application/pdf';
  const ext = file.kind === 'video' ? 'mp4' : file.kind === 'image' ? mime.split('/')[1].replace('jpeg', 'jpg') : 'pdf';
  const name = `${String(file.title).replace(/[^\w .-]+/g, '').trim() || 'file'}.${ext}`;
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache,
    ETag: etag, 'Last-Modified': st.mtime.toUTCString(),
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${name}"`,
    'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  };
  const inm = req.headers['if-none-match'];
  const ims = Date.parse(req.headers['if-modified-since'] || '');
  if (inm ? inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag) : ims >= Math.floor(st.mtimeMs / 1000) * 1000) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cache, 'Last-Modified': headers['Last-Modified'] });
    return res.end();
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, st.size - 1);
    if (start > end) return send(res, 416, 'range not satisfiable', { 'Content-Range': `bytes */${st.size}` });
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(fpath, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return fs.createReadStream(fpath).pipe(res);
}

// A room's files, its images with their width and height in pixels (read
// once per file version).
const sizes = new Map();
function withSizes(roomId, files) {
  return (files || []).map((f) => {
    if (f.kind !== 'image') return f;
    const fpath = store.filePath(roomId, f.id);
    let key = '';
    try { key = `${fpath}:${fs.statSync(fpath).mtimeMs}`; } catch { return f; }
    if (!sizes.has(key)) {
      let dims = null;
      try {
        const fd = fs.openSync(fpath, 'r');
        const buf = Buffer.alloc(256 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        dims = imageSize(buf.subarray(0, n));
      } catch { /* unreadable: no size */ }
      sizes.set(key, dims);
    }
    const d = sizes.get(key);
    return d ? { ...f, ...d } : f;
  });
}

// Saves an upload as a new file of the room, after checking it is a PDF,
// an MP4 or an image.
async function upload(req, roomId, q, by) {
  const kind = ['video', 'image'].includes(q.get('kind')) ? q.get('kind') : 'pdf';
  const fid = store.newFileId();
  const { n, mime } = await receive(req, kind, store.filePath(roomId, fid));
  return store.addFile(roomId, { fid, kind, title: q.get('title'), purpose: q.get('purpose'), name: q.get('name'), size: n, mime, tab: q.get('tab') || undefined }, by);
}

// Writes a request's body to `dest` once it's checked as a `kind` file
// within its size limit; its size and (for images) type.
async function receive(req, kind, dest) {
  const limit = { pdf: MAX_PDF, video: MAX_VIDEO, image: MAX_IMAGE }[kind];
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > limit) throw Object.assign(new ContentError(`That file is too big (at most ${Math.round(limit / 1024 / 1024)} MB).`), { status: 413 });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let n = 0;
  let head = Buffer.alloc(0);
  let mime = '';
  try {
    await pipeline(req, async function* (src) {
      for await (const chunk of src) {
        n += chunk.length;
        if (n > limit) throw Object.assign(new ContentError(`That file is too big (at most ${Math.round(limit / 1024 / 1024)} MB).`), { status: 413 });
        if (head.length < 16) head = Buffer.concat([head, chunk]).subarray(0, 16);
        yield chunk;
      }
    }, fs.createWriteStream(tmp, { mode: 0o600 }));
    mime = kind === 'image' ? imageType(head) : '';
    const ok = kind === 'pdf' ? head.subarray(0, 5).toString('latin1') === '%PDF-' : kind === 'video' ? head.subarray(4, 8).toString('latin1') === 'ftyp' : !!mime;
    if (!ok) throw new ContentError({ pdf: 'That isn\'t a PDF. Documents must be PDF files.', video: 'That isn\'t an MP4 video.', image: 'That isn\'t a PNG, JPEG or WebP image.' }[kind]);
    if (!n) throw new ContentError('The file is empty.');
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { n, mime };
}

// AI pictures made today, for the daily limit.
const made = { day: '', n: 0 };
function picturesLeft() {
  const day = new Date().toISOString().slice(0, 10);
  if (made.day !== day) Object.assign(made, { day, n: 0 });
  return PICTURE_KEY ? Math.max(0, PICTURES_PER_DAY - made.n) : 0;
}

// Saves a picture as a new image file of the room; its file id.
function savePicture(roomId, { buffer, mime, name }, title, by) {
  const fid = store.newFileId();
  fs.mkdirSync(path.dirname(store.filePath(roomId, fid)), { recursive: true });
  fs.writeFileSync(store.filePath(roomId, fid), buffer, { mode: 0o600 });
  store.addFile(roomId, { fid, kind: 'image', title, name, size: buffer.length, mime }, by);
  return fid;
}

// Downloads the linked pages' images and makes the AI pictures the answer
// uses, saves them to the room, and puts their file ids in the page.
async function placePictures(roomId, page, { images, pictures, color }, by) {
  const refs = refsIn(page);
  const ids = {};
  const report = [];
  for (const ref of refs.filter((x) => x.startsWith('lib:'))) {
    const item = library.get(ref.slice(4));
    if (item && item.kind === 'logo') ids[ref] = libraryLogoToRoom(roomId, item, by);
  }
  const web = refs.filter((r) => r.startsWith('web:')).slice(0, 10);
  const ai = refs.filter((r) => r.startsWith('ai:')).slice(0, Math.min(4, picturesLeft()));
  made.n += ai.length;
  await Promise.all([
    ...web.map(async (ref) => {
      const img = images.find((x) => `web:${x.id}` === ref);
      if (!img) return;
      try {
        ids[ref] = savePicture(roomId, await downloadImage(img.url, { maxBytes: MAX_IMAGE, own: OWN_HOSTS }), img.alt || 'Image from the linked page', by);
        report.push({ source: 'web', url: img.url, ok: true });
      } catch (e) {
        report.push({ source: 'web', url: img.url, ok: false, why: e.message });
      }
    }),
    ...ai.map(async (ref) => {
      const p = pictures.find((x) => `ai:${x.id}` === ref);
      if (!p) return;
      try {
        const pic = await aiPicture({ key: PICTURE_KEY, model: PICTURE_MODEL, quality: PICTURE_QUALITY, prompt: p.prompt, shape: p.shape, color });
        ids[ref] = savePicture(roomId, pic, `AI picture: ${p.prompt}`.slice(0, 120), by);
        report.push({ source: 'ai', prompt: p.prompt, ok: true });
      } catch (e) {
        made.n -= 1;
        report.push({ source: 'ai', prompt: p.prompt, ok: false, why: e.message });
      }
    }),
  ]);
  return { page: swapRefs(page, ids), report };
}

// --- the proof library -------------------------------------------------------------

// /api/library[/logo | /<id>[/image]]
async function libraryApi(req, res, who, rest, q) {
  const m = req.method;
  if (!rest.length && m === 'GET') return send(res, 200, { ok: true, items: library.list() });
  if (!rest.length && m === 'POST') return send(res, 201, { ok: true, item: library.add(await json(req), who.email) });
  if (rest[0] === 'logo' && rest.length === 1 && m === 'POST') {
    const buffer = await readBody(req, 2 * 1024 * 1024, { binary: true });
    const mime = imageType(buffer.subarray(0, 16));
    if (!mime) throw new ContentError('A logo must be a PNG, JPEG or WebP image up to 2 MB.');
    return send(res, 201, { ok: true, item: library.add({ kind: 'logo', name: q.get('name') }, who.email, { buffer, mime }) });
  }
  const item = rest[0] ? library.get(rest[0]) : null;
  if (!item) return send(res, 404, { ok: false, message: 'There\'s no such library item.' });
  if (rest.length === 1 && m === 'DELETE') return send(res, 200, { ok: true, item: library.remove(item.id) });
  if (rest.length === 2 && rest[1] === 'image' && m === 'GET' && item.kind === 'logo') {
    return serveFile(req, res, { kind: 'image', mime: item.mime, title: item.name }, library.filePath(item.id), { immutable: true });
  }
  return send(res, 404, { ok: false, message: 'Not found.' });
}

// Copies a library logo into a room as one of its image files; its file id.
function libraryLogoToRoom(roomId, item, by) {
  return savePicture(roomId, { buffer: fs.readFileSync(library.filePath(item.id)), mime: item.mime, name: `${item.name}.${item.mime.split('/')[1]}` }, item.name, by);
}

// --- the seller's defaults ---------------------------------------------------------

// A new room takes its owner's contact details, booking page and welcome
// note, and their chat setting (with the people they always invite).
function applyDefaults(r, email, by) {
  const s = team.get(email);
  if (!s.saved) return;
  const { root, welcome } = team.pageProps(email);
  const page = JSON.parse(JSON.stringify(store.get(r.id).page));
  page.root = page.root || { props: {} };
  page.root.props = { ...page.root.props, ...root };
  const hero = page.content.find((b) => b.type === 'hero');
  if (welcome && hero) hero.props.intro = welcome;
  const vid = team.videoPath(email);
  if (s.intro_video && hero && !hero.props.video && fs.existsSync(vid)) {
    const fid = store.newFileId();
    fs.mkdirSync(path.dirname(store.filePath(r.id, fid)), { recursive: true });
    // A hard link: one copy on disk for every room with this video.
    try { fs.linkSync(vid, store.filePath(r.id, fid)); } catch { fs.copyFileSync(vid, store.filePath(r.id, fid)); }
    store.addFile(r.id, { fid, kind: 'video', title: 'Intro video', name: s.intro_video.name, size: s.intro_video.size }, by);
    hero.props.side = 'video';
    hero.props.video = fid;
  }
  store.update(r.id, { page }, by);
  store.edit(r.id, (x) => { x.chat_on = s.chat_on; x.onboarding_on = s.onboarding; });
  if (s.chat_on && chat) quietly('chat channels', () => chat.ensure(store.get(r.id), s.chat_invitees));
}

// --- the CRM ------------------------------------------------------------------

// Links a room to a deal: the deal's name and stage on the room, the room's
// link on the deal, a note on the deal's timeline, and (with people) a link
// for each of the deal's people with an email.
async function linkDeal(r, deal, by, { people = false } = {}) {
  store.edit(r.id, (x) => {
    x.crm_opportunity_id = deal.id;
    if (deal.company && deal.company.id) x.crm_company_id = deal.company.id;
    x.crm_deal = { name: deal.name, url: deal.url, stage: deal.stage, stage_at: store.now() };
    if (!x.company && deal.company && deal.company.name) x.company = deal.company.name;
  });
  await quietly('CRM link', () => crm.setRoomLink(deal.id, manageUrl(r)));
  quietly('CRM note', () => crm.note({ opportunity: deal.id }, 'Deal room linked', `[${mdEscape(r.title)}](${manageUrl(r)}) is this deal's room. Customers open its link with an email on its People list.\n\n_${mdEscape(by)}, from Deal rooms_`));
  return people ? addDealPeople(store.get(r.id), by, null) : [];
}

async function addDealPeople(r, by, only) {
  const have = new Set(r.people.filter((p) => !p.revoked_at).map((p) => p.email));
  const added = [];
  for (const p of await crm.dealPeople(r.crm_opportunity_id)) {
    if (have.has(p.email) || (only && !only.includes(p.email))) continue;
    store.addPerson(r.id, { name: p.name, email: p.email, crm_person_id: p.crm_person_id }, by);
    added.push(p.email);
  }
  return added;
}

// Every few minutes: a linked deal that's won makes its room an onboarding
// room; one that's lost closes it.
async function crmSweep() {
  if (!crm) return;
  for (const r of store.list()) {
    if (!r.crm_opportunity_id || r.status === 'archived') continue;
    let d;
    try { d = await crm.deal(r.crm_opportunity_id); } catch (e) { log(`CRM sweep ${r.id}: ${e.message}`); continue; }
    if (!d) continue;
    // Acts when the stage changes, so a room reopened by hand stays open.
    const moved = !r.crm_deal || r.crm_deal.stage !== d.stage;
    if (moved || !r.crm_deal.stage_at || r.crm_deal.name !== d.name) store.edit(r.id, (x) => { x.crm_deal = { ...(x.crm_deal || {}), name: d.name, url: d.url, stage: d.stage, stage_at: moved || !x.crm_deal || !x.crm_deal.stage_at ? store.now() : x.crm_deal.stage_at }; });
    if (!moved) continue;
    if (crm.won.includes(d.stage) && store.get(r.id).phase !== 'onboarding') await toOnboarding(store.get(r.id), 'crm');
    if (crm.lost.includes(d.stage)) closeRoom(store.get(r.id), 'crm', `the deal is ${d.stage.toLowerCase()} in the CRM`, 'lost');
  }
}
// Keeps the stage a room set on its deal, as the sweep's last seen stage.
function noteStage(r, stage) {
  store.edit(r.id, (x) => { x.crm_deal = { ...(x.crm_deal || {}), stage, stage_at: store.now() }; });
}

// Closes a room: its links show a "closed" page that still takes a message,
// its Chat channels are archived, and the deal gets a note.
function closeRoom(r, by, why, outcome = '') {
  if (r.status === 'archived') return;
  store.archive(r.id, by);
  if (outcome) store.edit(r.id, (x) => { x.outcome = outcome; x.outcome_at = store.now(); });
  log(`room ${r.id} closed: ${why}`);
  hooks.archived.forEach((f) => quietly('after archive', () => f(store.get(r.id))));
  if (crm && r.crm_opportunity_id) quietly('CRM note', () => crm.note({ opportunity: r.crm_opportunity_id }, 'Deal room closed', `[${mdEscape(r.title)}](${manageUrl(r)}) was closed because ${mdEscape(why)}. Its link shows a closed page that still lets the customer send a message.\n\n_Deal rooms_`));
}

async function reopenRoom(r, by) {
  if (!r || r.status !== 'archived') return;
  if (crm && r.crm_opportunity_id) {
    const d = await crm.deal(r.crm_opportunity_id).catch(() => null);
    if (d) noteStage(r, d.stage);
  }
  store.reopen(r.id, by);
  log(`room ${r.id} reopened by ${by}`);
  if (chat && r.chat) {
    await quietly('chat restore', () => chat.restore(store.get(r.id), { team: true }));
    await quietly('chat sync', () => chat.sync(store.get(r.id)));
  }
}

// A won deal's room becomes the customer's onboarding room: the proposal
// stays as signed, Onboarding and Support tabs are drafted for the team to
// check and publish, and its Chat channels move to "Customers".
const onboardingOn = (r) => (typeof r.onboarding_on === 'boolean' ? r.onboarding_on : team.get(r.owner.email).onboarding !== false);
const supportOn = (r) => (typeof r.support_on === 'boolean' ? r.support_on : team.get(r.owner.email).support_tab !== false);
const isWon = (r) => (r.deal && r.deal.status === 'signed') || !!(crm && r.crm_deal && crm.won.includes(r.crm_deal.stage)) || !!r.won_at;
// A person's name as customers see it: their Deal rooms defaults, else
// their email's name part.
const nameOf = (email) => team.get(email).name || String(email).split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const personOf = (email) => ({ email, name: nameOf(email) });

// Who a room's alerts go to: its onboarding lead once it's an onboarding
// room, else its owner.
const alertTo = (r) => (r.phase === 'onboarding' && r.onboarding_lead ? r.onboarding_lead : r.owner);
// The people who stand in when they're not working.
const poolFor = (r) => (r.phase === 'onboarding' && r.onboarding_lead && team.teams().onboarding.length ? team.teams().onboarding : null);

// The onboarding team member to lead a newly won room: whoever of them is
// working now, in turn, else the first; the owner when there's no team.
function pickLead(r) {
  const t = team.teams().onboarding;
  if (!t.length) return null;
  const on = team.onNow(t[0], new Date(), t);
  return personOf(on.reason === 'nobody on' ? t[0] : on.email);
}

// The contact on a tab: name, role, email and booking page from the
// person's defaults.
function contactRoot(p, role) {
  const { root } = team.pageProps(p.email);
  return { ...root, contact_name: root.contact_name || p.name, contact_email: p.email, contact_role: root.contact_role || role };
}

// A won deal's room gets the tabs that are on for it: Onboarding (with an
// onboarding lead) and Support, next to the signed proposal, and its Chat
// channels move to "Customers". With neither on, it closes read only. On an
// onboarding room it adds a tab that's on and missing. Customers see the
// published tabs at once, and a tab that wasn't published comes from its
// layout; the draft keeps any unpublished changes.
async function toOnboarding(r, why) {
  if (!r || r.status === 'archived') return;
  const wantO = onboardingOn(r);
  const wantS = supportOn(r);
  const first = r.phase !== 'onboarding';
  if (first) store.edit(r.id, (x) => { if (!x.won_at) x.won_at = store.now(); x.outcome = 'won'; x.outcome_at = x.outcome_at || store.now(); });
  if (first && !wantO && !wantS) {
    closeRoom(store.get(r.id), 'deal rooms', `the deal was won (${why}) and the room has no Onboarding or Support tab`, 'won');
    return;
  }
  const have = r.pages || {};
  const pages = {};
  const layoutTabs = new Set();
  let lead = r.onboarding_lead || null;
  if (wantO) lead = lead || pickLead(r) || r.owner;
  const helper = team.teams().support[0] ? personOf(team.teams().support[0]) : (lead || r.owner);
  for (const [k, want, person] of [['onboarding', wantO, lead], ['support', wantS, helper]]) {
    if (!want || have[k]) continue;
    const d = draftTab(r, k, person);
    pages[k] = d.page;
    if (d.layout) layoutTabs.add(k);
  }
  // Tabs drafted before the win: kept, with the lead or support person as
  // their contact; one that's switched off stays hidden.
  const drafted = first ? ['onboarding', 'support'].filter((k) => have[k]) : [];
  if (!Object.keys(pages).length && !drafted.length) return;
  // The tabs customers get: the published ones (a version from before tabs
  // were published has none: the room's are used), else the room's
  // unchanged draft, else the new copy from the layout.
  const last = r.version ? store.version(r.id, r.version) : null;
  const pub = last ? (last.pages !== undefined ? last.pages || {} : (first ? have : {})) : null;
  const live = pub ? structuredClone(pub) : null;
  const contact = (pg, k) => { pg.root = { props: { ...((pg.root || {}).props || {}), ...contactRoot(k === 'onboarding' ? (lead || r.owner) : helper, k === 'onboarding' ? 'Onboarding' : 'Support') } }; };
  if (live) {
    for (const k of ['onboarding', 'support']) {
      if (!live[k] && (pages[k] || drafted.includes(k))) live[k] = structuredClone(pages[k] || (!r.draft_changed ? have[k] : null) || draftTab(r, k, k === 'onboarding' ? (lead || r.owner) : helper).page);
      if (live[k] && (drafted.includes(k) || pages[k])) contact(live[k], k);
    }
  }
  if (lead) store.edit(r.id, (x) => { x.onboarding_lead = lead; });
  store.startOnboarding(r.id, pages, 'deal rooms');
  store.edit(r.id, (x) => {
    x.tab_origin = { ...(x.tab_origin || {}), ...Object.fromEntries(Object.keys(pages).filter((k) => !layoutTabs.has(k)).map((k) => [k, originOf(x.pages[k])])) };
    for (const k of drafted) contact(x.pages[k], k);
    const off = drafted.filter((k) => !(k === 'onboarding' ? wantO : wantS));
    if (off.length) x.tabs_hidden = [...new Set([...(x.tabs_hidden || []), ...off])];
  });
  const shownV = live ? store.showTabs(r.id, live, 'deal rooms') : null;
  // The tabs to announce: on the win every tab customers will see, later
  // only the one added.
  const shown = Object.keys(store.get(r.id).pages || {}).filter((k) => !(store.get(r.id).tabs_hidden || []).includes(k));
  if (first) for (const k of shown) if (!pages[k]) pages[k] = true;
  const names = Object.keys(pages).map((k) => (k === 'onboarding' ? 'Onboarding' : 'Support')).join(' and ');
  log(`room ${r.id}: ${names} added (${why})`);
  const now = store.get(r.id);
  if (chat && now.chat) {
    const people = [...(lead ? [lead.email] : []), ...(pages.onboarding ? team.teams().onboarding : []), ...(pages.support || first ? team.teams().support : [])];
    if (people.length) await quietly('chat members', () => chat.ensure(now, [...new Set(people)]));
    await quietly('chat sync', () => chat.sync(now));
    const mention = lead && pages.onboarding ? await chat.mention(lead.email).catch(() => '') : '';
    const many = Object.keys(pages).length > 1;
    quietly('onboarding post', () => chat.post(now, `${first ? `**${now.company || now.title} is a customer now.** ` : ''}${pages.onboarding ? `${mention || lead.name} leads onboarding. ` : ''}This room has ${first ? '' : 'a new '}${names} tab${many ? 's' : ''}${shownV ? (awaitingPay(now) ? ', and the customer sees them once the invoice is paid.' : ', and the customer sees them now.') : `, drafted from the templates: check ${many ? 'them' : 'it'} in the editor and publish when ready.`} ${manageUrl(now)}`, { team: true }));
  }
  if (crm && now.crm_opportunity_id) quietly('CRM note', () => crm.note({ opportunity: now.crm_opportunity_id }, first ? 'Deal room is now the customer\'s room' : `Deal room: ${names} tab added`, `[${mdEscape(now.title)}](${manageUrl(now)}) has ${names} for the customer (${shownV ? (awaitingPay(now) ? 'shown to them once the invoice is paid' : 'shown to them') : 'drafted, to publish'}).\n\n_Deal rooms_`));
  if (shownV && shownV.pages.onboarding && !now.onboarding_announced && !awaitingPay(now) && !(now.tabs_hidden || []).includes('onboarding')) quietly('onboarding emails', () => announceOnboarding(store.get(r.id), shownV));
}

// A tab's first page for a room: its template's layout, else the team's,
// when that has the page ({company} filled in), else the built-in one, with
// `person` as its contact. { page, layout }.
function draftTab(r, k, person) {
  const lay = store.layoutPage(r.id, k);
  let page;
  if (lay) page = withCompany(lay, r.company);
  else if (k === 'onboarding') page = pageFrom(BUILT_IN.find((t) => t.id === 'onboarding'), { owner: person, company: r.company });
  else {
    page = pageFrom(SUPPORT, { owner: person, company: r.company });
    if (helpdesk) supportWithHelpdesk(page);
  }
  page.root = { props: { ...((page.root && page.root.props) || {}), ...contactRoot(person, k === 'onboarding' ? 'Onboarding' : 'Support') } };
  return { page, layout: !!lay };
}

// A page with {company} in its text replaced by the customer's company.
const withCompany = (page, company) => JSON.parse(JSON.stringify(page).split('{company}').join(JSON.stringify(String(company || '')).slice(1, -1)));

// The team's layout, or template `tid`'s own, made the first time it's
// asked for: a template's from a copy of the team's layout, the team's from
// the built-in Onboarding and Support pages.
function teamLayout(who, tid = null) {
  const have = store.layout(tid);
  if (have) return have;
  if (tid && !store.template(tid)) throw new ContentError(`There's no template "${tid}".`);
  const owner = { email: who.email, name: who.name || who.email };
  const base = tid ? teamLayout(who) : null;
  let r;
  if (base) r = store.makeLayout(structuredClone(base.pages), owner, who.email, tid, base.id);
  else {
    const support = pageFrom(SUPPORT, { owner, company: '{company}' });
    if (helpdesk) supportWithHelpdesk(support);
    r = store.makeLayout({ onboarding: pageFrom(BUILT_IN.find((t) => t.id === 'onboarding'), { owner, company: '{company}' }), support }, owner, who.email);
  }
  log(`layout ${r.id}${tid ? ` for template ${tid}` : ''} made by ${who.email}`);
  return r;
}

// The team's layout and one per team template, made or not yet.
function layoutList() {
  const lay = (tid) => store.layout(tid);
  const own = store.templates().filter((t) => t.team);
  return [
    { template: null, name: 'Team layout', about: 'For rooms made from a template without its own layout.', room_id: (lay(null) || {}).id || null },
    ...own.map((t) => ({ template: t.id, name: t.name, about: `For rooms made from the ${templateName(t.name)}.`, room_id: (lay(t.id) || {}).id || null })),
  ];
}

// What isn't ready to share on a room's tabs that are on (see
// lib/ready.mjs); [] for the team's layout.
function notReady(r) {
  if (!r.pages || r.kind === 'layout') return [];
  const hidden = r.phase === 'onboarding' ? r.tabs_hidden || [] : ['onboarding', 'support'].filter((k) => !(k === 'onboarding' ? onboardingOn(r) : supportOn(r)));
  const out = [];
  for (const k of ['onboarding', 'support']) {
    if (!r.pages[k] || hidden.includes(k)) continue;
    const origin = (r.tab_origin || {})[k] || null;
    const owner = k === 'onboarding' ? (r.onboarding_lead || r.owner) : r.owner;
    const fresh = origin ? null : pageFrom(k === 'onboarding' ? BUILT_IN.find((t) => t.id === 'onboarding') : SUPPORT, { owner, company: r.company }).content;
    out.push(...checkTab(k, r.pages[k], { origin, fresh, kept: (r.tab_kept || {})[k] || {}, files: filesOn(r.files, k) }));
  }
  return out;
}

// What isn't ready on the published pages of tabs about to be shown.
function showGaps(r, tabs) {
  const v = r.version ? store.version(r.id, r.version) : null;
  if (!v || !v.pages) return [];
  return tabs.flatMap((k) => (v.pages[k] ? checkTab(k, v.pages[k], { origin: (r.tab_origin || {})[k] || null, kept: (r.tab_kept || {})[k] || {}, files: filesOn(v.files, k) }) : []));
}

// Once the invoice is paid: the Onboarding tab's welcome email, if the tab
// is published and showing and it hasn't gone yet.
async function afterPaid(r) {
  if (!r || r.phase !== 'onboarding' || r.onboarding_announced || (r.tabs_hidden || []).includes('onboarding') || !r.version) return;
  const v = store.version(r.id, r.version);
  if (v && v.phase === 'onboarding' && v.pages && v.pages.onboarding) await announceOnboarding(r, v);
}

// The first time the Onboarding tab is published: each customer with an
// email gets its welcome message and a link straight to the tab.
async function announceOnboarding(r, v) {
  store.edit(r.id, (x) => { x.onboarding_announced = store.now(); });
  if (!mail) return;
  const blocks = (v.pages.onboarding || {}).content || [];
  const hero = blocks.find((b) => b.type === 'hero');
  const first = blocks.find((b) => ['text', 'heading', 'rich_text'].includes(b.type));
  const heading = (hero && hero.props.headline) || (first && (first.props.title || first.props.text)) || `Welcome to ${SELLER}`;
  const message = (hero && hero.props.intro) || (first && first.props.body ? String(first.props.body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '') || 'Your onboarding plan, files and the team are all in one place.';
  const e = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const p of r.people.filter((x) => !x.revoked_at && x.email)) {
    const url = `${link(r.token)}?tab=onboarding`;
    await mail.send({ to: { name: p.name, email: p.email }, fromName: SELLER, subject: `Your onboarding with ${SELLER}`,
      text: `Hi ${p.name.split(/\s+/)[0]},\n\n${heading}\n\n${message}\n\nOpen it: ${url}`,
      html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px"><p>Hi ${e(p.name.split(/\s+/)[0])},</p><h2 style="font-size:20px;margin:16px 0 8px">${e(heading)}</h2><p style="white-space:pre-wrap">${e(message)}</p><p><a href="${e(url)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#18181b;color:#fff;text-decoration:none;font-weight:600">Open your onboarding</a></p></div>` }).catch((err) => log(`onboarding email: ${err.message}`));
  }
}

// Other parts add what happens after a room is archived.
const hooks = { archived: [], opened: [] };

// The day's conversation as one note on the deal, updated as messages come.
async function chatNote(r) {
  if (!crm || !r.crm_opportunity_id || !chat) return;
  const day = store.now().slice(0, 10);
  const body = chatNoteBody(chat.history(r, 500).filter((e) => e.at.slice(0, 10) === day), { title: r.title, url: manageUrl(r) });
  if (!body) return;
  const c = r.chat || {};
  if (c.note_day === day && c.note_id) {
    try { await crm.updateNote(c.note_id, body); return; } catch { /* the note was deleted: make a new one */ }
  }
  const n = await crm.note({ opportunity: r.crm_opportunity_id }, `Deal room chat, ${day}`, body);
  store.edit(r.id, (x) => { x.chat = { ...(x.chat || {}), note_day: day, note_id: n.id }; });
}
// One chat note update at a time per room, so two quick messages don't make two notes.
const noteChain = new Map();
const queueChatNote = (r) => {
  const next = (noteChain.get(r.id) || Promise.resolve()).then(() => chatNote(store.get(r.id))).catch((e) => log(`chat note: ${e.message}`));
  noteChain.set(r.id, next);
  return next;
};
if (chat) {
  chat.on('customer', queueChatNote);
  chat.on('team', queueChatNote);
}

// Where "Book a call" goes: the booking page of whoever is working now (the
// owner, or the onboarding lead, first), else theirs, else the one in the
// page settings.
function bookingFor(room, v) {
  const who = alertTo(room);
  const on = team.onNow(who.email, new Date(), poolFor(room));
  if (on.booking_url) return { url: on.booking_url, email: on.email, reason: on.reason };
  const own = team.get(who.email);
  if (own.booking_url) return { url: own.booking_url, email: own.email, reason: 'owner' };
  const root = (v.page.root && v.page.root.props) || {};
  return root.booking_url ? { url: root.booking_url, email: who.email, reason: 'page' } : null;
}

// A customer in the room now: a "call now" task for whoever is on.
hooks.opened.push(async (r, p, { first }) => {
  await signals.fire(r, 'open', { person: p, title: `${p.name} is in the deal room now`, body: `${p.name}${p.email ? ` (${p.email})` : ''} just opened "${r.title}"${first ? ' for the first time' : ''}. A good moment to call.` });
});

// A customer's question nobody answers within REPLY_MIN minutes, while
// nobody in the room's channel is online: a reply task for whoever is on.
if (chat) {
  chat.on('customer', (r, p, msg) => {
    quietly('question timer', () => timers.set(`question:${r.id}:${p.id}`, 'question', Date.now() + REPLY_MIN * 60_000, { room: r.id, person: p.id, at: msg.at, text: msg.text.slice(0, 300), context: msg.context || '' }));
  });
  timers.on('question', async (d) => {
    const now = store.get(d.room);
    const p = now && now.people.find((x) => x.id === d.person);
    if (!p || now.status !== 'live' || chat.lastTeamReply(now) > d.at) return;
    if (await chat.anyoneOn(now)) return;
    await signals.fire(now, 'question', { person: p, title: `Reply to ${p.name} in the deal room chat`, body: `${p.name} asked: "${d.text}"${d.context ? ` (about ${d.context})` : ''}. Nobody has answered yet; reply in the room's Chat channel.` });
  });
}

// A file a customer sends from the room: a PDF or image up to 20 MB, kept
// with the room, and the team told in the room's chat.
// A file a customer sends from the room's chat (lib/uploads.mjs): any kind
// but programs and pages that run code, up to ROOMS_CHAT_FILE_MB (100).
const CHAT_FILE_MAX = Number(env.ROOMS_CHAT_FILE_MB || 100) * 1024 * 1024;
// At most ROOMS_CHAT_FILES_MB_DAY (500) a day per room, two uploads at once
// per room and six across the service.
const CHAT_FILES_DAY = Number(env.ROOMS_CHAT_FILES_MB_DAY || 500) * 1024 * 1024;
const uploads = makeUploadLimits({ perRoom: 2, total: 6, dayBytes: CHAT_FILES_DAY });
const customerUpload = (req, room, person, name, guest) => receiveUpload(req, room, person, name, guest, { store, chat, limits: uploads, fileMax: CHAT_FILE_MAX });

// --- who's in the room: a browser remembered as someone on People -------------

// A browser is remembered per room by its rr_<room id> cookie, which names
// one of a person's devices: { id, at, entered_at, verified_at, last_at,
// visits, browser, kind, place, ip, tz }. A device without entered_at waits
// for the emailed code.
const ACTIVE_DAYS = Number(env.ROOMS_ACTIVE_BROWSER_DAYS || 30);
const ACCEPT_CODE_MIN = Number(env.ROOMS_ACCEPT_CODE_MIN || 60);
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().replace(/^::ffff:/, '');
const cookieOf = (req, name) => { const m = new RegExp(`(?:^|;\\s*)${name}=([a-f0-9]{16})(?:;|$)`).exec(String(req.headers.cookie || '')); return m ? m[1] : ''; };
const roomCookie = (room, id, age = 31536000) => `rr_${room.id}=${id}; Path=/r/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
const newId = () => crypto.randomBytes(8).toString('hex');

// "Chrome on macOS" and the like, from the user agent.
function browserName(ua) {
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} on ${os}` : b;
}

// Where a visit came from, roughly: the city of the browser's time zone,
// the country the proxy reports, and the address with its last part hidden.
function placeOf(req, tz) {
  const city = /^[A-Za-z]+\/[A-Za-z_/-]+$/.test(String(tz || '')) ? String(tz).split('/').pop().replace(/_/g, ' ') : '';
  const cc = String(req.headers['cf-ipcountry'] || '');
  const country = /^[A-Z]{2}$/.test(cc) && cc !== 'XX' && cc !== 'T1' ? cc : '';
  const ip = ipOf(req);
  const hidden = /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip.replace(/\.\d+$/, '.x') : ip.includes(':') ? `${ip.split(':').slice(0, 3).join(':')}::` : '';
  return { place: [city, country].filter(Boolean).join(', '), ip: hidden };
}

const editDev = (room, person, id, fn) => store.edit(room.id, (x) => { const d = ((x.people.find((y) => y.id === person.id) || {}).devices || []).find((y) => y.id === id); if (d) fn(d); });

// This browser's person and device in the room (not removed), or null.
function browserOf(req, room) {
  const id = cookieOf(req, `rr_${room.id}`);
  if (id) {
    for (const p of room.people) {
      if (p.revoked_at) continue;
      const d = (p.devices || []).find((x) => x.id === id);
      if (d) return { person: p, dev: d };
    }
  }
  // A browser remembered on a person's own link (its rd_<person> cookie).
  for (const p of room.people) {
    if (p.revoked_at) continue;
    const old = cookieOf(req, `rd_${p.id}`);
    const d = old && (p.devices || []).find((x) => x.id === old && (x.entered_at || x.verified_at || x.self));
    if (d) {
      editDev(room, p, d.id, (x) => { x.entered_at = x.entered_at || store.now(); });
      return { person: p, dev: d, cookie: roomCookie(room, d.id) };
    }
  }
  return null;
}

// This browser enters as someone on People. When another browser of theirs
// was used in the last ACTIVE_DAYS days, it waits for the emailed code.
// { id, needCode, cookie }.
function enterAs(req, room, person, { reuse = '', tz = '' } = {}) {
  const now = store.now();
  const since = Date.now() - ACTIVE_DAYS * 86_400_000;
  const others = (person.devices || []).filter((d) => d.id !== reuse && d.entered_at && Date.parse(d.last_at || d.entered_at) > since);
  const needCode = !!mail && !!person.email && others.length > 0;
  const id = reuse || newId();
  const ua = String(req.headers['user-agent'] || '');
  store.edit(room.id, (x) => {
    const q = x.people.find((y) => y.id === person.id);
    const list = (q.devices || []).filter((d) => d.entered_at || d.verified_at || d.id === id || Date.parse(d.at) > Date.now() - 86_400_000);
    let d = list.find((y) => y.id === id);
    if (!d) { d = { id, at: now, self: true, name: '', email: '' }; list.push(d); }
    Object.assign(d, { browser: browserName(ua), kind: device(ua), ...placeOf(req, tz || d.tz), ...(tz ? { tz: String(tz).slice(0, 60) } : {}), self: true });
    if (!needCode && !d.entered_at) d.entered_at = now;
    const kept = (y) => y.entered_at || y.verified_at;
    q.devices = [...list.filter(kept).slice(-20), ...list.filter((y) => !kept(y)).slice(-5)];
  });
  return { id, needCode, cookie: roomCookie(room, id) };
}

// A visit: when and from where, on the browser's record and in visits.jsonl.
function noteVisit(req, room, person, dev, tz) {
  const ua = String(req.headers['user-agent'] || '');
  const where = placeOf(req, tz || dev.tz);
  editDev(room, person, dev.id, (d) => { d.last_at = store.now(); d.visits = (d.visits || 0) + 1; d.browser = browserName(ua); d.kind = device(ua); Object.assign(d, where); if (tz) d.tz = String(tz).slice(0, 60); });
  store.appendLog(room.id, 'visits', { person: person.id, device: dev.id, browser: browserName(ua), ...where });
}

// Besides version notes: team replies in the chat and files added since
// this person last looked (nothing on a first visit).
function sinceLastVisit(room, person, v) {
  if (!person.last_seen_at) return [];
  const out = [];
  const replies = chatOn(room) ? chat.history(room, 500).filter((e) => e.from === 'team' && e.at > person.last_seen_at).length : 0;
  if (replies) out.push(`${replies} new ${replies === 1 ? 'reply' : 'replies'} in the chat`);
  const seen = person.seen_version ? store.version(room.id, person.seen_version) : null;
  if (seen) {
    const had = new Set(seen.files.map((f) => f.id));
    const added = v.files.filter((f) => f.kind === 'pdf' && !had.has(f.id)).map((f) => f.title);
    if (added.length) out.push(`New: ${added.slice(0, 3).join(', ')}${added.length > 3 ? ` and ${added.length - 3} more` : ''}`);
  }
  return out;
}

// The plan steps on a page: { key, title, side, owner, done } from every Joint plan block.
function planSteps(page) {
  const out = [];
  const walk = (list) => (list || []).forEach((b) => {
    if (b.type === 'plan') for (const x of b.props.steps || []) out.push({ key: stepKey(x.title), title: x.title, side: x.side || 'us', owner: x.owner || '', done: !!x.done });
    for (const v of Object.values(b.props || {})) if (Array.isArray(v) && v.length && v[0] && v[0].type) walk(v);
  });
  walk(page.content);
  return out;
}

// A customer ticks a plan step or adds one of their own.
function planChange(room, person, v, d) {
  const steps = [];
  const walk = (list) => (list || []).forEach((b) => { if (b.type === 'plan') for (const x of b.props.steps || []) steps.push(stepKey(x.title)); });
  walk(v.page.content);
  const st = room.plan_state || { done: {}, added: [] };
  const known = new Set([...steps, ...(st.added || []).map((a) => a.id)]);
  let what = '';
  if (d.add && String(d.add.title || '').trim()) {
    if ((st.added || []).length >= 30) return null;
    const a = { id: 'c' + Date.now().toString(36), title: String(d.add.title).trim().slice(0, 140), side: 'you', owner: person.name, by: person.name, due: /^\d{4}-\d{2}-\d{2}$/.test(d.add.due || '') ? d.add.due : '', at: store.now() };
    store.edit(room.id, (x) => { x.plan_state = { done: {}, added: [], ...(x.plan_state || {}) }; x.plan_state.added = [...(x.plan_state.added || []), a]; });
    what = `added "${a.title}"`;
  } else if (d.step && known.has(String(d.step))) {
    const key = String(d.step);
    store.edit(room.id, (x) => {
      x.plan_state = { done: {}, added: [], ...(x.plan_state || {}) };
      if (d.done) x.plan_state.done = { ...x.plan_state.done, [key]: { by: person.name, at: store.now() } };
      else { const { [key]: _, ...rest } = x.plan_state.done; x.plan_state.done = rest; }
    });
    what = `${d.done ? 'ticked off' : 'unticked'} a step`;
  } else return null;
  store.appendLog(room.id, 'plan', { person: person.id, change: what });
  if (chat && teamChat(room)) quietly('plan post', () => chat.post(room, msg.planPost(person.name, what), { team: true }));
  return true;
}

// Team replies by email for people who've written in the chat and aren't in
// the room: one email after EMAIL_WAIT_MIN with every reply since they last
// looked, then at most one every EMAIL_GAP_MIN. Coming back cancels it.
timers.on('reply-email', (d) => sendReplyEmail(d.room, d.person));
function queueReplyEmails(r) {
  if (!mail || !chat) return;
  const writers = new Set(chat.history(r, 500).filter((e) => e.from === 'customer' && e.person).map((e) => e.person));
  for (const p of r.people) {
    if (p.revoked_at || !p.email || !writers.has(p.id) || chat.watching(r.id, p.id)) continue;
    const key = `${r.id}:${p.id}`;
    try {
      if (timers.has(`email:${key}`)) continue;
      const last = p.chat_emailed_at ? Date.parse(p.chat_emailed_at) : 0;
      const at = Math.max(Date.now() + EMAIL_WAIT_MIN * 60_000, last + EMAIL_GAP_MIN * 60_000);
      timers.set(`email:${key}`, 'reply-email', at, { room: r.id, person: p.id });
    } catch (e) { log(`reply email timer ${key}: ${e.message}`); }
  }
}
async function sendReplyEmail(roomId, personId) {
  const r = store.get(roomId);
  const p = r && r.people.find((x) => x.id === personId && !x.revoked_at);
  if (!p || !['live', 'archived'].includes(r.status) || !chatOn(r) || chat.watching(r.id, p.id)) return;
  const since = [p.last_seen_at, p.chat_emailed_at].filter(Boolean).sort().pop() || '';
  const replies = chat.history(r, 500).filter((e) => e.from === 'team' && e.at > since);
  if (!replies.length) return;
  const url = `${link(r.token)}#chat`;
  const first = p.name.split(/\s+/)[0];
  const subject = `${replies.length === 1 ? 'A reply' : `${replies.length} replies`} from ${SELLER} about ${r.title}`;
  const text = `Hi ${first},\n\n${replies.map((e) => `${e.name}: ${e.text}`).join('\n\n')}\n\nOpen the room to answer: ${url}\n\nReplies to this email aren't read; write in the room.`;
  const esc2 = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px">
<p>Hi ${esc2(first)},</p>
${replies.map((e) => `<div style="margin:0 0 12px;padding:12px 14px;border:1px solid #e4e4e7;border-radius:12px"><div style="font-size:13px;color:#71717a">${esc2(e.name)}</div><div style="white-space:pre-wrap">${esc2(e.text)}</div></div>`).join('')}
<p><a href="${esc2(url)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#18181b;color:#fff;text-decoration:none;font-weight:600">Open the room to answer</a></p>
<p style="font-size:12px;color:#71717a">Replies to this email aren't read; write in the room. ${esc2(SELLER)} · ${esc2(r.title)}</p></div>`;
  await mail.send({ to: { name: p.name, email: p.email }, subject, text, html, fromName: SELLER });
  store.edit(r.id, (x) => { const q = x.people.find((y) => y.id === p.id); if (q) q.chat_emailed_at = store.now(); });
  store.appendLog(r.id, 'chat-email', { person: p.id, replies: replies.length });
}
if (chat) chat.on('team', (r) => queueReplyEmails(r));

// Archived rooms archive their chat channels too.
hooks.archived.push(async (r) => { if (chat) await chat.archive(r); });

// A customer wrote in a closed room: the owner is mentioned in its channel
// (just brought back), gets a CRM task and an email.
async function lateNote(room, person, text = '') {
  if (chat && room.chat && room.chat.channel_id) {
    const who = await chat.mention(alertTo(room).email).catch(() => '');
    await chat.post(store.get(room.id), msg.latePost(who, person.name, manageUrl(room))).catch((e) => log(`late note ${room.id}: ${e.message}`));
  }
  if (crm && room.crm_opportunity_id) quietly('late task', () => crm.task({ opportunity: room.crm_opportunity_id, person: person.crm_person_id }, { title: `Reply to ${person.name}: they wrote after the room closed`, body: msg.lateTask(text, manageUrl(room)), email: alertTo(room).email, due: new Date().toISOString() }));
  if (mail) quietly('late email', () => mail.send({ to: { name: alertTo(room).name, email: alertTo(room).email }, subject: `${person.name} wrote about ${room.title} (closed)`, text: `${person.name} wrote after the room closed${text ? `:\n\n${text}` : '.'}\n\nReply in the room's Chat channel, or reopen the room with /room reopen there or on its page: ${manageUrl(room)}` }));
}

// A closed room's link: a page that says so and still takes a message for
// the team, which reopens the room's channel and gives the owner a task.
async function closedRoom(req, res, tok, { room, person }, rest) {
  const v = store.version(room.id, room.version);
  if (rest.length === 0 && req.method === 'GET') {
    const root = (v && v.page.root && v.page.root.props) || {};
    return html(res, 200, closedPage({ title: room.title, seller: SELLER, company: room.company, you: person.name, contact: { name: root.contact_name || room.owner.name, email: root.contact_email || room.owner.email }, canWrite: true }));
  }
  if (rest.length === 1 && rest[0] === 'late' && req.method === 'POST') {
    if (!allowed(`late:${tok}`, 5)) return send(res, 429, { ok: false, message: 'Try again in a minute.' });
    let d;
    try { d = JSON.parse(await readBody(req, 16 * 1024)); } catch { return send(res, 400, { ok: false }); }
    const text = String(d.text || '').trim().slice(0, 4000);
    if (!text) return send(res, 400, { ok: false, message: 'Write a message first.' });
    if (chat && room.chat && room.chat.channel_id) {
      try {
        await chat.fromCustomer(room, person, text, 'Sent after the room closed');
      } catch (e) { log(`late message ${room.id}: ${e.message}`); }
    } else store.appendLog(room.id, 'chat', { id: `late${Date.now().toString(36)}`, from: 'customer', person: person.id, name: person.name, text, context: 'Sent after the room closed' });
    await lateNote(store.get(room.id), person, text);
    log(`room ${room.id}: late message from ${person.id}`);
    return send(res, 200, { ok: true });
  }
  return html(res, 404, notFoundPage());
}

// /room in a deal room's Chat channel: won, lost, close or reopen.
async function chatCommand(req, res) {
  const body = new URLSearchParams(await readBody(req, 16 * 1024));
  const reply = (text) => send(res, 200, { response_type: 'ephemeral', text });
  if (!env.ROOMS_CHAT_COMMAND_TOKEN || !same(String(body.get('token') || ''), env.ROOMS_CHAT_COMMAND_TOKEN)) return send(res, 403, { ok: false });
  const r = store.byChannel(String(body.get('channel_id') || ''));
  const what = String(body.get('text') || '').trim().toLowerCase().split(/\s+/)[0] || 'help';
  if (!r) return reply('Use /room in a deal room\'s channel.');
  const by = String(body.get('user_name') || 'someone');
  // The outcome goes to the team channel; the person who typed it sees it too.
  const done = async (text) => {
    if (chat) await quietly('command post', () => chat.post(store.get(r.id), text, { team: true }));
    return reply(text);
  };
  const HELP = '`/room won`: the deal is won; the room becomes the customer\'s onboarding room.\n`/room lost`: the deal is lost; the room closes and its channels are archived.\n`/room close`: close the room without changing the deal.\n`/room reopen`: open a closed room again (here after the customer writes, or with Reopen on the room\'s page).';
  if (what === 'won') {
    if (r.status === 'archived') return reply('This room is closed. `/room reopen` opens it again; then `/room won`.');
    if (crm && r.crm_opportunity_id && crm.won[0] && await crm.setStage(r.crm_opportunity_id, crm.won[0]).catch(() => false)) noteStage(r, crm.won[0]);
    setTimeout(() => quietly('to onboarding', () => toOnboarding(store.get(r.id), `/room won by ${by}`)), 500);
    const tabs = [onboardingOn(r) ? 'Onboarding' : '', supportOn(r) ? 'Support' : ''].filter(Boolean);
    return done(`**Won**, marked by @${by}.${tabs.length ? ` This room becomes ${r.company || 'the customer'}'s room with ${tabs.join(' and ')} tab${tabs.length > 1 ? 's' : ''}: check ${tabs.length > 1 ? 'them' : 'it'}, then publish. ${manageUrl(r)}` : ' The room closes, read only, and these channels are archived.'}`);
  }
  if (what === 'lost' || what === 'close') {
    if (r.status === 'archived') return reply('This room is already closed. `/room reopen` opens it again.');
    let note = '';
    if (what === 'lost' && crm && r.crm_opportunity_id) {
      const ok = await crm.setStage(r.crm_opportunity_id, crm.lost[0]).catch(() => false);
      if (ok) noteStage(r, crm.lost[0]);
      if (!ok) note = ` (the CRM has no ${crm.lost[0] || 'lost'} stage: set the deal yourself)`;
    }
    setTimeout(() => closeRoom(store.get(r.id), by, what === 'lost' ? `the deal was marked lost by ${by} in Chat` : `${by} closed it in Chat`, what === 'lost' ? 'lost' : ''), 1500);
    return done(`**${what === 'lost' ? 'Lost' : 'Closed'}**, by @${by}${note}. The room closes and these channels are archived. If ${r.company || 'the customer'} writes later, the channel comes back with their message.`);
  }
  if (what === 'reopen') {
    if (r.status !== 'archived') return reply('This room is open.');
    await reopenRoom(r, by);
    return done(`**Reopened** by @${by}. The room link works again.`);
  }
  return reply(HELP);
}

// The first time someone opens the room, a note on the deal.
hooks.opened.push(async (r, p, { first }) => {
  if (!first || !crm || !r.crm_opportunity_id) return;
  await crm.note({ opportunity: r.crm_opportunity_id, person: p.crm_person_id }, `${p.name} opened the deal room`, msg.firstOpenNote(p.name, p.email, r.title, manageUrl(r)));
});

// --- the customer's side -------------------------------------------------------

const hits = new Map();
// Whether a signed room's copy is in the room, fetching it from Sign once if
// not (at most twice a minute per link).
async function signedCopyReady(room, key) {
  const file = store.dealPath(room.id, 'signed.pdf');
  if (isPdf(file)) return true;
  if (!deal || !room.deal || room.deal.status !== 'signed' || !allowed(key, 2)) return false;
  await deal.signedCopy(store.get(room.id), { timeout: 20000 });
  return isPdf(file);
}

function allowed(key, perMinute) {
  const t = Date.now();
  const b = hits.get(key) || { n: 0, since: t };
  if (t - b.since > 60_000) { b.n = 0; b.since = t; }
  b.n += 1;
  hits.set(key, b);
  if (hits.size > 5000) for (const [k, v] of hits) if (t - v.since > 60_000) hits.delete(k);
  return b.n <= perMinute;
}

const device = (ua) => (/iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'phone' : 'computer');
const customers = (r) => r.people.filter((p) => !p.revoked_at).map((p) => ({ name: p.name }));
const versionFile = (v, fid) => v.files.find((f) => f.id === fid) || null;

// Whether a published room can be signed: its Price options block names a
// Sign template, or its owner has a default one.
function signReady(room, v) {
  if (team.get(room.owner.email).sign_template) return true;
  let found = false;
  const walk = (blocks) => { for (const b of blocks || []) { if (b.type === 'options' && b.props && b.props.sign_template) found = true; for (const k of Object.keys(b.props || {})) if (Array.isArray(b.props[k]) && b.props[k].some((x) => x && x.type)) walk(b.props[k]); } };
  walk(v.page.content);
  return found;
}

// --- the emailed code: a second browser, and Accept and sign ------------------------

const CODE_MIN = 10;
const codeHash = (code, devId) => crypto.createHash('sha256').update(`${devId}:${code}`).digest('hex');
const masked = (email) => String(email).replace(/^(.)[^@]*(@.*)$/, '$1•••$2');
// Whether this browser passed the code in the last ACCEPT_CODE_MIN minutes.
const recentlyChecked = (dev) => !!dev.verified_at && Date.parse(dev.verified_at) > Date.now() - ACCEPT_CODE_MIN * 60_000;

// Emails a 6-digit code for this browser to the person: why is 'open' (a
// second browser) or 'accept' (before signing).
async function sendCode(res, room, person, dev, why) {
  if (!mail || !person.email) return send(res, 400, { ok: false, message: 'There\'s no email to send a code to. Ask the team.' });
  const hourAgo = Date.now() - 3600_000;
  const dayAgo = Date.now() - 86_400_000;
  const sent = (dev.code_sent || []).filter((t) => Date.parse(t) > hourAgo);
  // Codes for this person, across every browser: at most 6 an hour, 20 a day.
  const forPerson = (person.code_sent || []).filter((t) => Date.parse(t) > dayAgo);
  if (!allowed(`code:${room.id}:${person.id}`, 3) || sent.length >= 5 || forPerson.filter((t) => Date.parse(t) > hourAgo).length >= 6 || forPerson.length >= 20) return send(res, 429, { ok: false, message: 'That\'s several codes already. Use the latest one, or try again later.' });
  store.edit(room.id, (x) => { const q = x.people.find((y) => y.id === person.id); q.code_sent = [...forPerson, store.now()]; });
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  editDev(room, person, dev.id, (d) => { d.code_hash = codeHash(code, dev.id); d.code_until = new Date(Date.now() + CODE_MIN * 60_000).toISOString(); d.code_tries = 0; d.code_sent = [...sent, store.now()]; });
  const first = person.name.split(/\s+/)[0];
  const what = why === 'accept' ? `to accept and sign "${room.title}"` : `to open "${room.title}"`;
  try {
    await mail.send({ to: { name: person.name, email: person.email }, fromName: SELLER, subject: `${code} is your code for ${room.title}`, logAs: 'room code',
      text: `Hi ${first},\n\nYour code ${what} from ${SELLER}: ${code}\n\nIt works for ${CODE_MIN} minutes, in the browser where you asked for it. If you didn't ask for it, you can ignore this email.`,
      html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px"><p>Hi ${esc(first)},</p><p>Your code ${esc(what)} from ${esc(SELLER)}:</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:12px 0">${code}</p><p style="color:#52525b">It works for ${CODE_MIN} minutes, in the browser where you asked for it. If you didn't ask for it, you can ignore this email.</p></div>` });
  } catch (e) {
    log(`room ${room.id} code email: ${e.message}`);
    return send(res, 502, { ok: false, message: 'The email couldn\'t be sent. Try again in a moment.' });
  }
  log(`room ${room.id}: ${why} code sent to ${person.id}`);
  return send(res, 200, { ok: true, to: masked(person.email) });
}

// Checks a code for this browser; right, the browser is in and checked now.
async function checkCode(req, res, room, person, dev) {
  if (!allowed(`verify:${room.id}:${person.id}`, 10)) return send(res, 429, { ok: false, message: 'Too many tries. Wait a minute.' });
  let d;
  try { d = JSON.parse(await readBody(req, 1024)); } catch { return send(res, 400, { ok: false }); }
  const code = String(d.code || '').replace(/\D/g, '');
  // Wrong codes for this person, across every browser: at most 50 a day.
  const fails = (person.code_fails || []).filter((t) => Date.parse(t) > Date.now() - 86_400_000);
  if (fails.length >= 50) return send(res, 429, { ok: false, message: 'Too many wrong codes today. Try again tomorrow, or ask the team.' });
  if (!dev.code_hash || Date.parse(dev.code_until) < Date.now() || (dev.code_tries || 0) >= 5) return send(res, 400, { ok: false, message: 'That code has expired. Ask for a new one.' });
  if (code.length !== 6 || !same(codeHash(code, dev.id), dev.code_hash)) {
    editDev(room, person, dev.id, (x) => { x.code_tries = (x.code_tries || 0) + 1; });
    store.edit(room.id, (x) => { const q = x.people.find((y) => y.id === person.id); q.code_fails = [...fails, store.now()]; });
    return send(res, 400, { ok: false, message: 'That code isn\'t right. Check the latest email.' });
  }
  store.edit(room.id, (x) => { const q = x.people.find((y) => y.id === person.id); q.code_fails = []; });
  editDev(room, person, dev.id, (x) => { x.verified_at = store.now(); x.entered_at = x.entered_at || store.now(); x.self = true; delete x.code_hash; delete x.code_until; delete x.code_tries; });
  log(`room ${room.id}: ${person.id} passed the code`);
  return send(res, 200, { ok: true });
}

// Emails tried at the entry screen per address a minute (per browser: 5).
const ENTRY_PER_MINUTE = Number(env.ROOMS_ENTRY_PER_MINUTE || 10);
// Tries at the entry screen, a day at a time: { key: { day, n } }.
const tries = new Map();
function dayAllowed(key, perDay) {
  const day = new Date().toISOString().slice(0, 10);
  const t = tries.get(key);
  const b = t && t.day === day ? t : { day, n: 0 };
  b.n += 1;
  tries.set(key, b);
  if (tries.size > 5000) for (const [k, v] of tries) if (v.day !== day) tries.delete(k);
  return b.n <= perDay;
}

// A name to show for an email address: "lee.park@…" is Lee Park.
const nameFromEmail = (email) => String(email).split('@')[0].replace(/[._+-]+/g, ' ').replace(/\d+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase()) || String(email);

// Someone not on People asks to open the room: a request the team approves
// or declines under People, like a colleague's invitation. Asked again
// within a week of a decline, nobody is told again.
async function accessRequest(room, email) {
  const list = room.invites || [];
  if (list.some((i) => i.email === email && (i.status === 'pending' || (i.status === 'declined' && Date.parse(i.decided_at) > Date.now() - 7 * 86_400_000)))) return;
  if (list.filter((i) => i.status === 'pending').length >= 20) return;
  const inv = { id: crypto.randomBytes(4).toString('hex'), name: nameFromEmail(email), email, kind: 'request', by: '', by_name: '', at: store.now(), status: 'pending' };
  store.edit(room.id, (x) => { x.invites = [...(x.invites || []), inv].slice(-100); });
  const to = alertTo(room);
  if (chat && teamChat(room)) quietly('access post', () => chat.post(store.get(room.id), msg.accessAskPost(email, manageUrl(room)), { team: true }));
  if (mail) quietly('access request email', () => mail.send({ to: { name: to.name, email: to.email }, subject: `${email} asks to open ${room.title}`, text: `${email} opened the link to "${room.title}" and entered an email that isn't on the room's People list.\n\nApprove to add them to People and email them the room link, or decline: ${manageUrl(room)}` }));
  log(`room ${room.id}: access asked from ${domainOf(email)}`);
}

// A browser that isn't in the room yet: the entry screen (or the code
// screen for a second browser), and the routes behind them.
async function entry(req, res, room, who, rest, closed) {
  const pending = who && !who.dev.entered_at ? who : null;
  const anon = cookieOf(req, `rr_${room.id}`);
  const ip = ipOf(req);
  if (rest.length === 0 && (req.method === 'GET' || req.method === 'HEAD')) {
    const signed = new URL(req.url, 'http://x').searchParams.get('signed') === '1';
    if (pending) return html(res, 200, verifyPage({ seller: SELLER, to: masked(pending.person.email), signed }));
    return html(res, 200, entryPage({ seller: SELLER, owner: alertTo(room).name, closed }), PAGE_CSP, anon ? {} : { 'Set-Cookie': roomCookie(room, newId()) });
  }
  if (rest.length === 1 && rest[0] === 'enter' && req.method === 'POST') {
    if (!allowed(`enter:${ip}`, ENTRY_PER_MINUTE) || (anon && !allowed(`enter:b:${anon}`, 5)) || !dayAllowed(`enter:${ip}:${room.id}`, 40)) return send(res, 429, { ok: false, message: 'That\'s a lot of tries. Wait a minute and try again.' });
    let d;
    try { d = JSON.parse(await readBody(req, 2 * 1024)); } catch { return send(res, 400, { ok: false }); }
    const email = String(d.email || '').trim().toLowerCase().slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, message: 'That isn\'t an email address. Check it and try again.' });
    const p = room.people.find((x) => !x.revoked_at && x.email === email);
    if (p) {
      const out = enterAs(req, room, p, { tz: d.tz });
      log(`room ${room.id}: ${p.id} entered${out.needCode ? '; a code is asked (another browser is in use)' : ''}`);
      return send(res, 200, { ok: true, code: out.needCode }, { 'Set-Cookie': out.cookie });
    }
    if (closed) return send(res, 200, { ok: true, requested: false, message: `This room is closed. Email ${room.owner.email} to reach ${SELLER}.` });
    await accessRequest(room, email);
    return send(res, 200, { ok: true, requested: true, message: `We've asked ${alertTo(room).name} to give you access. You'll get an email when you're in.` });
  }
  if (rest.length === 1 && rest[0] === 'forget' && req.method === 'POST') {
    if (pending) store.edit(room.id, (x) => { const q = x.people.find((y) => y.id === pending.person.id); q.devices = (q.devices || []).filter((y) => y.id !== pending.dev.id); });
    return send(res, 200, { ok: true }, { 'Set-Cookie': roomCookie(room, newId()) });
  }
  if (pending && rest.length === 1 && rest[0] === 'code' && req.method === 'POST') return sendCode(res, room, pending.person, pending.dev, 'open');
  if (pending && rest.length === 1 && rest[0] === 'verify' && req.method === 'POST') return checkCode(req, res, room, pending.person, pending.dev);
  return send(res, 401, { ok: false, entry: true, message: 'Open the room link again and enter your email.' });
}

// --- customers inviting colleagues ------------------------------------------------

// Email domains anyone can sign up to: an address there says nothing about
// which company someone works for.
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net', 'gmx.de', 'mail.com', 'zoho.com', 'yandex.com', 'yandex.ru', 'hey.com', 'fastmail.com', 'tutanota.com', 'qq.com', '163.com', 'web.de', 'hotmail.co.uk', 'yahoo.co.uk', 'outlook.co.uk', 'comcast.net', 'verizon.net', 'att.net', 'orange.fr', 'libero.it', 'mail.ru', 'naver.com']);
const domainOf = (email) => String(email || '').toLowerCase().split('@')[1] || '';
const sameCompany = (a, b) => !!domainOf(a) && domainOf(a) === domainOf(b) && !FREE_MAIL.has(domainOf(a));

// Emails a new person the room link: who invited them, or that the team
// approved their request (byName empty).
async function sendInvite(r, p, byName) {
  if (!mail || !p.email) return;
  const url = link(r.token);
  const first = p.name.split(/\s+/)[0];
  const how = `Open it and enter ${p.email} to get in.`;
  const lead = byName ? `${byName} added you to "${r.title}"` : `You can open "${r.title}" now`;
  await mail.send({ to: { name: p.name, email: p.email }, fromName: SELLER, subject: byName ? `${byName} invited you to ${r.title}` : `You can open ${r.title} now`,
    text: `Hi ${first},\n\n${lead}, ${SELLER}'s room for ${r.company || 'your team'}: the proposal, files and the conversation with the team, in one place.\n\nThe room: ${url}\n\n${how}`,
    html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px"><p>Hi ${esc(first)},</p><p>${esc(lead)}, ${esc(SELLER)}'s room for ${esc(r.company || 'your team')}: the proposal, files and the conversation with the team, in one place.</p><p><a href="${esc(url)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#18181b;color:#fff;text-decoration:none;font-weight:600">Open the room</a></p><p style="color:#52525b">${esc(how)}</p></div>` });
}

// Adds an invited person (or one the team approved), emails them and tells
// the team channel.
// invitedBy is empty for someone who asked for access themselves.
async function addInvited(r, { name, email }, invitedBy, by) {
  const p = store.addPerson(r.id, { name, email }, by);
  if (invitedBy) store.edit(r.id, (x) => { x.people.find((y) => y.id === p.id).invited_by = invitedBy; });
  await sendInvite(store.get(r.id), p, invitedBy).catch((e) => log(`invite email ${r.id}: ${e.message}`));
  const adder = invitedBy || nameOf(by);
  if (chat && teamChat(r)) quietly('invite post', () => chat.post(store.get(r.id), msg.invitedPost(adder, p.name, email), { team: true }));
  if (crm && r.crm_opportunity_id) quietly('invite note', () => crm.note({ opportunity: r.crm_opportunity_id }, `${p.name} added to the deal room`, msg.invitedNote(adder, p.name, email, r.title, manageUrl(r))));
  log(`room ${r.id}: ${p.id} added, ${invitedBy ? `invited by ${invitedBy}` : 'after asking'}`);
  return p;
}

// A customer invites a colleague: someone at their own company's email
// domain is added straight away; anyone else waits for the team's OK.
async function customerInvite(req, res, room, person) {
  if (!allowed(`invite:${room.id}:${person.id}`, 5)) return send(res, 429, { ok: false, message: 'That\'s a lot of invitations in a minute. Try again shortly.' });
  let d;
  try { d = JSON.parse(await readBody(req, 4 * 1024)); } catch { return send(res, 400, { ok: false }); }
  const name = String(d.name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const email = String(d.email || '').trim().toLowerCase().slice(0, 200);
  if (!name) return send(res, 400, { ok: false, message: 'Add their name.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, message: 'That email doesn\'t look right.' });
  if (room.people.some((p) => !p.revoked_at && p.email === email)) return send(res, 400, { ok: false, message: `${email} is already in the room.` });
  if ((room.invites || []).some((i) => i.status === 'pending' && i.email === email)) return send(res, 400, { ok: false, message: `${email} is already waiting for ${alertTo(room).name}'s OK.` });
  if (room.people.filter((p) => !p.revoked_at).length >= 50) return send(res, 400, { ok: false, message: 'This room is full. Ask the team to add more people.' });
  if (person.email && sameCompany(person.email, email)) {
    await addInvited(room, { name, email }, person.name, `${person.email} (from the room)`);
    return send(res, 200, { ok: true, added: true, message: `Added. ${name.split(' ')[0]} gets the room link by email.` });
  }
  const pending = (room.invites || []).filter((i) => i.status === 'pending');
  if (pending.length >= 20) return send(res, 400, { ok: false, message: 'There are already several invitations waiting. Ask the team.' });
  const inv = { id: crypto.randomBytes(4).toString('hex'), name, email, by: person.id, by_name: person.name, at: store.now(), status: 'pending' };
  store.edit(room.id, (x) => { x.invites = [...(x.invites || []), inv].slice(-100); });
  if (chat && teamChat(room)) quietly('invite post', () => chat.post(store.get(room.id), msg.inviteAskPost(person.name, name, email, manageUrl(room)), { team: true }));
  if (mail) quietly('invite request email', () => mail.send({ to: { name: alertTo(room).name, email: alertTo(room).email }, subject: `${person.name} asks to add ${name} to ${room.title}`, text: `${person.name} asks to add ${name} (${email}) to "${room.title}". Their address isn't at ${person.name}'s company domain, so it waits for your OK.\n\nApprove or decline under People: ${manageUrl(room)}` }));
  log(`room ${room.id}: invitation for ${domainOf(email)} waits for the team`);
  return send(res, 200, { ok: true, added: false, message: `Sent to ${alertTo(room).name} to approve. ${name.split(' ')[0]} gets the room link by email once they do.` });
}

async function customer(req, res, tok, rest) {
  if (!allowed(`ip:${ipOf(req)}`, 600)) return send(res, 429, 'too many requests');
  // A closed room opens read only: the page as last published, files and
  // the chat; nothing that changes the deal.
  const live = store.byToken(tok);
  const hit = live || store.closedByToken(tok);
  if (!hit) return html(res, 404, notFoundPage());
  const closed = !live;
  const { room } = hit;
  // A person's own link: a page whose button (pressed by the script) posts
  // /open, which enters this browser as that person and goes on to the
  // room link.
  if (hit.person && rest.length === 0 && (req.method === 'GET' || req.method === 'HEAD')) return html(res, 200, openingPage({ seller: SELLER, action: `/r/${tok}/open${new URL(req.url, 'http://x').search}` }));
  if (hit.person && rest.length === 1 && rest[0] === 'open' && req.method === 'POST') {
    const old = cookieOf(req, `rd_${hit.person.id}`);
    const known = old && (hit.person.devices || []).find((d) => d.id === old && (d.entered_at || d.verified_at || d.self));
    const here = browserOf(req, room);
    const cookie = here && here.person.id === hit.person.id ? here.cookie || '' : enterAs(req, room, hit.person, { reuse: known ? known.id : '' }).cookie;
    res.writeHead(303, { Location: `/r/${room.token}${new URL(req.url, 'http://x').search}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
    return res.end();
  }
  const who = browserOf(req, room);
  if (!who || !who.dev.entered_at) return entry(req, res, room, who, rest, closed);
  const { person, dev } = who;
  const me = `${room.id}:${person.id}`;
  const adopted = who.cookie ? { 'Set-Cookie': who.cookie } : {};
  const v = store.version(room.id, room.version);
  if (!v) return html(res, 404, notFoundPage());
  if (rest.length === 1 && rest[0] === 'code' && req.method === 'POST') return sendCode(res, room, person, dev, 'accept');
  if (rest.length === 1 && rest[0] === 'verify' && req.method === 'POST') return checkCode(req, res, room, person, dev);
  if (rest.length === 1 && rest[0] === 'forget' && req.method === 'POST') return send(res, 200, { ok: true });
  if (closed && rest.length === 1 && rest[0] === 'late') return closedRoom(req, res, me, { room, person }, rest);
  if (closed && req.method === 'POST' && ['invite', 'accept', 'plan'].includes(rest[0])) return send(res, 403, { ok: false, message: 'This room is closed. Message the team instead.' });

  const fileUrl = (fid, view) => `/r/${tok}/f/${fid}${view ? '/view' : ''}`;
  if (rest.length === 1 && rest[0] === 'invite' && req.method === 'POST') return customerInvite(req, res, room, person);
  if (rest.length === 1 && rest[0] === 'design.css' && req.method === 'GET') return css(res, roomCss(v, fileUrl));
  if (rest.length === 0 && (req.method === 'GET' || req.method === 'HEAD')) {
    const notes = [...store.newSince(room, person), ...sinceLastVisit(room, person, v)];
    const unread = chatOn(room) && person.last_seen_at ? chat.history(room, 500).filter((e) => e.from === 'team' && e.at > person.last_seen_at).length : 0;
    const body = roomPage({ v: { ...v, files: withSizes(room.id, v.files) }, seller: SELLER, person, people: customers(room), newNotes: notes, url: fileUrl, codeUrl: codeUrl(room.id, v.version), css: roomCss(v, fileUrl) ? `/r/${tok}/design.css?v=${v.version}` : '', live: { earlier: !!deal && deal.earlierPending(room), chat: chatOn(room), you: person.name, me: person.id, email: person.email || '', unread, invite: !closed, support: !!helpdesk }, hidden: [...(room.tabs_hidden || []), ...(awaitingPay(room) ? ['onboarding', 'support'] : [])], closed: closed ? (room.outcome === 'won' ? `Thank you: it's agreed. This room stays here for you to read, with your signed copy, and you can still message ${SELLER}.` : `${SELLER} closed this room. You can still read it and message the team.`) : '', bookUrl: bookingFor(room, v) ? `/r/${tok}/book` : '',
      deal: deal ? deal.forPage(room, tok) : null, acceptable: !closed && !!deal && signReady(room, v) && (!room.deal || room.deal.status === 'declined'), signable: (p) => !!(p.sign_template || team.get(room.owner.email).sign_template), plan: room.plan_state || null, planEditable: !closed,
      tab: new URL(req.url, 'http://x').searchParams.get('tab') || '', tabUrl: (t) => `/r/${tok}?tab=${t}`,
      payment: payment ? payment.forPage(room, `/r/${tok}/deal/invoice.pdf`) : null, payOther: team.teams().pay_other, payPoll: `/r/${tok}/payment/status`, tax: taxFor(room) });
    if (req.method === 'GET') store.markSeen(room, person);
    return html(res, 200, body, PAGE_CSP, adopted);
  }
  if (rest.length === 1 && rest[0] === 'e' && req.method === 'POST') {
    if (!allowed(`tok:${me}`, 300)) return send(res, 429, { ok: false });
    let events;
    try { events = JSON.parse(await readBody(req, 32 * 1024)).events; } catch { return send(res, 400, { ok: false }); }
    const open = Array.isArray(events) ? events.find((e) => e && e.type === 'open') : null;
    if (open) noteVisit(req, room, person, dev, typeof open.tz === 'string' ? open.tz : '');
    const fileIds = new Set(v.files.map((f) => f.id));
    const shownPages = [v.page, ...(v.phase === 'onboarding' ? Object.values(v.pages || {}).filter(Boolean) : [])];
    const sectionIds = new Set(shownPages.flatMap((pg) => (pg.content || []).map((b) => b.props.id)));
    const opened = Array.isArray(events) && events.some((e) => e && e.type === 'open');
    const before = opened ? (store.activity(room.id).people.find((x) => x.email === person.email && x.name === person.name && !x.removed) || {}).visits || 0 : null;
    store.record(room, person, events, { device: device(String(req.headers['user-agent'] || '')), fileIds, sectionIds });
    if (opened && !closed) hooks.opened.forEach((f) => quietly('after open', () => f(store.get(room.id), person, { first: before === 0 })));
    return send(res, 204, '');
  }
  if (rest.length === 1 && rest[0] === 'book' && req.method === 'GET') {
    const to = bookingFor(room, v);
    if (!to) return html(res, 404, notFoundPage());
    store.appendLog(room.id, 'bookings', { person: person.id, to: to.email, reason: to.reason });
    res.writeHead(302, { Location: to.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return res.end();
  }
  if (rest.length === 1 && rest[0] === 'accept' && req.method === 'POST' && deal) {
    if (!allowed(`accept:${me}`, 5)) return send(res, 429, { ok: false, message: 'Try again in a minute.' });
    // The signer's email is checked: a code, unless this browser passed one lately.
    if (mail && person.email && !recentlyChecked(dev)) return send(res, 401, { ok: false, code: true, to: masked(person.email), message: 'Enter the code we email you first.' });
    let d;
    try { d = JSON.parse(await readBody(req, 8 * 1024)); } catch { return send(res, 400, { ok: false }); }
    try {
      const out = await deal.accept(room, person, v, d);
      quietly('accept timer', () => timers.set(`accept:${room.id}:${person.id}`, 'accept', Date.now() + ACCEPT_MIN * 60_000, { room: room.id, person: person.id, doc: out.doc_id, by: out.by, option: out.option_name, total: out.total, currency: out.currency }));
      return send(res, 200, { ok: true, signing_url: out.signing_url });
    } catch (e) {
      if (e.user) return send(res, 400, { ok: false, message: e.message });
      log(`room ${room.id} accept: ${e.message}`);
      return send(res, 502, { ok: false, message: 'Something went wrong preparing the agreement. Try again, or message us.' });
    }
  }
  if (rest[0] === 'payment' && rest[1] === 'status' && rest.length === 2 && req.method === 'GET' && payment) {
    if (!allowed(`paystatus:${me}`, 20)) return send(res, 429, { ok: false });
    const cur = store.get(room.id) || room;
    if (!cur.deal || !cur.deal.invoice) return send(res, 200, { ok: true, state: 'none' });
    const p = ['paid', 'cancelled'].includes((cur.deal.pay || {}).state) ? cur.deal.pay : await payment.check(cur);
    return send(res, 200, { ok: true, state: (p && p.state) || 'awaiting' });
  }
  if (rest[0] === 'deal' && rest[1] === 'status' && rest.length === 2 && req.method === 'GET' && deal) {
    if (!allowed(`dealstatus:${me}`, 30)) return send(res, 429, { ok: false });
    if (room.deal) await deal.check(room);
    const d = (store.get(room.id) || room).deal;
    const after = !!(d && d.status === 'signing' && d.customer_signed_at);
    return send(res, 200, { ok: true, status: d ? d.status : 'none', countersigning: after && d.countersign !== false, finishing: after && d.countersign === false });
  }
  if (rest[0] === 'deal' && rest.length === 2 && req.method === 'GET' && room.deal) {
    const name = rest[1] === 'signed.pdf' && room.deal.status === 'signed' ? 'signed.pdf' : rest[1] === 'quote.pdf' && room.deal.quote ? `quote-${room.deal.quote.number}.pdf` : rest[1] === 'invoice.pdf' && room.deal.invoice ? 'invoice.pdf' : null;
    if (!name) return html(res, 404, notFoundPage());
    if (name === 'invoice.pdf') {
      if (!fs.existsSync(store.dealPath(room.id, name)) && payment) await payment.pdf(room.id, room.deal.invoice.id);
      if (!fs.existsSync(store.dealPath(room.id, name))) return html(res, 200, preparingPage({ room: `/r/${tok}?tab=payment` }));
      return serveFile(req, res, { kind: 'pdf', title: `Invoice ${room.deal.invoice.number}` }, store.dealPath(room.id, name), { download: true });
    }
    if (name === 'signed.pdf' && !(await signedCopyReady(room, `copy:${me}`))) return html(res, 200, preparingPage({ room: `/r/${tok}` }));
    return serveFile(req, res, { kind: 'pdf', title: rest[1] === 'signed.pdf' ? 'Signed agreement' : `Quote ${room.deal.quote.number}` }, store.dealPath(room.id, name), { download: true });
  }
  if (rest.length === 1 && rest[0] === 'upload' && req.method === 'POST') {
    if (!allowed(`upload:${me}`, 10)) return send(res, 429, { ok: false, message: 'Try again in a minute.' });
    if (!chatOn(room)) return send(res, 400, { ok: false, message: 'Files go through the chat, and it\'s off for this room.' });
    const name = String(new URL(req.url, 'http://x').searchParams.get('name') || 'file').replace(/[\\/\u0000-\u001f]+/g, '').trim().slice(0, 160) || 'file';
    let e;
    try {
      await chat.settled(room.id);
      const cur = store.get(room.id);
      const wasArchived = closed && !!(cur.chat && cur.chat.archived_at);
      e = await customerUpload(req, room, person, name, dev.self ? null : { name: dev.name || `someone on ${person.name}'s link`, device: dev.id });
      if (wasArchived) quietly('late note', () => lateNote(store.get(room.id), person, `Sent a file: ${name}`));
    } catch (x) {
      if (!(x instanceof ContentError)) log(`room ${room.id} file: ${x.message}`);
      return send(res, x.status || (x instanceof ContentError ? 400 : 502), { ok: false, message: x instanceof ContentError ? x.message : 'The file couldn\'t be sent. Try again in a moment.' });
    }
    return send(res, 200, { ok: true, message: { ...e, mine: true } });
  }
  if (rest.length === 1 && rest[0] === 'plan' && req.method === 'POST') {
    if (!allowed(`plan:${me}`, 30)) return send(res, 429, { ok: false });
    let d;
    try { d = JSON.parse(await readBody(req, 8 * 1024)); } catch { return send(res, 400, { ok: false }); }
    const out = planChange(room, person, v, d);
    if (!out) return send(res, 400, { ok: false, message: 'That step isn\'t on the plan.' });
    return send(res, 200, { ok: true, plan: store.get(room.id).plan_state });
  }
  if (rest[0] === 'support' && helpdesk && room.phase === 'onboarding' && !awaitingPay(room) && rest.length === 1) {
    if (req.method === 'GET') return send(res, 200, { ok: true, messages: helpdesk.history(room, person) });
    if (req.method === 'POST') {
      if (!allowed(`support:${me}`, 10)) return send(res, 429, { ok: false, message: 'That\'s a lot of questions in a minute. Try again shortly.' });
      let d;
      try { d = JSON.parse(await readBody(req, 16 * 1024)); } catch { return send(res, 400, { ok: false }); }
      try {
        const e = await helpdesk.ask(store.get(room.id), person, d.text);
        if (chat && teamChat(room)) quietly('support post', () => chat.post(store.get(room.id), msg.supportPost(person.name, e.text), { team: true }));
        return send(res, 200, { ok: true, message: e });
      } catch (e) {
        if (e.user) return send(res, 400, { ok: false, message: e.message });
        log(`room ${room.id} support: ${e.message}`);
        return send(res, 502, { ok: false, message: 'Your question couldn\'t be sent. Try again in a moment, or use the chat.' });
      }
    }
  }
  if (rest[0] === 'chat' && chatOn(room)) {
    if (rest.length === 1 && req.method === 'GET') {
      const reacts = chat.reactions(room, person.id);
      return send(res, 200, { ok: true, you: person.name, ask_name: !dev.self && !dev.name, writer: dev.self ? person.name : dev.name || '', device: dev.self ? '' : dev.id, messages: chat.history(room).map((e) => ({ id: e.id, from: e.from, name: e.name, text: e.text, at: e.at, mine: e.person === person.id && (e.device ? e.device === dev.id : dev.self), context: e.context, reactions: reacts[e.id] || [] })) });
    }
    if (rest.length === 2 && rest[1] === 'whoami' && req.method === 'POST') {
      let d;
      try { d = JSON.parse(await readBody(req, 4 * 1024)); } catch { return send(res, 400, { ok: false }); }
      if (!dev.id) return send(res, 400, { ok: false, message: 'Reload the page and try again.' });
      const name = String(d.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const email = String(d.email || '').trim().toLowerCase().slice(0, 200);
      if (!d.self && !name) return send(res, 400, { ok: false, message: 'Add your name.' });
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { ok: false, message: 'That email doesn\'t look right.' });
      store.edit(room.id, (x) => {
        const q = x.people.find((y) => y.id === person.id);
        const k = (q.devices || []).find((y) => y.id === dev.id);
        if (k) Object.assign(k, d.self ? { self: true, name: '', email: '' } : { self: false, name, email });
      });
      return send(res, 200, { ok: true, writer: d.self ? person.name : name });
    }
    if (rest.length === 2 && rest[1] === 'seen' && req.method === 'POST') {
      if (!allowed(`seen:${me}`, 30)) return send(res, 429, { ok: false });
      let d;
      try { d = JSON.parse(await readBody(req, 4 * 1024)); } catch { return send(res, 400, { ok: false }); }
      const who = dev.self ? person.name : dev.name ? `${dev.name} (on ${person.name}'s link)` : `someone on ${person.name}'s link`;
      quietly('chat seen', () => chat.seen(store.get(room.id), who, String(d.msg || '')));
      return send(res, 200, { ok: true });
    }
    if (rest.length === 2 && rest[1] === 'react' && req.method === 'POST') {
      if (!allowed(`react:${me}`, 60)) return send(res, 429, { ok: false });
      let d;
      try { d = JSON.parse(await readBody(req, 4 * 1024)); } catch { return send(res, 400, { ok: false }); }
      try { await chat.react(room, person, String(d.msg || ''), String(d.emoji || ''), d.on !== false); } catch (e) {
        if (/unknown emoji|no such message/.test(e.message)) return send(res, 400, { ok: false });
        log(`room ${room.id} reaction: ${e.message}`);
      }
      return send(res, 200, { ok: true, reactions: chat.reactions(store.get(room.id), person.id)[String(d.msg || '')] || [] });
    }
    if (rest.length === 1 && req.method === 'POST') {
      if (!allowed(`chat:${me}`, 20)) return send(res, 429, { ok: false, message: 'That\'s a lot of messages in a minute. Try again shortly.' });
      let d;
      try { d = JSON.parse(await readBody(req, 16 * 1024)); } catch { return send(res, 400, { ok: false }); }
      if (!String(d.text || '').trim()) return send(res, 400, { ok: false, message: 'Write a message first.' });
      if (!dev.self && !dev.name) return send(res, 400, { ok: false, ask_name: true, message: 'Tell us who\'s writing first.' });
      try {
        await chat.settled(room.id);
        const cur = store.get(room.id);
        const wasArchived = closed && !!(cur.chat && cur.chat.archived_at);
        const e = await chat.fromCustomer(room, person, d.text, d.context, dev.self ? null : { name: dev.name, email: dev.email, device: dev.id });
        if (wasArchived) quietly('late note', () => lateNote(store.get(room.id), person, String(d.text)));
        return send(res, 200, { ok: true, message: { ...e, mine: true } });
      } catch (e) {
        log(`room ${room.id} chat: ${e.message}`);
        return send(res, 502, { ok: false, message: 'Your message couldn\'t be sent. Try again in a moment.' });
      }
    }
    if (rest.length === 2 && rest[1] === 'stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
      res.write(': open\n\n');
      const off = chat.subscribe(room.id, res, person.id);
      const beat = setInterval(() => { try { res.write(': beat\n\n'); } catch { /* closed */ } }, 25_000);
      req.on('close', () => { clearInterval(beat); off(); });
      return undefined;
    }
  }
  if (rest[0] === 'f' && rest[1]) {
    const file = versionFile(v, rest[1]);
    if (!file) return html(res, 404, notFoundPage());
    if (rest.length === 3 && rest[2] === 'view' && file.kind === 'pdf') {
      return html(res, 200, viewerPage({ v, file, seller: SELLER, back: `/r/${tok}${tabQuery(req)}#files`, raw: `/r/${tok}/f/${file.id}`, live: { chat: chatOn(room), you: person.name, me: person.id } }));
    }
    if (rest.length === 2) return serveFile(req, res, file, store.filePath(room.id, file.id), { download: new URL(req.url, 'http://x').searchParams.has('download'), immutable: true });
  }
  return html(res, 404, notFoundPage());
}

// --- sending the proposal ----------------------------------------------------------

// What Send proposal starts from, for the person sending: the People with an
// email, their templates and the fill-ins' values (the offer from the
// published page).
function proposalDraft(r, who) {
  const mine = team.get(who.email);
  const v = r.version ? store.version(r.id, r.version) : null;
  const to = r.people.filter((p) => !p.revoked_at && p.email).map((p) => ({ name: p.name, email: p.email }));
  const values = { company: r.company, link: link(r.token), offer: offerLine((v || r).page), my_name: mine.name || who.name, my_title: mine.role || '' };
  const all = { ...values, first_names: firstNames(to.map((p) => p.name)) };
  return { to, me: { name: values.my_name, email: who.email }, subject_template: mine.proposal_subject, body_template: mine.proposal_body, values, subject: fill(mine.proposal_subject, all), body: fill(mine.proposal_body, all), email_on: !!mail, live: r.status === 'live' };
}

// The body as simple HTML: paragraphs, line breaks and links.
function proposalHtml(text) {
  const para = (t) => esc(t).replace(/https:\/\/[^\s<]+[^\s<.,;:!?)]/g, (u) => `<a href="${u}">${u}</a>`).replace(/\n/g, '<br>');
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:600px">${String(text).split(/\n{2,}/).map((p) => `<p>${para(p)}</p>`).join('')}</div>`;
}

// Sends the proposal email from Deal rooms (via 'deal rooms'), or records
// that the seller opened it in their email app (via 'email app'): one email
// with every recipient in To, the sender in Cc (or sent a copy), replies to
// the sender. Logged in the room and on the deal.
async function sendProposal(r, who, d) {
  if (r.status !== 'live') throw new ContentError('Publish the room first: the email has its link.');
  const via = d.via === 'email app' ? 'email app' : 'deal rooms';
  const people = r.people.filter((p) => !p.revoked_at && p.email);
  const wanted = Array.isArray(d.to) ? [...new Set(d.to.map((e) => String(e).trim().toLowerCase()))] : people.map((p) => p.email);
  const unknown = wanted.filter((e) => !people.some((p) => p.email === e));
  if (unknown.length) throw new ContentError(`${unknown.join(', ')} ${unknown.length === 1 ? 'isn\'t' : 'aren\'t'} on this room's People list. Add them under People first.`);
  const to = people.filter((p) => wanted.includes(p.email));
  if (!to.length) throw new ContentError('Choose at least one person to send it to.');
  const draft = proposalDraft(r, who);
  const values = { ...draft.values, first_names: firstNames(to.map((p) => p.name)) };
  const subject = (String(d.subject || '').replace(/\s+/g, ' ').trim() || fill(draft.subject_template, values)).slice(0, 200);
  const body = (String(d.body || '').replace(/\r/g, '').trim() || fill(draft.body_template, values)).slice(0, 10000);
  const ccMe = d.cc_me !== false;
  const me = { name: draft.me.name, email: who.email };
  if (via === 'deal rooms') {
    if (!mail) throw new ContentError('Deal rooms has no email set up here: use Open in my email app.');
    if (!allowed(`proposal:${who.email}`, 5)) throw Object.assign(new ContentError('That\'s a lot of emails in a minute. Try again shortly.'), { status: 429 });
    await mail.send({ to: to.map((p) => ({ name: p.name, email: p.email })), cc: ccMe ? [me] : [], bcc: ccMe ? [] : [me], subject, text: body, html: proposalHtml(body), replyTo: who.email, fromName: me.name });
  }
  const names = to.map((p) => p.name).join(', ');
  store.appendLog(r.id, 'proposals', { by: who.email, by_name: me.name, via, to: to.map((p) => p.email), cc: ccMe ? [who.email] : [], subject });
  log(`room ${r.id}: proposal ${via === 'email app' ? 'opened in an email app' : 'sent'} by ${who.email} to ${to.length}`);
  if (crm && r.crm_opportunity_id) quietly('proposal note', () => crm.note({ opportunity: r.crm_opportunity_id }, `Proposal sent to ${names}`, msg.proposalNote(me.name, via, names, subject, body, r.title, manageUrl(r))));
  return { via, to: to.map((p) => p.email), cc: ccMe ? [who.email] : [], subject };
}

// --- the sales team's side ------------------------------------------------------

// The signed-in person behind a request that came through Caddy or the
// assistant with the key; null when the key is missing or wrong.
function staff(req) {
  if (!KEY || !same(String(req.headers['x-rooms-key'] || ''), KEY)) return null;
  const email = String(req.headers['x-rooms-as'] || req.headers['x-authentik-email'] || '').toLowerCase();
  let name = String(req.headers['x-rooms-as-name'] || req.headers['x-authentik-name'] || email);
  // The assistant sends the name percent-encoded (headers take Latin-1 only).
  if (/%[0-9a-f]{2}/i.test(name)) { try { name = decodeURIComponent(name); } catch { /* as sent */ } }
  const groups = String(req.headers['x-rooms-groups'] || req.headers['x-authentik-groups'] || '').split('|');
  if (!email) return null;
  return { email, name, ok: groups.some((g) => MANAGERS.includes(g)), admin: groups.some((g) => ADMINS.includes(g)) };
}

function view(r) {
  return {
    id: r.id, kind: r.kind || 'room', ...(r.kind === 'layout' ? { layout_for: r.layout_for || null, layout_name: r.layout_for ? ((store.template(r.layout_for) || {}).name || r.layout_for) : null } : {}), title: r.title, company: r.company, status: r.status, version: r.version, draft_changed: r.draft_changed,
    owner: r.owner, crm_company_id: r.crm_company_id, crm_opportunity_id: r.crm_opportunity_id,
    crm: r.crm_opportunity_id ? { opportunity_id: r.crm_opportunity_id, company_id: r.crm_company_id || null, ...(r.crm_deal || {}) } : null,
    deal: r.deal ? { ...r.deal, quote_url: r.deal.quote ? `https://${env.INVOICE_HOST || ''}/quotes/${r.deal.quote.id}/edit` : null } : null,
    accept_available: !!deal,
    sign_template_default: team.get(r.owner.email).sign_template || '',
    plan_state: r.plan_state || { done: {}, added: [] },
    plan_steps: [...planSteps(r.page), ...((r.plan_state || {}).added || []).map((a) => ({ key: a.id, title: a.title, side: a.side || 'you', owner: a.owner || '', added_by: a.by }))],
    uploads: (r.uploads || []).map((u) => ({ id: u.id, name: u.name, size: u.size, at: u.at, by: u.by_name, url: `/api/rooms/${r.id}/uploads/${u.id}` })),
    chat: { available: !!chat, on: chatOn(r), channel_url: r.chat && r.chat.channel_id && chat ? `https://${CHAT_HOST}/${apps.chat.team}/channels/room-${r.id}` : null, team_channel_url: r.chat && r.chat.team_channel_id && chat ? `https://${CHAT_HOST}/${apps.chat.team}/channels/room-${r.id}-team` : null },
    template: r.template || null, page: r.page, files: r.files,
    payment: payment && r.kind !== 'layout' ? {
      on: payOn(r), client: r.payment && r.payment.client_id ? { id: r.payment.client_id, name: r.payment.client_name || '', url: payment.clientUrl(r.payment.client_id) } : null,
      taxes: (r.payment && r.payment.taxes) || [], tax_set: !!(r.payment && r.payment.tax_set), currency: roomCurrency(r),
      group: r.payment && r.payment.group ? { name: r.payment.group.name, url: payment.groupUrl(r.payment.group.id) } : null,
      locked: !!(r.deal && ['signing', 'signed'].includes(r.deal.status)),
      invoice: r.deal && r.deal.invoice ? { number: r.deal.invoice.number, amount: r.deal.invoice.amount, due_date: r.deal.invoice.due_date, url: payment.editUrl(r.deal.invoice.id), pdf: `/api/rooms/${r.id}/deal/invoice.pdf` } : null,
      pay: (r.deal && r.deal.pay) || null, error: r.deal && r.deal.invoice_error ? { tries: r.deal.invoice_error.tries, at: r.deal.invoice_error.at } : null,
      waiting: !!(r.deal && r.deal.status === 'signed' && r.deal.payment && !r.deal.invoice),
    } : null,
    phase: r.phase || 'sales', not_ready: [...paymentGaps(r), ...notReady(r)], support_on: supportOn(r), onboarding_lead: r.onboarding_lead || null, outcome: outcomeOf(r), pages: r.pages || null, tabs_hidden: r.tabs_hidden || [], onboarding_on: onboardingOn(r), won: isWon(r), email_on: !!mail, link: link(r.token),
    people: r.people.map((p) => ({ id: p.id, name: p.name, email: p.email, link: p.revoked_at ? null : link(r.token), revoked: !!p.revoked_at, seen_version: p.seen_version, last_seen_at: p.last_seen_at || null, invited_by: p.invited_by || '',
      browsers: (p.devices || []).filter((d) => d.entered_at).map((d) => ({ browser: d.browser || '', kind: d.kind || '', place: d.place || '', ip: d.ip || '', since: d.entered_at, last: d.last_at || d.entered_at, visits: d.visits || 0, checked: d.verified_at || null })).sort((a, b) => b.last.localeCompare(a.last)) })),
    invites: (r.invites || []).filter((i) => i.status === 'pending').map((i) => ({ id: i.id, name: i.name, email: i.email, by: i.by_name, kind: i.kind === 'request' ? 'request' : 'invite', at: i.at })),
    manage_url: `https://${HOST}/manage/rooms/${r.id}`, preview_url: `https://${HOST}/manage/rooms/${r.id}/preview`,
    created_at: r.created_at, updated_at: r.updated_at, updated_by: r.updated_by, published_at: r.published_at || null,
  };
}

// /api/templates[/<id>]
async function templates(req, res, who, parts, q) {
  const [, id] = parts;
  const m = req.method;
  if (!id && m === 'GET') return send(res, 200, { ok: true, templates: store.templates() });
  if (!id && m === 'POST') {
    const d = await json(req);
    const src = d.room_id ? store.get(d.room_id) : null;
    if (d.room_id && !src) throw new ContentError('There\'s no such room.');
    const page = d.page || (src && src.page);
    if (!page) throw new ContentError('Send the page, or the room_id of a room to copy it from.');
    const t = store.saveTemplate({ name: d.name, about: d.about, page, room: src && src.id }, who.email);
    log(`template ${t.id} saved by ${who.email}`);
    return send(res, 201, { ok: true, template: { id: t.id, name: t.name, about: t.about, team: true, blocks: t.page.content.map((b) => b.type), pictures: (t.files || []).length } });
  }
  if (id && m === 'GET') {
    const t = store.template(id);
    if (!t) return send(res, 404, { ok: false, message: 'There\'s no such template.' });
    if (q.get('room')) return send(res, 200, { ok: true, page: store.templatePage(id, q.get('room'), who.email) });
    return send(res, 200, { ok: true, template: { id: t.id, name: t.name, about: t.about, team: !t.blocks, blocks: t.blocks ? t.blocks.map(([type, props]) => ({ type, props })) : t.page.content } });
  }
  if (id && m === 'DELETE') {
    store.removeTemplate(id);
    log(`template ${id} deleted by ${who.email}`);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { ok: false, message: 'Not found.' });
}

// /api/rooms[/<id>[/<sub>[/<sid>]]]
async function api(req, res, who, all, q) {
  if (all[1] === 'templates') return templates(req, res, who, all.slice(1), q);
  if (all[1] === 'blocks' && all.length === 2 && req.method === 'GET') return send(res, 200, { ok: true, ...schema() });
  if (all[1] === 'ai' && all.length === 2 && req.method === 'GET') return send(res, 200, { ok: true, enabled: !!AI_KEY, model: AI_KEY ? AI_MODEL : null, pictures: picturesLeft() });
  if (all[1] === 'library') return libraryApi(req, res, who, all.slice(2), q);
  if (all[1] === 'me' && all.length === 2 && req.method === 'GET') {
    const me = team.get(who.email);
    return send(res, 200, { ok: true, defaults: { ...me, name: me.name || who.name }, zones: Intl.supportedValuesOf('timeZone'), chat: !!chat, booking: !!booking, mail: !!mail });
  }
  if (all[1] === 'me' && all.length === 2 && (req.method === 'PUT' || req.method === 'PATCH')) {
    return send(res, 200, { ok: true, defaults: team.save(who.email, await json(req), who.email) });
  }
  if (all[1] === 'me' && all[2] === 'video' && all.length === 3) {
    const vid = team.videoPath(who.email);
    if (req.method === 'GET' || req.method === 'HEAD') return team.get(who.email).intro_video ? serveFile(req, res, { kind: 'video', title: 'Intro video' }, vid) : send(res, 404, { ok: false });
    if (req.method === 'DELETE') return send(res, 200, { ok: true, defaults: team.setVideo(who.email, null) });
    if (req.method === 'PUT' || req.method === 'POST') {
      const { n } = await receive(req, 'video', vid);
      return send(res, 200, { ok: true, defaults: team.setVideo(who.email, { name: String(q.get('name') || 'intro.mp4').slice(0, 200), size: n, at: store.now() }) });
    }
  }
  if (all[1] === 'teams' && all.length === 2 && req.method === 'GET') return send(res, 200, { ok: true, teams: team.teams(), can_edit: !!who.admin, help_desk: !!helpdesk });
  if (all[1] === 'teams' && all.length === 2 && req.method === 'PUT') {
    if (!who.admin) return send(res, 403, { ok: false, message: 'Only workspace admins change the teams.' });
    return send(res, 200, { ok: true, teams: team.setTeams(await json(req), who.email) });
  }
  if (all[1] === 'team' && all.length === 2 && req.method === 'GET') {
    const on = team.onNow(who.email);
    return send(res, 200, { ok: true, sellers: team.all().map((x) => ({ email: x.email, name: x.name, time_zone: x.time_zone, days: x.days, start: x.start, end: x.end, hours_text: x.hours_text || '', hours_from: x.hours_from })), on_now: { email: on.email, name: on.name, reason: on.reason } });
  }
  if (all[1] === 'sign' && all[2] === 'templates' && all.length === 3 && req.method === 'GET') {
    return send(res, 200, { ok: true, templates: deal ? await deal.templates() : [] });
  }
  // ?list=1: the layouts; else one (?template=<id>, or the team's), made
  // the first time.
  if (all[1] === 'layouts' && all.length === 2 && req.method === 'GET') {
    if (q.get('list')) return send(res, 200, { ok: true, layouts: layoutList() });
    return send(res, 200, { ok: true, room: view(teamLayout(who, q.get('template') || null)) });
  }
  if (all[1] === 'crm' && all.length === 2 && req.method === 'GET') return send(res, 200, { ok: true, enabled: !!crm, host: crm ? crm.host : null });
  if (all[1] === 'crm' && all[2] === 'deals' && all.length === 3 && req.method === 'GET') {
    if (!crm) return send(res, 200, { ok: true, deals: [] });
    return send(res, 200, { ok: true, deals: await crm.searchDeals(String(q.get('q') || '').slice(0, 100)) });
  }
  if (all[1] !== 'rooms') return send(res, 404, { ok: false, message: 'Not found.' });
  const parts = all.slice(1);
  const [, id, sub, sid] = parts;
  const by = who.email;
  const m = req.method;
  if (parts.length === 1 && m === 'GET') {
    const owner = q.get('owner') === 'me' ? who.email : q.get('owner') || '';
    const page = store.search({ q: String(q.get('q') || '').slice(0, 200), status: q.get('status') || '', owner, offset: q.get('offset'), limit: q.get('limit'), sort: q.get('sort') || 'updated', dir: q.get('dir') || '',
      title: String(q.get('title') || '').slice(0, 120), company: String(q.get('company') || '').slice(0, 120), by: String(q.get('by') || '').slice(0, 120),
      people: q.get('people') || '', updated: q.get('updated') || '' });
    return send(res, 200, {
      ok: true, total: page.total, next_offset: page.next_offset,
      rooms: page.rooms.map((r) => ({ id: r.id, title: r.title, company: r.company, status: r.status, outcome: outcomeOf(r), phase: r.phase || 'sales', version: r.version, draft_changed: r.draft_changed, owner: r.owner, updated_at: r.updated_at, people: r.people.filter((p) => !p.revoked_at).length })),
    });
  }
  if (parts.length === 1 && m === 'POST') {
    const d = await json(req);
    const deal = d.crm_opportunity_id && crm ? await crm.deal(String(d.crm_opportunity_id)) : null;
    if (d.crm_opportunity_id && crm && !deal) throw new ContentError('There\'s no such deal in the CRM.');
    const owner = d.owner || { email: who.email, name: who.name };
    const r = store.create({ ...d, company: d.company || (deal && deal.company && deal.company.name) || '', owner }, by);
    log(`room ${r.id} created by ${by}`);
    applyDefaults(r, owner.email, by);
    if (deal) await linkDeal(r, deal, by, { people: d.people !== false });
    return send(res, 201, { ok: true, room: view(store.get(r.id)) });
  }
  const r = store.get(id);
  if (!r) return send(res, 404, { ok: false, message: 'There\'s no such room.' });
  if (!sub && m === 'GET') return send(res, 200, { ok: true, room: view(r) });
  // The team's layout takes page edits, files, AI and design only.
  if (r.kind === 'layout' && sub && !['files', 'ai', 'library', 'style', 'versions', 'ready', 'tabs'].includes(sub)) throw new ContentError('This is the team\'s layout for Onboarding and Support tabs: it has no people, deal or publishing.');
  if (!sub && (m === 'PUT' || m === 'PATCH')) {
    const d = await json(req);
    const renamed = (d.title !== undefined && d.title !== r.title) || (d.company !== undefined && d.company !== r.company);
    const out = store.update(id, d, by);
    if (renamed && chat) quietly('chat names', () => chat.sync(store.get(id)));
    return send(res, 200, { ok: true, room: view(out) });
  }
  // The AI tab: the page changed as asked, checked, not saved.
  if (sub === 'ai' && !sid && m === 'POST') {
    if (!AI_KEY) return send(res, 400, { ok: false, message: 'AI is off for Deal rooms. Your workspace admin can turn it on with an Anthropic API key (ROOMS_ANTHROPIC_API_KEY).' });
    if (!allowed(`ai:${by}`, 6)) return send(res, 429, { ok: false, message: 'That\'s a lot of requests in a minute. Try again shortly.' });
    const d = await json(req);
    const instruction = String(d.instruction || '').trim();
    if (!instruction) throw new ContentError('Say what to change.');
    if (instruction.length > 2000) throw new ContentError('Keep the request under 2,000 characters.');
    const page = cleanPage(d.page || r.page, r.files);
    const blockId = d.block_id && findBlock(page, String(d.block_id)) ? String(d.block_id) : '';
    const context = {
      title: r.title, company: r.company, seller: SELLER, owner: r.owner.name,
      people: r.people.filter((p) => !p.revoked_at).map((p) => p.name),
      files: r.files.map((f) => ({ id: f.id, kind: f.kind, title: f.title, ...(f.kind === 'pdf' ? { group: f.purpose } : {}) })),
    };
    const links = linksIn(instruction);
    const { images } = links.length ? await linkedImages(links, { own: OWN_HOSTS }) : { images: [] };
    let out;
    try {
      out = await aiEdit({ key: AI_KEY, model: AI_MODEL, page, instruction, blockId, context: { ...context, proof_library: library.forAi() }, images, aiPictures: Math.min(4, picturesLeft()) });
    } catch (e) {
      if (e instanceof AiError) return send(res, 502, { ok: false, message: e.userMessage });
      throw e;
    }
    const placed = await placePictures(id, out.page, { images, pictures: out.pictures || [], color: page.root && page.root.props && page.root.props.accent }, by);
    let next;
    try {
      next = cleanPage(placed.page, store.get(id).files);
    } catch (e) {
      if (e instanceof ContentError) return send(res, 502, { ok: false, message: `Claude's change didn't fit the page: ${e.userMessage} Try asking again.` });
      throw e;
    }
    const u = out.usage || {};
    log(`room ${id}: AI edit for ${by} on ${out.model} (in ${u.input_tokens || 0}, cached ${u.cache_read_input_tokens || 0}, written ${u.cache_creation_input_tokens || 0}, out ${u.output_tokens || 0}, pages ${u.web_fetch_requests || 0}, pictures ${placed.report.filter((x) => x.ok).length})`);
    return send(res, 200, { ok: true, summary: out.summary, page: next, read: out.read || [], pictures: placed.report, room: view(store.get(id)) });
  }
  if (sub === 'crm' && !sid && m === 'POST') {
    if (!crm) throw new ContentError('The CRM isn\'t connected to Deal rooms.');
    const d = await json(req);
    const deal = await crm.deal(String(d.opportunity_id || ''));
    if (!deal) throw new ContentError('There\'s no such deal in the CRM.');
    const added = await linkDeal(r, deal, by, { people: !!d.people });
    return send(res, 200, { ok: true, room: view(store.get(id)), added });
  }
  if (sub === 'crm' && !sid && m === 'DELETE') {
    store.edit(id, (x) => { delete x.crm_opportunity_id; delete x.crm_company_id; delete x.crm_deal; });
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'crm' && sid === 'people' && m === 'GET') {
    if (!crm || !r.crm_opportunity_id) return send(res, 200, { ok: true, people: [] });
    const have = new Set(r.people.filter((p) => !p.revoked_at).map((p) => p.email));
    return send(res, 200, { ok: true, people: (await crm.dealPeople(r.crm_opportunity_id)).map((p) => ({ ...p, added: have.has(p.email) })) });
  }
  if (sub === 'crm' && sid === 'people' && m === 'POST') {
    if (!crm || !r.crm_opportunity_id) throw new ContentError('Link a CRM deal first.');
    const d = await json(req);
    const added = await addDealPeople(r, by, Array.isArray(d.emails) ? d.emails.map((e) => String(e).toLowerCase()) : null);
    return send(res, 200, { ok: true, room: view(store.get(id)), added });
  }
  if (sub === 'settings' && !sid && (m === 'PUT' || m === 'PATCH')) {
    const d = await json(req);
    // Showing a hidden tab shows its published page at once: it must be ready.
    if (r.phase === 'onboarding' && d.force !== true) {
      const hidden = r.tabs_hidden || [];
      const showing = ['onboarding', 'support'].filter((k) => hidden.includes(k) && (d[`${k}_on`] === true || (Array.isArray(d.tabs_hidden) && !d.tabs_hidden.includes(k))));
      const gaps = showGaps(r, showing);
      if (gaps.length) return send(res, 409, { ok: false, not_ready: gaps, message: `The ${showing.map((k) => (k === 'support' ? 'Support' : 'Onboarding')).join(' and ')} tab customers would see isn't ready to share yet.` });
    }
    store.edit(id, (x) => {
      if (typeof d.chat_on === 'boolean') x.chat_on = d.chat_on;
      if (typeof d.onboarding_on === 'boolean') x.onboarding_on = d.onboarding_on;
      if (typeof d.support_on === 'boolean') x.support_on = d.support_on;
      // On a room that has its tabs, a switch shows or hides its tab.
      if (x.phase === 'onboarding') {
        const hidden = new Set(x.tabs_hidden || []);
        if (typeof d.onboarding_on === 'boolean') { if (d.onboarding_on) hidden.delete('onboarding'); else hidden.add('onboarding'); }
        if (typeof d.support_on === 'boolean') { if (d.support_on) hidden.delete('support'); else hidden.add('support'); }
        x.tabs_hidden = [...hidden];
      }
      if (Array.isArray(d.tabs_hidden)) x.tabs_hidden = ['onboarding', 'support'].filter((t) => d.tabs_hidden.includes(t));
      if (typeof d.onboarding_lead === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.onboarding_lead)) x.onboarding_lead = personOf(d.onboarding_lead.toLowerCase());
    });
    if (d.chat_on && chat) await quietly('chat channels', () => chat.ensure(store.get(id), [who.email]));
    const now = store.get(id);
    if (d.onboarding_lead && now.phase === 'onboarding' && now.pages && now.pages.onboarding) {
      const pg = now.pages.onboarding;
      store.update(id, { tab: 'onboarding', page: { ...pg, root: { props: { ...((pg.root && pg.root.props) || {}), ...contactRoot(now.onboarding_lead, 'Onboarding') } } } }, by);
    }
    if (d.onboarding_lead && chat && r.chat) await quietly('chat members', () => chat.ensure(store.get(id), [String(d.onboarding_lead).toLowerCase()]));
    // Turned on after the deal was won: the tab is added now (a room closed
    // because it had neither tab opens again).
    if ((d.onboarding_on === true || d.support_on === true) && isWon(store.get(id))) {
      const cur = store.get(id);
      if (cur.status === 'archived' && cur.outcome === 'won' && cur.phase !== 'onboarding') await reopenRoom(cur, by);
      await toOnboarding(store.get(id), `turned on by ${by}`);
    }
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'library' && !sid && m === 'POST') {
    const d = await json(req);
    const ids = Array.isArray(d.ids) ? d.ids.map(String).slice(0, 40) : [];
    const blocks = await library.blocks(ids, async (item) => libraryLogoToRoom(id, item, by));
    return send(res, 200, { ok: true, blocks, room: view(store.get(id)) });
  }
  if (sub === 'uploads' && sid && m === 'GET') {
    const u = (r.uploads || []).find((x) => x.id === sid);
    if (!u) return send(res, 404, { ok: false, message: 'There\'s no such file.' });
    return serveFile(req, res, { kind: u.mime === 'application/pdf' ? 'pdf' : 'image', mime: u.mime, title: u.name.replace(/\.[a-z0-9]+$/i, '') }, store.uploadPath(id, u.id), { download: true });
  }
  if (sub === 'deal' && sid === 'invoice.pdf' && m === 'GET' && r.deal && r.deal.invoice) {
    if (!fs.existsSync(store.dealPath(id, 'invoice.pdf')) && payment) await payment.pdf(id, r.deal.invoice.id);
    if (!fs.existsSync(store.dealPath(id, 'invoice.pdf'))) return html(res, 200, preparingPage());
    return serveFile(req, res, { kind: 'pdf', title: `Invoice ${r.deal.invoice.number}` }, store.dealPath(id, 'invoice.pdf'), { download: true });
  }
  if (sub === 'payment' && !sid && m === 'GET') return send(res, 200, { ok: true, room: view(await refreshClient(r)) });
  if (sub === 'payment' && sid === 'clients' && m === 'GET') {
    if (!payment) throw new ContentError('Accept and sign isn\'t on, so there\'s no payment.');
    return send(res, 200, { ok: true, clients: await payment.search(new URL(req.url, 'http://x').searchParams.get('q') || '') });
  }
  if (sub === 'payment' && sid === 'check' && m === 'POST') {
    if (payment && r.deal && r.deal.status === 'signed' && r.deal.payment) {
      if (!r.deal.invoice) await payment.invoiceFor(id);
      else await payment.check(store.get(id));
    }
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'payment' && !sid && (m === 'PUT' || m === 'PATCH')) {
    if (!payment) throw new ContentError('Accept and sign isn\'t on, so there\'s no payment.');
    const d = await json(req);
    const locked = r.deal && ['signing', 'signed'].includes(r.deal.status);
    if (d.taxes || d.no_tax) throw new ContentError('The tax comes from the customer\'s group in Invoices: set it there.');
    if (locked && (d.client_id || d.create || typeof d.on === 'boolean')) throw new ContentError(r.deal.status === 'signed' ? 'The deal is signed: its payment stays as it was accepted.' : 'Someone is accepting: clear the acceptance first (Room → Accept and sign).');
    if (typeof d.on === 'boolean') store.edit(id, (x) => { x.payment = { ...(x.payment || {}), on: d.on }; });
    let c = null;
    if (d.create) {
      const who0 = r.people.find((p) => !p.revoked_at && p.email);
      c = await payment.create(String(r.company || r.title).slice(0, 120), who0 ? { name: who0.name, email: who0.email } : null, await payment.currencyId(roomCurrency(r)));
      log(`room ${id}: Invoices client ${c.id} made by ${by}`);
    } else if (d.client_id) c = await payment.client(String(d.client_id));
    if (c) store.edit(id, (x) => { x.payment = { ...(x.payment || {}), on: true, client_id: String(c.id), client_name: c.name, currency_id: c.currency_id, group: c.group, taxes: c.taxes, tax_set: c.tax_set }; });
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'deal' && /^(signed|quote)\.pdf$/.test(sid || '') && m === 'GET' && r.deal) {
    const name = sid === 'signed.pdf' ? 'signed.pdf' : `quote-${r.deal.quote && r.deal.quote.number}.pdf`;
    if (name === 'signed.pdf' && r.deal.status !== 'signed') return html(res, 404, notFoundPage());
    if (name === 'signed.pdf' && !(await signedCopyReady(r, `copy:staff:${id}`))) return html(res, 200, preparingPage());
    return serveFile(req, res, { kind: 'pdf', title: sid === 'signed.pdf' ? `Signed agreement ${r.company}` : `Quote ${r.deal.quote && r.deal.quote.number}` }, store.dealPath(id, name), { download: true });
  }
  if (sub === 'plan' && !sid && (m === 'PUT' || m === 'PATCH')) {
    const d = await json(req);
    const key = String(d.step || '');
    const known = new Set([...planSteps(r.page).map((x) => x.key), ...((r.plan_state || {}).added || []).map((a) => a.id)]);
    if (!known.has(key)) throw new ContentError('That step isn\'t on the plan.');
    store.edit(id, (x) => {
      x.plan_state = { done: {}, added: [], ...(x.plan_state || {}) };
      if (d.done) x.plan_state.done = { ...x.plan_state.done, [key]: { by: who.name, at: store.now(), team: true } };
      else { const { [key]: _, ...rest } = x.plan_state.done; x.plan_state.done = rest; }
    });
    store.appendLog(id, 'plan', { team: who.email, change: `${d.done ? 'ticked off' : 'unticked'} a step` });
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'deal' && sid === 'reset' && m === 'POST') {
    if (r.deal && r.deal.status === 'signed') throw new ContentError('A signed agreement stays signed.');
    if (deal) {
      try { await deal.clear(r); } catch (e) { if (e.user) throw new ContentError(e.message); throw e; }
    } else clearStored(store, id);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'deal' && sid === 'check' && m === 'POST') {
    if (deal) await deal.checkRoom(r);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'chat' && !sid && m === 'GET') {
    return send(res, 200, { ok: true, messages: chat ? chat.history(r) : [] });
  }
  if (sub === 'chat' && !sid && m === 'POST') {
    if (!chat) throw new ContentError('Chat isn\'t connected to Deal rooms.');
    await chat.ensure(r, [who.email]);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'style' && !sid && (m === 'PUT' || m === 'PATCH')) {
    return send(res, 200, { ok: true, room: view(store.style(id, await json(req), by)) });
  }
  if (sub === 'people' && !sid && m === 'POST') {
    const body = await json(req);
    if (!String(body.email || '').trim()) throw new ContentError('Add their email: people open the room link by entering it.');
    const p = store.addPerson(id, body, by);
    return send(res, 201, { ok: true, person: { id: p.id, name: p.name, email: p.email, link: link(r.token) }, live: r.status === 'live' });
  }
  if (sub === 'proposal' && !sid && m === 'GET') return send(res, 200, { ok: true, proposal: proposalDraft(r, who) });
  if (sub === 'proposal' && sid === 'send' && m === 'POST') return send(res, 200, { ok: true, sent: await sendProposal(r, who, await json(req)), room: view(store.get(id)) });
  // Onboarding or Support drafted before the win: published with the room,
  // customers see it once the deal is won.
  if (sub === 'tabs' && !sid && m === 'POST') {
    const d = await json(req);
    const k = String(d.tab || '');
    if (!['onboarding', 'support'].includes(k)) throw new ContentError('The tab is onboarding or support.');
    if (r.status === 'archived') throw new ContentError('This room is closed. Reopen it first.');
    // again: the tab starts over, from the built-in page in the team's
    // layout, else from the layout (or the built-in page without one).
    if (d.again === true && (r.pages || {})[k]) {
      const person = { email: (((r.pages[k].root || {}).props || {}).contact_email) || r.owner.email, name: (((r.pages[k].root || {}).props || {}).contact_name) || r.owner.name };
      let page;
      if (r.kind === 'layout') {
        page = pageFrom(k === 'onboarding' ? BUILT_IN.find((t) => t.id === 'onboarding') : SUPPORT, { owner: person, company: '{company}' });
        if (k === 'support' && helpdesk) supportWithHelpdesk(page);
      } else page = draftTab(r, k, person).page;
      page.root = { props: { ...((r.pages[k].root || {}).props || {}), ...((page.root || {}).props || {}), contact_name: person.name, contact_email: person.email } };
      store.update(id, { tab: k, page }, by);
      const lay = store.layoutFor(r.template);
      if (r.kind !== 'layout') store.edit(id, (x) => { const o = { ...(x.tab_origin || {}) }; if (lay && lay.pages && lay.pages[k]) delete o[k]; else o[k] = originOf(x.pages[k]); x.tab_origin = o; });
      log(`room ${id}: ${k} tab started again by ${by}`);
      return send(res, 200, { ok: true, room: view(store.get(id)) });
    }
    if ((r.pages || {})[k]) return send(res, 200, { ok: true, room: view(r) });
    const dr = draftTab(r, k, k === 'onboarding' ? (r.onboarding_lead || r.owner) : (team.teams().support[0] ? personOf(team.teams().support[0]) : r.owner));
    store.addTab(id, k, dr.page);
    if (!dr.layout) store.edit(id, (x) => { x.tab_origin = { ...(x.tab_origin || {}), [k]: originOf(x.pages[k]) }; });
    log(`room ${id}: ${k} tab drafted by ${by}`);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'link' && sid === 'reset' && m === 'POST') {
    const out = store.resetLink(id);
    log(`room ${id}: link reset by ${by}`);
    store.appendLog(id, 'access', { event: 'link reset', by });
    return send(res, 200, { ok: true, room: view(out) });
  }
  if (sub === 'outcome' && !sid && m === 'POST') {
    const d = await json(req);
    const what = String(d.outcome || '');
    if (what === 'reopen') { await reopenRoom(r, by); return send(res, 200, { ok: true, room: view(store.get(id)) }); }
    if (!['won', 'lost', 'close'].includes(what)) throw new ContentError('The outcome is won, lost, close or reopen.');
    if (r.status === 'archived') throw new ContentError('This room is closed. Reopen it first.');
    let note = '';
    if (what !== 'close' && crm && r.crm_opportunity_id) {
      const stage = what === 'won' ? crm.won[0] : crm.lost[0];
      if (stage && await crm.setStage(r.crm_opportunity_id, stage).catch(() => false)) noteStage(r, stage);
      else note = `The CRM has no ${stage || what} stage: set the deal yourself.`;
    }
    if (what === 'won') await toOnboarding(store.get(id), `marked won by ${by}`);
    else {
      if (chat && r.chat && r.chat.team_channel_id) await chat.post(store.get(id), `**${what === 'lost' ? 'Lost' : 'Closed'}**, by ${by}. These channels are archived; if the customer writes later, the channel comes back with their message.`, { team: true }).catch((e) => log(`outcome post: ${e.message}`));
      closeRoom(store.get(id), by, what === 'lost' ? `the deal was marked lost by ${by}` : `${by} closed it`, what === 'lost' ? 'lost' : '');
    }
    return send(res, 200, { ok: true, room: view(store.get(id)), note });
  }
  // A block on a tab marked "keep as is": not flagged until its text changes.
  if (sub === 'ready' && !sid && m === 'POST') {
    const d = await json(req);
    const tab = d.tab === 'support' ? 'support' : 'onboarding';
    const b = ((r.pages || {})[tab] || { content: [] }).content.find((x) => x.props && x.props.id === d.block);
    if (!b) throw new ContentError('That block isn\'t on the tab any more.');
    store.edit(id, (x) => { x.tab_kept = { ...(x.tab_kept || {}), [tab]: { ...((x.tab_kept || {})[tab] || {}), [d.block]: textHash(b) } }; });
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'onboarding' && !sid && m === 'POST') {
    if (!isWon(r)) throw new ContentError('The deal isn\'t won yet: mark it with /room won in its Chat channel, or sign it in the room.');
    if (r.status === 'archived') throw new ContentError('Reopen the room first.');
    if (!onboardingOn(r) && !supportOn(r)) store.edit(id, (x) => { x.onboarding_on = true; x.support_on = true; });
    await toOnboarding(store.get(id), `started by ${by}`);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'invites' && sid && m === 'POST') {
    const inv = (r.invites || []).find((i) => i.id === sid && i.status === 'pending');
    if (!inv) throw new ContentError('That invitation isn\'t waiting any more.');
    const d = await json(req);
    if (d.approve) await addInvited(r, inv, inv.by_name, by);
    store.edit(id, (x) => { const i = x.invites.find((y) => y.id === sid); i.status = d.approve ? 'approved' : 'declined'; i.decided_by = by; i.decided_at = store.now(); });
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'people' && sid && m === 'DELETE') {
    store.revokePerson(id, sid, by);
    if (chat) chat.kick(id, sid);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'files' && !sid && m === 'POST') {
    const out = await upload(req, id, q, by);
    log(`room ${id}: ${out.file.kind} ${out.file.id} (${out.file.size} bytes) from ${by}`);
    return send(res, 201, { ok: true, file: out.file, room: view(out.room) });
  }
  if (sub === 'files' && sid && (m === 'PUT' || m === 'PATCH')) {
    const d = await json(req);
    if (Number.isInteger(d.position)) store.moveFile(id, sid, d.position);
    return send(res, 200, { ok: true, room: view(store.updateFile(id, sid, d, by)) });
  }
  if (sub === 'files' && sid && m === 'DELETE') return send(res, 200, { ok: true, room: view(store.removeFile(id, sid, by)) });
  if (sub === 'publish' && m === 'POST') {
    const d = await json(req);
    const hard = paymentGaps(await refreshClient(r));
    if (hard.length) return send(res, 409, { ok: false, not_ready: [...hard, ...notReady(r)], message: 'Payment is on, so the room can\'t be published until the customer and their tax are set under Room → Payment.' });
    const gaps = notReady(r);
    if (gaps.length && d.force !== true) return send(res, 409, { ok: false, not_ready: gaps, message: `The ${[...new Set(gaps.map((g) => (g.tab === 'support' ? 'Support' : 'Onboarding')))].join(' and ')} tab${new Set(gaps.map((g) => g.tab)).size > 1 ? 's aren\'t' : ' isn\'t'} ready to share yet.` });
    const v = store.publish(id, d.note, by);
    log(`room ${id} published v${v.version} by ${by}`);
    if (v.phase === 'onboarding' && v.pages && v.pages.onboarding && !r.onboarding_announced && !awaitingPay(r) && !(r.tabs_hidden || []).includes('onboarding')) quietly('onboarding emails', () => announceOnboarding(store.get(id), v));
    if (crm && r.crm_opportunity_id) {
      quietly('CRM after publish', async () => {
        const moved = await crm.onPublish(r.crm_opportunity_id);
        const names = r.people.filter((p) => !p.revoked_at).map((p) => p.name).join(', ') || 'nobody yet';
        await crm.note({ opportunity: r.crm_opportunity_id }, `Deal room published (version ${v.version})`,
          msg.publishedNote(r.title, manageUrl(r), names, v.note, moved, who.name));
        if (moved) store.edit(id, (x) => { x.crm_deal = { ...(x.crm_deal || {}), stage: moved.to }; });
      });
    }
    return send(res, 200, { ok: true, version: v.version, room: view(store.get(id)) });
  }
  if (sub === 'discard' && m === 'POST') {
    const out = store.discard(id, by);
    log(`room ${id} unpublished changes discarded by ${by}`);
    return send(res, 200, { ok: true, room: view(out) });
  }
  if (sub === 'archive' && m === 'POST') {
    const out = store.archive(id, by);
    hooks.archived.forEach((f) => quietly('after archive', () => f(store.get(id))));
    return send(res, 200, { ok: true, room: view(out) });
  }
  if (sub === 'reopen' && m === 'POST') {
    await reopenRoom(store.get(id), by);
    return send(res, 200, { ok: true, room: view(store.get(id)) });
  }
  if (sub === 'versions' && m === 'GET') return send(res, 200, { ok: true, versions: store.versions(id) });
  if (sub === 'activity' && m === 'GET') {
    const names = Object.fromEntries(r.people.map((p) => [p.id, p.name]));
    const visits = store.readLog(id, 'visits', { limit: 50 }).reverse().map((e) => ({ at: e.at, name: names[e.person] || 'Someone removed', browser: e.browser || '', place: e.place || '', ip: e.ip || '' }));
    const proposals = store.readLog(id, 'proposals', { limit: 50 }).reverse().map((e) => ({ at: e.at, by: e.by_name || e.by, via: e.via, to: e.to, subject: e.subject }));
    return send(res, 200, { ok: true, activity: { ...store.activity(id), visits, proposals } });
  }
  return send(res, 404, { ok: false, message: 'Not found.' });
}

function managePages(req, res, who, parts) {
  if (parts.length === 1) return html(res, 200, managePage({ title: 'Deal rooms', user: who.email, appearance: looks.get(who.email) }));
  const r = parts[1] === 'rooms' && parts[2] ? store.get(parts[2]) : null;
  if (!r) return html(res, 404, notFoundPage());
  if (parts.length === 3) return html(res, 200, editorPage({ title: `${r.title} · Deal rooms`, roomId: r.id, user: who.email, seller: SELLER, appearance: looks.get(who.email) }), EDITOR_CSP);
  // preview: the draft. published: the version customers see now, for the
  // heat map. Neither is tracked.
  const pv = parts[3] === 'published' && r.version ? store.version(r.id, r.version) : null;
  if (parts[3] === 'preview' || pv) {
    const seg = parts[3];
    // Drafted tabs show in the preview, before the win too; a layout shows only its tabs.
    const layout = r.kind === 'layout';
    const drafted = !pv && !!(r.pages && (r.pages.onboarding || r.pages.support));
    const v = pv ? { ...pv, phase: pv.phase || 'sales', pages: pv.pages || null } : { version: r.version, title: r.title, company: r.company, owner: r.owner, page: r.page, files: r.files, phase: drafted ? 'onboarding' : r.phase, pages: r.pages || null };
    const base = `/manage/rooms/${r.id}`;
    const tab = new URL(req.url, 'http://x').searchParams.get('tab') || (layout || r.phase === 'onboarding' ? '' : 'proposal');
    const note = pv ? `Version ${pv.version}: what customers see now. Nothing is tracked.`
      : layout ? 'Preview of a tab layout: each room gets its own copy, with {company} as the customer\'s name.'
        : tab !== 'proposal' && drafted && !isWon(r) ? 'Preview: the customer sees this tab once the deal is won. Nothing is tracked.' : '';
    const fileUrl = (fid, viewIt) => `${base}/${seg}/f/${fid}${viewIt ? '/view' : ''}`;
    if (parts.length === 5 && parts[4] === 'design.css') return css(res, roomCss(v, fileUrl));
    if (parts[4] === 'x' && parts[5] && parts.length === 6) {
      const b = [v.page, ...Object.values(v.pages || {})].map((p) => p && findBlock(p, parts[5])).find(Boolean);
      return b && b.type === 'html' && (b.props.code || b.props.css || b.props.js) ? serveCode(res, b.props) : html(res, 404, notFoundPage());
    }
    if (parts.length === 4) return html(res, 200, roomPage({ v: { ...v, files: withSizes(r.id, v.files) }, seller: SELLER, people: customers(r), url: fileUrl, preview: true, previewNote: note, live: { chat: chatOn(r) && !layout }, hidden: layout ? ['proposal'] : isWon(r) || pv ? r.tabs_hidden || [] : [], tab, tabUrl: (t) => `${base}/${seg}?tab=${t}`, codeUrl: (bid) => `${base}/${seg}/x/${bid}`, css: roomCss(v, fileUrl) ? `${base}/${seg}/design.css` : '',
      payment: payment && !layout ? payment.forPage(r, `/api/rooms/${r.id}/deal/invoice.pdf`) : null, payOther: team.teams().pay_other, tax: layout ? null : taxFor(r) }));
    if (parts[4] === 'f' && parts[5]) {
      const file = versionFile(v, parts[5]);
      if (!file) return html(res, 404, notFoundPage());
      if (parts[6] === 'view') return html(res, 200, viewerPage({ v, file, seller: SELLER, back: `${base}/${seg}${tabQuery(req)}#files`, raw: `${base}/${seg}/f/${file.id}` }));
      return serveFile(req, res, file, store.filePath(r.id, file.id), { download: new URL(req.url, 'http://x').searchParams.has('download'), immutable: true });
    }
  }
  return html(res, 404, notFoundPage());
}

// --- server -------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    if (parts[0] === 'a' && parts.length === 2 && ASSETS[parts[1]] && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': `${ASSETS[parts[1]]}; charset=utf-8`, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return fs.createReadStream(path.join(here, 'public', parts[1])).pipe(res);
    }
    if (parts[0] === 'r' && parts[1]) return await customer(req, res, parts[1], parts.slice(2));
    // /x/<room>/<version>/<block>/<signature>: a published HTML block.
    if (parts[0] === 'x' && parts.length === 5 && req.method === 'GET') {
      if (!allowed(`ip:${req.headers['x-forwarded-for'] || req.socket.remoteAddress}`, 600)) return send(res, 429, 'too many requests');
      const [, rid, ver, bid, sig] = parts;
      const r = store.get(rid);
      const v = r && r.status === 'live' && /^\d+$/.test(ver) ? store.version(rid, Number(ver)) : null;
      const b = v && KEY && same(sig, sign(rid, ver, bid)) ? findBlock(v.page, bid) : null;
      return b && b.type === 'html' && (b.props.code || b.props.css || b.props.js) ? serveCode(res, b.props) : html(res, 404, notFoundPage());
    }
    if (parts[0] === 'hooks' && parts[1] === 'chat' && parts.length === 2 && req.method === 'POST') return await chatCommand(req, res);
    if (parts[0] === 'hooks' && parts[1] === 'helpdesk' && parts.length === 2 && req.method === 'POST') {
      const raw = await readBody(req, 512 * 1024);
      if (!helpdesk || !signedBy(raw, req.headers['x-libredesk-signature'], env.ROOMS_HELPDESK_WEBHOOK_SECRET || '')) return send(res, 403, { ok: false });
      try { helpdesk.received(JSON.parse(raw)); } catch (e) { log(`help desk webhook: ${e.message}`); }
      return send(res, 200, { ok: true });
    }
    if (parts[0] === 'manage' || parts[0] === 'api') {
      const who = staff(req);
      if (!who) return send(res, 403, { ok: false, message: 'Forbidden.' });
      // A person's Appearance, sent by the workspace's flows with the key.
      if (parts[0] === 'api' && parts[1] === 'appearance' && parts.length === 2 && req.method === 'PUT') {
        if (crossSite(req)) return send(res, 403, { ok: false, message: 'That request came from another site.' });
        return send(res, 200, { ok: true, mode: looks.set(who.email, await json(req)) });
      }
      if (!who.ok) return parts[0] === 'api' ? send(res, 403, { ok: false, message: 'Deal rooms are for people with the CRM in People.' }) : html(res, 403, noAccessPage());
      if (parts[0] === 'api' && crossSite(req)) return send(res, 403, { ok: false, message: 'That request came from another site.' });
      if (parts[0] === 'api') return await api(req, res, who, parts, url.searchParams);
      return managePages(req, res, who, parts);
    }
    // The bare address (behind the sign-in at Caddy) opens the room list.
    if (url.pathname === '/') { res.writeHead(302, { Location: '/manage', 'Cache-Control': 'no-store' }); return res.end(); }
    return send(res, 404, 'not found');
  } catch (e) {
    if (e instanceof ContentError) return send(res, e.status || 400, { ok: false, message: e.userMessage });
    if (e.status === 413) return send(res, 413, { ok: false, message: 'Too large.' });
    log('error:', e.message);
    if (!res.headersSent) send(res, 500, { ok: false, message: 'Something went wrong.' });
  }
});

if (!HOST) {
  console.error('ROOMS_HOST must be set');
  process.exit(1);
}
// A customer started accepting and hasn't signed ACCEPT_MIN minutes later.
if (deal) {
  timers.on('accept', async (d) => {
    const now = store.get(d.room);
    const person = now && now.people.find((x) => x.id === d.person);
    if (!person || !deal.reminderDue(now, d, (ACCEPT_MIN - 1) * 60_000)) return;
    await signals.fire(now, 'accept', { person, title: `${d.by} started accepting and hasn't signed`, body: `${d.by} chose ${d.option} (${d.total} ${d.currency}) ${ACCEPT_MIN} minutes ago and hasn't signed the agreement. A quick call can help.` });
  });
}

server.requestTimeout = 30 * 60_000;
server.listen(PORT, () => {
  log(`listening on :${PORT} for https://${HOST}; CRM ${crm ? 'on' : 'off'}; chat ${chat ? 'on' : 'off'}; accept and sign ${deal ? 'on' : 'off'}; email ${mail ? 'on' : 'off'}; Booking hours ${booking ? 'on' : 'off'}; help desk ${helpdesk ? 'on' : 'off'}`);
  if (env.ROOMS_SALES_SETUP_FILE && !fs.existsSync(env.ROOMS_SALES_SETUP_FILE)) log(`Sales setup: none at ${env.ROOMS_SALES_SETUP_FILE}; sellers' own hours are used`);
  timers.start();
  if (booking) booking.start();
  if (chat) {
    chat.listen();
    // Sets every room's channel names and sidebar sections.
    quietly('chat names', async () => { for (const r of store.list()) if (r.chat && r.chat.channel_id && r.status !== 'archived') await chat.sync(r); });
  }
  if (deal) setInterval(() => quietly('deal sweep', async () => { await deal.sweep(); if (payment) await payment.sweep(); }), Number(env.ROOMS_SIGN_SWEEP_MS || 60_000)).unref();
  if (crm) {
    quietly('CRM field', () => crm.ensureRoomField());
    setInterval(() => quietly('CRM sweep', crmSweep), Number(env.ROOMS_CRM_SWEEP_MS || 5 * 60_000)).unref();
  }
});
