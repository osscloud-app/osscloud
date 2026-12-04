// The parts of a room that work with the other apps: the CRM link, working
// hours and who is on, hot signals, accepting from price options, the order
// form, the proof library and the chat relay. Apps are fakes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCrm } from '../lib/crm.mjs';
import { makeTeam, isWorking, cleanDefaults, setupHours } from '../lib/team.mjs';
import { makeSignals } from '../lib/signals.mjs';
import { findOptions, makeDeal } from '../lib/deal.mjs';
import { makeLibrary } from '../lib/library.mjs';
import { makeChat, channelNames } from '../lib/chat.mjs';
import { makeStore } from '../lib/store.mjs';
import { makeTimers } from '../lib/timers.mjs';
import { roomPage } from '../lib/render.mjs';
import { makeSupport, signedBy } from '../lib/support.mjs';
import crypto from 'node:crypto';
import { scramFinal } from '../lib/pg.mjs';
import { hoursFrom, hoursText } from '../lib/booking.mjs';
import { totalOf, stepKey, renderBlock, contextFor } from '../lib/blocks.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-sales-'));
const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };

// A fake app: routes are "METHOD /path" -> (opts) => body or { status, body }.
function fakeApp(routes) {
  const calls = [];
  const call = async (method, p, opts = {}) => {
    calls.push({ key: `${method} ${p}`, ...opts });
    const h = routes[`${method} ${p}`];
    if (!h) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
    const out = await h(opts);
    return out && out.status ? out : { status: 200, body: out };
  };
  return { call, calls, host: 'crm.acme.test' };
}

test('the CRM moves a deal forward only, and links notes to the deal', async () => {
  let stage = 'MEETING';
  const app = fakeApp({
    'GET /rest/metadata/objects': () => ({ data: [{ nameSingular: 'opportunity', id: 'm1', fields: [{ name: 'stage', options: [{ value: 'NEW', position: 0 }, { value: 'MEETING', position: 1 }, { value: 'PROPOSAL', position: 2 }, { value: 'CUSTOMER', position: 3 }] }] }] }),
    'GET /rest/opportunities/o1': () => ({ data: { opportunity: { id: 'o1', name: 'Globex', stage } } }),
    'PATCH /rest/opportunities/o1': (o) => { stage = o.json.stage || stage; return {}; },
    'POST /rest/notes': () => ({ data: { createNote: { id: 'n1' } } }),
    'POST /rest/noteTargets': () => ({}),
  });
  const crm = makeCrm(app, { stageOnPublish: 'PROPOSAL' });
  assert.deepEqual(await crm.onPublish('o1'), { from: 'MEETING', to: 'PROPOSAL' });
  stage = 'CUSTOMER';
  assert.equal(await crm.onPublish('o1'), null, 'never back from Customer to Proposal');
  await crm.note({ opportunity: 'o1', person: 'p1' }, 'T', 'Body');
  const targets = app.calls.filter((c) => c.key === 'POST /rest/noteTargets').map((c) => c.json);
  assert.deepEqual(targets, [{ noteId: 'n1', targetOpportunityId: 'o1' }, { noteId: 'n1', targetPersonId: 'p1' }]);
});

test('working hours follow each seller\'s time zone; the owner comes first, then whoever is on', () => {
  const s = { time_zone: 'America/Chicago', days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '09:00', end: '17:00' };
  assert.equal(isWorking(s, new Date('2026-12-01T18:00:00Z')), true, 'Tuesday 12:00 in Chicago');
  assert.equal(isWorking(s, new Date('2026-12-01T02:00:00Z')), false, 'Monday 20:00 in Chicago');
  assert.equal(isWorking(s, new Date('2026-12-05T18:00:00Z')), false, 'Saturday');
  assert.throws(() => cleanDefaults({ start: '17:00', end: '09:00' }), /end after they start/);
  assert.throws(() => cleanDefaults({ booking_url: 'http://x.example' }), /https/);
  const team = makeTeam({ dir: tmp(), now: () => new Date('2026-12-01T18:00:00Z') });
  team.save('dana@acme.example', { ...s, time_zone: 'Asia/Tokyo' }, 'x');
  team.save('kim@acme.example', { ...s, booking_url: 'https://cal.example/kim' }, 'x');
  const on = team.onNow('dana@acme.example');
  assert.equal(on.email, 'kim@acme.example');
  assert.equal(on.reason, 'on now');
  assert.equal(team.onNow('kim@acme.example').reason, 'owner');
  const nobody = makeTeam({ dir: tmp(), now: () => new Date('2026-12-05T18:00:00Z') });
  nobody.save('dana@acme.example', s, 'x');
  assert.equal(nobody.onNow('dana@acme.example').reason, 'nobody on');
});

test('a hot signal gives a task to whoever is on and waits before firing again', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.crm_opportunity_id = 'o1'; });
  const tasks = [];
  const crm = { task: async (target, t) => { tasks.push({ target, ...t }); return { id: 't1' }; } };
  const team = { onNow: () => ({ email: 'kim@acme.example', name: 'Kim', reason: 'on now' }) };
  let now = Date.parse('2026-12-01T18:00:00Z');
  const signals = makeSignals({ crm, chat: null, team, store, now: () => now, roomUrl: () => 'https://rooms.acme.test/manage/rooms/x' });
  const p = { id: 'p1', name: 'Sam', crm_person_id: 'cp1' };
  assert.equal((await signals.fire(store.get(r.id), 'open', { person: p, title: 'Sam is in the room' })).email, 'kim@acme.example');
  assert.equal(await signals.fire(store.get(r.id), 'open', { person: p, title: 'again' }), null);
  now += 5 * 3600_000;
  await signals.fire(store.get(r.id), 'open', { person: p, title: 'later' });
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks[0].target, { opportunity: 'o1', person: 'cp1' });
  assert.match(tasks[0].body, /Dana Reyes has this room; you're on now/);
});

test('the price comes from the published options, never from what the browser sends', async () => {
  const page = { content: [{ type: 'section', props: { id: 's', content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Basic', price: 100 }, { name: 'Pro', price: 250.5, recommended: true }], addons: [{ name: 'Setup', price: 49.5 }] } }] } }] };
  const p = findOptions(page, 'o');
  assert.equal(totalOf(p, 1, [0]), 300);
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const sent = {};
  const inv = fakeApp({
    'GET /api/v1/clients': () => ({ data: [] }),
    'POST /api/v1/clients': () => ({ data: { id: 'c1' } }),
    'POST /api/v1/quotes': (o) => { sent.quote = o.json; return { data: { id: 'q1', number: '0009' } }; },
    'GET /api/v1/quotes/q1/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') }),
  });
  const sign = fakeApp({
    'GET /api/v2/template/12': () => ({ recipients: [{ id: 1, role: 'SIGNER', signingOrder: 1 }], fields: [{ id: 50, recipientId: 1, type: 'TEXT', fieldMeta: { label: 'Total' } }] }),
    'POST /api/v2/template/use': (o) => { sent.use = o.json; return { id: 7 }; },
    'GET /api/v2/document/7': () => ({ recipients: [{ id: 3, email: 'sam@globex.example', token: 'tok' }] }),
    'POST /api/v2/document/distribute': (o) => { sent.dist = o.json; return {}; },
  });
  const none = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 'sign.acme.test' });
  await assert.rejects(none.accept(store.get(r.id), { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' }, { page }, { block: 'o', option: 1 }), /isn't ready for signing/);
  const deal = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 'sign.acme.test', roomUrl: () => 'https://rooms.acme.test/r/x', defaultTemplate: () => '12' });
  const out = await deal.accept(store.get(r.id), { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' }, { page }, { block: 'o', option: 1, addons: [0, 0, 9], price: 1 });
  assert.equal(out.total, 300);
  assert.deepEqual(out.addons, [0]);
  assert.deepEqual(sent.quote.line_items.map((l) => [l.product_key, l.cost]), [['Pro', 250.5], ['Setup', 49.5]]);
  assert.equal(sent.dist.meta.distributionMethod, 'NONE');
  assert.equal(sent.use.templateId, 12);
  assert.deepEqual(sent.use.recipients, [{ id: 1, email: 'sam@globex.example', name: 'Sam Lee' }]);
  assert.deepEqual(sent.use.prefillFields, [{ id: 50, type: 'text', value: '300 USD' }]);
  assert.equal(out.signing_url, 'https://sign.acme.test/sign/tok');
  assert.equal(store.get(r.id).deal.status, 'signing');
  await assert.rejects(deal.accept(store.get(r.id), { id: 'p1', name: 'Sam' }, { page }, { block: 'o', option: 5 }), /Choose one of the options/);
});

test('an existing client in another currency: the team channel and the CRM deal are told, and the client isn\'t changed', async () => {
  const page = { content: [{ type: 'options', props: { id: 'o', currency: 'EUR', options: [{ name: 'Basic', price: 100 }], addons: [] } }] };
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.crm_opportunity_id = 'o1'; });
  const inv = fakeApp({
    'GET /api/v1/statics': () => ({ currencies: [{ id: '1', code: 'USD' }, { id: '3', code: 'EUR' }] }),
    'GET /api/v1/clients': () => ({ data: [{ id: 'c7', name: 'Globex', settings: { currency_id: '1' } }] }),
    'POST /api/v1/quotes': () => ({ data: { id: 'q1', number: '0009' } }),
    'GET /api/v1/quotes/q1/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') }),
  });
  const sign = fakeApp({
    'GET /api/v2/template/12': () => ({ recipients: [{ id: 1, role: 'SIGNER', signingOrder: 1 }], fields: [] }),
    'POST /api/v2/template/use': () => ({ id: 7 }),
    'GET /api/v2/document/7': () => ({ recipients: [{ id: 3, email: 'sam@globex.example', token: 'tok' }] }),
    'POST /api/v2/document/distribute': () => ({}),
  });
  const posts = [];
  const notes = [];
  const chat = { post: async (_r, text) => { posts.push(text); } };
  const crm = { note: async (_t, title, body) => { notes.push({ title, body }); return { id: 'n' }; } };
  const deal = makeDeal({ apps: { sign, invoice: inv }, chat, crm, store, seller: 'Acme', signHost: 'sign.acme.test', defaultTemplate: () => '12' });
  await deal.accept(store.get(r.id), { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' }, { page }, { block: 'o', option: 0 });
  await new Promise((res) => setTimeout(res, 10));
  assert.ok(!inv.calls.some((c) => c.key.startsWith('POST /api/v1/clients') || c.key.startsWith('PUT /api/v1/clients')), 'the client is left as it is');
  assert.equal(inv.calls.find((c) => c.key === 'POST /api/v1/quotes').json.client_id, 'c7');
  const want = /Globex is set to USD in Invoices, but this room's prices are in EUR, so quote 0009 is in USD\. Change the customer's currency in Invoices, or the room's, before invoicing\./;
  assert.ok(posts.some((t) => want.test(t)), JSON.stringify(posts));
  const note = notes.find((n) => want.test(n.body));
  assert.ok(note, JSON.stringify(notes));
  assert.equal(note.title, 'Check the customer\'s currency in Invoices');
});

test('the joint plan shows the customer\'s ticks and added steps, with the next step marked', () => {
  const props = { id: 'p', steps: [{ title: 'Sign' }, { title: 'Kick-off' }, { title: 'Go live' }] };
  const ctx = contextFor({ content: [] }, { seller: 'Acme', company: 'Globex', plan: { done: { [stepKey('Sign')]: { by: 'Sam' } }, added: [{ id: 'c1', title: 'Send the list', by: 'Sam' }] }, planEditable: true });
  const html = renderBlock({ type: 'plan', props }, ctx);
  assert.match(html, /class="step done"[^>]*>[\s\S]*Sign/);
  assert.match(html, /class="step next"[^>]*>[\s\S]*Kick-off/);
  assert.ok(html.includes('Send the list') && html.includes('added by Sam'));
  assert.ok(html.includes('data-plan-add'));
});

test('the library turns items into blocks, copying logos into the room', async () => {
  const lib = makeLibrary({ dir: tmp() });
  const q = lib.add({ kind: 'quote', text: 'Saved us days', by: 'Kim', company: 'Initech' }, 'a');
  const s1 = lib.add({ kind: 'stat', value: '98%', label: 'on time' }, 'a');
  const l = lib.add({ kind: 'logo', name: 'Initech' }, 'a', { buffer: Buffer.from('png'), mime: 'image/png' });
  assert.throws(() => lib.add({ kind: 'stat', value: '1' }, 'a'), /number and what it counts/);
  const blocks = await lib.blocks([q.id, s1.id, l.id], async (item) => `file-${item.id}`);
  assert.deepEqual(blocks.map((b) => b.type), ['quote', 'stats', 'logos']);
  assert.equal(blocks[0].props.by, 'Kim, Initech');
  assert.equal(blocks[2].props.items[0].image, `file-${l.id}`);
  assert.equal(lib.forAi().find((x) => x.kind === 'logo').use_as, `lib:${l.id}`);
});

test('team replies in a room\'s channel reach the room; the bot\'s own posts, command replies and other channels don\'t', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  const app = fakeApp({ 'GET /api/v4/users/me': () => ({ id: 'bot' }), 'GET /api/v4/users/u1': () => ({ first_name: 'Kim', last_name: 'Lo' }) });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  const got = [];
  chat.on('team', (_r, e) => got.push(e.text));
  await chat.posted({ id: 'a', channel_id: 'ch1', user_id: 'u1', message: 'Hello', type: '' });
  await chat.posted({ id: 'b', channel_id: 'ch1', user_id: 'bot', message: 'relayed', type: '' });
  await chat.posted({ id: 'c', channel_id: 'ch2', user_id: 'u1', message: 'internal', type: '' });
  await chat.posted({ id: 'd', channel_id: 'ch1', user_id: 'u1', message: 'joined', type: 'system_join_channel' });
  await chat.posted({ id: 'e', channel_id: 'ch1', user_id: 'u1', message: '**Won**, marked by @kim', type: '', props: { from_webhook: 'true' } });
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(got, ['Hello']);
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => [e.from, e.name, e.text]), [['team', 'Kim Lo', 'Hello']]);
});

test('emoji shortcodes from Chat become emoji; unknown codes and times stay', async () => {
  const { emojify } = await import('../lib/emoji.mjs');
  assert.equal(emojify('Thanks :thumbsup: :+1: :tada: :no_such_code: at 10:30:00'), 'Thanks 👍 👍 🎉 :no_such_code: at 10:30:00');
});

test('reactions: a customer\'s goes to Chat as the bot\'s and comes off when nobody has it; the team\'s come back', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  store.appendLog(r.id, 'chat', { id: 'post1', from: 'team', name: 'Kim Lo', text: 'Hello' });
  const app = fakeApp({
    'GET /api/v4/users/me': () => ({ id: 'bot' }),
    'POST /api/v4/reactions': () => ({}),
    'DELETE /api/v4/users/bot/posts/post1/reactions/%2B1': () => ({}),
    'GET /api/v4/posts/post1': () => ({ id: 'post1', channel_id: 'ch1' }),
    'GET /api/v4/users/u1': () => ({ first_name: 'Kim', last_name: 'Lo' }),
  });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  const sam = { id: 'p1', name: 'Sam' };
  await chat.react(store.get(r.id), sam, 'post1', '👍', true);
  assert.deepEqual(app.calls.find((c) => c.key === 'POST /api/v4/reactions').json, { user_id: 'bot', post_id: 'post1', emoji_name: '+1' });
  await chat.reacted({ user_id: 'u1', post_id: 'post1', emoji_name: 'tada' }, true);
  await chat.reacted({ user_id: 'bot', post_id: 'post1', emoji_name: 'heart' }, true);
  let got = chat.reactions(store.get(r.id), 'p1').post1;
  assert.deepEqual(got.map((x) => [x.emoji, x.count, x.mine]), [['👍', 1, true], ['🎉', 1, false]]);
  await chat.react(store.get(r.id), sam, 'post1', '👍', false);
  assert.ok(app.calls.some((c) => c.key === 'DELETE /api/v4/users/bot/posts/post1/reactions/%2B1'));
  got = chat.reactions(store.get(r.id), 'p1').post1;
  assert.deepEqual(got.map((x) => x.emoji), ['🎉']);
  assert.deepEqual(chat.history(store.get(r.id)).map((e) => e.text), ['Hello'], 'reactions aren\'t messages');
  await assert.rejects(chat.react(store.get(r.id), sam, 'nope', '👍', true), /no such message/);
});

test('mail: STARTTLS when offered, never a password without TLS, and a two-part message', async () => {
  const { makeMail, message } = await import('../lib/mail.mjs');
  const m = message({ from: { email: 'no-reply@acme.example', name: 'Acme' }, to: { email: 'sam@globex.example', name: 'Sam Lee' }, subject: 'A reply 👍', text: 'Hi', html: '<p>Hi</p>' });
  assert.match(m, /^From: Acme <no-reply@acme\.example>\r\nTo: Sam Lee <sam@globex\.example>/);
  assert.match(m, /Subject: =\?UTF-8\?B\?/);
  assert.match(m, /multipart\/alternative/);
  assert.doesNotMatch(m, /multipart\/mixed/);
  const withFile = message({ from: { email: 'no-reply@acme.example' }, to: { email: 'sam@globex.example' }, subject: 's', text: 't', attachments: [{ filename: 'Agreement.pdf', type: 'application/pdf', content: Buffer.from('%PDF-1.4') }] });
  assert.match(withFile, /Content-Type: multipart\/mixed; boundary="(m[0-9a-f]+)"[\s\S]*multipart\/alternative[\s\S]*Content-Disposition: attachment; filename="Agreement\.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQ=[\s\S]*--\1--/);
  // A server with no STARTTLS and a password set: refuses before AUTH.
  const { EventEmitter } = await import('node:events');
  const said = [];
  const fake = () => {
    const s = new EventEmitter();
    s.write = (line) => { said.push(line.trim()); setImmediate(() => s.emit('data', Buffer.from(line.startsWith('EHLO') ? '250-mail\r\n250 OK\r\n' : '250 OK\r\n'))); };
    s.setTimeout = () => {}; s.end = () => {};
    setImmediate(() => { s.emit('connect'); setTimeout(() => s.emit('data', Buffer.from('220 ready\r\n')), 5); });
    return s;
  };
  const mail = makeMail({ SMTP_HOST: 'smtp.example', SMTP_USER: 'u', SMTP_PASSWORD: 'p' }, { connect: fake });
  await assert.rejects(mail.send({ to: { email: 'sam@globex.example' }, subject: 's', text: 't' }), /no TLS/);
  assert.ok(!said.some((l) => l.startsWith('AUTH')));
});

test('once signed, the signer gets their copy attached and the room\'s owner is told', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'Rollout', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const p = store.addPerson(r.id, { name: 'Sam Lee', email: 'sam@globex.example' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signing', doc_id: 7, person: p.id, by: 'Sam Lee', email: 'sam@globex.example', title: 'COO', option_name: 'Pro', addon_names: [], total: 900, currency: 'USD', quote: { id: 'q1', number: '0009' } }; });
  const sent = [];
  const deal = makeDeal({
    apps: { sign: fakeApp({ 'GET /api/v2/document/7/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4') }) }), invoice: fakeApp({ 'POST /api/v1/quotes/bulk': () => ({}) }) },
    store, seller: 'Acme', signHost: 'sign.acme.test', mail: { send: async (m) => { sent.push(m); } },
    personUrl: (x) => `https://rooms.acme.test/r/${x.token}`, manageUrl: () => 'https://rooms.acme.test/manage/rooms/x',
  });
  await deal.signed(store.get(r.id));
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(store.get(r.id).deal.status, 'signed');
  const toSigner = sent.find((m) => m.to.email === 'sam@globex.example');
  const toOwner = sent.find((m) => m.to.email === OWNER.email);
  assert.match(toSigner.subject, /Your signed agreement with Acme/);
  assert.match(toSigner.text, /Your signed agreement is attached/);
  assert.deepEqual(toSigner.attachments.map((a) => [a.filename, a.type, a.content.toString()]), [['Agreement with Acme.pdf', 'application/pdf', '%PDF-1.4']]);
  assert.doesNotMatch(toSigner.text, /Pay it in your room/, 'no invoice, no pay link');
  assert.equal(toSigner.fromName, 'Acme');
  assert.match(toOwner.subject, /Signed: Globex, Pro: 900 USD/);
});

test('a quote Invoices makes without a number is marked sent, and its number reaches the agreement', async () => {
  const page = { content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Pro', price: 300 }], addons: [] } }] };
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const sent = {};
  let number = '';
  const inv = fakeApp({
    'GET /api/v1/clients': () => ({ data: [] }),
    'POST /api/v1/clients': () => ({ data: { id: 'c1' } }),
    'POST /api/v1/quotes': () => ({ data: { id: 'q1', number: '' } }),
    'POST /api/v1/quotes/bulk': (o) => { sent.bulk = o.json; number = '0012'; return { data: [] }; },
    'GET /api/v1/quotes/q1': () => ({ data: { id: 'q1', number } }),
    'GET /api/v1/quotes/q1/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4 x') }),
  });
  const sign = fakeApp({
    'GET /api/v2/template/12': () => ({ recipients: [{ id: 1, role: 'SIGNER', signingOrder: 1 }], fields: [{ id: 51, recipientId: 1, type: 'TEXT', fieldMeta: { label: 'Quote number' } }] }),
    'POST /api/v2/template/use': (o) => { sent.use = o.json; return { id: 7 }; },
    'GET /api/v2/document/7': () => ({ recipients: [{ id: 3, email: 'sam@globex.example', token: 'tok' }] }),
    'POST /api/v2/document/distribute': () => ({}),
  });
  const deal = makeDeal({ apps: { sign, invoice: inv }, store, seller: 'Acme', signHost: 'sign.acme.test', defaultTemplate: () => '12' });
  await deal.accept(store.get(r.id), { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' }, { page }, { block: 'o', option: 0 });
  assert.deepEqual(sent.bulk, { action: 'mark_sent', ids: ['q1'] });
  assert.deepEqual(sent.use.prefillFields, [{ id: 51, type: 'text', value: '0012' }]);
  assert.equal(store.get(r.id).deal.quote.number, '0012');
});

test('a quote that had no number when signing started gets it once approved', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'Rollout', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const p = store.addPerson(r.id, { name: 'Sam Lee', email: 'sam@globex.example' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signing', doc_id: 7, person: p.id, by: 'Sam Lee', email: 'sam@globex.example', title: 'COO', option_name: 'Pro', addon_names: [], total: 900, currency: 'USD', quote: { id: 'q1', number: '' } }; });
  const sent = [];
  const deal = makeDeal({
    apps: { sign: fakeApp({ 'GET /api/v2/document/7/download': () => ({ status: 200, body: Buffer.from('%PDF-1.4') }) }), invoice: fakeApp({ 'POST /api/v1/quotes/bulk': () => ({}), 'GET /api/v1/quotes/q1': () => ({ data: { id: 'q1', number: '0004' } }) }) },
    store, seller: 'Acme', signHost: 'sign.acme.test', mail: { send: async (m) => { sent.push(m); } },
    personUrl: (x) => `https://rooms.acme.test/r/${x.token}`, manageUrl: () => 'https://rooms.acme.test/manage/rooms/x',
  });
  await deal.signed(store.get(r.id));
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(store.get(r.id).deal.quote.number, '0004');
  assert.match(sent.find((m) => m.to.email === OWNER.email).text, /Quote 0004 is approved in Invoices/);
});

test('the customer signed and a countersignature is to come: the owner is emailed and the team channel told, once', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'Rollout', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const p = store.addPerson(r.id, { name: 'Sam Lee', email: 'sam@globex.example' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signing', doc_id: 7, person: p.id, by: 'Sam Lee', email: 'sam@globex.example', title: 'COO', option_name: 'Pro', addon_names: [], total: 900, currency: 'USD', quote: { id: 'q1', number: '0009' }, started_at: store.now() }; });
  const doc = { id: 7, status: 'PENDING', recipients: [
    { id: 1, email: 'sam@globex.example', name: 'Sam Lee', role: 'SIGNER', signingStatus: 'SIGNED', token: 't1' },
    { id: 2, email: 'dana@acme.example', name: 'Dana Reyes', role: 'SIGNER', signingStatus: 'NOT_SIGNED', token: 't2' },
    { id: 3, email: 'files@acme.example', name: 'Files', role: 'CC', signingStatus: 'NOT_SIGNED', token: 't3' },
  ] };
  const sent = [];
  const posts = [];
  const chat = { post: async (room, text, o) => { posts.push({ room: room.id, text, team: o && o.team }); }, mention: async (e) => (e === OWNER.email ? '@dana' : '') };
  const deal = makeDeal({
    apps: { sign: fakeApp({ 'GET /api/v2/document/7': () => ({ status: 200, body: doc }) }), invoice: fakeApp({}) },
    store, chat, seller: 'Acme', signHost: 'sign.acme.test', mail: { send: async (m) => { sent.push(m); } },
    manageUrl: () => 'https://rooms.acme.test/manage/rooms/x',
  });
  assert.equal(store.get(r.id).chat, undefined, 'the room has no channels yet');
  await deal.check(store.get(r.id));
  await deal.check(store.get(r.id));
  assert.ok(store.get(r.id).deal.customer_signed_at);
  assert.equal(sent.length, 1, 'one email');
  assert.equal(sent[0].to.email, OWNER.email);
  assert.match(sent[0].subject, /^Countersign: Globex signed$/);
  assert.match(sent[0].text, /Dana Reyes countersigns here: https:\/\/sign\.acme\.test\/sign\/t2/);
  assert.doesNotMatch(sent[0].text, /t3/, 'not someone copied in');
  assert.equal(posts.length, 1, 'one post');
  assert.equal(posts[0].team, true);
  assert.match(posts[0].text, /^\*\*Sam Lee signed\.\*\* @dana: waiting for the countersignature\.\nDana Reyes countersigns here: https:\/\/sign\.acme\.test\/sign\/t2$/);
});

test('team posts go to rooms with chat on even before their channels are made', async () => {
  const { teamChat } = await import('../lib/chat.mjs');
  assert.equal(teamChat({}), true, 'chat on by default: the first post makes the channels');
  assert.equal(teamChat({ chat_on: false }), false);
  assert.equal(teamChat({ chat_on: false, chat: { team_channel_id: 't' } }), true, 'channels made earlier still get posts');
});

test('channel names carry the company and the room, so two deals with one company differ', () => {
  const a = channelNames({ company: 'Globex', title: 'North site' });
  const b = channelNames({ company: 'Globex', title: 'South site' });
  assert.notEqual(a.room, b.room);
  assert.match(a.room, /Globex/);
  assert.match(a.room, /North site/);
  assert.match(a.team, / · team$/);
  assert.ok(channelNames({ company: 'Globex', title: 'x'.repeat(200) }).team.length <= 64);
});

test('a closed room\'s channels: a late message brings back the customer\'s; reopening brings back the team\'s too', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  const restored = [];
  const app = fakeApp({
    'GET /api/v4/users/me': () => ({ id: 'bot' }),
    'DELETE /api/v4/channels/ch1': () => ({}), 'DELETE /api/v4/channels/ch2': () => ({}),
    'POST /api/v4/channels/ch1/restore': () => { restored.push('ch1'); return {}; },
    'POST /api/v4/channels/ch2/restore': () => { restored.push('ch2'); return {}; },
  });
  const chat = makeChat({ ...app, admin: app.call, team: 'acme', token: 't', base: 'http://mm' }, { store });
  await chat.archive(store.get(r.id));
  assert.ok(store.get(r.id).chat.archived_at);
  assert.equal(await chat.restore(store.get(r.id)), true);
  assert.deepEqual(restored, ['ch1']);
  assert.equal(store.get(r.id).chat.team_archived, true);
  assert.equal(await chat.restore(store.get(r.id), { team: true }), true);
  assert.deepEqual(restored, ['ch1', 'ch2']);
  assert.equal(store.get(r.id).chat.team_archived, undefined);
  assert.equal(await chat.restore(store.get(r.id), { team: true }), false);
});

test('seen: one thread reply under the last team message, edited as more people see it', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'ch1', team_channel_id: 'ch2' }; });
  store.appendLog(r.id, 'chat', { id: 'p1', from: 'team', name: 'Kim', text: 'Hi' });
  store.appendLog(r.id, 'chat', { id: 'p2', from: 'customer', name: 'Lee', text: 'Hello' });
  const sent = [];
  const app = fakeApp({
    'POST /api/v4/posts': (o) => { sent.push(['new', o.json.root_id, o.json.message]); return { id: 'reply1' }; },
    'PUT /api/v4/posts/reply1/patch': (o) => { sent.push(['edit', o.json.message]); return {}; },
  });
  const chat = makeChat({ ...app, team: 'acme', token: 't', base: 'http://mm' }, { store });
  assert.equal(await chat.seen(store.get(r.id), 'Lee Park', 'p2'), true);
  assert.equal(await chat.seen(store.get(r.id), 'Lee Park', 'p2'), false);
  assert.equal(await chat.seen(store.get(r.id), 'Ana Diaz', 'p1'), true);
  assert.equal(await chat.seen(store.get(r.id), 'Ana Diaz', 'nope'), false);
  assert.deepEqual(sent, [['new', 'p1', ':eyes: Seen by Lee Park'], ['edit', ':eyes: Seen by Lee Park, Ana Diaz']]);
});

test('working hours come from the Sales setup when it lists the seller, and from rooms otherwise', () => {
  const dir = tmp();
  const setupFile = path.join(dir, 'sales-setup.json');
  const team = makeTeam({ dir, setupFile, now: () => new Date('2026-12-01T18:00:00Z') });
  team.save('dana@acme.example', { name: 'Dana', time_zone: 'Asia/Tokyo', days: ['mon'], start: '08:00', end: '09:00' }, 'dana@acme.example');
  assert.equal(team.get('dana@acme.example').hours_from, 'rooms');
  fs.writeFileSync(setupFile, JSON.stringify({ topics: { team: { sellers: [
    { email: 'Dana@acme.example', name: 'Dana Reyes', time_zone: 'America/Denver', hours: { days: ['tue', 'wed'], start: '07:00', end: '15:00' } },
    { email: 'kim@acme.example', name: 'Kim Lo', time_zone: 'America/Chicago', hours: 'booking' },
    { email: 'bad', time_zone: 'Nowhere/Here', hours: 'booking' },
  ] } } }));
  const d = team.get('dana@acme.example');
  assert.deepEqual([d.time_zone, d.days, d.start, d.end, d.hours_from, d.name], ['America/Denver', ['tue', 'wed'], '07:00', '15:00', 'setup', 'Dana']);
  const k = team.get('kim@acme.example');
  assert.deepEqual([k.days.length, k.start, k.end, k.hours_from, k.booking_missing, k.name], [5, '09:00', '17:00', 'setup', true, 'Kim Lo']);
  assert.deepEqual(team.all().map((x) => x.email).sort(), ['dana@acme.example', 'kim@acme.example']);
  assert.equal(setupHours(null).size, 0);
  // Tuesday 11:00 in Denver: Dana is on.
  assert.equal(isWorking(d, new Date('2026-12-01T18:00:00Z')), true);
});

test('timers are kept in a file: one set before a restart fires after it, a cancelled one never does', async () => {
  const file = path.join(tmp(), 'timers.json');
  const first = makeTimers({ file });
  first.on('ping', () => assert.fail('the first process stopped before this was due'));
  first.start();
  first.set('a', 'ping', Date.now() + 30, { n: 1 });
  first.set('b', 'ping', Date.now() + 30, { n: 2 });
  first.cancel('b');
  first.stop();
  assert.equal(first.has('a'), true);
  const got = [];
  const second = makeTimers({ file });
  second.on('ping', (d, key) => { got.push([key, d.n]); });
  second.start();
  await new Promise((res) => setTimeout(res, 80));
  assert.deepEqual(got, [['a', 1]]);
  assert.equal(second.has('a'), false);
});

test('the room list finds won and lost rooms; reopening a lost room clears it', () => {
  const store = makeStore({ dir: tmp() });
  const won = store.create({ title: 'Won', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const lost = store.create({ title: 'Lost', company: 'Initech', owner: OWNER, template: 'blank' }, 'a');
  store.create({ title: 'Open', company: 'Umbrella', owner: OWNER, template: 'blank' }, 'a');
  store.edit(won.id, (x) => { x.won_at = '2026-12-01T00:00:00Z'; });
  store.archive(lost.id, 'a');
  store.edit(lost.id, (x) => { x.outcome = 'lost'; });
  assert.deepEqual(store.search({ status: 'won' }).rooms.map((r) => r.title), ['Won']);
  assert.deepEqual(store.search({ status: 'lost' }).rooms.map((r) => r.title), ['Lost']);
  assert.equal(store.search({ status: 'open' }).total, 2);
  store.reopen(lost.id, 'a');
  assert.equal(store.search({ status: 'lost' }).total, 0);
});

test('Postgres sign-in: SCRAM-SHA-256 gives the proof and server signature of RFC 7677', () => {
  const f = scramFinal('pencil', 'rOprNGfwEbeRWgbNEkqO', 'n=user,r=rOprNGfwEbeRWgbNEkqO', 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096');
  assert.equal(f.message, 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=');
  assert.equal(f.serverSig, '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
});

test('Booking schedules: weekly ranges, split days and date overrides, in the schedule\'s time zone', () => {
  const rows = [
    { email: 'dana@acme.example', tz: 'Asia/Tokyo', days: '{1,2,3,4,5}', start: '09:00', end: '12:00', date: null },
    { email: 'dana@acme.example', tz: 'Asia/Tokyo', days: '{1,2,3,4,5}', start: '13:00', end: '17:00', date: null },
    { email: 'dana@acme.example', tz: 'Asia/Tokyo', days: '{}', start: '00:00', end: '00:00', date: '2026-12-25' },
    { email: 'kim@acme.example', tz: 'America/Chicago', days: '{2,4}', start: '08:00', end: '16:00', date: null },
  ];
  const h = hoursFrom(rows);
  assert.equal(hoursText(h.get('dana@acme.example').ranges), 'Mon–Fri 09:00–12:00 and 13:00–17:00');
  assert.equal(hoursText(h.get('kim@acme.example').ranges), 'Tue 08:00–16:00, Thu 08:00–16:00');
  const dana = { time_zone: 'Asia/Tokyo', ...h.get('dana@acme.example') };
  // Tuesday 2026-12-01 in Tokyo: 10:00 on, 12:30 at lunch, 18:00 off.
  assert.equal(isWorking(dana, new Date('2026-12-01T01:00:00Z')), true);
  assert.equal(isWorking(dana, new Date('2026-12-01T03:30:00Z')), false);
  assert.equal(isWorking(dana, new Date('2026-12-01T09:00:00Z')), false);
  // Friday 2026-12-25 is overridden as a day off.
  assert.equal(isWorking(dana, new Date('2026-12-25T01:00:00Z')), false);

  const team = makeTeam({ dir: tmp(), booking: { get: (e) => h.get(e) || null } });
  team.save('dana@acme.example', { name: 'Dana', hours_source: 'booking', time_zone: 'UTC' }, 'dana@acme.example');
  team.save('lee@acme.example', { name: 'Lee', hours_source: 'booking', time_zone: 'UTC' }, 'lee@acme.example');
  team.save('kim@acme.example', { name: 'Kim', time_zone: 'UTC' }, 'kim@acme.example');
  const d = team.get('dana@acme.example');
  assert.deepEqual([d.hours_from, d.time_zone, d.hours_text], ['booking', 'Asia/Tokyo', 'Mon–Fri 09:00–12:00 and 13:00–17:00']);
  const l = team.get('lee@acme.example');
  assert.deepEqual([l.hours_from, l.booking_missing, l.time_zone], ['rooms', true, 'UTC']);
  assert.equal(team.get('kim@acme.example').hours_from, 'rooms');
});

test('hidden tabs: customers see only the tabs left, and just the proposal when both are hidden', () => {
  const h = (id, text) => ({ type: 'heading', props: { id, text, level: 'h2' } });
  const v = { version: 2, title: 'T', company: 'Globex', files: [], phase: 'onboarding',
    page: { root: { props: {} }, content: [h('p1', 'The proposal')] },
    pages: { onboarding: { content: [h('o1', 'Getting started')] }, support: { content: [h('s1', 'Help when you need it')] } } };
  const page = (o) => roomPage({ v, seller: 'Acme', people: [], url: () => '#', live: {}, ...o });
  const tabs = (html) => [...html.matchAll(/<a href="[^"]*"(?: aria-current="page")?>(\w+)<\/a>/g)].map((m) => m[1]).filter((t) => ['Onboarding', 'Support', 'Proposal'].includes(t));
  assert.deepEqual(tabs(page({})), ['Onboarding', 'Support', 'Proposal']);
  const noOnboarding = page({ hidden: ['onboarding'] });
  assert.deepEqual(tabs(noOnboarding), ['Support', 'Proposal']);
  assert.match(noOnboarding, /Help when you need it/);
  assert.match(page({ hidden: ['onboarding'], tab: 'onboarding' }), /Help when you need it/);
  const none = page({ hidden: ['onboarding', 'support'] });
  assert.doesNotMatch(none, /room-tabs/);
  assert.match(none, /The proposal/);
});

test('support: a person\'s first question starts a help desk conversation, later ones join it, team answers come back', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  const lee = store.addPerson(r.id, { name: 'Lee Park', email: 'lee@globex.example' }, 'a');
  const app = fakeApp({
    'POST /api/v1/conversations': (o) => ({ status: 200, body: { status: 'success', data: { uuid: 'c-1', subject: o.json.subject } } }),
    'POST /api/v1/conversations/c-1/messages': () => ({ status: 200, body: { status: 'success', data: {} } }),
  });
  const support = makeSupport({ app: { ...app, inbox: 3 }, store });
  await support.ask(store.get(r.id), store.get(r.id).people[0], 'How do we add users?\n\nWe have 40.');
  const created = app.calls.find((c) => c.key === 'POST /api/v1/conversations').json;
  assert.deepEqual([created.inbox_id, created.contact_email, created.first_name, created.last_name, created.initiator], [3, 'lee@globex.example', 'Lee', 'Park', 'contact']);
  assert.equal(created.subject, 'Globex: How do we add users?');
  assert.equal(created.content, '<p>How do we add users?</p><p>We have 40.</p>');
  await support.ask(store.get(r.id), store.get(r.id).people[0], 'And SSO?');
  assert.equal(app.calls.find((c) => c.key === 'POST /api/v1/conversations/c-1/messages').json.sender_type, 'contact');
  const msg = (extra) => ({ event: 'message.created', payload: { uuid: 'm1', conversation_uuid: 'c-1', sender_type: 'agent', type: 'outgoing', private: false, content: '<p>Admin &gt; Users.</p>', author: { first_name: 'Kim', last_name: 'Lo' }, ...extra } });
  assert.equal(support.received(msg({ private: true, uuid: 'n1' })), null);
  assert.equal(support.received(msg({ conversation_uuid: 'other' })), null);
  assert.equal(support.received(msg({})).text, 'Admin > Users.');
  assert.equal(support.received(msg({})), null);
  assert.deepEqual(support.history(store.get(r.id), { id: lee.id }).map((e) => [e.from, e.name]), [['customer', 'Lee Park'], ['customer', 'Lee Park'], ['support', 'Kim Lo']]);
  const body = '{"event":"message.created"}';
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(body).digest('hex');
  assert.equal(signedBy(body, sig, 's3cret'), true);
  assert.equal(signedBy(body, sig, 'other'), false);
  assert.equal(signedBy(body, '', 's3cret'), false);
});

test('readiness: template text, placeholders, empty Files blocks and a missing contact are flagged', async () => {
  const { originOf, checkTab, textHash } = await import('../lib/ready.mjs');
  const page = { root: { props: { contact_email: 'kim@acme.example' } }, content: [
    { type: 'hero', props: { id: 'h', headline: 'Getting Globex started', intro: 'Here is the plan.' } },
    { type: 'text', props: { id: 't', title: 'Dates', body: 'We start on [date].' } },
    { type: 'files', props: { id: 'f', title: 'Guides', group: 'all' } },
    { type: 'people', props: { id: 'p', title: 'Who does what' } },
  ] };
  const origin = originOf(page);
  page.content[1].props.body = 'We start on [date], see [the guide](https://x.example).';
  const gaps = checkTab('onboarding', page, { origin });
  assert.deepEqual(gaps.map((g) => [g.block, g.reason.split(' ')[0]]), [['h', 'Still'], ['t', 'A'], ['f', 'No']]);
  assert.equal(checkTab('onboarding', page, { origin, kept: { h: textHash(page.content[0]) }, files: [{ kind: 'pdf' }] }).length, 1);
  assert.equal(checkTab('support', { root: { props: {} }, content: [] })[0].reason, 'The tab is empty.');
  assert.match(checkTab('support', { root: { props: {} }, content: [{ type: 'people', props: { id: 'x' } }] })[0].reason, /contact email/);
});
