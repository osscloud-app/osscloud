// Price options priced per unit: groups, one-time fees, per-group add-ons,
// the quantity's limits, and what the room shows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { priceOf, totalOf, quantityOf, groupsOf, optionLabel, cleanPage, renderBlock, contextFor } from '../lib/blocks.mjs';

const UNIT = {
  id: 'opt', currency: 'USD', unit_label: 'seats', quantity: 80, unit_group: 10,
  options: [{ name: 'Basic', price: 40, per: 'year' }, { name: 'Pro', price: 150, per: 'year', one_time: 300, one_time_label: 'Onboarding', recommended: true }],
  addons: [{ name: 'Reports', price: 2, per_unit: true }, { name: 'Design', price: 100 }],
};

test('a block without "Priced per" prices as before: one price per option, flat add-ons', () => {
  const p = { options: [{ name: 'A', price: 100 }, { name: 'B', price: 200 }], addons: [{ name: 'X', price: 50, per_unit: true }] };
  assert.equal(totalOf(p, 1, [0]), 250);
  assert.equal(priceOf(p, 1, [0], 999).qty, 1, 'a quantity means nothing here');
  assert.equal(optionLabel(p, p.options[1], 80), 'B');
});

test('per unit: groups round up, the one-time fee is apart, per-group add-ons multiply and flat ones don\'t', () => {
  const x = priceOf(UNIT, 1, [0, 1]);
  assert.equal(x.qty, 80);
  assert.equal(x.groups, 8);
  assert.deepEqual(x.lines.map((l) => [l.name, l.count, l.amount]), [['Pro', 8, 1200], ['Onboarding', 1, 300], ['Reports', 8, 16], ['Design', 1, 100]]);
  assert.equal(x.total, 1616);
  assert.equal(x.once, 300);
  assert.equal(x.after, 1316);
  assert.equal(groupsOf(UNIT, 81), 9);
  assert.equal(groupsOf({ ...UNIT, unit_group: 1 }, 81), 81);
  assert.equal(optionLabel(UNIT, UNIT.options[1], 1200), 'Pro, 1,200 seats');
});

test('the quantity stays within the block\'s fewest and most, and a bad value falls back to the block\'s own', () => {
  const p = { ...UNIT, quantity_min: 20, quantity_max: 200 };
  assert.equal(quantityOf(p, 5), 20);
  assert.equal(quantityOf(p, 5000), 200);
  assert.equal(quantityOf(p, '35'), 35);
  assert.equal(quantityOf(p, 'many'), 80);
  assert.equal(quantityOf(p), 80);
});

test('the new fields are checked like any other', () => {
  const page = (props) => ({ content: [{ type: 'options', props: { ...UNIT, ...props } }] });
  assert.throws(() => cleanPage(page({ quantity: 0 })), /from 1 to/);
  assert.throws(() => cleanPage(page({ unit_group: -2 })), /from 1 to/);
  const kept = cleanPage(page({ quantity_editable: true })).content[0].props;
  assert.equal(kept.options[1].one_time, 300);
  assert.equal(kept.addons[0].per_unit, true);
  assert.equal(kept.quantity_editable, true);
});

test('the room shows the quantity, each option\'s price for it, the one-time fee and what follows', () => {
  const page = { content: [{ type: 'options', props: UNIT }] };
  const html = renderBlock(page.content[0], contextFor(page, {}));
  assert.match(html, /For <strong data-qty>80<\/strong> seats/);
  assert.match(html, /<span data-amount>1,200 USD<\/span>/);
  assert.match(html, /150 USD per 10 seats/);
  assert.match(html, /\+ 300 USD one-time: Onboarding/);
  assert.match(html, /data-total>1,500 USD</);
  assert.match(html, /Includes 300 USD one-time\. Then 1,200 USD \/ year\./);
  assert.match(html, /data-unit="seats" data-unit-group="10" data-qty="80"/);
  assert.doesNotMatch(html, /name="qty"/, 'the customer can\'t change it unless the block says so');
});

test('the customer can change the quantity when the block allows it, with a labelled box', () => {
  const props = { ...UNIT, quantity_editable: true, quantity_min: 10, quantity_max: 500 };
  const page = { content: [{ type: 'options', props }] };
  const html = renderBlock(page.content[0], contextFor(page, {}));
  assert.match(html, /<label for="qty-opt">How many seats\?<\/label> <input id="qty-opt" type="number" name="qty"[^>]*min="10" max="500" value="80">/);
});

test('an accepted deal shows its own quantity and price, not the block\'s', () => {
  const page = { content: [{ type: 'options', props: { ...UNIT, quantity_editable: true } }] };
  const deal = { status: 'signing', option: 0, addons: [], quantity: 35 };
  const html = renderBlock(page.content[0], contextFor(page, { deal }));
  assert.match(html, /For <strong data-qty>35<\/strong> seats/);
  assert.match(html, /data-total>160 USD</);
  assert.doesNotMatch(html, /name="qty"/);
});

const OFFER = { ...UNIT, quantity: 50, discounts: [
  { label: 'Free onboarding if you accept by June 30', kind: 'percent', value: 100, on: 'once', until: '2027-06-30' },
  { label: '10% off the first year', kind: 'percent', value: 10, on: 'recurring' },
  { label: 'Ended offer', kind: 'amount', value: 300, until: '2027-01-31' },
] };
const JUNE30 = Date.parse('2027-07-01T06:00:00Z');

test('discounts: a percentage or an amount, off what they name, only until their Accept-by day ends, never below zero', () => {
  const x = priceOf(OFFER, 1, [], undefined, JUNE30);
  assert.deepEqual(x.lines.filter((l) => l.discount).map((l) => [l.name, l.amount]), [['Free onboarding if you accept by June 30', -300], ['10% off the first year', -75]]);
  assert.equal(x.total, 675, '5 × 150 + 300 − 300 − 75');
  assert.equal(x.after, 750, 'what follows is the full price');
  const later = priceOf(OFFER, 1, [], undefined, Date.parse('2027-07-02T00:00:00Z'));
  assert.deepEqual(later.lines.filter((l) => l.discount).map((l) => l.name), ['10% off the first year']);
  assert.equal(priceOf({ ...UNIT, discounts: [{ label: 'Too much', kind: 'amount', value: 99999 }] }, 0, []).total, 0);
  assert.equal(priceOf({ ...UNIT, discounts: [{ label: 'Over 100%', kind: 'percent', value: 150, on: 'once' }] }, 1, []).total, 1200, 'a percentage stops at 100');
});

test('the customer sees live discounts with their Accept-by date; an ended one shows only to the team, marked', () => {
  const page = { content: [{ type: 'options', props: OFFER }] };
  const realNow = Date.now;
  Date.now = () => Date.parse('2027-03-01T12:00:00Z');
  try {
    const customer = renderBlock(page.content[0], contextFor(page, {}));
    assert.match(customer, /Free onboarding if you accept by June 30 <span class="muted-on-dark small">Accept by [^<]+<\/span><\/span> <strong data-off>−300 USD<\/strong>/);
    assert.doesNotMatch(customer, /Ended offer/);
    assert.match(customer, /data-discounts="\[\{&quot;i&quot;:0,&quot;kind&quot;:&quot;percent&quot;,&quot;value&quot;:100,&quot;on&quot;:&quot;once&quot;\},/);
    const team = renderBlock(page.content[0], contextFor(page, { preview: true }));
    assert.match(team, /class="deal-off ended"><span>Ended offer <span class="muted-on-dark small">Ended [^:]+: change the date to offer it again/);
  } finally { Date.now = realNow; }
});
