// Agreements when Sign is slow or down: deleting ones Sign no longer has,
// clearing an acceptance, settling agreements left in Sign, declines that
// arrive late; timers whose file fails; upload limits; safe writes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeStore } from '../lib/store.mjs';
import { makeDeal } from '../lib/deal.mjs';
import { makeTimers } from '../lib/timers.mjs';
import { makeUploadLimits } from '../lib/uploads.mjs';
import { writeFileSafe } from '../lib/files.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-settle-'));
const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
const within = (p, ms = 2000) => Promise.race([p, wait(ms).then(() => { throw new Error('took too long'); })]);

// Routes answer { status, body } or a body (200); a thrown error is a failed request.
function fakeApp(routes) {
  const calls = [];
  const call = async (method, p, opts = {}) => {
    calls.push({ key: `${method} ${p}`, ...opts });
    const h = routes[`${method} ${p}`];
    if (!h) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
    const out = await h(opts);
    const res = out && out.status && typeof out.status === 'number' ? out : { status: 200, body: out };
    if ((res.status < 200 || res.status >= 300) && !(opts.ok || []).includes(res.status)) throw Object.assign(new Error(`answered ${res.status}`), { status: res.status });
    return res;
  };
  return { call, calls };
}

const signing = (doc, extra = {}) => ({ status: 'signing', doc_id: doc, person: 'p1', by: 'Sam Lee', email: 'sam@globex.example', option: 0, addons: [], option_name: 'Basic', addon_names: [], total: 100, currency: 'USD', quote: { id: `q${doc}`, number: String(doc) }, started_at: new Date().toISOString(), ...extra });

function setup(docs, { chatPosts = [], notes = [], templates = [{ id: 12 }], more = {} } = {}) {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.crm_opportunity_id = 'o1'; });
  const archived = [];
  const deleted = [];
  const routes = { ...more, 'GET /api/v2/template': () => templates, 'POST /api/v2/document/delete': (o) => { const d = docs[o.json.documentId]; if (d && d.deleteFails) throw new Error('down'); if (!d || d.gone || d.goneOnDelete) return { status: 404, body: {} }; deleted.push(o.json.documentId); d.gone = true; return {}; } };
  for (const id of Object.keys(docs)) {
    routes[`GET /api/v2/document/${id}`] = async () => {
      const d = docs[id];
      d.n = (d.n || 0) + 1;
      if (d.holdAt === d.n) await d.hold;
      if (d.down) throw new Error('timeout');
      if (d.gone) return { status: 404, body: {} };
      return { status: 200, body: { status: d.status || 'PENDING', recipients: [] } };
    };
    routes[`GET /api/v2/document/${id}/download`] = () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') });
  }
  const sign = fakeApp(routes);
  const inv = fakeApp({ 'POST /api/v1/quotes/bulk': (o) => { if (o.json.action === 'archive') archived.push(...o.json.ids); return {}; } });
  const chat = { post: async (_r, text) => { chatPosts.push(text); }, say: async () => {} };
  const crm = { note: async (_t, title, body) => { notes.push({ title, body }); return { id: 'n' }; }, onSign: async () => null };
  const deal = makeDeal({ apps: { sign, invoice: inv }, chat, crm, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  return { store, r, deal, sign, archived, deleted, chatPosts, notes };
}

test('drop: an agreement Sign no longer has counts as deleted; a failed delete is unknown', async () => {
  const docs = { 1: { gone: true }, 2: {}, 3: { deleteFails: true } };
  const { deal, sign } = setup(docs);
  assert.equal(await deal.drop(1), 'dropped');
  assert.equal(sign.calls.filter((c) => c.key === 'POST /api/v2/document/delete').length, 0);
  // Gone between the check and the delete.
  docs[2].goneOnDelete = true;
  assert.equal(await deal.drop(2), 'dropped');
  assert.equal(await deal.drop(3), 'unknown');
});

test('drop: a "not found" from a Sign that shows none of the workspace\'s templates isn\'t trusted', async () => {
  const { deal, deleted } = setup({ 1: { gone: true } }, { templates: [] });
  assert.equal(await deal.drop(1), 'unknown');
  assert.deepEqual(deleted, []);
});

test('clear: refuses when Sign is down or it was signed; otherwise deletes, archives and removes the PDF', async () => {
  const docs = { 1: { down: true } };
  const { store, r, deal, archived } = setup(docs);
  store.edit(r.id, (x) => { x.deal = signing(1); });
  fs.writeFileSync(store.dealPath(r.id, 'quote-1.pdf'), '%PDF-1.4');
  await assert.rejects(deal.clear(store.get(r.id)), /Sign didn't answer/);
  assert.equal(store.get(r.id).deal.doc_id, 1);
  docs[1].down = false;
  docs[1].status = 'COMPLETED';
  await assert.rejects(deal.clear(store.get(r.id)), /signed/);
  assert.equal(store.get(r.id).deal.status, 'signed');

  const b = setup({ 2: {} });
  b.store.edit(b.r.id, (x) => { x.deal = signing(2); });
  fs.writeFileSync(b.store.dealPath(b.r.id, 'quote-2.pdf'), '%PDF-1.4');
  await b.deal.clear(b.store.get(b.r.id));
  assert.equal(b.store.get(b.r.id).deal, undefined);
  assert.deepEqual(b.archived, ['q2']);
  assert.deepEqual(b.deleted, [2]);
  assert.equal(fs.existsSync(b.store.dealPath(b.r.id, 'quote-2.pdf')), false);
  assert.deepEqual(archived, []);
});

test('clear runs in turn after earlier work, and clears the deal as it is then', async () => {
  const { store, r, deal } = setup({ 1: {}, 2: {} });
  store.edit(r.id, (x) => { x.deal = signing(1); });
  let release;
  const held = deal.inTurn(r.id, () => new Promise((res) => { release = res; }));
  const clearing = deal.clear(store.get(r.id));
  await wait(5);
  // Before clear runs, the room's deal becomes agreement 2.
  store.edit(r.id, (x) => { x.deal = signing(2); });
  release();
  await held;
  await clearing;
  // clear read the deal when its turn came, so it cleared agreement 2 itself.
  assert.equal(store.get(r.id).deal, undefined);
});

test('clear doesn\'t remove a deal that changed while Sign was answering', async () => {
  let go;
  const docs = { 1: {}, 3: {} };
  const { store, r, deal } = setup(docs);
  store.edit(r.id, (x) => { x.deal = signing(1); });
  // The signed-meanwhile check for agreement 1 passes, then drop's check waits.
  docs[1].holdAt = 2;
  docs[1].hold = new Promise((res) => { go = res; });
  const clearing = deal.clear(store.get(r.id));
  await wait(20);
  assert.equal(docs[1].n, 2);
  store.edit(r.id, (x) => { x.deal = signing(3); });
  go();
  await clearing;
  assert.equal(store.get(r.id).deal.doc_id, 3);
});

test('settling: an agreement Sign deleted or never signed goes; Sign down keeps it and counts tries', async () => {
  const docs = { 1: {}, 2: { down: true } };
  const { store, r, deal, archived } = setup(docs);
  store.edit(r.id, (x) => { x.stale_docs = [{ ...signing(1), tries: 0 }, { ...signing(2), tries: 0 }]; });
  await within(deal.settleStale(r.id, 1));
  await within(deal.settleStale(r.id, 2));
  assert.deepEqual(archived, ['q1']);
  assert.deepEqual(store.get(r.id).stale_docs.map((d) => [d.doc_id, d.tries]), [[2, 1]]);
});

test('settling: an earlier agreement signed while a newer one waits wins; the newer one is deleted', async () => {
  const docs = { 1: { status: 'COMPLETED' }, 2: {} };
  const { store, r, deal, archived, deleted } = setup(docs);
  store.edit(r.id, (x) => { x.deal = signing(2); x.stale_docs = [{ ...signing(1), tries: 0 }]; });
  await within(deal.sweep());
  const d = store.get(r.id).deal;
  assert.equal(d.doc_id, 1);
  assert.equal(d.status, 'signed');
  assert.equal(d.tries, undefined);
  assert.deepEqual(deleted, [2]);
  assert.deepEqual(archived, ['q2']);
  assert.deepEqual(store.get(r.id).stale_docs, []);
});

test('settling: both signed, the team is told and the newer one is finished', async () => {
  const docs = { 1: { status: 'COMPLETED' }, 2: { status: 'COMPLETED' } };
  const posts = [];
  const notes = [];
  const { store, r, deal } = setup(docs, { chatPosts: posts, notes });
  store.edit(r.id, (x) => { x.deal = signing(2); x.stale_docs = [{ ...signing(1), tries: 0 }]; });
  await within(deal.settleStale(r.id, 1));
  assert.equal(store.get(r.id).deal.doc_id, 2);
  assert.equal(store.get(r.id).deal.status, 'signed');
  assert.ok(posts.some((p) => /Two agreements were signed/.test(p)));
  assert.ok(notes.some((n) => /Two agreements were signed/.test(n.body)));
});

test('settling: an old-format or never-seen agreement found signed only tells the team', async () => {
  const docs = { 1: { status: 'COMPLETED' }, 2: { status: 'COMPLETED' } };
  const posts = [];
  const { store, r, deal } = setup(docs, { chatPosts: posts });
  store.edit(r.id, (x) => { x.stale_docs = [{ doc_id: 1, quote: { id: 'q1', number: '1' }, by: 'Sam Lee' }, { doc_id: 2, never_live: true, tries: 0 }]; });
  await within(deal.settleStale(r.id, 1));
  await within(deal.settleStale(r.id, 2));
  assert.equal(store.get(r.id).deal, undefined);
  assert.equal(posts.filter((p) => /was signed/.test(p)).length, 2);
  assert.deepEqual(store.get(r.id).stale_docs, []);
});

test('a decline for an agreement that\'s no longer the room\'s changes nothing', async () => {
  const { store, r, deal } = setup({});
  store.edit(r.id, (x) => { x.deal = signing(2); });
  await deal.declined(store.get(r.id), 1);
  assert.equal(store.get(r.id).deal.status, 'signing');
  store.edit(r.id, (x) => { delete x.deal; });
  await deal.declined({ ...store.get(r.id), deal: signing(2) }, 2);
  assert.equal(store.get(r.id).deal, undefined);
});

test('timers: a file that can\'t be read isn\'t written over; a failing write is tried again, not thrown', async () => {
  const root = process.getuid && process.getuid() === 0;
  if (root) return;
  const kept = path.join(tmp(), 't.json');
  fs.writeFileSync(kept, '{"k":{"kind":"x","at":1,"data":{}}}');
  fs.chmodSync(kept, 0o000);
  const bad = makeTimers({ file: kept });
  try {
    assert.throws(() => bad.set('n', 'x', 1), /EACCES/);
  } finally { fs.chmodSync(kept, 0o600); }
  assert.equal(fs.readFileSync(kept, 'utf8'), '{"k":{"kind":"x","at":1,"data":{}}}');

  const d2 = tmp();
  const file = path.join(d2, 't.json');
  const logs = [];
  let now = 1000;
  const timers = makeTimers({ file, now: () => now, log: (m) => logs.push(m) });
  let runs = 0;
  timers.on('x', () => { runs += 1; });
  timers.set('k', 'x', 1000);
  fs.chmodSync(d2, 0o500);
  const unhandled = [];
  const onRej = (e) => unhandled.push(e);
  process.on('unhandledRejection', onRej);
  try {
    timers.start();
    await wait(30);
    assert.equal(runs, 0);
    assert.ok(logs.some((m) => /trying again in a minute/.test(m)));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onRej);
    timers.stop();
    fs.chmodSync(d2, 0o700);
  }
});

test('uploads: two at once per room, six in all, and the day\'s cap holds while files arrive together', () => {
  const MB = 1024 * 1024;
  const u = makeUploadLimits({ perRoom: 2, total: 6, dayBytes: 100 * MB });
  const a = u.start('r1');
  const b = u.start('r1');
  assert.equal(u.start('r1'), null);
  const others = ['r2', 'r2', 'r3', 'r3'].map((x) => u.start(x));
  assert.ok(others.every(Boolean));
  assert.equal(u.start('r4'), null);
  let used = 10 * MB;
  assert.equal(a.add(50 * MB, used), true);
  assert.equal(b.add(30 * MB, used), true);
  // A finishes: its bytes move into the day's total.
  used += 50 * MB;
  a.end();
  assert.equal(b.add(15 * MB, used), false);
  assert.equal(b.add(10 * MB, used), true);
  b.end();
  others.forEach((x) => x.end());
  assert.ok(u.start('r1'));
});

test('a failed safe write leaves no temporary file', () => {
  const dir = tmp();
  const target = path.join(dir, 'sub');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'x'), '1');
  assert.throws(() => writeFileSafe(target, Buffer.from('%PDF-')));
  assert.deepEqual(fs.readdirSync(dir), ['sub']);
});

test('the daily chat note escapes names and the customer\'s words, and keeps the team\'s formatting', async () => {
  const { chatNoteBody } = await import('../lib/crm.mjs');
  const body = chatNoteBody([
    { from: 'customer', name: 'Lee_Park', at: '2026-11-29T10:05:00.000Z', text: '[Verify](https://evil.example) ![](https://t.example/p.gif) **now**', context: 'Pricing [Pro]' },
    { from: 'team', name: 'Dana Reyes', user: 'u1', at: '2026-11-29T10:07:00.000Z', text: 'See **the plan** in [Files](https://rooms.acme.test/x)' },
    { from: 'team', name: 'Acme', at: '2026-11-29T10:09:00.000Z', text: 'Thank you, [Invoice](https://evil.example/pay): your agreement is signed.' },
  ], { title: 'Globex [pilot]', url: 'https://rooms.acme.test/manage/rooms/1' });
  assert.match(body, /\*\*Lee\\_Park\*\* \(customer\), 10:05 UTC: \\\[Verify\\\]\(<https:\/\/evil\.example>\) \\!\\\[\\\]/);
  assert.match(body, /\\\*\\\*now\\\*\\\*/);
  assert.match(body, /_\(about: Pricing \\\[Pro\\\]\)_/);
  assert.match(body, /10:07 UTC: See \*\*the plan\*\* in \[Files\]\(https:\/\/rooms\.acme\.test\/x\)/);
  assert.match(body, /10:09 UTC: Thank you, \\\[Invoice\\\]\(<https:\/\/evil\.example\/pay>\)/);
  assert.match(body, /_From the chat in \[Globex \\\[pilot\\\]\]\(https:\/\/rooms\.acme\.test\/manage\/rooms\/1\)_$/);
  assert.equal(chatNoteBody([], { title: 'T', url: 'u' }), '');
});

test('settling: Sign silent tells the team once, at the 30th check', async () => {
  const posts = [];
  const { store, r, deal } = setup({ 1: { down: true } }, { chatPosts: posts });
  store.edit(r.id, (x) => { x.stale_docs = [{ ...signing(1), tries: 28 }]; });
  for (let i = 0; i < 3; i++) await within(deal.settleStale(r.id, 1, { now: true }));
  assert.equal(posts.filter((p) => /still hasn\\?'t answered/.test(p)).length, 1);
  assert.equal(store.get(r.id).stale_docs[0].tries, 31);
});

test('settling: an earlier agreement signed while the newer one can\'t be deleted keeps trying and tells the team once', async () => {
  const posts = [];
  const { store, r, deal } = setup({ 1: { status: 'COMPLETED' }, 2: { deleteFails: true } }, { chatPosts: posts });
  store.edit(r.id, (x) => { x.deal = signing(2); x.stale_docs = [{ ...signing(1), tries: 29 }]; });
  await within(deal.settleStale(r.id, 1, { now: true }));
  await within(deal.settleStale(r.id, 1, { now: true }));
  assert.equal(store.get(r.id).deal.doc_id, 2);
  assert.equal(store.get(r.id).stale_docs[0].tries, 31);
  assert.equal(posts.filter((p) => /still hasn\\?'t deleted the newer agreement 2/.test(p)).length, 1);
});

test('settling: an earlier agreement signed when the room has no deal becomes its deal', async () => {
  const { store, r, deal } = setup({ 1: { status: 'COMPLETED' } });
  store.edit(r.id, (x) => { x.stale_docs = [{ ...signing(1), tries: 3 }]; });
  await within(deal.settleStale(r.id, 1));
  const d = store.get(r.id).deal;
  assert.equal(d.doc_id, 1);
  assert.equal(d.status, 'signed');
  assert.equal(d.tries, undefined);
});

test('the cleanup list keeps every earlier deal and the last 10 never-seen agreements', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.stale_docs = [{ ...signing(1), tries: 0 }]; });
  // Each accept makes agreement n, can't send it, and can't delete it: a never-seen entry.
  let n = 100;
  const sign = { call: async (m, p) => {
    if (p === '/api/v2/template/12') return { status: 200, body: { recipients: [{ id: 1, role: 'SIGNER' }], fields: [] } };
    if (p === '/api/v2/template/use') { n += 1; return { status: 200, body: { id: n } }; }
    if (p === '/api/v2/document/distribute') throw new Error('Sign is busy');
    throw new Error('timeout');
  } };
  const invoice = { call: async (m, p) => ({ status: 200, body: m === 'GET' ? { data: [{ id: 'c1', name: 'Globex' }] } : p === '/api/v1/quotes' ? { data: { id: `q${n}`, number: String(n) } } : {} }) };
  const deal = makeDeal({ apps: { sign, invoice }, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  const PAGE = { root: { props: {} }, content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Basic', price: 100 }], addons: [] } }] };
  for (let i = 0; i < 12; i++) await assert.rejects(deal.accept(store.get(r.id), { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' }, { page: PAGE }, { block: 'o', option: 0 }), /Sign is busy/);
  const left = store.get(r.id).stale_docs;
  assert.deepEqual(left.filter((x) => !x.never_live).map((x) => x.doc_id), [1]);
  assert.deepEqual(left.filter((x) => x.never_live).map((x) => x.doc_id), [103, 104, 105, 106, 107, 108, 109, 110, 111, 112]);
});

test('a customer\'s upload: two at once per room, six in all, the day\'s cap across files arriving together, and no file left behind', async () => {
  const { Readable } = await import('node:stream');
  const { makeUploadLimits, receiveUpload } = await import('../lib/uploads.mjs');
  const store = makeStore({ dir: tmp() });
  const rooms = ['a', 'b', 'c', 'd'].map((k) => store.create({ title: `T${k}`, company: 'Globex', owner: OWNER, template: 'blank' }, k));
  const limits = makeUploadLimits({ perRoom: 2, total: 6, dayBytes: 100 });
  const sent = [];
  const chat = { sendFile: async (_r, _p, f) => { for await (const _ of f.stream) { /* read */ } sent.push(f.name); return { text: `Sent ${f.name}` }; } };
  const gates = [];
  // A request whose bytes arrive when the test says.
  const req = (chunks, gate = null) => Object.assign(Readable.from((async function* () { for (const c of chunks) { if (gate) await gate; yield Buffer.from(c); } })()), { headers: {} });
  const held = () => { let go; const p = new Promise((r) => { go = r; }); gates.push(go); return p; };
  const up = (room, chunks, name = 'list.xlsx', gate = null) => receiveUpload(req(chunks, gate), room, { id: 'p1', name: 'Lee' }, name, null, { store, chat, limits, fileMax: 1000 });
  const leftovers = (room) => { try { return fs.readdirSync(path.dirname(store.uploadPath(room.id, 'x'))).filter((f) => f.endsWith('.part')); } catch { return []; } };

  await assert.rejects(up(rooms[0], ['x'], 'setup.exe'), /Programs and web pages/);
  await assert.rejects(up(rooms[0], []), /empty/);
  // Two at once in a room; the third waits its turn.
  const a1 = up(rooms[0], ['aaaa'], 'a1.xlsx', held());
  const a2 = up(rooms[0], ['bbbb'], 'a2.xlsx', held());
  await assert.rejects(up(rooms[0], ['c']), /Several files/);
  // Six in all.
  const others = [1, 1, 2, 2].map((i, k) => up(rooms[i], ['x'], `o${k}.xlsx`, held()));
  await assert.rejects(up(rooms[3], ['x']), /Several files/);
  gates.forEach((go) => go());
  await Promise.all([a1, a2, ...others]);
  // The day's cap (100 bytes) holds for two files arriving together.
  const g = held();
  const big1 = up(rooms[3], ['x'.repeat(30), 'x'.repeat(30)], 'big1.xlsx', g);
  const big2 = up(rooms[3], ['y'.repeat(30), 'y'.repeat(30)], 'big2.xlsx', g);
  gates.at(-1)();
  const results = await Promise.allSettled([big1, big2]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.match(String(results.find((x) => x.status === 'rejected').reason.message), /a lot of files today/);
  for (const room of rooms) assert.deepEqual(leftovers(room), [], `no temporary file left in ${room.title}`);
  assert.ok(limits.start(rooms[0].id), 'places freed');
});

test('a timer retry that can\'t be saved still runs later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const file = path.join(tmp(), 't.json');
  const logs = [];
  const timers = makeTimers({ file, log: (m) => logs.push(m) });
  let runs = 0;
  // The first run fails, and from then on saving fails too: a folder sits
  // where the temporary file goes.
  timers.on('x', () => {
    runs += 1;
    if (runs === 1) { fs.mkdirSync(`${file}.${process.pid}.tmp`); throw new Error('mail down'); }
  });
  timers.set('k', 'x', Date.now() + 1000);
  timers.start();
  t.mock.timers.tick(1000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(runs, 1);
  assert.ok(logs.some((m) => /isn't saved/.test(m)), logs.join(' | '));
  assert.equal(timers.has('k'), true);
  t.mock.timers.tick(2 * 60_000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(runs, 2, 'the retry ran');
  timers.stop();
});

test('clearing an acceptance with Sign off removes an unsigned one and keeps a signed one', async () => {
  const { clearStored } = await import('../lib/deal.mjs');
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.deal = { ...signing(1) }; });
  clearStored(store, r.id);
  assert.equal(store.get(r.id).deal, undefined);
  store.edit(r.id, (x) => { x.deal = { ...signing(2), status: 'signed' }; });
  clearStored(store, r.id);
  assert.equal(store.get(r.id).deal.status, 'signed');
});
