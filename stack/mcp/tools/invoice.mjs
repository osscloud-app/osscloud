// Invoices (Invoice Ninja), API v1, signed in as the company's owner (the
// provisioning adapter's pattern). Invoices and quotes are only ever made
// as drafts: nothing is emailed to a client from chat; a person opens the
// draft and sends it from Invoice Ninja.

import { fail, stamp, str, limit, isEmail } from './util.mjs';

const STATUS = { 1: 'draft', 2: 'sent', 3: 'partly paid', 4: 'paid', 5: 'cancelled', 6: 'reversed' };
const link = (ctx, kind, id) => `https://${ctx.apps.invoice.host}/${kind}/${id}${kind === 'clients' ? '' : '/edit'}`;

const client = (c, ctx) => ({
  id: c.id, name: c.display_name || c.name,
  balance: c.balance, paid_to_date: c.paid_to_date,
  contacts: (c.contacts || []).map((x) => ({ name: [x.first_name, x.last_name].filter(Boolean).join(' ') || undefined, email: x.email || undefined })),
  url: link(ctx, 'clients', c.id),
});
const invoice = (i, ctx, kind = 'invoices') => ({
  id: i.id, number: i.number || '(draft)', status: STATUS[i.status_id] || i.status_id,
  amount: i.amount, balance: i.balance, date: i.date || undefined, due: i.due_date || undefined,
  client_id: i.client_id,
  items: (i.line_items || []).map((l) => ({ description: l.notes || l.product_key, quantity: l.quantity, cost: l.cost })),
  url: link(ctx, kind, i.id),
});

export async function findClients(ctx, q, n = 5) {
  const { body } = await ctx.apps.invoice.call('GET', '/api/v1/clients', { query: { filter: q, per_page: n, include: 'contacts' } });
  return (body.data || []).map((c) => client(c, ctx));
}

const items = {
  type: 'array', minItems: 1, maxItems: 50,
  description: 'Line items',
  items: {
    type: 'object', additionalProperties: false,
    properties: {
      description: str('What it\'s for', 500),
      quantity: { type: 'number', minimum: 0 },
      cost: { type: 'number', description: 'Price per unit, in the client\'s currency', minimum: 0 },
      product_key: str('Product name in Invoice Ninja, if any', 100),
    },
    required: ['description', 'quantity', 'cost'],
  },
};

function draftBody(a, ctx) {
  if (a.due && !/^\d{4}-\d{2}-\d{2}$/.test(a.due)) throw fail('Give the due date as YYYY-MM-DD.');
  return {
    client_id: a.client_id,
    line_items: a.items.map((l) => ({ notes: l.description, quantity: l.quantity, cost: l.cost, product_key: l.product_key || '' })),
    ...(a.due ? { due_date: a.due } : {}),
    ...(a.public_notes ? { public_notes: a.public_notes } : {}),
    private_notes: `Draft ${stamp(ctx)}`,
  };
}

const draftInput = {
  properties: {
    client_id: str('Client id (from invoice_find_client)', 40),
    items,
    due: str('Due date, YYYY-MM-DD (default: the client\'s terms)', 10),
    public_notes: str('Note shown to the client on the document', 2000),
  },
  required: ['client_id', 'items'],
};

export default [
  {
    name: 'invoice_find_client', app: 'invoice', title: 'Find an invoicing client',
    description: 'Find clients in Invoice Ninja by name or email, with what they owe.',
    input: { properties: { query: str('Name or email', 100), limit: limit(20) }, required: ['query'] },
    async run({ query, limit: n = 5 }, ctx) {
      return { clients: await findClients(ctx, query, n) };
    },
  },
  {
    name: 'invoice_list', app: 'invoice', title: 'List invoices',
    description: 'Invoices, newest first, optionally for one client or with a status.',
    input: {
      properties: {
        client_id: str('Only this client', 40),
        status: { type: 'string', enum: ['draft', 'sent', 'paid', 'unpaid', 'overdue'] },
        limit: limit(50),
      },
    },
    async run({ client_id, status, limit: n = 20 }, ctx) {
      const { body } = await ctx.apps.invoice.call('GET', '/api/v1/invoices', { query: { client_id, client_status: status, per_page: n, sort: 'date|desc' } });
      return { invoices: (body.data || []).map((i) => invoice(i, ctx)) };
    },
  },
  {
    name: 'invoice_get', app: 'invoice', title: 'Open an invoice',
    description: 'One invoice with its line items, status and balance.',
    input: { properties: { id: str('Invoice id', 40) }, required: ['id'] },
    async run({ id }, ctx) {
      const { body } = await ctx.apps.invoice.call('GET', `/api/v1/invoices/${encodeURIComponent(id)}`);
      return invoice(body.data, ctx);
    },
  },
  {
    name: 'invoice_create_client', app: 'invoice', write: true, title: 'Add an invoicing client',
    description: 'Add a client in Invoice Ninja (for example from a CRM company). If one with that contact email exists, returns it.',
    input: {
      properties: {
        name: str('Company or person name', 150),
        contact_email: str('Billing contact email', 200),
        contact_first_name: str('Contact first name', 100),
        contact_last_name: str('Contact last name', 100),
      },
      required: ['name', 'contact_email'],
    },
    async run(a, ctx) {
      if (!isEmail(a.contact_email)) throw fail('That email address doesn\'t look right.');
      const same = (await findClients(ctx, a.contact_email, 5)).find((c) => c.contacts.some((x) => String(x.email).toLowerCase() === a.contact_email.toLowerCase()));
      if (same) return { already_there: true, ...same };
      const { body } = await ctx.apps.invoice.call('POST', '/api/v1/clients', {
        json: {
          name: a.name,
          private_notes: `Added ${stamp(ctx)}`,
          contacts: [{ email: a.contact_email, first_name: a.contact_first_name || '', last_name: a.contact_last_name || '', send_email: true }],
        },
      });
      return { created: true, ...client(body.data, ctx) };
    },
  },
  {
    name: 'invoice_create_draft', app: 'invoice', write: true, title: 'Draft an invoice',
    description: 'Make a DRAFT invoice. Nothing is sent: open the link to check it and send it from Invoice Ninja.',
    input: draftInput,
    async run(a, ctx) {
      const { body } = await ctx.apps.invoice.call('POST', '/api/v1/invoices', { json: draftBody(a, ctx) });
      return { created: true, sent: false, ...invoice(body.data, ctx) };
    },
  },
  {
    name: 'quote_create_draft', app: 'invoice', write: true, title: 'Draft a quote',
    description: 'Make a DRAFT quote (estimate). Nothing is sent: open the link to check it and send it from Invoice Ninja.',
    input: draftInput,
    async run(a, ctx) {
      const { body } = await ctx.apps.invoice.call('POST', '/api/v1/quotes', { json: draftBody(a, ctx) });
      return { created: true, sent: false, ...invoice(body.data, ctx, 'quotes') };
    },
  },
];
