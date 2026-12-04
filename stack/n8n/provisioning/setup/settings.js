// Run by scripts/setup-provisioning.sh inside the n8n container (never by
// n8n itself). Keeps /home/node/.n8n/provisioning/settings.json: the hosts,
// app tokens and switches the provisioning workflows read. Only n8n's user
// can read it.
//
//   node settings.js write          stdin: KEY=VALUE lines (from .env and the
//                                   setup steps); keeps switches and the
//                                   values other steps stored
//   node settings.js set <json>     merge a JSON object (switches)
//   node settings.js app <app> <json>  merge into apps.<app>
//   node settings.js crm <json>     merge into crmSync (scripts/setup-crm-sync.sh)
//   node settings.js status         print switches (never secrets)
//   node settings.js get <path>     print one non-secret value (e.g. mautic.memberRole)

const fs = require('fs');
const DIR = '/home/node/.n8n/provisioning';
const FILE = DIR + '/settings.json';

function read() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return null; }
}
function save(s) {
  fs.mkdirSync(DIR + '/cache', { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(s, null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}
function stdinEnv() {
  const env = {};
  for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}
const list = (v) => String(v || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

function build(env, prev) {
  const p = prev || {};
  const keep = (section, key) => (p[section] && p[section][key] !== undefined ? p[section][key] : undefined);
  return {
    workspaceName: env.COMPANY_NAME || p.workspaceName || '',
    profiles: list(env.COMPOSE_PROFILES),
    // The launcher's public name: brand files are read through Caddy with it.
    appsHost: env.APPS_HOST || p.appsHost || '',
    // This workspace's Caddy by its own network alias (stack/infra.yaml). Not
    // plain "caddy": the front door joins every workspace network under that
    // name too.
    caddyUrl: env.WORKSPACE_ID ? `http://${env.WORKSPACE_ID}-caddy:80` : (p.caddyUrl || ''),
    // Switches (survive re-runs): new installs start in dry run unless told.
    dryRun: p.dryRun !== undefined ? p.dryRun : env.START_LIVE !== '1',
    apps: p.apps || {},
    bulkOkUntil: p.bulkOkUntil || null,
    // Marketing -> CRM sync: kept as scripts/setup-crm-sync.sh wrote it.
    crmSync: p.crmSync || undefined,
    // Booking's shared pages in Chat: kept as scripts/setup-booking-chat.sh wrote it.
    bookingChat: p.bookingChat || undefined,
    seeded: p.seeded || false,
    breaker: p.breaker || { min: 3, fraction: 0.25 },
    alertEmails: list(env.ALERT_EMAILS),
    mail: { enabled: !!env.SMTP_PASSWORD, from: env.SMTP_FROM || '' },
    cacheDir: DIR + '/cache',
    authentik: { url: 'http://authentik-server:9000', host: env.AUTH_HOST, token: env.PROVISION_AK_TOKEN },
    mattermost: { url: 'http://mattermost:8065', host: env.CHAT_HOST, token: env.MATTERMOST_TOKEN || keep('mattermost', 'token'), team: env.MATTERMOST_TEAM || keep('mattermost', 'team') },
    vaultwarden: { url: 'http://vaultwarden:80', host: env.VAULT_HOST, adminToken: env.VAULTWARDEN_ADMIN_TOKEN },
    invoiceninja: { url: 'http://invoiceninja-nginx:80', host: env.INVOICE_HOST, email: env.INVOICENINJA_ADMIN_EMAIL, password: env.INVOICENINJA_ADMIN_PASSWORD },
    mautic: {
      url: 'http://mautic-web:80', host: env.MKT_HOST, user: 'mautic-api', password: env.MAUTIC_API_PASSWORD,
      adminRole: Number(env.MAUTIC_ADMIN_ROLE || keep('mautic', 'adminRole') || 1),
      memberRole: Number(env.MAUTIC_MEMBER_ROLE || keep('mautic', 'memberRole') || 0) || null,
      protected: list(env.MAUTIC_PROTECTED),
      // New accounts' time zone (the workspace's TIME_ZONE).
      timezone: env.TIME_ZONE || 'UTC',
    },
    // bridgeKey: sso-bridge makes the account at their first visit.
    calcom: { host: env.BOOK_HOST, bridgeKey: env.SSO_BRIDGE_KEY || undefined },
    // Sign: the organisation everyone with Sign joins (name or url slug; empty = none).
    documenso: { organisation: (env.DOCUMENSO_ORGANISATION || '').trim() },
    // Help desk: the System user's API key, made by
    // scripts/setup-helpdesk.sh ("key:secret").
    libredesk: { url: 'http://helpdesk:9000', host: env.HELPDESK_HOST, token: env.HELPDESK_API_TOKEN || keep('libredesk', 'token') },
    // Tables: the service account's API token and the space, made by
    // scripts/setup-tables.sh; the Claude key for AI columns (empty = off);
    // the Chat bot's token for new records in Chat (empty = off).
    teable: {
      url: env.WORKSPACE_ID ? `http://${env.WORKSPACE_ID}-caddy:80` : 'http://caddy:80', host: env.TABLES_HOST,
      token: env.TABLES_API_KEY || keep('teable', 'token'), space: env.TABLES_SPACE_ID || keep('teable', 'space'),
      aiKey: env.TABLES_ANTHROPIC_API_KEY || '', aiUrl: env.TABLES_AI_URL || undefined,
      chatToken: env.TABLES_CHAT_TOKEN || '', timeZone: env.TIME_ZONE || 'UTC',
    },
    kener: {},
    rooms: { url: 'http://rooms:8080', host: env.ROOMS_HOST, key: env.ROOMS_API_KEY || undefined },
    // Social: the key its internal automations.php takes.
    social: { url: 'http://social:80', host: env.SOCIAL_HOST, key: env.SOCIAL_AUTOMATIONS_KEY || undefined },
    plane: { url: 'http://plane-api:8000', host: env.PM_HOST, token: env.PLANE_TOKEN || keep('plane', 'token'), workspace: env.PLANE_WORKSPACE || keep('plane', 'workspace') },
    twenty: {
      url: 'http://twenty-server:3000', host: env.CRM_HOST,
      // Its own key (PROVISION_TWENTY_API_KEY), separate from the notetaker's.
      apiKey: env.PROVISION_TWENTY_API_KEY || keep('twenty', 'apiKey'),
      // sso-bridge signs people up from their invitation.
      bridgeKey: env.SSO_BRIDGE_KEY || undefined,
      noAccessRole: keep('twenty', 'noAccessRole'),
    },
  };
}

function get(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

const SECRET = /token|password|secret|key/i;
const [cmd, ...args] = process.argv.slice(2);
const cur = read();
if (cmd === 'write') {
  save(build(stdinEnv(), cur));
  console.log('settings written');
} else if (cmd === 'set') {
  if (!cur) throw new Error('no settings yet: run scripts/setup-provisioning.sh first');
  save({ ...cur, ...JSON.parse(args[0]) });
} else if (cmd === 'app') {
  if (!cur) throw new Error('no settings yet: run scripts/setup-provisioning.sh first');
  cur.apps = cur.apps || {};
  cur.apps[args[0]] = { ...(cur.apps[args[0]] || {}), ...JSON.parse(args[1]) };
  save(cur);
} else if (cmd === 'crm') {
  if (!cur) throw new Error('no settings yet: run scripts/setup-provisioning.sh first');
  cur.crmSync = { ...(cur.crmSync || {}), ...JSON.parse(args[0]) };
  save(cur);
} else if (cmd === 'status') {
  if (!cur) { console.log('not set up'); process.exit(0); }
  const apps = Object.entries(cur.apps || {}).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ') || 'none';
  const live = Object.entries(cur.apps || {}).filter(([, v]) => v.dryRun === false).map(([k]) => k);
  const dry = Object.entries(cur.apps || {}).filter(([, v]) => v.dryRun === true).map(([k]) => k);
  console.log(`dry run: ${cur.dryRun ? 'yes (nothing is changed in the apps)' : 'no (live)'}` +
    (cur.dryRun && live.length ? `, except live: ${live.join(', ')}` : '') + (!cur.dryRun && dry.length ? `, except dry run: ${dry.join(', ')}` : ''));
  console.log(`apps switched on: ${(cur.profiles || []).join(', ') || 'none'}`);
  console.log(`per-app switches: ${apps}`);
  if (cur.bulkOkUntil && Date.parse(cur.bulkOkUntil) > Date.now()) console.log(`bulk deactivation allowed until ${cur.bulkOkUntil}`);
  const crm = cur.crmSync;
  console.log(`CRM sync: ${!crm || !crm.enabled ? 'off' : crm.dryRun === false ? 'on (live)' : 'on (dry run)'}`);
  console.log(`Booking in Chat: ${cur.bookingChat && cur.bookingChat.enabled ? 'on' : 'off'}`);
  console.log(`alerts go to: ${(cur.alertEmails || []).join(', ') || '(workspace admins only)'}; mail ${cur.mail && cur.mail.enabled ? 'on' : 'off (no SMTP password)'}`);
} else if (cmd === 'get') {
  if (SECRET.test(args[0])) throw new Error('not printing secrets');
  const v = cur ? get(cur, args[0]) : undefined;
  console.log(v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
} else {
  console.error('usage: settings.js write|set|app|crm|status|get');
  process.exit(2);
}
