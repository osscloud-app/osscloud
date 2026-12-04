// Email marketing (Mautic) REST calls for the CRM sync, as mautic-api.

const { client } = require('../lib/http.js');
const { base64 } = require('../adapters/mautic.js');

// "2026-11-24T10:00:00.000Z" -> "2026-11-24 10:00:00" (UTC, Mautic's format).
const sqlTime = (iso) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');

function where(conds) {
  const q = {};
  conds.forEach(([col, expr, val], i) => {
    q[`where[${i}][col]`] = col;
    q[`where[${i}][expr]`] = expr;
    if (val !== undefined) q[`where[${i}][val]`] = val;
  });
  return q;
}

const list = (body, key) => Object.values((body && body[key]) || {});

// Activity events as the API returns them: details under `details`, ids as text.
const event = (e) => ({ ...e, extra: e.extra || e.details || {}, contactId: Number(e.contactId) || null });

function mautic(request, settings) {
  const s = settings.mautic;
  const call = client(request, {
    base: s.url, host: s.host, name: 'mautic',
    headers: { Authorization: 'Basic ' + base64(`${s.user}:${s.password}`) },
  });
  const get = async (path, query) => (await call('GET', '/api' + path, { query })).body;

  return {
    link: (id) => `https://${s.host}/s/contacts/view/${id}`,

    async byEmail(email) {
      return list(await get('/contacts', { limit: 10, ...where([['email', 'eq', String(email).toLowerCase()]]) }), 'contacts');
    },

    async contact(id) {
      const b = await get(`/contacts/${id}`);
      return b && b.contact;
    },

    // Known contacts (with an email) changed after `since`, oldest first.
    async modifiedSince(since, limit = 100) {
      const b = await get('/contacts', {
        limit, orderBy: 'date_modified', orderByDir: 'ASC',
        ...where([['date_modified', 'gt', sqlTime(since)], ['email', 'isNotNull']]),
      });
      return list(b, 'contacts');
    },

    async withCrmId(start = 0, limit = 200) {
      const b = await get('/contacts', { limit, start, minimal: true, ...where([['crm_id', 'isNotNull'], ['crm_id', 'neq', '']]) });
      return { total: Number(b.total || 0), contacts: list(b, 'contacts') };
    },

    async segment(id) {
      const b = await get(`/segments/${id}`);
      return b && b.list;
    },

    async segmentMembers(alias, start = 0, limit = 200) {
      const b = await get('/contacts', { limit, start, orderBy: 'id', orderByDir: 'ASC', search: `segment:${alias}`, ...where([['email', 'isNotNull']]) });
      return { total: Number(b.total || 0), contacts: list(b, 'contacts') };
    },

    async stages() {
      return list(await get('/stages', { limit: 200 }), 'stages').map((x) => ({ id: x.id, name: x.name, weight: Number(x.weight || 0) }));
    },

    // Activity of one type for all contacts from `since`, oldest first.
    async activity(type, since, page = 1, limit = 100) {
      const b = await get('/contacts/activity', {
        'filters[dateFrom]': new Date(since).toISOString(),
        'filters[includeEvents][]': type,
        'order[0]': 'timestamp', 'order[1]': 'ASC',
        page, limit,
      });
      return ((b && b.events) || []).map(event);
    },

    // One contact's activity of the given types from `since`, oldest first.
    async contactActivity(id, types, since, limit = 200) {
      const out = [];
      for (const type of types) {
        const b = await get(`/contacts/${id}/activity`, {
          'filters[dateFrom]': new Date(since).toISOString(),
          'filters[includeEvents][]': type,
          'order[0]': 'timestamp', 'order[1]': 'ASC', limit,
        });
        out.push(...((b && b.events) || []).map(event));
      }
      return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    },

    async campaignLeads(contactId) {
      const b = await get('/stats/campaign_leads', { limit: 100, ...where([['lead_id', 'eq', contactId]]) });
      return (b && b.stats) || [];
    },

    async campaign(id) {
      const b = await get(`/campaigns/${id}`);
      const c = (b && b.campaign) || {};
      return { id: Number(c.id), name: c.name, category: (c.category && c.category.title) || '', forms: (c.forms || []).map((f) => Number(f.id)) };
    },

    // All campaigns as {id, name, category}.
    async campaignList() {
      return list(await get('/campaigns', { limit: 200 }), 'campaigns')
        .map((c) => ({ id: Number(c.id), name: c.name, category: (c.category && c.category.title) || '' }));
    },

    // A campaign's email-send steps as {id, email}.
    async sendSteps(id) {
      const b = await get(`/campaigns/${id}`);
      return list(b && b.campaign, 'events').filter((e) => e.type === 'email.send')
        .map((e) => ({ id: Number(e.id), email: Number(e.properties && e.properties.email) || null }));
    },

    // Emails sent by campaign step `stepId` after `since`, oldest first, as {email, sentAt}.
    async sentBy(stepId, since, start = 0, limit = 100) {
      const b = await get('/stats/email_stats', {
        limit, start, 'order[0][col]': 'date_sent', 'order[0][dir]': 'ASC',
        ...where([['source', 'eq', 'campaign.event'], ['source_id', 'eq', stepId], ['date_sent', 'gt', sqlTime(since)], ['is_failed', 'eq', 0]]),
      });
      return list(b, 'stats').map((r) => ({ email: String(r.email_address || '').toLowerCase(), sentAt: new Date(String(r.date_sent).replace(' ', 'T') + 'Z').toISOString() }));
    },

    // When email `emailId` last reached contact `contactId` at or before `at` (ISO), or null.
    async sentAt(contactId, emailId, at) {
      const b = await get('/stats/email_stats', {
        limit: 1, 'order[0][col]': 'date_sent', 'order[0][dir]': 'DESC',
        ...where([['lead_id', 'eq', contactId], ['email_id', 'eq', emailId], ['date_sent', 'lte', sqlTime(at)]]),
      });
      const r = list(b, 'stats')[0];
      return r && r.date_sent ? new Date(String(r.date_sent).replace(' ', 'T') + 'Z').toISOString() : null;
    },

    removeFromCampaign: (campaignId, contactId) => call('POST', `/api/campaigns/${campaignId}/contact/${contactId}/remove`),
    setStage: (stageId, contactId) => call('POST', `/api/stages/${stageId}/contact/${contactId}/add`),
    edit: (contactId, fields) => call('PATCH', `/api/contacts/${contactId}/edit`, { json: fields }),
    // Do Not Contact for email, reason manual.
    doNotContact: (contactId, comments) => call('POST', `/api/contacts/${contactId}/dnc/email/add`, { json: { reason: 3, comments } }),
    async create(fields) {
      const b = (await call('POST', '/api/contacts/new', { json: fields })).body;
      return b && b.contact;
    },

    // A campaign category with this title; returns true if it was made.
    async ensureCategory(title) {
      const b = await get('/categories', { limit: 200, search: title });
      if (list(b, 'categories').some((x) => x.bundle === 'campaign' && String(x.title).toLowerCase() === title.toLowerCase())) return false;
      await call('POST', '/api/categories/new', { json: { title, bundle: 'campaign', isPublished: true } });
      return true;
    },

    async ensureField(alias, label) {
      const b = await get('/fields/contact', { limit: 500, search: alias });
      if (list(b, 'fields').some((f) => f.alias === alias)) return false;
      await call('POST', '/api/fields/contact/new', { json: { label, alias, type: 'text', group: 'core', isPublished: true, isListable: true, isVisible: false } });
      return true;
    },
  };
}

// Plain values from a contact as the API returns it.
function fieldsOf(c) {
  const all = (c && c.fields && c.fields.all) || {};
  const tags = (c && c.tags || []).map((t) => (typeof t === 'string' ? t : t.tag)).filter(Boolean);
  const dnc = (c && c.doNotContact || []).some((d) => d.channel === 'email' && Number(d.reason) !== 0);
  return {
    id: Number(c.id),
    email: String(all.email || '').trim().toLowerCase(),
    firstName: all.firstname || '',
    lastName: all.lastname || '',
    company: all.company || '',
    phone: all.phone || all.mobile || '',
    jobTitle: all.position || '',
    crmId: all.crm_id || '',
    points: Number(c.points || 0),
    stage: c.stage && c.stage.id ? { id: Number(c.stage.id), name: c.stage.name, weight: Number(c.stage.weight || 0) } : null,
    tags,
    unsubscribed: dnc,
    lastActive: c.lastActive || null,
    modified: c.dateModified || null,
    raw: all,
  };
}

module.exports = { mautic, fieldsOf, sqlTime };
