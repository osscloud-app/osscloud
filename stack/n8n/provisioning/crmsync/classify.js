// Contact type and relationship status kept in step between the marketing contact,
// the CRM person and their company. state.types / state.customers hold what was last synced.

const { STATUS, TYPE } = require('./twenty.js');
const { fieldsOf } = require('./mautic.js');
const people = require('./people.js');
const { stop } = require('./stop.js');

const isDry = (id) => String(id).startsWith('dry:');
const labelOf = (cfg, value) => (cfg.types.find((t) => t.value === value) || {}).label || '';
const reachedWon = (ctx, f) => ctx.wonWeight != null && !!f.stage && f.stage.weight >= ctx.wonWeight;
const time = (v) => Date.parse(v || 0) || 0;

// Runs fn unless dry run; logs the action either way.
async function act(ctx, entry, fn) {
  if (ctx.dry) { ctx.log({ do: entry.what, ...entry, what: undefined }); return; }
  await fn();
  ctx.log({ did: entry.what, ...entry, what: undefined });
}

// A customer in the CRM: marketing stage up to the won stage, out of the listed series.
async function customer(ctx, f) {
  if (ctx.cfg.wonStage && !reachedWon(ctx, f)) {
    await act(ctx, { what: 'set marketing stage', contact: f.id, stage: ctx.cfg.wonStage }, () => ctx.m.setStage(ctx.cfg.wonStage, f.id));
  }
  if (f.email) await stop(ctx, { email: f.email, kind: 'customer', noTask: true });
  if (ctx.state) (ctx.state.wonSeen = ctx.state.wonSeen || {})[f.id] = true;
}

// Type and status for one synced contact `f` and CRM person (p, fetched if not given).
async function classify(ctx, f, personId, p) {
  const cfg = ctx.cfg;
  const st = ctx.state;
  if (!st || !personId || isDry(personId) || isDry(f.id) || (!cfg.statusReady && !cfg.typeReady)) return;
  st.types = st.types || {};
  st.cleared = st.cleared || {};
  st.customers = st.customers || {};
  st.wonSeen = st.wonSeen || {};
  p = p || await ctx.t.person(personId);
  if (!p) return;
  const patch = {};

  if (cfg.typeReady && cfg.types.length) {
    const mk = people.typeOf(ctx, f);
    const cr = p[TYPE] || '';
    const last = st.types[f.id];
    let final;
    if (last === undefined) final = mk || cr;
    else if (mk !== last && cr !== last) final = mk === cr ? mk : (time(p.updatedAt) >= time(f.modified) ? cr : mk);
    else if (mk !== last) final = mk;
    else if (cr !== last) final = cr;
    else final = last;
    if (last && !final) st.cleared[f.id] = true;
    if (final) delete st.cleared[f.id];
    if (!final && !st.cleared[f.id]) final = (ctx.segType && ctx.segType.get(f.id)) || '';
    if (final !== cr) patch[TYPE] = final || null;
    if (cfg.typeField && final !== mk && (final || st.cleared[f.id])) {
      await act(ctx, { what: 'set marketing type', contact: f.id, type: labelOf(cfg, final) }, () => ctx.m.edit(f.id, { [cfg.typeField]: labelOf(cfg, final) }));
    }
    st.types[f.id] = final;
  }

  if (cfg.statusReady) {
    const cur = p[STATUS] || '';
    const mkWon = reachedWon(ctx, f);
    // Reaching the won stage is acted on once per contact (state.wonSeen).
    const newlyWon = mkWon && !st.wonSeen[f.id];
    if (mkWon) st.wonSeen[f.id] = true;
    if (!cur) {
      let first = mkWon ? 'CUSTOMER' : 'LEAD';
      if (!mkWon && p.companyId) {
        const co = await ctx.t.company(p.companyId);
        if (co && co[STATUS]) first = co[STATUS];
      }
      patch[STATUS] = first;
    } else if (newlyWon && cur !== 'CUSTOMER') {
      patch[STATUS] = 'CUSTOMER';
    }
    if (patch[STATUS] === 'CUSTOMER' && newlyWon && p.companyId) {
      const co = await ctx.t.company(p.companyId);
      if (co && co[STATUS] !== 'CUSTOMER') {
        await act(ctx, { what: 'set company status', company: co.id, status: 'CUSTOMER' }, () => ctx.t.updateCompany(co.id, { [STATUS]: 'CUSTOMER' }));
      }
    }
    const status = patch[STATUS] || cur;
    if (status === 'CUSTOMER' && !st.customers[f.id]) {
      await customer(ctx, f);
      st.customers[f.id] = true;
    } else if (status !== 'CUSTOMER') {
      delete st.customers[f.id];
    }
  }

  if (Object.keys(patch).length) {
    await act(ctx, { what: 'set person fields', person: personId, ...patch }, () => ctx.t.updatePerson(personId, patch));
  }
}

// Companies whose Status changed: their people follow it; Customer also moves marketing.
async function companies(ctx, cursors, report) {
  const st = ctx.state;
  st.companies = st.companies || {};
  st.customers = st.customers || {};
  const from = cursors.companies || st.startedAt;
  let n = 0;
  for (const co of await ctx.t.companiesChangedSince(from)) {
    cursors.companies = !cursors.companies || time(co.updatedAt) > time(cursors.companies) ? co.updatedAt : cursors.companies;
    const s = co[STATUS] || '';
    if (!s || st.companies[co.id] === s) continue;
    st.companies[co.id] = s;
    n += 1;
    for (const p of await ctx.t.peopleAt(co.id)) {
      if (p[STATUS] !== s) {
        await act(ctx, { what: 'set person fields', person: p.id, [STATUS]: s }, () => ctx.t.updatePerson(p.id, { [STATUS]: s }));
      }
      if (s !== 'CUSTOMER') continue;
      const mid = Number(p.marketingId) || ((p.emails && p.emails.primaryEmail && ((await ctx.m.byEmail(p.emails.primaryEmail))[0] || {}).id)) || null;
      if (!mid || st.customers[mid]) continue;
      const c = await ctx.m.contact(mid);
      if (!c) continue;
      await customer(ctx, fieldsOf(c));
      st.customers[mid] = true;
    }
  }
  report.companies = n;
}

// CRM people (synced ones) edited since the cursor: their type and status back to marketing.
async function edited(ctx, cursors, report) {
  const st = ctx.state;
  const from = cursors.people || st.startedAt;
  let n = 0;
  for (const p of await ctx.t.syncedPeopleChangedSince(from)) {
    cursors.people = !cursors.people || time(p.updatedAt) > time(cursors.people) ? p.updatedAt : cursors.people;
    const mid = Number(p.marketingId);
    if (!mid || st.synced[mid] !== p.id) continue;
    const c = await ctx.m.contact(mid);
    if (!c) continue;
    await classify(ctx, fieldsOf(c), p.id, p);
    n += 1;
  }
  report.edited = n;
}

module.exports = { classify, companies, edited, customer };
