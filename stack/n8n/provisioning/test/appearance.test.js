// node --test 'stack/n8n/provisioning/test/*.test.js'
// A person's Appearance in each app's own settings
// (stack/n8n/provisioning/appearance.js), against fake apps.
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../appearance.js');

const PROFILES = ['crm', 'chat', 'booking', 'invoice', 'pm', 'marketing', 'flows'];
const settings = {
  profiles: PROFILES,
  authentik: { url: 'http://authentik-server:9000', host: 'auth.acme.example', token: 'ak' },
  mattermost: { url: 'http://mattermost:8065', host: 'chat.acme.example', token: 'mm', team: 'acme' },
  invoiceninja: { url: 'http://invoiceninja-nginx:80', host: 'billing.acme.example', email: 'o@acme.example', password: 'pw' },
  mautic: { url: 'http://mautic-web:80', host: 'go.acme.example', user: 'mautic-api', password: 'mp' },
};
const body = (mode = 'dark', extra = {}) => ({ username: 'sam', email: 'Sam@Acme.example', mode, at: 1795000000, ...extra });

function fake(routes) {
  const calls = [];
  const request = async (o) => {
    const path = o.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
    calls.push({ method: o.method, path, url: o.url, headers: o.headers, body: o.body });
    const r = routes[`${o.method} ${path}`];
    if (r === undefined) return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: {} };
    if (typeof r === 'function') return r(o);
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: r };
  };
  return { calls, request };
}
const ROUTES = {
  'GET /api/v3/core/users/': { results: [{ pk: 7, username: 'sam', attributes: { provisioning: { x: 1 }, settings: { locale: 'en', theme: { base: 'automatic', other: 1 } } } }] },
  'GET /api/v4/users/email/sam%40acme.example': { id: 'mm7' },
  'GET /api/v4/users/mm7/preferences/theme': [{ user_id: 'mm7', category: 'theme', name: '', value: '{}' }, { user_id: 'mm7', category: 'theme', name: 'team1', value: '{"type":"Indigo"}' }],
  'POST /api/v1/login': { data: [{ is_owner: true, token: { token: 'tok' }, company: { id: 'c1' } }] },
  'GET /api/v1/users': { data: [{ id: 'u9', email: 'sam@acme.example', company_user: { react_settings: { show_pdf_preview: true, dark_mode: false } } }] },
  'GET /api/users': { users: { 3: { id: 3, username: 'Sam' }, 4: { id: 4, username: 'samuel' } } },
};

test('parse: only a known mode, a username, an email and a time', () => {
  assert.deepEqual(A.parse(body()), { mode: 'dark', username: 'sam', email: 'sam@acme.example', at: 1795000000, device: null, deviceOnly: false });
  for (const b of [body('Dark'), body('blue'), body('dark', { username: "sam'; --" }), body('dark', { email: 'x' }),
    body('dark', { email: "a'b@acme.example" }), body('dark', { at: '1' }), body('dark', { at: -1 }), null]) {
    assert.throws(() => A.parse(b), /appearance:/, JSON.stringify(b));
  }
});

test('SQL: one person, only the theme columns, in each app\'s own words', () => {
  const p = A.prepare(body('auto'), settings);
  assert.match(p.sql.calcom.sql, /^UPDATE users SET "appTheme" = NULLIF\(\$2, 'system'\) WHERE lower\(email\) = \$1/);
  assert.deepEqual(p.sql.calcom.params, ['sam@acme.example', 'system']);
  assert.match(p.sql.plane.sql, /jsonb_set\(COALESCE\(p\.theme, '\{\}'::jsonb\), '\{theme\}', to_jsonb\(\$2::text\)\)/);
  assert.deepEqual(p.sql.plane.params, ['sam@acme.example', 'system']);
  assert.deepEqual(A.prepare(body('light'), settings).sql.plane.params[1], 'light');
  // Not in this workspace: nothing is run.
  const none = A.prepare(body(), { ...settings, profiles: [] }).sql;
  for (const k of ['calcom', 'plane', 'twentySchemas']) assert.equal(none[k], A.SKIP);
});

test('the CRM: every workspace schema, names checked, the email and scheme as parameters', () => {
  const p = A.prepare(body('dark'), settings);
  const q = A.crmSql(p, [{ schema: 'workspace_1a2b' }, { schema: 'workspace_x9"; DROP' }, { schema: 'public' }, { schema: 'workspace_3c' }]);
  assert.equal(q.sql, 'WITH u0 AS (UPDATE "workspace_1a2b"."workspaceMember" SET "colorScheme" = $2 WHERE lower("userEmail") = $1 RETURNING id), '
    + 'u1 AS (UPDATE "workspace_3c"."workspaceMember" SET "colorScheme" = $2 WHERE lower("userEmail") = $1 RETURNING id) '
    + 'SELECT count(*)::int AS updated FROM (SELECT id FROM u0 UNION ALL SELECT id FROM u1) x');
  assert.deepEqual(q.params, ['sam@acme.example', 'Dark']);
  assert.equal(A.crmSql(A.prepare(body('auto'), settings), [{ schema: 'workspace_a' }]).params[1], 'System');
  assert.equal(A.crmSql(p, []).none, true);
  assert.equal(A.crmSql(A.prepare(body(), { ...settings, profiles: [] }), [{ schema: 'workspace_a' }]), A.SKIP);
});

test('Dark: each API app gets its own setting for this person only, the rest kept', async () => {
  const f = fake(ROUTES);
  const r = await A.applyApis(A.prepare(body('dark'), settings), settings, f.request);
  for (const app of ['authentik', 'mattermost', 'invoiceninja', 'mautic']) assert.equal(r[app].status, 'applied', `${app}: ${r[app].note}`);
  const sent = (m, p) => f.calls.find((c) => c.method === m && c.path === p);
  // Authentik: the theme only, every other attribute kept.
  assert.match(f.calls[0].url, /username=sam/);
  assert.deepEqual(sent('PATCH', '/api/v3/core/users/7/').body.attributes,
    { provisioning: { x: 1 }, settings: { locale: 'en', theme: { base: 'dark', other: 1 } } });
  // Chat: Onyx for all teams; the team-only theme goes, so it can't win.
  assert.deepEqual(sent('POST', '/api/v4/users/mm7/preferences/delete').body, [{ user_id: 'mm7', category: 'theme', name: 'team1' }]);
  const pref = sent('PUT', '/api/v4/users/mm7/preferences').body;
  assert.equal(pref.length, 1);
  assert.deepEqual({ ...pref[0], value: JSON.parse(pref[0].value).type }, { user_id: 'mm7', category: 'theme', name: '', value: 'Onyx' });
  // Invoices: dark_mode merged into the person's own settings.
  assert.deepEqual(sent('PUT', '/api/v1/company_users/u9').body, { company_user: { react_settings: { show_pdf_preview: true, dark_mode: true } } });
  assert.equal(sent('PUT', '/api/v1/company_users/u9').headers['X-API-PASSWORD'], 'pw');
  // Email marketing: the exact username, a PATCH of the theme alone.
  assert.deepEqual(sent('PATCH', '/api/users/3/edit').body, { preferences: { theme: 'dark' } });
});

test('Light: Denim in Chat, dark_mode off in Invoices', async () => {
  const f = fake(ROUTES);
  await A.applyApis(A.prepare(body('light'), settings), settings, f.request);
  assert.equal(JSON.parse(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v4/users/mm7/preferences').body[0].value).type, 'Denim');
  assert.equal(f.calls.find((c) => c.path === '/api/v1/company_users/u9').body.company_user.react_settings.dark_mode, false);
  assert.equal(f.calls.find((c) => c.method === 'PATCH' && c.path === '/api/v3/core/users/7/').body.attributes.settings.theme.base, 'light');
});

test('Auto: Authentik follows the device; Chat, Invoices and Email marketing follow the launcher\'s device', async () => {
  // Before the launcher has said which the device shows: those three wait.
  const f = fake(ROUTES);
  const r = await A.applyApis(A.prepare(body('auto'), settings), settings, f.request);
  assert.equal(r.authentik.status, 'applied');
  assert.equal(f.calls.find((c) => c.method === 'PATCH').body.attributes.settings.theme.base, 'automatic');
  for (const app of A.BY_DEVICE) {
    assert.equal(r[app].status, 'skipped');
    assert.match(r[app].note, /follows the device once the launcher says/);
  }
  // With the device: set to it, as for Light or Dark.
  const g = fake(ROUTES);
  const r2 = await A.applyApis(A.prepare(body('auto', { device: 'dark' }), settings), settings, g.request);
  for (const app of A.BY_DEVICE) assert.equal(r2[app].status, 'applied', app);
  assert.equal(JSON.parse(g.calls.find((c) => c.method === 'PUT' && c.path === '/api/v4/users/mm7/preferences').body[0].value).type, 'Onyx');
  assert.equal(g.calls.find((c) => c.path === '/api/v1/company_users/u9').body.company_user.react_settings.dark_mode, true);
  assert.deepEqual(g.calls.find((c) => c.method === 'PATCH' && c.path === '/api/users/3/edit').body, { preferences: { theme: 'dark' } });
});

test('the device switched (device only): just those three, and never over a theme picked in Chat', async () => {
  assert.throws(() => A.parse(body('dark', { device: 'light', deviceOnly: true })), /device-only/);
  assert.throws(() => A.parse(body('auto', { device: 'dim' })), /device must be/);
  const p = A.prepare(body('auto', { device: 'light', deviceOnly: true }), settings);
  for (const k of ['calcom', 'plane', 'twentySchemas']) assert.equal(p.sql[k], A.SKIP);
  // Chat on Onyx (set by this earlier), no team theme: switched to Denim.
  const onyx = { ...ROUTES, 'GET /api/v4/users/mm7/preferences/theme': [{ user_id: 'mm7', category: 'theme', name: '', value: '{"type":"Onyx"}' }] };
  const f = fake(onyx);
  const r = await A.applyApis(p, settings, f.request);
  assert.deepEqual(Object.keys(r).sort(), ['invoiceninja', 'mattermost', 'mautic']);
  assert.equal(JSON.parse(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v4/users/mm7/preferences').body[0].value).type, 'Denim');
  assert.ok(!f.calls.some((c) => c.url.startsWith('http://authentik-server:9000')));
  // A theme the person picked in Chat (Indigo, or a team's own) stays.
  for (const prefs of [[{ category: 'theme', name: '', value: '{"type":"Indigo"}' }], ROUTES['GET /api/v4/users/mm7/preferences/theme']]) {
    const g = fake({ ...ROUTES, 'GET /api/v4/users/mm7/preferences/theme': prefs });
    const r2 = await A.applyApis(p, settings, g.request);
    assert.deepEqual(r2.mattermost, { status: 'skipped', note: 'keeps the theme chosen in Chat' });
    assert.ok(!g.calls.some((c) => c.method !== 'GET' && c.path.includes('/api/v4/users/mm7/')));
  }
  // Already Denim: nothing sent.
  const h = fake({ ...ROUTES, 'GET /api/v4/users/mm7/preferences/theme': [{ category: 'theme', name: '', value: '{"type":"Denim"}' }] });
  assert.deepEqual((await A.applyApis(p, settings, h.request)).mattermost, { status: 'applied', note: 'already' });
  assert.ok(!h.calls.some((c) => c.method === 'PUT' && c.path.startsWith('/api/v4/')));
  // The answer lists only these three.
  assert.deepEqual(A.report(p, r, {}, A.SKIP).apps.map((x) => x.app), ['mattermost', 'invoiceninja', 'mautic']);
});

test('no account yet, an app not in the workspace, and a failing app', async () => {
  const f = fake({
    ...ROUTES,
    'GET /api/v4/users/email/sam%40acme.example': () => ({ statusCode: 404, headers: {}, body: {} }),
    'GET /api/v1/users': { data: [] },
    'GET /api/users': () => ({ statusCode: 500, headers: {}, body: 'down' }),
  });
  const r = await A.applyApis(A.prepare(body('dark'), settings), settings, f.request);
  assert.deepEqual(r.mattermost, { status: 'skipped', note: 'no Chat account yet' });
  assert.deepEqual(r.invoiceninja, { status: 'skipped', note: 'no Invoices account yet' });
  assert.equal(r.mautic.status, 'error');
  assert.equal(r.authentik.status, 'applied'); // the others carried on
  const off = { ...settings, profiles: [] };
  const g = fake(ROUTES);
  const r2 = await A.applyApis(A.prepare(body('dark'), off), off, g.request);
  for (const app of ['mattermost', 'invoiceninja', 'mautic']) assert.deepEqual(r2[app], { status: 'skipped', note: 'not in this workspace' });
  assert.ok(g.calls.every((c) => c.url.startsWith('http://authentik-server:9000')));
});

test('report: one status per app, database results read', () => {
  const p = A.prepare(body('dark'), settings);
  const crm = A.crmSql(p, [{ schema: 'workspace_a' }]);
  const out = A.report(p, { authentik: { status: 'applied' } }, {
    twenty: { rows: [{ updated: 1 }] }, calcom: { rows: [] }, plane: { error: 'permission denied for table profiles' },
  }, crm);
  assert.equal(out.ok, false);
  assert.equal(out.at, 1795000000);
  assert.deepEqual(out.apps, [
    { app: 'authentik', label: 'Sign-in and account pages', status: 'applied' },
    { app: 'twenty', label: 'CRM', status: 'applied' },
    { app: 'calcom', label: 'Booking', status: 'skipped', note: 'no account yet' },
    { app: 'plane', label: 'Projects', status: 'error', note: 'permission denied for table profiles' },
  ]);
  const none = A.report(A.prepare(body(), { ...settings, profiles: [] }), {}, {}, A.SKIP);
  assert.equal(none.ok, true);
  assert.ok(none.apps.every((x) => x.status === 'skipped' && x.note === 'not in this workspace'));
  assert.equal(A.report(p, {}, { twenty: { rows: [{ status: 'none' }] } }, A.crmSql(p, [])).apps[0].note, 'no CRM workspace yet');
});

test('the CRM step\'s failure is reported as an error, with its text', () => {
  const p = A.prepare(body('dark'), settings);
  assert.doesNotMatch(p.sql.twentySchemas.sql, /\$/); // n8n's Postgres node reads "$" as a parameter
  const failedRow = { message: 'permission denied for schema workspace_a', error: { name: 'NodeOperationError', description: 'Failed query' } };
  assert.equal(A.dbError(failedRow), 'permission denied for schema workspace_a');
  assert.equal(A.dbError({ error: { description: 'only a description' } }), 'only a description');
  assert.equal(A.dbError({ id: 1 }), null);
  const crm = { sql: "SELECT 'skipped' AS status", params: [], error: A.dbError(failedRow) };
  const out = A.report(p, {}, { twenty: { error: crm.error } }, crm);
  assert.deepEqual(out.apps[0], { app: 'twenty', label: 'CRM', status: 'error', note: 'permission denied for schema workspace_a' });
  assert.equal(out.ok, false);
});

test('Deal rooms: the mode and time, as this person, with its key; skipped without one', async () => {
  const on = { ...settings, profiles: [...PROFILES, 'rooms'], rooms: { url: 'http://rooms:8080', host: 'rooms.acme.example', key: 'rk' } };
  for (const mode of ['auto', 'light', 'dark']) {
    const f = fake(ROUTES);
    const r = await A.applyApis(A.prepare(body(mode), on), on, f.request);
    assert.deepEqual(r.rooms, { status: 'applied' });
    const put = f.calls.find((c) => c.url.startsWith('http://rooms:8080'));
    assert.equal(put.method, 'PUT');
    assert.equal(put.path, '/api/appearance');
    assert.deepEqual(put.body, { mode, at: 1795000000 });
    assert.equal(put.headers['X-Rooms-Key'], 'rk');
    assert.equal(put.headers['X-Rooms-As'], 'sam@acme.example');
  }
  const g = fake(ROUTES);
  const r = await A.applyApis(A.prepare(body('dark'), { ...on, rooms: { url: 'http://rooms:8080' } }), { ...on, rooms: { url: 'http://rooms:8080' } }, g.request);
  assert.equal(r.rooms.status, 'skipped');
  assert.ok(!g.calls.some((c) => c.url.startsWith('http://rooms:8080')));
  const dev = fake(ROUTES);
  const d = await A.applyApis(A.prepare(body('auto', { device: 'dark', deviceOnly: true }), on), on, dev.request);
  assert.equal(d.rooms, undefined, 'a device-only run leaves Deal rooms alone');
});

test('Social: the theme for this email through automations.php, with its key', async () => {
  const on = { ...settings, profiles: [...PROFILES, 'social'], social: { url: 'http://social:80', host: 'social.acme.example', key: 'sk' } };
  const answer = (applied) => ({ 'POST /oss-automations.php': { ok: true, applied } });
  for (const [mode, theme] of [['auto', 'system'], ['light', 'light'], ['dark', 'dark']]) {
    const f = fake({ ...ROUTES, ...answer(true) });
    const r = await A.applyApis(A.prepare(body(mode), on), on, f.request);
    assert.deepEqual(r.social, { status: 'applied' });
    const post = f.calls.find((c) => c.url.startsWith('http://social:80'));
    assert.equal(post.method, 'POST');
    assert.equal(post.path, '/oss-automations.php');
    assert.deepEqual(post.body, { action: 'appearance', email: 'sam@acme.example', theme });
    assert.equal(post.headers['X-Oss-Automations-Key'], 'sk');
  }
  // No account with that email yet.
  const none = await A.applyApis(A.prepare(body('dark'), on), on, fake({ ...ROUTES, ...answer(false) }).request);
  assert.deepEqual(none.social, { status: 'skipped', note: 'no Social account yet' });
  // A refusal or an odd answer is an error, and the other apps still run.
  const bad = await A.applyApis(A.prepare(body('dark'), on), on, fake({ ...ROUTES, 'POST /oss-automations.php': { statusCode: 403, headers: {}, body: { ok: false } } }).request);
  assert.equal(bad.social.status, 'error');
  assert.equal(bad.mautic.status, 'applied');
  const odd = await A.applyApis(A.prepare(body('dark'), on), on, fake(ROUTES).request);
  assert.equal(odd.social.status, 'error');
  // No key: skipped, nothing sent. Not in the workspace: skipped.
  const g = fake(ROUTES);
  const off = { ...on, social: { url: 'http://social:80' } };
  assert.equal((await A.applyApis(A.prepare(body('dark'), off), off, g.request)).social.status, 'skipped');
  assert.ok(!g.calls.some((c) => c.url.startsWith('http://social:80')));
  const out = await A.applyApis(A.prepare(body('dark'), settings), { ...settings, social: on.social }, g.request);
  assert.deepEqual(out.social, { status: 'skipped', note: 'not in this workspace' });
  // Its System follows the device by itself: a device-only run leaves it alone.
  const d = await A.applyApis(A.prepare(body('auto', { device: 'dark', deviceOnly: true }), on), on, fake(ROUTES).request);
  assert.equal(d.social, undefined);
  assert.equal(A.LABELS.social, 'Social');
});
