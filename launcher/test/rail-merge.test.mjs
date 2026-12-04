// mergeRail and cleanRail (launcher/rail.js): a person's rail over the
// workspace default over the catalogue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { mergeRail, cleanRail } = createRequire(import.meta.url)('../rail.js');
const apps = ['crm', 'chat', 'sign', 'pm'].map((id) => ({ id }));
const ids = (list) => list.map((a) => a.id);

test('with nothing set: catalogue order, all shown, app colours', () => {
  const r = mergeRail(apps, null, null);
  assert.deepEqual(ids(r.visible), ['crm', 'chat', 'sign', 'pm']);
  assert.deepEqual(r.hidden, []);
  assert.equal(r.icons, 'apps');
});

test('the workspace default applies when the person has none', () => {
  const r = mergeRail(apps, null, { order: ['pm', 'crm'], hidden: ['sign'], icons: 'brand' });
  assert.deepEqual(ids(r.all), ['pm', 'crm', 'chat', 'sign']);
  assert.deepEqual(ids(r.visible), ['pm', 'crm', 'chat']);
  assert.deepEqual(ids(r.hidden), ['sign']);
  assert.equal(r.icons, 'brand');
});

test("each of the person's fields wins on its own", () => {
  const r = mergeRail(apps, { order: ['sign'], hidden: null, icons: 'neon' }, { order: ['pm', 'crm'], hidden: ['chat'], icons: 'brand' });
  assert.deepEqual(ids(r.all), ['sign', 'pm', 'crm', 'chat']);
  assert.deepEqual(ids(r.hidden), ['chat']);
  assert.equal(r.icons, 'neon');
  assert.deepEqual(ids(mergeRail(apps, { hidden: [] }, { hidden: ['chat'] }).hidden), []);
});

test('apps the person cannot open are never shown, and new apps come last', () => {
  const r = mergeRail(apps, { order: ['vault', 'pm', 'crm'], hidden: ['vault'] }, null);
  assert.deepEqual(ids(r.all), ['pm', 'crm', 'chat', 'sign']);
  assert.deepEqual(r.hidden, []);
});

test('malformed settings are dropped', () => {
  assert.deepEqual(cleanRail({ order: ['ok', 'Bad Id', 7, 'ok'], hidden: 'chat', icons: 'sparkly' }), { order: ['ok'], hidden: null, icons: null });
  assert.equal(cleanRail({ order: Array.from({ length: 100 }, (_, i) => `a${i}`) }).order.length, 64);
  assert.deepEqual(cleanRail(null), { order: null, hidden: null, icons: null });
});

test('Accent 2 is a style of its own', () => {
  assert.equal(cleanRail({ icons: 'accent2' }).icons, 'accent2');
  assert.equal(mergeRail(apps, null, { icons: 'accent2' }).icons, 'accent2');
});
