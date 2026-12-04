// The proposal email's fill-ins and the live offer line.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fill, firstNames, offerLine, DEFAULT_BODY } from '../lib/proposal.mjs';

const page = (discounts) => ({ content: [{ type: 'row', props: { id: 'r', columns: '1', col1: [{ type: 'options', props: { id: 'o', discounts } }] } }] });

test('first names read like a sentence', () => {
  assert.equal(firstNames([]), '');
  assert.equal(firstNames(['Lee Park']), 'Lee');
  assert.equal(firstNames(['Lee Park', 'Kai Moss']), 'Lee and Kai');
  assert.equal(firstNames(['Lee Park', 'Kai Moss', 'Ari Vance']), 'Lee, Kai and Ari');
});

test('the offer is the live discounts on the first Price options block, with their accept-by date', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(offerLine(page([{ label: 'Free set-up', until: '2026-12-15' }]), now), 'Free set-up if you accept by December 15');
  assert.equal(offerLine(page([{ label: 'Free set-up if you accept by December 15', until: '2026-12-15' }]), now), 'Free set-up if you accept by December 15');
  assert.equal(offerLine(page([{ label: 'Ended', until: '2026-11-01' }, { label: '10% off the first year' }]), now), '10% off the first year');
  assert.equal(offerLine(page([]), now), '');
  assert.equal(offerLine({ content: [] }, now), '');
});

test('fill-ins are replaced; a line left empty by one is dropped', () => {
  const out = fill(DEFAULT_BODY, { first_names: 'Lee and Kai', company: 'Globex', link: 'https://rooms.acme.test/r/abc', offer: '', my_name: 'Dana Reyes', my_title: '' });
  assert.match(out, /^Hi Lee and Kai,\n\nHere's the proposal for Globex: https:\/\/rooms\.acme\.test\/r\/abc\n/);
  assert.doesNotMatch(out, /\{|\n\n\n/);
  assert.match(out, /in the room\.\n\nDana Reyes$/);
  assert.equal(fill('{unknown} stays, {company} goes', { company: 'Globex' }), '{unknown} stays, Globex goes');
});
