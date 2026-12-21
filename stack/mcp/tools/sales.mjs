// Sales setup (lib/sales-setup.mjs), workspace admins only: read it, propose a
// change, confirm it after the person says yes, see the history, undo a change.

import { str, int, limit, via } from './util.mjs';
import { TOPICS, overview, unanswered, show } from '../lib/sales-setup.mjs';

const TOPIC = { type: 'string', enum: Object.keys(TOPICS), description: 'Which part of the setup' };

// The change as lines to show the person before they confirm.
const card = (p) => p.changes.map((c) => `${c.field}: ${show(c.from)} → ${show(c.to)}`);

// Sellers who aren't people in this workspace, when People can be read.
async function strangers(ctx, values) {
  if (!ctx.apps.people || !Array.isArray(values.sellers)) return [];
  const { body } = await ctx.apps.people.call('GET', '/api/v3/core/users/', { query: { type: 'internal', page_size: 500 } });
  const known = new Set((body.results || []).map((u) => String(u.email || '').toLowerCase()));
  return values.sellers.map((s) => String(s.email || '').toLowerCase()).filter((e) => e && !known.has(e));
}

function proposal(p, warnings = []) {
  if (!p.change_id) return p;
  return {
    change_id: p.change_id,
    card: card(p),
    ...(warnings.length ? { warnings } : {}),
    expires_at: p.expires_at,
    next: 'Show the person this card. Call sales_setup_confirm with change_id only after they say yes to it.',
  };
}

export default [
  {
    name: 'sales_setup_get', app: 'sales', title: 'Read the sales setup',
    description: 'The sales setup the sales flows work from: each topic with its fields, what each means, the current answer, and a suggested default. '
      + 'A new workspace starts blank. To set it up, go one topic at a time, offer the suggestion, and propose each topic with sales_setup_change. '
      + 'Team sellers come from the workspace\'s people (people_list). Workspace admins only.',
    input: { properties: { topic: { ...TOPIC, description: 'Only this topic (default: all)' } } },
    async run({ topic }, ctx) {
      const rec = ctx.apps.sales.read();
      const all = overview(rec);
      return {
        version: rec.version,
        updated_at: rec.updated_at || null,
        updated_by: rec.updated_by || null,
        topics: topic ? { [topic]: all[topic] } : all,
        unanswered: unanswered(rec).filter((f) => !topic || f.startsWith(topic + '.')),
      };
    },
  },
  {
    name: 'sales_setup_change', app: 'sales', title: 'Propose a sales setup change',
    description: 'Proposes new answers for one topic and returns a card of what would change. Nothing is saved until sales_setup_confirm. '
      + 'values holds the fields to set (lists are replaced whole); null clears a field. Workspace admins only.',
    input: {
      properties: {
        topic: TOPIC,
        values: { type: 'object', description: 'Field name -> new value, as sales_setup_get describes them' },
        note: str('Why, in a few words (kept in the history)', 300),
      },
      required: ['topic', 'values'],
    },
    async run({ topic, values, note }, ctx) {
      const p = ctx.apps.sales.propose({ topic, values, note, by: ctx.user.email, via: via(ctx) });
      const unknown = p.change_id && topic === 'team' ? await strangers(ctx, values) : [];
      return proposal(p, unknown.length ? [`Not people in this workspace: ${unknown.join(', ')}. Add them in People, or check the address.`] : []);
    },
  },
  {
    name: 'sales_setup_confirm', app: 'sales', write: true, title: 'Save a sales setup change',
    description: 'Saves a change from sales_setup_change or sales_setup_undo. Call it only after the person has seen that change\'s card and said yes to it. '
      + 'Workspace admins only.',
    input: { properties: { change_id: str('The change_id from the proposal', 20) }, required: ['change_id'] },
    async run({ change_id }, ctx) {
      const e = ctx.apps.sales.confirm({ change_id, by: ctx.user.email });
      return { saved: true, version: e.version, card: card(e) };
    },
  },
  {
    name: 'sales_setup_history', app: 'sales', title: 'Sales setup history',
    description: 'Saved changes to the sales setup, newest first: who, when, from where, and what changed. Workspace admins only.',
    input: { properties: { limit: limit(50) } },
    async run({ limit: n = 20 }, ctx) {
      return { changes: ctx.apps.sales.history(n).map((h) => ({ version: h.version, at: h.at, by: h.by, via: h.via, card: card(h), ...(h.note ? { note: h.note } : {}) })) };
    },
  },
  {
    name: 'sales_setup_undo', app: 'sales', title: 'Undo a sales setup change',
    description: 'Proposes putting back what one saved change changed (version from sales_setup_history). Nothing is saved until sales_setup_confirm. '
      + 'Workspace admins only.',
    input: { properties: { version: int('The saved change to undo', 1, 1_000_000) }, required: ['version'] },
    async run({ version }, ctx) {
      return proposal(ctx.apps.sales.undo({ version, by: ctx.user.email, via: via(ctx) }));
    },
  },
];
