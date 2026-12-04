// Run by scripts/setup-crm-sync.sh in the n8n container: adds the marketing field
// crm_id, the stop category, the CRM fields and view, the help desk webhook, and the task assignee.

const fs = require('fs');
const crypto = require('crypto');
const { request } = require('../dev/cli.js');
const { client } = require('../lib/http.js');
const { mautic } = require('./mautic.js');
const { twenty, STATUS, TYPE } = require('./twenty.js');
const { config } = require('./config.js');

const FILE = '/home/node/.n8n/provisioning/settings.json';
const HOOK_URL = 'http://n8n:5678/webhook/crm-sync-helpdesk';

async function main() {
  const settings = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const c = settings.crmSync || {};
  if (!settings.mautic || !settings.mautic.password) throw new Error('marketing API password missing: run scripts/setup-provisioning.sh first');
  if (!settings.twenty || !settings.twenty.apiKey) throw new Error('no CRM API key (PROVISION_TWENTY_API_KEY): run scripts/setup-provisioning.sh first');
  const m = mautic(request, settings);
  const t = twenty(request, settings);
  const save = {};

  console.log(`marketing field crm_id: ${(await m.ensureField('crm_id', 'CRM ID')) ? 'added' : 'already there'}`);
  const types = config(settings).types;
  const f = await t.ensureFields(types);
  console.log(`CRM fields: ${f.added.length ? 'added ' + f.added.join(', ') : 'already there'}`);
  save.statusReady = true;
  save.typeReady = types.length > 0;
  try {
    const shown = await t.ensureIndexFields(f.companyObjectId, types.length ? [TYPE, STATUS] : [STATUS]);
    console.log(`CRM companies table: ${shown.length ? 'shows ' + shown.join(', ') : 'already shows Status'}`);
  } catch (e) {
    console.log(`CRM companies table: not changed (${e.message}); add the Status column by hand`);
  }
  try {
    console.log(`CRM view "Warmest first": ${(await t.ensureView(f.personObjectId, 'Warmest first')) ? 'added' : 'already there'}`);
  } catch (e) {
    console.log(`CRM view "Warmest first": not made (${e.message}); sort People by Email clicks by hand`);
  }

  for (const cat of String(c.stopCategories || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    console.log(`marketing campaign category "${cat}": ${(await m.ensureCategory(cat)) ? 'added' : 'already there'}`);
  }

  if (c.assignee) {
    const who = (await t.members()).find((x) => x.email === String(c.assignee).toLowerCase());
    save.assigneeId = who ? who.id : '';
    console.log(`tasks go to: ${who ? c.assignee : `nobody (${c.assignee} isn't a CRM member yet)`}`);
  } else {
    save.assigneeId = '';
    console.log('tasks go to: nobody in particular (set CRM_SYNC_ASSIGNEE)');
  }

  save.secret = c.secret || crypto.randomBytes(24).toString('hex');
  const hd = settings.libredesk || {};
  if ((settings.profiles || []).includes('helpdesk') && hd.token) {
    const call = client(request, { base: hd.url, host: hd.host, name: 'help desk', headers: { Authorization: 'token ' + hd.token } });
    const listed = ((await call('GET', '/api/v1/webhooks')).body || {}).data || [];
    const body = { name: 'CRM sync', url: HOOK_URL, events: ['message.created'], secret: save.secret, is_active: true };
    const have = listed.find((w) => w.url === HOOK_URL);
    if (have) await call('PUT', `/api/v1/webhooks/${have.id}`, { json: body });
    else await call('POST', '/api/v1/webhooks', { json: body });
    console.log(`help desk webhook: ${have ? 'updated' : 'added'}`);
  } else {
    console.log('help desk webhook: skipped (no help desk in this workspace)');
  }

  const cur = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  cur.crmSync = { ...(cur.crmSync || {}), ...save };
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(cur, null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}

main().catch((e) => { console.error('error: ' + e.message); process.exit(1); });
