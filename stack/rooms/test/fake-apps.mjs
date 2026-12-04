// A fake Sign (Documenso API v2) and Invoices (Invoice Ninja API v1) on one
// local HTTP server, answering as the real ones were seen to: a deleted
// agreement that was signed or rejected is still found, with deletedAt; a
// missing template or agreement is a 404. Invoices keeps the clients made
// and can hold existing ones (name and currency id) and groups (name and
// settings, taxes among them); a quote converts to an
// invoice once, and payments can be added to and deleted from invoices.

import http from 'node:http';

export async function startFakeApps() {
  const state = {
    docs: new Map(),
    nextDoc: 100,
    nextQuote: 1,
    archived: [],
    approved: [],
    downloadFails: false,
    quotes: [],
    uses: [],
    clients: [],
    existing: [],
    byId: new Map(),
    groups: new Map(),
    quoteById: new Map(),
    invoices: new Map(),
    payments: new Map(),
    nextInvoice: 1,
    nextPayment: 1,
    marked: [],
    converts: 0,
  };
  const cents = (n) => Math.round(n * 100) / 100;
  // An invoice as Invoices answers it, with its payments when asked.
  const invoiceOut = (inv, include) => {
    const pays = [...state.payments.values()].filter((p) => p.invoice_id === inv.id);
    const settled = pays.filter((p) => [4, 5, 6].includes(p.status_id)).reduce((t, p) => t + p.amount - p.refunded, 0) + pays.filter((p) => p.status_id === 1).reduce((t, p) => t + p.amount, 0);
    const balance = inv.status_id === 1 ? 0 : cents(inv.amount - settled);
    const status = inv.status_id === 1 || inv.status_id >= 5 ? inv.status_id : settled <= 0 ? 2 : balance <= 0 ? 4 : 3;
    return {
      id: inv.id, number: inv.number, status_id: status, amount: inv.amount, balance, paid_to_date: cents(settled), date: '2026-11-30', due_date: inv.status_id === 1 ? '' : '2026-12-30',
      line_items: inv.line_items, invitations: [{ key: `key-${inv.id}` }],
      ...(include.includes('payments') ? { payments: pays.map((p) => ({ id: p.id, status_id: String(p.status_id), is_deleted: false, amount: p.amount, refunded: p.refunded })) } : {}),
      ...(include.includes('paymentables') ? { paymentables: pays.map((p) => ({ id: `pb${p.id}`, invoice_id: inv.id, payment_id: p.id, amount: p.amount, refunded: p.refunded, archived_at: 0 })) } : {}),
    };
  };
  const pdf = Buffer.from('%PDF-1.4 fake\n%%EOF\n');
  const send = (res, status, body) => {
    if (Buffer.isBuffer(body)) { res.writeHead(status, { 'Content-Type': 'application/pdf' }); res.end(body); return; }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const p = new URL(req.url, 'http://x').pathname;
    const m = req.method;
    let x;
    // Sign
    if (m === 'GET' && p === '/api/v2/template') return send(res, 200, [{ id: 12, title: 'Order (test)' }]);
    if (m === 'GET' && p === '/api/v2/template/12') return send(res, 200, { id: 12, recipients: [{ id: 1, role: 'SIGNER' }], fields: [] });
    if (m === 'GET' && p === '/api/v2/template/13') return send(res, 200, { id: 13, recipients: [{ id: 1, role: 'SIGNER' }], fields: [{ id: 7, recipientId: 1, type: 'TEXT', fieldMeta: { label: 'Option' } }, { id: 8, recipientId: 1, type: 'TEXT', fieldMeta: { label: 'Total' } }] });
    if (m === 'GET' && p.startsWith('/api/v2/template/')) return send(res, 404, { message: 'Template not found' });
    if (m === 'POST' && p === '/api/v2/template/use') {
      state.uses.push(body);
      const id = state.nextDoc++;
      const r = body.recipients[0];
      state.docs.set(id, { id, status: 'PENDING', deletedAt: null, recipients: [{ id: 3, email: r.email, name: r.name, role: 'SIGNER', token: `tok${id}`, signingStatus: 'NOT_SIGNED' }] });
      return send(res, 200, { id });
    }
    if (m === 'POST' && p === '/api/v2/document/distribute') return send(res, 200, {});
    if (m === 'POST' && p === '/api/v2/document/delete') {
      const d = state.docs.get(Number(body.documentId));
      if (!d || d.deletedAt) return send(res, 404, { message: 'Document not found' });
      if (d.status === 'PENDING' || d.status === 'DRAFT') state.docs.delete(d.id); else d.deletedAt = new Date().toISOString();
      return send(res, 200, {});
    }
    if ((x = /^\/api\/v2\/document\/(\d+)\/download$/.exec(p)) && m === 'GET') {
      if (!state.docs.has(Number(x[1]))) return send(res, 404, { message: 'Document not found' });
      return state.downloadFails ? send(res, 500, { message: 'down' }) : send(res, 200, pdf);
    }
    if ((x = /^\/api\/v2\/document\/(\d+)$/.exec(p)) && m === 'GET') {
      const d = state.docs.get(Number(x[1]));
      return d ? send(res, 200, d) : send(res, 404, { message: 'Document not found' });
    }
    // Invoices
    if (m === 'POST' && p === '/api/v1/login') return send(res, 200, { data: [{ is_owner: true, token: { token: 'fake' } }] });
    if (m === 'GET' && p === '/api/v1/statics') return send(res, 200, { currencies: [{ id: '1', code: 'USD' }, { id: '2', code: 'GBP' }, { id: '3', code: 'EUR' }] });
    if (m === 'GET' && p === '/api/v1/clients') {
      const f = String(new URL(req.url, 'http://x').searchParams.get('filter') || '').toLowerCase();
      return send(res, 200, { data: state.existing.filter((c) => c.name.toLowerCase().includes(f)).map((c) => ({ id: c.id, name: c.name, group_settings_id: c.group_settings_id || '', settings: { currency_id: c.currency_id } })) });
    }
    if (m === 'POST' && p === '/api/v1/clients') {
      state.clients.push(body);
      const c = { id: `c${state.clients.length}`, name: body.name, settings: { currency_id: (body.settings && body.settings.currency_id) || '1', ...(body.settings || {}) } };
      state.byId.set(c.id, c);
      return send(res, 200, { data: c });
    }
    if ((x = /^\/api\/v1\/clients\/([^/]+)$/.exec(p))) {
      const old = state.existing.find((c) => c.id === x[1]);
      const c = state.byId.get(x[1]) || (old ? { id: old.id, name: old.name, group_settings_id: old.group_settings_id || '', settings: { currency_id: old.currency_id, ...(old.settings || {}) } } : null);
      if (!c) return send(res, 404, { message: 'Client not found' });
      if (m === 'PUT') { c.settings = { ...c.settings, ...(body.settings || {}) }; state.byId.set(c.id, c); }
      return send(res, 200, { data: c });
    }
    if (m === 'GET' && (x = /^\/api\/v1\/group_settings\/([^/]+)$/.exec(p))) {
      const g = state.groups.get(x[1]);
      return g ? send(res, 200, { data: { id: x[1], name: g.name, settings: g.settings || {}, is_deleted: false } }) : send(res, 404, { message: 'Group not found' });
    }
    if (m === 'POST' && p === '/api/v1/quotes') { state.quotes.push(body); const n = state.nextQuote++; const q = { id: `q${n}`, number: String(n).padStart(4, '0'), body }; state.quoteById.set(q.id, q); return send(res, 200, { data: { id: q.id, number: q.number } }); }
    if (m === 'GET' && /^\/api\/v1\/quotes\/[^/]+\/download$/.test(p)) return send(res, 200, pdf);
    if (m === 'GET' && (x = /^\/api\/v1\/quotes\/([^/]+)$/.exec(p))) {
      const q = state.quoteById.get(x[1]);
      return q ? send(res, 200, { data: { id: q.id, number: q.number, invoice_id: q.invoice_id || '' } }) : send(res, 404, { message: 'Quote not found' });
    }
    if (m === 'POST' && p === '/api/v1/quotes/bulk' && body.action === 'convert_to_invoice') {
      const out = [];
      for (const id of body.ids) {
        const q = state.quoteById.get(id);
        if (!q || q.invoice_id) return send(res, 422, { message: 'The given data was invalid.', errors: { action: ['The quote has expired, please contact the merchant.'] } });
        state.converts++;
        const lines = q.body.line_items.map((l) => ({ ...l, line_total: cents(l.cost * l.quantity) }));
        const tax = lines.reduce((t, l) => t + [1, 2, 3].reduce((u, i) => u + cents((l.line_total * Number(l[`tax_rate${i}`] || 0)) / 100), 0), 0);
        const inv = { id: `i${state.nextInvoice++}`, number: '', status_id: 1, amount: cents(lines.reduce((t, l) => t + l.line_total, 0) + tax), line_items: lines };
        state.invoices.set(inv.id, inv);
        q.invoice_id = inv.id;
        out.push({ id: q.id, invoice_id: inv.id });
      }
      return send(res, 200, { data: out });
    }
    if (m === 'POST' && p === '/api/v1/quotes/bulk') { (body.action === 'approve' ? state.approved : state.archived).push(...body.ids); return send(res, 200, {}); }
    if (m === 'POST' && p === '/api/v1/invoices/bulk' && body.action === 'mark_sent') {
      for (const id of body.ids) { const inv = state.invoices.get(id); if (inv && inv.status_id === 1) { inv.status_id = 2; inv.number = String(state.marked.length + 1).padStart(4, '0'); state.marked.push(id); } }
      return send(res, 200, { data: [] });
    }
    if (m === 'GET' && /^\/api\/v1\/invoices\/[^/]+\/download$/.test(p)) return send(res, 200, pdf);
    if (m === 'GET' && (x = /^\/api\/v1\/invoices\/([^/]+)$/.exec(p))) {
      const inv = state.invoices.get(x[1]);
      return inv ? send(res, 200, { data: invoiceOut(inv, String(new URL(req.url, 'http://x').searchParams.get('include') || '')) }) : send(res, 404, { message: 'Invoice not found' });
    }
    return send(res, 404, { message: `no route ${m} ${p}` });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    url,
    // The env a rooms server needs to use these as Sign and Invoices.
    env: { DOCUMENSO_API_TOKEN: 'fake', ROOMS_SIGN_URL: url, SIGN_HOST: 'sign.acme.test', INVOICENINJA_ADMIN_EMAIL: 'admin@acme.example', INVOICENINJA_ADMIN_PASSWORD: 'fake', ROOMS_INVOICE_URL: url, INVOICE_HOST: 'invoices.acme.test' },
    // A payment on an invoice (status 4 received, 1 pending, 3 failed); its id.
    pay(invoiceId, amount, status = 4) { const id = `p${state.nextPayment++}`; state.payments.set(id, { id, invoice_id: invoiceId, amount, refunded: 0, status_id: status }); return id; },
    // A payment deleted in Invoices: it no longer shows on the invoice.
    unpay(id) { state.payments.delete(id); },
    // A recipient signs an agreement (the only signer, so it's complete).
    sign(id) { const d = state.docs.get(Number(id)); d.status = 'COMPLETED'; d.recipients.forEach((r) => { r.signingStatus = 'SIGNED'; }); },
    close: () => new Promise((r) => server.close(r)),
  };
}
