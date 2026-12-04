// node --test 'stack/n8n/provisioning/test/*.test.js'
// The brand in each app's own settings (stack/n8n/provisioning/brand.js),
// against fake apps.
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../brand.js');
const { client } = require('../lib/http.js');

const T = {
  light: { primary: '#0e7490', primaryHover: '#0c647c', onPrimary: '#ffffff', link: '#0e7490', focus: '#0e7490', tint: '#e7f1f4' },
  dark: { primary: '#0e7490', primaryHover: '#0c647c', onPrimary: '#ffffff', link: '#3e90a6', focus: '#0e7490', tint: '#152e3f' },
};
const brand = (extra = {}) => ({ color: '#0e7490', tokens: T, font: 'humanist', radius: 'soft', logo: 'logo.png', icon: 'icon.svg', version: 7, ...extra });
const body = (b = brand()) => ({ brand: b, origin: 'https://apps.acme.example' });
const PROFILES = ['chat', 'booking', 'sign', 'invoice', 'status', 'helpdesk', 'flows'];
const settings = {
  profiles: PROFILES, appsHost: 'apps.acme.example', caddyUrl: 'http://acme-caddy:80', workspaceName: 'Acme',
  authentik: { url: 'http://authentik-server:9000', host: 'auth.acme.example', token: 'ak' },
  mattermost: { url: 'http://mattermost:8065', host: 'chat.acme.example', token: 'mm', team: 'acme' },
  invoiceninja: { url: 'http://invoiceninja-nginx:80', host: 'billing.acme.example', email: 'o@acme.example', password: 'pw' },
  libredesk: { url: 'http://helpdesk:9000', host: 'support.acme.example', token: 'k:s' },
};
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

// A fake of every app: records each request, answers from `routes`.
function fake(routes) {
  const calls = [];
  const request = async (o) => {
    const path = o.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '');
    calls.push({ method: o.method, path, url: o.url, headers: o.headers, body: o.body, encoding: o.encoding });
    const key = `${o.method} ${path}`;
    const r = routes[key] !== undefined ? routes[key] : routes[`${o.method} *`];
    if (r === undefined) return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: {} };
    if (typeof r === 'function') return r(o);
    return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: r };
  };
  request.binary = request; // uploads, which lib/http.js sends without n8n's helper
  return { calls, request };
}

test('parse: only a checked brand gets through', () => {
  assert.equal(B.parse(body()).brand.color, '#0e7490');
  assert.deepEqual(B.parse({ brand: null, origin: 'https://apps.acme.example' }).brand, null);
  const bad = [
    { ...body(), origin: 'javascript:alert(1)' },
    body(brand({ color: 'red' })),
    body(brand({ tokens: { ...T, light: { ...T.light, primary: '#fff;}x{' } } })),
    body(brand({ tokens: { ...T, dark: { ...T.dark, primary: undefined } } })),
    body(brand({ font: 'Comic Sans' })),
    body(brand({ radius: '50%' })),
    body(brand({ logo: '../../etc/passwd' })),
    body(brand({ icon: 'icon.gif' })),
  ];
  for (const b of bad) assert.throws(() => B.parse(b), /brand:/, JSON.stringify(b).slice(0, 80));
});

test('authentik: its stylesheet is only checked colours and a known font', () => {
  const css = B.authentikCss(B.parse(body()).brand);
  assert.match(css, /--pf-global--primary-color--100:#0e7490/);
  assert.match(css, /--pf-v5-global--link--Color:#3e90a6/); // dark set inside the media query
  assert.match(css, /prefers-color-scheme: dark/);
  assert.match(css, /font-family:Seravek/);
  // Button text and corners too.
  assert.match(css, /\.pf-c-button\.pf-m-primary\{--pf-c-button--m-primary--Color:#ffffff;/);
  assert.match(css, /:root,:host\{[^}]*--pf-global--BorderRadius--sm:14px\}/);
  assert.doesNotMatch(css, /url\(|@import|expression/);
});

test('databases: the SQL changes only brand columns, and only for apps that are on', () => {
  const p = B.prepare(body(), settings);
  assert.match(p.sql.calcom.sql, /^UPDATE users SET "brandColor" = \$1, "darkBrandColor" = \$2/);
  assert.deepEqual(p.sql.calcom.params, ['#0e7490', '#0e7490']);
  // Merged only into an object: a JSON null || {...} would be a growing list.
  assert.match(p.sql.documenso.sql, /CASE WHEN jsonb_typeof\("brandingColors"\) = 'object' THEN "brandingColors" ELSE '\{\}'::jsonb END\) \|\| \$1::jsonb/);
  assert.deepEqual(JSON.parse(p.sql.documenso.params[0]), { primary: '#0e7490', primaryForeground: '#ffffff', ring: '#0e7490', radius: '14px' });
  assert.deepEqual(JSON.parse(p.sql.kener.params[0]), { ACCENT: '#e7f1f4', ACCENT_FOREGROUND: '#0e7490' });
  for (const app of ['calcom', 'documenso', 'kener']) assert.doesNotMatch(p.sql[app].sql, /DELETE|DROP|INSERT/i);

  const off = B.prepare(body(), { ...settings, profiles: ['chat'] });
  for (const app of ['calcom', 'documenso', 'kener']) assert.match(off.sql[app].sql, /^SELECT 'skipped'/);

  // Reset: Cal.com's own defaults back; Documenso loses only the brand's keys.
  const reset = B.prepare({ brand: null, origin: 'https://apps.acme.example' }, settings);
  assert.deepEqual(reset.sql.calcom.params, ['#292929', '#fafafa']);
  assert.match(reset.sql.documenso.sql, /- 'primary' - 'primaryForeground' - 'ring' - 'radius'/);
  assert.match(reset.sql.documenso.sql, /"brandingLogo" = ''/);
  // Kener: its own logo and favicon back; its colours stay.
  assert.match(reset.sql.kener.sql, /WHERE key IN \('logo', 'favicon'\)/);
  assert.deepEqual(reset.sql.kener.params, ['/logo.png', '/logo96.png']);
});

test('status page: logo and favicon are the icon (else the logo), relative to its own host', () => {
  const p = B.prepare(body(), settings);
  assert.match(p.sql.kener.sql, /WHERE key IN \('colors', 'colorsDark', 'logo', 'favicon'\)/);
  assert.deepEqual(p.sql.kener.params.slice(2), ['/.oss-brand/icon.svg?v=7', '/.oss-brand/icon.svg?v=7']);
  const logoOnly = B.prepare(body(brand({ icon: null })), settings);
  assert.deepEqual(logoOnly.sql.kener.params.slice(2), ['/.oss-brand/logo.png?v=7', '/.oss-brand/logo.png?v=7']);
  const none = B.prepare(body(brand({ icon: null, logo: null })), settings);
  assert.deepEqual(none.sql.kener.params.slice(2), ['/logo.png', '/logo96.png']);
});

test('sign: the logo goes in as Documenso stores its own uploads, PNG only', async () => {
  const f = fake({ 'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }) });
  const p = B.prepare(body(), settings);
  assert.equal(p.sql.documenso.params[1], 'keep'); // until the file is read
  const r = await B.signSql(p, f.request);
  assert.deepEqual(JSON.parse(r.sql.params[1]), { type: 'BYTES_64', data: PNG.toString('base64') });
  assert.match(r.sql.sql, /"brandingLogo" = CASE WHEN \$2 = 'keep' THEN "brandingLogo" ELSE \$2 END/);
  // No PNG: no logo, and People says why.
  const svg = await B.signSql(B.prepare(body(brand({ logo: 'logo.svg', icon: null })), settings), f.request);
  assert.equal(svg.sql.params[1], '');
  assert.equal(svg.note, 'logo needs a PNG');
  // A file that can't be read keeps the current logo.
  const down = fake({ 'GET /.oss-brand/logo.png': () => ({ statusCode: 502, headers: {}, body: '' }) });
  const kept = await B.signSql(p, down.request);
  assert.equal(kept.sql.params[1], 'keep');
  assert.match(kept.note, /^logo kept/);
  // The note reaches People.
  const rep = B.report(p, {}, { calcom: { ran: true }, documenso: { ran: true }, kener: { ran: true } }, { documenso: 'logo needs a PNG' });
  assert.equal(rep.apps.find((a) => a.app === 'documenso').note, 'logo needs a PNG');
});

test('invoices portal: a marked block of custom CSS, replaced on each save and removed on reset', () => {
  const b = B.parse(body()).brand;
  const once = B.portalCss('.mine{color:red}', b);
  assert.match(once, /^\.mine\{color:red\}\n\/\* oss-brand: /);
  assert.match(once, /\.button-primary,\.bg-blue-600\{background-color:#0e7490!important;color:#ffffff!important\}/);
  assert.equal(B.portalCss(once, b), once); // no second block
  assert.equal(B.portalCss(once, null), '.mine{color:red}');
  assert.equal(B.portalCss(undefined, null), '');
  assert.doesNotMatch(once, /url\(|@import|expression|<\/?style/i);
});

test('authentik: logo, favicon and stylesheet on the default brand; reset puts its own back', async () => {
  const f = fake({ 'GET /api/v3/core/brands/': { results: [{ brand_uuid: 'b1', attributes: { settings: { locale: 'en' } } }] } });
  const r = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(r.authentik.status, 'applied', JSON.stringify(r.authentik));
  const patch = f.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.path, '/api/v3/core/brands/b1/');
  assert.equal(patch.headers.Authorization, 'Bearer ak');
  assert.equal(patch.body.branding_logo, 'https://apps.acme.example/.oss-brand/logo.png?v=7');
  assert.equal(patch.body.branding_favicon, 'https://apps.acme.example/.oss-brand/icon.svg?v=7');
  assert.deepEqual(patch.body.attributes.settings, { locale: 'en', theme: { base: 'automatic' } });
  assert.match(patch.body.branding_custom_css, /#0e7490/);

  const g = fake({ 'GET /api/v3/core/brands/': { results: [{ brand_uuid: 'b1', attributes: {} }] } });
  await B.applyApis(B.prepare({ brand: null, origin: 'https://apps.acme.example' }, settings), settings, g.request);
  const back = g.calls.find((c) => c.method === 'PATCH').body;
  assert.equal(back.branding_logo, B.DEFAULTS.authentik.logo);
  assert.equal(back.branding_custom_css, '');
});

test('chat: a PNG logo becomes the sign-in brand image; an SVG icon leaves the team icon to Mattermost', async () => {
  const f = fake({
    'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }),
    'GET /api/v4/teams/name/acme': { id: 't1' },
    'GET /api/v3/core/brands/': { results: [] },
  });
  const r = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(r.mattermost.status, 'applied', JSON.stringify(r.mattermost));
  assert.match(r.mattermost.note, /team icon needs a PNG/);
  const read = f.calls.find((c) => c.path === '/.oss-brand/logo.png');
  assert.equal(read.headers.Host, 'apps.acme.example');
  assert.match(read.url, /^http:\/\/acme-caddy:80\//); // never plain "caddy"
  assert.equal(read.encoding, 'arraybuffer');
  const upload = f.calls.find((c) => c.path === '/api/v4/brand/image' && c.method === 'POST');
  assert.match(upload.headers['Content-Type'], /^multipart\/form-data; boundary=/);
  assert.ok(upload.body.includes(PNG));
  assert.ok(upload.body.toString().includes('name="image"; filename="logo.png"'));
  assert.ok(f.calls.some((c) => c.method === 'PUT' && c.path === '/api/v4/config/patch' && c.body.TeamSettings.EnableCustomBrand === true));
  assert.ok(f.calls.some((c) => c.method === 'DELETE' && c.path === '/api/v4/teams/t1/image'));
});

test('invoices: colours merged into the company settings, PNG logo uploaded, nothing else changed', async () => {
  const f = fake({
    'POST /api/v1/login': { data: [{ is_owner: true, token: { token: 'tok' }, company: { id: 'c1' } }] },
    'GET /api/v1/companies/c1': { data: { settings: { name: 'Acme', show_accept_invoice_terms: true } } },
    'GET /api/v1/users': { data: [{ id: 'u1', email: 'jane@acme.example', first_name: 'Jane', company_user: { is_admin: true, settings: { table_columns: [] } } }] },
    'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }),
    'GET /api/v3/core/brands/': { results: [] },
  });
  const r = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(r.invoiceninja.status, 'applied', JSON.stringify(r.invoiceninja));
  const put = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/companies/c1');
  const { portal_custom_css: portal, ...rest } = put.body.settings;
  assert.deepEqual(rest, { name: 'Acme', show_accept_invoice_terms: true, primary_color: '#0e7490', secondary_color: '#0c647c' });
  assert.match(portal, /^\/\* oss-brand: /);
  assert.equal(put.headers['X-API-PASSWORD'], 'pw');
  const logo = f.calls.find((c) => c.method === 'POST' && c.path === '/api/v1/companies/c1');
  assert.ok(logo.body.toString().includes('name="_method"\r\n\r\nPUT'));
  assert.ok(logo.body.toString().includes('name="company_logo"; filename="logo.png"'));
  // Each person's admin accent colour: the brand's link colour, their other settings kept.
  const user = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/users/u1');
  assert.match(user.url, /include=company_user/);
  assert.equal(user.body.first_name, 'Jane');
  assert.deepEqual(user.body.company_user.settings, { table_columns: [], accent_color: '#0e7490' });
  for (const c of f.calls) assert.doesNotMatch(JSON.stringify(c.body || ''), /white_label|is_white_label/i);
});

test('help desk: logo, favicon, chat colours (light and dark) and help centre, keeping the rest', async () => {
  const f = fake({
    'GET /api/v1/settings/general': { data: { 'app.site_name': 'Acme Help desk', 'app.version': 'v2.9.2' } },
    'GET /api/v1/inboxes': { data: [{ id: 1, channel: 'livechat' }, { id: 2, channel: 'email' }] },
    'GET /api/v1/inboxes/1': { data: { id: 1, name: 'Website', config: { brand_name: 'Acme', branding: { light: { colors: { primary: '#2563eb', text: '#111' } } } } } },
    'GET /api/v1/help-centers': { data: [{ id: 5, name: 'Help', theme: { layout: 'grid' } }] },
    'GET /api/v3/core/brands/': { results: [] },
  });
  const r = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(r.libredesk.status, 'applied', JSON.stringify(r.libredesk));
  const general = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/settings/general').body;
  assert.equal(general['app.site_name'], 'Acme Help desk');
  assert.equal(general['app.version'], undefined);
  assert.equal(general['app.logo_url'], 'https://apps.acme.example/.oss-brand/logo.png?v=7');
  const inbox = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/inboxes/1').body;
  assert.equal(inbox.config.brand_name, 'Acme');
  assert.deepEqual(inbox.config.branding.light.colors, { primary: '#0e7490', text: '#111' });
  assert.equal(inbox.config.branding.dark.launcher.color, '#0e7490');
  assert.ok(!f.calls.some((c) => c.method === 'PUT' && c.path === '/api/v1/inboxes/2'));
  const hc = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/help-centers/5').body;
  assert.equal(hc.theme.layout, 'grid');
  assert.equal(hc.theme.color, '#0e7490');
});

test('one app failing never stops the others; apps not in the workspace are skipped', async () => {
  const f = fake({
    'GET /api/v3/core/brands/': () => ({ statusCode: 500, headers: {}, body: 'boom' }),
    'POST /api/v1/login': { data: [{ is_owner: true, token: { token: 'tok' }, company: { id: 'c1' } }] },
    'GET /api/v1/companies/c1': { data: { settings: {} } },
  });
  const r = await B.applyApis(B.prepare(body(brand({ logo: null, icon: null })), { ...settings, profiles: ['invoice'] }), { ...settings, profiles: ['invoice'] }, f.request);
  assert.equal(r.authentik.status, 'error');
  assert.match(r.authentik.note, /500/);
  assert.equal(r.invoiceninja.status, 'applied');
  assert.equal(r.mattermost.status, 'skipped');
  assert.equal(r.libredesk.status, 'skipped');
});

test('report: one line per app, ok only when nothing failed', () => {
  const p = B.prepare(body(), settings);
  const rep = B.report(p, { authentik: { status: 'applied' }, mattermost: { status: 'error', note: 'x' } }, { calcom: { ran: true }, documenso: { ran: true, error: 'permission denied' }, kener: { ran: true } });
  assert.equal(rep.ok, false);
  assert.deepEqual(rep.apps.map((a) => [a.app, a.status]), [['authentik', 'applied'], ['mattermost', 'error'], ['calcom', 'applied'], ['documenso', 'error'], ['kener', 'applied']]);
  assert.equal(rep.apps.find((a) => a.app === 'documenso').label, 'Sign');
});

test('http: an upload goes out as raw bytes, not through n8n\'s helper (which would send it as JSON text)', async () => {
  const http = require('http');
  let got;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      got = { method: req.method, url: req.url, host: req.headers.host, type: req.headers['content-type'], body: Buffer.concat(chunks) };
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const helper = async () => { throw new Error('the helper must not get a binary body'); };
  const call = client(helper, { base: `http://127.0.0.1:${server.address().port}`, host: 'chat.acme.example', name: 'chat' });
  const mp = B.multipart({}, { field: 'image', name: 'logo.png', type: 'image/png', data: PNG });
  const r = await call('POST', '/api/v4/brand/image', { body: mp.body, headers: { 'Content-Type': mp.type } });
  server.close();
  assert.deepEqual(r.body, { ok: true });
  assert.equal(got.host, 'chat.acme.example');
  assert.equal(got.type, mp.type);
  assert.ok(got.body.equals(mp.body));
});

test('http: a binary answer in the task runner\'s JSON shape becomes a Buffer again', async () => {
  const helper = async () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: JSON.parse(JSON.stringify(PNG)) });
  helper.binary = helper;
  const call = client(helper, { base: 'http://caddy:80', name: 'brand files' });
  const r = await call('GET', '/.oss-brand/logo.png', { binary: true });
  assert.ok(Buffer.isBuffer(r.body) && r.body.equals(PNG));
});

test('http: a binary download goes out through Node\'s http too, never n8n\'s helper', async () => {
  const http = require('http');
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'image/png'); res.end(PNG); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const helper = async () => { throw new Error('the helper must not fetch binary files'); };
  const call = client(helper, { base: `http://127.0.0.1:${server.address().port}`, host: 'apps.acme.example', name: 'brand files' });
  const r = await call('GET', '/.oss-brand/logo.png', { binary: true });
  server.close();
  assert.ok(Buffer.isBuffer(r.body) && r.body.equals(PNG));
});

test('help desk and invoices: back to the default look undoes our colours and logo', async () => {
  const f = fake({
    'GET /api/v1/settings/general': { data: { 'app.logo_url': 'https://apps.acme.example/.oss-brand/logo.png?v=7' } },
    'GET /api/v1/inboxes': { data: [{ id: 1, channel: 'livechat' }] },
    'GET /api/v1/inboxes/1': { data: { id: 1, config: { branding: { light: { colors: { primary: '#0e7490', text: '#111' }, launcher: { color: '#0e7490', size: 60 }, logo_url: 'x' } } } } },
    'GET /api/v1/help-centers': { data: [{ id: 5, theme: { layout: 'grid', color: '#0e7490', color_dark: '#3e90a6', logo_url: 'x', logo_url_dark: 'x', favicon: 'y' } }] },
    'POST /api/v1/login': { data: [{ is_owner: true, token: { token: 'tok' }, company: { id: 'c1' } }] },
    'GET /api/v1/companies/c1': { data: { settings: { name: 'Acme', primary_color: '#0e7490', company_logo: 'https://invoice.acme.example/storage/a.png' } } },
    'GET /api/v1/users': { data: [{ id: 'u1', company_user: { settings: { accent_color: '#0e7490', table_columns: [] } } }] },
    'GET /api/v3/core/brands/': { results: [] },
  });
  const r = await B.applyApis(B.prepare({ brand: null, origin: 'https://apps.acme.example' }, settings), settings, f.request);
  assert.equal(r.libredesk.status, 'applied', JSON.stringify(r.libredesk));
  const light = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/inboxes/1').body.config.branding.light;
  assert.deepEqual(light.colors, { primary: '#2563eb', text: '#111' }); // Libredesk refuses an empty one
  assert.deepEqual(light.launcher, { color: '#000000', size: 60 });
  assert.equal(light.logo_url, '');
  assert.deepEqual(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/help-centers/5').body.theme, { layout: 'grid' });
  const company = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/companies/c1').body.settings;
  assert.equal(company.primary_color, undefined);
  assert.equal(company.company_logo, 'https://invoice.acme.example/storage/a.png');
  assert.match(r.invoiceninja.note, /logo stays/);
  assert.deepEqual(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/users/u1').body.company_user.settings, { table_columns: [] });
});

test('Accent 2: Invoices\' secondary colour and the website chat\'s home screen; without it, their starting colours', async () => {
  const A2 = { light: { ...T.light, primary: '#1e3a8a', onPrimary: '#ffffff' }, dark: { ...T.dark, primary: '#98a4c9', onPrimary: '#000000' } };
  const routes = {
    'POST /api/v1/login': { data: [{ is_owner: true, token: { token: 'tok' }, company: { id: 'c1' } }] },
    'GET /api/v1/companies/c1': { data: { settings: { name: 'Acme' } } },
    'GET /api/v1/users': { data: [] },
    'GET /api/v1/settings/general': { data: {} },
    'GET /api/v1/inboxes': { data: [{ id: 1, channel: 'livechat' }] },
    'GET /api/v1/inboxes/1': { data: { id: 1, config: { branding: { light: { home_screen: { fade_background: false, background: { type: 'solid', color: '#ffffff', image_url: '' } } } } } } },
    'GET /api/v1/help-centers': { data: [] },
    'GET /api/v3/core/brands/': { results: [] },
    'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }),
  };
  let f = fake(routes);
  let r = await B.applyApis(B.prepare(body(brand({ accent2: '#1e3a8a', accent2Tokens: A2 })), settings), settings, f.request);
  assert.equal(r.invoiceninja.status, 'applied', JSON.stringify(r.invoiceninja));
  assert.equal(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/companies/c1').body.settings.secondary_color, '#1e3a8a');
  let br = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/inboxes/1').body.config.branding;
  assert.deepEqual(br.light.home_screen, { fade_background: false, background: { type: 'solid', color: '#1e3a8a', image_url: '' }, header_text_color: 'white' });
  assert.equal(br.dark.home_screen.background.color, '#98a4c9');
  assert.equal(br.dark.home_screen.header_text_color, 'black');
  // Without Accent 2: the hover shade, and the chat's starting colours.
  f = fake(routes);
  r = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/companies/c1').body.settings.secondary_color, T.light.primaryHover);
  br = f.calls.find((c) => c.method === 'PUT' && c.path === '/api/v1/inboxes/1').body.config.branding;
  assert.equal(br.light.home_screen.background.color, '#ffffff');
  assert.equal(br.dark.home_screen.background.color, '#1a1a1e');
  assert.equal(br.dark.home_screen.header_text_color, 'white');
  // A bad Accent 2 is refused.
  assert.throws(() => B.parse(body(brand({ accent2: 'navy', accent2Tokens: A2 }))));
  assert.throws(() => B.parse(body(brand({ accent2: '#1e3a8a' }))));
});

test('crm: the workspace logo goes up as Twenty uploads one; without a key, skipped with what to do', async () => {
  const crm = { ...settings, profiles: [...PROFILES, 'crm'], twenty: { url: 'http://twenty-server:3000', host: 'crm.acme.example', apiKey: 'tw' } };
  const gql = [];
  const f = fake({
    'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }),
    'POST /metadata': (o) => {
      const q = JSON.parse(typeof o.body === 'string' ? o.body : JSON.stringify(o.body)).query;
      gql.push(q);
      const data = /createFileUpload/.test(q)
        ? { createFileUpload: { fileId: 'f1', uploadUrl: 'https://crm.acme.example/files/upload/f1?token=t', contentType: 'image/png' } }
        : { completeWorkspaceLogoUpload: { __typename: 'FileWithSignedUrl' } };
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: { data } };
    },
    'PUT /files/upload/f1': { ok: true },
  });
  const r = await B.applyApis(B.prepare(body(), crm), crm, f.request);
  assert.equal(r.twenty.status, 'applied', JSON.stringify(r.twenty));
  assert.match(gql[0], /createFileUpload\(filename: \$filename, size: \$size, fileFolder: CorePicture\)/);
  assert.match(gql[1], /completeWorkspaceLogoUpload\(fileId: \$fileId\)/);
  const put = f.calls.find((c) => c.method === 'PUT' && c.path === '/files/upload/f1');
  assert.equal(put.url, 'http://twenty-server:3000/files/upload/f1?token=t'); // the internal address
  assert.equal(put.headers.Authorization, 'Bearer tw');
  assert.equal(put.headers['Content-Type'], 'image/png');

  // An answer with errors is an error, with Twenty's message.
  const bad = fake({
    'GET /.oss-brand/logo.png': () => ({ statusCode: 200, headers: { 'content-type': 'image/png' }, body: PNG }),
    'POST /metadata': { errors: [{ message: 'Forbidden resource' }] },
  });
  const e = await B.applyApis(B.prepare(body(), crm), crm, bad.request);
  assert.equal(e.twenty.status, 'error');
  assert.match(e.twenty.note, /Forbidden resource/);

  const nokey = await B.applyApis(B.prepare(body(), crm), { ...crm, twenty: { ...crm.twenty, apiKey: '' } }, f.request);
  assert.equal(nokey.twenty.status, 'skipped');
  assert.match(nokey.twenty.note, /PROVISION_TWENTY_API_KEY/);
  const off = await B.applyApis(B.prepare(body(), settings), settings, f.request);
  assert.equal(off.twenty.note, 'not in this workspace');
});
