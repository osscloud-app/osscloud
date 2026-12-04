// Runs one app's adapter for the items the Sync workflow sends it.
// Every adapter module (adapters/<name>.js) exports create(request, settings)
// returning:
//   list()                         -> accounts: [{id, email, name, active, role?,
//                                     protected?, pending?, blocked?, note?}]
//   ensure(person, account, reasons) -> {status, id?, note?, mail?}
//   deactivate(account)            -> {status, note?}
// `person` is {pk, email, username, name, role: member|admin, knownId}.
// `account` is the app's account found for them (or null).
// Statuses: active, invited, pending, deactivated, blocked, manual, error,
// and would-* in a dry run. `mail` ({subject, text}) is sent to the person.
//
// An adapter must never delete anything, and must not throw for one
// person's problem: the runner turns exceptions into status "error" so one
// failure doesn't stop the rest of the run.

const ADAPTERS = {
  mattermost: () => require('./adapters/mattermost.js'),
  vaultwarden: () => require('./adapters/vaultwarden.js'),
  invoiceninja: () => require('./adapters/invoiceninja.js'),
  mautic: () => require('./adapters/mautic.js'),
  libredesk: () => require('./adapters/libredesk.js'),
  teable: () => require('./adapters/teable.js'),
  social: () => require('./adapters/social.js'),
};

async function runAdapter(ctx, name, items, deps) {
  const request = deps.request || ((options) => ctx.helpers.httpRequest(options));
  const load = ADAPTERS[name];
  if (!load) throw new Error(`no adapter called ${name}`);
  const adapter = load().create(request, deps.settings);
  const out = [];
  for (const item of items) {
    const j = item.json || {};
    const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
    try {
      if (j.op === 'list') {
        out.push({ ...base, status: 'ok', accounts: await adapter.list() });
      } else if (j.dryRun) {
        out.push({ ...base, ...wouldDo(j) });
      } else if (j.op === 'ensure') {
        out.push({ ...base, ...(await adapter.ensure(j.person, j.account, j.reasons || [])) });
      } else if (j.op === 'deactivate') {
        out.push({ ...base, ...(await adapter.deactivate(j.account)) });
      } else {
        out.push({ ...base, status: 'error', note: `unknown op ${j.op}` });
      }
    } catch (e) {
      out.push({ ...base, status: 'error', note: e.message });
    }
  }
  return out;
}

function wouldDo(j) {
  const reasons = j.reasons || [];
  if (j.op === 'deactivate') return { status: 'would-deactivate', note: 'dry run' };
  if (reasons.includes('create')) return { status: 'would-create', note: 'dry run' };
  return { status: 'would-update', note: 'dry run: ' + reasons.join(', ') };
}

module.exports = { runAdapter, ADAPTERS };
