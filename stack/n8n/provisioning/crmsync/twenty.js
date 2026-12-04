// CRM (Twenty) REST calls for the CRM sync, with the provisioning API key.

const { client } = require('../lib/http.js');

const first = (d) => (d && d.data ? Object.values(d.data)[0] : null);
const rows = (d) => {
  const v = first(d);
  return Array.isArray(v) ? v : v && v.edges ? v.edges.map((e) => e.node) : [];
};
// Metadata answers: {data: [...]}.
const metaRows = (d) => (d && Array.isArray(d.data) ? d.data : rows(d));
const metaOne = (d) => (d && d.data && d.data.id ? d.data : d && d.id ? d : first(d));
const exact = (q) => `"${String(q).replace(/["\\]/g, '')}"`;

// Custom fields on Person kept by the sync (name -> Twenty field type, label).
const FIELDS = {
  marketingId: ['NUMBER', 'Marketing contact ID'],
  marketingLink: ['LINKS', 'Marketing contact'],
  marketingStage: ['TEXT', 'Marketing stage'],
  marketingPoints: ['NUMBER', 'Marketing points'],
  marketingSource: ['TEXT', 'Lead source'],
  marketingLastActive: ['DATE_TIME', 'Last marketing activity'],
  marketingOpens: ['NUMBER', 'Emails opened'],
  marketingClicks: ['NUMBER', 'Email clicks'],
  marketingLastOpened: ['DATE_TIME', 'Last opened'],
  marketingLastClicked: ['DATE_TIME', 'Last clicked'],
  marketingWarm: ['BOOLEAN', 'Warm'],
  marketingUnsubscribed: ['BOOLEAN', 'Unsubscribed'],
};

// Relationship status on people and companies (also the person's status), and an optional type.
const STATUS = 'relationshipStatus';
const TYPE = 'contactType';
const STATUSES = [['LEAD', 'Lead', 'sky'], ['CUSTOMER', 'Customer', 'green'], ['FORMER_CUSTOMER', 'Former customer', 'gray'], ['PARTNER', 'Partner', 'purple']];
const COLORS = ['blue', 'orange', 'turquoise', 'pink', 'yellow', 'red', 'green', 'purple'];
const selectOptions = (list) => list.map(([value, label, color], i) => ({ value, label, color: color || COLORS[i % COLORS.length], position: i }));
const fieldsOf = (o) => (o && o.fields && (o.fields.edges ? o.fields.edges.map((e) => e.node) : o.fields)) || [];

// One client makes at most PER_MINUTE CRM calls in any minute.
const PER_MINUTE = 80;
const WINDOW_MS = 60 * 1000;
const RETRY_MS = 20 * 1000;
const RETRIES = 3;

const sleepFor = (ms) => new Promise((resolve) => {
  if (typeof setTimeout === 'function') { setTimeout(resolve, ms); return; }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* no timers in this sandbox: wait it out */ }
  resolve();
});

// Thrown when a wait would run past `until`.
class OutOfTime extends Error {
  constructor() {
    super('crm: out of time for this pass');
    this.outOfTime = true;
  }
}

// Wraps call(): at most perMinute calls in any minute, and a 429 is retried
// after RETRY_MS, up to RETRIES times. Waits never run past `until`.
function paced(call, { now = Date.now, sleep = sleepFor, until = Infinity, perMinute = PER_MINUTE } = {}) {
  const sent = [];
  const wait = async (ms) => {
    if (now() + ms > until) throw new OutOfTime();
    await sleep(ms);
  };
  return async function pacedCall(method, path, opts) {
    for (let tries = 0; ; tries++) {
      for (;;) {
        while (sent.length && now() - sent[0] >= WINDOW_MS) sent.shift();
        if (sent.length < perMinute) break;
        await wait(sent[0] + WINDOW_MS - now());
      }
      sent.push(now());
      try {
        return await call(method, path, opts);
      } catch (e) {
        if (e.status !== 429 || tries >= RETRIES) throw e;
        await wait(RETRY_MS);
      }
    }
  };
}

// pace: {now, sleep, until, perMinute} for paced().
function twenty(request, settings, pace = {}) {
  const s = settings.twenty;
  const call = paced(client(request, { base: s.url, name: 'crm', headers: { Authorization: 'Bearer ' + s.apiKey } }), pace);
  const list = async (obj, query) => rows((await call('GET', `/rest/${obj}`, { query })).body);
  const create = async (obj, json) => first((await call('POST', `/rest/${obj}`, { json })).body);

  // All rows of a filtered list, oldest first, up to `max`.
  async function since(obj, filter, max = 500, depth = 1) {
    const out = [];
    let after;
    while (out.length < max) {
      const r = (await call('GET', `/rest/${obj}`, { query: { filter, depth, limit: 100, order_by: 'createdAt[AscNullsFirst]', starting_after: after } })).body;
      const got = rows(r);
      out.push(...got);
      const page = r && r.pageInfo;
      if (!got.length || !page || !page.hasNextPage) break;
      after = page.endCursor;
    }
    return out;
  }

  return {
    link: (type, id) => `https://${s.host}/object/${type}/${id}`,

    async personByEmail(email) {
      return (await list('people', { limit: 1, depth: 0, filter: `emails.primaryEmail[eq]:${exact(String(email).toLowerCase())}` }))[0] || null;
    },
    async personByMarketingId(id) {
      return (await list('people', { limit: 1, depth: 0, filter: `marketingId[eq]:${Number(id)}` }))[0] || null;
    },
    async person(id) {
      return first((await call('GET', `/rest/people/${encodeURIComponent(id)}`, { query: { depth: 0 }, ok: [404] })).body);
    },
    createPerson: (rec) => create('people', rec),
    updatePerson: (id, rec) => call('PATCH', `/rest/people/${encodeURIComponent(id)}`, { json: rec }),

    async companyByDomain(domain) {
      const d = String(domain).replace(/["\\%_]/g, '');
      return (await list('companies', { limit: 1, depth: 0, filter: `domainName.primaryLinkUrl[ilike]:"%${d}"` }))[0] || null;
    },
    createCompany: (name, domain, extra = {}) => create('companies', { name, domainName: { primaryLinkUrl: 'https://' + domain }, ...extra }),

    async addNote(personId, title, markdown) {
      const n = await create('notes', { title, bodyV2: { markdown } });
      await create('noteTargets', { noteId: n.id, targetPersonId: personId });
      return n;
    },
    async addOpportunityNote(opportunityId, title, markdown) {
      const n = await create('notes', { title, bodyV2: { markdown } });
      await create('noteTargets', { noteId: n.id, targetOpportunityId: opportunityId });
      return n;
    },
    async company(id) {
      return first((await call('GET', `/rest/companies/${encodeURIComponent(id)}`, { query: { depth: 0 }, ok: [404] })).body);
    },
    opportunitiesFor: (personId) => list('opportunities', { limit: 50, depth: 0, filter: `pointOfContactId[eq]:${exact(personId)}` }),
    createOpportunity: (rec) => create('opportunities', rec),
    updateOpportunity: (id, rec) => call('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, { json: rec }),
    updateTask: (id, rec) => call('PATCH', `/rest/tasks/${encodeURIComponent(id)}`, { json: rec }),
    updateCompany: (id, rec) => call('PATCH', `/rest/companies/${encodeURIComponent(id)}`, { json: rec }),
    peopleAt: (companyId) => list('people', { limit: 200, depth: 0, filter: `companyId[eq]:${exact(companyId)}` }),
    companiesChangedSince: (iso) => since('companies', `updatedAt[gt]:${exact(iso)}`, 500, 0),
    syncedPeopleChangedSince: (iso) => since('people', `and(marketingId[is]:NOT_NULL,updatedAt[gt]:${exact(iso)})`, 500, 0),
    async addTask(personId, { title, markdown, assigneeId, dueAt }) {
      const rec = { title, status: 'TODO', bodyV2: { markdown }, dueAt };
      if (assigneeId) rec.assigneeId = assigneeId;
      const t = await create('tasks', rec);
      await create('taskTargets', { taskId: t.id, targetPersonId: personId });
      return t;
    },

    peopleWithoutCompanySince: (iso) => since('people', `and(companyId[is]:NULL,updatedAt[gt]:${exact(iso)})`, 500, 0),
    tasksByIds: (ids) => list('tasks', { limit: 100, depth: 1, filter: `id[in]:[${ids.map(exact).join(',')}]` }),
    peopleByIds: (ids) => list('people', { limit: 100, depth: 0, filter: `id[in]:[${ids.map(exact).join(',')}]` }),

    async members() {
      return (await list('workspaceMembers', { limit: 200, depth: 0 })).map((m) => ({ id: m.id, email: String(m.userEmail || '').toLowerCase() }));
    },

    wonSince: (stage, iso) => since('opportunities', `and(stage[eq]:${stage},updatedAt[gt]:${exact(iso)})`, 200, 1),
    messagesSince: (iso, limit = 100) => list('messages', { filter: `receivedAt[gt]:${exact(iso)}`, order_by: 'receivedAt[AscNullsFirst]', depth: 1, limit }),
    sendersSince: (iso) => since('messageParticipants', `and(role[eq]:FROM,createdAt[gt]:${exact(iso)})`, 500, 1),
    guestsSince: (iso) => since('calendarEventParticipants', `createdAt[gt]:${exact(iso)}`, 500, 1),

    // Custom fields on Person and Company; returns the names it added.
    // types: [{value, label}] for the Type field, or none for no Type field.
    async ensureFields(types = []) {
      const all = metaRows((await call('GET', '/rest/metadata/objects', { query: { limit: 200 } })).body);
      const person = all.find((o) => o.nameSingular === 'person');
      const company = all.find((o) => o.nameSingular === 'company');
      if (!person || !company) throw new Error('crm: no person or company object in the metadata');
      const added = [];
      const add = async (obj, name, json) => {
        if (fieldsOf(obj).some((f) => f.name === name)) return;
        await call('POST', '/rest/metadata/fields', { json: { objectMetadataId: obj.id, name, isNullable: true, ...json } });
        added.push(`${obj.nameSingular}.${name}`);
      };
      for (const [name, [type, label]] of Object.entries(FIELDS)) await add(person, name, { type, label });
      const typeOptions = selectOptions(types.map((t) => [t.value, t.label]));
      for (const obj of [person, company]) {
        await add(obj, STATUS, { type: 'SELECT', label: 'Status', options: selectOptions(STATUSES) });
        if (types.length) await add(obj, TYPE, { type: 'SELECT', label: 'Type', options: typeOptions });
      }
      return { added, personObjectId: person.id, companyObjectId: company.id, fields: person.fields };
    },
    // Adds fields to an object's main table view, once each; returns the names it added.
    async ensureIndexFields(objectId, names) {
      const objs = metaRows((await call('GET', '/rest/metadata/objects', { query: { limit: 200 } })).body);
      const obj = objs.find((o) => o.id === objectId) || {};
      const views = metaRows((await call('GET', '/rest/metadata/views', { query: { limit: 200 } })).body);
      const view = views.find((v) => v.objectMetadataId === objectId && v.key === 'INDEX');
      return view ? this.ensureViewFields(view.id, fieldsOf(obj), names) : [];
    },
    // Adds the named fields to a view unless it shows them already.
    async ensureViewFields(viewId, fieldList, names) {
      const vf = metaRows((await call('GET', '/rest/metadata/viewFields', { query: { limit: 1000 } })).body).filter((x) => x.viewId === viewId);
      const have = new Set(vf.map((x) => x.fieldMetadataId));
      let pos = vf.reduce((m, x) => Math.max(m, Number(x.position) || 0), 0) + 1;
      const out = [];
      for (const n of names) {
        const f = fieldList.find((x) => x.name === n);
        if (!f || have.has(f.id)) continue;
        try {
          await call('POST', '/rest/metadata/viewFields', { json: { viewId, fieldMetadataId: f.id, position: pos++, isVisible: true, size: 140 } });
          out.push(n);
        } catch (e) {
          // The view already has this field (not returned in the listing).
          if (!/same fieldMetadataUniversalIdentifier/.test(e.message)) throw e;
        }
      }
      return out;
    },
    // People view of marketing contacts sorted by clicks, opens, last activity.
    async ensureView(personObjectId, name) {
      const all = metaRows((await call('GET', '/rest/metadata/views', { query: { limit: 200 } })).body);
      const objs = metaRows((await call('GET', '/rest/metadata/objects', { query: { limit: 200 } })).body);
      const person = objs.find((o) => o.id === personObjectId) || {};
      const fieldList = fieldsOf(person);
      const existing = all.find((v) => v.name === name && v.objectMetadataId === personObjectId);
      if (existing) { await this.ensureViewFields(existing.id, fieldList, [TYPE, STATUS]); return false; }
      const fid = (n) => (fieldList.find((f) => f.name === n) || {}).id;
      const view = metaOne((await call('POST', '/rest/metadata/views', { json: { name, objectMetadataId: personObjectId, type: 'TABLE', icon: 'IconFlame' } })).body);
      const viewId = view && view.id;
      if (!viewId) return true;
      const sorts = [['marketingClicks', 'DESC'], ['marketingOpens', 'DESC'], ['marketingLastActive', 'DESC']];
      for (const [n, direction] of sorts) {
        if (fid(n)) await call('POST', '/rest/metadata/viewSorts', { json: { viewId, fieldMetadataId: fid(n), direction } });
      }
      if (fid('marketingId')) await call('POST', '/rest/metadata/viewFilters', { json: { viewId, fieldMetadataId: fid('marketingId'), operand: 'IS_NOT_EMPTY', value: '' } });
      let pos = 0;
      for (const n of ['name', 'emails', 'company', TYPE, STATUS, 'marketingStage', 'marketingClicks', 'marketingOpens', 'marketingLastClicked', 'marketingLastOpened', 'marketingWarm', 'marketingSource', 'marketingLink']) {
        if (fid(n)) await call('POST', '/rest/metadata/viewFields', { json: { viewId, fieldMetadataId: fid(n), position: pos++, isVisible: true, size: 160 } });
      }
      return true;
    },
  };
}

module.exports = { twenty, paced, FIELDS, STATUS, TYPE, STATUSES };
