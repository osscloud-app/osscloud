// Tax on priced lines, where an invoice's payment stands from what
// Invoices answers, and the posts in the Payments channel.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { priceOf, taxOf, withTax, renderBlock, contextFor } from '../lib/blocks.mjs';
import { standing, taxesOf, groupTaxes, makePayment } from '../lib/payment.mjs';
import { makeStore } from '../lib/store.mjs';
import { makeChat } from '../lib/chat.mjs';
import * as msg from '../lib/messages.mjs';

test('tax is worked out per line, discounts included, and added to the total', () => {
  const p = { currency: 'USD', options: [{ name: 'Pro', price: 200 }], addons: [{ name: 'Setup', price: 33.33 }], discounts: [{ label: 'Launch', kind: 'amount', value: 20 }] };
  const x = priceOf(p, 0, [0]);
  assert.equal(x.total, 213.33);
  const t = taxOf(x.lines, [{ name: 'Sales tax', rate: 5 }, { name: 'City tax', rate: 0 }, { name: 'State tax', rate: 7.5 }]);
  assert.deepEqual(t.map((y) => [y.name, y.rate, y.amount]), [['Sales tax', 5, 10.67], ['State tax', 7.5, 16]]);
  assert.equal(withTax(x.total, t), 240);
  assert.deepEqual(taxOf(x.lines, []), []);
  assert.equal(withTax(x.total, []), 213.33);
});

test('the Price options block shows the tax lines and the total with tax when the room has a tax', () => {
  const b = { type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Pro', price: 200 }], addons: [], tax_note: 'Taxes extra where they apply.' } };
  const plain = renderBlock(b, contextFor({ content: [b] }, {}));
  assert.match(plain, /data-total>200 USD</);
  assert.match(plain, /Taxes extra where they apply/);
  const taxed = renderBlock(b, contextFor({ content: [b] }, { tax: [{ name: 'Sales tax', rate: 5 }] }));
  assert.match(taxed, /Before tax<\/span> <strong data-subtotal>200 USD/);
  assert.match(taxed, /Sales tax \(5%\)<\/span> <strong data-tax="0">10 USD/);
  assert.match(taxed, /data-total>210 USD</);
  assert.match(taxed, /data-taxes="\[\{&quot;name&quot;:&quot;Sales tax&quot;,&quot;rate&quot;:5\}\]"/);
  assert.doesNotMatch(taxed, /Taxes extra where they apply/, 'the note gives way to the real tax');
});

test('a group\'s taxes: rates above zero, and "no tax" counts as set', () => {
  assert.deepEqual(taxesOf({ settings: { tax_name1: 'Sales tax', tax_rate1: 5, tax_name2: 'State tax', tax_rate2: 7 } }), { taxes: [{ name: 'Sales tax', rate: 5 }, { name: 'State tax', rate: 7 }], tax_set: true });
  assert.deepEqual(taxesOf({ settings: { tax_name1: null, tax_rate1: 0 } }), { taxes: [], tax_set: true });
  assert.deepEqual(taxesOf({ settings: { currency_id: '1' } }), { taxes: [], tax_set: false });
});

test('a client\'s tax comes from its group: none, a missing or deleted group, no tax, taxes', async () => {
  const groups = {
    g1: { id: 'g1', name: 'State and city', settings: { tax_name1: 'State tax', tax_rate1: 5, tax_name2: 'City tax', tax_rate2: 7 } },
    g2: { id: 'g2', name: 'Exempt', settings: { tax_name1: '', tax_rate1: 0 } },
    g3: { id: 'g3', name: 'Old', settings: { tax_name1: 'State tax', tax_rate1: 5 }, is_deleted: true },
    g4: { id: 'g4', name: 'Unsorted', settings: {} },
  };
  const inv = async (method, p) => {
    const id = /^\/api\/v1\/group_settings\/(.+)$/.exec(p)[1];
    return groups[id] ? { status: 200, body: { data: groups[id] } } : { status: 404, body: {} };
  };
  const none = { group: null, taxes: [], tax_set: false };
  assert.deepEqual(await groupTaxes(inv, { settings: { tax_name1: 'State tax', tax_rate1: 5 } }), none, 'the client\'s own tax isn\'t used');
  assert.deepEqual(await groupTaxes(inv, { group_settings_id: 'gone' }), none);
  assert.deepEqual(await groupTaxes(inv, { group_settings_id: 'g3' }), none);
  assert.deepEqual(await groupTaxes(inv, { group_settings_id: 'g4' }), { group: { id: 'g4', name: 'Unsorted' }, taxes: [], tax_set: false });
  assert.deepEqual(await groupTaxes(inv, { group_settings_id: 'g2' }), { group: { id: 'g2', name: 'Exempt' }, taxes: [], tax_set: true });
  assert.deepEqual(await groupTaxes(inv, { group_settings_id: 'g1' }), { group: { id: 'g1', name: 'State and city' }, taxes: [{ name: 'State tax', rate: 5 }, { name: 'City tax', rate: 7 }], tax_set: true });
});

test('where a payment stands: received, pending, partial, deleted, refunded, failed, cancelled', () => {
  const inv = (payments, extra = {}) => ({
    amount: 210, status_id: 2, ...extra,
    payments: payments.map((p, i) => ({ id: `p${i}`, status_id: String(p.st), is_deleted: !!p.del })),
    paymentables: payments.map((p, i) => ({ payment_id: `p${i}`, amount: p.amount, refunded: p.refunded || 0, archived_at: p.archived || 0 })),
  });
  assert.deepEqual(standing(inv([])), { state: 'awaiting', settled: 0, pending: 0, owing: 210, amount: 210, failed: [] });
  assert.equal(standing(inv([{ st: 4, amount: 100 }])).state, 'partial');
  assert.equal(standing(inv([{ st: 4, amount: 100 }])).owing, 110);
  assert.equal(standing(inv([{ st: 4, amount: 100 }, { st: 4, amount: 110 }])).state, 'paid');
  assert.equal(standing(inv([{ st: 1, amount: 210 }])).state, 'processing', 'a bank payment still on its way isn\'t paid');
  assert.equal(standing(inv([{ st: 4, amount: 210, del: true }])).state, 'awaiting', 'a deleted payment counts for nothing');
  assert.equal(standing(inv([{ st: 4, amount: 210, archived: 1 }])).state, 'awaiting');
  assert.equal(standing(inv([{ st: 5, amount: 210, refunded: 60 }])).state, 'partial', 'a part refund leaves the rest owing');
  assert.deepEqual(standing(inv([{ st: 3, amount: 210 }])).failed, ['p0']);
  assert.equal(standing(inv([{ st: 3, amount: 210 }])).state, 'failed');
  assert.equal(standing(inv([], { status_id: 5 })).state, 'cancelled');
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-pay-'));
const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };

test('the Payments channel: invoice made (owner added once), paid, reversed, on its way, failed', async () => {
  const store = makeStore({ dir: tmp() });
  const r = store.create({ title: 'Pilot', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.deal = { status: 'signed', payment: { client_id: 'c1' }, quote: { id: 'q1', number: '0026' }, option_name: 'Pro', addon_names: ['Setup'], currency: 'USD', by: 'Erin Pay', email: 'erin@globex.example' }; });
  let payments = [];
  const invoice = () => ({ id: 'i1', number: '0002', amount: 315, status_id: 2, line_items: [], invitations: [{ key: 'k1' }],
    payments: payments.map((p, i) => ({ id: `p${i}`, status_id: String(p.st), is_deleted: false })),
    paymentables: payments.map((p, i) => ({ payment_id: `p${i}`, amount: p.amount, refunded: 0 })) });
  const inv = async (method, p) => {
    if (p === '/api/v1/quotes/q1') return { body: { data: { invoice_id: 'i1' } } };
    if (p === '/api/v1/invoices/i1') return { body: { data: invoice() } };
    if (p === '/api/v1/invoices/i1/download') return { body: Buffer.from('not a pdf') };
    throw new Error(`no route ${method} ${p}`);
  };
  const posts = [];
  const pay = makePayment({ inv, store, invoiceHost: 'invoices.acme.test', roomUrl: (x) => `https://rooms.acme.test/manage/rooms/${x.id}`, ledger: async (text, o) => { posts.push({ text, add: o.add }); } });
  await pay.invoiceFor(r.id);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, `**Globex** · [Invoice 0002](https://invoices.acme.test/invoices/i1/edit) · [Room](https://rooms.acme.test/manage/rooms/${r.id}): Invoice made: 315 USD for Pro, Setup, signed by Erin Pay. Awaiting payment.`);
  assert.deepEqual(posts[0].add, [OWNER.email]);
  const last = async () => { await pay.check(store.get(r.id)); return posts.at(-1); };
  payments = [{ st: 4, amount: 100 }];
  assert.match((await last()).text, /Part paid: 100 USD of 315 USD so far, 215 USD still owing/);
  assert.deepEqual(posts.at(-1).add, [], 'the owner is added only the first time');
  payments.push({ st: 4, amount: 215 });
  assert.match((await last()).text, /Paid in full: 315 USD for Pro, Setup/);
  payments.pop();
  assert.match((await last()).text, /A payment of 215 USD was reversed in Invoices \(deleted or refunded\)\. 215 USD is owing again/);
  payments = [{ st: 1, amount: 315 }];
  assert.match((await last()).text, /A payment of 315 USD is on its way \(a bank payment\)/);
  payments = [{ st: 3, amount: 315 }];
  assert.match((await last()).text, /A payment failed in Invoices/);
  const n = posts.length;
  await pay.check(store.get(r.id));
  assert.equal(posts.length, n, 'nothing new, nothing posted');
});

test('Chat: a shared private channel is found or made once, brought back when archived, and people are added', async () => {
  const store = makeStore({ dir: tmp() });
  let found = { status: 404, body: {} };
  const calls = [];
  const routes = {
    'GET /api/v4/teams/name/acme': () => ({ id: 't1' }),
    'GET /api/v4/teams/t1/channels/name/payments?include_deleted=true': () => found,
    'POST /api/v4/channels': () => ({ id: 'pay1' }),
    'POST /api/v4/channels/pay1/restore': () => ({}),
    'GET /api/v4/users/email/dana%40acme.example': () => ({ id: 'u1' }),
    'GET /api/v4/users/email/nobody%40acme.example': () => ({ status: 404, body: {} }),
    'POST /api/v4/channels/pay1/members': () => ({}),
    'POST /api/v4/posts': () => ({ id: 'm1' }),
  };
  const call = async (method, p, opts = {}) => {
    calls.push({ key: `${method} ${p}`, ...opts });
    const h = routes[`${method} ${p}`];
    if (!h) throw new Error(`no route ${method} ${p}`);
    const out = await h(opts);
    return out && out.status ? out : { status: 200, body: out };
  };
  const chat = makeChat({ call, host: '', team: 'acme', token: 't', base: 'http://mm' }, { store });
  const ch = { name: 'payments', display: 'Payments', purpose: 'Payments.' };
  await chat.toShared(ch, 'One', { add: ['Dana@acme.example', 'nobody@acme.example'] });
  await chat.toShared(ch, 'Two');
  const made = calls.filter((c) => c.key === 'POST /api/v4/channels');
  assert.equal(made.length, 1);
  assert.equal(made[0].json.type, 'P');
  assert.equal(made[0].json.display_name, 'Payments');
  assert.equal(calls.filter((c) => c.key.startsWith('GET /api/v4/teams/t1/channels/name')).length, 1, 'looked up once');
  assert.deepEqual(calls.filter((c) => c.key === 'POST /api/v4/channels/pay1/members').map((c) => c.json.user_id), ['u1']);
  assert.deepEqual(calls.filter((c) => c.key === 'POST /api/v4/posts').map((c) => [c.json.channel_id, c.json.message]), [['pay1', 'One'], ['pay1', 'Two']]);

  // Archived in Chat: found and brought back, not made again.
  const chat2 = makeChat({ call, host: '', team: 'acme', token: 't', base: 'http://mm' }, { store });
  found = { status: 200, body: { id: 'pay1', delete_at: 5 } };
  calls.length = 0;
  await chat2.toShared(ch, 'Three');
  assert.deepEqual(calls.map((c) => c.key), ['GET /api/v4/teams/name/acme', 'GET /api/v4/teams/t1/channels/name/payments?include_deleted=true', 'POST /api/v4/channels/pay1/restore', 'POST /api/v4/posts']);
});

test('the thanks after signing points to the Payment tab when there\'s an invoice', () => {
  assert.equal(msg.thanks('Pat Lee', { number: '0004' }), 'Thank you, Pat: your agreement is signed. Your invoice 0004 is on the Payment tab, where you can pay it.');
  assert.equal(msg.thanks('Pat Lee'), 'Thank you, Pat: your agreement is signed. We\'ll be in touch about the next step.');
});
