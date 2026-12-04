// Help desk (Libredesk), over its REST API with the System user's key
// (HELPDESK_API_TOKEN, made by scripts/setup-helpdesk.sh). Routes and fields
// as in the Libredesk build (cmd/handlers.go). Nothing here writes to a
// customer: notes are private (agents only), and there's no tool that
// replies or opens a new ticket.

import { fail, stamp, clip, text, html, str, limit } from './util.mjs';

const data = (r) => (r && r.body && r.body.data !== undefined ? r.body.data : r && r.body);
const list = (d) => (Array.isArray(d) ? d : d && Array.isArray(d.results) ? d.results : []);
const who = (c) => (c ? [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || '' : '');
const url = (ctx, uuid) => `https://${ctx.apps.helpdesk.host}/inboxes/all/conversation/${uuid}`;

function convo(c, ctx) {
  return {
    uuid: c.uuid,
    reference: c.reference_number,
    subject: c.subject || undefined,
    status: c.status,
    priority: c.priority || undefined,
    contact: c.contact ? { name: who(c.contact), email: c.contact.email || undefined } : undefined,
    assignee: who(c.assignee) || undefined,
    team: c.team_name || undefined,
    inbox: c.inbox_name || undefined,
    created: c.created_at,
    last_message: c.last_message ? clip(c.last_message, 300) : undefined,
    url: url(ctx, c.uuid),
  };
}

export async function searchContacts(ctx, q, n = 5) {
  const r = await ctx.apps.helpdesk.call('GET', '/api/v1/contacts/search', { query: { query: q, limit: n } });
  return list(data(r)).map((c) => ({ id: c.id, name: who(c), email: c.email || undefined }));
}
// Tickets by reference code or customer email (Libredesk's ticket search),
// plus tickets whose messages contain the words (its message search).
export async function searchConversations(ctx, q, n = 10) {
  const [r, m] = await Promise.all([
    ctx.apps.helpdesk.call('GET', '/api/v1/conversations/search', { query: { query: q, limit: n } }),
    ctx.apps.helpdesk.call('GET', '/api/v1/messages/search', { query: { query: q, limit: n } }),
  ]);
  const out = list(data(r)).map((c) => convo(c, ctx));
  const seen = new Set(out.map((c) => c.uuid));
  for (const x of list(data(m))) {
    if (seen.has(x.conversation_uuid) || out.length >= n) continue;
    seen.add(x.conversation_uuid);
    out.push({
      uuid: x.conversation_uuid, reference: x.conversation_reference_number,
      subject: x.conversation_subject || undefined, status: x.conversation_status || undefined,
      contact: x.contact ? { name: who(x.contact), email: x.contact.email || undefined } : undefined,
      assignee: who(x.assignee) || undefined, inbox: x.inbox_name || undefined,
      matched_message: clip(x.snippet || x.text_content, 300),
      url: url(ctx, x.conversation_uuid),
    });
  }
  return out;
}

// A ticket by its UUID or its reference code (K7Q2MX).
async function resolve(ctx, ref) {
  if (/^[0-9a-f-]{36}$/i.test(ref)) return ref;
  const [hit] = (await searchConversations(ctx, ref, 5)).filter((c) => String(c.reference).toUpperCase() === ref.toUpperCase());
  if (!hit) throw fail(`No ticket with the reference ${ref}.`);
  return hit.uuid;
}

const ticket = str('The ticket\'s reference (e.g. K7Q2MX) or UUID', 64);

export default [
  {
    name: 'helpdesk_search', app: 'helpdesk', title: 'Search the help desk',
    description: 'Find tickets (by reference code, customer email or words in their messages) or customers (by name or email) in the help desk.',
    input: {
      properties: {
        query: str('What to look for (at least 3 characters)', 100),
        what: { type: 'string', enum: ['tickets', 'customers'], description: 'Default: tickets' },
        limit: limit(20),
      },
      required: ['query'],
    },
    async run({ query, what = 'tickets', limit: n = 10 }, ctx) {
      if (query.trim().length < 3) throw fail('Give at least three characters to search for.');
      return what === 'customers' ? { customers: await searchContacts(ctx, query.trim(), n) } : { tickets: await searchConversations(ctx, query.trim(), n) };
    },
  },
  {
    name: 'helpdesk_get_conversation', app: 'helpdesk', title: 'Read a help desk ticket',
    description: 'A ticket with its latest messages and private notes, newest last.',
    input: { properties: { ticket, limit: limit(50) }, required: ['ticket'] },
    async run({ ticket: ref, limit: n = 30 }, ctx) {
      const uuid = await resolve(ctx, ref);
      const [c, m] = await Promise.all([
        ctx.apps.helpdesk.call('GET', `/api/v1/conversations/${uuid}`),
        ctx.apps.helpdesk.call('GET', `/api/v1/conversations/${uuid}/messages`, { query: { page: 1, page_size: n } }),
      ]);
      const messages = list(data(m)).map((x) => ({
        at: x.created_at,
        from: x.sender_type === 'contact' ? 'customer' : x.sender_type || 'agent',
        author: x.author ? who(x.author) : undefined,
        private_note: !!x.private || undefined,
        type: x.type,
        text: text(x.text_content || x.content),
      })).sort((a, b) => String(a.at).localeCompare(String(b.at)));
      return { ...convo(data(c), ctx), messages };
    },
  },
  {
    name: 'helpdesk_search_articles', app: 'helpdesk', title: 'Search help articles',
    description: 'Search the company\'s published help center articles.',
    input: { properties: { query: str('What to look for', 100) }, required: ['query'] },
    async run({ query }, ctx) {
      const centers = list(data(await ctx.apps.helpdesk.call('GET', '/api/v1/help-centers')));
      if (!centers.length) return { articles: [], note: 'This workspace has no help center yet.' };
      const out = [];
      for (const hc of centers.slice(0, 3)) {
        const r = await ctx.apps.helpdesk.call('GET', `/api/v1/public/help-centers/${encodeURIComponent(hc.slug)}/search`, { query: { query } });
        for (const a of list(data(r))) out.push({ title: a.title, summary: clip(a.description || a.snippet || '', 300), url: a.url || `https://${ctx.apps.helpdesk.host}/help/${hc.slug}/articles/${a.slug}` });
      }
      return { articles: out.slice(0, 20) };
    },
  },
  {
    name: 'helpdesk_add_private_note', app: 'helpdesk', write: true, title: 'Add a private note to a ticket',
    description: 'Add a note only agents see (the customer gets nothing). It says it came through Claude, and for whom.',
    input: { properties: { ticket, note: str('The note', 10000) }, required: ['ticket', 'note'] },
    async run({ ticket: ref, note }, ctx) {
      const uuid = await resolve(ctx, ref);
      await ctx.apps.helpdesk.call('POST', `/api/v1/conversations/${uuid}/messages`, { json: { message: html(`${note}\n\n— ${stamp(ctx)}`), private: true, sender_type: 'agent' } });
      return { added: true, url: url(ctx, uuid) };
    },
  },
  {
    name: 'helpdesk_add_customer_note', app: 'helpdesk', write: true, title: 'Add a note on a customer',
    description: 'Add an agents-only note on a help desk customer (id from helpdesk_search with what=customers).',
    input: { properties: { customer_id: { type: 'integer', description: 'Customer id' }, note: str('The note', 5000) }, required: ['customer_id', 'note'] },
    async run({ customer_id, note }, ctx) {
      await ctx.apps.helpdesk.call('POST', `/api/v1/contacts/${customer_id}/notes`, { json: { note: html(`${note}\n\n— ${stamp(ctx)}`) } });
      return { added: true };
    },
  },
  {
    name: 'helpdesk_set_status', app: 'helpdesk', write: true, title: 'Change a ticket\'s status',
    description: 'Open, resolve, close or snooze a ticket. Resolving can send the customer a satisfaction survey if the help desk is set up to.',
    input: {
      properties: {
        ticket,
        status: { type: 'string', enum: ['Open', 'Resolved', 'Closed', 'Snoozed'] },
        snoozed_until: str('For Snoozed: how long, e.g. 2h or 3d', 10),
      },
      required: ['ticket', 'status'],
    },
    async run({ ticket: ref, status, snoozed_until }, ctx) {
      if (status === 'Snoozed' && !snoozed_until) throw fail('Say how long to snooze it (e.g. 2h or 3d).');
      const uuid = await resolve(ctx, ref);
      await ctx.apps.helpdesk.call('PUT', `/api/v1/conversations/${uuid}/status`, { json: { status, ...(snoozed_until ? { snoozed_until } : {}) } });
      return { updated: true, status, url: url(ctx, uuid) };
    },
  },
  {
    name: 'helpdesk_assign', app: 'helpdesk', write: true, title: 'Assign a ticket',
    description: 'Give a ticket to an agent, by their work email.',
    input: { properties: { ticket, agent_email: str('The agent\'s work email', 200) }, required: ['ticket', 'agent_email'] },
    async run({ ticket: ref, agent_email }, ctx) {
      const agents = list(data(await ctx.apps.helpdesk.call('GET', '/api/v1/agents')));
      const a = agents.find((x) => String(x.email).toLowerCase() === agent_email.toLowerCase() && x.enabled !== false);
      if (!a) throw fail(`${agent_email} isn't an active help desk agent.`);
      const uuid = await resolve(ctx, ref);
      await ctx.apps.helpdesk.call('PUT', `/api/v1/conversations/${uuid}/assignee/user`, { json: { assignee_id: a.id } });
      return { assigned: true, to: who(a) || a.email, url: url(ctx, uuid) };
    },
  },
];
