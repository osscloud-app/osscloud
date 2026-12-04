// Marketing activity events: their kind, and their CRM note text.

// Stage labels come as "2: Engaged".
const label = (e) => {
  const l = e && e.eventLabel;
  const s = String((l && typeof l === 'object' ? l.label : l) || '').trim();
  return e && e.event === 'stage.changed' ? s.replace(/^\d+:\s*/, '') : s;
};
// "Thu, Dec 3, 1:50 PM EST" in the given time zone; the year is added when it isn't this year's.
function when(iso, tz) {
  const d = new Date(iso);
  const timeZone = tz || 'UTC';
  const year = (x) => x.toLocaleString('en-US', { timeZone, year: 'numeric' });
  return d.toLocaleString('en-US', {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    ...(year(d) === year(new Date()) ? {} : { year: 'numeric' }),
  });
}
const clean = (v) => String(v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : v).replace(/\s+/g, ' ').trim();

// A click on a tracked link in an email is a page hit with source "email".
const isClick = (e) => e.event === 'page.hit' && e.extra && e.extra.hit && e.extra.hit.source === 'email';
const isOpen = (e) => e.event === 'email.read';
const emailIdOf = (e) => {
  if (isOpen(e)) return Number((e.extra.stat || {}).email_id || (e.extra.stat || {}).emailId || 0) || null;
  if (isClick(e)) return Number(e.extra.hit.sourceId || 0) || null;
  return null;
};
const formIdOf = (e) => (e.event === 'form.submitted' && e.extra && e.extra.form ? Number(e.extra.form.id) : null);
const contactOf = (e) => Number(e.contactId || (e.extra && e.extra.lead_id) || 0) || null;

// A form event's answers as [field, value] pairs, without the form id.
const answers = (e) => Object.entries((e.extra && e.extra.submission && e.extra.submission.results) || {})
  .filter(([k, v]) => k !== 'form_id' && clean(v)).map(([k, v]) => [k, clean(v)]);

// {title, markdown} for a key event, or null for events that only move counts.
function note(e, links = {}, tz) {
  const at = when(e.timestamp, tz);
  if (e.event === 'form.submitted') {
    const form = (e.extra && e.extra.form) || {};
    const lines = answers(e).map(([k, v]) => `- ${k}: ${v}`);
    const page = e.extra && e.extra.page && (e.extra.page.title || e.extra.page.url);
    return {
      title: `Form: ${form.name || label(e) || 'form'}`,
      markdown: [`Filled in "${form.name || label(e)}" on ${at}.`, page ? `Page: ${page}` : '', lines.length ? lines.join('\n') : '', links.marketing ? `Marketing record: ${links.marketing}` : '']
        .filter(Boolean).join('\n\n'),
    };
  }
  if (e.event === 'asset.download') {
    return { title: `Downloaded: ${label(e) || 'a file'}`, markdown: `Downloaded "${label(e)}" on ${at}.` };
  }
  if (isClick(e)) {
    const h = e.extra.hit;
    const email = h.sourceName || (h.sourceId ? `email ${h.sourceId}` : 'an email');
    return { title: `Clicked a link in "${email}"`, markdown: `Clicked ${h.url || label(e)} in "${email}" on ${at}.` };
  }
  if (e.event === 'stage.changed') {
    return { title: `Stage: ${label(e)}`, markdown: `Moved to the stage "${label(e)}" on ${at}.` };
  }
  if (e.event === 'email.replied') {
    return { title: `Replied to "${label(e)}"`, markdown: `Replied to "${label(e)}" on ${at}.` };
  }
  return null;
}

// One note listing past events.
function history(events, reason, links = {}, tz) {
  const lines = [];
  let opens = 0;
  for (const e of events) {
    if (isOpen(e)) { opens += 1; continue; }
    const n = note(e);
    if (n) lines.push(`- ${when(e.timestamp, tz)}: ${n.title}`);
    if (e.event === 'form.submitted') for (const [k, v] of answers(e)) lines.push(`  - ${k}: ${v}`);
  }
  return {
    title: 'Marketing history so far',
    markdown: [
      `Added to the CRM because: ${reason}.`,
      lines.length ? lines.join('\n') : 'No form fills, downloads or clicks yet.',
      opens ? `Opened ${plural(opens, 'marketing email', 'marketing emails')}.` : '',
      links.marketing ? `Marketing record: ${links.marketing}` : '',
    ].filter(Boolean).join('\n\n'),
  };
}

// The CRM's placeholder for an email subject or event title it doesn't share.
const HIDDEN = 'FIELD_RESTRICTED_ADDITIONAL_PERMISSIONS_REQUIRED';
const shown = (v) => (v === HIDDEN ? '' : String(v || ''));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Automatic replies and robot senders.
const AUTO_SUBJECT = /^(auto(matic)?[ :-]|automatic reply|auto[- ]?reply|out of (the )?office|away from|on vacation|undeliverable|delivery status|mail delivery|returned mail|r[ée]ponse automatique|respuesta autom[áa]tica|automatische antwort|abwesenheit)/i;
const ROBOT = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|notifications?)@/i;
const isAuto = (subject, email) => AUTO_SUBJECT.test(String(subject || '').trim()) || ROBOT.test(String(email || ''));

module.exports = { note, history, isClick, isOpen, emailIdOf, formIdOf, contactOf, label, when, isAuto, HIDDEN, shown, plural };
