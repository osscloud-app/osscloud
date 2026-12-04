// One room's check while a sweep runs, the "hasn't signed" reminder, the
// signed copy that won't download, agreements Sign never answers about, and
// the Accept dialog while an earlier agreement is being checked.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeStore } from '../lib/store.mjs';
import { makeDeal } from '../lib/deal.mjs';
import { roomPage } from '../lib/render.mjs';

const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };
const SAM = { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' };
const base = (doc) => ({ doc_id: doc, person: SAM.id, by: SAM.name, email: SAM.email, option: 0, addons: [], option_name: 'Basic', addon_names: [], total: 100, currency: 'USD', quote: { id: `q${doc}`, number: String(doc) }, template: '12', started_at: '2026-11-29T10:00:00.000Z' });

// A room, a clock that tests move, and a fake Sign whose answers per agreement
// are 'pending', 'completed', 'timeout'; `hold` delays one agreement's answer.
function setup({ docs = {}, downloadFails = false } = {}) {
  let t = Date.parse('2026-11-30T10:00:00.000Z');
  const clock = { now: () => new Date(t), add: (ms) => { t += ms; } };
  const store = makeStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-follow-')), now: clock.now });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; });
  const told = [];
  const holds = {};
  const sign = { call: async (method, p, opts = {}) => {
    if (p === '/api/v2/template/12') return { status: 200, body: {} };
    let m = /^\/api\/v2\/document\/(\d+)\/download$/.exec(p);
    if (m) { if (downloadFails) throw new Error('timeout'); return { status: 200, body: Buffer.from('%PDF-1.4 x') }; }
    m = /^\/api\/v2\/document\/(\d+)$/.exec(p);
    if (m) {
      if (holds[m[1]]) await holds[m[1]];
      const a = docs[m[1]] || 'pending';
      if (a === 'timeout') throw new Error('timeout');
      return { status: 200, body: { status: a === 'completed' ? 'COMPLETED' : 'PENDING', recipients: [] } };
    }
    if (p === '/api/v2/document/delete') { if ((docs[opts.json.documentId] || '') === 'timeout') throw new Error('timeout'); return { status: 200, body: {} }; }
    throw new Error(`no route ${method} ${p}`);
  } };
  const invoice = { call: async () => ({ status: 200, body: {} }) };
  const chat = { post: async (_r, text) => { told.push(text); }, say: async () => {} };
  const deal = makeDeal({ apps: { sign, invoice }, chat, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  return { store, r, deal, told, clock, holds };
}

test('a room\'s own check finishes its signature while a sweep of other rooms is still going', async () => {
  const { store, r, deal, holds } = setup({ docs: { 1: 'pending', 2: 'completed' } });
  const other = store.create({ title: 'Other', company: 'Initech', owner: OWNER, template: 'blank' }, 'b');
  store.edit(other.id, (x) => { x.deal = { ...base(1), status: 'signing' }; });
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signing' }; });
  let go;
  holds[1] = new Promise((res) => { go = res; });
  const sweeping = deal.sweep();
  await new Promise((res) => setTimeout(res, 10));
  const d = await deal.checkRoom(store.get(r.id));
  assert.equal(d.status, 'signed');
  go();
  await sweeping;
});

test('a room\'s own check settles its waiting agreements now, and fetches a missing signed copy', async () => {
  const { store, r, deal, clock } = setup({ docs: { 5: 'pending' } });
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signed', signed_at: '2026-11-30T09:00:00.000Z' }; x.stale_docs = [{ ...base(5), status: 'signing', tries: 40, next_at: new Date(clock.now().getTime() + 600_000).toISOString() }]; });
  await deal.checkRoom(store.get(r.id));
  assert.deepEqual(store.get(r.id).stale_docs, []);
  assert.ok(fs.existsSync(store.dealPath(r.id, 'signed.pdf')));
});

test('the "hasn\'t signed" reminder is only for the same agreement, still waiting, not yet signed by the customer', () => {
  const { store, r, deal } = setup();
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signing' }; });
  assert.equal(deal.stillWaiting(store.get(r.id), 2), true);
  assert.equal(deal.stillWaiting(store.get(r.id), 1), false);
  store.edit(r.id, (x) => { x.deal.customer_signed_at = '2026-11-30T10:00:00.000Z'; });
  assert.equal(deal.stillWaiting(store.get(r.id), 2), false);
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signed' }; });
  assert.equal(deal.stillWaiting(store.get(r.id), 2), false);
});

test('a signed copy that won\'t download: the team is told once at the 20th try, then it\'s tried hourly', async () => {
  const { store, r, deal, told, clock } = setup({ downloadFails: true });
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signed', copy_tries: 18 }; });
  await deal.sweep();
  await deal.sweep();
  assert.equal(told.filter((t) => /signed copy/.test(t)).length, 1);
  const tries = store.get(r.id).deal.copy_tries;
  await deal.sweep();
  assert.equal(store.get(r.id).deal.copy_tries, tries, 'not tried again within the hour');
  clock.add(3600_000 + 1);
  await deal.sweep();
  assert.equal(store.get(r.id).deal.copy_tries, tries + 1, 'tried again after an hour');
  assert.equal(told.filter((t) => /signed copy/.test(t)).length, 1);
});

test('an agreement Sign never answers about: checked every 15 minutes after 30 tries, the team told then and once a day', async () => {
  const { store, r, deal, told, clock } = setup({ docs: { 5: 'timeout' } });
  store.edit(r.id, (x) => { x.stale_docs = [{ ...base(5), status: 'signing', tries: 29 }]; });
  await deal.sweep();
  const e = store.get(r.id).stale_docs[0];
  assert.equal(e.tries, 30);
  assert.ok(e.next_at, 'next check time set');
  assert.equal(told.length, 1);
  await deal.sweep();
  assert.equal(store.get(r.id).stale_docs[0].tries, 30, 'skipped until next_at');
  clock.add(15 * 60_000 + 1);
  await deal.sweep();
  assert.equal(store.get(r.id).stale_docs[0].tries, 31);
  assert.equal(told.length, 1, 'not told again the same day');
  clock.add(86_400_000);
  await deal.sweep();
  assert.equal(told.length, 2, 'told again a day later');
});

test('an agreement that becomes the deal carries none of the waiting fields', async () => {
  const { store, r, deal } = setup({ docs: { 5: 'completed' } });
  store.edit(r.id, (x) => { x.stale_docs = [{ ...base(5), status: 'signing', tries: 31, next_at: '2026-11-30T09:00:00.000Z', told_at: '2026-11-29T09:00:00.000Z' }]; });
  await deal.checkRoom(store.get(r.id));
  const d = store.get(r.id).deal;
  assert.equal(d.status, 'signed');
  for (const k of ['tries', 'next_at', 'told_at']) assert.equal(d[k], undefined, k);
});

test('the Accept dialog says when an earlier agreement is still being checked', () => {
  const { store, r, deal } = setup();
  store.edit(r.id, (x) => { x.stale_docs = [{ ...base(5), status: 'signing', tries: 2 }]; });
  assert.equal(deal.earlierPending(store.get(r.id)), true);
  const v = { version: 1, page: { root: { props: {} }, content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Basic', price: 100 }], addons: [] } }] }, files: [] };
  const html = (earlier) => roomPage({ v, seller: 'Acme', person: { id: 'p1', name: 'Sam Lee' }, people: [], newNotes: [], url: () => '', live: { you: 'Sam Lee', email: SAM.email, earlier }, acceptable: true, signable: () => true });
  assert.match(html(true), /An earlier agreement is still being checked\. If it was signed, it stands\./);
  assert.doesNotMatch(html(false), /An earlier agreement/);
  store.edit(r.id, (x) => { x.stale_docs = [{ doc_id: 6, never_live: true, tries: 0 }]; });
  assert.equal(deal.earlierPending(store.get(r.id)), false);
});

test('a block added from the drawer goes where that kind of block is allowed', async () => {
  const { insertTarget, ROOT_ZONE } = await import('../editor/src/insert-target.mjs');
  const config = { components: { section: { fields: { content: { type: 'slot', allow: ['heading', 'card'] } } }, heading: { fields: {} }, card: { fields: {} } } };
  // The editor's state has only the page's blocks (no index of them).
  const content = [{ type: 'heading', props: { id: 'h1' } }, { type: 'section', props: { id: 's1', content: [{ type: 'card', props: { id: 'c1' } }] } }, { type: 'card', props: { id: 'c9' } }];
  const state = (sel) => ({ data: { content }, ui: { itemSelector: sel } });
  assert.deepEqual(insertTarget(state(null), config, 'heading'), { zone: ROOT_ZONE, index: 3 });
  assert.deepEqual(insertTarget(state({ zone: ROOT_ZONE, index: 0 }), config, 'section'), { zone: ROOT_ZONE, index: 1 });
  // Inside the section: a heading may go there, a section may not.
  assert.deepEqual(insertTarget(state({ zone: 's1:content', index: 0 }), config, 'heading'), { zone: 's1:content', index: 1 });
  assert.deepEqual(insertTarget(state({ zone: 's1:content', index: 0 }), config, 'section'), { zone: ROOT_ZONE, index: 2 });
});

test('the "hasn\'t signed" reminder: the same agreement for new timers, the deal\'s age for older ones', () => {
  const { store, r, deal } = setup();
  const started = new Date(Date.now() - 31 * 60_000).toISOString();
  store.edit(r.id, (x) => { x.deal = { ...base(2), status: 'signing', started_at: started }; });
  assert.equal(deal.reminderDue(store.get(r.id), { doc: 2 }, 29 * 60_000), true);
  assert.equal(deal.reminderDue(store.get(r.id), { doc: 1 }, 29 * 60_000), false);
  // A timer saved before `doc` was kept: the deal has waited long enough.
  assert.equal(deal.reminderDue(store.get(r.id), {}, 29 * 60_000), true);
  assert.equal(deal.reminderDue(store.get(r.id), {}, 60 * 60_000), false);
});
