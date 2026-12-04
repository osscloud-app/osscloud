// Whether an onboarding room's tabs are ready to share: blocks still showing
// a template's example text, placeholders like [date], a Files block with no
// files, a tab with no blocks or no contact email. A block marked "keep as
// is" isn't flagged again until its text changes.

import crypto from 'node:crypto';

// Blocks whose words come from the template and should be the team's own.
const WORDY = new Set(['hero', 'steps', 'faq', 'text', 'rich_text', 'card', 'feature_split', 'bento', 'feature_grid', 'stats', 'price', 'cta', 'quote', 'list', 'facts', 'next_step', 'text_columns']);
const NOT_TEXT = new Set(['id', 'look', 'style', 'side', 'button', 'layout', 'level', 'size', 'group', 'image', 'video', 'file', 'theme', 'customers', 'actions', 'email', 'book', 'url']);
const PLACEHOLDER = /\[[^\]\n]{2,60}\](?!\()/;

// Every piece of text in a block, in order.
function words(v, key = '') {
  if (NOT_TEXT.has(key)) return [];
  if (typeof v === 'string') return [v.trim()];
  if (Array.isArray(v)) return v.flatMap((x) => words(x));
  if (v && typeof v === 'object') return Object.keys(v).sort().flatMap((k) => words(v[k], k));
  return [];
}

export const textHash = (block) => crypto.createHash('sha256').update(JSON.stringify(words(block.props || {}))).digest('hex').slice(0, 16);

// The template text of a freshly made tab: { [block id]: hash }.
export function originOf(page) {
  const out = {};
  for (const b of (page && page.content) || []) if (WORDY.has(b.type) && b.props && b.props.id) out[b.props.id] = textHash(b);
  return out;
}

const label = (b) => (b.props && (b.props.title || b.props.headline || b.props.text || b.props.label)) || b.type;

// What's not ready on one tab: [{ tab, block, label, reason }].
// `origin` is the tab's template text, `fresh` the same template made now
// (for tabs made before origins were kept), `kept` the blocks marked keep as
// is, `files` the room's files.
export function checkTab(tab, page, { origin = null, fresh = null, kept = {}, files = [] } = {}) {
  const out = [];
  const blocks = (page && page.content) || [];
  if (!blocks.length) return [{ tab, block: null, label: '', reason: 'The tab is empty.' }];
  const root = (page.root && page.root.props) || {};
  if (!root.contact_email) out.push({ tab, block: null, label: 'Contact', reason: 'No contact email for this tab (page settings).' });
  blocks.forEach((b, i) => {
    const id = b.props && b.props.id;
    const h = textHash(b);
    if (id && kept[id] === h) return;
    const same = origin ? origin[id] === h : !!(fresh && fresh[i] && fresh[i].type === b.type && textHash(fresh[i]) === h);
    if (WORDY.has(b.type) && same) out.push({ tab, block: id, label: label(b), reason: 'Still the template\'s example text.' });
    else if (words(b.props || {}).some((t) => PLACEHOLDER.test(t))) out.push({ tab, block: id, label: label(b), reason: 'A placeholder in [brackets] is left.' });
    if (b.type === 'files' && !files.some((f) => f.kind === 'pdf' && (!b.props.group || b.props.group === 'all' || f.purpose === b.props.group))) out.push({ tab, block: id, label: label(b), reason: 'No files to show yet.' });
  });
  return out;
}
