// agendaRows (launcher/app.js): which of today's meetings are past, live,
// next or later, and when Join shows. Read from app.js, which runs only in a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const grab = (name) => {
  const start = src.indexOf(`function ${name}`);
  return src.slice(start, src.indexOf('\n}\n', start) + 2);
};
const agendaRows = new Function(`const JOIN_EARLY_MS = 10 * 60_000; ${grab('dayNumber')} ${grab('agendaRows')} return agendaRows;`)();

const at = (h, m = 0) => new Date(2026, 10, 26, h, m);
const meeting = (uid, h1, m1, h2, m2, join = 'https://meet.example.com/x') =>
  ({ uid, start: at(h1, m1).toISOString(), end: at(h2, m2).toISOString(), join });

const items = [
  meeting('c', 16, 0, 16, 30),
  meeting('a', 9, 0, 9, 30),
  meeting('b', 15, 0, 15, 45, null),
  { uid: 'tomorrow', start: new Date(2026, 10, 27, 10).toISOString(), end: new Date(2026, 10, 27, 11).toISOString() },
  { uid: 'bad', start: 'x', end: 'y' },
];

test("only today's, by start time", () => {
  assert.deepEqual(agendaRows(items, at(8)).map((r) => r.uid), ['a', 'b', 'c']);
});

test('before anything: the first is next, Join 10 minutes before', () => {
  assert.deepEqual(agendaRows(items, at(8)).map((r) => [r.when, r.canJoin]), [['next', false], ['later', false], ['later', false]]);
  assert.deepEqual(agendaRows(items, at(8, 50)).map((r) => [r.when, r.canJoin, r.mins]), [['next', true, 10], ['later', false, 370], ['later', false, 430]]);
});

test('during one: live with Join; none is next; no link, no Join', () => {
  assert.deepEqual(agendaRows(items, at(9, 10)).map((r) => [r.when, r.canJoin]), [['live', true], ['later', false], ['later', false]]);
  assert.deepEqual(agendaRows(items, at(15, 10)).map((r) => [r.when, r.canJoin]), [['past', false], ['live', false], ['later', false]]);
});

test('between and after: past ones, then the next', () => {
  assert.deepEqual(agendaRows(items, at(12)).map((r) => r.when), ['past', 'next', 'later']);
  assert.deepEqual(agendaRows(items, at(17)).map((r) => r.when), ['past', 'past', 'past']);
});

test('all-day events come first, are never past or next, and show on each day they cover', () => {
  const all = [
    ...items,
    { uid: 'trip', start: new Date(2026, 10, 25).toISOString(), end: new Date(2026, 10, 28).toISOString(), allDay: true },
    { uid: 'late', start: new Date(2026, 10, 25, 22).toISOString(), end: new Date(2026, 10, 26, 1).toISOString() },
  ];
  const rows = agendaRows(all, at(12));
  assert.deepEqual(rows.map((r) => [r.uid, r.when]), [['trip', 'allday'], ['late', 'past'], ['a', 'past'], ['b', 'next'], ['c', 'later']]);
  assert.equal(rows[0].canJoin, false);
});

test('another day: nothing is next; earlier days are past, later ones later', () => {
  const tomorrow = [
    { uid: 't1', start: new Date(2026, 10, 27, 9).toISOString(), end: new Date(2026, 10, 27, 10).toISOString(), join: 'https://meet.example.com/x' },
    { uid: 't2', start: new Date(2026, 10, 27, 11).toISOString(), end: new Date(2026, 10, 27, 12).toISOString() },
  ];
  assert.deepEqual(agendaRows([...items, ...tomorrow], at(12), new Date(2026, 10, 27)).map((r) => [r.uid, r.when, r.canJoin]),
    [['t1', 'later', false], ['tomorrow', 'later', false], ['t2', 'later', false]]);
  assert.deepEqual(agendaRows([...items, ...tomorrow], new Date(2026, 10, 28, 8), new Date(2026, 10, 27)).map((r) => r.when), ['past', 'past', 'past']);
});
