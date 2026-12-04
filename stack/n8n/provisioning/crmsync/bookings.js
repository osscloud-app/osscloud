// Bookings on the booking pages in crmSync.dealBookings: CRM person, opportunity,
// marketing stage, stopped series and one task per booking. On a page shared by
// several people, the task and a new opportunity belong to whoever holds the
// booking, and move when it's handed to someone else.

const { client } = require('../lib/http.js');
const people = require('./people.js');
const { fieldsOf } = require('./mautic.js');
const { stop } = require('./stop.js');
const N = require('./notes.js');
const { STATUS } = require('./twenty.js');

const DAY = 24 * 3600 * 1000;
const OVERLAP = 10 * 60 * 1000;
const iso = (t) => new Date(t).toISOString();
const later = (a, b) => (!a || Date.parse(b) > Date.parse(a) ? b : a);
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(s || ''));
const status = (b) => String(b.status || '').toLowerCase();
// An opportunity that is neither won nor lost.
const isOpen = (ctx, o) => o.stage !== ctx.cfg.wonCrmStage && o.stage !== ctx.cfg.lostCrmStage;
// A booking on a page shared by several people.
const shared = (b) => !!b.scheduling_type;
// The CRM member who holds a booking on a shared page, or null.
const ownerOf = (x, b) => (shared(b) && b.host_email && x.memberIds.get(String(b.host_email).toLowerCase())) || null;

// Booking form answers as "- field: value" lines, without name, email and guests.
function answers(responses) {
  const out = [];
  for (const [k, v] of Object.entries(responses || {})) {
    if (['name', 'email', 'guests'].includes(k) || v === null || v === undefined || v === '') continue;
    let val = v;
    if (v && typeof v === 'object') val = v.value !== undefined ? [v.value, v.optionValue].filter(Boolean).join(' ') : JSON.stringify(v);
    val = String(val).replace(/\s+/g, ' ').trim();
    if (val) out.push(`- ${k}: ${val}`);
  }
  return out;
}

// Bookings created or changed since `since`, from the booking app's read-only workflow.
function source(request, cfg) {
  const m = String(cfg.bookingsUrl || '').match(/^(https?:\/\/[^/?#]+)([^?#]*)/i);
  if (!m) throw new Error(`bad bookings URL: ${cfg.bookingsUrl}`);
  const call = client(request, { base: m[1], name: 'bookings', headers: { 'X-Assistant-Secret': cfg.bookingsSecret } });
  return async (since) => {
    const r = await call('POST', m[2] || '/', { json: { op: 'new_bookings', since, slugs: cfg.dealBookings.join('|') } });
    const rows = Array.isArray(r.body) ? r.body : r.body ? [r.body] : [];
    return rows.filter((b) => b && b.uid);
  };
}

// The marketing contact for a booking guest, made if missing.
async function contactFor(ctx, guest) {
  const found = await ctx.m.byEmail(guest.email);
  if (found.length) return fieldsOf(found[0]);
  const { firstName, lastName } = people.crmName({ firstName: guest.name || '', lastName: '', email: guest.email });
  if (ctx.dry) {
    ctx.log({ do: 'create marketing contact', email: guest.email });
    return { id: `dry:${guest.email}`, email: guest.email, firstName, lastName, company: '', stage: null, tags: [], points: 0 };
  }
  const c = await ctx.m.create({ email: guest.email, firstname: firstName, lastname: lastName });
  ctx.log({ did: 'created marketing contact', email: guest.email, contact: c && c.id });
  return fieldsOf(c);
}

// One booking: returns {deal, task} counts for the report, and the ids made.
async function handle(ctx, b, x) {
  const guests = (b.attendees || []).filter((a) => a && isEmail(a.email) && !x.memberEmails.has(String(a.email).toLowerCase()));
  if (!guests.length) return { deal: 0, task: 0 };
  const owner = ownerOf(x, b);
  const when = b.startTime ? N.when(b.startTime, ctx.cfg.timeZone) : '';
  const page = b.event_title || b.event_slug;
  const done = [];
  for (const g of guests) {
    const email = String(g.email).toLowerCase();
    const f = await contactFor(ctx, { ...g, email });
    const person = await people.ensure(ctx, f, { source: `Booking: ${page}` });
    if (ctx.state && !String(f.id).startsWith('dry:')) ctx.state.synced[f.id] = person.id;
    const r = await stop(ctx, { email, kind: 'meeting', title: b.title || page, when, noTask: true });
    if (x.demoWeight !== null && !String(f.id).startsWith('dry:') && !(f.stage && f.stage.weight >= x.demoWeight)) {
      if (ctx.dry) ctx.log({ do: 'set marketing stage', contact: f.id, stage: ctx.cfg.demoStage });
      else { await ctx.m.setStage(ctx.cfg.demoStage, f.id); ctx.log({ did: 'set marketing stage', contact: f.id, stage: ctx.cfg.demoStage }); }
    }
    ctx.state.booked[email] = b.startTime || iso(ctx.now());
    if (x.classify) await x.classify(ctx, f, person.id);
    done.push({ g, email, f, person, series: r.stopped || [] });
  }

  // The first guest is the opportunity's point of contact.
  const lead = done[0];
  const who = people.nameOf(lead.f);
  let deal = null;
  let made = false;
  let dealNote = '';
  const real = !String(lead.person.id).startsWith('dry:');
  const opps = real ? await ctx.t.opportunitiesFor(lead.person.id) : [];
  const p = real ? await ctx.t.person(lead.person.id) : null;
  const co = p && p.companyId ? await ctx.t.company(p.companyId) : null;
  const won = opps.some((o) => o.stage === ctx.cfg.wonCrmStage);
  const customer = won || (co && co[STATUS] === 'CUSTOMER') || (p && p[STATUS] === 'CUSTOMER')
    || (x.wonWeight != null && lead.f.stage && lead.f.stage.weight >= x.wonWeight);
  const open = opps.find((o) => isOpen(ctx, o));
  const lines = [
    `Booked "${page}" for ${when}${b.host_name ? ` with ${b.host_name}` : ''}.`,
    answers(b.responses).join('\n'),
    done.length > 1 ? `Other guests: ${done.slice(1).map((d) => d.email).join(', ')}` : '',
  ].filter(Boolean);
  if (customer) {
    dealNote = 'Already a customer, so no new opportunity.';
  } else if (open) {
    dealNote = `Open opportunity: ${open.name} (${ctx.t.link('opportunity', open.id)}).`;
  } else {
    const name = `${(co && co.name) || who} – ${page}`;
    if (ctx.dry || !real) {
      ctx.log({ do: 'create opportunity', name, person: lead.person.id, stage: ctx.cfg.dealStage });
      made = true;
    } else {
      const rec = { name, stage: ctx.cfg.dealStage, pointOfContactId: lead.person.id };
      if (owner) rec.ownerId = owner;
      if (p && p.companyId) rec.companyId = p.companyId;
      deal = await ctx.t.createOpportunity(rec);
      await ctx.t.addOpportunityNote(deal.id, `Booking: ${page}`, [...lines, `Booking: ${b.uid}`].join('\n\n'));
      ctx.log({ did: 'create opportunity', name, person: lead.person.id, opportunity: deal.id, stage: ctx.cfg.dealStage });
      dealNote = `New opportunity: ${name} (${ctx.t.link('opportunity', deal.id)}).`;
      made = true;
    }
  }
  const stopped = [...new Set(done.flatMap((d) => d.series))];
  const body = [
    `${who} (${lead.email}) booked a meeting.`,
    ...lines,
    stopped.length ? `Stopped: ${stopped.join(' and ')}.` : '',
    dealNote,
    `Marketing: ${done.filter((d) => !String(d.f.id).startsWith('dry:')).map((d) => ctx.m.link(d.f.id)).join(' ')}`,
  ].filter(Boolean).join('\n\n');
  const task = await people.task(ctx, lead.person.id, `Demo booked: ${who}${when ? ', ' + when : ''}`, body, undefined, owner);
  return { deal: made ? 1 : 0, task: 1, taskId: (task && task.id) || null, dealId: (deal && deal.id) || null };
}

// A booking on a shared page handed to someone else: its task and the
// opportunity it opened go to them, with a note. Returns 1 when it moved.
async function handedOver(ctx, b, seen, x) {
  const to = ownerOf(x, b);
  const from = seen.host || 'someone else';
  const title = `Booking handed to ${b.host_name || b.host_email}`;
  const md = `The booking for ${b.startTime ? N.when(b.startTime, ctx.cfg.timeZone) : 'the meeting'} moved from ${from} to ${b.host_name || b.host_email} (${b.host_email}).`;
  if (ctx.dry) { ctx.log({ do: 'hand over', booking: b.uid, to: b.host_email }); return 1; }
  if (to && seen.task) await ctx.t.updateTask(seen.task, { assigneeId: to });
  if (seen.deal) {
    if (to) await ctx.t.updateOpportunity(seen.deal, { ownerId: to });
    await ctx.t.addOpportunityNote(seen.deal, title, md);
  }
  ctx.log({ did: 'hand over', booking: b.uid, to: b.host_email, task: seen.task || null, opportunity: seen.deal || null });
  return 1;
}

// A cancelled booking: a note on the guest's open opportunity.
async function cancelled(ctx, b) {
  let notes = 0;
  for (const a of b.attendees || []) {
    if (!isEmail(a.email)) continue;
    const p = await ctx.t.personByEmail(a.email);
    if (!p) continue;
    const open = (await ctx.t.opportunitiesFor(p.id)).find((o) => isOpen(ctx, o));
    if (!open) continue;
    const title = `Booking cancelled: ${b.event_title || b.event_slug}`;
    const md = `The booking for ${b.startTime ? N.when(b.startTime, ctx.cfg.timeZone) : 'the meeting'} was cancelled.`;
    if (ctx.dry) ctx.log({ do: 'note', opportunity: open.id, title });
    else { await ctx.t.addOpportunityNote(open.id, title, md); ctx.log({ did: 'note', opportunity: open.id, title }); }
    notes += 1;
  }
  return notes;
}

// The bookings step of a pass. x: {memberEmails, weight(id), wonWeight, report, fail, request, cursors, classify}
async function bookings(ctx, x) {
  const cfg = ctx.cfg;
  if (!cfg.dealBookings.length) return;
  if (!cfg.bookingsSecret) { x.report.bookings = 'off: no booking app access (scripts/setup-crm-sync.sh with the assistant on)'; return; }
  const state = ctx.state;
  state.bookings = state.bookings || {};
  state.booked = state.booked || {};
  const from = x.cursors.bookings || state.startedAt;
  let rows;
  try {
    rows = await source(x.request, cfg)(iso(Math.max(0, Date.parse(from) - OVERLAP)));
  } catch (e) {
    x.report.bookings = `skipped: ${e.message}`;
    return;
  }
  const demoWeight = cfg.demoStage ? x.weight(cfg.demoStage) : null;
  const memberIds = new Map((x.members || []).map((m) => [m.email, m.id]));
  const ctxX = { memberEmails: x.memberEmails, memberIds, wonWeight: x.wonWeight, demoWeight: demoWeight === undefined ? null : demoWeight, classify: x.classify };
  let cursor = from;
  const counts = { handled: 0, deals: 0, cancelled: 0, handedOver: 0 };
  for (const b of rows.sort((p, q) => Date.parse(p.createdAt) - Date.parse(q.createdAt))) {
    cursor = later(cursor, iso(Math.max(Date.parse(b.createdAt) || 0, Date.parse(b.updatedAt) || 0)));
    if (!cfg.dealBookings.includes(b.event_slug)) continue;
    const seen = state.bookings[b.uid];
    try {
      if (status(b) === 'accepted' && !seen) {
        const r = await handle(ctx, b, ctxX);
        counts.handled += 1;
        counts.deals += r.deal;
        state.bookings[b.uid] = { status: 'accepted', at: iso(ctx.now()), host: b.host_email || null, task: r.taskId || null, deal: r.dealId || null };
      } else if (status(b) === 'accepted' && seen && seen.status === 'accepted' && shared(b) && b.host_email && seen.host && seen.host !== b.host_email) {
        counts.handedOver += await handedOver(ctx, b, seen, ctxX);
        state.bookings[b.uid] = { ...seen, host: b.host_email, at: iso(ctx.now()) };
      } else if (['cancelled', 'rejected'].includes(status(b)) && seen && seen.status === 'accepted') {
        counts.cancelled += await cancelled(ctx, b);
        state.bookings[b.uid] = { status: 'cancelled', at: iso(ctx.now()) };
      }
    } catch (e) { x.fail(`booking ${b.uid}`, e); }
  }
  x.cursors.bookings = cursor;
  // Forget handled bookings after 180 days.
  for (const [k, v] of Object.entries(state.bookings)) if (Date.parse(v.at) < ctx.now() - 180 * DAY) delete state.bookings[k];
  for (const [k, v] of Object.entries(state.booked)) if (Date.parse(v) < ctx.now() - 30 * DAY) delete state.booked[k];
  x.report.bookings = counts;
}

// True when a calendar guest's meeting is a booking this sync already handled.
function bookedAlready(state, email, startsAt) {
  const t = state.booked && state.booked[String(email).toLowerCase()];
  return !!t && (!startsAt || Math.abs(Date.parse(t) - Date.parse(startsAt)) < 2 * 3600 * 1000);
}

module.exports = { bookings, bookedAlready, answers };
