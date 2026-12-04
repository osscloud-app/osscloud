// Payment for a signed deal, through Invoices (Invoice Ninja): the customer's
// client and its group's tax, the invoice made from the signed quote, and where its
// payment stands, asked of Invoices about each unpaid invoice on every sweep
// and about paid ones hourly.

import { writeFileSafe } from './files.mjs';
import { moneyText } from './blocks.mjs';
import { mmEscape, teamChat } from './chat.mjs';

// Payment states: Invoices' payment status ids that count as received, and
// the one still on its way.
const RECEIVED = new Set([4, 5, 6]);
const PENDING = 1;
const FAILED = 3;
const cents = (n) => Math.round(Number(n || 0) * 100) / 100;
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// A group's taxes: up to three { name, rate }, and whether the group's
// Default Tax Rate is on (on with no rate is "no tax").
export function taxesOf(g) {
  const s = (g && g.settings) || {};
  const taxes = [1, 2, 3].map((i) => ({ name: String(s[`tax_name${i}`] || ''), rate: Number(s[`tax_rate${i}`] || 0) })).filter((t) => t.rate > 0);
  return { taxes, tax_set: Object.prototype.hasOwnProperty.call(s, 'tax_rate1') };
}

// A client's tax, from its group in Invoices: { group: { id, name } | null,
// taxes, tax_set }. No group, or a deleted one, is not set.
export async function groupTaxes(inv, c) {
  const id = c && c.group_settings_id ? String(c.group_settings_id) : '';
  if (!id) return { group: null, taxes: [], tax_set: false };
  const res = await inv('GET', `/api/v1/group_settings/${encodeURIComponent(id)}`, { ok: [404] });
  const g = res.status === 200 && res.body && res.body.data;
  if (!g || g.is_deleted) return { group: null, taxes: [], tax_set: false };
  return { group: { id: String(g.id), name: String(g.name || '') }, ...taxesOf(g) };
}

// Where an invoice's payment stands, from Invoices' invoice with its
// payments and paymentables: { state, settled, pending, owing, amount, failed }.
// state: awaiting, processing, partial, paid, failed or cancelled.
export function standing(inv) {
  const amount = cents(inv.amount);
  const pays = new Map((inv.payments || []).map((p) => [String(p.id), p]));
  let settled = 0;
  let pending = 0;
  for (const pb of inv.paymentables || []) {
    if (pb.archived_at) continue;
    const p = pays.get(String(pb.payment_id));
    if (!p || p.is_deleted) continue;
    const net = cents(Number(pb.amount || 0) - Number(pb.refunded || 0));
    const st = Number(p.status_id);
    if (RECEIVED.has(st)) settled += net;
    else if (st === PENDING) pending += net;
  }
  settled = cents(settled);
  pending = cents(pending);
  const failed = (inv.payments || []).filter((p) => Number(p.status_id) === FAILED && !p.is_deleted).map((p) => String(p.id));
  const owing = cents(Math.max(0, amount - settled));
  const status = Number(inv.status_id);
  const state = status === 5 || status === 6 ? 'cancelled'
    : owing <= 0.005 ? 'paid'
    : pending > 0 ? 'processing'
    : settled > 0 ? 'partial'
    : failed.length ? 'failed'
    : 'awaiting';
  return { state, settled, pending, owing, amount, failed };
}

// What the room keeps of an invoice: its lines and taxes as Invoices made them.
function invoiceView(inv) {
  const lines = (inv.line_items || []).map((l) => ({ name: String(l.product_key || ''), notes: String(l.notes || ''), qty: Number(l.quantity || 0), amount: cents(l.line_total) }));
  const taxes = new Map();
  for (const l of inv.line_items || []) {
    for (const i of [1, 2, 3]) {
      const rate = Number(l[`tax_rate${i}`] || 0);
      if (!rate) continue;
      const k = `${l[`tax_name${i}`] || 'Tax'}|${rate}`;
      taxes.set(k, cents((taxes.get(k) || 0) + cents((Number(l.line_total || 0) * rate) / 100)));
    }
  }
  return {
    id: inv.id, number: String(inv.number || ''), amount: cents(inv.amount), due_date: inv.due_date || '', date: inv.date || '',
    lines, taxes: [...taxes].map(([k, amount]) => ({ name: k.split('|')[0], rate: Number(k.split('|')[1]), amount })),
    key: ((inv.invitations || [])[0] || {}).key || '',
  };
}

export function makePayment({ inv, store, chat = null, crm = null, helpdesk = null, tell = async () => {}, ledger = null, roomUrl = () => '', log = () => {}, invoiceHost = '', onPaid = async () => {} }) {
  if (!inv) return null;
  const nowMs = () => Date.parse(store.now());
  const making = new Map();
  const checking = new Map();
  const once = (map, id, fn) => {
    if (map.has(id)) return map.get(id);
    const p = Promise.resolve().then(fn).finally(() => map.delete(id));
    map.set(id, p);
    return p;
  };
  const items = (d) => [d.option_name, ...(d.addon_names || [])].filter(Boolean);
  // A post in the Payments channel: the company, invoice and room, then
  // what happened. The room's owner is added to the channel the first time.
  const ledgerPost = async (r, text) => {
    if (!ledger || !r) return;
    const d = r.deal || {};
    const i = d.invoice || {};
    const url = roomUrl(r);
    const head = [`**${mmEscape(r.company || r.title)}**`, i.number ? (api.editUrl(i.id) ? `[Invoice ${i.number}](${api.editUrl(i.id)})` : `Invoice ${i.number}`) : '', url ? `[Room](${url})` : ''].filter(Boolean).join(' · ');
    try {
      await ledger(`${head}: ${mmEscape(text)}`, { add: d.ledger_added ? [] : [r.owner && r.owner.email] });
      if (!d.ledger_added) store.edit(r.id, (x) => { if (x.deal) x.deal.ledger_added = true; });
    } catch (e) { log(`room ${r.id} payments post: ${e.message}`); }
  };
  const teamPost = (r, text) => (chat && teamChat(r) ? chat.post(r, mmEscape(text), { team: true }).catch((e) => log(`room ${r.id} team post: ${e.message}`)) : Promise.resolve());

  const groupCache = new Map();
  const api = {
    payUrl: (key) => (key && invoiceHost ? `https://${invoiceHost}/client/pay/${key}` : ''),
    editUrl: (id) => (id && invoiceHost ? `https://${invoiceHost}/invoices/${id}/edit` : ''),
    clientUrl: (id) => (id && invoiceHost ? `https://${invoiceHost}/clients/${id}` : ''),
    groupUrl: (id) => (id && invoiceHost ? `https://${invoiceHost}/settings/group_settings/${id}/edit` : ''),

    // A client as the room shows it, with its group's tax. `cached` reuses a
    // group read in the last 30 seconds (for search results).
    async clientOf(c, cached = false) {
      const key = String(c.group_settings_id || '');
      let t = cached && key && groupCache.get(key);
      if (!t || Date.now() - t.at > 30_000) { t = { at: Date.now(), v: await groupTaxes(inv, c) }; if (key) groupCache.set(key, t); }
      return { id: c.id, name: c.name, currency_id: String((c.settings && c.settings.currency_id) || ''), ...t.v };
    },
    async client(id) {
      return api.clientOf((await inv('GET', `/api/v1/clients/${encodeURIComponent(id)}`)).body.data);
    },
    async search(q) {
      const { body } = await inv('GET', '/api/v1/clients', { query: { filter: String(q || '').slice(0, 80), per_page: 20, is_deleted: 'false', status: 'active' } });
      return Promise.all((body.data || []).map((c) => api.clientOf(c, true)));
    },
    // Invoices' currency id for a code like USD, or '' when unknown.
    async currencyId(code) {
      const want = String(code || '').trim().toUpperCase();
      if (!want) return '';
      try {
        const { body } = await inv('GET', '/api/v1/statics');
        const hit = ((body && body.currencies) || []).find((c) => c && String(c.code).toUpperCase() === want);
        return hit ? String(hit.id) : '';
      } catch (e) { log(`Invoices currencies: ${e.message}`); return ''; }
    },
    async create(name, contact, currencyId) {
      const [first, ...rest] = String((contact && contact.name) || '').split(/\s+/);
      const c = (await inv('POST', '/api/v1/clients', { json: { name, contacts: [contact && contact.email ? { first_name: first || '', last_name: rest.join(' '), email: contact.email } : { first_name: '', last_name: '' }], ...(currencyId ? { settings: { currency_id: currencyId } } : {}) } })).body.data;
      return api.clientOf(c);
    },

    // The invoice for a signed deal: the quote converted (once: a quote
    // converted earlier is reused) and marked sent. Kept on the deal with its
    // lines and payment link. One run per room at a time; a failure is kept
    // for the sweep to try again, and the team is told once.
    invoiceFor(roomId) {
      return once(making, roomId, async () => {
        const r = store.get(roomId);
        const d = r && r.deal;
        if (!d || d.status !== 'signed' || !d.payment || d.invoice || !d.quote) return d ? d.invoice || null : null;
        try {
          const q = (await inv('GET', `/api/v1/quotes/${encodeURIComponent(d.quote.id)}`)).body.data;
          let id = q && q.invoice_id;
          if (!id) {
            const out = (await inv('POST', '/api/v1/quotes/bulk', { json: { action: 'convert_to_invoice', ids: [d.quote.id] } })).body;
            id = ((out && out.data) || [])[0] && out.data[0].invoice_id;
            if (!id) id = (await inv('GET', `/api/v1/quotes/${encodeURIComponent(d.quote.id)}`)).body.data.invoice_id;
          }
          if (!id) throw new Error('Invoices made no invoice from the quote');
          let got = (await inv('GET', `/api/v1/invoices/${encodeURIComponent(id)}`)).body.data;
          if (Number(got.status_id) === 1) {
            await inv('POST', '/api/v1/invoices/bulk', { json: { action: 'mark_sent', ids: [id] } });
            got = (await inv('GET', `/api/v1/invoices/${encodeURIComponent(id)}`)).body.data;
          }
          const view = invoiceView(got);
          store.edit(roomId, (x) => { if (x.deal && x.deal.status === 'signed' && !x.deal.invoice) { x.deal.invoice = { ...view, made_at: store.now() }; delete x.deal.invoice_error; } });
          store.appendLog(roomId, 'deal', { event: 'invoiced', number: view.number, amount: view.amount });
          log(`room ${roomId}: invoice ${view.number} made from quote ${d.quote.number}`);
          await api.pdf(roomId, id);
          await ledgerPost(store.get(roomId), `Invoice made: ${moneyText(view.amount, d.currency || '')} for ${items(d).join(', ')}, signed by ${d.by || 'the customer'}. Awaiting payment.`);
          if (d.invoice_error && d.invoice_error.told) await tell(store.get(roomId), `Invoice ${view.number} is made now, from quote ${d.quote.number}. The customer can pay it from the room.`, 'Invoice made');
          await api.check(store.get(roomId), { quiet: true });
          return store.get(roomId).deal.invoice;
        } catch (e) {
          log(`room ${roomId}: invoice from quote ${d.quote.number}: ${e.message}`);
          const tries = ((d.invoice_error || {}).tries || 0) + 1;
          const told = !!(d.invoice_error && d.invoice_error.told);
          store.edit(roomId, (x) => { if (x.deal) x.deal.invoice_error = { tries, at: store.now(), next_at: new Date(nowMs() + (tries >= 10 ? 15 * 60_000 : 0)).toISOString(), told: true }; });
          if (!told) await ledgerPost(store.get(roomId), `The invoice for quote ${d.quote.number} couldn't be made in Invoices (${e.message}). Deal rooms keeps trying.`);
          if (!told) await tell(store.get(roomId), `The invoice for quote ${d.quote.number} couldn't be made in Invoices (${e.message}). Deal rooms keeps trying; until then the customer has nothing to pay in the room. You can also make it in Invoices by converting the quote.`, 'Check the invoice in Invoices');
          return null;
        }
      });
    },

    // The invoice PDF kept with the room.
    async pdf(roomId, id) {
      try {
        const pdf = (await inv('GET', `/api/v1/invoices/${encodeURIComponent(id)}/download`, { binary: true, timeout: 120000 })).body;
        if (pdf.slice(0, 5).toString() === '%PDF-') writeFileSafe(store.dealPath(roomId, 'invoice.pdf'), pdf);
      } catch (e) { log(`room ${roomId}: invoice PDF: ${e.message}`); }
    },

    // Asks Invoices where the room's invoice stands, and acts on a change:
    // paid in full, paid in part, a payment reversed, a payment failed.
    // `quiet`: the first look, nothing to tell yet.
    check(r0, { quiet = false } = {}) {
      return once(checking, r0.id, async () => {
        const r = store.get(r0.id) || r0;
        const d = r.deal;
        if (!d || !d.invoice) return null;
        let got;
        try { got = (await inv('GET', `/api/v1/invoices/${encodeURIComponent(d.invoice.id)}`, { query: { include: 'payments,paymentables' } })).body.data; } catch (e) { log(`room ${r.id}: invoice ${d.invoice.number}: ${e.message}`); return d.pay || null; }
        const now = standing(got);
        const prev = d.pay || { state: 'awaiting', settled: 0, failed: [] };
        const view = invoiceView(got);
        const paidNow = now.state === 'paid' && !prev.paid_told;
        const reversed = now.settled < cents(prev.settled) - 0.005;
        const more = !paidNow && now.state !== 'paid' && now.settled > cents(prev.settled) + 0.005;
        const newFail = now.failed.filter((id) => !(prev.failed || []).includes(id));
        const onWay = now.state === 'processing' && now.pending > cents(prev.pending) + 0.005;
        const pay = {
          ...now, status_id: Number(got.status_id), checked_at: store.now(),
          paid_told: now.state === 'paid' ? (prev.paid_told || paidNow) : false,
          paid_at: now.state === 'paid' ? prev.paid_at || store.now() : null,
        };
        const changed = prev.state !== now.state || cents(prev.settled) !== now.settled;
        store.edit(r.id, (x) => {
          if (!x.deal || !x.deal.invoice || String(x.deal.invoice.id) !== String(d.invoice.id)) return;
          x.deal.pay = pay;
          x.deal.invoice = { ...x.deal.invoice, ...view, key: view.key || x.deal.invoice.key };
        });
        if (changed) {
          store.appendLog(r.id, 'deal', { event: 'payment', state: now.state, settled: now.settled });
          await api.pdf(r.id, d.invoice.id);
        }
        if (quiet && !paidNow && !reversed && !newFail.length && !more && !onWay) return pay;
        const cur = d.currency || '';
        const what = items(d).join(', ');
        const room = store.get(r.id);
        if (paidNow) {
          log(`room ${r.id}: invoice ${view.number} paid`);
          await tell(room, `Invoice ${view.number} is paid: ${moneyText(now.amount, cur)} for ${what}.`, `Invoice ${view.number} paid`);
          await ledgerPost(room, `Paid in full: ${moneyText(now.amount, cur)} for ${what}.`);
          await api.ticket(room, d, `Invoice ${view.number} for ${what} has been paid`,
            [`Invoice #${view.number} for ${what} has been paid (${moneyText(now.amount, cur)}).`, '', ...items(d).map((i) => `Task: Add ${i}`)].join('\n'));
          await onPaid(store.get(r.id)).catch((e) => log(`room ${r.id}: after paid: ${e.message}`));
        } else if (more) {
          await ledgerPost(room, `Part paid: ${moneyText(now.settled, cur)} of ${moneyText(now.amount, cur)} so far, ${moneyText(now.owing, cur)} still owing.`);
          await teamPost(room, `${d.by || 'The customer'} paid part of invoice ${view.number}: ${moneyText(now.settled, cur)} of ${moneyText(now.amount, cur)} so far, ${moneyText(now.owing, cur)} still owing.`);
        }
        if (reversed) {
          const back = cents(cents(prev.settled) - now.settled);
          log(`room ${r.id}: invoice ${view.number}: ${back} reversed`);
          await tell(room, `A payment of ${moneyText(back, cur)} on invoice ${view.number} was reversed in Invoices (deleted or refunded). ${now.owing > 0 ? `${moneyText(now.owing, cur)} is owing again, and the room shows it unpaid.` : ''} Check anything already given for ${what}.`, `Payment on invoice ${view.number} reversed`);
          await ledgerPost(room, `A payment of ${moneyText(back, cur)} was reversed in Invoices (deleted or refunded).${now.owing > 0 ? ` ${moneyText(now.owing, cur)} is owing again.` : ''}`);
          await api.ticket(room, d, `Payment on invoice ${view.number} was reversed`,
            [`A payment of ${moneyText(back, cur)} on invoice #${view.number} for ${what} was reversed in Invoices (deleted or refunded).`, '', `Task: Check anything already given for ${what}`].join('\n'));
        }
        if (onWay) await ledgerPost(room, `A payment of ${moneyText(now.pending, cur)} is on its way (a bank payment). It counts as paid once it clears.`);
        if (newFail.length) await ledgerPost(room, 'A payment failed in Invoices. The room shows it unpaid.');
        if (newFail.length) await teamPost(room, `A payment on invoice ${view.number} failed in Invoices. The room shows it unpaid; ${d.by || 'the customer'} can pay again from the Payment tab.`);
        return pay;
      });
    },

    // A help desk conversation with the customer as its contact.
    async ticket(r, d, subject, text) {
      if (!helpdesk || !d.email) return;
      try { await helpdesk.notice({ email: d.email, name: d.by || d.email, subject, text }); } catch (e) { log(`room ${r.id}: help desk ticket: ${e.message}`); }
    },

    // Which rooms to look at on this sweep: invoices to make, unpaid ones
    // every time, paid ones hourly for 90 days, cancelled ones daily.
    due(r, t = nowMs()) {
      const d = r.deal;
      if (!d || d.status !== 'signed' || !d.payment) return null;
      if (!d.invoice) return !d.invoice_error || t >= Date.parse(d.invoice_error.next_at || 0) ? 'make' : null;
      const p = d.pay;
      if (!p) return 'check';
      const last = Date.parse(p.checked_at || 0);
      if (p.state === 'paid') return t - Date.parse(p.paid_at || 0) < 90 * DAY && t - last >= HOUR ? 'check' : null;
      if (p.state === 'cancelled') return t - last >= DAY ? 'check' : null;
      return 'check';
    },
    async sweep() {
      for (const r of store.list()) {
        const what = api.due(r);
        if (what === 'make') await api.invoiceFor(r.id);
        else if (what === 'check') await api.check(r);
      }
    },

    // The Payment tab's data for the customer's page; `pdfUrl`: the invoice PDF's address.
    forPage(r, pdfUrl = '') {
      const d = r.deal;
      if (!d || !d.invoice) return null;
      const p = d.pay || { state: 'awaiting', settled: 0, owing: d.invoice.amount, amount: d.invoice.amount };
      return {
        number: d.invoice.number, lines: d.invoice.lines || [], taxes: d.invoice.taxes || [], amount: d.invoice.amount, due_date: d.invoice.due_date, date: d.invoice.date,
        currency: d.currency || '', state: p.state, settled: p.settled || 0, owing: p.owing === undefined ? d.invoice.amount : p.owing,
        pay_url: ['paid', 'processing', 'cancelled'].includes(p.state) ? '' : api.payUrl(d.invoice.key),
        pdf_url: pdfUrl,
      };
    },
  };
  return api;
}
