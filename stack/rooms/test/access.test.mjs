// Who gets into a room: its one link, an email on its People list, a code
// for a second browser, access requests, colleagues' invitations and
// a person's own link. A fake SMTP server catches the emails.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browser, fakeSmtp, decoded } from './browser.mjs';
import { makeStore } from '../lib/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-access-'));
const mails = [];
let smtp;
let srv;
let base;

// A published room with no room token on file, and Ana's own link.
const LEGACY = 'legacyLinkForAna0000000000000000';
let legacyRoom;
function seedLegacy() {
  const s = makeStore({ dir: data });
  const r = s.create({ title: 'Older', company: 'Initech', owner: { email: 'dana@acme.example', name: 'Dana Reyes' }, template: 'quick-quote' }, 'dana@acme.example');
  s.addPerson(r.id, { name: 'Ana Diaz', email: 'ana@initech.example' }, 'dana@acme.example');
  s.publish(r.id, '', 'dana@acme.example');
  const file = path.join(data, 'rooms', r.id, 'room.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.token;
  saved.people[0].token = LEGACY;
  fs.writeFileSync(file, JSON.stringify(saved));
  legacyRoom = r.id;
}

test.before(async () => {
  seedLegacy();
  smtp = fakeSmtp(mails);
  await new Promise((res) => smtp.listen(0, '127.0.0.1', res));
  const port = 23000 + Math.floor(Math.random() * 2000);
  srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: data, ROOMS_API_KEY: 'test-key', ROOMS_HOST: 'rooms.acme.test', COMPANY_NAME: 'Acme', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_FROM: 'rooms@acme.example', ROOMS_ENTRY_PER_MINUTE: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => { srv.kill(); smtp.close(); });

const STAFF = { 'X-Rooms-Key': 'test-key', 'X-Rooms-As': 'dana@acme.example', 'X-Rooms-As-Name': 'Dana Reyes', 'X-Rooms-Groups': 'app-crm' };
const api = (method, p, body) => fetch(`${base}/api/rooms${p}`, { method, headers: { ...STAFF, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const roomOf = async (id) => (await (await api('GET', `/${id}`)).json()).room;
const lastCode = () => /Subject: (\d{6}) is your code/.exec(mails[mails.length - 1] || '')[1];
const mailTo = (who) => mails.filter((m) => new RegExp(`To: [^\\r\\n]*<${who.replace(/[.@]/g, '\\$&')}>`).test(m));
const settle = () => new Promise((res) => setTimeout(res, 80));

async function published(title, company) {
  const c = await (await api('POST', '', { title, company, template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${id}/publish`, { note: '' });
  return { id, link: (await roomOf(id)).link };
}

test('the room link: a listed email enters at once; anyone else asks the seller, who approves, and they get the link', async () => {
  const { id, link } = await published('Pilot', 'Globex');
  const lee = browser(base, link);
  const first = await lee.go('GET');
  const page = await first.text();
  assert.match(page, /Enter your work email/);
  assert.match(page, /Dana Reyes from Acme shared a room with you/);
  assert.doesNotMatch(page, /Pilot|Globex/, 'nothing of the proposal before entry');
  assert.equal((await lee.go('GET', '/chat')).status, 401);
  assert.equal((await lee.enter('not an email')).status, 400);
  assert.deepEqual((await lee.enter('Lee@Globex.example')).body, { ok: true, code: false });
  assert.match(await (await lee.go('GET')).text(), /Pilot/);

  const ari = browser(base, link);
  const asked = await ari.enter('ari@partner.example');
  assert.equal(asked.body.requested, true);
  assert.equal(asked.body.message, 'We\'ve asked Dana Reyes to give you access. You\'ll get an email when you\'re in.');
  await settle();
  assert.equal(mails.filter((m) => /Subject: ari@partner\.example asks to open Pilot/.test(m)).length, 1);
  assert.match(mails.find((m) => /asks to open Pilot/.test(m)), /To: "?Dana Reyes"? <dana@acme\.example>/);
  await ari.enter('ari@partner.example');
  await settle();
  assert.equal(mails.filter((m) => /Subject: ari@partner\.example asks to open Pilot/.test(m)).length, 1, 'asking again tells nobody again');
  let r = await roomOf(id);
  assert.deepEqual(r.invites.map((i) => [i.email, i.kind, i.name]), [['ari@partner.example', 'request', 'Ari']]);
  assert.match(await (await ari.go('GET')).text(), /Enter your work email/);

  await api('POST', `/${id}/invites/${r.invites[0].id}`, { approve: true });
  const welcome = mailTo('ari@partner.example').pop();
  assert.match(welcome, /Subject: You can open Pilot now/);
  assert.ok(decoded(welcome).includes(link), 'the email has the room link');
  r = await roomOf(id);
  assert.ok(r.people.some((p) => p.email === 'ari@partner.example'));
  assert.equal(r.invites.length, 0);
  assert.deepEqual((await ari.enter('ari@partner.example')).body, { ok: true, code: false });
  assert.match(await (await ari.go('GET')).text(), /Pilot/);

  // A declined request isn't sent to the seller again for a week.
  const bea = browser(base, link);
  await bea.enter('bea@other.example');
  r = await roomOf(id);
  await api('POST', `/${id}/invites/${r.invites[0].id}`, { approve: false });
  await bea.enter('bea@other.example');
  assert.equal((await roomOf(id)).invites.length, 0);

  // Removed from People: the remembered browser is out, and their email asks again.
  const leeId = r.people.find((p) => p.email === 'lee@globex.example').id;
  await api('DELETE', `/${id}/people/${leeId}`);
  assert.match(await (await lee.go('GET')).text(), /Enter your work email/);
  assert.equal((await lee.enter('lee@globex.example')).body.requested, true);
});

test('a second browser for the same email needs the emailed code; the wrong one, or someone else\'s browser, gets nowhere', async () => {
  const { id, link } = await published('Second', 'Globex');
  const lee = browser(base, link);
  await lee.enter('lee@globex.example');
  await lee.go('POST', '/e', { events: [{ type: 'open' }] });
  const phone = browser(base, link);
  assert.deepEqual((await phone.enter('lee@globex.example')).body, { ok: true, code: true });
  const ask = await (await phone.go('GET')).text();
  assert.match(ask, /Check it's you/);
  assert.match(ask, /l•••@globex\.example/);
  assert.doesNotMatch(ask, /Second|Globex/);
  assert.match(await (await phone.go('GET', '?signed=1')).text(), /Thanks for signing\./);
  assert.equal((await phone.go('GET', '/chat')).status, 401);
  assert.equal((await phone.go('POST', '/code', {})).status, 200);
  assert.match(mails[mails.length - 1], /To: "?Lee Park"? <lee@globex\.example>/);
  const code = lastCode();
  assert.equal((await phone.go('POST', '/verify', { code: code === '000000' ? '111111' : '000000' })).status, 400);
  // Another browser can't use the code sent for this one.
  const thief = browser(base, link);
  await thief.enter('lee@globex.example');
  assert.equal((await thief.go('POST', '/verify', { code })).status, 400);
  assert.equal((await phone.go('POST', '/verify', { code })).status, 200);
  assert.match(await (await phone.go('GET')).text(), /Second/);
  assert.match(await (await thief.go('GET')).text(), /Check it's you/);
  // "Use another email" starts over.
  await thief.go('POST', '/forget', {});
  assert.match(await (await thief.go('GET')).text(), /Enter your work email/);
  const r = await roomOf(id);
  assert.equal(r.people[0].browsers.length, 2, 'the seller sees both browsers');
  assert.ok(r.people[0].browsers.some((b) => b.checked));
});

test('codes run out after five wrong tries; a browser gets five emails a minute at the entry screen', async () => {
  const { link } = await published('Tries', 'Initech');
  await browser(base, link).enter('lee@globex.example');
  const b = browser(base, link);
  await b.enter('lee@globex.example');
  await b.go('POST', '/code', {});
  const code = lastCode();
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await b.go('POST', '/verify', { code: wrong })).status, 400);
  const late = await b.go('POST', '/verify', { code });
  assert.equal(late.status, 400);
  assert.match((await late.json()).message, /expired/);
  const c = browser(base, link);
  await c.go('GET');
  const out = [];
  for (let i = 0; i < 6; i++) out.push((await c.enter(`guess${i}@globex.example`)).status);
  assert.deepEqual(out, [200, 200, 200, 200, 200, 429]);
});

test('customers invite colleagues: their own company\'s domain joins at once, anyone else waits for the team; both get the room link', async () => {
  const c = await (await api('POST', '', { title: 'Invites', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${id}/people`, { name: 'Gus Hale', email: 'gus@gmail.com' });
  await api('POST', `/${id}/publish`, { note: '' });
  const link = (await roomOf(id)).link;
  const lee = browser(base, link);
  await lee.enter('lee@globex.example');

  const same = await (await lee.go('POST', '/invite', { name: 'Kai Moss', email: 'Kai@Globex.example' })).json();
  assert.equal(same.added, true);
  assert.match(same.message, /gets the room link by email/);
  assert.ok((await roomOf(id)).people.some((p) => p.email === 'kai@globex.example'));
  const kaiMail = mailTo('kai@globex.example').pop();
  assert.match(kaiMail, /Subject: Lee Park invited you to Invites/);
  assert.ok(decoded(kaiMail).includes(link));
  assert.match(decoded(kaiMail), /enter kai@globex\.example to get in/);

  assert.equal((await lee.go('POST', '/invite', { name: 'Kai Moss', email: 'kai@globex.example' })).status, 400);
  const other = await (await lee.go('POST', '/invite', { name: 'Ari Vance', email: 'ari@partner.example' })).json();
  assert.equal(other.added, false);
  await settle();
  assert.match(mails.find((m) => /Subject: Lee Park asks to add Ari Vance/.test(m)) || '', /To: "?Dana Reyes"? <dana@acme\.example>/);
  let r = await roomOf(id);
  assert.deepEqual(r.invites.map((i) => [i.email, i.by, i.kind]), [['ari@partner.example', 'Lee Park', 'invite']]);

  const gus = browser(base, link);
  await gus.enter('gus@gmail.com');
  assert.equal((await (await gus.go('POST', '/invite', { name: 'Bea Cole', email: 'bea@gmail.com' })).json()).added, false, 'a free email address isn\'t a company');

  r = await roomOf(id);
  const ari = r.invites.find((i) => i.email === 'ari@partner.example');
  const bea = r.invites.find((i) => i.email === 'bea@gmail.com');
  await api('POST', `/${id}/invites/${ari.id}`, { approve: true });
  assert.ok(decoded(mailTo('ari@partner.example').pop()).includes(link));
  await api('POST', `/${id}/invites/${bea.id}`, { approve: false });
  r = await roomOf(id);
  assert.ok(r.people.some((p) => p.email === 'ari@partner.example'));
  assert.ok(!r.people.some((p) => p.email === 'bea@gmail.com'));
  assert.equal((await api('POST', `/${id}/invites/${bea.id}`, { approve: true })).status, 400);
});

test('a person\'s own link opens the room as that person, then moves to the room link', async () => {
  const r = await roomOf(legacyRoom);
  assert.equal(r.people[0].link, r.link, 'no personal link is shown');
  const ana = browser(base, `${base}/r/${LEGACY}`);
  const opening = await ana.go('GET', '?tab=proposal');
  const page = await opening.text();
  assert.match(page, /id="open-room"/);
  assert.match(page, new RegExp(`action="/r/${LEGACY}/open\\?tab=proposal"`));
  assert.doesNotMatch(page, /Older|Initech/);
  const moved = await ana.go('POST', '/open?tab=proposal');
  assert.equal(moved.status, 303);
  assert.equal(moved.headers.get('location'), `/r/${r.link.split('/').pop()}?tab=proposal`);
  assert.match(await (await fetch(`${base}${moved.headers.get('location')}`, { headers: { Cookie: ana.cookie } })).text(), /Older/);
  // Removed: the old link stops.
  await api('DELETE', `/${legacyRoom}/people/${r.people[0].id}`);
  assert.equal((await fetch(`${base}/r/${LEGACY}`)).status, 404);
});

test('Send proposal: the dialog starts from the seller\'s templates; one email goes to everyone in To, the seller in Cc, replies to the seller', async () => {
  const c = await (await api('POST', '', { title: 'Proposal', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const pg = c.room.page;
  pg.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Basic', price: 40 }], discounts: [{ label: 'Free set-up', kind: 'amount', value: 150, until: '2999-12-15' }] } });
  await api('PUT', `/${id}`, { page: pg });
  await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${id}/people`, { name: 'Kai Moss', email: 'kai@globex.example' });
  assert.equal((await api('POST', `/${id}/proposal/send`, {})).status, 400, 'not before it\'s published');
  await api('POST', `/${id}/publish`, { note: '' });
  const link = (await roomOf(id)).link;
  const draft = (await (await api('GET', `/${id}/proposal`)).json()).proposal;
  assert.deepEqual(draft.to.map((p) => p.email), ['lee@globex.example', 'kai@globex.example']);
  assert.equal(draft.subject, 'Your proposal from Dana Reyes');
  assert.match(draft.body, /^Hi Lee and Kai,/);
  assert.ok(draft.body.includes(link));
  assert.match(draft.body, /Free set-up if you accept by December 15/);
  assert.equal(draft.values.offer, 'Free set-up if you accept by December 15');

  assert.equal((await api('POST', `/${id}/proposal/send`, { to: ['ari@partner.example'] })).status, 400);
  const before = mails.length;
  const sent = await (await api('POST', `/${id}/proposal/send`, { to: ['lee@globex.example', 'kai@globex.example'], subject: 'Our proposal', body: `Hi both,\n\nHere it is: ${link}` })).json();
  assert.deepEqual(sent.sent, { via: 'deal rooms', to: ['lee@globex.example', 'kai@globex.example'], cc: ['dana@acme.example'], subject: 'Our proposal' });
  assert.equal(mails.length, before + 1, 'one email for everyone');
  const m = mails[mails.length - 1];
  assert.match(m, /To: "?Lee Park"? <lee@globex\.example>, "?Kai Moss"? <kai@globex\.example>/);
  assert.match(m, /Cc: "?Dana Reyes"? <dana@acme\.example>/);
  assert.match(m, /Reply-To: <dana@acme\.example>/);
  assert.match(m, /Subject: Our proposal/);
  assert.ok(decoded(m).includes(`<a href="${link}">${link}</a>`));

  // Only Lee, in the email app: logged, nothing sent; the fill-ins follow who's ticked.
  const app = await (await api('POST', `/${id}/proposal/send`, { to: ['lee@globex.example'], via: 'email app', cc_me: false })).json();
  assert.deepEqual(app.sent.cc, []);
  assert.equal(mails.length, before + 1);
  const act = (await (await api('GET', `/${id}/activity`)).json()).activity;
  assert.deepEqual(act.proposals.map((x) => [x.via, x.to.length]), [['email app', 1], ['deal rooms', 2]]);

  // The seller's own templates, from their defaults.
  await fetch(`${base}/api/me`, { method: 'PUT', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: JSON.stringify({ proposal_subject: '{company}: the proposal', proposal_body: 'Hello {first_names}\n{offer}\n{link}\n{my_name}, {my_title}' }) });
  const mine = (await (await api('GET', `/${id}/proposal`)).json()).proposal;
  assert.equal(mine.subject, 'Globex: the proposal');
  assert.equal(mine.body, `Hello Lee and Kai\nFree set-up if you accept by December 15\n${link}\nDana Reyes,`);
  await fetch(`${base}/api/me`, { method: 'PUT', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: JSON.stringify({ proposal_subject: '', proposal_body: '' }) });
  assert.equal((await (await api('GET', `/${id}/proposal`)).json()).proposal.subject, 'Your proposal from Dana Reyes', 'empty goes back to the default');
});
