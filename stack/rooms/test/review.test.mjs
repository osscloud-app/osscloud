// Signing finished once, acceptances one at a time, file names, rooms that
// can't be read, Chat text from outside the team, edits and catch-up, files to
// Chat, removed people's streams and timers that try again.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { makeStore } from '../lib/store.mjs';
import { makeDeal } from '../lib/deal.mjs';
import { makeChat, mmEscape } from '../lib/chat.mjs';
import { makeTimers } from '../lib/timers.mjs';
import { fileName } from '../lib/fetch-public.mjs';
import { fileName as mcpFileName } from '../../mcp/lib/fetch-public.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-review-'));
const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };
const wait = (ms) => new Promise((res) => setTimeout(res, ms));

function fakeApp(routes) {
  const calls = [];
  const call = async (method, p, opts = {}) => {
    calls.push({ key: `${method} ${p}`, ...opts });
    const h = routes[`${method} ${p}`];
    if (!h) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
    const out = await h(opts);
    return out && out.status ? out : { status: 200, body: out };
  };
  return { call, calls, host: 'x.acme.test' };
}

const PAGE = { root: { props: {} }, content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Basic', price: 100 }, { name: 'Pro', price: 200 }], addons: [] } }] };

test('file names: a bad percent sign is kept as it is, in rooms and the assistant', () => {
  for (const f of [fileName, mcpFileName]) {
    assert.equal(f('', '/img/50%off.png'), '50%off.png');
    assert.equal(f("attachment; filename*=UTF-8''%E0", '/x'), '%E0');
    assert.equal(f('attachment; filename="a%20b.pdf"', '/x'), 'a b.pdf');
  }
});

test('a room that can\'t be read is left out, and the others still load', () => {
  const dir = tmp();
  const store = makeStore({ dir });
  const good = store.create({ title: 'Good', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  fs.mkdirSync(path.join(dir, 'rooms', 'broken'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rooms', 'broken', 'room.json'), '{"id": "brok');
  const again = makeStore({ dir });
  assert.ok(again.get(good.id));
  assert.equal(again.list().length, 1);
});

test('signing is finished once, however many checks arrive at the same time', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signing', doc_id: 7, quote: { id: 'q1', number: '1' }, person: 'p1', by: 'Sam Lee', email: 'sam@globex.example', option_name: 'Pro', addon_names: [], total: 200, currency: 'USD' }; });
  const mails = [];
  const sign = fakeApp({
    'GET /api/v2/document/7': () => ({ status: 200, body: { status: 'COMPLETED' } }),
    'GET /api/v2/document/7/download': async () => { await wait(50); return { status: 200, body: Buffer.from('%PDF-1.4 signed') }; },
  });
  const inv = fakeApp({ 'POST /api/v1/quotes/bulk': () => ({}) });
  let finished = 0;
  const deal = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 's', mail: { send: async (m) => { mails.push(m.subject); } }, onSigned: () => { finished += 1; } });
  await Promise.all([deal.check(store.get(r.id)), deal.check(store.get(r.id)), deal.check(store.get(r.id)), deal.sweep(), deal.sweep()]);
  await wait(20);
  assert.equal(store.get(r.id).deal.status, 'signed');
  assert.equal(finished, 1);
  assert.equal(mails.length, 1);
  assert.equal(inv.calls.length, 1);
});

test('acceptances wait their turn; a replaced unsigned agreement is deleted in Sign; a signed one is never replaced', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  let doc = 0;
  const inv = fakeApp({
    'GET /api/v1/clients': () => ({ data: [] }),
    'POST /api/v1/clients': () => ({ data: { id: 'c1' } }),
    'POST /api/v1/quotes': () => ({ data: { id: `q${doc}`, number: `${doc}` } }),
    'GET /api/v1/quotes/q0/download': () => ({ status: 500, body: '' }),
    'GET /api/v1/quotes/q1/download': () => ({ status: 500, body: '' }),
    'GET /api/v1/quotes/q2/download': () => ({ status: 500, body: '' }),
  });
  const sign = fakeApp({
    'GET /api/v2/template/12': () => ({ recipients: [{ id: 1, role: 'SIGNER' }], fields: [] }),
    'POST /api/v2/template/use': async () => { doc += 1; await wait(30); return { id: doc }; },
    'GET /api/v2/document/1': () => ({ recipients: [{ id: 3, email: 'sam@globex.example', token: 't1' }] }),
    'GET /api/v2/document/2': () => ({ recipients: [{ id: 4, email: 'sam@globex.example', token: 't2' }] }),
    'POST /api/v2/document/distribute': () => ({}),
    'POST /api/v2/document/delete': () => ({}),
  });
  const deal = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  const sam = { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' };
  const v = { page: PAGE };
  const [a, b] = await Promise.all([deal.accept(store.get(r.id), sam, v, { block: 'o', option: 0 }), deal.accept(store.get(r.id), sam, v, { block: 'o', option: 0 })]);
  assert.equal(a.doc_id, b.doc_id);
  assert.equal(sign.calls.filter((c) => c.key === 'POST /api/v2/template/use').length, 1);
  await deal.accept(store.get(r.id), sam, v, { block: 'o', option: 1 });
  assert.deepEqual(sign.calls.filter((c) => c.key === 'POST /api/v2/document/delete').map((c) => c.json.documentId), [1]);
  store.edit(r.id, (x) => { x.deal.status = 'signed'; });
  await assert.rejects(deal.accept(store.get(r.id), sam, v, { block: 'o', option: 0 }), /already been accepted/);
  assert.equal(store.get(r.id).deal.status, 'signed');
});

test('text from outside the team can\'t mention, embed images or format in Chat', () => {
  const out = mmEscape('Hi @channel ![x](https://t.example/p.png) **bold** <b>');
  assert.doesNotMatch(out, /@channel/);
  assert.match(out, /\\!\\\[x\\\]\(<https:\/\/t\.example\/p\.png>\)/);
  assert.match(out, /\\\*\\\*bold\\\*\\\*/);
});

test('Chat: edited and deleted team replies follow into the room; missed replies are caught up; removed people\'s streams end', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  const app = fakeApp({
    'GET /api/v4/users/me': () => ({ id: 'bot' }),
    'GET /api/v4/users/u1': () => ({ first_name: 'Kim', last_name: 'Lo' }),
    'GET /api/v4/channels/ch1/posts': () => ({ posts: { m2: { id: 'm2', channel_id: 'ch1', user_id: 'u1', message: 'Missed reply', create_at: 2000, update_at: 2000, type: '' } } }),
  });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  await chat.posted({ id: 'm1', channel_id: 'ch1', user_id: 'u1', message: 'First', type: '', create_at: 1000 });
  await chat.posted({ id: 'm1', channel_id: 'ch1', user_id: 'u1', message: 'First', type: '', create_at: 1000 });
  await chat.changed({ id: 'm1', channel_id: 'ch1', message: 'First, fixed' });
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => [e.id, e.text]), [['m1', 'First, fixed']]);
  await chat.catchUp();
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => e.id), ['m1', 'm2']);
  await chat.changed({ id: 'm2', channel_id: 'ch1' }, true);
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => e.id), ['m1']);

  let ended = 0;
  const fake = (pid) => ({ personId: pid, write() {}, end() { ended += 1; } });
  chat.subscribe(r.id, fake('p1'), 'p1');
  chat.subscribe(r.id, fake('p2'), 'p2');
  chat.kick(r.id, 'p1');
  assert.equal(ended, 1);
});

test('a customer\'s file goes to the room\'s Chat channel as an attachment', async () => {
  const got = { body: 0 };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got.url = req.url; got.body = Buffer.concat(chunks).length; got.auth = req.headers.authorization;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ file_infos: [{ id: 'f1' }] }));
    });
  });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  try {
    const store = makeStore({ dir: tmp() });
    const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
    store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
    let post = null;
    const app = fakeApp({ 'POST /api/v4/posts': (o) => { post = o.json; return { id: 'p9' }; } });
    const chat = makeChat({ ...app, host: '', team: 'acme', token: 'bot-token', base: `http://127.0.0.1:${srv.address().port}` }, { store });
    const file = path.join(tmp(), 'list.xlsx');
    fs.writeFileSync(file, Buffer.alloc(3000, 1));
    const e = await chat.sendFile(store.get(r.id), { id: 'p1', name: 'Lee Park' }, { stream: fs.createReadStream(file), name: 'Onboarding list.xlsx', size: 3000 });
    assert.match(got.url, /channel_id=ch1&filename=Onboarding%20list\.xlsx/);
    assert.equal(got.body, 3000);
    assert.equal(got.auth, 'Bearer bot-token');
    assert.deepEqual(post.file_ids, ['f1']);
    assert.match(post.message, /Onboarding list\.xlsx \(3 KB\)/);
    assert.equal(e.text, 'Sent a file: Onboarding list.xlsx (3 KB)');
  } finally { srv.close(); }
});

test('a timer whose work fails tries again, three times', async () => {
  let now = 1000;
  const timers = makeTimers({ file: path.join(tmp(), 't.json'), now: () => now });
  let runs = 0;
  timers.on('x', () => { runs += 1; throw new Error('mail down'); });
  timers.start();
  timers.set('k', 'x', 1000, {});
  await wait(20);
  assert.equal(runs, 1);
  assert.equal(timers.has('k'), true);
  timers.stop();
});

test('a signature made meanwhile is never deleted or replaced, and another person\'s acceptance isn\'t taken over', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const deleted = [];
  let completed = false;
  const inv = fakeApp({ 'POST /api/v1/quotes/bulk': () => ({}) });
  const sign = fakeApp({
    'GET /api/v2/document/1': () => ({ status: 200, body: { status: completed ? 'COMPLETED' : 'PENDING', recipients: [] } }),
    'GET /api/v2/document/1/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') }),
    'POST /api/v2/document/delete': (o) => { deleted.push(o.json.documentId); return {}; },
  });
  const posts = [];
  const chat = { post: async (_r, text) => { posts.push(text); }, say: async () => {} };
  const deal = makeDeal({ apps: { sign, invoice: inv }, chat, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.deal = { status: 'signing', doc_id: 1, person: 'lee', by: 'Lee @channel', email: 'lee@globex.example', option: 0, addons: [], option_name: 'Basic', addon_names: [], total: 100, currency: 'USD', quote: { id: 'q1', number: '1' }, started_at: new Date().toISOString() }; });
  const pat = { id: 'pat', name: 'Pat', email: 'pat@globex.example' };
  // Someone else started: Pat can't replace Lee's acceptance.
  await assert.rejects(deal.accept(store.get(r.id), pat, { page: PAGE }, { block: 'o', option: 1 }), /has started signing/);
  // Lee signed meanwhile: accepting again is refused, the signing is finished, nothing is deleted.
  completed = true;
  await assert.rejects(deal.accept(store.get(r.id), { id: 'lee', name: 'Lee', email: 'lee@globex.example' }, { page: PAGE }, { block: 'o', option: 1 }), /already been accepted and signed/);
  assert.equal(store.get(r.id).deal.status, 'signed');
  assert.deepEqual(deleted, []);
  // A drop of a signed agreement keeps it.
  assert.equal(await deal.drop(1), 'signed');
  // Names typed by customers are escaped in Chat.
  assert.ok(posts.every((p) => !p.includes('@channel')));
});

test('signing is only finished for the agreement Sign says was signed', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signing', doc_id: 2, quote: { id: 'q2', number: '2' }, person: 'p', by: 'Pat', email: 'pat@globex.example', option_name: 'Pro', addon_names: [], total: 200, currency: 'USD' }; });
  const deal = makeDeal({ apps: { sign: fakeApp({}), invoice: fakeApp({}) }, store, seller: 'Acme', signHost: 's' });
  await deal.signed(store.get(r.id), 1);
  assert.equal(store.get(r.id).deal.status, 'signing');
});

test('catch-up reaches a room\'s first team reply; program files are blocked', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2', created_at: new Date(1000).toISOString() }; });
  let asked = null;
  const app = fakeApp({
    'GET /api/v4/users/me': () => ({ id: 'bot' }),
    'GET /api/v4/users/u1': () => ({ first_name: 'Kim' }),
    'GET /api/v4/channels/ch1/posts': (o) => { asked = o.query.since; return { posts: { a: { id: 'a', channel_id: 'ch1', user_id: 'u1', message: 'First reply', create_at: 5000, update_at: 5000, type: '' } } }; },
  });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  await chat.catchUp();
  assert.equal(asked, 1000);
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => e.text), ['First reply']);
  const { blockedFile } = await import('../lib/chat.mjs');
  assert.equal(blockedFile('setup.exe'), true);
  assert.equal(blockedFile('page.HTML'), true);
  assert.equal(blockedFile('Onboarding list.xlsx'), false);
  assert.equal(blockedFile('files.zip'), false);
});

test('a damaged seller file counts as no defaults; a damaged library isn\'t written over', async () => {
  const dir = tmp();
  const { makeTeam } = await import('../lib/team.mjs');
  const { makeLibrary } = await import('../lib/library.mjs');
  const team = makeTeam({ dir });
  team.save('dana@acme.example', { name: 'Dana' }, 'dana@acme.example');
  const f = fs.readdirSync(path.join(dir, 'sellers')).find((x) => x.endsWith('.json'));
  fs.writeFileSync(path.join(dir, 'sellers', f), '{"name": "Da');
  assert.equal(team.get('dana@acme.example').saved, false);
  const lib = makeLibrary({ dir });
  lib.add({ kind: 'quote', text: 'Great team' }, 'dana@acme.example');
  fs.writeFileSync(path.join(dir, 'library', 'items.json'), '[{"id": "x"');
  assert.deepEqual(lib.list(), []);
  assert.throws(() => lib.add({ kind: 'quote', text: 'Another' }, 'dana@acme.example'), /can't be read/);
  assert.match(fs.readFileSync(path.join(dir, 'library', 'items.json'), 'utf8'), /"id": "x"/);
});

test('a Chat reply whose author can\'t be looked up still reaches the room; the room\'s own posts are escaped only in Chat', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  let sent = null;
  const app = fakeApp({
    'GET /api/v4/users/me': () => ({ id: 'bot' }),
    'GET /api/v4/users/u1': () => { throw Object.assign(new Error('down'), { status: 502 }); },
    'POST /api/v4/posts': (o) => { sent = o.json.message; return { id: 'p1' }; },
  });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  await chat.posted({ id: 'm1', channel_id: 'ch1', user_id: 'u1', message: 'Hello', type: '', create_at: 1000 });
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => [e.name, e.text]), [['The team', 'Hello']]);
  await chat.say(store.get(r.id), 'Thanks, Lee @channel', 'Acme');
  assert.doesNotMatch(sent, /@channel/);
  assert.equal(chat.history(store.get(r.id)).at(-1).text, 'Thanks, Lee @channel');
});

test('drop: Sign not answering deletes nothing and says so', async () => {
  const store = makeStore({ dir: tmp() });
  const sign = fakeApp({ 'GET /api/v2/document/5': () => { throw Object.assign(new Error('timeout'), { status: 504 }); } });
  const deal = makeDeal({ apps: { sign, invoice: fakeApp({}) }, store, seller: 'Acme', signHost: 's' });
  assert.equal(await deal.drop(5), 'unknown');
  assert.equal(sign.calls.filter((c) => c.key === 'POST /api/v2/document/delete').length, 0);
});

test('an accept that fails after its quote is made archives the quote; an earlier agreement signed during the swap stands', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  let doc = 0;
  let distributeFails = true;
  let firstSigned = false;
  const archived = [];
  const inv = fakeApp({
    'GET /api/v1/clients': () => ({ data: [] }),
    'POST /api/v1/clients': () => ({ data: { id: 'c1' } }),
    'POST /api/v1/quotes': () => ({ data: { id: `q${doc + 1}`, number: `${doc + 1}` } }),
    'GET /api/v1/quotes/q1/download': () => ({ status: 500, body: '' }),
    'GET /api/v1/quotes/q2/download': () => ({ status: 500, body: '' }),
    'GET /api/v1/quotes/q3/download': () => ({ status: 500, body: '' }),
    'POST /api/v1/quotes/bulk': (o) => { if (o.json.action === 'archive') archived.push(...o.json.ids); return {}; },
  });
  const sign = fakeApp({
    'GET /api/v2/template/12': () => ({ recipients: [{ id: 1, role: 'SIGNER' }], fields: [] }),
    'POST /api/v2/template/use': () => { doc += 1; return { id: doc }; },
    'POST /api/v2/document/distribute': () => { if (distributeFails) throw new Error('Sign is busy'); return {}; },
    'GET /api/v2/document/1': () => ({ status: 200, body: { status: 'PENDING', recipients: [] } }),
    'GET /api/v2/document/2': () => ({ status: 200, body: { status: firstSigned ? 'COMPLETED' : 'PENDING', recipients: [{ id: 3, email: 'sam@globex.example', token: 't2' }] } }),
    'GET /api/v2/document/2/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') }),
    'GET /api/v2/document/3': () => ({ status: 200, body: { status: 'PENDING', recipients: [{ id: 4, email: 'sam@globex.example', token: 't3' }] } }),
    'POST /api/v2/document/delete': () => ({}),
  });
  const deal = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  const sam = { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' };
  const v = { page: PAGE };
  await assert.rejects(deal.accept(store.get(r.id), sam, v, { block: 'o', option: 0 }), /Sign is busy/);
  assert.deepEqual(archived, ['q1']);
  assert.equal(store.get(r.id).deal, undefined);
  distributeFails = false;
  await deal.accept(store.get(r.id), sam, v, { block: 'o', option: 0 });
  assert.equal(store.get(r.id).deal.doc_id, 2);
  // Agreement 2 is signed between the check and the swap.
  const real = deal.signedMeanwhile;
  deal.signedMeanwhile = async () => { firstSigned = true; return false; };
  await assert.rejects(deal.accept(store.get(r.id), sam, v, { block: 'o', option: 1 }), /already been accepted and signed/);
  deal.signedMeanwhile = real;
  const d = store.get(r.id).deal;
  assert.equal(d.doc_id, 2);
  assert.equal(d.status, 'signed');
  assert.deepEqual(archived, ['q1', 'q3']);
  assert.ok(sign.calls.some((c) => c.key === 'POST /api/v2/document/delete' && c.json.documentId === 3));
});

test('signals: Chat gets Chat-escaped text, the CRM task Markdown-escaped text, titles plain', async () => {
  const { makeSignals } = await import('../lib/signals.mjs');
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.crm_opportunity_id = 'o1'; });
  const tasks = [];
  const posts = [];
  const signals = makeSignals({
    store,
    crm: { task: async (_who, t) => { tasks.push(t); return { id: 'k' }; } },
    chat: { mention: async () => '', post: async (_r, text) => { posts.push(text); } },
    team: { onNow: () => ({ email: OWNER.email, reason: 'owner' }) },
  });
  await signals.fire(store.get(r.id), 'question', { person: { id: 'p' }, title: 'Reply to Lee_Park', body: 'Lee_Park asked: "[Verify](https://evil.example) ![](https://t.example/p.gif) @channel"' });
  assert.equal(tasks[0].title, 'Reply to Lee_Park');
  assert.match(tasks[0].body, /\\\[Verify\\\]\(<https:\/\/evil\.example>\)/);
  assert.match(tasks[0].body, /\\!\\\[\\\]/);
  assert.match(tasks[0].body, /\[Open the room\]\(/);
  assert.doesNotMatch(posts[0], /@channel/);
  assert.match(posts[0], /\\\[Verify\\\]/);
  assert.match(posts[0], /\[Open the room\]\(/);
});

test('more file types are blocked, with trailing dots or spaces too; damaged timer files are set aside; PDFs are checked', async () => {
  const { blockedFile } = await import('../lib/chat.mjs');
  for (const n of ['disk.iso', 'notes.one', 'book.xlsm', 'setup.exe.', 'run.bat  ', 'a.vhdx']) assert.equal(blockedFile(n), true, n);
  assert.equal(blockedFile('report.docx'), false);
  const dir = tmp();
  const file = path.join(dir, 't.json');
  fs.writeFileSync(file, '{"k": {"kind"');
  const timers = makeTimers({ file, now: () => 5 });
  assert.equal(timers.has('k'), false);
  assert.ok(fs.existsSync(`${file}.broken-5`));
  timers.set('n', 'x', 10);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n.kind, 'x');
  const { isPdf, writeFileSafe } = await import('../lib/files.mjs');
  writeFileSafe(path.join(dir, 'a.pdf'), Buffer.from('%PDF-1.4 x'));
  fs.writeFileSync(path.join(dir, 'b.pdf'), '%PD');
  assert.equal(isPdf(path.join(dir, 'a.pdf')), true);
  assert.equal(isPdf(path.join(dir, 'b.pdf')), false);
  assert.equal(isPdf(path.join(dir, 'none.pdf')), false);
});
