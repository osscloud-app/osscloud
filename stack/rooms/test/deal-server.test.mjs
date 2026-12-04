// The rooms server as a process with a fake Sign and Invoices: accepting
// from a customer's link, the signed copy's link, and a timers file that
// can't be written.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFakeApps } from './fake-apps.mjs';
import { browser, fakeSmtp } from './browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-deal-srv-'));
// timers.json as a folder: every timer save fails.
fs.mkdirSync(path.join(data, 'timers.json'));
let srv;
let base;
let apps;
let smtp;
const logs = [];
const mails = [];

test.before(async () => {
  apps = await startFakeApps();
  smtp = fakeSmtp(mails);
  await new Promise((res) => smtp.listen(0, '127.0.0.1', res));
  const port = 25000 + Math.floor(Math.random() * 2000);
  srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: data, ROOMS_API_KEY: 'test-key', ROOMS_HOST: 'rooms.acme.test', COMPANY_NAME: 'Acme', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_FROM: 'rooms@acme.example', ROOMS_ENTRY_PER_MINUTE: '1000', ...apps.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', (d) => logs.push(String(d)));
  srv.stderr.on('data', (d) => logs.push(String(d)));
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(async () => { srv.kill(); smtp.close(); await apps.close(); });

const STAFF = { 'X-Rooms-Key': 'test-key', 'X-Rooms-As': 'dana@acme.example', 'X-Rooms-As-Name': 'Dana Reyes', 'X-Rooms-Groups': 'app-crm' };
const api = async (method, p, body) => (await fetch(`${base}/api/rooms${p}`, { method, headers: { ...STAFF, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
const lastCode = () => /Subject: (\d{6}) is your code/.exec(mails[mails.length - 1] || '')[1];

// Lee's browser in the room, past the emailed code Accept asks for.
async function inAndChecked(link) {
  const b = browser(base, link);
  await b.enter('lee@globex.example');
  await b.go('POST', '/code', {});
  assert.equal((await b.go('POST', '/verify', { code: lastCode() })).status, 200);
  return b;
}

// A published room with price options and a Sign template, and Lee in it.
async function roomWithLink(props = {}) {
  const c = await api('POST', '', { title: 'Pilot', company: 'Globex', template: 'quick-quote' });
  const page = c.room.page;
  page.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Basic', price: 100 }, { name: 'Pro', price: 200 }], addons: [], sign_template: '12', ...props } });
  await api('PUT', `/${c.room.id}`, { page });
  const p = await api('POST', `/${c.room.id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${c.room.id}/publish`, { note: '' });
  const b = await inAndChecked(p.person.link);
  return { id: c.room.id, go: b.go, link: p.person.link };
}

test('Accept and sign asks for the code emailed to the person, then goes to signing', async () => {
  const c = await api('POST', '', { title: 'Pilot', company: 'Globex', template: 'quick-quote' });
  const page = c.room.page;
  page.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Basic', price: 100 }], addons: [], sign_template: '12' } });
  await api('PUT', `/${c.room.id}`, { page });
  const p = await api('POST', `/${c.room.id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${c.room.id}/publish`, { note: '' });
  const lee = browser(base, p.person.link);
  await lee.enter('lee@globex.example');
  const html = await (await lee.go('GET')).text();
  assert.match(html, /We email you a code first/);
  const ask = await lee.go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(ask.status, 401);
  assert.deepEqual(await ask.json(), { ok: false, code: true, to: 'l•••@globex.example', message: 'Enter the code we email you first.' });
  assert.equal((await lee.go('POST', '/code', {})).status, 200);
  assert.match(mails[mails.length - 1], /Subject: \d{6} is your code for Pilot/);
  assert.equal((await lee.go('POST', '/verify', { code: lastCode() })).status, 200);
  const ok = await lee.go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match((await ok.json()).signing_url, /^https:\/\/sign\.acme\.test\/sign\/tok\d+$/);
});

test('accepting works when the timers file can\'t be saved', async () => {
  const { go } = await roomWithLink();
  const r = await go('POST', '/accept', { block: 'opt', option: 1, name: 'Lee Park', email: 'lee@globex.example' });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.match(d.signing_url, /^https:\/\/sign\.acme\.test\/sign\/tok\d+$/);
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(logs.some((l) => /accept timer/.test(l)), 'the failed timer save is logged');
});

test('the signed copy\'s link says it\'s being prepared until Sign gives the copy, then serves it', async () => {
  const { go } = await roomWithLink();
  const a = await (await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' })).json();
  const doc = Number(a.signing_url.split('tok').pop());
  apps.state.downloadFails = true;
  apps.sign(doc);
  const st = await (await go('GET', '/deal/status')).json();
  assert.equal(st.status, 'signed');
  const first = await go('GET', '/deal/signed.pdf');
  assert.equal(first.status, 200);
  assert.match(await first.text(), /being prepared/);
  apps.state.downloadFails = false;
  const second = await go('GET', '/deal/signed.pdf');
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('content-type'), 'application/pdf');
  assert.match(Buffer.from(await second.arrayBuffer()).subarray(0, 5).toString(), /%PDF-/);
});

test('back from signing with a countersignature to come: the status says so, and the page shows it waiting', async () => {
  const { go } = await roomWithLink();
  const a = await (await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' })).json();
  const doc = apps.state.docs.get(Number(a.signing_url.split('tok').pop()));
  doc.recipients.push({ ...doc.recipients[0], id: 99, email: 'dana@acme.example', name: 'Dana Reyes', role: 'SIGNER', signingStatus: 'NOT_SIGNED', token: 'tokcounter' });
  let st = await (await go('GET', '/deal/status')).json();
  assert.deepEqual([st.status, st.countersigning], ['signing', false]);
  doc.recipients[0].signingStatus = 'SIGNED';
  st = await (await go('GET', '/deal/status')).json();
  assert.deepEqual([st.status, st.countersigning], ['signing', true]);
  const html = await (await go('GET')).text();
  assert.match(html, /Waiting for the countersignature/);
  assert.doesNotMatch(html, /Continue signing/);
});

test('back from signing with nobody left to sign: the page says the signed copy is being made, then shows it signed', async () => {
  const { go } = await roomWithLink();
  const a = await (await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' })).json();
  const id = Number(a.signing_url.split('tok').pop());
  const doc = apps.state.docs.get(id);
  for (const x of doc.recipients.slice(1)) x.role = 'CC';
  doc.recipients[0].signingStatus = 'SIGNED';
  let st = await (await go('GET', '/deal/status')).json();
  assert.deepEqual([st.status, st.countersigning, st.finishing], ['signing', false, true]);
  const html = await (await go('GET')).text();
  assert.match(html, /Getting the signed copy ready/);
  assert.doesNotMatch(html, /Waiting for the countersignature|Continue signing/);
  apps.sign(id);
  st = await (await go('GET', '/deal/status')).json();
  assert.equal(st.status, 'signed');
});

// Per-unit options: 80 seats in groups of 10, a one-time fee and a per-group add-on.
const UNIT = { unit_label: 'seats', quantity: 80, unit_group: 10, sign_template: '13',
  options: [{ name: 'Basic', price: 50, per: 'year' }, { name: 'Pro', price: 120, per: 'year', one_time: 400, one_time_label: 'Set-up' }],
  addons: [{ name: 'Reports', price: 5, per_unit: true }, { name: 'Design', price: 100 }] };

test('per-unit options: the quote counts groups, the one-time fee is its own line, and the agreement names the quantity', async () => {
  const { go } = await roomWithLink(UNIT);
  const before = apps.state.quotes.length;
  const r = await go('POST', '/accept', { block: 'opt', option: 1, addons: [0, 1], quantity: 400, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(r.status, 200, await r.text());
  const q = apps.state.quotes[before];
  assert.deepEqual(q.line_items.map((l) => [l.product_key, l.quantity, l.cost]), [['Pro, 80 seats', 8, 120], ['Set-up', 1, 400], ['Reports', 8, 5], ['Design', 1, 100]], 'the customer can\'t change the quantity here, so 400 is ignored');
  assert.match(q.line_items[0].notes, /^80 seats \(8 × 10\)\. Per year/);
  const fields = Object.fromEntries(apps.state.uses.at(-1).prefillFields.map((f) => [f.id, f.value]));
  assert.equal(fields[7], 'Pro, 80 seats');
  assert.equal(fields[8], '1,500 USD', '8 × 120 + 400 + 8 × 5 + 100');
});

test('per-unit options the customer may change: their quantity is priced, kept within the block\'s fewest and most', async () => {
  const { go } = await roomWithLink({ ...UNIT, quantity_editable: true, quantity_min: 20, quantity_max: 200 });
  const before = apps.state.quotes.length;
  const r = await go('POST', '/accept', { block: 'opt', option: 0, quantity: 35, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(r.status, 200, await r.text());
  assert.deepEqual(apps.state.quotes[before].line_items.map((l) => [l.product_key, l.quantity, l.cost]), [['Basic, 35 seats', 4, 50]]);
  const again = await go('POST', '/accept', { block: 'opt', option: 0, quantity: 5000, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(again.status, 200);
  assert.deepEqual(apps.state.quotes.at(-1).line_items.map((l) => [l.product_key, l.quantity]), [['Basic, 200 seats', 20]], 'above the most: priced at the most');
});

test('discounts: a live one is a minus line on the quote and in the agreement\'s total; an ended one is left out', async () => {
  const { go } = await roomWithLink({ ...UNIT, discounts: [
    { label: 'Free onboarding', kind: 'percent', value: 100, on: 'once', until: '2999-12-31' },
    { label: 'Ended', kind: 'amount', value: 50, until: '2000-01-31' },
  ] });
  const before = apps.state.quotes.length;
  const r = await go('POST', '/accept', { block: 'opt', option: 1, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(r.status, 200, await r.text());
  const q = apps.state.quotes[before];
  assert.deepEqual(q.line_items.map((l) => [l.product_key, l.quantity, l.cost]), [['Pro, 80 seats', 8, 120], ['Set-up', 1, 400], ['Free onboarding', 1, -400]]);
  assert.match(q.line_items[2].notes, /^Accept by /);
  const fields = Object.fromEntries(apps.state.uses.at(-1).prefillFields.map((f) => [f.id, f.value]));
  assert.equal(fields[8], '960 USD');
});

// A published room for another company, so its Invoices client is its own.
async function roomFor(company, currency) {
  const c = await api('POST', '', { title: 'Pilot', company, template: 'quick-quote' });
  const page = c.room.page;
  page.content.push({ type: 'options', props: { id: 'opt', currency, options: [{ name: 'Basic', price: 100 }], addons: [], sign_template: '12' } });
  await api('PUT', `/${c.room.id}`, { page });
  const p = await api('POST', `/${c.room.id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  await api('POST', `/${c.room.id}/publish`, { note: '' });
  return { id: c.room.id, go: (await inAndChecked(p.person.link)).go };
}

test('a new Invoices client is made in the room\'s currency: EUR and USD', async () => {
  for (const [company, currency, id] of [['Initech', 'EUR', '3'], ['Umbrella', 'USD', '1']]) {
    const { go } = await roomFor(company, currency);
    const r = await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' });
    assert.equal(r.status, 200, await r.text());
    const made = apps.state.clients.filter((c) => c.name === company);
    assert.equal(made.length, 1);
    assert.deepEqual(made[0].settings, { currency_id: id }, `${currency} is Invoices currency ${id}`);
  }
});

test('an existing client in another currency is left as it is, gets the quote, and the team is told', async () => {
  apps.state.existing.push({ id: 'old1', name: 'Hooli', currency_id: '1' });
  const { go, id } = await roomFor('Hooli', 'EUR');
  const before = apps.state.quotes.length;
  const r = await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(r.status, 200, await r.text());
  assert.equal(apps.state.clients.filter((c) => c.name === 'Hooli').length, 0, 'no new or changed client');
  assert.equal(apps.state.quotes[before].client_id, 'old1');
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(logs.some((l) => l.includes(`room ${id}: Hooli is set to USD in Invoices, but this room's prices are in EUR`)), logs.join(''));
});

test('an existing client in the room\'s currency gets no note', async () => {
  apps.state.existing.push({ id: 'old2', name: 'Vandelay', currency_id: '3' });
  const { go, id } = await roomFor('Vandelay', 'EUR');
  const r = await go('POST', '/accept', { block: 'opt', option: 0, name: 'Lee Park', email: 'lee@globex.example' });
  assert.equal(r.status, 200, await r.text());
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(!logs.some((l) => l.includes(`room ${id}: Vandelay is set to`)));
});
