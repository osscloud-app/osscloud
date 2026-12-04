// End-to-end run of payment in Deal rooms against a real workspace: staff
// turn payment on, pick the customer's client in Invoices and put it in a
// tax group;
// the customer sees the tax, accepts with the emailed code and signs; the
// invoice is made; payments entered by hand in Invoices (part, the rest, one
// deleted again) show on the Payment tab.
//
// For a throwaway test workspace only: it makes real rooms, clients, quotes,
// invoices, groups, payments, agreements and help desk conversations. Run it in the
// rooms container, with email going to a test mailbox (Mailpit):
//
//   docker compose exec -w /app rooms node e2e/payment.mjs
//
// It waits (up to E2E_SIGN_WAIT_S, 300) for someone to sign the agreement at
// the printed link. Settings: E2E_STAFF (a seller's email), E2E_MAILPIT
// (http://mailpit:8025), E2E_SIGN_TEMPLATE (a Sign template id, if the
// seller has no default).

import fs from 'node:fs';
import { makeApps } from '../lib/apps.mjs';

const env = process.env;
const BASE = 'http://localhost:8080';
const STAFF = env.E2E_STAFF || 'seller@acme.example';
const MAILPIT = env.E2E_MAILPIT || 'http://mailpit:8025';
const stamp = Date.now().toString(36);
const apps = makeApps(env);
const inv = apps.invoice && apps.invoice.call;
const results = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function step(name, fn) {
  try {
    const note = await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name}${note ? ` (${note})` : ''}`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}: ${e.message}`);
  }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg); };
async function until(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(1000);
  }
}
async function staff(method, path, body) {
  const r = await fetch(`${BASE}/api/rooms${path}`, {
    method, headers: { 'X-Rooms-Key': env.ROOMS_API_KEY, 'X-Rooms-As': STAFF, 'X-Rooms-As-Name': 'E2E staff', 'X-Rooms-Groups': 'app-crm', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
function browser(token) {
  let cookie = '';
  return async (method, sub = '', body) => {
    const r = await fetch(`${BASE}/r/${token}${sub}`, { method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: r.status, text, json, type: r.headers.get('content-type') || '' };
  };
}
async function codeFor(to, since) {
  const m = await until(`the code for ${to}`, async () => {
    const d = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=20`)).json();
    return (d.messages || []).find((x) => /is your code/.test(x.Subject) && Date.parse(x.Created) >= since - 2000);
  });
  return /^(\d{6})/.exec(m.Subject)[1];
}
const roomFile = (id) => JSON.parse(fs.readFileSync(`/data/rooms/${id}/room.json`, 'utf8'));

console.log(`Deal rooms payment run ${stamp}, as ${STAFF}`);
const customer = { name: 'Erin Pay', email: `erin-pay-${stamp}@globex.example` };
const company = `Globex ${stamp}`;
let room;
let go;
let invoiceId;
const payments = [];

await step('payment on: publishing waits for the customer in Invoices and their tax group', async () => {
  const c = await staff('POST', '', { title: `Payment ${stamp}`, company, template: 'quick-quote' });
  check(c.ok, c.message || `status ${c.status}`);
  room = c.room;
  room.page.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Pro', price: 200 }], addons: [{ name: 'Setup', price: 100 }], ...(env.E2E_SIGN_TEMPLATE ? { sign_template: env.E2E_SIGN_TEMPLATE } : {}) } });
  check((await staff('PUT', `/${room.id}`, { page: room.page })).ok, 'the page should save');
  const p = await staff('POST', `/${room.id}/people`, customer);
  check(p.ok, p.message || 'the person should be added');
  room.link = p.person.link;
  check((await staff('PUT', `/${room.id}/payment`, { on: true })).room.payment.on, 'payment should be on');
  const a = await staff('POST', `/${room.id}/publish`, { note: '', force: true });
  check(a.status === 409 && /Pick the customer/.test(a.not_ready[0].reason), 'publishing should wait for the client');
  const made = await staff('PUT', `/${room.id}/payment`, { create: true });
  check(made.room.payment.client.name === company, 'the client should be made in Invoices');
  const b = await staff('POST', `/${room.id}/publish`, { note: '' });
  check(b.status === 409 && /tax/.test(b.not_ready[0].reason), 'publishing should wait for the tax');
  check((await staff('PUT', `/${room.id}/payment`, { taxes: [{ name: 'Sales tax', rate: 5 }] })).status === 400, 'the room shouldn\'t set the tax');
  const g = (await inv('POST', '/api/v1/group_settings', { json: { name: `Sales tax ${stamp}`, settings: { tax_name1: 'Sales tax', tax_rate1: 5 } } })).body.data;
  await inv('PUT', `/api/v1/clients/${made.room.payment.client.id}`, { json: { group_settings_id: g.id } });
  const t = await staff('GET', `/${room.id}/payment`);
  check(t.room.payment.tax_set && t.room.payment.group && t.room.payment.group.name === g.name, 'the tax should come from the customer\'s group');
  check((await staff('POST', `/${room.id}/publish`, { note: '' })).ok, 'publishing should work now');
  return `client ${made.room.payment.client.id}`;
});

await step('the customer sees the tax, accepts with the code and gets an agreement to sign', async () => {
  go = browser(room.link.split('/').pop());
  check((await go('POST', '/enter', { email: customer.email, tz: 'Europe/Lisbon' })).status === 200, 'the customer should get in');
  const page = await go('GET');
  check(/Sales tax \(5%\)/.test(page.text) && /data-total>210 USD</.test(page.text), 'the price should show the tax and the total with it');
  const t = Date.now();
  check((await go('POST', '/code', {})).status === 200, 'the code should be sent');
  check((await go('POST', '/verify', { code: await codeFor(customer.email, t) })).status === 200, 'the code should be accepted');
  const r = await go('POST', '/accept', { block: 'opt', option: 0, addons: [0], name: customer.name, email: customer.email, title: 'Ops lead' });
  check(r.status === 200 && r.json.signing_url, (r.json && r.json.message) || `status ${r.status}`);
  const q = (await inv('GET', `/api/v1/quotes/${roomFile(room.id).deal.quote.id}`)).body.data;
  check(q.line_items.every((l) => l.tax_name1 === 'Sales tax' && Number(l.tax_rate1) === 5), 'every quote line should carry the tax');
  check(Number(q.amount) === 315, `the quote should total 315 (it's ${q.amount})`);
  console.log(`\n  Sign here, as ${customer.name}: ${r.json.signing_url}\n`);
  return `quote ${q.number}`;
});

await step('signed: one invoice, sent, on the Payment tab with Pay now and the PDF', async () => {
  await until('the signature', async () => ((await go('GET', '/deal/status')).json || {}).status === 'signed', Number(env.E2E_SIGN_WAIT_S || 300) * 1000);
  const d = await until('the invoice', async () => roomFile(room.id).deal.invoice, 90000);
  invoiceId = d.id;
  const i = (await inv('GET', `/api/v1/invoices/${invoiceId}`)).body.data;
  check(Number(i.status_id) === 2 && Number(i.balance) === 315, `the invoice should be sent with 315 owing (status ${i.status_id}, balance ${i.balance})`);
  const tab = await go('GET', '?tab=payment');
  check(/Awaiting payment/.test(tab.text) && new RegExp(`/client/pay/${d.key}"`).test(tab.text), 'the tab should show Awaiting payment and Pay now');
  check((await go('GET', '/deal/invoice.pdf')).type.includes('pdf'), 'the invoice PDF should download');
  return `invoice ${d.number}`;
});

await step('a cheque for part of it, entered by hand in Invoices: Partly paid', async () => {
  const p = (await inv('POST', '/api/v1/payments', { json: { client_id: roomFile(room.id).deal.payment.client_id, amount: 100, type_id: '15', transaction_reference: `cheque ${stamp}`, invoices: [{ invoice_id: invoiceId, amount: 100 }] } })).body.data;
  payments.push(p.id);
  await until('Partly paid', async () => ((await go('GET', '/payment/status')).json || {}).state === 'partial');
  check(/100 USD paid, 215 USD still owing/.test((await go('GET', '?tab=payment')).text), 'the tab should show what\'s owing');
});

await step('the rest by bank transfer: Paid, and Pay now goes', async () => {
  const p = (await inv('POST', '/api/v1/payments', { json: { client_id: roomFile(room.id).deal.payment.client_id, amount: 215, type_id: '1', transaction_reference: `transfer ${stamp}`, invoices: [{ invoice_id: invoiceId, amount: 215 }] } })).body.data;
  payments.push(p.id);
  await until('Paid', async () => ((await go('GET', '/payment/status')).json || {}).state === 'paid');
  const tab = (await go('GET', '?tab=payment')).text;
  check(/paid in full/.test(tab) && !/Pay now/.test(tab), 'the tab should say paid, without Pay now');
});

await step('the bank transfer deleted in Invoices: owing again', async () => {
  await inv('POST', '/api/v1/payments/bulk', { json: { action: 'delete', ids: [payments[1]] } });
  await staff('POST', `/${room.id}/payment/check`);
  const p = roomFile(room.id).deal.pay;
  check(p.state === 'partial' && p.owing === 215, `the room should show 215 owing (${p.state}, ${p.owing})`);
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} of ${results.length} passed. Room: ${room ? `${BASE}/manage/rooms/${room.id}` : '-'}`);
process.exit(failed ? 1 : 0);
