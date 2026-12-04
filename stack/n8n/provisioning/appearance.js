// A person's Appearance (Auto, Light or Dark) in the apps that
// keep a theme on their server. Workflow "Appearance · apply"
// (stack/n8n/workflows/appearance-apply.json), called by
// stack/launcher/appearance.cgi when someone chooses in the launcher's person
// menu (also in the hub):
//
//   Chosen (webhook) -> Prepare (prepare) -> Apps with an API (applyApis)
//   -> CRM workspaces (Postgres) -> CRM SQL (crmSql) -> CRM (Postgres)
//   -> Booking, Projects (Postgres) -> Report (report)
//
// What each app gets, for this one person:
//   Authentik: attributes.settings.theme.base (automatic, light or dark), which
//     its user and admin pages follow. Its sign-in pages are set in the
//     browser (look.js).
//   Chat (Mattermost): its built-in Denim (Light) or Onyx (Dark) theme, for
//     all teams. Its web and mobile apps show it at once.
//   Invoices (Invoice Ninja): react_settings.dark_mode, the rest of its
//     per-person settings kept.
//   Email marketing (Mautic): preferences.theme, light or dark.
//   CRM (Twenty, database): the person's workspace member colorScheme
//     (System, Light, Dark), in every CRM workspace.
//   Booking (Cal.com, database): appTheme (null for System, light, dark), the
//     staff app; booking pages keep the person's own choice for visitors.
//   Projects (Plane, database): profiles.theme.theme (system, light, dark).
//   Deal rooms: the person's auto, light or dark for its room list and
//     builder, kept by Deal rooms (PUT /api/appearance).
//   Social (TryPost): the person's theme (system, light, dark), through
//     stack/social/automations.php.
// Chat, Invoices and Email marketing keep one theme per account and have no
// "follow the device" of their own. With Auto they follow the device the
// person is using: the launcher reports its light or dark when it loads and
// when it switches (device), and they're set to that. Such a device-only
// run (deviceOnly) touches only these three, and leaves Chat alone when its
// theme is one the person picked there (not Denim or Onyx).
//
// Only these fields are written; everything else in each app is kept. A
// failure in one app never stops the others; each gets a status: applied,
// skipped (with why) or error. The apps set in the browser (n8n, Vaultwarden,
// Libredesk, Kener, Documenso, and the copies Twenty, Cal.com and Plane keep)
// are look.js's (stack/brand/look/look.js).

const { client } = require('./lib/http.js');
const { base64 } = require('./adapters/mautic.js');

const MODES = ['auto', 'light', 'dark'];
const LABELS = {
  authentik: 'Sign-in and account pages', mattermost: 'Chat', invoiceninja: 'Invoices', mautic: 'Email marketing',
  twenty: 'CRM', calcom: 'Booking', plane: 'Projects', rooms: 'Deal rooms', social: 'Social',
};
// The profile each app runs under (COMPOSE_PROFILES); Authentik always runs.
const PROFILE = { mattermost: 'chat', invoiceninja: 'invoice', mautic: 'marketing', twenty: 'crm', calcom: 'booking', plane: 'pm', rooms: 'rooms', social: 'social' };
// The apps that follow the device through the launcher with Auto.
const BY_DEVICE = ['mattermost', 'invoiceninja', 'mautic'];
const WAITING = 'follows the device once the launcher says which it shows';
const scheme = (p) => (p.mode === 'auto' ? p.device : p.mode);

// Mattermost's built-in themes (webapp mattermost-redux constants/
// preferences.ts, v12.1). The web app needs only the type; the whole theme
// is sent for its mobile and desktop apps.
const MATTERMOST = {
  light: {
    type: 'Denim', sidebarBg: '#1e325c', sidebarText: '#ffffff', sidebarUnreadText: '#ffffff', sidebarTextHoverBg: '#28427b',
    sidebarTextActiveBorder: '#5d89ea', sidebarTextActiveColor: '#ffffff', sidebarHeaderBg: '#192a4d', sidebarHeaderTextColor: '#ffffff',
    sidebarTeamBarBg: '#162545', onlineIndicator: '#3db887', awayIndicator: '#ffbc1f', dndIndicator: '#d24b4e', mentionBg: '#ffffff',
    mentionBj: '#ffffff', mentionColor: '#1e325c', centerChannelBg: '#ffffff', centerChannelColor: '#3f4350', newMessageSeparator: '#cc8f00',
    linkColor: '#386fe5', buttonBg: '#1c58d9', buttonColor: '#ffffff', errorTextColor: '#d24b4e', mentionHighlightBg: '#ffd470',
    mentionHighlightLink: '#1b1d22', codeTheme: 'github',
  },
  dark: {
    type: 'Onyx', sidebarBg: '#202228', sidebarText: '#ffffff', sidebarUnreadText: '#ffffff', sidebarTextHoverBg: '#25262a',
    sidebarTextActiveBorder: '#4a7ce8', sidebarTextActiveColor: '#ffffff', sidebarHeaderBg: '#24272d', sidebarHeaderTextColor: '#ffffff',
    sidebarTeamBarBg: '#292c33', onlineIndicator: '#3db887', awayIndicator: '#f5ab00', dndIndicator: '#d24b4e', mentionBg: '#4b7ce7',
    mentionBj: '#4b7ce7', mentionColor: '#ffffff', centerChannelBg: '#191b1f', centerChannelColor: '#e3e4e8', newMessageSeparator: '#1adbdb',
    linkColor: '#5d89ea', buttonBg: '#4a7ce8', buttonColor: '#ffffff', errorTextColor: '#da6c6e', mentionHighlightBg: '#0d6e6e',
    mentionHighlightLink: '#a4f4f4', codeTheme: 'monokai',
  },
};

// --- the request, checked again here (appearance.cgi checked the mode) ------
const USERNAME = /^[A-Za-z0-9._@+-]{1,150}$/;
const EMAIL = /^[^\s@'"\\]{1,64}@[A-Za-z0-9.-]{1,255}$/;
function parse(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (!MODES.includes(b.mode)) throw new Error('appearance: mode must be auto, light or dark');
  if (!USERNAME.test(String(b.username || ''))) throw new Error('appearance: no valid username');
  if (!EMAIL.test(String(b.email || ''))) throw new Error('appearance: no valid email');
  if (!Number.isSafeInteger(b.at) || b.at < 0) throw new Error('appearance: no valid time');
  if (b.device != null && !['light', 'dark'].includes(b.device)) throw new Error('appearance: device must be light or dark');
  const deviceOnly = b.deviceOnly === true;
  if (deviceOnly && (b.mode !== 'auto' || !b.device)) throw new Error('appearance: a device-only change is for Auto with a device');
  return { mode: b.mode, username: b.username, email: b.email.toLowerCase(), at: b.at, device: b.device || null, deviceOnly };
}

// --- databases: SQL for the Postgres steps -----------------------------------
// Run as each app's provisioning role, which may change only these columns
// (scripts/setup-provisioning.sh, appearance grants).
const SKIP = { sql: "SELECT 'skipped' AS status", params: [] };
function sqlFor(p, profiles) {
  const on = (app) => profiles.includes(PROFILE[app]) && !p.deviceOnly;
  return {
    // Cal.com stores System as null.
    calcom: !on('calcom') ? SKIP : {
      sql: 'UPDATE users SET "appTheme" = NULLIF($2, \'system\') WHERE lower(email) = $1 RETURNING id',
      params: [p.email, { auto: 'system', light: 'light', dark: 'dark' }[p.mode]],
    },
    plane: !on('plane') ? SKIP : {
      sql: 'UPDATE profiles p SET theme = jsonb_set(COALESCE(p.theme, \'{}\'::jsonb), \'{theme}\', to_jsonb($2::text)) '
        + 'FROM users u WHERE u.id = p.user_id AND lower(u.email) = $1 RETURNING p.id',
      params: [p.email, { auto: 'system', light: 'light', dark: 'dark' }[p.mode]],
    },
    // Twenty has one schema per CRM workspace; this step lists them, and
    // crmSql checks each name. No "$" in this text: n8n's Postgres node
    // takes it for a parameter.
    twentySchemas: !on('twenty') ? SKIP : {
      sql: "SELECT nspname AS schema FROM pg_namespace WHERE nspname LIKE 'workspace%' ORDER BY 1",
      params: [],
    },
  };
}

// The CRM's UPDATE across its workspaces' schemas (names checked, quoted).
const SCHEMA = /^workspace_[a-z0-9]+$/;
function crmSql(prepared, rows) {
  if (prepared.sql.twentySchemas === SKIP) return SKIP;
  const schemas = (rows || []).map((r) => r && r.schema).filter((s) => typeof s === 'string' && SCHEMA.test(s));
  if (!schemas.length) return { sql: "SELECT 'none' AS status", params: [], none: true };
  const parts = schemas.map((s, i) => `u${i} AS (UPDATE "${s}"."workspaceMember" SET "colorScheme" = $2 WHERE lower("userEmail") = $1 RETURNING id)`);
  return {
    sql: `WITH ${parts.join(', ')} SELECT count(*)::int AS updated FROM (${schemas.map((_, i) => `SELECT id FROM u${i}`).join(' UNION ALL ')}) x`,
    params: [prepared.email, { auto: 'System', light: 'Light', dark: 'Dark' }[prepared.mode]],
  };
}

function prepare(body, settings) {
  const p = parse(body);
  const profiles = settings.profiles || [];
  return { ...p, profiles, sql: sqlFor(p, profiles) };
}

// --- apps with an API ----------------------------------------------------------
const APPLY = {
  async authentik(request, s, p) {
    const a = s.authentik;
    const call = client(request, { base: a.url, host: a.host, name: 'authentik', headers: { Authorization: 'Bearer ' + a.token } });
    const { body } = await call('GET', '/api/v3/core/users/', { query: { username: p.username } });
    const user = (body.results || []).find((u) => u.username === p.username);
    if (!user) return { status: 'skipped', note: 'no such person in Authentik' };
    const attributes = { ...(user.attributes || {}) };
    const settings = { ...(attributes.settings || {}) };
    settings.theme = { ...(settings.theme || {}), base: { auto: 'automatic', light: 'light', dark: 'dark' }[p.mode] };
    attributes.settings = settings;
    await call('PATCH', `/api/v3/core/users/${user.pk}/`, { json: { attributes } });
    return { status: 'applied' };
  },

  async mattermost(request, s, p) {
    const m = s.mattermost;
    if (!m || !m.token) return { status: 'skipped', note: 'Chat isn\'t set up for provisioning yet' };
    const want = scheme(p);
    if (!want) return { status: 'skipped', note: WAITING };
    const call = client(request, { base: m.url, host: m.host, name: 'chat', headers: { Authorization: 'Bearer ' + m.token, 'X-Requested-With': 'XMLHttpRequest' } });
    const res = await call('GET', `/api/v4/users/email/${encodeURIComponent(p.email)}`, { ok: [404] });
    if (res.status === 404) return { status: 'skipped', note: 'no Chat account yet' };
    const id = res.body.id;
    const { body: prefs } = await call('GET', `/api/v4/users/${id}/preferences/theme`, { ok: [404] });
    const list = Array.isArray(prefs) ? prefs : [];
    if (p.deviceOnly) {
      // Following the device: only over a theme this set (or none), never
      // over one the person picked in Chat since.
      const own = list.find((x) => x && x.category === 'theme' && !x.name);
      let type = null;
      try { type = own ? JSON.parse(own.value).type : null; } catch { type = 'custom'; }
      const teamOwn = list.some((x) => x && x.category === 'theme' && x.name);
      if (teamOwn || (type && type !== MATTERMOST.light.type && type !== MATTERMOST.dark.type)) return { status: 'skipped', note: 'keeps the theme chosen in Chat' };
      if (type === MATTERMOST[want].type) return { status: 'applied', note: 'already' };
    }
    // One theme for every team: a team's own theme would win over it.
    const teamOnes = list.filter((x) => x && x.category === 'theme' && x.name);
    if (teamOnes.length) await call('POST', `/api/v4/users/${id}/preferences/delete`, { json: teamOnes.map((x) => ({ user_id: id, category: 'theme', name: x.name })) });
    await call('PUT', `/api/v4/users/${id}/preferences`, { json: [{ user_id: id, category: 'theme', name: '', value: JSON.stringify(MATTERMOST[want]) }] });
    return { status: 'applied' };
  },

  async invoiceninja(request, s, p) {
    const n = s.invoiceninja;
    if (!n || !n.password) return { status: 'skipped', note: 'Invoices isn\'t set up for provisioning yet' };
    const want = scheme(p);
    if (!want) return { status: 'skipped', note: WAITING };
    const call = client(request, { base: n.url, host: n.host, name: 'invoices', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    const { body: login } = await call('POST', '/api/v1/login', { json: { email: n.email, password: n.password } });
    const cu = (login.data || []).find((d) => d.is_owner) || (login.data || [])[0];
    if (!cu || !cu.token) throw new Error('invoices: sign-in gave no token');
    const auth = { 'X-API-TOKEN': cu.token.token, 'X-API-PASSWORD': n.password };
    const { body: list } = await call('GET', '/api/v1/users', { headers: auth, query: { email: p.email, include: 'company_user', per_page: 10 } });
    const user = (list.data || []).find((u) => String(u.email || '').toLowerCase() === p.email);
    if (!user) return { status: 'skipped', note: 'no Invoices account yet' };
    const react = { ...((user.company_user || {}).react_settings || {}), dark_mode: want === 'dark' };
    await call('PUT', `/api/v1/company_users/${encodeURIComponent(user.id)}`, { headers: auth, json: { company_user: { react_settings: react } } });
    return { status: 'applied' };
  },

  async mautic(request, s, p) {
    const m = s.mautic;
    if (!m || !m.password) return { status: 'skipped', note: 'Email marketing isn\'t set up for provisioning yet' };
    const want = scheme(p);
    if (!want) return { status: 'skipped', note: WAITING };
    const auth = 'Basic ' + base64(`${m.user}:${m.password}`);
    const call = client(request, { base: m.url, host: m.host, name: 'email marketing', headers: { Authorization: auth } });
    const { body } = await call('GET', '/api/users', { query: { search: p.username, limit: 30 } });
    const user = Object.values(body.users || {}).find((u) => String(u.username).toLowerCase() === p.username.toLowerCase());
    if (!user) return { status: 'skipped', note: 'no Email marketing account yet' };
    // PATCH: only the theme; its other preferences (motion, contrast…) stay.
    await call('PATCH', `/api/users/${user.id}/edit`, { json: { preferences: { theme: want } } });
    return { status: 'applied' };
  },

  async rooms(request, s, p) {
    const r = s.rooms;
    if (!r || !r.key) return { status: 'skipped', note: 'Deal rooms isn\'t set up for provisioning yet' };
    const call = client(request, { base: r.url, host: r.host, name: 'deal rooms', headers: { 'X-Rooms-Key': r.key, 'X-Rooms-As': p.email } });
    await call('PUT', '/api/appearance', { json: { mode: p.mode, at: p.at } });
    return { status: 'applied' };
  },

  async social(request, s, p) {
    const a = s.social;
    if (!a || !a.key) return { status: 'skipped', note: 'Social isn\'t set up for provisioning yet' };
    const call = client(request, { base: a.url, host: a.host, name: 'social', headers: { 'X-Oss-Automations-Key': a.key } });
    const { body } = await call('POST', '/oss-automations.php', {
      json: { action: 'appearance', email: p.email, theme: { auto: 'system', light: 'light', dark: 'dark' }[p.mode] },
    });
    if (!body || body.ok !== true) throw new Error('social: unexpected answer');
    return body.applied === true ? { status: 'applied' } : { status: 'skipped', note: 'no Social account yet' };
  },
};

async function applyApis(prepared, settings, request) {
  const results = {};
  for (const app of Object.keys(APPLY)) {
    if (prepared.deviceOnly && !BY_DEVICE.includes(app)) continue;
    if (PROFILE[app] && !prepared.profiles.includes(PROFILE[app])) { results[app] = { status: 'skipped', note: 'not in this workspace' }; continue; }
    try {
      results[app] = await APPLY[app](request, settings, prepared);
    } catch (e) {
      results[app] = { status: 'error', note: String(e.message || e).slice(0, 300) };
    }
  }
  return results;
}

// --- the answer ------------------------------------------------------------------
// db: {twenty: {error, rows}, calcom: {...}, plane: {...}} from the Postgres
// steps; crm: what crmSql planned.
function report(prepared, apiResults, db, crm) {
  const out = [];
  for (const [app, r] of Object.entries(apiResults || {})) out.push({ app, label: LABELS[app], ...r });
  const planned = { twenty: crm || prepared.sql.twentySchemas, calcom: prepared.sql.calcom, plane: prepared.sql.plane };
  for (const app of prepared.deviceOnly ? [] : ['twenty', 'calcom', 'plane']) {
    const d = (db || {})[app] || {};
    const sql = planned[app];
    let r;
    if (d.error) r = { status: 'error', note: String(d.error).slice(0, 300) };
    else if (!sql || sql === SKIP || sql.sql === SKIP.sql) r = { status: 'skipped', note: prepared.profiles.includes(PROFILE[app]) ? 'nothing to set' : 'not in this workspace' };
    else if (sql.none) r = { status: 'skipped', note: 'no CRM workspace yet' };
    else {
      const rows = d.rows || [];
      const n = app === 'twenty' ? Number((rows[0] || {}).updated) || 0 : rows.filter((x) => x && x.id !== undefined).length;
      r = n ? { status: 'applied' } : { status: 'skipped', note: 'no account yet' };
    }
    out.push({ app, label: LABELS[app], ...r });
  }
  return { ok: out.every((r) => r.status !== 'error'), at: prepared.at, apps: out };
}

// The error text of a failed Postgres step's item (n8n puts it in message,
// or in error.message / error.description).
function dbError(row) {
  if (!row || !row.error) return null;
  const e = row.error;
  return String(row.message || (typeof e === 'string' ? e : e.message || e.description) || JSON.stringify(e)).slice(0, 300);
}

module.exports = { BY_DEVICE, dbError, parse, prepare, sqlFor, crmSql, applyApis, report, MATTERMOST, LABELS, PROFILE, SKIP };
