// One pass of the marketing -> CRM sync: activity, new CRM people, stops and won deals.
// Dry run writes to neither app and keeps its state in crmsync-dry-state.json.

const { config } = require('./config.js');
const { mautic, fieldsOf } = require('./mautic.js');
const { twenty } = require('./twenty.js');
const N = require('./notes.js');
const people = require('./people.js');
const { stop, stopsAny } = require('./stop.js');
const { readReply } = require('./reply.js');
const { bookings, bookedAlready } = require('./bookings.js');
const { classify, companies, edited } = require('./classify.js');
const { STATUS } = require('./twenty.js');
const { enrich } = require('./enrich.js');
const { chatFor } = require('./chat.js');
const { remember } = require('./remind.js');

const TYPES = ['form.submitted', 'asset.download', 'page.hit', 'email.read', 'stage.changed', 'email.replied'];
const OVERLAP = 10 * 60 * 1000;
const DAY = 24 * 3600 * 1000;
const MAX_PAGES = 10;
// A pass adds new CRM people for up to ADD_MS and ends CRM waits by PASS_MS;
// the rest waits for the next pass.
const ADD_MS = 150 * 1000;
const PASS_MS = 240 * 1000;
const iso = (t) => new Date(t).toISOString();
const later = (a, b) => (!a || Date.parse(b) > Date.parse(a) ? b : a);

function fileStore(fs, dir) {
  const path = (n) => `${dir}/${n}`;
  return {
    load(name) { try { return JSON.parse(fs.readFileSync(path(name), 'utf8')); } catch (e) { return null; } },
    save(name, s) {
      fs.writeFileSync(path(name + '.tmp'), JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(path(name + '.tmp'), path(name));
    },
    report(r) { fs.writeFileSync(path('crmsync-report.json'), JSON.stringify(r, null, 1), { mode: 0o600 }); },
    task(id, at) { remember(fs, dir, id, at); },
    // Contacts linked to a CRM person outside a pass (help desk stops), one JSON line each.
    linked() {
      const file = path('crmsync-linked.jsonl');
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); fs.unlinkSync(file); } catch (e) { return []; }
      return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    },
    lock() {
      const file = path('crmsync.lock');
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 15 * 60 * 1000) fs.unlinkSync(file);
      } catch (e) { /* no lock */ }
      try { fs.writeFileSync(file, String(Date.now()), { flag: 'wx', mode: 0o600 }); } catch (e) { return null; }
      return () => { try { fs.unlinkSync(file); } catch (e) { /* gone */ } };
    },
  };
}

function fresh(now, cfg) {
  const start = iso(now);
  const cursors = { contacts: '1970-01-01T00:00:00.000Z', messages: start, guests: start, won: start };
  for (const t of TYPES) cursors[t] = start;
  // Form fills are read from historyDays back.
  cursors['form.submitted'] = iso(now - cfg.historyDays * DAY);
  return { v: 1, startedAt: start, cursors, seen: {}, synced: {}, counts: {}, flags: {}, pending: {}, won: {}, segments: {} };
}

const emptyCounts = () => ({ opened: [], clicks: 0, lastOpened: null, lastClicked: null, warm: false });

function count(c, e, cfg) {
  if (N.isOpen(e)) {
    const id = N.emailIdOf(e);
    if (id && !c.opened.includes(id)) c.opened.push(id);
    c.lastOpened = later(c.lastOpened, iso(e.timestamp));
  } else if (N.isClick(e)) {
    c.clicks += 1;
    c.lastClicked = later(c.lastClicked, iso(e.timestamp));
  }
  const warm = c.clicks >= cfg.hotClicks || c.opened.length >= cfg.hotOpens;
  const turned = warm && !c.warm;
  c.warm = c.warm || warm;
  return turned;
}

// Whether click `e` came within cfg.scannerSeconds of its email being sent
// to the contact. Send times are kept in ctx.sent for the pass.
async function scannerClick(ctx, e) {
  const secs = ctx.cfg.scannerSeconds;
  if (!secs || !N.isClick(e)) return false;
  const mid = N.contactOf(e);
  const emailId = N.emailIdOf(e);
  if (!mid || !emailId) return false;
  const key = `${mid}:${emailId}:${e.timestamp}`;
  if (!ctx.sent.has(key)) ctx.sent.set(key, await ctx.m.sentAt(mid, emailId, e.timestamp));
  const sent = ctx.sent.get(key);
  return !!sent && Date.parse(e.timestamp) - Date.parse(sent) <= secs * 1000;
}

// A call task when contact `mid` clicks a link in an email from a campaign in
// ctx.callEmails (email id -> campaign name), once per email. Returns whether
// the click was in such an email.
async function clickCall(ctx, mid, personId, e, fieldsFor) {
  if (!ctx.cfg.clickCalls || !N.isClick(e)) return false;
  const emailId = N.emailIdOf(e);
  const campaign = ctx.callEmails.get(emailId);
  if (!campaign) return false;
  const st = ctx.state;
  st.clickCalls = st.clickCalls || {};
  const key = `${mid}:${emailId}`;
  if (st.clickCalls[key]) return true;
  const f = await fieldsFor();
  if (f.unsubscribed) {
    ctx.log({ skip: 'call task', contact: mid, email: emailId, why: 'unsubscribed' });
    st.clickCalls[key] = iso(e.timestamp);
    return true;
  }
  const who = people.nameOf(f) + (f.company ? ` (${f.company})` : '');
  const hit = e.extra.hit;
  const email = hit.sourceName || `email ${emailId}`;
  await people.task(ctx, personId, `Call: ${who} clicked "${email}"`, [
    `${who}, ${f.email}, clicked a link in "${email}" from ${campaign} on ${N.when(e.timestamp, ctx.cfg.timeZone)}.`,
    hit.url ? `Link: ${hit.url}` : '',
    f.phone ? `Phone: ${f.phone}` : 'No phone number in Email marketing.',
    `Marketing: ${ctx.m.link(mid)}`,
  ].filter(Boolean).join('\n\n'), ctx.now());
  st.clickCalls[key] = iso(e.timestamp);
  return true;
}

function hotTitle(who, c, last) {
  if (c.clicks && last && N.isClick(last)) return `Hot: ${who} clicked "${last.extra.hit.sourceName || 'an email'}"`;
  if (c.clicks) return `Hot: ${who} clicked a link in your emails`;
  return `Hot: ${who} opened ${c.opened.length} of your emails`;
}

async function run(deps) {
  const cfg = config(deps.settings);
  if (!cfg.enabled) return { skipped: 'CRM sync is off (scripts/setup-crm-sync.sh)' };
  const now = deps.now || Date.now;
  const store = deps.store || fileStore(deps.fs, deps.settings.cacheDir);
  const unlock = store.lock ? store.lock() : () => {};
  if (!unlock) return { skipped: 'another pass is running' };
  const dry = cfg.dryRun;
  const report = { at: iso(now()), dryRun: dry, actions: [], errors: [], created: 0, notes: 0, tasks: 0, stopped: 0, won: 0 };
  const log = (a) => { if (report.actions.length < 2000) report.actions.push(a); };
  const file = dry ? 'crmsync-dry-state.json' : 'crmsync-state.json';
  const state = store.load(file) || fresh(now(), cfg);
  const started = now();
  const busy = () => now() - started > (deps.addMs || ADD_MS);
  const m = mautic(deps.request, deps.settings);
  const t = twenty(deps.request, deps.settings, { now, sleep: deps.sleep, until: started + (deps.passMs || PASS_MS) });
  const campaigns = {};
  const ctx = {
    m, t, cfg, dry, state, now,
    say: dry ? null : chatFor(deps.request, cfg),
    remember: dry || !store.task ? null : (id) => store.task(id, iso(now())),
    log: (a) => {
      log(a);
      if (a.error && report.errors.length < 50) report.errors.push(`${a.error}: ${a.message}`);
      if (a.title && /^(Hot|Sales-ready|Follow up|Demo booked|Call)/.test(a.title)) report.tasks += 1;
      if (a.do === 'note' || a.did === 'note') report.notes += 1;
      if (a.do === 'create person' || a.did === 'created person') report.created += 1;
    },
    campaign: async (id) => (campaigns[id] = campaigns[id] || await m.campaign(id)),
    callEmails: new Map(),
    sent: new Map(),
  };
  const fail = (what, e) => {
    if (e && e.outOfTime) throw e;
    if (report.errors.length < 50) report.errors.push(`${what}: ${e.message}`);
  };
  // Runs a read; on an error, reports it and returns the fallback.
  const readOr = async (fallback, what, read) => {
    try { return await read(); } catch (e) { fail(what, e); return fallback; }
  };
  const cursors = { ...state.cursors };

  try {
    // Contacts with crm_id set count as synced; checked once a day.
    if (!(Date.parse(state.rebuilt) > now() - DAY)) {
      for (let start = 0; ; start += 200) {
        const { contacts, total } = await m.withCrmId(start);
        for (const c of contacts) {
          const f = fieldsOf(c);
          if (f.crmId) state.synced[f.id] = f.crmId;
        }
        if (!contacts.length || start + 200 >= total) break;
      }
      state.rebuilt = iso(now());
    }

    if (!dry && store.linked) for (const l of store.linked()) if (l.contact && l.person) state.synced[l.contact] = l.person;

    const stages = await m.stages();
    const weight = (id) => (stages.find((s) => s.id === id) || {}).weight;
    const minWeight = cfg.minStage ? weight(cfg.minStage) : null;
    const taskWeight = cfg.taskStage ? weight(cfg.taskStage) : null;
    const wonWeight = cfg.wonStage ? weight(cfg.wonStage) : null;
    const isNum = (x) => x !== null && x !== undefined;
    const salesReady = (f) => isNum(taskWeight) && f.stage && f.stage.weight >= taskWeight && !(isNum(wonWeight) && f.stage.weight >= wonWeight);
    const hits = new Set();
    const members = await t.members();
    const memberEmails = new Set(members.map((x) => x.email));
    if (!cfg.assigneeId && cfg.assignee) cfg.assigneeId = (members.find((x) => x.email === cfg.assignee.toLowerCase()) || {}).id || '';
    ctx.wonWeight = isNum(wonWeight) ? wonWeight : null;
    // Members of the segments in crmSync.segmentTypes, as contact id -> type.
    ctx.segType = new Map();
    if (cfg.typeReady) {
      for (const [sid, type] of cfg.segmentTypes) {
        const seg = state.segments[sid] || (state.segments[sid] = await m.segment(sid).then((s) => ({ alias: s.alias, name: s.name })));
        for (let start = 0; start < 25 * 200; start += 200) {
          const { contacts, total } = await m.segmentMembers(seg.alias, start);
          for (const c of contacts) if (!ctx.segType.has(Number(c.id))) ctx.segType.set(Number(c.id), type);
          if (!contacts.length || start + 200 >= total) break;
        }
      }
    }

    // 1. New activity, oldest first, each event once.
    const events = [];
    for (const type of TYPES) {
      const from = iso(Math.max(0, Date.parse(state.cursors[type]) - OVERLAP));
      for (let page = 1; page <= MAX_PAGES; page++) {
        const got = await m.activity(type, from, page, 100);
        for (const e of got) {
          cursors[type] = later(cursors[type], iso(e.timestamp));
          // Other page visits only refresh a synced contact's fields.
          if (type === 'page.hit' && !N.isClick(e)) { if (state.synced[e.contactId]) hits.add(e.contactId); continue; }
          const key = `${type}:${e.eventId}`;
          if (state.seen[key]) continue;
          events.push({ ...e, key });
        }
        if (got.length < 100) break;
      }
    }
    events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    // 2. Who should be in the CRM now, and synced contacts that changed.
    const candidates = new Map(Object.entries(state.pending).map(([k, v]) => [Number(k), v]));
    const changed = new Map();
    const restaged = new Set();
    for (const e of events) {
      const mid = N.contactOf(e);
      const fid = N.formIdOf(e);
      if (mid && fid && cfg.forms.includes(fid) && !state.synced[mid] && !candidates.has(mid)) {
        candidates.set(mid, `Form: ${(e.extra.form || {}).name || N.label(e)}`);
      }
      if (mid && e.event === 'stage.changed' && isNum(minWeight) && !state.synced[mid]) restaged.add(mid);
    }
    for (const mid of restaged) {
      if (candidates.has(mid)) continue;
      const f = fieldsOf(await m.contact(mid));
      if (f.email && f.stage && f.stage.weight >= minWeight) candidates.set(mid, `Stage: ${f.stage.name}`);
    }
    for (let page = 0; page < 3; page++) {
      const got = await m.modifiedSince(cursors.contacts);
      for (const c of got) {
        const f = fieldsOf(c);
        if (f.modified) cursors.contacts = later(cursors.contacts, iso(f.modified));
        if (!f.email) continue;
        if (f.crmId && !state.synced[f.id]) state.synced[f.id] = f.crmId;
        if (state.synced[f.id]) { changed.set(f.id, f); continue; }
        if (candidates.has(f.id)) continue;
        if (f.tags.includes(cfg.tag)) candidates.set(f.id, 'Tagged for the CRM');
        else if (isNum(minWeight) && f.stage && f.stage.weight >= minWeight) candidates.set(f.id, `Stage: ${f.stage.name}`);
      }
      if (got.length < 100) break;
    }
    for (const sid of cfg.segments) {
      const seg = state.segments[sid] || (state.segments[sid] = await m.segment(sid).then((s) => ({ alias: s.alias, name: s.name })));
      for (let start = 0; start < 25 * 200; start += 200) {
        const { contacts, total } = await m.segmentMembers(seg.alias, start);
        for (const c of contacts) {
          const id = Number(c.id);
          if (!state.synced[id] && !candidates.has(id)) candidates.set(id, `List: ${seg.name}`);
        }
        if (!contacts.length || start + 200 >= total) break;
      }
    }

    // Contacts emailed by campaigns in crmSync.emailedCategories.
    if (cfg.emailedCategories.length) {
      const cats = new Set(cfg.emailedCategories.map((x) => x.toLowerCase()));
      const from = iso(Math.max(0, Date.parse(state.cursors.emailed || iso(now() - cfg.historyDays * DAY)) - OVERLAP));
      for (const camp of (await m.campaignList()).filter((c) => cats.has(c.category.toLowerCase()))) {
        for (const step of await m.sendSteps(camp.id)) {
          if (step.email) ctx.callEmails.set(step.email, camp.name);
          for (let page = 0; page < MAX_PAGES; page++) {
            const got = await m.sentBy(step.id, from, page * 100, 100);
            for (const sent of got) {
              cursors.emailed = later(cursors.emailed, sent.sentAt);
              if (!sent.email || memberEmails.has(sent.email)) continue;
              for (const c of await m.byEmail(sent.email)) {
                const id = Number(c.id);
                if (!state.synced[id] && !candidates.has(id)) candidates.set(id, `Emailed: ${camp.name}`);
              }
            }
            if (got.length < 100) break;
          }
        }
      }
    }

    // 3. Synced contacts: notes, counts, warm and stage tasks, fields.
    const touched = new Set([...changed.keys(), ...hits]);
    for (const e of events) {
      const mid = N.contactOf(e);
      const personId = mid && state.synced[mid];
      if (!personId) continue;
      try {
        if (await scannerClick(ctx, e)) {
          log({ skip: 'click', contact: mid, why: 'right after the email was sent' });
          state.seen[e.key] = iso(e.timestamp);
          continue;
        }
        const c = state.counts[mid] || (state.counts[mid] = emptyCounts());
        const turned = count(c, e, cfg);
        const n = N.note(e, { marketing: m.link(mid) }, cfg.timeZone);
        if (n) await people.note(ctx, personId, n);
        const fieldsFor = async () => { const f = changed.get(mid) || fieldsOf(await m.contact(mid)); changed.set(mid, f); return f; };
        if (await clickCall(ctx, mid, personId, e, fieldsFor)) state.flags[mid] = { ...(state.flags[mid] || {}), hot: true };
        if (turned && !(state.flags[mid] || {}).hot) {
          const f = changed.get(mid) || fieldsOf(await m.contact(mid));
          changed.set(mid, f);
          await people.task(ctx, personId, hotTitle(people.nameOf(f), c, e), `${people.nameOf(f)} (${f.email}): ${N.plural(c.opened.length, 'email', 'emails')} opened, ${N.plural(c.clicks, 'link click', 'link clicks')}.\n\nMarketing: ${m.link(mid)}`);
          state.flags[mid] = { ...(state.flags[mid] || {}), hot: true };
        }
        touched.add(mid);
        state.seen[e.key] = iso(e.timestamp);
      } catch (err) { fail(`contact ${mid}`, err); }
    }
    for (const mid of touched) {
      const personId = state.synced[mid];
      try {
        const f = changed.get(mid) || fieldsOf(await m.contact(mid));
        // Type and status, then the marketing fields.
        await classify(ctx, f, personId);
        await people.update(ctx, personId, f, state.counts[mid] || (state.counts[mid] = emptyCounts()));
        const fl = state.flags[mid] || {};
        if (salesReady(f) && !fl.staged) {
          await people.task(ctx, personId, `Sales-ready: ${people.nameOf(f)}`, `${people.nameOf(f)} (${f.email}) reached "${f.stage.name}" with ${f.points} points.\n\nMarketing: ${m.link(mid)}`);
          fl.staged = true;
        }
        if (f.unsubscribed && !fl.unsub) {
          await people.note(ctx, personId, { title: 'Unsubscribed from marketing email', markdown: `Unsubscribed or bounced as of ${N.when(now(), cfg.timeZone)}.` });
          fl.unsub = true;
        }
        state.flags[mid] = fl;
      } catch (err) {
        if (err.status === 404) { delete state.synced[mid]; candidates.set(mid, 'Back in the CRM'); }
        fail(`contact ${mid}`, err);
      }
    }

    // 4. New CRM people, `batch` per pass; the rest wait for the next one.
    const queue = [...candidates.entries()];
    state.pending = Object.fromEntries(queue);
    for (const [mid, reason] of queue.slice(0, cfg.batch)) {
      if (busy()) { report.later = true; break; }
      delete state.pending[mid];
      try {
        const raw = await m.contact(mid);
        if (!raw) continue;
        const f = fieldsOf(raw);
        if (!f.email) continue;
        const past = [];
        for (const e of await m.contactActivity(mid, TYPES, now() - cfg.historyDays * DAY)) {
          if (e.event === 'page.hit' && !N.isClick(e)) continue;
          if (await scannerClick(ctx, e)) { log({ skip: 'click', contact: mid, why: 'right after the email was sent' }); continue; }
          past.push(e);
        }
        const c = emptyCounts();
        for (const e of past) count(c, e, cfg);
        const person = await people.ensure(ctx, f, { source: reason, counts: c });
        if (!person.created) await people.update(ctx, person.id, f, c);
        await people.note(ctx, person.id, N.history(past, reason, { marketing: m.link(mid) }, cfg.timeZone));
        const fl = {};
        for (const e of past) if (await clickCall(ctx, mid, person.id, e, async () => f)) fl.hot = true;
        if (c.warm && !fl.hot) {
          await people.task(ctx, person.id, hotTitle(people.nameOf(f), c, past.filter(N.isClick).pop()), `${people.nameOf(f)} (${f.email}): ${N.plural(c.opened.length, 'email', 'emails')} opened, ${N.plural(c.clicks, 'link click', 'link clicks')}.\n\nMarketing: ${m.link(mid)}`);
          fl.hot = true;
        }
        if (salesReady(f)) {
          await people.task(ctx, person.id, `Sales-ready: ${people.nameOf(f)}`, `${people.nameOf(f)} (${f.email}) reached "${f.stage.name}" with ${f.points} points.\n\nMarketing: ${m.link(mid)}`);
          fl.staged = true;
        }
        if (f.unsubscribed) fl.unsub = true;
        state.synced[mid] = person.id;
        state.counts[mid] = c;
        state.flags[mid] = fl;
        await classify(ctx, f, person.id);
        for (const e of events) if (N.contactOf(e) === mid) state.seen[e.key] = iso(e.timestamp);
      } catch (err) { state.pending[mid] = reason; fail(`new contact ${mid}`, err); }
    }

    // Synced members of the type segments that have no type yet.
    let typed = 0;
    for (const [mid] of ctx.segType) {
      if (typed >= cfg.batch || busy()) break;
      if (!state.synced[mid] || (state.types && state.types[mid] !== undefined && state.types[mid] !== '') || (state.cleared && state.cleared[mid])) continue;
      try { await classify(ctx, fieldsOf(await m.contact(mid)), state.synced[mid]); typed += 1; } catch (err) { fail(`contact ${mid}`, err); }
    }

    // 5. Bookings on the listed booking pages.
    await bookings(ctx, { memberEmails, members, weight, wonWeight, report, fail, request: deps.request, cursors, classify });

    // 6. Responses stop the listed series.
    if (stopsAny(cfg)) {
      for (const e of events) {
        const fid = N.formIdOf(e);
        if (!fid || cfg.stopIgnoreForms.includes(fid) || Date.parse(e.timestamp) < Date.parse(state.startedAt)) continue;
        try {
          const f = fieldsOf(await m.contact(N.contactOf(e)));
          const r = await stop(ctx, { email: f.email, kind: 'form', formId: fid, form: (e.extra.form || {}).name || N.label(e) });
          if (r.stopped) report.stopped += 1;
        } catch (err) { fail(`stop after form ${e.eventId}`, err); }
      }
      for (const p of await readOr([], 'read emails from contacts', () => t.sendersSince(state.cursors.messages))) {
        cursors.messages = later(cursors.messages, p.createdAt);
        const email = String(p.handle || '').toLowerCase();
        const msg = p.message || {};
        const subject = N.shown(msg.subject);
        if (!email || memberEmails.has(email) || N.isAuto(subject, email)) continue;
        try {
          const text = msg.text && msg.text !== N.HIDDEN ? msg.text : '';
          const read = () => readReply(deps.request, cfg, { who: email, subject, text });
          const r = await stop(ctx, { email, kind: 'replied', subject, hidden: msg.subject === N.HIDDEN, read });
          if (r.stopped) report.stopped += 1;
        } catch (err) { fail(`stop after email from ${email}`, err); }
      }
      for (const g of await readOr([], 'read meeting guests', () => t.guestsSince(state.cursors.guests))) {
        cursors.guests = later(cursors.guests, g.createdAt);
        const email = String(g.handle || '').toLowerCase();
        const ev = g.calendarEvent || {};
        if (!email || g.isOrganizer || memberEmails.has(email) || ev.isCanceled) continue;
        if (ev.startsAt && Date.parse(ev.startsAt) < now() - 2 * DAY) continue;
        if (bookedAlready(state, email, ev.startsAt)) continue;
        try {
          const r = await stop(ctx, { email, kind: 'meeting', title: N.shown(ev.title), when: ev.startsAt ? N.when(ev.startsAt, cfg.timeZone) : '' });
          if (r.stopped) report.stopped += 1;
        } catch (err) { fail(`stop after meeting with ${email}`, err); }
      }
    }

    // 7. Won in the CRM -> marketing stage.
    if (cfg.wonStage) {
      for (const o of await t.wonSince(cfg.wonCrmStage, state.cursors.won)) {
        cursors.won = later(cursors.won, o.updatedAt);
        if (state.won[o.id]) continue;
        const p = o.pointOfContact;
        const email = p && p.emails && p.emails.primaryEmail;
        try {
          const mid = (p && p.marketingId) || (email && ((await m.byEmail(email))[0] || {}).id);
          if (!mid) continue;
          if (dry) log({ do: 'set marketing stage', contact: mid, opportunity: o.id });
          else { await m.setStage(cfg.wonStage, mid); log({ did: 'set marketing stage', contact: mid, opportunity: o.id }); }
          if (cfg.statusReady) {
            const set = (what, id, fn) => (dry ? log({ do: what, id, status: 'CUSTOMER' }) : fn().then(() => log({ did: what, id, status: 'CUSTOMER' })));
            if (p && p.id && p[STATUS] !== 'CUSTOMER') await set('set person status', p.id, () => t.updatePerson(p.id, { [STATUS]: 'CUSTOMER' }));
            const co = o.companyId ? await t.company(o.companyId) : null;
            if (co && co[STATUS] !== 'CUSTOMER') await set('set company status', co.id, () => t.updateCompany(co.id, { [STATUS]: 'CUSTOMER' }));
          }
          state.won[o.id] = iso(now());
          report.won += 1;
        } catch (err) { fail(`won ${o.id}`, err); }
      }
    }

    // 8. Type and status edited in the CRM, and company Status changes.
    if (cfg.statusReady || cfg.typeReady) {
      try { await edited(ctx, cursors, report); } catch (err) { fail('CRM edits', err); }
    }
    if (cfg.statusReady) {
      try { await companies(ctx, cursors, report); } catch (err) { fail('company status', err); }
    }

    // 9. Email signatures fill empty person and company details.
    try { await enrich(ctx, { request: deps.request, memberEmails, report, fail, cursors }); } catch (err) { fail('signatures', err); }

    // 10. Anyone in the CRM with a work email and no company gets one.
    try { await people.linkCompanies(ctx, cursors); } catch (err) { fail('companies for people', err); }

    state.cursors = cursors;
  } catch (err) {
    // Out of time: what's done is kept, and the next pass reads from the same place.
    if (err.outOfTime) report.later = true;
    else {
      fail('pass', err);
      throw err;
    }
  } finally {
    // Forget events the next pass can't read again: older than their type's cursor less the overlap.
    for (const [k, v] of Object.entries(state.seen)) {
      const from = Date.parse(state.cursors[k.slice(0, k.indexOf(':'))]) - OVERLAP;
      if (!(Date.parse(v) >= from)) delete state.seen[k];
    }
    store.save(file, state);
    report.pending = Object.keys(state.pending).length;
    report.synced = Object.keys(state.synced).length;
    store.report(report);
    unlock();
  }
  return { ...report, actions: report.actions.slice(0, 50) };
}

module.exports = { run, fileStore, fresh, count };
