// The rules for a room's agreement, one row per case: where the room
// starts (its deal and the agreements left in Sign to check), what happens
// (accept, clear, settle a left agreement, a check of Sign, a signed or
// declined report) and what Sign answers for each agreement. Each row says
// what the room ends with: its deal, the agreements still to check, what Sign
// deleted, which quotes were archived or approved, whether the team was told,
// and whether the customer or staff were refused.
//
// Sign's answers: pending, completed, rejected, timeout (no answer), gone
// (not found), stuck (found and pending, but deleting it gets no answer),
// countersign (the customer signed, a countersigner hasn't), sellerFirst
// (the countersigner signed, the customer hasn't), late (pending
// when checked, signed by the time it's deleted: Sign keeps it, signed).
// `templates: false`: Sign shows none of the workspace's templates.
// `see`: the template ids Sign shows by id (default the room's, 12); the
// list still shows templates unless `templates: false`.
// rejectedSigned: the customer signed and a countersigner rejected it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeStore } from '../lib/store.mjs';
import { makeDeal } from '../lib/deal.mjs';

const OWNER = { email: 'dana@acme.example', name: 'Dana Reyes' };
const SAM = { id: 'p1', name: 'Sam Lee', email: 'sam@globex.example' };
const PAGE = { root: { props: {} }, content: [{ type: 'options', props: { id: 'o', currency: 'USD', options: [{ name: 'Basic', price: 100 }, { name: 'Pro', price: 200 }], addons: [] } }] };
const NEW = 9;

const base = (doc) => ({ doc_id: doc, person: SAM.id, by: SAM.name, email: SAM.email, option: 0, addons: [], option_name: 'Basic', addon_names: [], total: 100, currency: 'USD', quote: { id: `q${doc}`, number: String(doc) }, template: '12', started_at: '2026-11-29T10:00:00.000Z' });
const signing = (doc) => ({ ...base(doc), status: 'signing' });
const signed = (doc) => ({ ...base(doc), status: 'signed', signed_at: '2026-11-29T10:05:00.000Z' });
const declined = (doc) => ({ ...base(doc), status: 'declined', declined_at: '2026-11-29T10:05:00.000Z' });
const stale = (doc) => ({ ...signing(doc), tries: 0 });
const neverLive = (doc) => ({ doc_id: doc, never_live: true, tries: 0 });
const oldFormat = (doc) => ({ doc_id: doc, quote: { id: `q${doc}`, number: String(doc) }, by: SAM.name });

const ROWS = [
  // Accept.
  { name: 'accept with no deal: a new agreement', deal: null, act: 'accept', expect: { deal: [NEW, 'signing'] } },
  { name: 'accept replacing an unsigned one: it is deleted and its quote archived', deal: signing(1), sign: { 1: 'pending' }, act: 'accept', expect: { deal: [NEW, 'signing'], deleted: [1], archived: ['q1'] } },
  { name: 'accept when the earlier one was signed meanwhile: refused, the earlier one finished', deal: signing(1), sign: { 1: 'completed' }, act: 'accept', expect: { deal: [1, 'signed'], approved: ['q1'], refused: /already been accepted and signed/ } },
  { name: 'accept replacing one Sign no longer has: counted as deleted', deal: signing(1), sign: { 1: 'gone' }, act: 'accept', expect: { deal: [NEW, 'signing'], archived: ['q1'], told: /no longer in Sign/, notTold: /accept again/ } },
  { name: 'accept when Sign shows none of our templates: refused, nothing replaced', deal: signing(1), sign: { 1: 'gone' }, templates: false, act: 'accept', expect: { deal: [1, 'signing'], archived: [`q${NEW}`], refused: /404/ , told: /can't see/ } },
  { name: 'accept replacing one Sign won\'t delete: kept to check', deal: signing(1), sign: { 1: 'stuck' }, act: 'accept', expect: { deal: [NEW, 'signing'], stale: [1] } },
  { name: 'accept replacing a declined one: its quote is archived', deal: declined(1), act: 'accept', expect: { deal: [NEW, 'signing'], archived: ['q1'] } },
  { name: 'accept when signed: refused', deal: signed(1), act: 'accept', expect: { deal: [1, 'signed'], refused: /already been accepted/ } },
  { name: 'accept when Sign fails to make the agreement: refused, its quote archived', deal: null, useFails: true, act: 'accept', expect: { deal: null, archived: [`q${NEW}`], refused: /Sign is busy/ } },
  { name: 'accept when Sign fails to send it and won\'t delete it: refused, kept to check as never seen', deal: null, distFails: true, newDoc: 'stuck', act: 'accept', expect: { deal: null, archived: [`q${NEW}`], stale: [NEW], refused: /Sign is busy/ } },

  // Clear.
  { name: 'clear with no deal: nothing', deal: null, act: 'clear', expect: { deal: null } },
  { name: 'clear an unsigned one: deleted, quote archived', deal: signing(1), sign: { 1: 'pending' }, act: 'clear', expect: { deal: null, deleted: [1], archived: ['q1'] } },
  { name: 'clear when Sign doesn\'t answer: refused, kept', deal: signing(1), sign: { 1: 'timeout' }, act: 'clear', expect: { deal: [1, 'signing'], refused: /didn't answer/ } },
  { name: 'clear when Sign won\'t delete: refused, kept', deal: signing(1), sign: { 1: 'stuck' }, act: 'clear', expect: { deal: [1, 'signing'], refused: /didn't answer/ } },
  { name: 'clear when it was signed: refused, finished', deal: signing(1), sign: { 1: 'completed' }, act: 'clear', expect: { deal: [1, 'signed'], approved: ['q1'], refused: /signed/ } },
  { name: 'clear one Sign no longer has: cleared', deal: signing(1), sign: { 1: 'gone' }, act: 'clear', expect: { deal: null, archived: ['q1'], told: /no longer in Sign/, notTold: /accept again/ } },
  { name: 'clear one "not found" by a Sign without our templates: refused, kept', deal: signing(1), sign: { 1: 'gone' }, templates: false, act: 'clear', expect: { deal: [1, 'signing'], refused: /didn't answer/ , told: /can't see/ } },
  { name: 'clear a signed one: refused', deal: signed(1), act: 'clear', expect: { deal: [1, 'signed'], refused: /stays signed/ } },
  { name: 'clear a declined one: cleared, quote archived', deal: declined(1), sign: { 1: 'rejected' }, act: 'clear', expect: { deal: null, deleted: [1], archived: ['q1'] } },

  // Settle an agreement left in Sign.
  { name: 'settle an unsigned one: deleted, quote archived', deal: signing(2), stale: [stale(1)], sign: { 1: 'pending' }, act: 'settle', expect: { deal: [2, 'signing'], deleted: [1], archived: ['q1'] } },
  { name: 'settle when Sign doesn\'t answer: kept, counted', deal: signing(2), stale: [stale(1)], sign: { 1: 'timeout' }, act: 'settle', expect: { deal: [2, 'signing'], stale: [1], tries: 1 } },
  { name: 'settle one Sign no longer has: gone, quote archived', deal: signing(2), stale: [stale(1)], sign: { 1: 'gone' }, act: 'settle', expect: { deal: [2, 'signing'], archived: ['q1'] } },
  { name: 'settle one "not found" by a Sign without our templates: kept', deal: signing(2), stale: [stale(1)], sign: { 1: 'gone' }, templates: false, act: 'settle', expect: { deal: [2, 'signing'], stale: [1], tries: 1 , told: /can't see/ } },
  { name: 'settle a signed one, room has no deal: it becomes the deal', deal: null, stale: [stale(1)], sign: { 1: 'completed' }, act: 'settle', expect: { deal: [1, 'signed'], approved: ['q1'] } },
  { name: 'settle a signed one while a newer one waits: it wins, the newer one goes', deal: signing(2), stale: [stale(1)], sign: { 1: 'completed', 2: 'pending' }, act: 'settle', expect: { deal: [1, 'signed'], deleted: [2], archived: ['q2'], approved: ['q1'] } },
  { name: 'settle a signed one while the newer one is signed too: both stand, team told', deal: signing(2), stale: [stale(1)], sign: { 1: 'completed', 2: 'completed' }, act: 'settle', expect: { deal: [2, 'signed'], approved: ['q2'], told: /Two agreements were signed/ } },
  { name: 'settle a signed one while the newer one won\'t delete: kept, counted', deal: signing(2), stale: [stale(1)], sign: { 1: 'completed', 2: 'stuck' }, act: 'settle', expect: { deal: [2, 'signing'], stale: [1], tries: 1 } },
  { name: 'settle a signed one when another is already signed: team told', deal: signed(2), stale: [stale(1)], sign: { 1: 'completed' }, act: 'settle', expect: { deal: [2, 'signed'], told: /signed too/ } },
  { name: 'settle a signed one when the newer one was declined: it becomes the deal, the declined quote archived', deal: declined(2), stale: [stale(1)], sign: { 1: 'completed' }, act: 'settle', expect: { deal: [1, 'signed'], archived: ['q2'], approved: ['q1'] } },
  { name: 'settle a signed never-seen one: team told only', deal: signing(2), stale: [neverLive(1)], sign: { 1: 'completed' }, act: 'settle', expect: { deal: [2, 'signing'], told: /was signed/ } },
  { name: 'settle a signed old-format one: team told only', deal: null, stale: [oldFormat(1)], sign: { 1: 'completed' }, act: 'settle', expect: { deal: null, told: /was signed/ } },

  // The customer signed, a countersigner hasn't yet.
  { name: 'check finds the customer signed and a countersignature to come: waiting, no reminder', deal: signing(1), sign: { 1: 'countersign' }, act: 'check', expect: { deal: [1, 'signing'], customerSigned: true } },
  { name: 'clear one the customer signed: refused, kept', deal: signing(1), sign: { 1: 'countersign' }, act: 'clear', expect: { deal: [1, 'signing'], customerSigned: true, refused: /signed/ } },
  { name: 'accept replacing one the customer signed: refused, the new one goes', deal: signing(1), sign: { 1: 'countersign' }, act: 'accept', expect: { deal: [1, 'signing'], customerSigned: true, deleted: [NEW], archived: [`q${NEW}`], refused: /already been accepted and signed/ } },
  { name: 'settle one the customer signed while a newer one waits: it wins, waiting for the countersignature', deal: signing(2), stale: [stale(1)], sign: { 1: 'countersign', 2: 'pending' }, act: 'settle', expect: { deal: [1, 'signing'], customerSigned: true, deleted: [2], archived: ['q2'] } },

  { name: 'check when the countersigner signed first: still waiting for the customer', deal: signing(1), sign: { 1: 'sellerFirst' }, act: 'check', expect: { deal: [1, 'signing'] } },
  { name: 'clear when only the countersigner signed: cleared', deal: signing(1), sign: { 1: 'sellerFirst' }, act: 'clear', expect: { deal: null, deleted: [1], archived: ['q1'] } },

  // Signed between rooms' check and its delete.
  { name: 'clear one signed during the delete: refused, finished', deal: signing(1), sign: { 1: 'late' }, act: 'clear', expect: { deal: [1, 'signed'], deleted: [1], approved: ['q1'], refused: /signed/ , told: /while Deal rooms was deleting it/ } },
  { name: 'accept replacing one signed during the delete: refused, it is finished, the new one goes', deal: signing(1), sign: { 1: 'late' }, act: 'accept', expect: { deal: [1, 'signed'], deleted: [1, NEW], archived: [`q${NEW}`], approved: ['q1'], refused: /already been accepted and signed/ , told: /while Deal rooms was deleting it/ } },
  { name: 'settle one signed during the delete, room has no deal: it becomes the deal', deal: null, stale: [stale(1)], sign: { 1: 'late' }, act: 'settle', expect: { deal: [1, 'signed'], deleted: [1], approved: ['q1'] , told: /while Deal rooms was deleting it/ } },

  // Rejected by a countersigner after the customer signed.
  { name: 'check finds the customer signed but a countersigner rejected: declined', deal: signing(1), sign: { 1: 'rejectedSigned' }, act: 'check', expect: { deal: [1, 'declined'] } },
  { name: 'clear a declined one the customer had signed: cleared', deal: declined(1), sign: { 1: 'rejectedSigned' }, act: 'clear', expect: { deal: null, deleted: [1], archived: ['q1'] } },

  // Sign shows templates, but not the room's own.
  { name: 'clear one "not found" while Sign can\'t see the room\'s template: refused, kept, team told', deal: signing(1), sign: { 1: 'gone' }, see: [], act: 'clear', expect: { deal: [1, 'signing'], refused: /didn't answer/, told: /can't see/ } },
  { name: 'settle one "not found" while Sign can\'t see the room\'s template: kept, team told', deal: signing(2), stale: [stale(1)], sign: { 1: 'gone' }, see: [], act: 'settle', expect: { deal: [2, 'signing'], stale: [1], tries: 1, told: /can't see/ } },
  { name: 'check finds it "not found" while Sign can\'t see the room\'s template: unchanged, team told', deal: signing(1), sign: { 1: 'gone' }, see: [], act: 'check', expect: { deal: [1, 'signing'], told: /can't see/ } },
  { name: 'clear one "not found" whose template was deleted, the default still there: cleared', deal: { ...signing(1), template: '13' }, sign: { 1: 'gone' }, act: 'clear', expect: { deal: null, archived: ['q1'], told: /no longer in Sign/ } },

  // Gone from Sign under a live deal.
  { name: 'check finds it gone from Sign: the acceptance ends, quote archived, team told', deal: signing(1), sign: { 1: 'gone' }, act: 'check', expect: { deal: [1, 'declined'], archived: ['q1'], told: /no longer in Sign.*accept again/s } },
  { name: 'check finds it "not found" by a Sign without our templates: unchanged', deal: signing(1), sign: { 1: 'gone' }, templates: false, act: 'check', expect: { deal: [1, 'signing'] , told: /can't see/ } },

  // Reports from Sign.
  { name: 'check finds it signed: finished', deal: signing(1), sign: { 1: 'completed' }, act: 'check', expect: { deal: [1, 'signed'], approved: ['q1'] } },
  { name: 'check finds it declined: declined', deal: signing(1), sign: { 1: 'rejected' }, act: 'check', expect: { deal: [1, 'declined'] } },
  { name: 'check when Sign doesn\'t answer: unchanged', deal: signing(1), sign: { 1: 'timeout' }, act: 'check', expect: { deal: [1, 'signing'] } },
  { name: 'a signed report for another agreement: unchanged', deal: signing(2), act: 'signed', doc: 1, expect: { deal: [2, 'signing'] } },
  { name: 'a declined report for another agreement: unchanged', deal: signing(2), act: 'declined', doc: 1, expect: { deal: [2, 'signing'] } },
  { name: 'a declined report with no deal: nothing', deal: null, act: 'declined', doc: 1, expect: { deal: null } },
];

function harness(row) {
  const store = makeStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-rules-')) });
  const r = store.create({ title: 'T', company: 'Globex', owner: OWNER, template: 'blank' }, 'a');
  store.edit(r.id, (x) => {
    x.chat = { channel_id: 'c', team_channel_id: 't' };
    x.crm_opportunity_id = 'o1';
    if (row.deal) x.deal = row.deal;
    if (row.stale) x.stale_docs = row.stale;
  });
  const answers = { ...(row.sign || {}) };
  const out = { deleted: [], archived: [], approved: [], told: [] };
  const fail = (m) => { throw new Error(m); };
  const sign = { call: async (method, p, opts = {}) => {
    const ok = (body) => ({ status: 200, body });
    if (method === 'GET' && p === '/api/v2/template') return ok(row.templates === false ? [] : [{ id: 12 }]);
    const tm = /^\/api\/v2\/template\/(\d+)$/.exec(p);
    if (method === 'GET' && tm) {
      const visible = row.templates !== false && (row.see || ['12']).includes(tm[1]);
      if (visible) return ok({ recipients: [{ id: 1, role: 'SIGNER' }], fields: [] });
      return (opts.ok || []).includes(404) ? { status: 404, body: { message: 'Template not found' } } : fail('answered 404');
    }
    if (method === 'POST' && p === '/api/v2/template/use') {
      if (row.useFails) fail('Sign is busy');
      answers[NEW] = row.newDoc || 'pending';
      return ok({ id: NEW });
    }
    if (method === 'POST' && p === '/api/v2/document/distribute') return row.distFails ? fail('Sign is busy') : ok({});
    if (method === 'POST' && p === '/api/v2/document/delete') {
      const id = opts.json.documentId;
      const a = answers[id];
      if (a === 'timeout' || a === 'stuck') fail('timeout');
      if (!a || a === 'gone') return { status: 404, body: {} };
      out.deleted.push(id);
      // Sign keeps signed and rejected agreements when deleting them.
      answers[id] = a === 'late' || a === 'completed' ? 'completed' : a === 'rejected' || a === 'rejectedSigned' ? a : 'gone';
      return ok({});
    }
    let m = /^\/api\/v2\/document\/(\d+)\/download$/.exec(p);
    if (m) return ok(Buffer.from('%PDF-1.4 x'));
    m = /^\/api\/v2\/document\/(\d+)$/.exec(p);
    if (method === 'GET' && m) {
      const a = answers[m[1]] || 'pending';
      if (a === 'timeout') fail('timeout');
      if (a === 'gone') return (opts.ok || []).includes(404) ? { status: 404, body: {} } : fail('answered 404');
      const status = { pending: 'PENDING', stuck: 'PENDING', late: 'PENDING', countersign: 'PENDING', sellerFirst: 'PENDING', completed: 'COMPLETED', rejected: 'REJECTED', rejectedSigned: 'REJECTED' }[a];
      const customer = { rejected: 'REJECTED', countersign: 'SIGNED', completed: 'SIGNED', rejectedSigned: 'SIGNED' }[a] || 'NOT_SIGNED';
      return ok({ status, recipients: [
        { id: 3, email: SAM.email, token: `t${m[1]}`, role: 'SIGNER', signingStatus: customer },
        { id: 4, email: OWNER.email, token: `c${m[1]}`, role: 'SIGNER', signingStatus: a === 'completed' || a === 'sellerFirst' ? 'SIGNED' : a === 'rejectedSigned' ? 'REJECTED' : 'NOT_SIGNED' },
      ] });
    }
    return fail(`no route ${method} ${p}`);
  } };
  const invoice = { call: async (method, p, opts = {}) => {
    if (method === 'GET' && p === '/api/v1/clients') return { status: 200, body: { data: [{ id: 'c1', name: 'Globex' }] } };
    if (method === 'POST' && p === '/api/v1/quotes') return { status: 200, body: { data: { id: `q${NEW}`, number: String(NEW) } } };
    if (method === 'POST' && p === '/api/v1/quotes/bulk') { (opts.json.action === 'archive' ? out.archived : out.approved).push(...opts.json.ids); return { status: 200, body: {} }; }
    return fail('answered 500');
  } };
  const chat = { post: async (_r, text) => { out.told.push(text); }, say: async () => {} };
  const crm = { note: async (_t, _title, body) => { out.told.push(body); return { id: 'n' }; }, onSign: async () => null };
  const deal = makeDeal({ apps: { sign, invoice }, chat, crm, store, seller: 'Acme', signHost: 's', defaultTemplate: () => '12' });
  return { store, r, deal, out };
}

// The team's warnings about agreements, as opposed to the usual signed/accepting notes.
const WARNING = /Check which one stands|may still be open to sign|still hasn\\?'t|no longer in Sign|can't see|while Deal rooms was deleting/;

const quiet = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('took too long')), 2000))]);

for (const row of ROWS) {
  test(`rule: ${row.name}`, async () => {
    const { store, r, deal, out } = harness(row);
    const room = () => store.get(r.id);
    const run = {
      accept: () => deal.accept(room(), SAM, { page: PAGE }, { block: 'o', option: 1 }),
      clear: () => deal.clear(room()),
      settle: () => deal.settleStale(r.id, row.stale[0].doc_id),
      check: () => deal.check(room()),
      signed: () => deal.signed(room(), row.doc),
      declined: () => deal.declined(room(), row.doc),
    }[row.act];
    const e = row.expect;
    let error = null;
    try { await quiet(run()); } catch (x) { error = x; }
    if (e.refused) assert.match(String(error && error.message), e.refused, 'refused');
    else assert.equal(error, null, `not refused (${error && error.message})`);
    await new Promise((res) => setTimeout(res, 10));
    const d = room().deal;
    assert.deepEqual(d ? [d.doc_id, d.status] : null, e.deal === undefined ? (row.deal ? [row.deal.doc_id, row.deal.status] : null) : e.deal, 'deal');
    if (d) assert.equal(d.tries, undefined, 'no stale fields on the deal');
    assert.equal(!!(d && d.customer_signed_at), !!e.customerSigned, 'customer signed, countersignature to come');
    assert.deepEqual((room().stale_docs || []).map((x) => x.doc_id), e.stale || [], 'left to check');
    if (e.tries !== undefined) assert.equal(room().stale_docs[0].tries, e.tries, 'tries');
    assert.deepEqual(out.deleted.sort(), (e.deleted || []).sort(), 'deleted in Sign');
    assert.deepEqual(out.archived.sort(), (e.archived || []).sort(), 'quotes archived');
    assert.deepEqual(out.approved.sort(), (e.approved || []).sort(), 'quotes approved');
    if (e.told) assert.ok(out.told.some((t) => e.told.test(t)), `team told ${e.told}: ${JSON.stringify(out.told)}`);
    else assert.deepEqual(out.told.filter((t) => WARNING.test(t)), [], 'team not told');
    if (e.notTold) assert.ok(!out.told.some((t) => e.notTold.test(t)), `team not told ${e.notTold}`);
  });
}
