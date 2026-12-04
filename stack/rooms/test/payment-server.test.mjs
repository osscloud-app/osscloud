// The rooms server as a process with a fake Sign and Invoices: a room with
// payment on can't be published without the customer's client and its
// group's tax; the
// prices and quote carry the tax; signing makes the invoice once; the
// Payment tab follows payments added and deleted in Invoices.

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
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-pay-srv-'));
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
  const port = 27000 + Math.floor(Math.random() * 2000);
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
const call = async (method, p, body) => fetch(`${base}/api/rooms${p}`, { method, headers: { ...STAFF, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const api = async (method, p, body) => (await call(method, p, body)).json();
const lastCode = () => /Subject: (\d{6}) is your code/.exec(mails.filter((m) => /is your code/.test(m)).at(-1) || '')[1];

test('payment: client and tax before publishing, tax on the price and quote, one invoice at signing, and the Payment tab follows Invoices', async () => {
  const c = await api('POST', '', { title: 'Pilot', company: 'Initech', template: 'quick-quote' });
  const id = c.room.id;
  const page = c.room.page;
  page.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Pro', price: 200 }], addons: [{ name: 'Setup', price: 100 }], sign_template: '12' } });
  await api('PUT', `/${id}`, { page });
  const p = await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@initech.example' });

  // Payment on: no client, then no tax, stop publishing, even when forced.
  let r = (await api('PUT', `/${id}/payment`, { on: true })).room;
  assert.equal(r.payment.on, true);
  assert.equal(r.not_ready[0].tab, 'payment');
  let pub = await call('POST', `/${id}/publish`, { note: '', force: true });
  assert.equal(pub.status, 409);
  assert.match((await pub.json()).not_ready[0].reason, /Pick the customer in Invoices/);
  r = (await api('PUT', `/${id}/payment`, { create: true })).room;
  assert.equal(r.payment.client.name, 'Initech');
  assert.equal(apps.state.clients.at(-1).settings.currency_id, '1', 'made in the room\'s currency');
  pub = await call('POST', `/${id}/publish`, { note: '' });
  assert.equal(pub.status, 409);
  assert.match((await pub.json()).not_ready[0].reason, /tax/);
  assert.equal((await call('PUT', `/${id}/payment`, { taxes: [{ name: 'Sales tax', rate: 5 }] })).status, 400, 'the room doesn\'t set the tax');
  // A group with no Default Tax Rate on is still not set.
  apps.state.groups.set('g1', { name: 'Unsorted', settings: {} });
  apps.state.byId.get(r.payment.client.id).group_settings_id = 'g1';
  r = (await api('GET', `/${id}/payment`)).room;
  assert.equal(r.payment.tax_set, false);
  assert.match(r.not_ready[0].reason, /tax group in Invoices/);
  // The customer's group has the tax.
  apps.state.groups.set('g2', { name: 'US sales tax', settings: { tax_name1: 'Sales tax', tax_rate1: 5, tax_name2: '', tax_rate2: 0 } });
  apps.state.byId.get(r.payment.client.id).group_settings_id = 'g2';
  r = (await api('GET', `/${id}/payment`)).room;
  assert.deepEqual(r.payment.taxes, [{ name: 'Sales tax', rate: 5 }]);
  assert.equal(r.payment.tax_set, true);
  assert.equal(r.payment.group.name, 'US sales tax');
  assert.equal((await call('POST', `/${id}/publish`, { note: '' })).status, 200);

  // The customer sees the tax, accepts and signs.
  const lee = browser(base, p.person.link);
  await lee.enter('lee@initech.example');
  const html = await (await lee.go('GET')).text();
  assert.match(html, /Sales tax \(5%\)/);
  assert.match(html, /data-total>210 USD</);
  await lee.go('POST', '/code', {});
  assert.equal((await lee.go('POST', '/verify', { code: lastCode() })).status, 200);
  const before = apps.state.quotes.length;
  const acc = await lee.go('POST', '/accept', { block: 'opt', option: 0, addons: [0], name: 'Lee Park', email: 'lee@initech.example' });
  assert.equal(acc.status, 200, await acc.clone().text());
  const q = apps.state.quotes[before];
  assert.equal(q.client_id, r.payment.client.id, 'the room\'s client');
  assert.deepEqual(q.line_items.map((l) => [l.product_key, l.tax_name1, l.tax_rate1]), [['Pro', 'Sales tax', 5], ['Setup', 'Sales tax', 5]]);
  assert.equal((await call('PUT', `/${id}/payment`, { on: false })).status, 400, 'locked while accepting');

  const doc = (await api('GET', `/${id}`)).room.deal.doc_id;
  apps.sign(doc);
  r = (await api('POST', `/${id}/deal/check`)).room;
  assert.equal(r.deal.status, 'signed');
  assert.equal(apps.state.converts, 1);
  assert.equal(r.payment.invoice.number, '0001');
  assert.equal(r.payment.invoice.amount, 315);
  assert.equal(r.payment.pay.state, 'awaiting');
  for (let i = 0; i < 40 && (await api('GET', `/${id}`)).room.phase !== 'onboarding'; i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal((await api('GET', `/${id}`)).room.phase, 'onboarding', 'signing wins the deal');
  assert.doesNotMatch(await (await lee.go('GET', '?tab=payment')).text(), />Onboarding<\/a>|>Support<\/a>/, 'no Onboarding or Support tab until the invoice is paid');
  await api('POST', `/${id}/payment/check`);
  assert.equal(apps.state.converts, 1, 'one invoice, however often it\'s checked');
  const said = async (re) => {
    for (let i = 0; i < 40; i++) {
      if (mails.some((m) => re.test(m.split(/\r?\n\r?\n/).map((x) => Buffer.from(x.replace(/\s+/g, ''), 'base64').toString('utf8')).join('\n')))) return true;
      await new Promise((res) => setTimeout(res, 50));
    }
    return false;
  };
  assert.ok(await said(/Your invoice 0001 for 315 USD is ready\. Pay it in your room: https:\/\/\S+\/r\/\S+\?tab=payment/), 'the signed email links to the room\'s Payment tab');

  // The Payment tab: lines, tax, Pay now in a new tab, the PDF.
  const tab = async () => (await lee.go('GET', '?tab=payment')).text();
  let t = await tab();
  assert.match(t, />Payment<\/a>/);
  assert.match(t, /Invoice 0001/);
  assert.match(t, /Awaiting payment/);
  assert.match(t, /Sales tax \(5%\)<\/td><td class="amt">15 USD/);
  assert.match(t, /href="https:\/\/invoices\.acme\.test\/client\/pay\/key-i1" target="_blank" rel="noopener">Pay now/);
  assert.match(await (await lee.go('GET', '?tab=proposal')).text(), /<a href="\?tab=payment">Pay invoice 0001<\/a>/, 'the Accepted line points to the Payment tab');
  assert.equal((await lee.go('GET', '/deal/invoice.pdf')).headers.get('content-type'), 'application/pdf');

  // A cheque for part of it, entered by hand: Partly paid.
  const cheque = apps.pay('i1', 100);
  assert.equal((await (await lee.go('GET', '/payment/status')).json()).state, 'partial');
  t = await tab();
  assert.match(t, /Partly paid/);
  assert.match(t, /100 USD paid, 215 USD still owing/);
  // The rest: Paid, and Pay now goes.
  const rest = apps.pay('i1', 215);
  r = (await api('POST', `/${id}/payment/check`)).room;
  assert.equal(r.payment.pay.state, 'paid');
  t = await tab();
  assert.match(t, /Thank you: this invoice is paid in full/);
  assert.match(t, />Onboarding<\/a>/, 'Onboarding shows once it\'s paid');
  assert.doesNotMatch(await (await lee.go('GET', '?tab=proposal')).text(), /Pay invoice 0001/, 'not once it\'s paid');
  assert.doesNotMatch(t, /Pay now/);
  assert.ok(logs.join('').includes('invoice 0001 paid'));
  // The second payment deleted in Invoices: owing again.
  apps.unpay(rest);
  r = (await api('POST', `/${id}/payment/check`)).room;
  assert.equal(r.payment.pay.state, 'partial');
  assert.equal(r.payment.pay.owing, 215);
  assert.ok(logs.join('').includes('215 reversed'));
  apps.unpay(cheque);
  r = (await api('POST', `/${id}/payment/check`)).room;
  assert.equal(r.payment.pay.state, 'awaiting');
  // A bank payment on its way: Processing, without Pay now.
  apps.pay('i1', 315, 1);
  r = (await api('POST', `/${id}/payment/check`)).room;
  assert.equal(r.payment.pay.state, 'processing');
  assert.doesNotMatch(await tab(), /Pay now/);
});

test('the Payment tab shows other ways to pay from Teams while something is owing', async () => {
  const admin = { ...STAFF, 'X-Rooms-Groups': 'admins' };
  const out = await (await fetch(`${base}/api/teams`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ pay_other: 'Cheque: payable to Acme Inc.\nBank transfer: payments@acme.example' }) })).json();
  assert.equal(out.teams.pay_other, 'Cheque: payable to Acme Inc.\nBank transfer: payments@acme.example');
  const rooms = (await api('GET', '')).rooms;
  const id = rooms.find((x) => x.company === 'Initech').id;
  for (const pid of [...apps.state.payments.keys()]) apps.unpay(pid);
  assert.equal((await api('POST', `/${id}/payment/check`)).room.payment.pay.state, 'awaiting');
  const prev = await (await fetch(`${base}/manage/rooms/${id}/preview?tab=payment`, { headers: STAFF })).text();
  assert.match(prev, /Other ways to pay/);
  assert.match(prev, /Cheque: payable to Acme Inc\.<br>Bank transfer: payments@acme\.example/);
  assert.match(prev, /Put invoice number 0001 with your payment/);
  assert.doesNotMatch(prev, /data-pay-poll/, 'the preview doesn\'t ask for updates');
});
