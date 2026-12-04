// Removes a contact who responded from the campaigns in crmSync.stopCampaigns or crmSync.stopCategories,
// tags them and adds a follow-up task in the CRM. A reply read as declined or unsubscribe
// gets a CRM note instead of a task; unsubscribe also marks the contact Do Not Contact.

const people = require('./people.js');
const { fieldsOf } = require('./mautic.js');

const TAG = { helpdesk: 'event:replied', replied: 'event:replied', form: 'event:responded', meeting: 'event:meeting', customer: 'event:customer' };
const ANSWER_TAG = { declined: 'event:declined', unsubscribe: 'event:unsubscribe' };
const NO_TASK = new Set(['declined', 'unsubscribe']);

function title(kind, who, detail) {
  if (kind === 'meeting') return `Demo booked: ${who}${detail.when ? ', ' + detail.when : ''}`;
  if (kind === 'form') return `Follow up: ${who} filled in ${detail.form || 'a form'}`;
  return `Follow up: ${who} replied`;
}

const noteTitle = (answer, who) => (answer.kind === 'unsubscribe' ? `Asked to stop emails: ${who}` : `Declined: ${who}`);

const stopsAny = (cfg) => cfg.stopCampaigns.length > 0 || cfg.stopCategories.length > 0;

const what = { helpdesk: 'wrote to the help desk', replied: 'emailed the team', form: 'filled in a form', meeting: 'has a meeting booked', customer: 'became a customer' };
const said = { declined: 'Read as a no thanks.', unsubscribe: 'Read as a request to stop emailing them.', interested: 'Read as interested.', question: 'Read as a question.', other: '' };

// e: {email, kind: helpdesk|replied|form|meeting, formId, form, title, when, subject, link, noTask,
//     answer: {kind, summary} from reading a reply, or read: async () => answer, called for a marketing contact}
async function stop(ctx, e) {
  const email = String(e.email || '').trim().toLowerCase();
  if (!email || !stopsAny(ctx.cfg)) return { skipped: 'nothing to stop' };
  const contacts = await ctx.m.byEmail(email);
  if (!contacts.length) return { skipped: 'not in marketing', email };
  const answer = e.answer || (e.read ? await e.read() : null);
  if (answer && answer.kind === 'automatic') {
    ctx.log({ skipped: 'automatic reply', email, said: answer.summary });
    return { skipped: 'automatic reply', email };
  }
  if (answer && answer.kind === 'unsubscribe') {
    for (const c of contacts) {
      ctx.log({ [ctx.dry ? 'do' : 'did']: 'do not contact', email, contact: c.id });
      if (!ctx.dry) await ctx.m.doNotContact(c.id, 'Asked by reply to stop emails');
    }
  }
  const listed = new Set(ctx.cfg.stopCampaigns);
  const cats = new Set(ctx.cfg.stopCategories.map((x) => x.toLowerCase()));
  const done = [];
  for (const c of contacts) {
    const rows = (await ctx.m.campaignLeads(c.id)).filter((r) => String(r.manually_removed) === '0');
    const series = [];
    for (const r of rows) {
      const id = Number(r.campaign_id);
      const camp = await ctx.campaign(id);
      if (!listed.has(id) && !cats.has(String(camp.category).toLowerCase())) continue;
      // A form doesn't stop the series it starts itself.
      if (e.formId && camp.forms.includes(Number(e.formId))) continue;
      series.push(camp.name || `campaign ${id}`);
      if (!ctx.dry) await ctx.m.removeFromCampaign(id, c.id);
    }
    if (!series.length) continue;
    const tags = [TAG[e.kind] || 'event:responded'];
    if (answer && ANSWER_TAG[answer.kind]) tags.push(ANSWER_TAG[answer.kind]);
    if (!ctx.dry) await ctx.m.edit(c.id, { tags });
    done.push({ contact: c, series });
  }
  if (!done.length) return { skipped: 'not in a listed series', email };

  const f = fieldsOf(done[0].contact);
  const who = people.nameOf(f);
  const names = [...new Set(done.flatMap((d) => d.series))];
  ctx.log({ [ctx.dry ? 'do' : 'did']: 'stop', email, kind: e.kind, answer: answer ? answer.kind : undefined, series: names });
  const person = await people.ensure(ctx, f, { source: 'Responded to email series' });
  if (ctx.state) ctx.state.synced[f.id] = person.id;
  const quiet = answer && NO_TASK.has(answer.kind);
  const body = [
    `${who} (${email}) ${what[e.kind] || 'responded'}${e.subject ? ` ("${e.subject}")` : ''} while in ${names.join(' and ')}. Those emails are stopped.`,
    answer ? [said[answer.kind], answer.summary ? `They said: ${answer.summary}` : ''].filter(Boolean).join(' ') : '',
    quiet ? 'No reply needed.' : '',
    answer && answer.kind === 'unsubscribe' ? 'Marked Do Not Contact in email marketing.' : '',
    e.kind === 'meeting' ? `Meeting: ${e.title || 'meeting'}${e.when ? ' on ' + e.when : ''}.` : '',
    e.hidden ? 'The email\'s subject is hidden by its mailbox\'s sharing setting in the CRM, so it wasn\'t checked for an automatic reply.' : '',
    e.link ? `Conversation: ${e.link}` : '',
    `Marketing: ${done.map((d) => ctx.m.link(d.contact.id)).join(' ')}`,
  ].filter(Boolean).join('\n\n');
  if (quiet) await people.note(ctx, person.id, { title: noteTitle(answer, who), markdown: body });
  else if (!e.noTask) await people.task(ctx, person.id, title(e.kind, who, e), body);
  return { stopped: names, email, kind: e.kind, answer: answer ? answer.kind : undefined, contact: f.id, person: person.id };
}

module.exports = { stop, title, stopsAny };
