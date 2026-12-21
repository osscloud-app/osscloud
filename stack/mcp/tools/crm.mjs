// CRM (Twenty), over its REST API with the workspace's API key
// (TWENTY_API_KEY, the one the notetaker uses). Notes and tasks are linked
// to their person, company or opportunity the way Twenty's own screens do
// (noteTargets / taskTargets). Never deletes.

import { fail, stamp, clip, str, limit, isEmail } from './util.mjs';

const first = (d) => (d && d.data ? Object.values(d.data)[0] : null);
const rows = (d) => {
  const v = first(d);
  return Array.isArray(v) ? v : v && v.edges ? v.edges.map((e) => e.node) : [];
};
const like = (q) => `"%${String(q).replace(/["\\%_]/g, '')}%"`;
const exact = (q) => `"${String(q).replace(/["\\]/g, '')}"`;
const OBJ = { person: 'people', company: 'companies', opportunity: 'opportunities' };
// Twenty 2.x links notes and tasks with targetPersonId etc.
const TARGET = { person: 'targetPersonId', company: 'targetCompanyId', opportunity: 'targetOpportunityId' };
const link = (ctx, type, id) => `https://${ctx.apps.crm.host}/object/${type}/${id}`;
// Status and Type select fields on people and companies ("KEY_ACCOUNT" -> "Key account").
const STATUSES = { LEAD: 'Lead', CUSTOMER: 'Customer', FORMER_CUSTOMER: 'Former customer', PARTNER: 'Partner' };
const words = (v) => (v ? String(v).charAt(0) + String(v).slice(1).toLowerCase().replace(/_/g, ' ') : undefined);
const statusOf = (r) => (r.relationshipStatus ? STATUSES[r.relationshipStatus] || words(r.relationshipStatus) : undefined);

export function person(p, ctx) {
  return {
    type: 'person', id: p.id,
    name: [p.name && p.name.firstName, p.name && p.name.lastName].filter(Boolean).join(' '),
    email: p.emails && p.emails.primaryEmail || undefined,
    phone: p.phones && p.phones.primaryPhoneNumber ? `${p.phones.primaryPhoneCountryCode || ''} ${p.phones.primaryPhoneNumber}`.trim() : undefined,
    job_title: p.jobTitle || undefined,
    type: words(p.contactType),
    status: statusOf(p),
    company: p.company ? { id: p.company.id, name: p.company.name } : p.companyId ? { id: p.companyId } : undefined,
    url: link(ctx, 'person', p.id),
  };
}
const company = (c, ctx) => ({
  type: 'company', id: c.id, name: c.name,
  domain: c.domainName && c.domainName.primaryLinkUrl || undefined,
  employees: c.employees || undefined,
  type: words(c.contactType),
  status: statusOf(c),
  url: link(ctx, 'company', c.id),
});
const opportunity = (o, ctx) => ({
  type: 'opportunity', id: o.id, name: o.name, stage: o.stage,
  amount: o.amount && o.amount.amountMicros != null ? `${o.amount.amountMicros / 1e6} ${o.amount.currencyCode || ''}`.trim() : undefined,
  close_date: o.closeDate || undefined,
  company: o.company ? { id: o.company.id, name: o.company.name } : o.companyId ? { id: o.companyId } : undefined,
  url: link(ctx, 'opportunity', o.id),
});
const shape = { person, company, opportunity };

async function list(ctx, obj, filter, n, depth = 1) {
  const r = await ctx.apps.crm.call('GET', `/rest/${obj}`, { query: { limit: n, depth, filter } });
  return rows(r.body);
}

export async function findPeople(ctx, q, n = 5) {
  const f = isEmail(q)
    ? `emails.primaryEmail[eq]:${exact(q.toLowerCase())}`
    : `or(name.firstName[ilike]:${like(q)},name.lastName[ilike]:${like(q)},emails.primaryEmail[ilike]:${like(q)})`;
  return (await list(ctx, 'people', f, n)).map((p) => person(p, ctx));
}

// CRM members (the people tasks can be given to).
export async function members(ctx) {
  return (await list(ctx, 'workspaceMembers', undefined, 200, 0)).map((m) => ({
    id: m.id,
    email: String(m.userEmail || '').toLowerCase(),
    name: [m.name && m.name.firstName, m.name && m.name.lastName].filter(Boolean).join(' '),
  }));
}
const memberName = (m) => (m ? m.name || m.email : 'nobody');

// The member `who` names (email or name); with no `who`, the signed-in person
// if they are a member. "me" is the signed-in person; null for "nobody".
export async function assigneeFor(ctx, who) {
  const w = String(who || '').trim().toLowerCase();
  if (/^(nobody|no one|none|unassigned)$/.test(w)) return null;
  const all = await members(ctx);
  const self = all.find((m) => m.email === String(ctx.user.email || '').toLowerCase()) || null;
  if (!w) return self;
  if (/^(me|mine|myself)$/.test(w)) {
    if (!self) throw fail('You aren\'t a CRM member, so nothing can be given to you. Name a member instead.');
    return self;
  }
  let hit = all.filter((m) => m.email === w || m.name.toLowerCase() === w);
  if (!hit.length) hit = all.filter((m) => m.name.toLowerCase().split(/\s+/).includes(w) || m.email.split('@')[0] === w);
  if (hit.length === 1) return hit[0];
  throw fail(hit.length
    ? `More than one CRM member matches "${who}": ${hit.map(memberName).join(', ')}. Give their email.`
    : `Nobody in the CRM matches "${who}". Members: ${all.map((m) => `${memberName(m)} (${m.email})`).join(', ')}.`);
}

async function addTargeted(ctx, kind, target, record) {
  const created = first((await ctx.apps.crm.call('POST', `/rest/${kind}s`, { json: record })).body);
  if (!created || !created.id) throw fail(`The CRM didn't return the new ${kind}`);
  try {
    await ctx.apps.crm.call('POST', `/rest/${kind}Targets`, { json: { [kind + 'Id']: created.id, [TARGET[target.type]]: target.id } });
  } catch (e) {
    throw fail(`The ${kind} was made (id ${created.id}) but couldn't be put on that ${target.type}: ${e.message}`);
  }
  return created;
}

// A task from an email campaign step (POST /hooks/crm-task, see
// marketing_add_campaign_task) on the contact's CRM person, who is added if
// missing. Skips a contact who already has an open task with that title.
// d: {email, contact_id, firstname, lastname, title, details, due_days, assignee, campaign}
export async function campaignTask(ctx, d, now = Date.now()) {
  const email = String(d.email || '').trim().toLowerCase();
  if (!isEmail(email)) return { skipped: 'the contact has no email address' };
  const title = clip(d.title, 150) || 'Follow up';
  let p = null;
  if (/^\d+$/.test(String(d.contact_id || ''))) {
    // marketingId exists once the email marketing sync is set up; before that the CRM answers 400.
    const r = await ctx.apps.crm.call('GET', '/rest/people', { query: { limit: 1, depth: 0, filter: `marketingId[eq]:${Number(d.contact_id)}` }, ok: [400] });
    if (r.status === 200) [p] = rows(r.body);
  }
  if (!p) [p] = await list(ctx, 'people', `emails.primaryEmail[eq]:${exact(email)}`, 1, 0);
  let added = false;
  if (!p) {
    const name = { firstName: String(d.firstname || '').trim() || email.split('@')[0], lastName: String(d.lastname || '').trim() };
    p = first((await ctx.apps.crm.call('POST', '/rest/people', { json: { name, emails: { primaryEmail: email } } })).body);
    if (!p || !p.id) throw fail('The CRM didn\'t return the new person');
    added = true;
  } else {
    const open = (await list(ctx, 'taskTargets', `${TARGET.person}[eq]:${exact(p.id)}`, 100)).map((x) => x.task).filter(Boolean);
    if (open.some((t) => t.title === title && t.status !== 'DONE')) return { skipped: 'already has this task', person: p.id };
  }
  const who = d.assignee ? (await members(ctx)).find((m) => m.email === String(d.assignee).trim().toLowerCase()) : null;
  const days = Math.min(Math.max(parseInt(d.due_days, 10) || 0, 0), 90);
  const rec = {
    title, status: 'TODO',
    bodyV2: { markdown: [clip(d.details, 5000), `_From the email campaign${d.campaign ? ` "${clip(d.campaign, 190)}"` : ''}_`].filter(Boolean).join('\n\n') },
    dueAt: `${new Date(now + days * 86400000).toISOString().slice(0, 10)}T17:00:00.000Z`,
  };
  if (who) rec.assigneeId = who.id;
  const t = await addTargeted(ctx, 'task', { type: 'person', id: p.id }, rec);
  return { created: true, task: t.id, person: p.id, person_added: added, assigned_to: who ? who.email : null };
}

const TASK_STATUS = { todo: 'TODO', in_progress: 'IN_PROGRESS', done: 'DONE' };
const taskStatus = (v) => ({ TODO: 'to do', IN_PROGRESS: 'in progress', DONE: 'done' }[v] || (v ? words(v) : 'to do'));
const day = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// Tasks with what each is on (person, company or opportunity, with its name) and who has it.
async function taskRows(ctx, tasks) {
  if (!tasks.length) return [];
  const ids = tasks.map((t) => exact(t.id)).join(',');
  const targets = await list(ctx, 'taskTargets', `taskId[in]:[${ids}]`, 200, 1);
  const on = new Map();
  for (const x of targets) {
    const type = x.targetPersonId ? 'person' : x.targetCompanyId ? 'company' : x.targetOpportunityId ? 'opportunity' : null;
    if (!type || on.has(x.taskId)) continue;
    const rec = x[type] || x['target' + type[0].toUpperCase() + type.slice(1)];
    const id = x[TARGET[type]];
    const name = !rec ? undefined : type === 'person' ? person(rec, ctx).name : rec.name;
    on.set(x.taskId, { type, id, name: name || undefined, url: link(ctx, type, id) });
  }
  const who = tasks.some((t) => t.assigneeId) ? await members(ctx) : [];
  return tasks.map((t) => ({
    id: t.id, title: t.title, status: taskStatus(t.status), due: t.dueAt ? String(t.dueAt).slice(0, 10) : undefined,
    assigned_to: t.assigneeId ? memberName(who.find((m) => m.id === t.assigneeId)) : 'nobody',
    on: on.get(t.id),
  }));
}

const targetInput = {
  target_type: { type: 'string', enum: ['person', 'company', 'opportunity'], description: 'What the record is attached to' },
  target_id: str('Its id (from crm_search)', 64),
};

export default [
  {
    name: 'crm_search', app: 'crm', title: 'Search the CRM',
    description: 'Find people, companies and opportunities in the CRM by name or email. Returns ids and links to use with the other crm_ tools.',
    input: {
      properties: {
        query: str('Name, email or part of one', 100),
        types: { type: 'array', items: { type: 'string', enum: ['people', 'companies', 'opportunities'] }, description: 'What to look in (default: all three)', maxItems: 3 },
        limit: limit(10),
      },
      required: ['query'],
    },
    async run({ query, types, limit: n = 5 }, ctx) {
      if (query.trim().length < 2) throw fail('Give at least two characters to search for.');
      const want = new Set(types && types.length ? types : ['people', 'companies', 'opportunities']);
      const [p, c, o] = await Promise.all([
        want.has('people') ? findPeople(ctx, query.trim(), n) : [],
        want.has('companies') ? list(ctx, 'companies', `name[ilike]:${like(query)}`, n, 0).then((r) => r.map((x) => company(x, ctx))) : [],
        want.has('opportunities') ? list(ctx, 'opportunities', `name[ilike]:${like(query)}`, n).then((r) => r.map((x) => opportunity(x, ctx))) : [],
      ]);
      return { people: p, companies: c, opportunities: o };
    },
  },
  {
    name: 'crm_get', app: 'crm', title: 'Open a CRM record',
    description: 'One person, company or opportunity with its latest notes and tasks.',
    input: { properties: { type: targetInput.target_type, id: targetInput.target_id }, required: ['type', 'id'] },
    async run({ type, id }, ctx) {
      const r = await ctx.apps.crm.call('GET', `/rest/${OBJ[type]}/${encodeURIComponent(id)}`, { query: { depth: 1 } });
      const rec = first(r.body);
      if (!rec) throw fail(`No ${type} with that id.`);
      const f = `${TARGET[type]}[eq]:${exact(id)}`;
      const [nt, tt] = await Promise.all([
        list(ctx, 'noteTargets', f, 10),
        list(ctx, 'taskTargets', f, 10),
      ]);
      const tasks = tt.map((x) => x.task).filter(Boolean);
      const who = tasks.some((t) => t.assigneeId) ? await members(ctx) : [];
      return {
        ...shape[type](rec, ctx),
        notes: nt.map((x) => x.note).filter(Boolean).map((n) => ({ id: n.id, title: n.title, created: n.createdAt, body: clip(n.bodyV2 && n.bodyV2.markdown, 800) })),
        tasks: tasks.map((t) => ({
          id: t.id, title: t.title, status: t.status, due: t.dueAt,
          assigned_to: t.assigneeId ? memberName(who.find((m) => m.id === t.assigneeId)) : undefined,
        })),
      };
    },
  },
  {
    name: 'crm_create_person', app: 'crm', write: true, title: 'Add a person to the CRM',
    description: 'Add a person. If someone with that email is already in the CRM, returns them instead of making a duplicate.',
    input: {
      properties: {
        email: str('Email address', 200),
        first_name: str('First name', 100),
        last_name: str('Last name', 100),
        job_title: str('Job title', 100),
        company_id: str('Company id (from crm_search)', 64),
      },
      required: ['email', 'first_name'],
    },
    async run(a, ctx) {
      if (!isEmail(a.email)) throw fail('That email address doesn\'t look right.');
      const [found] = await findPeople(ctx, a.email, 1);
      if (found) return { already_there: true, ...found };
      const rec = { name: { firstName: a.first_name, lastName: a.last_name || '' }, emails: { primaryEmail: a.email.toLowerCase() } };
      if (a.job_title) rec.jobTitle = a.job_title;
      if (a.company_id) rec.companyId = a.company_id;
      const p = first((await ctx.apps.crm.call('POST', '/rest/people', { json: rec })).body);
      return { created: true, ...person(p, ctx) };
    },
  },
  {
    name: 'crm_create_company', app: 'crm', write: true, title: 'Add a company to the CRM',
    description: 'Add a company. If one with the same name exists, returns it instead.',
    input: { properties: { name: str('Company name', 150), domain: str('Website, e.g. https://acme.example', 200) }, required: ['name'] },
    async run({ name, domain }, ctx) {
      const [same] = await list(ctx, 'companies', `name[eq]:${exact(name)}`, 1, 0);
      if (same) return { already_there: true, ...company(same, ctx) };
      const rec = { name };
      if (domain) rec.domainName = { primaryLinkUrl: /^https?:\/\//.test(domain) ? domain : 'https://' + domain };
      const c = first((await ctx.apps.crm.call('POST', '/rest/companies', { json: rec })).body);
      return { created: true, ...company(c, ctx) };
    },
  },
  {
    name: 'crm_add_note', app: 'crm', write: true, title: 'Add a note in the CRM',
    description: 'Add a note to a person, company or opportunity. The note says it was added through Claude, and for whom.',
    input: {
      properties: { ...targetInput, title: str('Note title', 150), body: str('Note text (Markdown)', 20000) },
      required: ['target_type', 'target_id', 'title', 'body'],
    },
    async run({ target_type, target_id, title, body }, ctx) {
      const n = await addTargeted(ctx, 'note', { type: target_type, id: target_id }, { title, bodyV2: { markdown: `${body}\n\n_${stamp(ctx)}_` } });
      return { created: true, note_id: n.id, url: link(ctx, target_type, target_id) };
    },
  },
  {
    name: 'crm_create_task', app: 'crm', write: true, title: 'Add a task in the CRM',
    description: 'Add a to-do on a person, company or opportunity, assigned to a CRM member (by default the person asking).',
    input: {
      properties: {
        ...targetInput, title: str('Task', 150), body: str('Details (Markdown)', 5000), due: str('Due date, YYYY-MM-DD', 10),
        assignee: str('Who does it: a CRM member\'s email or name. Default: the person asking. "nobody" leaves it unassigned.', 200),
      },
      required: ['target_type', 'target_id', 'title'],
    },
    async run({ target_type, target_id, title, body, due, assignee }, ctx) {
      if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw fail('Give the due date as YYYY-MM-DD.');
      const who = await assigneeFor(ctx, assignee);
      const rec = { title, status: 'TODO', bodyV2: { markdown: `${body || ''}\n\n_${stamp(ctx)}_`.trim() } };
      if (due) rec.dueAt = `${due}T17:00:00.000Z`;
      if (who) rec.assigneeId = who.id;
      const t = await addTargeted(ctx, 'task', { type: target_type, id: target_id }, rec);
      const out = { created: true, task_id: t.id, assigned_to: memberName(who), url: link(ctx, target_type, target_id) };
      if (!who && !assignee) out.unassigned_because = 'You aren\'t a CRM member, so nobody has it yet. Name someone to give it to them.';
      return out;
    },
  },
  {
    name: 'crm_create_opportunity', app: 'crm', write: true, title: 'Add an opportunity (deal) to the CRM',
    description: 'Add an opportunity for a person, linked to them as its point of contact and to their company. '
      + 'If an opportunity with the same name exists, returns it instead. Find the person first with crm_search (or add them with crm_create_person).',
    input: {
      properties: {
        name: str('Opportunity name, e.g. "Acme - annual plan"', 150),
        person_id: str('Point of contact: the person\'s id (from crm_search)', 64),
        company_id: str('Company id (from crm_search); defaults to the person\'s company', 64),
        stage: str('Stage, as the CRM names it (for example NEW, SCREENING, MEETING, PROPOSAL, CUSTOMER); defaults to the CRM\'s first stage', 60),
        amount: { type: 'number', minimum: 0, description: 'Deal value' },
        currency: str('Currency of the amount, 3-letter code such as USD or EUR', 3),
        close_date: str('Expected close date, YYYY-MM-DD', 10),
        note: str('Optional note to add to the opportunity (Markdown)', 5000),
      },
      required: ['name', 'person_id'],
    },
    async run(a, ctx) {
      if (a.close_date && !/^\d{4}-\d{2}-\d{2}$/.test(a.close_date)) throw fail('Give the close date as YYYY-MM-DD.');
      if (a.amount != null && !/^[A-Za-z]{3}$/.test(a.currency || '')) throw fail('Give the amount\'s currency as a 3-letter code, such as USD.');
      const [same] = await list(ctx, 'opportunities', `name[eq]:${exact(a.name)}`, 1);
      if (same) return { already_there: true, ...opportunity(same, ctx) };
      const pr = first((await ctx.apps.crm.call('GET', `/rest/people/${encodeURIComponent(a.person_id)}`, { query: { depth: 0 }, ok: [400, 404] })).body);
      if (!pr || !pr.id) throw fail('No person with that id. Find them with crm_search first.');
      const rec = { name: a.name, pointOfContactId: pr.id };
      const companyId = a.company_id || pr.companyId;
      if (companyId) rec.companyId = companyId;
      if (a.stage) rec.stage = a.stage.toUpperCase();
      if (a.amount != null) rec.amount = { amountMicros: Math.round(a.amount * 1e6), currencyCode: a.currency.toUpperCase() };
      if (a.close_date) rec.closeDate = `${a.close_date}T17:00:00.000Z`;
      const r = await ctx.apps.crm.call('POST', '/rest/opportunities', { json: rec, ok: [400] });
      if (r.status === 400) throw fail(`The CRM refused that opportunity${a.stage ? ` (stage "${a.stage}"?)` : ''}. Check the stage name in the CRM.`);
      const o = first(r.body);
      if (!o || !o.id) throw fail('The CRM didn\'t return the new opportunity');
      const out = { created: true, ...opportunity(o, ctx), point_of_contact: person(pr, ctx).name || pr.id };
      const body = `${a.note ? a.note + '\n\n' : ''}_${stamp(ctx)}_`;
      try {
        await addTargeted(ctx, 'note', { type: 'opportunity', id: o.id }, { title: 'Opportunity added', bodyV2: { markdown: body } });
      } catch (e) {
        out.note_failed = e.message;
      }
      return out;
    },
  },
  {
    name: 'crm_set_company_status', app: 'crm', write: true, title: 'Set a company\'s status',
    description: 'Set a company\'s Status: Lead, Customer, Former customer or Partner. With the email marketing sync on, its people follow, and Customer also moves them on in email marketing.',
    input: { properties: { id: str('Company id (from crm_search)', 64), status: str('Lead, Customer, Former customer or Partner', 40) }, required: ['id', 'status'] },
    async run({ id, status }, ctx) {
      const want = String(status).trim().toLowerCase();
      const value = Object.keys(STATUSES).find((k) => k.toLowerCase() === want.replace(/\s+/g, '_') || STATUSES[k].toLowerCase() === want);
      if (!value) throw fail(`Unknown status "${status}". Use Lead, Customer, Former customer or Partner.`);
      const r = await ctx.apps.crm.call('PATCH', `/rest/companies/${encodeURIComponent(id)}`, { json: { relationshipStatus: value }, ok: [400, 404] });
      if (r.status === 404) throw fail('No company with that id.');
      if (r.status === 400) throw fail('This CRM has no company Status field yet (it comes with the email marketing sync).');
      return { updated: true, ...company(first(r.body), ctx) };
    },
  },
  {
    name: 'crm_set_opportunity_stage', app: 'crm', write: true, title: 'Move an opportunity to another stage',
    description: 'Change an opportunity\'s stage (for example NEW, SCREENING, MEETING, PROPOSAL, CUSTOMER; the CRM may use its own stages).',
    input: { properties: { id: str('Opportunity id', 64), stage: str('New stage, as the CRM names it', 60) }, required: ['id', 'stage'] },
    async run({ id, stage }, ctx) {
      const r = await ctx.apps.crm.call('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, { json: { stage: stage.toUpperCase() }, ok: [400] });
      if (r.status === 400) throw fail(`The CRM refused stage "${stage}". Open the opportunity to see its stages.`);
      return { updated: true, ...opportunity(first(r.body), ctx) };
    },
  },
  {
    name: 'crm_list_tasks', app: 'crm', title: 'List CRM tasks',
    description: 'Open CRM tasks (to do and in progress), soonest due first: by default the person asking\'s own, or another member\'s, or everyone\'s. Each shows what it is on (person, company or opportunity) with its link. Use the ids with crm_update_task.',
    input: {
      properties: {
        whose: str('Whose tasks: "me" (default), "everyone", "nobody" (unassigned), or a CRM member\'s email or name', 200),
        due_by: str('Only tasks due on or before this day, YYYY-MM-DD', 10),
        include_done: { type: 'boolean', description: 'Also list done tasks' },
        limit: limit(50),
      },
    },
    async run({ whose = 'me', due_by, include_done, limit: n = 20 }, ctx) {
      if (due_by && !day(due_by)) throw fail('Give due_by as YYYY-MM-DD.');
      const w = String(whose).trim().toLowerCase();
      const parts = [];
      let owner = 'everyone';
      if (w !== 'everyone' && w !== 'all') {
        const who = await assigneeFor(ctx, w === 'me' || w === 'mine' ? '' : w);
        if (!who && (w === 'me' || w === 'mine')) throw fail('You aren\'t a CRM member, so you have no tasks. Ask for "everyone" or a member\'s tasks.');
        parts.push(who ? `assigneeId[eq]:${exact(who.id)}` : 'assigneeId[is]:NULL');
        owner = memberName(who);
      }
      if (!include_done) parts.push('status[in]:["TODO","IN_PROGRESS"]');
      if (due_by) parts.push(`dueAt[lte]:"${due_by}T23:59:59.999Z"`);
      const filter = parts.length > 1 ? `and(${parts.join(',')})` : parts[0];
      const r = await ctx.apps.crm.call('GET', '/rest/tasks', { query: { limit: n, depth: 0, filter, order_by: 'dueAt[AscNullsLast]' } });
      return { whose: owner, tasks: await taskRows(ctx, rows(r.body)) };
    },
  },
  {
    name: 'crm_update_task', app: 'crm', write: true, title: 'Change a CRM task',
    description: 'Mark a CRM task done (or to do, in progress), move its due date, give it to someone else, or rename it. Task ids come from crm_list_tasks or crm_get.',
    input: {
      properties: {
        task_id: str('Task id', 64),
        status: { type: 'string', enum: Object.keys(TASK_STATUS), description: 'todo, in_progress or done' },
        due: str('New due date, YYYY-MM-DD, or "none" to clear it', 10),
        assignee: str('Who has it now: "me", a CRM member\'s email or name, or "nobody"', 200),
        title: str('New title', 150),
      },
      required: ['task_id'],
    },
    async run({ task_id, status, due, assignee, title }, ctx) {
      const json = {};
      if (status) json.status = TASK_STATUS[status];
      if (due !== undefined) {
        if (String(due).trim().toLowerCase() === 'none') json.dueAt = null;
        else if (day(due)) json.dueAt = `${due}T17:00:00.000Z`;
        else throw fail('Give the due date as YYYY-MM-DD, or "none".');
      }
      if (assignee !== undefined) {
        const who = await assigneeFor(ctx, String(assignee).trim() || 'nobody');
        json.assigneeId = who ? who.id : null;
      }
      if (title !== undefined) {
        if (!String(title).trim()) throw fail('The title can\'t be empty.');
        json.title = String(title).trim();
      }
      if (!Object.keys(json).length) throw fail('Say what to change: status, due, assignee or title.');
      const r = await ctx.apps.crm.call('PATCH', `/rest/tasks/${encodeURIComponent(task_id)}`, { json, ok: [400, 404] });
      if (r.status === 404 || (r.status === 400 && !first(r.body))) throw fail('No task with that id.');
      const t = first(r.body);
      const [row] = await taskRows(ctx, [t]);
      return { updated: true, ...row };
    },
  },
];
