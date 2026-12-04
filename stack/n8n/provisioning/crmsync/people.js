// CRM person for a marketing contact: find or make, update fields, notes, tasks.
// ctx: {m, t, cfg, dry, log(action), state, now}

const { fieldsOf } = require('./mautic.js');
const { valueOf } = require('./config.js');
const { STATUS, TYPE } = require('./twenty.js');
const { taskMessage } = require('./chat.js');

const domainOf = (email) => String(email).split('@')[1] || '';
const nameOf = (f) => `${f.firstName} ${f.lastName}`.trim() || f.email;

// First and last name for the CRM; a full name in the first-name field is split at its first space.
function crmName(f) {
  const first = String(f.firstName || '').trim();
  const last = String(f.lastName || '').trim();
  if (!first) return { firstName: String(f.email).split('@')[0], lastName: last };
  if (last || !/\s/.test(first)) return { firstName: first, lastName: last };
  const i = first.search(/\s/);
  return { firstName: first.slice(0, i), lastName: first.slice(i).trim() };
}

// The marketing values as CRM fields.
function crmFields(ctx, f, counts) {
  const out = {
    marketingId: f.id,
    marketingLink: { primaryLinkUrl: ctx.m.link(f.id), primaryLinkLabel: 'Marketing' },
    marketingStage: f.stage ? f.stage.name : '',
    marketingPoints: f.points,
    marketingUnsubscribed: !!f.unsubscribed,
  };
  if (f.lastActive) out.marketingLastActive = new Date(f.lastActive).toISOString();
  if (counts) {
    out.marketingOpens = counts.opened.length;
    out.marketingClicks = counts.clicks;
    if (counts.lastOpened) out.marketingLastOpened = counts.lastOpened;
    if (counts.lastClicked) out.marketingLastClicked = counts.lastClicked;
    out.marketingWarm = !!counts.warm;
  }
  return out;
}

// The contact's type as a CRM Type value: their marketing type field, or '' if it isn't one of the types.
function typeOf(ctx, f) {
  const cfg = ctx.cfg;
  if (!cfg.typeField || !f.raw) return '';
  const v = valueOf(f.raw[cfg.typeField]);
  return cfg.types.some((t) => t.value === v) ? v : '';
}

async function companyFor(ctx, f) {
  const domain = domainOf(f.email).toLowerCase();
  if (!domain || ctx.cfg.freeMail.has(domain)) return null;
  const found = await ctx.t.companyByDomain(domain);
  if (found) return found.id;
  if (ctx.dry) { ctx.log({ do: 'create company', domain }); return null; }
  const extra = {};
  if (ctx.cfg.statusReady) extra[STATUS] = 'LEAD';
  const type = ctx.cfg.typeReady ? typeOf(ctx, f) || (ctx.segType && ctx.segType.get(f.id)) || '' : '';
  if (type) extra[TYPE] = type;
  const made = await ctx.t.createCompany(f.company || domain, domain, extra);
  return made && made.id;
}

// The CRM person for contact fields `f` (from fieldsOf), made if missing.
// Returns {id, created}.
async function ensure(ctx, f, { source, counts } = {}) {
  let p = null;
  if (f.crmId) p = await ctx.t.person(f.crmId);
  if (!p) p = await ctx.t.personByMarketingId(f.id);
  if (!p && f.email) p = await ctx.t.personByEmail(f.email);
  if (p) {
    if (!ctx.dry && String(f.crmId) !== String(p.id)) await ctx.m.edit(f.id, { crm_id: p.id });
    return { id: p.id, created: false };
  }
  if (ctx.dry) {
    ctx.log({ do: 'create person', email: f.email, contact: f.id, source });
    return { id: `dry:${f.id}`, created: true };
  }
  const rec = {
    name: crmName(f),
    emails: { primaryEmail: f.email },
    ...crmFields(ctx, f, counts || { opened: [], clicks: 0, warm: false }),
  };
  if (source) rec.marketingSource = source;
  if (f.jobTitle) rec.jobTitle = f.jobTitle;
  const companyId = await companyFor(ctx, f);
  if (companyId) rec.companyId = companyId;
  const made = await ctx.t.createPerson(rec);
  await ctx.m.edit(f.id, { crm_id: made.id });
  ctx.log({ did: 'created person', email: f.email, contact: f.id, person: made.id, source });
  return { id: made.id, created: true };
}

async function update(ctx, personId, f, counts) {
  const rec = crmFields(ctx, f, counts);
  if (ctx.dry) return;
  await ctx.t.updatePerson(personId, rec);
}

async function note(ctx, personId, n) {
  if (ctx.dry || String(personId).startsWith('dry:')) { ctx.log({ do: 'note', person: personId, title: n.title }); return; }
  await ctx.t.addNote(personId, n.title, n.markdown);
  ctx.log({ did: 'note', person: personId, title: n.title });
}

// Due the next day unless `due` (a time in ms) is given. Kept for the reminder email
// when ctx.remember is set, posted to chat when ctx.say is set. Assigned to
// `assigneeId` when given, else crmSync's assignee. Returns the task.
async function task(ctx, personId, title, markdown, due = ctx.now() + 24 * 3600 * 1000, assigneeId = null) {
  const dueAt = new Date(due).toISOString();
  if (ctx.dry || String(personId).startsWith('dry:')) {
    ctx.log({ do: 'task', person: personId, title });
    if (ctx.cfg.chatChannelId && ctx.cfg.chatToken) ctx.log({ do: 'chat post', title });
    return;
  }
  const made = await ctx.t.addTask(personId, { title, markdown, assigneeId: assigneeId || ctx.cfg.assigneeId, dueAt });
  ctx.log({ did: 'task', person: personId, title });
  if (ctx.remember && made && made.id) {
    try { ctx.remember(made.id); } catch (e) { ctx.log({ error: 'remember task', title, message: e.message }); }
  }
  if (!ctx.say || !made || !made.id) return made;
  const mention = assigneeId && assigneeId !== ctx.cfg.assigneeId ? '' : ctx.cfg.chatMention;
  try {
    await ctx.say(taskMessage({ title, link: ctx.t.link('task', made.id), markdown, mention }));
    ctx.log({ did: 'chat post', title });
  } catch (e) {
    ctx.log({ error: 'chat post', title, message: e.message });
  }
  return made;
}

// People in the CRM with a work email and no company, however they were added:
// each is linked to the company for their email's domain (made if missing),
// once per email address. Personal email domains are left alone.
async function linkCompanies(ctx, cursors) {
  const st = ctx.state;
  st.companyLinked = st.companyLinked || {};
  const from = cursors.noCompany || '1970-01-01T00:00:00.000Z';
  for (const p of await ctx.t.peopleWithoutCompanySince(from)) {
    cursors.noCompany = !cursors.noCompany || Date.parse(p.updatedAt) > Date.parse(cursors.noCompany) ? p.updatedAt : cursors.noCompany;
    const email = String((p.emails && p.emails.primaryEmail) || '').trim().toLowerCase();
    const domain = domainOf(email);
    if (!domain || ctx.cfg.freeMail.has(domain) || st.companyLinked[p.id] === email) continue;
    const companyId = await companyFor(ctx, { email, company: '' });
    if (ctx.dry) { ctx.log({ do: 'link company', person: p.id, domain }); continue; }
    if (!companyId) continue;
    await ctx.t.updatePerson(p.id, { companyId });
    st.companyLinked[p.id] = email;
    ctx.log({ did: 'link company', person: p.id, domain, company: companyId });
  }
}

module.exports = { linkCompanies, ensure, update, note, task, crmFields, nameOf, crmName, typeOf, domainOf, fieldsOf };
