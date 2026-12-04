// The proposal email a seller sends with the room link: their subject and
// body templates, filled in with {first_names}, {company}, {link}, {offer},
// {my_name} and {my_title}.

import { SLOTS, discountOn, day } from './blocks.mjs';

export const FILL_INS = ['first_names', 'company', 'link', 'offer', 'my_name', 'my_title'];

export const DEFAULT_SUBJECT = 'Your proposal from {my_name}';
export const DEFAULT_BODY = `Hi {first_names},

Here's the proposal for {company}: {link}

Open it and enter your work email to get in. The options and prices, the files and a chat with me are all in one place.

{offer}

Questions? Reply to this email or ask in the room.

{my_name}
{my_title}`;

// "Lee", "Lee and Kai", "Lee, Kai and Ari".
export function firstNames(names) {
  const first = names.map((n) => String(n || '').trim().split(/\s+/)[0]).filter(Boolean);
  if (first.length < 2) return first[0] || '';
  return `${first.slice(0, -1).join(', ')} and ${first[first.length - 1]}`;
}

// The live discounts on the page's first Price options block, as one line:
// "Free set-up if you accept by December 15". Empty when there are none.
export function offerLine(page, now = Date.now()) {
  let found = null;
  const walk = (list) => (list || []).forEach((b) => {
    if (found || !b) return;
    if (b.type === 'options') { found = b.props || {}; return; }
    for (const k of SLOTS[b.type] || []) walk(b.props && b.props[k]);
  });
  walk((page && page.content) || []);
  if (!found) return '';
  return (found.discounts || []).filter((d) => d && discountOn(d, now) && String(d.label || '').trim()).map((d) => {
    const label = String(d.label).trim();
    const until = d.until ? day(d.until).replace(/,? \d{4}$/, '') : '';
    return until && !/accept by|until|before|\bby\b/i.test(label) ? `${label} if you accept by ${until}` : label;
  }).join('; ');
}

// A template with its fill-ins replaced; a line left empty by a fill-in is
// dropped, and runs of blank lines become one.
export function fill(template, values) {
  const out = String(template || '').replace(/\{(\w+)\}/g, (m, k) => (FILL_INS.includes(k) ? String(values[k] || '').replace(/\s*\n\s*/g, ' ') : m));
  const lines = String(template || '').split('\n');
  const filled = out.split('\n');
  const kept = filled.filter((l, i) => !(l.trim() === '' && lines[i] !== undefined && /\{\w+\}/.test(lines[i])));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
