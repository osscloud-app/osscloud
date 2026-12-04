// The steps of the "Provision · Sync" workflow (stack/n8n/workflows/).
// Each Code node there loads this file and calls one function:
//
//   Plan    -> plan()     who should have which app, per app in this run
//   List    -> (adapter workflows, op "list")
//   Decide  -> decide()   compare, apply the safety rules, list actions
//   Apply   -> (adapter workflows, op "ensure"/"deactivate", or a no-op)
//   Record  -> record()   write each person's status into Authentik, and
//                         return emails to send (invite notes, alerts)
//
// Settings and secrets come from settings.json in n8n's data folder
// (written by scripts/setup-provisioning.sh), never from workflow data.

const { authentik } = require('./lib/authentik.js');
const R = require('./lib/reconcile.js');
const { acquire } = require('./lib/lock.js');

const SETTINGS = '/home/node/.n8n/provisioning/settings.json';

function readSettings(fs) {
  return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
}

const requester = (ctx) => (options) => ctx.helpers.httpRequest(options);

// What started this run: an Authentik event (webhook), the hourly schedule,
// or a manual run. Webhook bodies are {action, model, pk, name, actor}.
function triggerOf(items) {
  const first = (items[0] && items[0].json) || {};
  const ev = first.body && first.body.model ? first.body : null;
  if (!ev) return { kind: 'full' };
  if (ev.model === 'user' && ev.action !== 'model_deleted' && ev.pk !== undefined) {
    return { kind: 'user', pk: Number(ev.pk), event: ev };
  }
  if (ev.model === 'group' && String(ev.name || '').startsWith('app-')) {
    return { kind: 'group', group: String(ev.name), event: ev };
  }
  return { kind: 'full', event: ev };
}

// What decides which app gates a person passes (Caddy's check for CRM and
// Projects, the launcher's tiles): their app groups and admins. Those come
// from their gate sign-in, made when they signed in, so when this changes
// their gate sign-in is ended (Record) and the next page load picks up the
// new groups without asking for a password.
const accessOf = (u) => (u.is_active ? u.groups.filter((g) => g.startsWith('app-') || g === 'admins').sort().join(',') : '');

// One item per app to sync: {app, label, workflowId, dryRun, scope, want, people}.
// One run at a time (lib/lock.js): taken here, given back in record().
async function plan(ctx, items, deps) {
  const release = await acquire(deps.settings);
  try {
    const out = await planLocked(ctx, items, deps);
    if (!out.length) release(); // nothing to do: Record won't run
    return out;
  } catch (e) {
    release();
    throw e;
  }
}

async function planLocked(ctx, items, deps) {
  const settings = deps.settings;
  const ak = authentik(deps.request || requester(ctx), settings);
  const trigger = triggerOf(items);
  const [groups, users] = await Promise.all([ak.appGroups(), ak.users()]);
  let apps = R.registry(groups, settings);
  if (trigger.kind === 'group') {
    apps = apps.filter((a) => a.groups.member === trigger.group || a.groups.admin === trigger.group);
  }
  let scopeUser = null;
  if (trigger.kind === 'user') {
    scopeUser = users.find((u) => u.pk === trigger.pk);
    // A service account or a user that's gone: nothing to do for them here.
    if (!scopeUser || scopeUser.type !== 'internal') return [];
  }
  // People the run may record a status for (in scope, real users).
  const people = users
    .filter((u) => u.type === 'internal' && u.email && (!scopeUser || u.pk === scopeUser.pk))
    .map((u) => ({ pk: u.pk, email: u.email, username: u.username, attributes: u.attributes, access: accessOf(u) }));
  // The workspace's own admins get problem alerts (with settings.alertEmails).
  const admins = users.filter((u) => u.is_active && u.email && u.groups.includes('admins')).map((u) => u.email);
  return apps.map((app) => {
    const want = R.desired(app, users);
    let scope = null;
    if (scopeUser) {
      const prev = ((scopeUser.attributes.provisioning || {})[app.app]) || {};
      scope = { pk: scopeUser.pk, email: scopeUser.email, knownId: prev.id || null };
    }
    return { json: { op: 'list', app: app.app, label: app.label, adapter: app.adapter, workflowId: app.workflowId, dryRun: app.dryRun, trigger: trigger.kind, scope, want, people, admins } };
  });
}

// Pair each planned app with the accounts its adapter listed, and decide.
// Returns the actions (each sent to its adapter) plus one summary item (sent
// to the no-op workflow) that carries what Record needs.
function decide(planItems, listItems, deps) {
  const settings = deps.settings;
  const lists = {};
  for (const it of listItems) if (it.json && it.json.app) lists[it.json.app] = it.json;
  const out = [];
  const summary = { op: 'summary', workflowId: 'provision-noop', apps: [], baseline: {}, errors: [], breakers: [] };
  const bulkOk = settings.bulkOkUntil && Date.parse(settings.bulkOkUntil) > Date.now();
  for (const { json: p } of planItems) {
    const listed = lists[p.app];
    summary.apps.push({ app: p.app, label: p.label, dryRun: p.dryRun });
    if (!listed || listed.status !== 'ok') {
      summary.errors.push({ app: p.app, label: p.label, note: (listed && listed.note) || 'the app did not answer' });
      continue;
    }
    const accounts = listed.accounts || [];
    const canDeactivate = listed.canDeactivate !== false;
    const d = R.diff({ app: p.app }, p.want, accounts, { scope: p.scope, breaker: settings.breaker, bulkOk, canDeactivate });
    const blocked = new Set((d.blocked || []).map((a) => a.id));
    if (d.breaker) summary.breakers.push({ app: p.app, label: p.label, ...d.breaker });
    // Baseline status for everyone in scope; actions override it in Record.
    const base = (summary.baseline[p.app] = {});
    const byEmail = new Map(accounts.map((a) => [R.norm(a.email), a]));
    for (const person of p.people) {
      const prevId = (((person.attributes || {}).provisioning || {})[p.app] || {}).id;
      const acc = (prevId && accounts.find((a) => String(a.id) === String(prevId))) || byEmail.get(R.norm(person.email));
      const wanted = p.want.find((w) => w.pk === person.pk);
      if (acc && acc.active && wanted) base[person.pk] = { status: acc.pending ? 'invited' : 'active', id: acc.id };
      else if (acc && !acc.active) base[person.pk] = { status: 'deactivated', id: acc.id };
      else if (acc && acc.active && !wanted && blocked.has(acc.id)) base[person.pk] = { status: 'blocked', id: acc.id, note: listed.blockedNote || "the app can't deactivate accounts; access is refused at the door" };
      else base[person.pk] = null;
    }
    for (const a of d.actions) {
      out.push({ json: { op: a.op, reasons: a.reasons, app: p.app, label: p.label, adapter: p.adapter, workflowId: p.workflowId, dryRun: p.dryRun, person: a.person, account: a.account } });
    }
  }
  summary.people = planItems.length ? planItems[0].json.people : [];
  summary.admins = planItems.length ? planItems[0].json.admins || [] : [];
  out.push({ json: summary });
  return out;
}

// Write statuses and collect emails. `results` are the Apply outputs: the
// adapters' results plus the summary item passed through the no-op.
async function record(ctx, results, deps) {
  try {
    return await recordLocked(ctx, results, deps);
  } finally {
    releaseLock(deps.settings);
  }
}

// Give back the lock Plan took (this run's, or a crashed one's: same file).
function releaseLock(settings) {
  if (!settings.cacheDir) return;
  try { require('fs').unlinkSync(settings.cacheDir + '/sync.lock'); } catch (e) { /* not held */ }
}

async function recordLocked(ctx, results, deps) {
  const settings = deps.settings;
  const ak = authentik(deps.request || requester(ctx), settings);
  const now = (deps.now || (() => new Date().toISOString()))();
  const summary = (results.find((r) => r.json.op === 'summary') || { json: { baseline: {}, people: [], errors: [], breakers: [], apps: [] } }).json;
  const acted = results.map((r) => r.json).filter((j) => j.op === 'ensure' || j.op === 'deactivate');

  // New status per person per app.
  const next = {};
  for (const [app, base] of Object.entries(summary.baseline || {})) {
    for (const [pk, entry] of Object.entries(base)) {
      next[pk] = next[pk] || {};
      next[pk][app] = entry ? R.statusEntry(entry, now) : null;
    }
  }
  const byEmail = new Map((summary.people || []).map((p) => [R.norm(p.email), p]));
  const problems = [];
  const emails = [];
  for (const r of acted) {
    const who = r.person ? r.person : byEmail.get(R.norm(r.account && r.account.email));
    if (r.status === 'error') problems.push(`${r.label}: ${r.op} ${(r.person && r.person.email) || (r.account && r.account.email) || '?'}: ${r.note}`);
    if (!who) continue;
    next[who.pk] = next[who.pk] || {};
    const id = r.id !== undefined ? r.id : r.account && r.account.id;
    let entry = { ...r, id };
    if (r.mail && who.email && !r.dryRun) {
      if (settings.mail && settings.mail.enabled) {
        emails.push({ to: who.email, subject: r.mail.subject, text: r.mail.text });
      } else {
        // No outgoing mail in this workspace: say so, and give the admin the
        // link to pass on (the People page shows it).
        const link = (String(r.mail.text).match(/https:\/\/\S+/) || [])[0];
        entry = { ...entry, note: `no email sent (mail isn't set up)${link ? `: send them ${link}` : ''}` };
      }
    }
    next[who.pk][r.app] = R.statusEntry(entry, now);
  }

  // Write only what changed (ignoring timestamps).
  // People whose app groups changed since the last run get their gate
  // sign-ins ended (`refresh`), so new access works and removed access stops
  // at their next page load, not when their sign-in expires (up to 12 hours).
  let written = 0;
  const refresh = [];
  for (const p of summary.people || []) {
    const before = ((p.attributes || {}).provisioning) || {};
    const after = { ...before };
    for (const [app, entry] of Object.entries(next[p.pk] || {})) {
      if (entry === null) delete after[app];
      else if (!sameStatus(before[app], entry)) after[app] = entry;
    }
    const accessChanged = p.access !== undefined && (p.attributes || {}).provisioning_access !== p.access;
    if (accessChanged && p.username) refresh.push(p.username);
    if (accessChanged || JSON.stringify(after) !== JSON.stringify(before)) {
      await ak.setProvisioning(p, after, p.access !== undefined ? { provisioning_access: p.access } : {});
      written++;
    }
  }

  for (const e of summary.errors || []) problems.push(`${e.label}: ${e.note}`);
  for (const b of summary.breakers || []) {
    problems.push(`${b.label}: stopped before deactivating ${b.wanted} accounts (limit ${b.limit} per run): ${b.accounts.join(', ')}. ` +
      `If that's intended, run: scripts/setup-provisioning.sh --allow-bulk`);
  }
  let alert = problems.length ? {
    to: [...new Set([...(settings.alertEmails || []), ...(summary.admins || [])].map(R.norm))].join(','),
    subject: `[${settings.workspaceName || 'Workspace'}] App accounts need attention`,
    text: 'Provisioning (Authentik -> apps) hit problems:\n\n- ' + problems.join('\n- ') +
      '\n\nNothing was deleted. The hourly sync retries by itself.\n',
  } : null;
  // The same problems again within a day: don't email again every hour.
  const memo = deps.staticData;
  if (alert && memo) {
    const key = problems.slice().sort().join('\n');
    const last = memo.lastAlert || {};
    if (last.key === key && Date.now() - Date.parse(last.at || 0) < 24 * 3600 * 1000) alert = null;
    else memo.lastAlert = { key, at: now };
  } else if (!alert && memo) {
    delete memo.lastAlert;
  }
  if (alert && !alert.to) alert = null;
  return { written, emails, alert, problems, acted: acted.length, refresh };
}

// Same status, note and id = no need to rewrite (the timestamp alone changed).
function sameStatus(a, b) {
  if (!a || !b) return false;
  if (a.status === 'invited' && b.status === 'invited' && String(a.id || '') === String(b.id || '')) return true;
  return a.status === b.status && (a.note || '') === (b.note || '') && String(a.id || '') === String(b.id || '');
}

module.exports = { readSettings, triggerOf, plan, decide, record, requester, sameStatus };
