// Text from customers can't become a link, an image, a mention or a heading
// in any Chat post or CRM note or task rooms writes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as msg from '../lib/messages.mjs';
import { chatNoteBody } from '../lib/crm.mjs';
import { makeSignals } from '../lib/signals.mjs';
import { makeStore } from '../lib/store.mjs';
import { makeDeal } from '../lib/deal.mjs';

const HOSTILE = 'Lee [Pay](https://evil.example/pay) ![](https://t.example/p.gif) @channel **now**\n===\n- item';
const URL = 'https://rooms.acme.test/manage/rooms/1';

// No link, image, mention, bold or heading from HOSTILE survives.
function safe(text, where) {
  assert.ok(!text.includes('[Pay](https://evil.example/pay)'), `${where}: link`);
  assert.ok(!text.includes('![]('), `${where}: image`);
  assert.ok(!/(^|[^\\])\*\*now/.test(text), `${where}: bold`);
  assert.ok(!/\n===/.test(text), `${where}: heading`);
  assert.ok(!/\n- item/.test(text), `${where}: list`);
}
const chatSafe = (text, where) => { safe(text, where); assert.ok(!text.includes('@channel'), `${where}: mention`); };

test('every message builder escapes what customers wrote', () => {
  const moved = { from: 'NEW', to: 'PROPOSAL' };
  chatSafe(msg.planPost(HOSTILE, `added "${HOSTILE}"`), 'plan post');
  chatSafe(msg.latePost('@dana', HOSTILE, URL), 'late post');
  safe(msg.lateTask(HOSTILE, URL), 'late task');
  safe(msg.firstOpenNote(HOSTILE, HOSTILE, HOSTILE, URL), 'first open note');
  chatSafe(msg.invitedPost(HOSTILE, HOSTILE, HOSTILE), 'invited post');
  safe(msg.invitedNote(HOSTILE, HOSTILE, HOSTILE, HOSTILE, URL), 'invited note');
  chatSafe(msg.inviteAskPost(HOSTILE, HOSTILE, HOSTILE, URL), 'invite ask post');
  chatSafe(msg.supportPost(HOSTILE, HOSTILE), 'support post');
  safe(msg.publishedNote(HOSTILE, URL, HOSTILE, '', moved, HOSTILE), 'published note');
  safe(msg.acceptingNote(HOSTILE, HOSTILE, HOSTILE, URL, '7'), 'accepting note');
  chatSafe(msg.acceptingPost(HOSTILE, HOSTILE, [{ name: HOSTILE, url: 'https://sign.acme.test/sign/t' }]), 'accepting post');
  safe(msg.signedNote(HOSTILE, HOSTILE, HOSTILE, URL, HOSTILE, '7', moved), 'signed note');
  chatSafe(msg.signedPost(HOSTILE, HOSTILE), 'signed post');
  safe(msg.declinedNote(HOSTILE, HOSTILE, URL), 'declined note');
  chatSafe(msg.declinedPost(HOSTILE), 'declined post');
  // The builders' own links stay links.
  assert.match(msg.lateTask('hi', URL), /\[The room\]\(https:\/\/rooms\.acme\.test/);
  assert.match(msg.firstOpenNote('Lee', '', 'Pilot', URL), /\[Pilot\]\(https:\/\/rooms\.acme\.test/);
});

test('the daily chat note escapes customers and the room\'s own messages', () => {
  const body = chatNoteBody([
    { from: 'customer', name: HOSTILE, at: '2026-11-29T10:05:00.000Z', text: HOSTILE, context: HOSTILE },
    { from: 'team', name: 'Acme', at: '2026-11-29T10:06:00.000Z', text: msg.thanks('[Pay](https://evil.example/pay)') },
  ], { title: HOSTILE, url: URL });
  safe(body, 'chat note');
});

test('hot signals: the CRM task and the Chat post', async () => {
  const store = makeStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-esc-')) });
  const r = store.create({ title: 'T', company: 'Globex', owner: { email: 'dana@acme.example', name: '[Pay](https://evil.example/pay)' }, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.crm_opportunity_id = 'o1'; });
  const tasks = [];
  const posts = [];
  const signals = makeSignals({
    store,
    crm: { task: async (_w, t) => { tasks.push(t); return { id: 'k' }; } },
    chat: { mention: async () => '', post: async (_r, text) => { posts.push(text); } },
    team: { onNow: () => ({ email: 'kim@acme.example', reason: 'on' }) },
  });
  await signals.fire(store.get(r.id), 'question', { person: { id: 'p' }, title: `Reply to ${HOSTILE}`, body: `${HOSTILE} asked: "${HOSTILE}"` });
  safe(tasks[0].body, 'signal task');
  chatSafe(posts[0], 'signal post');
});

test('warnings about agreements left in Sign', async () => {
  const store = makeStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-esc-')) });
  const r = store.create({ title: 'T', company: 'Globex', owner: { email: 'dana@acme.example', name: 'Dana' }, template: 'blank' }, 'a');
  store.edit(r.id, (x) => { x.chat = { channel_id: 'c', team_channel_id: 't' }; x.crm_opportunity_id = 'o1'; x.stale_docs = [{ doc_id: 1, never_live: true, by: HOSTILE, tries: 0 }]; });
  const told = [];
  const sign = { call: async (m, p) => (m === 'GET' && p === '/api/v2/document/1' ? { status: 200, body: { status: 'COMPLETED' } } : { status: 200, body: [] }) };
  const deal = makeDeal({ apps: { sign, invoice: { call: async () => ({ status: 200, body: {} }) } }, store, seller: 'Acme', signHost: 's',
    chat: { post: async (_r, t) => { told.push(['chat', t]); } }, crm: { note: async (_o, _t, b) => { told.push(['crm', b]); return { id: 'n' }; } } });
  await deal.settleStale(r.id, 1);
  assert.equal(told.length, 2);
  for (const [where, t] of told) (where === 'chat' ? chatSafe : safe)(t, `warning ${where}`);
});

test('a web address a customer writes stays as written, and still can\'t hide behind link text', async () => {
  const { mdEscape } = await import('../lib/crm.mjs');
  const { mmEscape } = await import('../lib/chat.mjs');
  const url = 'https://globex.example/a_b/page_(2)?utm_source=x#top_part';
  for (const esc of [mdEscape, mmEscape]) {
    const out = esc(`See ${url} and *this*`);
    assert.ok(out.includes(url), `${out}`);
    assert.match(out, /\\\*this\\\*/);
    safe(esc(HOSTILE), 'with address');
  }
  assert.equal(mdEscape('[Pay](https://evil.example/pay)'), '\\[Pay\\](<https://evil.example/pay>)');
});
