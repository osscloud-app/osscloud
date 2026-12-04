// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { run } = require('../crmsync/run.js');
const { paced } = require('../crmsync/twenty.js');
const { handle, namedFromEmail } = require('../crmsync/helpdesk.js');
const N = require('../crmsync/notes.js');

const T0 = Date.parse('2026-11-24T12:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();

// In-memory marketing and CRM apps behind one request function.
function apps() {
  const mk = {
    contacts: {},
    events: [],
    leads: [],
    campaigns: {
      1: { id: 1, name: 'Spring outreach', forms: [] }, 7: { id: 7, name: 'Demo follow-up', forms: [{ id: 2 }] },
      9: { id: 9, name: 'Autumn outreach', forms: [], category: { title: 'Outreach' } }, 10: { id: 10, name: 'Onboarding', forms: [], category: { title: 'Customers' } },
    },
    stages: [{ id: 1, name: 'Lead', weight: 10 }, { id: 2, name: 'Engaged', weight: 20 }, { id: 3, name: 'Sales-ready', weight: 30 }, { id: 5, name: 'Customer', weight: 50 }],
    segments: { 2: { id: 2, alias: 'prospects', name: 'Prospects', members: [] } },
    stageSet: [],
    sends: [],
  };
  const crm = { people: [], companies: [], notes: [], noteTargets: [], tasks: [], taskTargets: [], members: [{ id: 'm1', userEmail: 'sales@example.com' }], senders: [], guests: [], opportunities: [], messages: [] };
  const bk = { bookings: [], calls: [] };
  const hd = { contacts: {} };
  const chat = { posts: [], down: false };
  const ai = { calls: [], answer: () => null };
  const clock = { now: () => T0 };
  const writes = [];
  let seq = 100;
  const contact = (c) => ({
    id: c.id, points: c.points || 0, stage: c.stage ? mk.stages.find((s) => s.id === c.stage) : null,
    tags: (c.tags || []).map((tag) => ({ tag })), doNotContact: c.dnc ? [{ channel: 'email', reason: 1 }] : [],
    dateModified: c.modified || at(0), lastActive: c.lastActive || null,
    fields: { all: { email: c.email, firstname: c.first || '', lastname: c.last || '', company: c.company || '', crm_id: c.crm_id || '', ...(c.extra || {}) } },
  });
  const ok = (body) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body });
  const rows = (name, list) => ok({ data: { [name]: list }, pageInfo: { hasNextPage: false } });
  async function request(o) {
    const u = new URL(o.url);
    const q = u.searchParams;
    const p = u.pathname;
    const body = o.body;
    if (o.method !== 'GET') writes.push(`${o.method} ${p}`);
    if (u.hostname === 'mautic-web') {
      if (p === '/api/contacts' && o.method === 'GET') {
        let list = Object.values(mk.contacts);
        for (let i = 0; q.has(`where[${i}][col]`); i++) {
          const col = q.get(`where[${i}][col]`), expr = q.get(`where[${i}][expr]`), val = q.get(`where[${i}][val]`);
          if (col === 'email' && expr === 'eq') list = list.filter((c) => c.email === val);
          if (col === 'date_modified' && expr === 'gt') list = list.filter((c) => Date.parse((c.modified || at(0))) > Date.parse(val.replace(' ', 'T') + 'Z'));
          if (col === 'crm_id' && expr === 'isNotNull') list = list.filter((c) => c.crm_id);
        }
        const search = q.get('search') || '';
        if (search.startsWith('segment:')) {
          const seg = Object.values(mk.segments).find((s) => s.alias === search.slice(8));
          list = list.filter((c) => seg.members.includes(c.id));
        }
        return ok({ total: list.length, contacts: Object.fromEntries(list.map((c) => [c.id, contact(c)])) });
      }
      let mm;
      if ((mm = p.match(/^\/api\/contacts\/(\d+)$/))) return ok({ contact: contact(mk.contacts[mm[1]]) });
      if (p === '/api/contacts/new') {
        const id = ++seq;
        mk.contacts[id] = { id, email: body.email, first: body.firstname, last: body.lastname, modified: at(0) };
        return ok({ contact: contact(mk.contacts[id]) });
      }
      if ((mm = p.match(/^\/api\/contacts\/(\d+)\/edit$/))) {
        const c = mk.contacts[mm[1]];
        if (body.crm_id) c.crm_id = body.crm_id;
        if (body.tags) c.tags = [...(c.tags || []), ...body.tags];
        for (const [k, v] of Object.entries(body)) if (!['crm_id', 'tags'].includes(k)) c.extra = { ...(c.extra || {}), [k]: v };
        return ok({ contact: contact(c) });
      }
      const typeOf = () => q.get('filters[includeEvents][]');
      const from = () => Date.parse(q.get('filters[dateFrom]'));
      if (p === '/api/contacts/activity') {
        const page = Number(q.get('page') || 1);
        return ok({ events: page > 1 ? [] : mk.events.filter((e) => e.event === typeOf() && Date.parse(e.timestamp) >= from()) });
      }
      if ((mm = p.match(/^\/api\/contacts\/(\d+)\/activity$/))) {
        return ok({ events: mk.events.filter((e) => Number(e.contactId) === Number(mm[1]) && e.event === typeOf() && Date.parse(e.timestamp) >= from()) });
      }
      if (p === '/api/stages') return ok({ stages: Object.fromEntries(mk.stages.map((s) => [s.id, s])) });
      if ((mm = p.match(/^\/api\/segments\/(\d+)$/))) return ok({ list: mk.segments[mm[1]] });
      if (p === '/api/stats/campaign_leads') return ok({ stats: mk.leads.filter((l) => String(l.lead_id) === q.get('where[0][val]')) });
      if ((mm = p.match(/^\/api\/campaigns\/(\d+)$/))) return ok({ campaign: mk.campaigns[mm[1]] });
      if (p === '/api/campaigns') return ok({ campaigns: mk.campaigns });
      if (p === '/api/stats/email_stats') {
        const w = (i) => [q.get(`where[${i}][col]`), q.get(`where[${i}][val]`)];
        if (w(0)[0] === 'lead_id') {
          const c = mk.contacts[w(0)[1]];
          const until = Date.parse(w(2)[1].replace(' ', 'T') + 'Z');
          const emailOf = (x) => x.emailId || ((Object.values(mk.campaigns).flatMap((k) => k.events || []).find((ev) => ev.id === x.step) || {}).properties || {}).email;
          const hit = mk.sends.filter((x) => c && x.email === c.email && String(emailOf(x)) === w(1)[1] && !x.failed && Date.parse(x.sent) <= until)
            .sort((a2, b2) => Date.parse(b2.sent) - Date.parse(a2.sent))
            .map((x) => ({ lead_id: String(c.id), date_sent: x.sent.slice(0, 19).replace('T', ' ') }));
          return ok({ total: String(hit.length), stats: hit.slice(0, 1) });
        }
        assert.deepEqual([w(0), w(1)[0], w(3)], [['source', 'campaign.event'], 'source_id', ['is_failed', '0']]);
        const after = Date.parse(w(2)[1].replace(' ', 'T') + 'Z');
        const rows = mk.sends.filter((x) => String(x.step) === w(1)[1] && !x.failed && Date.parse(x.sent) > after)
          .sort((a2, b2) => Date.parse(a2.sent) - Date.parse(b2.sent))
          .map((x) => ({ email_address: x.email, date_sent: x.sent.slice(0, 19).replace('T', ' '), is_failed: '0', source: 'campaign.event', source_id: String(x.step) }));
        return ok({ total: String(rows.length), stats: rows });
      }
      if ((mm = p.match(/^\/api\/campaigns\/(\d+)\/contact\/(\d+)\/remove$/))) {
        mk.leads.filter((l) => l.campaign_id === mm[1] && l.lead_id === mm[2]).forEach((l) => { l.manually_removed = '1'; });
        return ok({ success: 1 });
      }
      if ((mm = p.match(/^\/api\/contacts\/(\d+)\/dnc\/email\/add$/))) { mk.contacts[mm[1]].dnc = true; mk.contacts[mm[1]].dncWhy = body.comments; return ok({ contact: contact(mk.contacts[mm[1]]) }); }
      if ((mm = p.match(/^\/api\/stages\/(\d+)\/contact\/(\d+)\/add$/))) { mk.stageSet.push([Number(mm[1]), Number(mm[2])]); return ok({ success: 1 }); }
    }
    if (u.hostname === 'twenty-server') {
      const f = q.get('filter') || '';
      const after = (list, key) => { const mm2 = f.match(/(createdAt|updatedAt)\[gt\]:"([^"]+)"/); return list.filter((x) => Date.parse(x[key]) > Date.parse(mm2[2])); };

      if (p === '/rest/people' && o.method === 'GET') {
        let list = crm.people;
        let mm;
        if ((mm = f.match(/primaryEmail\[eq\]:"([^"]+)"/))) list = list.filter((x) => x.emails.primaryEmail === mm[1]);
        if ((mm = f.match(/marketingId\[eq\]:(\d+)/))) list = list.filter((x) => x.marketingId === Number(mm[1]));
        if ((mm = f.match(/companyId\[eq\]:"([^"]+)"/))) list = list.filter((x) => x.companyId === mm[1]);
        if (/marketingId\[is\]:NOT_NULL/.test(f)) list = after(list.filter((x) => x.marketingId), 'updatedAt');
        if (/companyId\[is\]:NULL/.test(f)) list = after(list.filter((x) => !x.companyId), 'updatedAt');
        return rows('people', list);
      }
      let mm;
      if ((mm = p.match(/^\/rest\/people\/(.+)$/))) {
        const x = crm.people.find((y) => y.id === mm[1]);
        if (o.method === 'PATCH' && crm.refusePhones && body.phones) return { statusCode: 400, headers: { 'content-type': 'application/json' }, body: { messages: ['Provided phone number is invalid'] } };
        if (o.method === 'PATCH') { Object.assign(x, body, { updatedAt: new Date(clock.now()).toISOString() }); return ok({ data: { updatePerson: x } }); }
        return x ? ok({ data: { person: x } }) : { statusCode: 404, headers: {}, body: '' };
      }
      const make = (name, key) => { const x = { id: `${key}${++seq}`, ...body, updatedAt: new Date(clock.now()).toISOString() }; crm[name].push(x); return ok({ data: { ['create' + key]: x } }); };
      if (p === '/rest/people' && o.method === 'POST') return make('people', 'Person');
      if (p === '/rest/companies' && o.method === 'GET' && /updatedAt\[gt\]/.test(f)) return rows('companies', after(crm.companies, 'updatedAt'));
      if (p === '/rest/companies' && o.method === 'GET') return rows('companies', crm.companies.filter((c) => f.includes(c.domainName.primaryLinkUrl.replace('https://', ''))));
      if (p === '/rest/companies') return make('companies', 'Company');
      if (p === '/rest/notes') return make('notes', 'Note');
      if (p === '/rest/noteTargets') return make('noteTargets', 'NoteTarget');
      if ((mm = p.match(/^\/rest\/(tasks|opportunities)\/(.+)$/)) && o.method === 'PATCH') {
        const x = crm[mm[1]].find((y) => y.id === mm[2]);
        Object.assign(x, body, { updatedAt: new Date(clock.now()).toISOString() });
        return ok({ data: { update: x } });
      }
      if (p === '/rest/tasks') return make('tasks', 'Task');
      if (p === '/rest/taskTargets') return make('taskTargets', 'TaskTarget');
      if (p === '/rest/workspaceMembers') return rows('workspaceMembers', crm.members);
      if (p === '/rest/messages') {
        const mm2 = f.match(/receivedAt\[gt\]:"([^"]+)"/);
        return rows('messages', crm.messages.filter((x) => Date.parse(x.receivedAt) > Date.parse(mm2[1])).sort((a2, b2) => Date.parse(a2.receivedAt) - Date.parse(b2.receivedAt)));
      }
      if (p === '/rest/messageParticipants' && crm.refuseMail) return { statusCode: 403, headers: { 'content-type': 'application/json' }, body: { messages: ['Forbidden resource'] } };
      if (p === '/rest/calendarEventParticipants' && crm.refuseCalendar) return { statusCode: 403, headers: { 'content-type': 'application/json' }, body: { messages: ['Forbidden resource'] } };
      if (p === '/rest/messageParticipants') return rows('messageParticipants', after(crm.senders, 'createdAt'));
      if (p === '/rest/calendarEventParticipants') return rows('calendarEventParticipants', after(crm.guests, 'createdAt'));
      if (p === '/rest/opportunities' && o.method === 'POST') return make('opportunities', 'Opportunity');
      if (p === '/rest/opportunities' && (mm = f.match(/pointOfContactId\[eq\]:"([^"]+)"/))) return rows('opportunities', crm.opportunities.filter((x) => x.pointOfContactId === mm[1]));
      if (p === '/rest/opportunities') return rows('opportunities', after(crm.opportunities, 'updatedAt').filter((x) => f.includes(`stage[eq]:${x.stage}`)));
      if ((mm = p.match(/^\/rest\/companies\/(.+)$/))) {
        const x = crm.companies.find((c) => c.id === mm[1]);
        if (o.method === 'PATCH') { Object.assign(x, body, { updatedAt: new Date(clock.now()).toISOString() }); return ok({ data: { updateCompany: x } }); }
        return ok({ data: { company: x } });
      }
    }
    if (u.hostname === 'api.anthropic.com' && p === '/v1/messages') {
      ai.calls.push({ key: o.headers['x-api-key'], body });
      if (ai.down) return { statusCode: 500, headers: {}, body: 'down' };
      const input = ai.answer(body.messages[0].content);
      return ok({ content: input ? [{ type: 'tool_use', name: 'signature', input }] : [{ type: 'text', text: '' }] });
    }
    if (u.hostname === 'n8n' && p === '/webhook/assistant-bookings') {
      bk.calls.push({ secret: o.headers['X-Assistant-Secret'], body });
      if (bk.down) return { statusCode: 404, headers: {}, body: 'not found' };
      const slugs = body.slugs.split('|');
      return ok(bk.bookings.filter((b) => slugs.includes(b.event_slug) && (Date.parse(b.createdAt) >= Date.parse(body.since) || Date.parse(b.updatedAt) >= Date.parse(body.since))));
    }
    if (u.hostname === 'mattermost' && p === '/api/v4/posts' && o.method === 'POST') {
      if (chat.down) return { statusCode: 500, headers: {}, body: 'down' };
      chat.posts.push({ auth: o.headers.Authorization, host: o.headers.Host, ...body });
      return ok({ id: `post${chat.posts.length}` });
    }
    if (u.hostname === 'helpdesk') {
      const m = /^\/api\/v1\/contacts\/(\d+)$/.exec(p);
      if (m && o.method === 'GET') return ok({ data: hd.contacts[m[1]] });
      if (m && o.method === 'PUT') {
        const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
        const fields = {};
        for (const [, k, v] of text.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)) fields[k] = v;
        hd.contacts[m[1]] = { id: Number(m[1]), ...fields };
        return ok({ data: hd.contacts[m[1]] });
      }
    }
    throw new Error(`fake: no route for ${o.method} ${o.url}`);
  }
  request.binary = request;
  return { mk, crm, bk, ai, hd, chat, clock, writes, request };
}

function memStore() {
  const s = { files: {}, reports: [] };
  s.load = (name) => (s.files[name] ? JSON.parse(JSON.stringify(s.files[name])) : null);
  s.save = (name, x) => { s.files[name] = JSON.parse(JSON.stringify(x)); };
  s.report = (r) => s.reports.push(r);
  s.tasks = [];
  s.task = (id, at) => s.tasks.push({ id, at });
  return s;
}

const SETTINGS = (crmSync) => ({
  mautic: { url: 'http://mautic-web:80', host: 'mkt.example.com', user: 'mautic-api', password: 'x' },
  twenty: { url: 'http://twenty-server:3000', host: 'crm.example.com', apiKey: 'k' },
  libredesk: { host: 'help.example.com' },
  crmSync: { enabled: true, dryRun: false, forms: '2', segments: '2', minStage: 2, taskStage: 3, assignee: 'sales@example.com', stopCampaigns: '1,7', wonStage: 5, ...crmSync },
});

// Events as the marketing API returns them: details under `details`, ids as text.
const formEvent = (id, contactId, formId, min, name = 'Demo request') => ({
  event: 'form.submitted', eventId: `form.submitted${id}`, contactId: String(contactId), timestamp: at(min), eventLabel: { label: name },
  details: { form: { id: formId, name }, submission: { results: { form_id: String(formId), email: 'x', company_size: '21-50' } } },
});
const click = (id, contactId, min) => ({ event: 'page.hit', eventId: id, contactId: String(contactId), timestamp: at(min), eventLabel: { label: 'Pricing' }, details: { hit: { source: 'email', sourceId: '4', sourceName: 'Intro email', url: 'https://example.com/pricing' } } });
const open = (id, contactId, emailId, min) => ({ event: 'email.read', eventId: `email.read${id}`, contactId: String(contactId), timestamp: at(min), eventLabel: { label: 'Email' }, details: { stat: { email_id: String(emailId) } } });

function harness(crmSync) {
  const a = apps();
  const store = memStore();
  let clock = T0;
  a.clock.now = () => clock;
  const opts = {};
  const pass = () => run({ settings: SETTINGS(crmSync), request: a.request, store, now: () => clock, sleep: async (ms) => { clock += ms; }, ...opts });
  return { ...a, store, pass, opts, tick: (min) => { clock += min * 60000; } };
}

test('a listed form adds the person, a company by domain, and a history note', async () => {
  const h = harness();
  h.mk.contacts[11] = { id: 11, email: 'ana@acme.example', first: 'Ana', last: 'Lee', company: 'Acme', modified: at(-5) };
  h.mk.contacts[12] = { id: 12, email: 'bo@gmail.com', first: 'Bo', modified: at(-5) };
  h.mk.events.push(formEvent(1, 11, 2, -5), formEvent(2, 12, 4, -5, 'Newsletter'));
  const r = await h.pass();
  assert.equal(r.created, 1);
  assert.equal(h.crm.people.length, 1);
  const p = h.crm.people[0];
  assert.equal(p.emails.primaryEmail, 'ana@acme.example');
  assert.equal(p.marketingSource, 'Form: Demo request');
  assert.equal(h.crm.companies[0].domainName.primaryLinkUrl, 'https://acme.example');
  assert.equal(p.companyId, h.crm.companies[0].id);
  assert.equal(h.mk.contacts[11].crm_id, p.id);
  assert.equal(h.crm.notes[0].title, 'Marketing history so far');
  assert.match(h.crm.notes[0].bodyV2.markdown, /Form: Demo request/);
  assert.match(h.crm.notes[0].bodyV2.markdown, /\n  - company_size: 21-50/);
  assert.doesNotMatch(h.crm.notes[0].bodyV2.markdown, /form_id/);
  // Same events again: nothing new.
  h.tick(5);
  await h.pass();
  assert.equal(h.crm.people.length, 1);
  assert.equal(h.crm.notes.length, 1);
});

test('segment members and the minimum stage qualify; others wait in the marketing app', async () => {
  const h = harness();
  h.mk.contacts[21] = { id: 21, email: 'cy@globex.example', modified: at(-1) };
  h.mk.contacts[22] = { id: 22, email: 'di@initech.example', stage: 2, modified: at(-1) };
  h.mk.contacts[23] = { id: 23, email: 'ed@umbrella.example', stage: 1, modified: at(-1) };
  h.mk.contacts[24] = { id: 24, email: 'fi@hooli.example', tags: ['crm'], modified: at(-1) };
  h.mk.segments[2].members.push(21);
  await h.pass();
  const sources = Object.fromEntries(h.crm.people.map((p) => [p.emails.primaryEmail, p.marketingSource]));
  assert.deepEqual(sources, { 'cy@globex.example': 'List: Prospects', 'di@initech.example': 'Stage: Engaged', 'fi@hooli.example': 'Tagged for the CRM' });
});

test('clicks add a note and make someone warm once; opens only count', async () => {
  const h = harness();
  h.mk.contacts[31] = { id: 31, email: 'gil@acme.example', first: 'Gil', modified: at(-30) };
  h.mk.segments[2].members.push(31);
  await h.pass();
  assert.equal(h.crm.tasks.length, 0);
  h.tick(5);
  h.mk.events.push(open(1, 31, 4, 2));
  await h.pass();
  const p = h.crm.people[0];
  assert.equal(p.marketingOpens, 1);
  assert.equal(p.marketingWarm, false);
  assert.equal(h.crm.notes.length, 1, 'no note for an open');
  h.tick(5);
  h.mk.events.push(click('hit9', 31, 7));
  await h.pass();
  assert.equal(p.marketingClicks, 1);
  assert.equal(p.marketingWarm, true);
  assert.equal(h.crm.notes.at(-1).title, 'Clicked a link in "Intro email"');
  assert.equal(h.crm.tasks.length, 1);
  assert.equal(h.crm.tasks[0].title, 'Hot: Gil clicked "Intro email"');
  assert.equal(h.crm.tasks[0].assigneeId, 'm1');
  h.tick(5);
  h.mk.events.push(click('hit10', 31, 12));
  await h.pass();
  assert.equal(p.marketingClicks, 2);
  assert.equal(h.crm.tasks.length, 1, 'one warm task per person');
});

test('a click stays noted once, even when it is still the newest event days later', async () => {
  const h = harness();
  h.mk.contacts[33] = { id: 33, email: 'hal@acme.example', first: 'Hal', modified: at(-30) };
  h.mk.segments[2].members.push(33);
  await h.pass();
  h.tick(5);
  h.mk.events.push(click('hit20', 33, 2));
  await h.pass();
  const clicks = () => h.crm.notes.filter((n) => n.title.startsWith('Clicked')).length;
  assert.equal(clicks(), 1);
  for (let i = 0; i < 4; i++) { h.tick(12 * 60); await h.pass(); }
  assert.equal(clicks(), 1);
});

test('opening two different emails makes someone warm', async () => {
  const h = harness();
  h.mk.contacts[32] = { id: 32, email: 'hal@acme.example', first: 'Hal', modified: at(-30) };
  h.mk.segments[2].members.push(32);
  await h.pass();
  h.tick(5);
  h.mk.events.push(open(1, 32, 4, 2), open(2, 32, 4, 3), open(3, 32, 5, 4));
  await h.pass();
  assert.equal(h.crm.people[0].marketingOpens, 2);
  assert.equal(h.crm.tasks[0].title, 'Hot: Hal opened 2 of your emails');
});

test('reaching the task stage makes one sales-ready task', async () => {
  const h = harness();
  h.mk.contacts[41] = { id: 41, email: 'ivy@acme.example', first: 'Ivy', stage: 2, modified: at(-1) };
  await h.pass();
  assert.equal(h.crm.tasks.length, 0);
  h.tick(5);
  Object.assign(h.mk.contacts[41], { stage: 3, points: 61, modified: at(4) });
  await h.pass();
  assert.equal(h.crm.people[0].marketingStage, 'Sales-ready');
  assert.deepEqual(h.crm.tasks.map((t) => t.title), ['Sales-ready: Ivy']);
  h.tick(5);
  h.mk.contacts[41].modified = at(9);
  await h.pass();
  assert.equal(h.crm.tasks.length, 1);
});

test('a CRM that refuses email or meeting reads reports it and still handles the rest', async () => {
  const h = harness({ timeZone: 'Asia/Tokyo' });
  for (const [id, email] of [[61, 'kim@acme.example'], [63, 'max@acme.example']]) {
    h.mk.contacts[id] = { id, email, first: email.split('@')[0], modified: at(-60) };
    h.mk.leads.push({ campaign_id: '1', lead_id: String(id), manually_removed: '0' });
  }
  await h.pass();
  h.tick(5);
  h.crm.refuseMail = true;
  h.crm.senders.push({ createdAt: at(2), handle: 'kim@acme.example', message: { subject: 'Re: Intro' } });
  h.crm.guests.push({ createdAt: at(3), handle: 'max@acme.example', isOrganizer: false, calendarEvent: { title: 'Product demo', startsAt: at(60 * 24) } });
  const r = await h.pass();
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^read emails from contacts: /);
  assert.deepEqual(h.mk.leads.map((l) => l.manually_removed), ['0', '1']);
  h.crm.refuseMail = false;
  h.crm.refuseCalendar = true;
  h.tick(5);
  const r2 = await h.pass();
  assert.equal(r2.errors.length, 1);
  assert.match(r2.errors[0], /^read meeting guests: /);
  assert.deepEqual(h.mk.leads.map((l) => l.manually_removed), ['1', '1']);
});

test('a form stops the listed series, except the one that form starts', async () => {
  const h = harness();
  h.mk.contacts[51] = { id: 51, email: 'jo@acme.example', first: 'Jo', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '51', manually_removed: '0' }, { campaign_id: '7', lead_id: '51', manually_removed: '0' });
  await h.pass();
  h.tick(5);
  h.mk.events.push(formEvent(5, 51, 2, 3));
  await h.pass();
  assert.deepEqual(h.mk.leads.map((l) => l.manually_removed), ['1', '0']);
  assert.ok(h.mk.contacts[51].tags.includes('event:responded'));
  assert.ok(h.crm.tasks.some((t) => t.title === 'Follow up: Jo filled in Demo request'));
});

test('an email to the team and a booked meeting stop the series; auto-replies and our own people do not', async () => {
  const h = harness({ timeZone: 'Asia/Tokyo' });
  for (const [id, email] of [[61, 'kim@acme.example'], [62, 'lu@acme.example'], [63, 'max@acme.example']]) {
    h.mk.contacts[id] = { id, email, first: email.split('@')[0], modified: at(-60) };
    h.mk.leads.push({ campaign_id: '1', lead_id: String(id), manually_removed: '0' });
  }
  await h.pass();
  h.tick(5);
  h.crm.senders.push(
    { createdAt: at(2), handle: 'kim@acme.example', message: { subject: 'Re: Intro' } },
    { createdAt: at(2), handle: 'lu@acme.example', message: { subject: 'Automatic reply: Intro' } },
    { createdAt: at(2), handle: 'sales@example.com', message: { subject: 'Intro' } },
  );
  h.crm.guests.push({ createdAt: at(3), handle: 'max@acme.example', isOrganizer: false, calendarEvent: { title: 'Product demo', startsAt: at(60 * 24) } });
  const r = await h.pass();
  assert.equal(r.stopped, 2);
  // kim and max weren't in the CRM: the stops made them, and the report counts them.
  assert.equal(r.created, 2);
  const removed = Object.fromEntries(h.mk.leads.map((l) => [l.lead_id, l.manually_removed]));
  assert.deepEqual(removed, { 61: '1', 62: '0', 63: '1' });
  const titles = h.crm.tasks.map((t) => t.title).sort();
  assert.equal(titles.length, 2);
  assert.match(titles[0], /^Demo booked: max, Wed, Nov 25, (2026, )?9:00 PM GMT\+9$/);
  assert.equal(titles[1], 'Follow up: kim replied');
  // A second reply does nothing more.
  h.tick(5);
  h.crm.senders.push({ createdAt: at(7), handle: 'kim@acme.example', message: { subject: 'Re: Intro' } });
  await h.pass();
  assert.equal(h.crm.tasks.length, 2);
});

test('a won opportunity sets the marketing stage', async () => {
  const h = harness();
  h.mk.contacts[71] = { id: 71, email: 'ned@acme.example', modified: at(-60) };
  await h.pass();
  h.tick(5);
  h.crm.opportunities.push({ id: 'o1', stage: 'CUSTOMER', updatedAt: at(2), pointOfContact: { emails: { primaryEmail: 'ned@acme.example' } } });
  h.crm.opportunities.push({ id: 'o2', stage: 'MEETING', updatedAt: at(2), pointOfContact: { emails: { primaryEmail: 'ned@acme.example' } } });
  await h.pass();
  assert.deepEqual(h.mk.stageSet, [[5, 71]]);
});

test('dry run writes nothing anywhere and reports what it would do', async () => {
  const h = harness({ dryRun: true });
  h.mk.contacts[81] = { id: 81, email: 'oz@acme.example', modified: at(-5) };
  h.mk.contacts[82] = { id: 82, email: 'pat@acme.example', first: 'Pat', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '82', manually_removed: '0' });
  h.mk.events.push(formEvent(8, 81, 2, -5));
  const r1 = await h.pass();
  assert.ok(r1.actions.some((x) => x.do === 'create person' && x.email === 'oz@acme.example'));
  h.tick(5);
  h.crm.senders.push({ createdAt: at(1), handle: 'pat@acme.example', message: { subject: 'Re: hi' } });
  const r2 = await h.pass();
  assert.ok(r2.actions.some((x) => x.do === 'stop' && x.email === 'pat@acme.example'));
  assert.ok(!r2.actions.some((x) => x.do === 'create person' && x.email === 'oz@acme.example'), 'reported once');
  assert.deepEqual(h.writes, []);
  assert.deepEqual(Object.keys(h.store.files), ['crmsync-dry-state.json']);
  assert.equal(h.store.reports.length, 2);
});

test('new people beyond the batch wait for the next pass', async () => {
  const h = harness({ batch: 2 });
  for (const id of [91, 92, 93]) { h.mk.contacts[id] = { id, email: `u${id}@acme.example`, modified: at(-1) }; h.mk.segments[2].members.push(id); }
  const r1 = await h.pass();
  assert.equal(r1.created, 2);
  assert.equal(r1.pending, 1);
  h.tick(5);
  const r2 = await h.pass();
  assert.equal(r2.created, 1);
  assert.equal(h.crm.people.length, 3);
});

test('CRM calls: at most the set number a minute, then a wait', async () => {
  let clock = 0;
  const calls = [];
  const call = paced(async () => { calls.push(clock); return 'ok'; }, { now: () => clock, sleep: async (ms) => { clock += ms; }, perMinute: 3 });
  for (let i = 0; i < 7; i++) await call('GET', '/rest/people');
  assert.deepEqual(calls, [0, 0, 0, 60000, 60000, 60000, 120000]);
});

test('CRM calls: a 429 is retried after a wait; one that keeps coming fails', async () => {
  let clock = 0;
  const pace = { now: () => clock, sleep: async (ms) => { clock += ms; } };
  const limited = () => Object.assign(new Error('crm: GET /rest/people -> 429'), { status: 429 });
  let left = 2;
  const flaky = paced(async () => { if (left-- > 0) throw limited(); return 'ok'; }, pace);
  assert.equal(await flaky('GET', '/rest/people'), 'ok');
  assert.equal(clock, 40000);
  const stuck = paced(async () => { throw limited(); }, pace);
  await assert.rejects(stuck('GET', '/rest/people'), /429/);
  const other = paced(async () => { throw Object.assign(new Error('crm: 500'), { status: 500 }); }, pace);
  const t0 = clock;
  await assert.rejects(other('GET', '/rest/people'), /500/);
  assert.equal(clock, t0);
});

test('CRM calls: a wait past the end of the pass stops it', async () => {
  let clock = 0;
  const call = paced(async () => 'ok', { now: () => clock, sleep: async (ms) => { clock += ms; }, perMinute: 1, until: 30000 });
  await call('GET', '/rest/people');
  await assert.rejects(call('GET', '/rest/people'), (e) => e.outOfTime === true);
});

test('a pass stops adding people when its time is up; the rest wait, and no error is raised', async () => {
  const h = harness();
  for (const id of [91, 92, 93]) { h.mk.contacts[id] = { id, email: `u${id}@acme.example`, modified: at(-1) }; h.mk.segments[2].members.push(id); }
  let n = 0;
  const request = h.request;
  h.opts.request = async (o) => { if (o.url.includes('twenty-server') && o.method === 'POST' && o.url.endsWith('/rest/people')) n += 1; if (n > 1) h.tick(3); return request(o); };
  const r1 = await h.pass();
  assert.equal(r1.created, 2);
  assert.equal(r1.later, true);
  assert.equal(r1.pending, 1);
  assert.deepEqual(r1.errors, []);
  delete h.opts.request;
  h.tick(5);
  const r2 = await h.pass();
  assert.equal(r2.created, 1);
  assert.equal(h.crm.people.length, 3);
});

test('a pass that runs out of time keeps what it did and raises no error', async () => {
  const h = harness();
  for (const id of [91, 92]) { h.mk.contacts[id] = { id, email: `u${id}@acme.example`, modified: at(-1) }; h.mk.segments[2].members.push(id); }
  h.opts.passMs = 1;
  const request = h.request;
  let first = true;
  h.opts.request = async (o) => {
    if (o.url.includes('twenty-server') && o.url.includes('/rest/notes') && o.method === 'POST' && first) { first = false; return { statusCode: 429, headers: {}, body: { error: 'RATE_LIMITED' } }; }
    return request(o);
  };
  const r = await h.pass();
  assert.equal(r.later, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.pending, 2);
  delete h.opts.request;
  delete h.opts.passMs;
  h.tick(5);
  const r2 = await h.pass();
  assert.equal(r2.pending, 0);
  assert.equal(h.crm.people.length, 2);
});

test('contacts emailed by a campaign in a listed category are added once; failed sends and other categories are not', async () => {
  const h = harness({ emailedCategories: 'outreach' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send' }, { id: 92, type: 'email.click' }, { id: 93, type: 'email.send' }];
  h.mk.campaigns[10].events = [{ id: 101, type: 'email.send' }];
  const add = (id, email) => { h.mk.contacts[id] = { id, email, modified: at(-600) }; };
  add(41, 'ann@acme.example'); add(42, 'bo@globex.example'); add(43, 'cy@initech.example'); add(44, 'sales@example.com');
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-2) }, { step: 91, email: 'bo@globex.example', sent: at(-2), failed: true },
    { step: 101, email: 'cy@initech.example', sent: at(-2) }, { step: 91, email: 'sales@example.com', sent: at(-2) });
  await h.pass();
  assert.deepEqual(h.crm.people.map((p) => [p.emails.primaryEmail, p.marketingSource]), [['ann@acme.example', 'Emailed: Autumn outreach']]);
  h.tick(5);
  h.mk.sends.push({ step: 93, email: 'ann@acme.example', sent: at(4) });
  add(45, 'di@umbrella.example');
  h.mk.sends.push({ step: 93, email: 'di@umbrella.example', sent: at(4) });
  await h.pass();
  assert.deepEqual(h.crm.people.map((p) => p.emails.primaryEmail), ['ann@acme.example', 'di@umbrella.example']);
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.created, 0);
});

test('a click in an email from a listed campaign makes one call task per email, in place of the warm task', async () => {
  const h = harness({ emailedCategories: 'Outreach', clickCalls: 'yes' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }, { id: 93, type: 'email.send', properties: { email: 52 } }];
  const clickIn = (id, contactId, emailId, name, min) => ({ ...click(id, contactId, min), details: { hit: { source: 'email', sourceId: String(emailId), sourceName: name, url: 'https://example.com/tour' } } });
  const add = (id, email, extra = {}) => { h.mk.contacts[id] = { id, email, modified: at(-600), ...extra }; h.mk.sends.push({ step: 91, email, sent: at(-30) }); };
  add(41, 'ann@acme.example', { first: 'Ann', company: 'Acme', extra: { phone: '+1 555 555 0100' } });
  add(42, 'bo@globex.example', { first: 'Bo' });
  add(44, 'cy@initech.example', { first: 'Cy' });
  h.mk.events.push(clickIn('hit30', 44, 51, 'Outreach 1', -2));
  const calls = () => h.crm.tasks.filter((t) => t.title.startsWith('Call')).map((t) => t.title);
  const hot = () => h.crm.tasks.filter((t) => t.title.startsWith('Hot')).map((t) => t.title);
  await h.pass();
  assert.deepEqual(calls(), ['Call: Cy clicked "Outreach 1"'], 'a click before the person was in the CRM');
  assert.deepEqual(hot(), []);
  h.tick(5);
  h.mk.events.push(clickIn('hit31', 41, 51, 'Outreach 1', 3), clickIn('hit32', 41, 51, 'Outreach 1', 4), click('hit33', 42, 4));
  const r = await h.pass();
  assert.deepEqual(calls(), ['Call: Cy clicked "Outreach 1"', 'Call: Ann (Acme) clicked "Outreach 1"']);
  assert.deepEqual(hot(), ['Hot: Bo clicked "Intro email"'], 'a click in another email still makes the warm task');
  assert.equal(r.tasks, 2);
  const t = h.crm.tasks.find((x) => x.title === 'Call: Ann (Acme) clicked "Outreach 1"');
  assert.match(t.bodyV2.markdown, /Phone: \+1 555 555 0100/);
  assert.match(t.bodyV2.markdown, /Link: https:\/\/example\.com\/tour/);
  assert.equal(t.dueAt, at(5));
  h.tick(5);
  h.mk.events.push(clickIn('hit34', 41, 52, 'Outreach 2', 9));
  await h.pass();
  assert.deepEqual(calls(), ['Call: Cy clicked "Outreach 1"', 'Call: Ann (Acme) clicked "Outreach 1"', 'Call: Ann (Acme) clicked "Outreach 2"']);
  assert.deepEqual(hot(), ['Hot: Bo clicked "Intro email"']);
  h.tick(5);
  await h.pass();
  assert.equal(calls().length, 3);
});

test('clicks within CRM_SYNC_SCANNER_SECONDS of the send make no note, count or task; later clicks do', async () => {
  const h = harness({ emailedCategories: 'Outreach', clickCalls: 'yes' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  const clickIn = (id, contactId, min) => ({ ...click(id, contactId, min), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1', url: 'https://example.com/tour' } } });
  h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
  h.mk.contacts[44] = { id: 44, email: 'cy@initech.example', first: 'Cy', modified: at(-600) };
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-10) }, { step: 91, email: 'cy@initech.example', sent: at(-3) });
  h.mk.events.push(clickIn('hit60', 44, -2));
  const tasks = () => h.crm.tasks.map((t) => t.title);
  const clickNotes = () => h.crm.notes.filter((n) => n.title.startsWith('Clicked')).length;
  await h.pass();
  assert.deepEqual(tasks(), [], 'a new contact whose only click came a minute after the send');
  assert.ok(h.crm.people.some((x) => x.emails.primaryEmail === 'cy@initech.example'), 'still added as emailed');
  h.tick(5);
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(4) });
  h.mk.events.push(clickIn('hit61', 41, 5), clickIn('hit62', 41, 5));
  await h.pass();
  assert.deepEqual(tasks(), [], 'synced contact, clicks a minute after a later send');
  assert.equal(clickNotes(), 0);
  h.tick(10);
  h.mk.events.push(clickIn('hit63', 41, 15));
  await h.pass();
  assert.deepEqual(tasks(), ['Call: Ann clicked "Outreach 1"'], 'eleven minutes after the send');
  assert.equal(clickNotes(), 1);
});

test('CRM_SYNC_SCANNER_SECONDS=0 keeps every click', async () => {
  const h = harness({ emailedCategories: 'Outreach', clickCalls: 'yes', scannerSeconds: '0' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  h.mk.contacts[44] = { id: 44, email: 'cy@initech.example', first: 'Cy', modified: at(-600) };
  h.mk.sends.push({ step: 91, email: 'cy@initech.example', sent: at(-3) });
  h.mk.events.push({ ...click('hit64', 44, -2), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
  await h.pass();
  assert.deepEqual(h.crm.tasks.map((t) => t.title), ['Call: Cy clicked "Outreach 1"']);
});

test('an unsubscribed contact who clicks gets no call or warm task', async () => {
  const h = harness({ emailedCategories: 'Outreach', clickCalls: 'yes' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-30) });
  await h.pass();
  h.tick(5);
  h.mk.contacts[41].dnc = true;
  h.mk.contacts[41].modified = at(4);
  h.mk.events.push({ ...click('hit65', 41, 4), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
  await h.pass();
  assert.deepEqual(h.crm.tasks.map((t) => t.title), []);
});

test('with a chat channel each new task is posted, linking to the task and mentioning the assignee', async () => {
  const CHAT = { clickCalls: 'yes', emailedCategories: 'Outreach', chatChannelId: 'ch1', chatToken: 'tok', chatMention: 'sales', chatHost: 'chat.example.com' };
  const h = harness(CHAT);
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', last: '@channel', company: 'Acme', modified: at(-600), extra: { phone: '+1 555 555 0100' } };
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-30) });
  h.mk.events.push({ ...click('hit50', 41, -2), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach [1]', url: 'https://example.com/tour' } } });
  const r = await h.pass();
  assert.equal(h.crm.tasks.length, 1);
  assert.equal(h.chat.posts.length, 1);
  const post = h.chat.posts[0];
  assert.equal(post.channel_id, 'ch1');
  assert.equal(post.auth, 'Bearer tok');
  assert.equal(post.host, 'chat.example.com');
  assert.deepEqual(post.props, { remove_link_preview: 'true' });
  const task = h.crm.tasks[0];
  const lines = post.message.split('\n');
  assert.equal(lines[0], `**[Call: Ann @\u200bchannel (Acme) clicked "Outreach 1"](https://crm.example.com/object/task/${task.id})**`);
  assert.equal(lines[1], 'For @sales');
  assert.match(post.message, /Phone: \+1 555 555 0100/);
  assert.doesNotMatch(post.message, /@channel/);
  assert.deepEqual(r.errors, []);
});

test('each task the sync makes is kept for the outstanding tasks email; dry run keeps none', async () => {
  for (const dryRun of [false, true]) {
    const h = harness({ clickCalls: 'yes', emailedCategories: 'Outreach', dryRun });
    h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
    h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
    h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-30) });
    h.mk.events.push({ ...click('hit53', 41, -2), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
    await h.pass();
    assert.deepEqual(h.store.tasks.map((x) => x.id), dryRun ? [] : h.crm.tasks.map((x) => x.id));
  }
});

test('anyone in the CRM with a work email and no company is linked to one; personal emails are not', async () => {
  const h = harness({});
  h.crm.companies.push({ id: 'co1', name: 'Acme', domainName: { primaryLinkUrl: 'https://acme.example' }, updatedAt: at(-60) });
  const person = (id, email, extra = {}) => ({ id, name: { firstName: id, lastName: '' }, emails: { primaryEmail: email }, updatedAt: at(-30), ...extra });
  h.crm.people.push(person('byhand', 'ann@acme.example'), person('assistant', 'bo@globex.example'), person('gmail', 'cy@gmail.com'),
    person('linked', 'di@acme.example', { companyId: 'co1' }), person('noemail', ''));
  const r = await h.pass();
  const co = (id) => h.crm.people.find((x) => x.id === id).companyId;
  assert.equal(co('byhand'), 'co1', 'existing company by domain');
  const globex = h.crm.companies.find((c) => c.id === co('assistant'));
  assert.ok(globex, 'a company is made for a new domain');
  assert.equal(co('gmail'), undefined);
  assert.equal(co('noemail'), undefined);
  assert.equal(co('linked'), 'co1');
  assert.deepEqual(r.errors, []);
  // Someone who clears the company keeps it cleared; a new work email is linked again.
  const made = h.crm.companies.length;
  h.tick(5);
  Object.assign(h.crm.people.find((x) => x.id === 'byhand'), { companyId: null, updatedAt: new Date(T0 + 5 * 60000).toISOString() });
  await h.pass();
  assert.equal(co('byhand'), null);
  h.tick(5);
  Object.assign(h.crm.people.find((x) => x.id === 'byhand'), { emails: { primaryEmail: 'ann@globex.example' }, updatedAt: new Date(T0 + 10 * 60000).toISOString() });
  await h.pass();
  assert.equal(co('byhand'), globex.id);
  assert.equal(h.crm.companies.length, made, 'no second company for the same domain');
});

test('linking companies in dry run only reports', async () => {
  const h = harness({ dryRun: true });
  h.crm.people.push({ id: 'byhand', name: { firstName: 'Ann' }, emails: { primaryEmail: 'ann@acme.example' }, updatedAt: at(-30) });
  const r = await h.pass();
  assert.equal(h.crm.people[0].companyId, undefined);
  assert.equal(h.crm.companies.length, 0);
  assert.ok(r.actions.some((a) => a.do === 'link company' && a.person === 'byhand'));
});

test('a failed chat post keeps the task and shows in the report; dry run posts nothing', async () => {
  const CHAT = { clickCalls: 'yes', emailedCategories: 'Outreach', chatChannelId: 'ch1', chatToken: 'tok' };
  for (const dryRun of [false, true]) {
    const h = harness({ ...CHAT, dryRun });
    h.chat.down = !dryRun;
    h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
    h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
    h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-30) });
    h.mk.events.push({ ...click('hit51', 41, -2), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
    const r = await h.pass();
    assert.equal(h.chat.posts.length, 0);
    if (dryRun) {
      assert.equal(h.crm.tasks.length, 0);
      assert.ok(r.actions.some((a) => a.do === 'chat post'));
    } else {
      assert.equal(h.crm.tasks.length, 1);
      assert.equal(r.errors.length, 1);
      assert.match(r.errors[0], /^chat post: /);
    }
  }
});

test('without a chat channel nothing is posted', async () => {
  const h = harness({ clickCalls: 'yes', emailedCategories: 'Outreach', chatToken: 'tok' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-30) });
  h.mk.events.push({ ...click('hit52', 41, -2), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
  await h.pass();
  assert.equal(h.crm.tasks.length, 1);
  assert.equal(h.chat.posts.length, 0);
});

test('without CRM_SYNC_CLICK_CALLS a click in a listed campaign makes the warm task only', async () => {
  const h = harness({ emailedCategories: 'Outreach' });
  h.mk.campaigns[9].events = [{ id: 91, type: 'email.send', properties: { email: 51 } }];
  h.mk.contacts[41] = { id: 41, email: 'ann@acme.example', first: 'Ann', modified: at(-600) };
  h.mk.sends.push({ step: 91, email: 'ann@acme.example', sent: at(-3) });
  await h.pass();
  h.tick(5);
  h.mk.events.push({ ...click('hit40', 41, 3), details: { hit: { source: 'email', sourceId: '51', sourceName: 'Outreach 1' } } });
  await h.pass();
  assert.deepEqual(h.crm.tasks.map((t) => t.title), ['Hot: Ann clicked "Outreach 1"']);
});

test('help desk webhook: checks the signature, then stops the series', async () => {
  const a = apps();
  a.mk.contacts[95] = { id: 95, email: 'quinn@acme.example', first: 'Quinn' };
  a.mk.leads.push({ campaign_id: '1', lead_id: '95', manually_removed: '0' });
  const settings = SETTINGS({ secret: 's3cret' });
  const body = JSON.stringify({ event: 'message.created', payload: { type: 'incoming', sender_type: 'contact', private: false, author: { email: 'Quinn@acme.example' }, conversation_uuid: 'c-1' } });
  const bytes = new TextEncoder().encode(body);
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(bytes).digest('hex');
  const bad = await handle({ settings, crypto, bytes, headers: { 'x-libredesk-signature': 'sha256=00' }, request: a.request, now: () => T0 });
  assert.equal(bad.skipped, 'bad signature');
  const good = await handle({ settings, crypto, bytes, headers: { 'x-libredesk-signature': sig }, request: a.request, now: () => T0 });
  assert.deepEqual(good.stopped, ['Spring outreach']);
  assert.equal(a.crm.tasks[0].title, 'Follow up: Quinn replied');
  assert.match(a.crm.tasks[0].bodyV2.markdown, /https:\/\/help\.example\.com\/inboxes\/all\/conversation\/c-1/);
});

test('help desk webhook: a contact named after their email gets the marketing name', async () => {
  const a = apps();
  a.mk.contacts[99] = { id: 99, email: 'jo.smith+web@acme.example', first: 'Jo', last: 'Smith' };
  a.hd.contacts[7] = { id: 7, first_name: 'Jo.smith+web', last_name: '', email: 'jo.smith+web@acme.example', avatar_url: '/uploads/a.png', country: 'CA' };
  const settings = { ...SETTINGS({ secret: 's' }), libredesk: { url: 'http://helpdesk:9000', host: 'help.example.com', token: 'k:s' } };
  const send = async (author) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ event: 'message.created', payload: { type: 'incoming', sender_type: 'contact', private: false, author } }));
    const sig = 'sha256=' + crypto.createHmac('sha256', 's').update(bytes).digest('hex');
    return handle({ settings, crypto, bytes, headers: { 'x-libredesk-signature': sig }, request: a.request, now: () => T0 });
  };
  const r = await send({ id: 7, first_name: 'Jo.smith+web', last_name: '', email: 'jo.smith+web@acme.example' });
  assert.ok(r.actions.some((x) => x.did === 'name help desk contact' && x.name === 'Jo Smith'));
  assert.deepEqual(a.hd.contacts[7], { id: 7, first_name: 'Jo', last_name: 'Smith', email: 'jo.smith+web@acme.example', country: 'CA', avatar_url: '/uploads/a.png' });
  // A name someone typed is left alone.
  a.hd.contacts[8] = { id: 8, first_name: 'Joanne', last_name: '', email: 'jo.smith+web@acme.example' };
  await send({ id: 8, first_name: 'Joanne', last_name: '', email: 'jo.smith+web@acme.example' });
  assert.equal(a.hd.contacts[8].first_name, 'Joanne');
  assert.ok(!a.writes.includes('PUT /api/v1/contacts/8'));
});

test('help desk names: only a name made from the email counts', () => {
  assert.ok(namedFromEmail({ first_name: 'Jo.smith+web', last_name: '' }, 'jo.smith+web@acme.example'));
  assert.ok(!namedFromEmail({ first_name: 'Jo.smith+web', last_name: 'X' }, 'jo.smith+web@acme.example'));
  assert.ok(!namedFromEmail({ first_name: 'Jo', last_name: '' }, 'jo.smith+web@acme.example'));
});

test('auto-reply detection', () => {
  assert.ok(N.isAuto('Automatic reply: Intro', 'a@x.example'));
  assert.ok(N.isAuto('Out of Office: back Monday', 'a@x.example'));
  assert.ok(N.isAuto('Re: Intro', 'no-reply@x.example'));
  assert.ok(!N.isAuto('Re: Intro', 'a@x.example'));
  assert.ok(!N.isAuto('Automation question', 'a@x.example'));
});

test('a reply whose subject the CRM hides still stops the series, and the task says so', async () => {
  const h = harness();
  h.mk.contacts[96] = { id: 96, email: 'rae@acme.example', first: 'Rae', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '96', manually_removed: '0' });
  await h.pass();
  h.tick(5);
  h.crm.senders.push({ createdAt: at(2), handle: 'rae@acme.example', message: { subject: N.HIDDEN } });
  h.crm.guests.push({ createdAt: at(2), handle: 'rae@acme.example', isOrganizer: false, calendarEvent: { title: N.HIDDEN, startsAt: at(60) } });
  await h.pass();
  assert.equal(h.mk.leads[0].manually_removed, '1');
  assert.equal(h.crm.tasks.length, 1);
  assert.match(h.crm.tasks[0].bodyV2.markdown, /subject is hidden/);
  assert.doesNotMatch(h.crm.tasks[0].bodyV2.markdown, /FIELD_RESTRICTED/);
});

test('a stage change qualifies someone even when the contact itself looks unchanged', async () => {
  const h = harness();
  h.mk.contacts[97] = { id: 97, email: 'sam@acme.example', modified: at(-60) };
  await h.pass();
  h.tick(5);
  h.mk.contacts[97].stage = 2;
  h.mk.events.push({ event: 'stage.changed', eventId: 'stage.changed9', contactId: '97', timestamp: at(3), eventLabel: { label: '2: Engaged' }, details: { log: {} } });
  await h.pass();
  assert.equal(h.crm.people[0].marketingSource, 'Stage: Engaged');
  assert.match(h.crm.notes[0].bodyV2.markdown, /Stage: Engaged/);
});

test('people added by a stop are linked at once; customers get no sales-ready task', async () => {
  const h = harness();
  h.mk.contacts[98] = { id: 98, email: 'tia@acme.example', first: 'Tia', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '98', manually_removed: '0' });
  await h.pass();
  h.tick(5);
  h.crm.senders.push({ createdAt: at(2), handle: 'tia@acme.example', message: { subject: 'Re: hi' } });
  await h.pass();
  assert.equal(h.store.files['crmsync-state.json'].synced[98], h.crm.people[0].id);
  assert.equal(h.crm.people[0].marketingOpens, 0);
  h.tick(5);
  h.mk.contacts[98].stage = 5;
  h.mk.events.push(click('hit98', 98, 12), { event: 'stage.changed', eventId: 'stage.changed98', contactId: '98', timestamp: at(12), eventLabel: { label: '5: Customer' }, details: {} });
  await h.pass();
  assert.equal(h.crm.people[0].marketingStage, 'Customer');
  assert.ok(h.crm.notes.some((n) => n.title.startsWith('Clicked')));
  assert.ok(!h.crm.tasks.some((t) => t.title.startsWith('Sales-ready')));
});

test('campaigns in a stop category stop too, others in no list stay', async () => {
  const h = harness({ stopCategories: 'outreach , Partners' });
  h.mk.contacts[99] = { id: 99, email: 'uma@acme.example', first: 'Uma', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '9', lead_id: '99', manually_removed: '0' }, { campaign_id: '10', lead_id: '99', manually_removed: '0' });
  await h.pass();
  h.tick(5);
  h.crm.senders.push({ createdAt: at(2), handle: 'uma@acme.example', message: { subject: 'Re: hi' } });
  await h.pass();
  assert.deepEqual(h.mk.leads.map((l) => l.manually_removed), ['1', '0']);
  assert.match(h.crm.tasks[0].bodyV2.markdown, /while in Autumn outreach\./);
});

test('a full name in the first-name field is split for the CRM', () => {
  const { crmName } = require('../crmsync/people.js');
  assert.deepEqual(crmName({ firstName: 'Ana Maria Lee', lastName: '', email: 'a@x.example' }), { firstName: 'Ana', lastName: 'Maria Lee' });
  assert.deepEqual(crmName({ firstName: 'Ana', lastName: 'Lee', email: 'a@x.example' }), { firstName: 'Ana', lastName: 'Lee' });
  assert.deepEqual(crmName({ firstName: 'Ana', lastName: '', email: 'a@x.example' }), { firstName: 'Ana', lastName: '' });
  assert.deepEqual(crmName({ firstName: '', lastName: '', email: 'bo@x.example' }), { firstName: 'bo', lastName: '' });
});

// A booking as the booking workflow returns it.
const booking = (uid, email, min, extra = {}) => ({
  id: Number(uid.replace(/\D/g, '')) || 1, uid, createdAt: at(min), updatedAt: null, status: 'accepted', startTime: at(min + 60 * 24), endTime: at(min + 60 * 24 + 30),
  title: 'Product demo between Sam and Guest', event_slug: 'product-demo', event_title: 'Product demo', host_name: 'Sam Seller', host_email: 'sales@example.com',
  attendees: [{ name: 'Ana Maria Lee', email }], responses: { name: 'Ana Maria Lee', email, notes: 'We have 40 staff', company_size: '21-50' }, ...extra,
});
const DEALS = { dealBookings: 'product-demo', demoStage: 4, bookingsSecret: 's3cret' };
const withDemoStage = (h) => h.mk.stages.splice(3, 0, { id: 4, name: 'Demo booked', weight: 40 });

test('a booking on a listed page: contact, person, company, opportunity, demo stage and one task', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.mk.contacts[30] = { id: 30, email: 'ana@globex.example', first: 'Ana', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '30', manually_removed: '0' });
  h.crm.companies.push({ id: 'co1', name: 'Globex', domainName: { primaryLinkUrl: 'https://globex.example' } });
  h.bk.bookings.push(booking('b1', 'ana@globex.example', 1));
  h.bk.bookings.push(booking('b2', 'nobody@acme.example', 1, { event_slug: 'office-hours', event_title: 'Office hours' }));
  h.tick(5);
  const r = await h.pass();
  assert.deepEqual(r.bookings, { handled: 1, deals: 1, cancelled: 0, handedOver: 0 });
  assert.equal(r.created, 1);
  assert.equal(h.bk.calls[0].secret, 's3cret');
  assert.equal(h.bk.calls[0].body.slugs, 'product-demo');
  const p = h.crm.people.find((x) => x.emails.primaryEmail === 'ana@globex.example');
  assert.equal(p.marketingSource, 'Booking: Product demo');
  assert.equal(h.crm.opportunities.length, 1);
  const o = h.crm.opportunities[0];
  assert.deepEqual([o.name, o.stage, o.pointOfContactId, o.companyId], ['Globex – Product demo', 'MEETING', p.id, 'co1']);
  const dealNote = h.crm.notes.find((n) => n.title === 'Booking: Product demo');
  assert.match(dealNote.bodyV2.markdown, /- notes: We have 40 staff/);
  assert.ok(h.crm.noteTargets.some((t) => t.noteId === dealNote.id && t.targetOpportunityId === o.id));
  assert.deepEqual(h.mk.stageSet, [[4, 30]]);
  assert.equal(h.mk.leads[0].manually_removed, '1');
  const tasks = h.crm.tasks.filter((t) => /^Demo booked: Ana/.test(t.title));
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].bodyV2.markdown, /Stopped: Spring outreach/);
  assert.match(tasks[0].bodyV2.markdown, /New opportunity: Globex – Product demo/);
  assert.equal(h.crm.tasks.length, 1);
  assert.ok(!h.crm.people.some((x) => x.emails.primaryEmail === 'nobody@acme.example'));
  // The same booking again, and its calendar event: nothing new.
  h.crm.guests.push({ createdAt: at(6), handle: 'ana@globex.example', isOrganizer: false, calendarEvent: { title: 'Product demo', startsAt: at(1 + 60 * 24) } });
  h.tick(5);
  await h.pass();
  assert.equal(h.crm.opportunities.length, 1);
  assert.equal(h.crm.tasks.length, 1);
});

test('a booking from someone new makes the marketing contact, with a split name', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.bk.bookings.push(booking('b3', 'ana.lee@gmail.com', 1));
  h.tick(5);
  assert.equal((await h.pass()).created, 1);
  const c = Object.values(h.mk.contacts).find((x) => x.email === 'ana.lee@gmail.com');
  assert.deepEqual([c.first, c.last], ['Ana', 'Maria Lee']);
  assert.equal(h.crm.opportunities[0].name, 'Ana Maria Lee – Product demo');
  assert.deepEqual(h.mk.stageSet, [[4, c.id]]);
});

test('no new opportunity for a customer or someone with an open one; the task still comes', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.mk.contacts[31] = { id: 31, email: 'cy@acme.example', first: 'Cy', stage: 5, modified: at(-60) };
  h.mk.contacts[32] = { id: 32, email: 'di@acme.example', first: 'Di', modified: at(-60) };
  h.crm.people.push({ id: 'pd', name: { firstName: 'Di' }, emails: { primaryEmail: 'di@acme.example' }, marketingId: 32 });
  h.crm.opportunities.push({ id: 'o1', name: 'Acme – annual plan', stage: 'PROPOSAL', pointOfContactId: 'pd', updatedAt: at(-60) });
  h.bk.bookings.push(booking('b4', 'cy@acme.example', 1), booking('b5', 'di@acme.example', 1));
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.bookings.deals, 0);
  assert.equal(h.crm.opportunities.length, 1);
  assert.equal(h.crm.tasks.length, 2);
  assert.match(h.crm.tasks.find((t) => /Cy/.test(t.title)).bodyV2.markdown, /Already a customer/);
  assert.match(h.crm.tasks.find((t) => /Di/.test(t.title)).bodyV2.markdown, /Open opportunity: Acme – annual plan/);
  // Customer stays at Customer; Di moves to the demo stage.
  assert.deepEqual(h.mk.stageSet, [[4, 32]]);
});

test('a lost opportunity is closed: booking again opens a new one', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.mk.contacts[33] = { id: 33, email: 'eve@acme.example', first: 'Eve', modified: at(-60) };
  h.crm.people.push({ id: 'pe', name: { firstName: 'Eve' }, emails: { primaryEmail: 'eve@acme.example' }, marketingId: 33 });
  h.crm.opportunities.push({ id: 'o1', name: 'Acme – Product demo', stage: 'LOST', pointOfContactId: 'pe', updatedAt: at(-60) });
  h.bk.bookings.push(booking('b8', 'eve@acme.example', 1));
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.bookings.deals, 1);
  assert.equal(h.crm.opportunities.length, 2);
  assert.equal(h.crm.opportunities[1].stage, 'MEETING');
  assert.match(h.crm.tasks[0].bodyV2.markdown, /New opportunity/);
});

test('a cancelled booking adds a note to the open opportunity', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.bk.bookings.push(booking('b6', 'ana@globex.example', 1));
  h.tick(5);
  await h.pass();
  Object.assign(h.bk.bookings[0], { status: 'cancelled', updatedAt: at(7) });
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.bookings.cancelled, 1);
  const n = h.crm.notes.find((x) => x.title === 'Booking cancelled: Product demo');
  assert.ok(h.crm.noteTargets.some((t) => t.noteId === n.id && t.targetOpportunityId === h.crm.opportunities[0].id));
  assert.equal(h.crm.opportunities.length, 1);
});

test('a shared page: the task and the new opportunity belong to whoever holds the booking', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.crm.members.push({ id: 'm2', userEmail: 'alex@example.com' });
  h.bk.bookings.push(booking('b9', 'ana@globex.example', 1, { scheduling_type: 'ROUND_ROBIN', host_name: 'Alex', host_email: 'alex@example.com' }));
  h.tick(5);
  await h.pass();
  assert.equal(h.crm.tasks[0].assigneeId, 'm2');
  assert.equal(h.crm.opportunities[0].ownerId, 'm2');
});

test('a page for one person keeps the usual assignee and sets no owner', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.crm.members.push({ id: 'm2', userEmail: 'alex@example.com' });
  h.bk.bookings.push(booking('b10', 'ana@globex.example', 1, { host_name: 'Alex', host_email: 'alex@example.com' }));
  h.tick(5);
  await h.pass();
  assert.equal(h.crm.opportunities[0].ownerId, undefined);
  assert.notEqual(h.crm.tasks[0].assigneeId, 'm2');
});

test('a booking handed to someone else moves its task and opportunity to them, with a note', async () => {
  const h = harness(DEALS);
  withDemoStage(h);
  h.crm.members.push({ id: 'm2', userEmail: 'alex@example.com' }, { id: 'm3', userEmail: 'sam@example.com' });
  h.bk.bookings.push(booking('b11', 'ana@globex.example', 1, { scheduling_type: 'ROUND_ROBIN', host_name: 'Alex', host_email: 'alex@example.com' }));
  h.tick(5);
  await h.pass();
  Object.assign(h.bk.bookings[0], { host_name: 'Sam', host_email: 'sam@example.com', updatedAt: at(7) });
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.bookings.handedOver, 1);
  assert.equal(h.crm.tasks.length, 1);
  assert.equal(h.crm.tasks[0].assigneeId, 'm3');
  assert.equal(h.crm.opportunities[0].ownerId, 'm3');
  const n = h.crm.notes.find((x) => x.title === 'Booking handed to Sam');
  assert.match(n.bodyV2.markdown, /moved from alex@example.com to Sam \(sam@example.com\)/);
  assert.ok(h.crm.noteTargets.some((t) => t.noteId === n.id && t.targetOpportunityId === h.crm.opportunities[0].id));
  // Seen again unchanged: nothing more.
  h.tick(5);
  assert.equal((await h.pass()).bookings.handedOver, 0);
});

test('bookings: dry run writes nothing; no access or a missing workflow skips without failing the pass', async () => {
  const h = harness({ ...DEALS, dryRun: true });
  withDemoStage(h);
  h.bk.bookings.push(booking('b7', 'ana@globex.example', 1));
  h.tick(5);
  const r = await h.pass();
  assert.equal(r.bookings.deals, 1);
  assert.ok(r.actions.some((a) => a.do === 'create opportunity'));
  assert.deepEqual(h.writes.filter((w) => !w.includes('/webhook/')), []);
  const off = harness({ dealBookings: 'product-demo' });
  assert.match((await off.pass()).bookings, /^off/);
  const down = harness(DEALS);
  down.bk.down = true;
  const d = await down.pass();
  assert.match(d.bookings, /^skipped/);
  assert.deepEqual(d.errors, []);
});

// Type and status: Buyer/Supplier types from the marketing field "kind"; segment 2 means Supplier.
const KINDS = { statusReady: true, typeReady: true, types: 'Buyer,Supplier', typeField: 'kind', segmentTypes: '2:Supplier' };
const personBy = (h, email) => h.crm.people.find((x) => x.emails.primaryEmail === email);

test('type and status: a new person gets their marketing type and Lead; a new company Lead and the type', async () => {
  const h = harness(KINDS);
  h.mk.contacts[40] = { id: 40, email: 'ana@acme.example', first: 'Ana', extra: { kind: 'Buyer' }, modified: at(-5) };
  h.mk.events.push(formEvent(40, 40, 2, -5));
  await h.pass();
  const p = personBy(h, 'ana@acme.example');
  assert.deepEqual([p.contactType, p.relationshipStatus], ['BUYER', 'LEAD']);
  assert.deepEqual([h.crm.companies[0].relationshipStatus, h.crm.companies[0].contactType], ['LEAD', 'BUYER']);
});

test('type: a CRM edit goes to marketing, a marketing edit to the CRM, and neither echoes', async () => {
  const h = harness(KINDS);
  h.mk.contacts[41] = { id: 41, email: 'bo@gmail.com', first: 'Bo', extra: { kind: 'Buyer' }, modified: at(-5) };
  h.mk.events.push(formEvent(41, 41, 2, -5));
  await h.pass();
  const p = personBy(h, 'bo@gmail.com');
  // CRM side changes.
  h.tick(5);
  Object.assign(p, { contactType: 'SUPPLIER', updatedAt: at(4) });
  await h.pass();
  assert.equal(h.mk.contacts[41].extra.kind, 'Supplier');
  // Quiet pass: no writes.
  h.tick(5);
  const before = h.writes.length;
  await h.pass();
  assert.deepEqual(h.writes.slice(before), []);
  // Marketing side changes (a person's edit bumps the contact's modified time).
  h.tick(5);
  Object.assign(h.mk.contacts[41], { extra: { kind: 'Buyer' }, modified: at(19) });
  await h.pass();
  assert.equal(p.contactType, 'BUYER');
});

test('type: when both sides changed, the newer edit wins; clearing in the CRM clears marketing', async () => {
  const h = harness(KINDS);
  h.mk.contacts[42] = { id: 42, email: 'cy@gmail.com', first: 'Cy', extra: { kind: 'Buyer' }, modified: at(-5) };
  h.mk.events.push(formEvent(42, 42, 2, -5));
  await h.pass();
  const p = personBy(h, 'cy@gmail.com');
  h.tick(10);
  // Both changed since the last pass: cleared in the CRM at +1, Supplier in marketing at +2.
  Object.assign(p, { contactType: null, updatedAt: at(1) });
  Object.assign(h.mk.contacts[42], { extra: { kind: 'Supplier' }, modified: at(2) });
  await h.pass();
  assert.equal(p.contactType, 'SUPPLIER');
  assert.equal(h.mk.contacts[42].extra.kind, 'Supplier');
  h.tick(5);
  Object.assign(p, { contactType: null, updatedAt: at(14) });
  await h.pass();
  assert.equal(h.mk.contacts[42].extra.kind, '');
});

test('type: a listed segment sets the type on both sides when marketing has none, and not again after a clear', async () => {
  const h = harness(KINDS);
  h.mk.contacts[43] = { id: 43, email: 'di@gmail.com', first: 'Di', modified: at(-5) };
  h.mk.segments[2].members.push(43);
  await h.pass();
  const p = personBy(h, 'di@gmail.com');
  assert.equal(p.contactType, 'SUPPLIER');
  assert.equal(h.mk.contacts[43].extra.kind, 'Supplier');
  h.tick(5);
  Object.assign(p, { contactType: null, updatedAt: at(4) });
  await h.pass();
  assert.equal(h.mk.contacts[43].extra.kind, '');
  h.tick(5);
  await h.pass();
  assert.equal(p.contactType, null);
});

test('status: a company set to Customer moves its people to Customer, the won stage and out of the series, with no task', async () => {
  const h = harness(KINDS);
  h.crm.companies.push({ id: 'co9', name: 'Globex', domainName: { primaryLinkUrl: 'https://globex.example' }, relationshipStatus: 'LEAD', updatedAt: at(-60) });
  h.mk.contacts[44] = { id: 44, email: 'eve@globex.example', first: 'Eve', modified: at(-5) };
  h.mk.events.push(formEvent(44, 44, 2, -5));
  h.mk.leads.push({ campaign_id: '1', lead_id: '44', manually_removed: '0' });
  await h.pass();
  const p = personBy(h, 'eve@globex.example');
  assert.equal(p.companyId, 'co9');
  assert.equal(p.relationshipStatus, 'LEAD');
  h.tick(5);
  Object.assign(h.crm.companies[0], { relationshipStatus: 'CUSTOMER', updatedAt: at(4) });
  const tasks = h.crm.tasks.length;
  await h.pass();
  assert.equal(p.relationshipStatus, 'CUSTOMER');
  assert.deepEqual(h.mk.stageSet, [[5, 44]]);
  assert.equal(h.mk.leads[0].manually_removed, '1');
  assert.ok(h.mk.contacts[44].tags.includes('event:customer'));
  assert.equal(h.crm.tasks.length, tasks);
  h.tick(5);
  const before = h.writes.length;
  await h.pass();
  assert.deepEqual(h.writes.slice(before), []);
});

test('status: reaching the won stage in marketing makes the person and their company Customer', async () => {
  const h = harness(KINDS);
  h.crm.companies.push({ id: 'co8', name: 'Initech', domainName: { primaryLinkUrl: 'https://initech.example' }, relationshipStatus: 'LEAD', updatedAt: at(-60) });
  h.mk.contacts[45] = { id: 45, email: 'fay@initech.example', first: 'Fay', modified: at(-5) };
  h.mk.events.push(formEvent(45, 45, 2, -5));
  await h.pass();
  h.tick(5);
  Object.assign(h.mk.contacts[45], { stage: 5, modified: at(4) });
  await h.pass();
  assert.equal(personBy(h, 'fay@initech.example').relationshipStatus, 'CUSTOMER');
  assert.equal(h.crm.companies[0].relationshipStatus, 'CUSTOMER');
  assert.deepEqual(h.mk.stageSet, []);
});

test('status: Customer set on the CRM person moves marketing up; Former customer does not move it down', async () => {
  const h = harness(KINDS);
  h.mk.contacts[46] = { id: 46, email: 'gus@gmail.com', first: 'Gus', modified: at(-5) };
  h.mk.events.push(formEvent(46, 46, 2, -5));
  await h.pass();
  const p = personBy(h, 'gus@gmail.com');
  h.tick(5);
  Object.assign(p, { relationshipStatus: 'CUSTOMER', updatedAt: at(4) });
  await h.pass();
  assert.deepEqual(h.mk.stageSet, [[5, 46]]);
  h.mk.contacts[46].stage = 5;
  h.tick(5);
  Object.assign(p, { relationshipStatus: 'FORMER_CUSTOMER', updatedAt: at(9) });
  await h.pass();
  assert.deepEqual(h.mk.stageSet, [[5, 46]]);
  assert.equal(p.relationshipStatus, 'FORMER_CUSTOMER');
});

test('status: a won opportunity makes its company Customer', async () => {
  const h = harness(KINDS);
  h.mk.contacts[47] = { id: 47, email: 'hal@umbrella.example', first: 'Hal', modified: at(-5) };
  h.crm.companies.push({ id: 'co7', name: 'Umbrella', domainName: { primaryLinkUrl: 'https://umbrella.example' }, relationshipStatus: 'LEAD', updatedAt: at(-60) });
  h.crm.people.push({ id: 'px', name: { firstName: 'Hal' }, emails: { primaryEmail: 'hal@umbrella.example' }, marketingId: 47, updatedAt: at(-60) });
  h.crm.opportunities.push({ id: 'o7', stage: 'CUSTOMER', companyId: 'co7', updatedAt: at(10), pointOfContact: { id: 'px', marketingId: 47, emails: { primaryEmail: 'hal@umbrella.example' } } });
  h.tick(5);
  const r = await h.pass();
  assert.deepEqual(r.errors, []);
  assert.equal(h.crm.companies[0].relationshipStatus, 'CUSTOMER');
  assert.equal(h.crm.people[0].relationshipStatus, 'CUSTOMER');
});

// Email signatures: a message from a CRM person, and what Claude reads from it.
const SIG = { anthropicKey: 'ak' };
const mail = (id, pid, email, min, text, subject = 'Re: your quote') => ({
  id, subject, text, receivedAt: at(min), messageParticipants: [{ role: 'FROM', handle: email, personId: pid }, { role: 'TO', handle: 'sales@example.com', workspaceMemberId: 'm1' }],
});
const BODY = 'Thanks, that works for us.\n\nAna Lee\nOperations Manager\nGlobex\nDirect: +1 212 555 0100\nOffice: +1 212 555 0199\nFax: 212 555 0198\n'
  + 'linkedin.com/in/ana-lee-123.\nhttps://www.linkedin.com/company/globex\nhttps://facebook.com/globex/\nhttps://www.instagram.com/explore/tags/globex/\nwww.globex.example.\n\n'
  + 'On Mon, Nov 24, 2026 at 9:00 AM Sam Seller <sales@example.com> wrote:\n> Hi Ana\n> Sam Seller\n> Sales Director\n> +1 312 555 0111';
const ANSWER = {
  job_title: 'Operations Manager', city: null, company_name: 'Globex',
  phones: [{ number: '+1 212 555 0100', label: 'direct' }, { number: '+1 212 555 0199', label: 'office' }, { number: '212 555 0198', label: 'fax' }],
  urls: ['linkedin.com/in/ana-lee-123.', 'https://www.linkedin.com/company/globex', 'https://facebook.com/globex/', 'https://www.instagram.com/explore/tags/globex/', 'www.globex.example.'],
};
function sigHarness(extra = {}) {
  const h = harness({ ...SIG, ...extra });
  h.crm.companies.push({ id: 'cg', name: 'Globex', domainName: { primaryLinkUrl: '' }, updatedAt: at(-60) });
  h.crm.people.push({ id: 'pa', name: { firstName: 'Ana', lastName: 'Lee' }, emails: { primaryEmail: 'ana@globex.example' }, companyId: 'cg', jobTitle: '', city: '', phones: { primaryPhoneNumber: '' }, linkedinLink: { primaryLinkUrl: '' }, marketingId: 50, updatedAt: at(-60) });
  h.mk.contacts[50] = { id: 50, email: 'ana@globex.example', first: 'Ana', modified: at(-60) };
  h.ai.answer = () => ANSWER;
  return h;
}

test('signature: fills empty person, company and marketing fields, and notes what it filled', async () => {
  const h = sigHarness();
  h.crm.messages.push(mail('e1', 'pa', 'ana@globex.example', -30, BODY));
  const r = await h.pass();
  assert.deepEqual(r.signatures, { people: 1, filled: 1, noted: 0 });
  assert.equal(h.ai.calls[0].key, 'ak');
  assert.equal(h.ai.calls[0].body.model, 'claude-haiku-5-5');
  const prompt = h.ai.calls[0].body.messages[0].content;
  assert.doesNotMatch(prompt, /Sales Director|312 555 0111/);
  const p = h.crm.people[0];
  assert.equal(p.jobTitle, 'Operations Manager');
  assert.deepEqual(p.phones, { primaryPhoneNumber: '2125550100', primaryPhoneCallingCode: '+1' });
  assert.deepEqual(p.linkedinLink, { primaryLinkUrl: 'https://linkedin.com/in/ana-lee-123' });
  const co = h.crm.companies[0];
  assert.deepEqual(co.linkedinLink, { primaryLinkUrl: 'https://www.linkedin.com/company/globex' });
  assert.deepEqual(co.domainName, { primaryLinkUrl: 'https://globex.example' });
  assert.equal(h.mk.contacts[50].extra.position, 'Operations Manager');
  assert.equal(h.mk.contacts[50].extra.phone, '+1 2125550100');
  const n = h.crm.notes.find((x) => x.title === 'Filled from email signature');
  assert.match(n.bodyV2.markdown, /office phone \+1 2125550199/);
  assert.doesNotMatch(n.bodyV2.markdown, /0198|facebook|instagram/);
});

test('signature: a different existing value is noted, not overwritten; a website on another domain is only noted', async () => {
  const h = sigHarness();
  Object.assign(h.crm.people[0], { jobTitle: 'Ops Lead' });
  h.ai.answer = () => ({ ...ANSWER, phones: [], urls: ['https://globex-careers.example/jobs'] });
  h.crm.messages.push(mail('e2', 'pa', 'ana@globex.example', -30, BODY));
  await h.pass();
  assert.equal(h.crm.people[0].jobTitle, 'Ops Lead');
  assert.equal(h.crm.companies[0].domainName.primaryLinkUrl, '');
  const n = h.crm.notes.find((x) => x.title === 'Email signature shows different details');
  assert.match(n.bodyV2.markdown, /title Operations Manager \(CRM has Ops Lead\)/);
  assert.match(n.bodyV2.markdown, /website globex-careers\.example/);
});

test('signature: company-only LinkedIn never goes on the person', async () => {
  const h = sigHarness();
  h.ai.answer = () => ({ ...ANSWER, phones: [], urls: ['https://www.linkedin.com/company/globex/', 'https://www.linkedin.com/school/globex-u'] });
  h.crm.messages.push(mail('e3', 'pa', 'ana@globex.example', -30, BODY));
  await h.pass();
  assert.equal(h.crm.people[0].linkedinLink.primaryLinkUrl, '');
  assert.equal(h.crm.companies[0].linkedinLink.primaryLinkUrl, 'https://www.linkedin.com/company/globex');
});

test('signature: robots, team members and hidden text are skipped; no key means off; a re-run does nothing', async () => {
  const off = sigHarness({ anthropicKey: '' });
  off.crm.messages.push(mail('e4', 'pa', 'ana@globex.example', -30, BODY));
  const r0 = await off.pass();
  assert.equal(r0.signatures, undefined);
  assert.equal(off.ai.calls.length, 0);
  const h = sigHarness();
  h.crm.messages.push(mail('e5', 'pa', 'noreply@globex.example', -40, BODY));
  h.crm.messages.push({ ...mail('e6', 'pa', 'sales@example.com', -39, BODY) });
  h.crm.messages.push(mail('e7', 'pa', 'ana@globex.example', -38, N.HIDDEN, N.HIDDEN));
  await h.pass();
  assert.equal(h.ai.calls.length, 0);
  h.crm.messages.push(mail('e8', 'pa', 'ana@globex.example', -30, BODY));
  h.tick(5);
  await h.pass();
  assert.equal(h.ai.calls.length, 1);
  h.crm.messages.push(mail('e9', 'pa', 'ana@globex.example', 3, BODY));
  h.tick(5);
  await h.pass();
  assert.equal(h.ai.calls.length, 1);
});

test('signature: dry run writes nothing', async () => {
  const h = sigHarness({ dryRun: true });
  h.crm.messages.push(mail('e10', 'pa', 'ana@globex.example', -30, BODY));
  const r = await h.pass();
  assert.ok(r.actions.some((a) => a.do === 'fill person'));
  assert.deepEqual(h.writes.filter((w) => !/anthropic|\/v1\/messages/.test(w)), []);
});

test('signature links and phones parse without the URL global', () => {
  const saved = globalThis.URL;
  globalThis.URL = undefined;
  try {
    const { cleanUrl, cleanPhone, linkedinKind } = require('../crmsync/enrich.js');
    assert.equal(cleanUrl('https://linkedin.com/company/acme-example.'), 'https://linkedin.com/company/acme-example');
    assert.equal(cleanUrl('www.Acme.example/'), 'https://www.acme.example');
    assert.equal(cleanUrl('not a link'), '');
    assert.equal(linkedinKind('linkedin.com/in/ana-lee'), 'person');
    assert.equal(linkedinKind('https://www.linkedin.com/company/acme'), 'company');
    assert.deepEqual(cleanPhone('12125550100'), { callingCode: '+1', number: '2125550100' });
    assert.deepEqual(cleanPhone('+44 20 7946 0958'), { callingCode: '+44', number: '2079460958' });
    assert.deepEqual(cleanPhone('(303) 555-0100'), { callingCode: '', number: '3035550100' });
  } finally {
    globalThis.URL = saved;
  }
});

test('signature: a number with no country code takes the set calling code, or goes into the note', async () => {
  const noCode = { ...ANSWER, phones: [{ number: '(303) 555-0100', label: 'direct' }] };
  const a = sigHarness({ phoneCallingCode: '+1' });
  a.ai.answer = () => noCode;
  a.crm.messages.push(mail('e7', 'pa', 'ana@globex.example', -30, BODY));
  await a.pass();
  assert.deepEqual(a.crm.people[0].phones, { primaryPhoneNumber: '3035550100', primaryPhoneCallingCode: '+1' });
  const b = sigHarness();
  b.ai.answer = () => noCode;
  b.crm.messages.push(mail('e8', 'pa', 'ana@globex.example', -30, BODY));
  const r = await b.pass();
  assert.deepEqual(r.errors, []);
  assert.equal(b.crm.people[0].phones.primaryPhoneNumber, '');
  assert.equal(b.crm.people[0].jobTitle, 'Operations Manager');
  assert.match(b.crm.notes.find((x) => x.title === 'Filled from email signature').bodyV2.markdown, /direct phone 3035550100/);
});

test('signature: a phone the CRM refuses goes into the note and the title is still filled', async () => {
  const h = sigHarness();
  h.crm.refusePhones = true;
  h.crm.messages.push(mail('e9', 'pa', 'ana@globex.example', -30, BODY));
  const r = await h.pass();
  assert.deepEqual(r.errors, []);
  assert.equal(h.crm.people[0].jobTitle, 'Operations Manager');
  assert.equal(h.crm.people[0].phones.primaryPhoneNumber, '');
  const n = h.crm.notes.find((x) => x.title === 'Filled from email signature').bodyV2.markdown;
  assert.match(n, /not accepted by the CRM: \+1 2125550100/);
  assert.doesNotMatch(n, /Filled: [^\n]*phone: /);
});

test('signature: placeholder values like <UNKNOWN> or N/A are never written', async () => {
  for (const placeholder of ['<UNKNOWN>', 'N/A', 'unknown', 'Not provided', '[none]']) {
    const h = sigHarness();
    h.ai.answer = () => ({ ...ANSWER, job_title: placeholder, city: placeholder, phones: [], urls: [] });
    h.crm.messages.push(mail('e10', 'pa', 'ana@globex.example', -30, BODY));
    const r = await h.pass();
    assert.deepEqual(r.errors, []);
    assert.equal(h.crm.people[0].jobTitle, '', placeholder);
    assert.equal(h.crm.notes.filter((x) => /signature/i.test(x.title)).length, 0, placeholder);
  }
});

// Replies read by Claude.
const REPLY = 'No thanks, not for us.\n\nKai\n\nOn Tue, Nov 24, 2026 at 9:00 AM Sales <sales@example.com> wrote:\n> Would a quick call help?';
function replyHarness(answer) {
  const h = harness({ anthropicKey: 'ak' });
  h.ai.answer = typeof answer === 'function' ? answer : () => answer;
  h.mk.contacts[71] = { id: 71, email: 'kai@acme.example', first: 'Kai', modified: at(-60) };
  h.mk.leads.push({ campaign_id: '1', lead_id: '71', manually_removed: '0' });
  return h;
}
const replyFrom = (h, text = REPLY, email = 'kai@acme.example') => h.crm.senders.push({ createdAt: at(2), handle: email, message: { subject: 'Re: Intro', text } });

test('a reply read as a no thanks stops the series with a note and no task', async () => {
  const h = replyHarness({ kind: 'declined', summary: 'Not interested.' });
  await h.pass();
  h.tick(5);
  replyFrom(h);
  const r = await h.pass();
  assert.equal(r.stopped, 1);
  assert.equal(h.mk.leads[0].manually_removed, '1');
  assert.deepEqual(h.mk.contacts[71].tags, ['event:replied', 'event:declined']);
  assert.equal(h.crm.tasks.length, 0);
  const n = h.crm.notes.find((x) => x.title === 'Declined: Kai');
  assert.ok(n);
  assert.match(n.bodyV2.markdown, /Read as a no thanks\. They said: Not interested\./);
  assert.match(n.bodyV2.markdown, /No reply needed\./);
  assert.ok(!h.mk.contacts[71].dnc);
  const prompt = h.ai.calls[0].body.messages[0].content;
  assert.match(prompt, /No thanks, not for us\./);
  assert.doesNotMatch(prompt, /quick call/);
  assert.equal(h.ai.calls[0].body.tool_choice.name, 'reply');
});

test('a reply asking to stop emails also marks the contact Do Not Contact', async () => {
  const h = replyHarness({ kind: 'unsubscribe', summary: 'Asked to be removed from the list.' });
  await h.pass();
  h.tick(5);
  replyFrom(h, 'Please take me off your list.');
  await h.pass();
  assert.equal(h.mk.leads[0].manually_removed, '1');
  assert.equal(h.mk.contacts[71].dnc, true);
  assert.equal(h.mk.contacts[71].dncWhy, 'Asked by reply to stop emails');
  assert.ok(h.mk.contacts[71].tags.includes('event:unsubscribe'));
  assert.equal(h.crm.tasks.length, 0);
  assert.match(h.crm.notes.find((x) => x.title === 'Asked to stop emails: Kai').bodyV2.markdown, /Marked Do Not Contact/);
});

test('a reply Claude reads as automatic leaves the series running', async () => {
  const h = replyHarness({ kind: 'automatic', summary: 'Away until Monday.' });
  await h.pass();
  h.tick(5);
  replyFrom(h, 'I am away until Monday with no access to email.');
  const r = await h.pass();
  assert.equal(r.stopped, 0);
  assert.equal(h.mk.leads[0].manually_removed, '0');
  assert.equal(h.crm.tasks.length, 0);
});

test('an interested reply makes the follow-up task with what they said', async () => {
  const h = replyHarness({ kind: 'interested', summary: 'Wants a demo next week.' });
  await h.pass();
  h.tick(5);
  replyFrom(h, 'Sure, can we do a demo next week?');
  await h.pass();
  assert.equal(h.crm.tasks.length, 1);
  assert.equal(h.crm.tasks[0].title, 'Follow up: Kai replied');
  assert.match(h.crm.tasks[0].bodyV2.markdown, /Read as interested\. They said: Wants a demo next week\./);
});

test('without Claude, or when Claude fails, a reply makes the follow-up task as before', async () => {
  const h = replyHarness({ kind: 'declined', summary: 'x' });
  h.ai.down = true;
  await h.pass();
  h.tick(5);
  replyFrom(h);
  await h.pass();
  assert.equal(h.mk.leads[0].manually_removed, '1');
  assert.deepEqual(h.mk.contacts[71].tags, ['event:replied']);
  assert.equal(h.crm.tasks[0].title, 'Follow up: Kai replied');
  const off = harness();
  off.mk.contacts[72] = { id: 72, email: 'cy@acme.example', first: 'Cy', modified: at(-60) };
  off.mk.leads.push({ campaign_id: '1', lead_id: '72', manually_removed: '0' });
  await off.pass();
  off.tick(5);
  replyFrom(off, REPLY, 'cy@acme.example');
  await off.pass();
  assert.equal(off.ai.calls.length, 0);
  assert.equal(off.crm.tasks[0].title, 'Follow up: Cy replied');
});

test('a reply from someone not in email marketing is not sent to Claude', async () => {
  const h = replyHarness({ kind: 'declined', summary: 'x' });
  await h.pass();
  h.tick(5);
  replyFrom(h, REPLY, 'stranger@globex.example');
  await h.pass();
  assert.equal(h.ai.calls.length, 0);
});

test('help desk webhook: a no thanks stops the series with a note', async () => {
  const a = apps();
  a.ai.answer = () => ({ kind: 'declined', summary: 'Not interested.' });
  a.mk.contacts[96] = { id: 96, email: 'rio@acme.example', first: 'Rio' };
  a.mk.leads.push({ campaign_id: '1', lead_id: '96', manually_removed: '0' });
  const settings = SETTINGS({ secret: 's3cret', anthropicKey: 'ak' });
  const body = JSON.stringify({ event: 'message.created', payload: { type: 'incoming', sender_type: 'contact', private: false, author: { email: 'rio@acme.example' }, text_content: 'No thanks.', conversation_uuid: 'c-2' } });
  const bytes = new TextEncoder().encode(body);
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(bytes).digest('hex');
  const r = await handle({ settings, crypto, bytes, headers: { 'x-libredesk-signature': sig }, request: a.request, now: () => T0 });
  assert.deepEqual(r.stopped, ['Spring outreach']);
  assert.equal(r.answer, 'declined');
  assert.equal(a.crm.tasks.length, 0);
  assert.ok(a.crm.notes.some((n) => n.title === 'Declined: Rio'));
});
