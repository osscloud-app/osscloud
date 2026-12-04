import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, ftsQuery, rowOf } from '../gateway/store.mjs';

const call = (id, at, extra = {}) => ({
  id, kind: 'call', createdAt: at, by: 'Pat Doe', ended: { recorded: true, at },
  call: { direction: 'out', customer: '+12125550100', status: 'Call', talkS: 120 },
  contact: { type: 'person', id: 'p1', name: 'Sam Lee' }, durationS: 120, ...extra,
});
const meeting = (id, at, extra = {}) => ({ id, createdAt: at, by: 'Pat Doe', ended: { recorded: true, at }, type: 'Sales demo', durationS: 1800, ...extra });

function seeded() {
  const s = openStore(':memory:');
  s.putMany([
    ['acme', 'pat@example.com', call('call_acme_1', '2026-11-20T10:00:00Z', { score: 7, progress: { outcome: 'call back', callBack: 'Thursday' } }), 'Call with Sam'],
    ['acme', 'pat@example.com', call('call_acme_2', '2026-11-21T10:00:00Z', { call: { direction: 'out', customer: '+12125550100', status: 'No answer', talkS: 0 }, durationS: 0 }), 'No answer'],
    ['acme', 'kim@example.com', call('call_acme_3', '2026-11-22T10:00:00Z', { contact: null, personId: null, call: { direction: 'voicemail', customer: '+12025550123', status: 'Voicemail', talkS: 0 } }), 'Voicemail'],
    ['acme', 'pat@example.com', meeting('bot_aaaaaaaa1', '2026-11-23T10:00:00Z', { contact: { type: 'person', id: 'p1', name: 'Sam Lee' } }), 'Demo for Sam'],
    ['acme', 'kim@example.com', meeting('bot_aaaaaaaa2', '2026-11-24T10:00:00Z'), 'Team sync'],
    ['globex', 'pat@example.com', call('call_globex_1', '2026-11-25T10:00:00Z'), 'Other workspace'],
  ]);
  return s;
}

test('rowOf picks the columns the lists use', () => {
  const r = rowOf('acme', 'pat@example.com', call('call_acme_1', '2026-11-20T10:00:00Z', { score: 7.5, progress: { outcome: 'meeting booked' } }), 'T');
  assert.equal(r.kind, 'call');
  assert.equal(r.digits, '2125550100');
  assert.equal(r.contact_id, 'p1');
  assert.equal(r.outcome, 'meeting booked');
  assert.equal(r.score, 7.5);
  assert.equal(r.recorded, 1);
  assert.equal(rowOf('acme', 'x', { ...call('c', 'a'), expired: true }).recorded, 0);
});

test('ftsQuery makes every word a required prefix', () => {
  assert.equal(ftsQuery('Lost  spare-parts!'), '"lost"* "spare"* "parts"*');
  assert.equal(ftsQuery(' "" '), '');
});

test('put, get, update and remove', () => {
  const s = seeded();
  assert.equal(s.count(), 6);
  assert.equal(s.get('call_acme_1').b.score, 7);
  s.put('acme', 'pat@example.com', call('call_acme_1', '2026-11-20T10:00:00Z', { score: 9 }), 'Call with Sam');
  assert.equal(s.get('call_acme_1').b.score, 9);
  assert.equal(s.count(), 6);
  assert.ok(s.setText('call_acme_1', [{ text: 'We resend late invoices' }]));
  assert.ok(s.hasText('call_acme_1'));
  s.remove('call_acme_1');
  assert.equal(s.get('call_acme_1'), null);
  assert.equal(s.setText('call_acme_1', [{ text: 'x' }]), false);
});

test('mine and team lists keep to their workspace and access', () => {
  const s = seeded();
  const ids = (r) => r.rows.map((x) => x.b.id);
  assert.deepEqual(ids(s.page({ who: { ws: 'acme', owner: 'pat@example.com' } })), ['bot_aaaaaaaa1', 'call_acme_2', 'call_acme_1']);
  assert.deepEqual(ids(s.page({ who: { ws: 'acme', team: { crm: true, calls: false } } })), ['bot_aaaaaaaa1', 'call_acme_2', 'call_acme_1'], 'CRM users: items filed on a contact');
  assert.deepEqual(ids(s.page({ who: { ws: 'acme', team: { crm: false, calls: true } }, kind: 'call' })), ['call_acme_3', 'call_acme_2', 'call_acme_1'], 'phone admins: every call');
  assert.equal(s.page({ who: { ws: 'acme', team: { crm: false, calls: false } } }).total, 0);
});

test('views, filters, search, sort and pages', () => {
  const s = seeded();
  const team = { ws: 'acme', team: { crm: true, calls: true } };
  const ids = (o) => s.page({ who: team, kind: 'call', ...o }).rows.map((x) => x.b.id);
  assert.deepEqual(ids({ view: 'answered' }), ['call_acme_1']);
  assert.deepEqual(ids({ view: 'missed' }), ['call_acme_2']);
  assert.deepEqual(ids({ view: 'voicemail' }), ['call_acme_3']);
  assert.deepEqual(ids({ view: 'scored' }), ['call_acme_1']);
  assert.deepEqual(ids({ f: { outcome: 'call back' } }), ['call_acme_1']);
  assert.deepEqual(ids({ f: { contact: '202 555' } }), ['call_acme_3'], 'a number matches by digits');
  assert.deepEqual(ids({ f: { contact: 'sam' } }), ['call_acme_2', 'call_acme_1']);
  assert.deepEqual(ids({ sort: 'when', desc: false }), ['call_acme_1', 'call_acme_2', 'call_acme_3']);
  assert.deepEqual(ids({ sort: 'score' }).slice(0, 1), ['call_acme_1'], 'scores first, the rest after');
  s.setText('call_acme_1', [{ text: 'We order new spare parts every week' }]);
  assert.deepEqual(ids({ q: 'spare part' }), ['call_acme_1'], 'transcript words, as prefixes');
  assert.deepEqual(ids({ q: '212-555' }), ['call_acme_2', 'call_acme_1'], 'a number in the search box');
  const p = s.page({ who: team, size: 5, page: 9 });
  assert.deepEqual([p.total, p.pages, p.page, p.rows.length], [4, 1, 1, 4], 'the team sync has no CRM contact');
  const p2 = s.page({ who: team, size: 5 });
  assert.equal(p2.size, 5);
});

test('history: by person or number, before a call, in one workspace', () => {
  const s = seeded();
  const ids = (o) => s.history('acme', o).map((x) => x.b.id);
  assert.deepEqual(ids({ personId: 'p1' }), ['bot_aaaaaaaa1', 'call_acme_2', 'call_acme_1']);
  assert.deepEqual(ids({ digits: '2125550100', before: '2026-11-21T10:00:00Z' }), ['call_acme_1']);
  assert.deepEqual(ids({ digits: '2025550123' }), ['call_acme_3']);
  assert.deepEqual(ids({}), []);
});

test('hidden items: only their owner and the admins who may see them', () => {
  const s = seeded();
  s.put('acme', 'pat@example.com', call('call_acme_1', '2026-11-20T10:00:00Z', { hidden: { at: '2026-11-26T10:00:00Z' } }), 'Call with Sam');
  s.put('acme', 'pat@example.com', meeting('bot_aaaaaaaa1', '2026-11-23T10:00:00Z', { contact: { type: 'person', id: 'p1', name: 'Sam Lee' }, hidden: { at: '2026-11-26T10:00:00Z' } }), 'Demo for Sam');
  const ids = (team) => s.page({ who: { ws: 'acme', team: { crm: true, calls: true, ...team } } }).rows.map((x) => x.b.id);
  assert.deepEqual(ids({ me: 'kim@example.com' }), ['call_acme_3', 'call_acme_2'], 'a colleague: neither');
  assert.deepEqual(ids({ me: 'pat@example.com' }), ['bot_aaaaaaaa1', 'call_acme_3', 'call_acme_2', 'call_acme_1'], 'the owner: both');
  assert.deepEqual(ids({ me: 'kim@example.com', hiddenCalls: true }), ['call_acme_3', 'call_acme_2', 'call_acme_1'], 'a phone admin: the call');
  assert.deepEqual(ids({ me: 'kim@example.com', hiddenCalls: true, hiddenMeetings: true }), ['bot_aaaaaaaa1', 'call_acme_3', 'call_acme_2', 'call_acme_1'], 'a workspace admin: both');
  assert.equal(s.page({ who: { ws: 'acme', owner: 'pat@example.com' } }).total, 3, 'still in the owner\'s own list');
  const hist = (viewer) => s.history('acme', { personId: 'p1', viewer }).map((x) => x.b.id);
  assert.deepEqual(hist('kim@example.com'), ['call_acme_2']);
  assert.deepEqual(hist('pat@example.com'), ['bot_aaaaaaaa1', 'call_acme_2', 'call_acme_1']);
  s.put('acme', 'pat@example.com', call('call_acme_1', '2026-11-20T10:00:00Z'), 'Call with Sam');
  assert.deepEqual(hist('kim@example.com'), ['call_acme_2', 'call_acme_1'], 'shown again');
});

test('an older database gains the hidden column', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'store-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec("create table items (id text primary key, ws text not null, owner text not null, kind text not null, at text not null, ended integer not null default 0, contact_id text, contact_name text, digits text, direction text, outcome text, call_back text, score real, talk_s integer, duration_s integer, type text, title text, by_name text, status text, recorded integer not null default 0, share_sid text, data text not null)");
  old.exec("insert into items (id, ws, owner, kind, at, ended, contact_id, data) values ('call_old', 'acme', 'pat@example.com', 'call', '2026-11-01', 1, 'p1', '{}')");
  old.close();
  const s = openStore(file);
  assert.equal(s.db.prepare("select hidden from items where id = 'call_old'").get().hidden, 0);
  assert.equal(s.page({ who: { ws: 'acme', team: { crm: true, me: 'kim@example.com' } } }).total, 1);
});

test('calls to expire: recorded calls older than the cut-off', () => {
  const s = seeded();
  assert.deepEqual(s.callsToExpire('2026-11-21T00:00:00Z').map((x) => x.b.id), ['call_acme_1']);
});
