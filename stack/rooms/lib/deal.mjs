// Accept and sign: the customer picks an option and add-ons in a Price
// options block and accepts. The price comes from the published page, never
// from the browser. Invoices (Invoice Ninja) gets the quote. Sign (Documenso)
// gets the agreement to sign from a Sign template (the block's, else the room
// owner's default), with the customer as its first signer and its text
// fields filled in by label (Company, Option, Add-ons, Total, Quote, Date,
// Name, Title, Email). No email is sent: the customer signs straight from the
// room. Once
// it's signed the quote is approved, the signed copy is kept with the room,
// and the CRM and Chat are told.

import fs from 'node:fs';
import { priceOf, optionLabel, perUnit, moneyText, day, taxOf, withTax } from './blocks.mjs';
import { groupTaxes } from './payment.mjs';
import { mmEscape, teamChat } from './chat.mjs';
import { mdEscape } from './crm.mjs';
import { writeFileSafe, isPdf } from './files.mjs';
import * as msg from './messages.mjs';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A template field's label, made comparable: "Add-ons" -> "addons".
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const LABELS = {
  company: 'company', customer: 'company', client: 'company',
  option: 'option', plan: 'option', package: 'option',
  addons: 'addons', extras: 'addons',
  total: 'total', price: 'total', amount: 'total',
  quote: 'quote', quotenumber: 'quote',
  date: 'date', signeddate: 'date',
  name: 'name', signername: 'name', fullname: 'name',
  title: 'title', role: 'title', signertitle: 'title',
  email: 'email', signeremail: 'email',
};
const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// The options block with this id, anywhere in the page.
export function findOptions(page, id) {
  let hit = null;
  const walk = (list) => (list || []).forEach((b) => {
    if (hit) return;
    if (b.type === 'options' && b.props && b.props.id === id) { hit = b.props; return; }
    for (const v of Object.values(b.props || {})) if (Array.isArray(v) && v.length && v[0] && v[0].type) walk(v);
  });
  walk(page.content);
  return hit;
}

// Clears a room's acceptance when Sign isn't set up: an unsigned one is
// removed, a signed one stays.
export function clearStored(store, id) {
  store.edit(id, (x) => { if (x.deal && x.deal.status !== 'signed') delete x.deal; });
}

// `paymentFor(r)`: the room's Invoices client id when customers pay from the
// room, else null. `invoice(roomId)`: makes the signed deal's invoice.
export function makeDeal({ apps, crm, chat, signals, store, seller, signHost, roomUrl = () => '', manageUrl = () => '', personUrl = () => '', mail = null, onSigned = null, log = () => {}, defaultTemplate = () => '', paymentFor = () => null, invoice = null }) {
  // The Sign template a Price options block uses: its own, else the room owner's default.
  const templateFor = (r, p) => String((p && p.sign_template) || defaultTemplate(r) || '').replace(/\D/g, '');
  if (!apps.sign || !apps.invoice) return null;
  const sign = apps.sign.call;
  const inv = apps.invoice.call;

  // Invoices' currency ids by code, from its statics; none when they can't be
  // read.
  let currencies = null;
  async function currencyIds() {
    if (currencies) return currencies;
    try {
      const { body } = await inv('GET', '/api/v1/statics');
      const all = Object.fromEntries(((body && body.currencies) || []).filter((c) => c && c.code && c.id).map((c) => [String(c.code).toUpperCase(), String(c.id)]));
      if (Object.keys(all).length) currencies = all;
    } catch (e) { log(`Invoices currencies: ${e.message}`); }
    return currencies || {};
  }

  // The Invoices client with this company's name, else a new one in the
  // given currency id (the company default when there's none).
  async function client(company, person, currencyId) {
    const { body } = await inv('GET', '/api/v1/clients', { query: { filter: company, per_page: 20, is_deleted: 'false' } });
    const hit = (body.data || []).find((c) => String(c.name).trim().toLowerCase() === String(company).trim().toLowerCase());
    if (hit) return hit;
    const [first, ...rest] = String(person.name || '').split(/\s+/);
    return (await inv('POST', '/api/v1/clients', { json: { name: company, contacts: [{ first_name: first || '', last_name: rest.join(' '), email: person.email }], ...(currencyId ? { settings: { currency_id: currencyId } } : {}) } })).body.data;
  }

  const checking = new Map();
  const copying = new Map();
  const nowMs = () => Date.parse(store.now());
  // A note for the team: the room's team channel and the CRM deal.
  async function tell(r, text, title = 'Check the agreement in Sign') {
    if (chat && teamChat(r)) await chat.post(r, mmEscape(text), { team: true }).catch((e) => log(`room ${r.id} team post: ${e.message}`));
    if (crm && r.crm_opportunity_id) await crm.note({ opportunity: r.crm_opportunity_id }, title, `${mdEscape(text)}\n\n_Deal rooms_`).catch((e) => log(`room ${r.id} CRM note: ${e.message}`));
  }

  // The customer signed and others still have to: the room's owner is
  // emailed and the team channel told (mentioning the owner), with each
  // countersigner's link.
  async function countersignDue(r, doc) {
    const deal = r.deal;
    const waiting = (doc.recipients || []).filter((x) => x.role !== 'CC' && x.role !== 'VIEWER' && x.signingStatus !== 'SIGNED').map((x) => ({ name: x.name || x.email, url: `https://${signHost}/sign/${x.token}` }));
    if (!waiting.length) return;
    log(`room ${r.id}: signed by ${deal.email}, waiting for the countersignature`);
    const company = r.company || r.title;
    if (mail) {
      const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      await mail.send({ to: { name: r.owner.name, email: r.owner.email }, subject: `Countersign: ${company} signed`,
        text: `${deal.by}${deal.title ? ` (${deal.title})` : ''} signed the agreement in ${r.title}. It's waiting for the countersignature.\n\n${waiting.map((c) => `${c.name} countersigns here: ${c.url}`).join('\n')}\n\nOnce it's countersigned the deal is signed. The room: ${manageUrl(r)}`,
        html: `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px"><p><strong>${esc(deal.by)}</strong>${deal.title ? ` (${esc(deal.title)})` : ''} signed the agreement in <strong>${esc(r.title)}</strong>. It's waiting for the countersignature.</p>${waiting.map((c) => `<p><a href="${esc(c.url)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#18181b;color:#fff;text-decoration:none;font-weight:600">Countersign as ${esc(c.name)}</a></p>`).join('')}<p style="font-size:13px;color:#71717a">Once it's countersigned the deal is signed. <a href="${esc(manageUrl(r))}">Open the room</a></p></div>` }).catch((e) => log(`countersign email: ${e.message}`));
    }
    if (chat && teamChat(r)) {
      const mention = await chat.mention(r.owner.email).catch(() => '');
      await chat.post(r, msg.countersignPost(deal.by, waiting, mention), { team: true }).catch((e) => log(`room ${r.id} team post: ${e.message}`));
    }
  }

  // Whether the signer with this email has signed; with no email, anyone
  // who signs.
  const hasSigned = (doc, email) => (doc.recipients || []).some((x) => x.role !== 'CC' && x.role !== 'VIEWER' && x.signingStatus === 'SIGNED' && (!email || String(x.email).toLowerCase() === String(email).toLowerCase()));

  const queues = new Map();
  let sweeping = false;
  // An agreement left in Sign to check later: the earlier deal it belonged
  // to (or { doc_id, quote, never_live } for one the customer never saw).
  // Earlier deals are all kept; the last 10 never-seen ones are.
  const addStale = (roomId, entry) => store.edit(roomId, (x) => {
    const all = x.stale_docs || [];
    if (all.some((d) => String(d.doc_id) === String(entry.doc_id))) return;
    const next = [...all, { ...entry, tries: 0 }];
    x.stale_docs = [...next.filter((d) => !d.never_live), ...next.filter((d) => d.never_live).slice(-10)];
  });
  // Whether Sign's answers come from the workspace's own team, so a "not
  // found" can be trusted: Sign shows the agreement's template or the room
  // owner's default one; with neither known, any template. Each answer is
  // kept 5 minutes. When Sign can see neither, the team is told once.
  const seenTpl = new Map();
  // true, false (Sign says not found), or null when Sign didn't answer.
  async function templateVisible(id) {
    const c = seenTpl.get(id);
    if (c && Date.now() - c.at < 300_000) return c.ok;
    let ok;
    try { ok = (await sign('GET', `/api/v2/template/${encodeURIComponent(id)}`, { ok: [404] })).status !== 404; } catch { return null; }
    seenTpl.set(id, { at: Date.now(), ok });
    return ok;
  }
  let listSeen = { at: 0, ok: false };
  async function anyTemplate() {
    if (Date.now() - listSeen.at < 300_000) return listSeen.ok;
    let ok = false;
    try {
      const { body } = await sign('GET', '/api/v2/template', { query: { page: 1, perPage: 1 } });
      ok = (Array.isArray(body) ? body : body.data || body.templates || []).length > 0;
    } catch { ok = false; }
    listSeen = { at: Date.now(), ok };
    return ok;
  }
  async function signKnowsUs(r, tpl) {
    const ids = [...new Set([tpl, r ? defaultTemplate(r) : ''].map((x) => String(x || '').replace(/\D/g, '')).filter(Boolean))];
    if (!ids.length) return anyTemplate();
    let unknown = false;
    for (const id of ids) {
      const seen = await templateVisible(id);
      if (seen) {
        if (r && store.get(r.id) && store.get(r.id).sign_blind_at) store.edit(r.id, (x) => { delete x.sign_blind_at; });
        return true;
      }
      if (seen === null) unknown = true;
    }
    if (!unknown && r && store.get(r.id) && !store.get(r.id).sign_blind_at) {
      store.edit(r.id, (x) => { x.sign_blind_at = store.now(); });
      await tell(store.get(r.id), 'Sign can\'t see this room\'s agreement template, so Deal rooms can\'t tell whether its agreements still exist. Check the Sign API token, and that the template wasn\'t deleted.');
    }
    return false;
  }
  // A signed agreement that Sign kept as deleted.
  const raceText = (id) => `Agreement ${id} was signed while Deal rooms was deleting it. The room has the signed copy; Sign lists it as deleted.`;
  const api = {
    // Runs `fn` after the room's earlier accept, clear and stale checks.
    // Nothing run here may call inTurn, accept or clear again.
    inTurn(roomId, fn) {
      const prev = queues.get(roomId) || Promise.resolve();
      const run = prev.catch(() => {}).then(fn);
      const tail = run.catch(() => {});
      queues.set(roomId, tail);
      tail.then(() => { if (queues.get(roomId) === tail) queues.delete(roomId); });
      return run;
    },

    // Starts accepting: the quote, the agreement to sign (from a Sign
    // template), and the link to sign it.
    accept(r, person, v, choice) {
      return api.inTurn(r.id, () => api.acceptNow(store.get(r.id) || r, person, v, choice));
    },

    // Clears the room's acceptance that isn't signed: its agreement is
    // deleted in Sign and its quote archived.
    clear(r) {
      return api.inTurn(r.id, async () => {
        const user = (m) => Object.assign(new Error(m), { user: true });
        if (await api.signedMeanwhile(store.get(r.id) || r)) throw user('It was signed meanwhile, so it stays signed.');
        const cur = (store.get(r.id) || r).deal;
        if (!cur) return;
        if (cur.status === 'signed') throw user('A signed agreement stays signed.');
        if (cur.doc_id) {
          const was = await api.drop(cur.doc_id, { signer: cur.email, tpl: cur.template, room: store.get(r.id) });
          if (was === 'unknown') throw user('Sign didn\'t answer, so nothing was cleared. Try again in a moment.');
          if (was === 'signed' || was === 'signed-deleted') {
            if (was === 'signed-deleted') await tell(store.get(r.id), raceText(cur.doc_id));
            await api.finish(r.id, cur.doc_id);
            throw user('It has been signed, so it stays.');
          }
        }
        if ((store.get(r.id).deal || {}).status === 'signed') throw user('It has been signed, so it stays.');
        if (!cur.gone) await api.dropQuote(cur.quote, r.id);
        store.edit(r.id, (x) => { if (x.deal && x.deal.status !== 'signed' && String(x.deal.doc_id) === String(cur.doc_id)) delete x.deal; });
      });
    },

    // Deletes an agreement in Sign that's no longer the room's, unless
    // someone signed it meanwhile. `signer`: the customer's email; `tpl`:
    // its Sign template; `room`: the room it belongs to. Answers:
    // 'dropped' (also when Sign no longer has it and can see the room's
    // template), 'signed' (kept: signed, or signed by `signer` and waiting
    // for a countersignature; never a rejected one), 'signed-deleted' (signed
    // while it was being deleted: Sign keeps it, listed as deleted), or
    // 'unknown' when Sign didn't answer.
    async drop(docId, { signer = '', tpl = '', room = null } = {}) {
      if (!docId) return 'dropped';
      const isSigned = (d) => {
        const rejected = d.status === 'REJECTED' || (d.recipients || []).some((x) => x.signingStatus === 'REJECTED');
        return !rejected && (d.status === 'COMPLETED' || hasSigned(d, signer));
      };
      let got;
      try { got = await sign('GET', `/api/v2/document/${docId}`, { ok: [404] }); } catch (e) { log(`drop agreement ${docId}: ${e.message}`); return 'unknown'; }
      if (got.status === 404) return await signKnowsUs(room, tpl) ? 'dropped' : 'unknown';
      if (got.body && isSigned(got.body)) { log(`agreement ${docId} was signed: kept in Sign`); return 'signed'; }
      let del;
      try { del = await sign('POST', '/api/v2/document/delete', { json: { documentId: Number(docId) }, ok: [404] }); } catch (e) { log(`drop agreement ${docId}: ${e.message}`); return 'unknown'; }
      if (del.status === 404) return await signKnowsUs(room, tpl) ? 'dropped' : 'unknown';
      // Sign keeps a signed agreement when asked to delete it: one signed in
      // the meantime still shows here.
      let after;
      try { after = await sign('GET', `/api/v2/document/${docId}`, { ok: [404] }); } catch (e) { log(`drop agreement ${docId}: ${e.message}`); return 'unknown'; }
      if (after.status !== 404 && after.body && isSigned(after.body)) { log(`agreement ${docId} was signed while it was deleted`); return 'signed-deleted'; }
      return 'dropped';
    },

    // Archives a quote in Invoices that's no longer the room's, and removes
    // its PDF from the room.
    async dropQuote(quote, roomId) {
      if (!quote || !quote.id || !inv) return;
      if (roomId && quote.number) fs.rmSync(store.dealPath(roomId, `quote-${quote.number}.pdf`), { force: true });
      try { await inv('POST', '/api/v1/quotes/bulk', { json: { action: 'archive', ids: [quote.id] } }); } catch (e) { log(`archive quote ${quote.number}: ${e.message}`); }
    },

    // An agreement left in Sign while Sign wasn't answering, checked again:
    // deleted if it wasn't signed. If it was signed it becomes the room's
    // deal, unless another agreement is signed already; then the team is told.
    // After 30 checks without an answer it's checked every 15 minutes (`now`
    // checks it anyway), and the team is told at the 30th and once a day.
    settleStale(roomId, docId, { now = false } = {}) {
      return api.inTurn(roomId, async () => {
        const same = (a, b) => String(a) === String(b);
        const r = store.get(roomId);
        const e = r && (r.stale_docs || []).find((d) => same(d.doc_id, docId));
        if (!e) return;
        if (!now && e.next_at && nowMs() < Date.parse(e.next_at)) return;
        const done = () => store.edit(roomId, (x) => { x.stale_docs = (x.stale_docs || []).filter((d) => !same(d.doc_id, docId)); });
        // Another check without an answer.
        const wait = async (text) => {
          const tries = (e.tries || 0) + 1;
          const due = tries === 30 || (tries > 30 && nowMs() - Date.parse(e.told_at || 0) >= 86_400_000);
          store.edit(roomId, (x) => {
            const d = (x.stale_docs || []).find((y) => same(y.doc_id, docId));
            if (!d) return;
            d.tries = tries;
            if (tries >= 30) d.next_at = new Date(nowMs() + 15 * 60_000).toISOString();
            if (due) d.told_at = store.now();
          });
          if (due) await tell(r, text);
        };
        const was = await api.drop(e.doc_id, { signer: e.email, tpl: e.template, room: r });
        if (was === 'signed-deleted') await tell(r, raceText(e.doc_id));
        if (was === 'unknown') {
          await wait(`Sign still hasn't answered about agreement ${e.doc_id}, so it may still be open to sign. Rooms keeps checking.`);
          return;
        }
        if (was === 'dropped') { await api.dropQuote(e.quote, roomId); done(); return; }
        // Signed: it stands, if it was a real acceptance and nothing else is signed.
        const d = store.get(roomId).deal;
        const full = e.status === 'signing' && e.option_name && !e.never_live;
        if (!full || (d && d.status === 'signed')) {
          done();
          await tell(r, `An earlier agreement (Sign document ${e.doc_id}${e.by ? `, ${e.by}` : ''}) was signed${d && d.status === 'signed' ? `, and agreement ${d.doc_id} is signed too` : ''}. Check which one stands with the customer.`);
          return;
        }
        if (d && d.status === 'signing' && d.doc_id) {
          const wasB = await api.drop(d.doc_id, { signer: d.email, tpl: d.template, room: store.get(roomId) });
          if (wasB === 'signed-deleted') await tell(r, raceText(d.doc_id));
          if (wasB === 'unknown') {
            await wait(`An earlier agreement (Sign document ${e.doc_id}${e.by ? `, ${e.by}` : ''}) was signed, but Sign still hasn't deleted the newer agreement ${d.doc_id}, so the room still shows that one. Rooms keeps trying.`);
            return;
          }
          if (wasB === 'signed' || wasB === 'signed-deleted') {
            done();
            await api.finish(roomId, d.doc_id);
            await tell(r, `Two agreements were signed: ${e.doc_id} (earlier) and ${d.doc_id}. Check which one stands with the customer.`);
            return;
          }
          await api.dropQuote(d.quote, roomId);
        }
        if (d && d.status === 'declined' && !d.gone) await api.dropQuote(d.quote, roomId);
        const { tries, next_at: _n, told_at: _t, ...earlier } = e;
        let put = false;
        store.edit(roomId, (x) => {
          x.stale_docs = (x.stale_docs || []).filter((y) => !same(y.doc_id, docId));
          const now = x.deal;
          const unchanged = d ? (now && same(now.doc_id, d.doc_id) && now.status !== 'signed') : !now;
          if (!unchanged) return;
          x.deal = earlier;
          put = true;
        });
        if (put) await api.finish(roomId, e.doc_id);
        else await tell(r, `An earlier agreement (Sign document ${e.doc_id}${e.by ? `, ${e.by}` : ''}) was signed while the room's acceptance changed. Check which one stands with the customer.`);
      });
    },

    // Before an acceptance is replaced or cleared: Sign is asked whether it
    // was signed meanwhile; if so it's finished now and true comes back.
    async signedMeanwhile(r) {
      if (!r.deal || r.deal.status !== 'signing' || !r.deal.doc_id) return !!(r.deal && r.deal.status === 'signed');
      const after = await api.checkNow(r, { quiet: true });
      return !!(after && after.status === 'signed');
    },

    async acceptNow(r, person, v, { block, option, addons = [], quantity, name, email, title }) {
      const p = findOptions(v.page, String(block || ''));
      if (!p) throw Object.assign(new Error('There are no options to accept here.'), { user: true });
      const o = (p.options || [])[Number(option)];
      if (!o) throw Object.assign(new Error('Choose one of the options.'), { user: true });
      if (!templateFor(r, p)) throw Object.assign(new Error('This room isn\'t ready for signing yet. Message us and we\'ll send the agreement.'), { user: true });
      if (r.deal && r.deal.status === 'signing' && await api.signedMeanwhile(r)) throw Object.assign(new Error('This has already been accepted and signed.'), { user: true });
      r = store.get(r.id) || r;
      if (r.deal && r.deal.status === 'signing' && r.deal.person && r.deal.person !== person.id) throw Object.assign(new Error(`${r.deal.by} has started signing. Ask them to finish, or message us to change it.`), { user: true });
      const adds = [...new Set((Array.isArray(addons) ? addons : []).map(Number))].filter((i) => (p.addons || [])[i]).sort((a, b) => a - b);
      const signer = { name: clip(name || person.name, 100), email: clip(email || person.email, 200).toLowerCase(), title: clip(title, 100) };
      if (!signer.name) throw Object.assign(new Error('Add your name.'), { user: true });
      if (!EMAIL.test(signer.email)) throw Object.assign(new Error('Add your work email.'), { user: true });
      if (r.deal && r.deal.status === 'signed') throw Object.assign(new Error('This has already been accepted.'), { user: true });
      // The customer's quantity counts only where the block lets them change it.
      const price = priceOf(p, Number(option), adds, p.quantity_editable ? quantity : undefined);
      const qty = perUnit(p) ? price.qty : undefined;
      const label = optionLabel(p, o, price.qty);
      if (r.deal && r.deal.status === 'signing' && r.deal.option === Number(option) && JSON.stringify(r.deal.addons) === JSON.stringify(adds) && r.deal.quantity === qty && r.deal.signing_url) return r.deal;

      const cur = p.currency || '';
      const total = price.total;
      const unitText = (l) => (l.main && qty !== undefined ? `${qty.toLocaleString('en-US')} ${String(p.unit_label).trim()}${price.groups !== qty ? ` (${price.groups} × ${Math.max(1, p.unit_group || 1)})` : ''}` : '');
      const lines = price.lines.map((l) => ({ ...l, name: l.main ? label : String(l.name).charAt(0).toUpperCase() + String(l.name).slice(1), note: [unitText(l), l.once ? 'One-time' : '', l.discount && l.until ? `Accept by ${day(l.until)}` : '', l.per ? `Per ${l.per}` : '', l.about].filter(Boolean).join('. ') }));
      const company = r.company || 'Customer';

      const code = String(cur).trim().toUpperCase();
      const ids = code ? await currencyIds() : {};
      const want = ids[code] || '';
      // With payment on: the room's client and its group's taxes, read now.
      const payId = paymentFor(r);
      let c;
      let rates = [];
      if (payId) {
        c = (await inv('GET', `/api/v1/clients/${encodeURIComponent(payId)}`)).body.data;
        const t = await groupTaxes(inv, c);
        if (!t.tax_set) {
          tell(r, `${c.name || r.company || r.title} isn't in a tax group in Invoices any more, so ${signer.name} couldn't accept. In Invoices, put the customer in a group with its Default Tax Rate set (on with no rate for no tax).`, 'Put the customer in a tax group').catch(() => {});
          throw Object.assign(new Error('This room isn\'t ready for payment yet. Message us and we\'ll sort it out.'), { user: true });
        }
        rates = t.taxes;
      } else c = await client(company, signer, want);
      const taxes = taxOf(price.lines, rates);
      const grand = withTax(total, taxes);
      const taxFields = Object.fromEntries(rates.slice(0, 3).flatMap((t, i) => [[`tax_name${i + 1}`, t.name], [`tax_rate${i + 1}`, t.rate]]));
      // An existing client in another currency is left as it is; the team is told.
      const has = String((c.settings && c.settings.currency_id) || '');
      const codeOf = (id) => Object.keys(ids).find((k) => ids[k] === id) || `currency ${id}`;
      const q = (await inv('POST', '/api/v1/quotes', { json: {
        client_id: c.id,
        line_items: lines.map((l) => ({ product_key: clip(l.name, 190), notes: clip(l.note, 500), cost: l.unit_price, quantity: l.count, ...taxFields })),
        public_notes: `Accepted in the deal room "${r.title}" by ${signer.name}.`,
        ...(p.terms ? { terms: String(p.terms).slice(0, 4000) } : {}),
      } })).body.data;
      // A quote made without a number is marked sent, which gives it one.
      if (!q.number) {
        try {
          await inv('POST', '/api/v1/quotes/bulk', { json: { action: 'mark_sent', ids: [q.id] } });
          q.number = String(((await inv('GET', `/api/v1/quotes/${q.id}`)).body.data || {}).number || '');
        } catch (e) { log(`room ${r.id}: quote number: ${e.message}`); }
      }
      try {
        const pdf = (await inv('GET', `/api/v1/quotes/${q.id}/download`, { binary: true, timeout: 120000 })).body;
        if (pdf.slice(0, 5).toString() === '%PDF-') writeFileSafe(store.dealPath(r.id, `quote-${q.number}.pdf`), pdf);
      } catch (e) { log(`room ${r.id}: quote PDF: ${e.message}`); }

      const docTitle = clip(`Agreement: ${company}, ${label}`, 250);
      // The block's Sign template, else the owner's default: the customer
      // takes its first signer's place.
      const tpl = templateFor(r, p);
      let docId = null;
      let signingUrl;
      let counter;
      try {
        const values = { company, option: label, addons: adds.map((i) => p.addons[i].name).join(', ') || 'None', total: `${moneyText(grand, cur)}${taxes.length ? ' including tax' : ''}`, quote: String(q.number), date: day(new Date().toISOString()), name: signer.name, title: signer.title, email: signer.email };
        const t = (await sign('GET', `/api/v2/template/${encodeURIComponent(tpl)}`)).body;
        const slots = (t.recipients || []).slice().sort((a, b) => (a.signingOrder || 0) - (b.signingOrder || 0));
        const slot = slots.find((x) => x.role === 'SIGNER') || slots[0];
        if (!slot) throw new Error(`Sign template ${tpl} has no signer`);
        const prefill = (t.fields || []).filter((f) => f.recipientId === slot.id && (f.type === 'TEXT' || f.type === 'NUMBER'))
          .map((f) => ({ f, what: LABELS[key(f.fieldMeta && (f.fieldMeta.label || f.fieldMeta.placeholder))] }))
          .filter((x) => x.what && values[x.what])
          .map(({ f, what }) => ({ id: f.id, type: f.type === 'NUMBER' ? 'number' : 'text', value: what === 'total' && f.type === 'NUMBER' ? String(grand) : values[what] }));
        const used = (await sign('POST', '/api/v2/template/use', { json: { templateId: Number(tpl), recipients: slots.map((x) => (x.id === slot.id ? { id: x.id, email: signer.email, name: signer.name } : { id: x.id, email: x.email, name: x.name })), prefillFields: prefill, distributeDocument: false } })).body;
        docId = used.id || used.documentId;
        await sign('POST', '/api/v2/document/distribute', { json: { documentId: docId, meta: { distributionMethod: 'NONE', subject: docTitle, message: `Your agreement with ${seller}.`, redirectUrl: roomUrl(r, person) } } });
        const doc = (await sign('GET', `/api/v2/document/${docId}`)).body;
        const rec = (doc.recipients || []).find((x) => String(x.email).toLowerCase() === signer.email) || (doc.recipients || [])[0];
        signingUrl = `https://${signHost}/sign/${rec.token}`;
        // Anyone else the template asks to sign (say, the seller countersigning)
        // gets their link in the team channel, since no email is sent.
        counter = (doc.recipients || []).filter((x) => x.id !== rec.id && x.role !== 'CC' && x.role !== 'VIEWER').map((x) => ({ name: x.name || x.email, url: `https://${signHost}/sign/${x.token}` }));
      } catch (e) {
        // Nothing to sign: the quote (and any agreement) made for it go.
        if (docId && await api.drop(docId, { tpl, room: r }) === 'unknown') addStale(r.id, { doc_id: docId, template: tpl, never_live: true });
        await api.dropQuote(q, r.id);
        throw e;
      }

      const deal = {
        status: 'signing', block: p.id, option: Number(option), addons: adds, ...(qty !== undefined ? { quantity: qty } : {}), option_name: label, addon_names: adds.map((i) => p.addons[i].name),
        total, ...(taxes.length ? { taxes, grand } : {}), ...(payId ? { payment: { client_id: String(c.id), taxes: rates } } : {}), currency: cur, by: signer.name, email: signer.email, title: signer.title, person: person.id,
        started_at: store.now(), quote: { id: q.id, number: q.number }, doc_id: docId, template: tpl, signing_url: signingUrl,
      };
      let old = null;
      let lost = false;
      store.edit(r.id, (x) => {
        if (x.deal && x.deal.status === 'signed') { lost = true; return; }
        old = x.deal || null;
        x.deal = deal;
      });
      if (lost) {
        if (await api.drop(docId, { tpl, room: r }) === 'unknown') addStale(r.id, { doc_id: docId, template: tpl, never_live: true });
        await api.dropQuote(q, r.id);
        throw Object.assign(new Error('This has already been accepted.'), { user: true });
      }
      if (old && old.status === 'declined' && !old.gone) await api.dropQuote(old.quote, r.id);
      if (old && old.status === 'signing' && old.doc_id && old.doc_id !== docId) {
        const was = await api.drop(old.doc_id, { signer: old.email, tpl: old.template, room: r });
        if (was === 'dropped') await api.dropQuote(old.quote, r.id);
        if (was === 'signed' || was === 'signed-deleted') {
          // The earlier agreement was signed meanwhile: it stands, this one goes.
          store.edit(r.id, (x) => { x.deal = old; });
          if (was === 'signed-deleted') await tell(store.get(r.id), raceText(old.doc_id));
          if (await api.drop(docId, { tpl, room: r }) === 'unknown') addStale(r.id, { doc_id: docId, template: tpl, never_live: true });
          await api.dropQuote(q, r.id);
          await api.finish(r.id, old.doc_id);
          throw Object.assign(new Error('This has already been accepted and signed.'), { user: true });
        }
        if (was === 'unknown') addStale(r.id, old);
      }
      store.appendLog(r.id, 'deal', { event: 'accepting', person: person.id, total, option: label });
      const summary = `${label}${adds.length ? ` + ${deal.addon_names.join(', ')}` : ''}: ${moneyText(taxes.length ? grand : total, cur)}${taxes.length ? ' including tax' : ''}`;
      if (crm && r.crm_opportunity_id) crm.note({ opportunity: r.crm_opportunity_id, person: person.crm_person_id }, `${signer.name} is accepting`, msg.acceptingNote(signer.name, summary, r.title, manageUrl(r), q.number)).catch((e) => log(`deal note: ${e.message}`));
      if (chat && teamChat(r)) chat.post(r, msg.acceptingPost(signer.name, summary, counter), { team: true }).catch(() => {});
      if (want && has && has !== want) {
        const text = `${company} is set to ${codeOf(has)} in Invoices, but this room's prices are in ${code}, so quote ${q.number} is in ${codeOf(has)}. Change the customer's currency in Invoices, or the room's, before invoicing.`;
        log(`room ${r.id}: ${text}`);
        tell(store.get(r.id) || r, text, 'Check the customer\'s currency in Invoices').catch(() => {});
      }
      return deal;
    },

    // One room checked now, whatever a sweep is doing: its agreements left in
    // Sign, its deal, and a signed copy that didn't download.
    async checkRoom(r0) {
      for (const e of (store.get(r0.id) || r0).stale_docs || []) await api.settleStale(r0.id, e.doc_id, { now: true });
      const r = store.get(r0.id) || r0;
      if (r.deal && r.deal.status === 'signing') await api.check(r);
      else if (r.deal && r.deal.status === 'signed' && r.deal.doc_id && !isPdf(store.dealPath(r.id, 'signed.pdf'))) await api.signedCopy(r);
      return (store.get(r.id) || r).deal || null;
    },

    // For the "hasn't signed" reminder: the room's deal is still agreement
    // `docId`, waiting, and the customer hasn't signed it.
    stillWaiting(r, docId) {
      return !!(r.deal && r.deal.status === 'signing' && !r.deal.customer_signed_at && String(r.deal.doc_id) === String(docId));
    },

    // Whether the "hasn't signed" reminder for timer data `t` is due: the same
    // agreement still waiting, or, for timers saved without `doc`, a signing
    // older than `afterMs`.
    reminderDue(r, t, afterMs) {
      return t && t.doc ? api.stillWaiting(r, t.doc) : !!api.stalled(r, afterMs);
    },

    // An earlier acceptance still being checked in Sign (it stands if signed).
    earlierPending(r) {
      return (r.stale_docs || []).some((e) => e.status === 'signing' && e.option_name && !e.never_live);
    },

    // A signing that started more than `afterMs` ago and isn't finished.
    stalled(r, afterMs) {
      return r.deal && r.deal.status === 'signing' && !r.deal.customer_signed_at && Date.now() - Date.parse(r.deal.started_at) > afterMs;
    },

    // Checks one room that's waiting for a signature; its deal afterwards.
    // One check per room at a time; a second caller gets the first's result.
    check(r) {
      if (checking.has(r.id)) return checking.get(r.id);
      const p = api.checkNow(r).finally(() => checking.delete(r.id));
      checking.set(r.id, p);
      return p;
    },
    // `quiet`: for a clear or a new acceptance, the team isn't told the
    // customer can accept again.
    async checkNow(r0, { quiet = false } = {}) {
      const r = store.get(r0.id) || r0;
      if (!r.deal || r.deal.status !== 'signing' || !r.deal.doc_id) return r.deal || null;
      const docId = r.deal.doc_id;
      let got;
      try { got = await sign('GET', `/api/v2/document/${docId}`, { ok: [404] }); } catch (e) { log(`deal check ${r.id}: ${e.message}`); return r.deal; }
      if (got.status === 404) {
        if (!await signKnowsUs(r, r.deal.template)) return r.deal;
        // Gone from Sign: the acceptance ends and the customer can accept again.
        let gone = null;
        store.edit(r.id, (x) => {
          if (!x.deal || x.deal.status !== 'signing' || String(x.deal.doc_id) !== String(docId)) return;
          gone = x.deal;
          x.deal = { ...x.deal, status: 'declined', declined_at: store.now(), gone: true };
        });
        if (gone) {
          await api.dropQuote(gone.quote, r.id);
          await tell(store.get(r.id), `Agreement ${docId} is no longer in Sign, so ${gone.by || 'the customer'}'s acceptance has ended.${quiet ? '' : ' They can accept again from the room.'}`);
        }
        return store.get(r.id).deal;
      }
      const d = got.body;
      if (d.status === 'COMPLETED') return api.signed(r, docId).catch((e) => { log(`after signing ${r.id}: ${e.message}`); return r.deal; });
      if (d.status === 'REJECTED' || (d.recipients || []).some((x) => x.signingStatus === 'REJECTED')) { await api.declined(r, r.deal.doc_id).catch((e) => log(`after declining ${r.id}: ${e.message}`)); return store.get(r.id).deal; }
      if (r.deal.email && hasSigned(d, r.deal.email) && !r.deal.customer_signed_at) {
        let first = false;
        // countersign: whether anyone else still has to sign.
        const others = (d.recipients || []).some((x) => x.role !== 'CC' && x.role !== 'VIEWER' && x.signingStatus !== 'SIGNED');
        store.edit(r.id, (x) => { if (x.deal && String(x.deal.doc_id) === String(docId) && x.deal.status === 'signing' && !x.deal.customer_signed_at) { x.deal.customer_signed_at = store.now(); x.deal.countersign = others; first = true; } });
        if (first) await countersignDue(store.get(r.id), d).catch((e) => log(`countersign notice ${r.id}: ${e.message}`));
      }
      return store.get(r.id).deal;
    },
    // Sign's answer for one agreement, after it has been kept as signed: the
    // signing is finished once Sign says it's complete.
    async finish(roomId, docId) {
      const r = store.get(roomId);
      if (!r || !r.deal || String(r.deal.doc_id) !== String(docId)) return;
      await api.checkNow(r);
    },

    // Checks unsigned deals, and fetches signed copies that didn't download;
    // skipped while the last sweep is still going.
    async sweep() {
      if (sweeping) return;
      sweeping = true;
      try {
        for (const r of store.list()) {
          for (const old of r.stale_docs || []) await api.settleStale(r.id, old.doc_id);
          const cur = store.get(r.id) || r;
          if (cur.deal && cur.deal.status === 'signing') await api.check(cur);
          else if (cur.deal && cur.deal.status === 'signed' && cur.deal.doc_id && !isPdf(store.dealPath(cur.id, 'signed.pdf')) && (!cur.deal.copy_at || nowMs() >= Date.parse(cur.deal.copy_at))) await api.signedCopy(cur);
        }
      } finally { sweeping = false; }
    },

    // Downloads the signed copy from Sign into the room; false when it can't.
    // After 20 failed tries it's tried hourly (`copy_at`), and the team is
    // told once. One download per room at a time.
    // `timeout`: how long Sign may take, in ms.
    signedCopy(r, { timeout = 120000 } = {}) {
      if (copying.has(r.id)) return copying.get(r.id);
      const p = api.signedCopyNow(r, timeout).finally(() => copying.delete(r.id));
      copying.set(r.id, p);
      return p;
    },
    async signedCopyNow(r, timeout = 120000) {
      try {
        const pdf = (await sign('GET', `/api/v2/document/${r.deal.doc_id}/download`, { query: { version: 'signed' }, binary: true, timeout })).body;
        if (pdf.slice(0, 5).toString() === '%PDF-') {
          writeFileSafe(store.dealPath(r.id, 'signed.pdf'), pdf);
          store.edit(r.id, (x) => { if (x.deal) { delete x.deal.copy_at; } });
          return true;
        }
      } catch (e) { log(`room ${r.id}: signed copy: ${e.message}`); }
      let tell20 = false;
      store.edit(r.id, (x) => {
        if (!x.deal) return;
        x.deal.copy_tries = (x.deal.copy_tries || 0) + 1;
        if (x.deal.copy_tries >= 20) x.deal.copy_at = new Date(nowMs() + 3600_000).toISOString();
        if (x.deal.copy_tries >= 20 && !x.deal.copy_told) { x.deal.copy_told = true; tell20 = true; }
      });
      if (tell20) await tell(store.get(r.id), `The signed copy of agreement ${r.deal.doc_id} couldn't be downloaded from Sign after 20 tries. The customer's link to it shows "being prepared" until it can; Deal rooms tries again every hour. The signed agreement itself is in Sign.`);
      return false;
    },

    // `docId`: the agreement Sign says is signed; nothing happens if the
    // room's deal has moved on to another one.
    async signed(r0, docId = null) {
      const r = store.get(r0.id) || r0;
      const deal = r.deal;
      if (!deal || deal.status === 'signed') return deal;
      if (docId && String(deal.doc_id) !== String(docId)) return deal;
      // Marked signed first, so nothing after this runs twice.
      store.edit(r.id, (x) => { x.deal = { ...x.deal, status: 'signed', signed_at: store.now() }; });
      await api.signedCopy(store.get(r.id));
      try { await inv('POST', '/api/v1/quotes/bulk', { json: { action: 'approve', ids: [deal.quote.id] } }); } catch (e) { log(`room ${r.id}: approve quote: ${e.message}`); }
      // A quote still without a number has one once approved: it is read back.
      if (!deal.quote.number) {
        try {
          const number = String(((await inv('GET', `/api/v1/quotes/${deal.quote.id}`)).body.data || {}).number || '');
          if (number) {
            deal.quote = { ...deal.quote, number };
            store.edit(r.id, (x) => { x.deal = { ...x.deal, quote: { ...x.deal.quote, number } }; });
          }
        } catch (e) { log(`room ${r.id}: quote number: ${e.message}`); }
      }
      store.appendLog(r.id, 'deal', { event: 'signed', person: deal.person, total: deal.total });
      const made = deal.payment && invoice ? await invoice(r.id).catch((e) => { log(`room ${r.id}: invoice: ${e.message}`); return null; }) : null;
      if (onSigned) Promise.resolve().then(() => onSigned(r)).catch((e) => log(`after signing: ${e.message}`));
      log(`room ${r.id}: signed by ${deal.email}`);
      const summary = `${deal.option_name}${deal.addon_names.length ? ` + ${deal.addon_names.join(', ')}` : ''}: ${moneyText(deal.grand || deal.total, deal.currency)}${deal.grand ? ' including tax' : ''}`;
      if (crm && r.crm_opportunity_id) {
        const moved = await crm.onSign(r.crm_opportunity_id).catch(() => null);
        await crm.note({ opportunity: r.crm_opportunity_id }, `Signed by ${deal.by}`, msg.signedNote(deal.by, deal.title, r.title, manageUrl(r), summary, deal.quote.number, moved)).catch((e) => log(`deal note: ${e.message}`));
      }
      if (mail) {
        const p = r.people.find((x) => x.id === deal.person);
        const room = p ? personUrl(p, r) : '';
        const btn = (href, label) => `<p><a href="${href}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#18181b;color:#fff;text-decoration:none;font-weight:600">${label}</a></p>`;
        const wrapHtml = (inner) => `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:15px;line-height:1.5;color:#18181b;max-width:560px">${inner}</div>`;
        const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        if (room) {
          // The signed agreement attached when Sign gave the copy, else a link
          // to it; with an invoice, a button to pay it.
          const copy = store.dealPath(r.id, 'signed.pdf');
          const attached = isPdf(copy);
          const pay = made ? `${room}?tab=payment` : '';
          const owing = made ? moneyText(made.amount, deal.currency) : '';
          mail.send({ to: { name: deal.by, email: deal.email }, fromName: seller, subject: made ? `Your signed agreement with ${seller}, and invoice ${made.number}` : `Your signed agreement with ${seller}`,
            attachments: attached ? [{ filename: `Agreement with ${seller}.pdf`, type: 'application/pdf', content: fs.readFileSync(copy) }] : [],
            text: `Thank you, ${deal.by.split(' ')[0]}. Your agreement is signed: ${summary}.\n\n${attached ? 'Your signed agreement is attached.' : `Download your signed copy: ${room}/deal/signed.pdf`}\n${made ? `\nYour invoice ${made.number} for ${owing} is ready. Pay it in your room: ${pay}\n` : ''}\nYour room: ${room}`,
            html: wrapHtml(`<p>Thank you, ${esc(deal.by.split(' ')[0])}. Your agreement is signed: <strong>${esc(summary)}</strong>.</p>${made ? `<p>Your invoice ${esc(made.number)} for ${esc(owing)} is ready.</p>${btn(esc(pay), `Pay invoice ${esc(made.number)}`)}` : ''}${attached ? '<p>Your signed agreement is attached.</p>' : (made ? `<p><a href="${room}/deal/signed.pdf">Download your signed copy</a></p>` : btn(`${room}/deal/signed.pdf`, 'Download your signed copy'))}<p style="font-size:13px;color:#71717a">It's all in <a href="${room}">your room</a> too.</p>`) }).catch((e) => log(`signed email: ${e.message}`));
        }
        mail.send({ to: { name: r.owner.name, email: r.owner.email }, subject: `Signed: ${r.company || r.title}, ${summary}`,
          text: `${deal.by}${deal.title ? ` (${deal.title})` : ''} signed ${r.title}: ${summary}. Quote ${deal.quote.number} is approved in Invoices.${made ? ` Invoice ${made.number} is made, and the customer can pay it from the room.` : ''}\n\nThe room: ${manageUrl(r)}`,
          html: wrapHtml(`<p><strong>${esc(deal.by)}</strong>${deal.title ? ` (${esc(deal.title)})` : ''} signed <strong>${esc(r.title)}</strong>: ${esc(summary)}.</p><p>Quote ${esc(deal.quote.number)} is approved in Invoices.${made ? ` Invoice ${esc(made.number)} is made, and the customer can pay it from the room.` : ''}</p>${btn(manageUrl(r), 'Open the room')}`) }).catch((e) => log(`signed email: ${e.message}`));
      }
      if (chat && teamChat(r)) {
        chat.post(r, msg.signedPost(deal.by, summary), { team: true }).catch(() => {});
        chat.say(r, msg.thanks(deal.by, made), seller).catch(() => {});
      }
      return store.get(r.id).deal;
    },

    // `docId`: the agreement Sign says was declined; nothing happens if the
    // room's deal has moved on.
    async declined(r, docId = null) {
      let deal = null;
      store.edit(r.id, (x) => {
        if (!x.deal || x.deal.status !== 'signing' || (docId && String(x.deal.doc_id) !== String(docId))) return;
        deal = x.deal;
        x.deal = { ...x.deal, status: 'declined', declined_at: store.now() };
      });
      if (!deal) return;
      store.appendLog(r.id, 'deal', { event: 'declined', person: deal.person });
      if (crm && r.crm_opportunity_id) crm.note({ opportunity: r.crm_opportunity_id }, `${deal.by} declined to sign`, msg.declinedNote(deal.by, r.title, manageUrl(r))).catch(() => {});
      if (chat && r.chat) chat.post(r, msg.declinedPost(deal.by), { team: true }).catch(() => {});
    },

    // The workspace's Sign templates, for the block's "Form they sign".
    async templates() {
      const { body } = await sign('GET', '/api/v2/template', { query: { page: 1, perPage: 100 } });
      const list = Array.isArray(body) ? body : body.data || body.templates || [];
      return list.map((t) => ({ id: String(t.id), title: t.title }));
    },

    // The deal as the customer's page shows it.
    forPage(r, tok) {
      const d = r.deal;
      if (!d || d.status === 'declined') return null;
      return { status: d.status, option: d.option, addons: d.addons, by: d.by, signed_at: d.signed_at, signing_url: d.status === 'signing' && !d.customer_signed_at ? d.signing_url : '', countersigning: d.status === 'signing' && !!d.customer_signed_at && d.countersign !== false, finishing: d.status === 'signing' && !!d.customer_signed_at && d.countersign === false, signed_url: d.status === 'signed' && isPdf(store.dealPath(r.id, 'signed.pdf')) ? `/r/${tok}/deal/signed.pdf` : '', invoice: d.status === 'signed' && d.invoice ? { number: d.invoice.number, paid: !!(d.pay && d.pay.state === 'paid') } : null };
    },
  };
  return api;
}
