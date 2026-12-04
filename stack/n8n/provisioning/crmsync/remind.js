// The outstanding-tasks email: the sync's tasks still To do after
// crmSync.remindHours, oldest first, to crmSync.remindTo.
// -> { send: false, why } or { send: true, from, to, subject, html, text, count }

const { config } = require('./config.js');
const { twenty } = require('./twenty.js');
const { client } = require('../lib/http.js');

const FILE = 'crmsync-tasks.jsonl';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const CHUNK = 50;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hex = (c, d) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? c : d);

// Ids of the tasks the sync made, from the file people.task appends to.
function madeIds(fs, dir) {
  let text = '';
  try { text = fs.readFileSync(`${dir}/${FILE}`, 'utf8'); } catch (e) { return []; }
  const ids = new Set();
  for (const line of text.split('\n')) {
    try { const x = JSON.parse(line); if (x && x.id) ids.add(String(x.id)); } catch (e) { /* skip */ }
  }
  return [...ids];
}

// Appends one task id to that file.
function remember(fs, dir, id, at) {
  fs.appendFileSync(`${dir}/${FILE}`, JSON.stringify({ id, at }) + '\n', { mode: 0o600 });
}

function when(ms, tz) {
  const d = new Date(ms);
  const opt = (o) => d.toLocaleString('en-US', { timeZone: tz, ...o });
  return `${opt({ weekday: 'short' })}, ${opt({ month: 'short', day: 'numeric' })}, ${opt({ hour: 'numeric', minute: '2-digit' })}`;
}

// "Phone: ..." from the task's text, else the person's phone.
function phoneOf(task, person) {
  const m = String((task.bodyV2 && task.bodyV2.markdown) || '').match(/^Phone: (.+)$/m);
  if (m) return m[1].trim();
  const p = person && person.phones;
  if (!p || !p.primaryPhoneNumber) return '';
  return [p.primaryPhoneCallingCode, p.primaryPhoneNumber].filter(Boolean).join(' ');
}

const nameOf = (m) => (m && m.name ? [m.name.firstName, m.name.lastName].filter(Boolean).join(' ') : '');

// The workspace's brand (People > Branding), or defaults.
async function brandOf(request, settings) {
  const out = { primary: '#1f2937', accent: '#1f2937', tint: '#f3f4f6', logo: '' };
  if (!settings.caddyUrl) return out;
  try {
    const call = client(request, { base: settings.caddyUrl, host: settings.appsHost, name: 'brand' });
    const b = (await call('GET', '/.oss-brand/brand.json')).body;
    const j = typeof b === 'string' ? JSON.parse(b) : b;
    const t = (j && j.tokens && j.tokens.light) || {};
    out.primary = hex(t.primary, out.primary);
    out.accent = hex(j && j.color, out.primary);
    out.tint = hex(t.tint, out.tint);
    if (j && j.logo && settings.appsHost) out.logo = `https://${settings.appsHost}/.oss-brand/${encodeURIComponent(j.logo)}?v=${Number(j.version) || 0}`;
  } catch (e) { /* defaults */ }
  return out;
}

function compose({ items, brand, company, hours, listUrl }) {
  const n = items.length;
  const subject = `${n} marketing lead task${n === 1 ? ' is' : 's are'} still outstanding`;
  const intro = `${n === 1 ? 'This task was' : 'These tasks were'} made more than ${hours} hours ago and ${n === 1 ? 'is' : 'are'} still To do in the CRM. Tasks marked In progress or Done aren't listed.`;
  const footer = `Sent each weekday at 8:00 AM while a marketing lead task stays To do for more than ${hours} hours. Mark a task In progress or Done in the CRM and it drops off the next email.`;
  const font = "ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
  const cards = items.map((x) => `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;border:1px solid #e3e6ec;border-left:4px solid ${brand.accent};border-radius:10px;margin-bottom:12px;">
      <tr><td style="padding:14px 16px;">
        <div style="font-size:15px;font-weight:600;line-height:1.4;"><a href="${esc(x.link)}" style="color:#0e1726;text-decoration:underline;text-decoration-color:${brand.accent};">${esc(x.title)}</a></div>
        <div style="font-size:14px;color:#3a4558;margin-top:6px;line-height:1.6;">
          Made ${esc(x.made)} &middot; <b style="color:${brand.primary};">${x.days} days outstanding</b>${x.assignee ? ` &middot; ${esc(x.assignee)}` : ''}
          ${x.phone ? `<br>Phone: ${esc(x.phone)}` : ''}${x.email ? `<br>${esc(x.email)}` : ''}
        </div>
      </td></tr>
    </table>`).join('');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;background:#f6f7f9;font-family:${font};color:#0e1726;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 0 32px;"><tr><td align="center">
<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:14px;border:1px solid #e3e6ec;">
  <tr><td style="padding:20px 32px;border-bottom:4px solid ${brand.accent};">
    ${brand.logo ? `<img src="${esc(brand.logo)}" alt="${esc(company)}" height="40" style="display:block;height:40px;width:auto;">` : `<div style="font-size:18px;font-weight:700;">${esc(company)}</div>`}
  </td></tr>
  <tr><td style="padding:28px 32px 8px;">
    <div style="font-size:13px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:${brand.primary};">Still outstanding</div>
    <h1 style="margin:6px 0 0;font-size:24px;line-height:1.3;color:#0e1726;">${esc(subject)}</h1>
    <p style="margin:12px 0 0;font-size:15px;line-height:1.55;color:#3a4558;">${esc(intro)}</p>
  </td></tr>
  <tr><td style="padding:16px 32px 4px;">${cards}
  </td></tr>
  <tr><td style="padding:8px 32px 28px;">
    <a href="${esc(listUrl)}" style="display:inline-block;background:${brand.primary};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 20px;border-radius:10px;">Open all tasks in the CRM</a>
  </td></tr>
  <tr><td style="padding:16px 32px 24px;border-top:1px solid #e3e6ec;font-size:12.5px;line-height:1.6;color:#5b6577;">${esc(footer)}</td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = [subject, '', intro, '',
    ...items.map((x) => [x.title, `Made ${x.made}, ${x.days} days outstanding${x.assignee ? `, ${x.assignee}` : ''}`, x.phone && `Phone: ${x.phone}`, x.email, x.link].filter(Boolean).join('\n') + '\n'),
    `All tasks: ${listUrl}`, '', footer].join('\n');
  return { subject, html, text };
}

// deps: {settings, request, fs, now}
async function run(deps) {
  const settings = deps.settings;
  const cfg = config(settings);
  const now = (deps.now || Date.now)();
  if (!cfg.enabled) return { send: false, why: 'CRM sync is off' };
  if (cfg.dryRun) return { send: false, why: 'dry run' };
  if (!cfg.remindTo.length) return { send: false, why: 'no CRM_SYNC_REMIND_TO' };
  if (!(settings.mail && settings.mail.enabled && settings.mail.from)) return { send: false, why: 'mail is not set up' };
  const ids = madeIds(deps.fs, settings.cacheDir);
  if (!ids.length) return { send: false, why: 'no tasks made yet' };
  const t = twenty(deps.request, settings);
  const cutoff = now - cfg.remindHours * HOUR;
  const tasks = [];
  for (let i = 0; i < ids.length; i += CHUNK) tasks.push(...await t.tasksByIds(ids.slice(i, i + CHUNK)));
  const due = tasks.filter((x) => x.status === 'TODO' && !x.deletedAt && Date.parse(x.createdAt) <= cutoff)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (!due.length) return { send: false, why: 'nothing outstanding', checked: tasks.length };
  const personIds = [...new Set(due.flatMap((x) => ((x.taskTargets && (x.taskTargets.edges ? x.taskTargets.edges.map((e) => e.node) : x.taskTargets)) || [])
    .map((tt) => tt.targetPersonId).filter(Boolean)))];
  const people = new Map();
  for (let i = 0; i < personIds.length; i += CHUNK) for (const p of await t.peopleByIds(personIds.slice(i, i + CHUNK))) people.set(p.id, p);
  const tz = cfg.timeZone || 'UTC';
  const items = due.map((x) => {
    const tts = (x.taskTargets && (x.taskTargets.edges ? x.taskTargets.edges.map((e) => e.node) : x.taskTargets)) || [];
    const person = tts.map((tt) => people.get(tt.targetPersonId)).find(Boolean);
    return {
      title: x.title,
      link: t.link('task', x.id),
      made: when(Date.parse(x.createdAt), tz),
      days: Math.floor((now - Date.parse(x.createdAt)) / DAY),
      assignee: nameOf(x.assignee),
      phone: phoneOf(x, person),
      email: (person && person.emails && person.emails.primaryEmail) || '',
    };
  });
  const brand = await brandOf(deps.request, settings);
  const mail = compose({
    items, brand, company: settings.workspaceName || 'CRM', hours: cfg.remindHours,
    listUrl: `https://${settings.twenty.host}/objects/tasks`,
  });
  return {
    send: true, count: items.length,
    from: `${settings.workspaceName ? settings.workspaceName + ' CRM' : 'CRM'} <${settings.mail.from}>`,
    to: cfg.remindTo.join(','), ...mail,
  };
}

module.exports = { run, compose, madeIds, remember, phoneOf, when };
