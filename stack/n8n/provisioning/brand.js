// The company's brand in each app's own settings (step 4).
// Workflow "Brand · apply" (stack/n8n/workflows/brand-apply.json), called by
// stack/launcher/branding.cgi when an admin saves People > Branding:
//
//   Brand saved (webhook) -> Prepare (prepare) -> Apps with an API (applyApis)
//   -> Booking, Sign, Status page (Postgres, as each app's provisioning
//   role) -> Report (report: the answer to the webhook)
//
// What each app gets (the rest of their look comes from the stylesheet the
// front door adds, stack/brand/apps/):
//   Authentik (sign-in pages): logo, favicon, and a small stylesheet with the
//     brand colours and font (branding_custom_css), as svc-provisioning,
//     whose role may view and change brands (stack-provisioning.yaml).
//   Chat (Mattermost): the sign-in page's brand image and the team icon (PNG
//     only; Mattermost reads no other format).
//   Invoices (Invoice Ninja): the company's primary and secondary colours and
//     logo (client portal, PDFs, emails; logo PNG only). Its "Powered by"
//     mark and white-label settings are never touched.
//   Help desk (Libredesk): logo and favicon, the website chat's colours and
//     logo, and the help centre's colour and logo.
//   Booking (Cal.com, database): every person's brand colour, light and dark
//     (their booking pages and the app).
//   Sign (Documenso, database): the organisation's branding colours,
//     corners and logo (PNG; pages for people signing, and its emails).
//   Status page (Kener, database): its accent colours, light and dark, and
//     its logo and favicon (the icon, else the logo; a relative address on
//     its own host, so its emails can use it too).
//   CRM (Twenty): the workspace logo, through its metadata API with
//     PROVISION_TWENTY_API_KEY (skipped without one).
//   Invoices also gets the portal's sign-in button colour, in a marked block
//     of its portal_custom_css (the rest of that CSS is kept). The sign-in
//     page's logo is Invoice Ninja's own without its white-label licence;
//     that is never changed.
// Mautic's email themes need its config file: scripts/setup-brand.sh.
//
// Nothing is ever deleted except this job's own earlier logo uploads being
// replaced. A failure in one app never stops the others; each gets a
// status: applied, skipped (with why) or error.

const { client } = require('./lib/http.js');

const HEX = /^#[0-9a-f]{6}$/;
const KEYS = ['focus', 'link', 'onPrimary', 'primary', 'primaryHover', 'tint'];
const FONTS = {
  system: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
  geometric: 'Avenir, Montserrat, Corbel, "URW Gothic", source-sans-pro, sans-serif',
  rounded: 'ui-rounded, "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, "Arial Rounded MT", "Arial Rounded MT Bold", Calibri, source-sans-pro, sans-serif',
  neutral: 'Inter, Roboto, "Helvetica Neue", "Arial Nova", "Nimbus Sans", Arial, sans-serif',
  serif: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, serif',
};
const RADII = { square: '1px', rounded: '6px', soft: '14px' };
const FILE = /^(logo|icon)\.(png|webp|svg)$/;
const ORIGIN = /^https:\/\/[a-z0-9.-]+(:\d+)?$/;
// What each app shows with no brand (a reset puts these back).
const DEFAULTS = {
  authentik: { logo: '/static/dist/assets/icons/icon_left_brand.svg', favicon: '/static/dist/assets/icons/icon.png' },
  calcom: { light: '#292929', dark: '#fafafa' },
  // The website chat as stack/helpdesk/chat-inbox.json starts it (Libredesk
  // refuses an inbox without a primary colour).
  libredesk: { primary: '#2563eb', launcher: '#000000', home: { light: '#ffffff', dark: '#1a1a1e' } },
  kener: { logo: '/logo.png', favicon: '/logo96.png' },
};
const LABELS = {
  authentik: 'Sign-in pages', mattermost: 'Chat', invoiceninja: 'Invoices', libredesk: 'Help desk',
  calcom: 'Booking', documenso: 'Sign', kener: 'Status page', twenty: 'CRM',
};
// The profile each app runs under (COMPOSE_PROFILES); Authentik always runs.
const PROFILE = { mattermost: 'chat', invoiceninja: 'invoice', libredesk: 'helpdesk', calcom: 'booking', documenso: 'sign', kener: 'status', twenty: 'crm' };

// --- the brand, checked again here (branding.cgi checked it first) ----------
function parse(body) {
  const b = body && body.brand;
  const origin = body && body.origin;
  if (typeof origin !== 'string' || !ORIGIN.test(origin)) throw new Error('brand: bad origin');
  if (b === null || b === undefined) return { brand: null, origin };
  const set = (t) => t && typeof t === 'object' && KEYS.every((k) => typeof t[k] === 'string' && HEX.test(t[k]));
  if (typeof b.color !== 'string' || !HEX.test(b.color) || !b.tokens || !set(b.tokens.light) || !set(b.tokens.dark)) {
    throw new Error('brand: bad colours');
  }
  if (!FONTS[b.font] || !RADII[b.radius]) throw new Error('brand: bad font or corners');
  for (const f of ['logo', 'icon']) if (b[f] !== null && b[f] !== undefined && !FILE.test(b[f])) throw new Error(`brand: bad ${f}`);
  const pick = (t) => Object.fromEntries(KEYS.map((k) => [k, t[k]]));
  // Accent 2 (optional): a colour with its own token set, or none.
  let accent2 = null;
  if (b.accent2 !== null && b.accent2 !== undefined) {
    const t2 = b.accent2Tokens;
    if (typeof b.accent2 !== 'string' || !HEX.test(b.accent2) || !t2 || !set(t2.light) || !set(t2.dark)) throw new Error('brand: bad Accent 2');
    accent2 = { color: b.accent2, light: pick(t2.light), dark: pick(t2.dark) };
  }
  return {
    origin,
    brand: {
      color: b.color, light: pick(b.tokens.light), dark: pick(b.tokens.dark), accent2, font: b.font, radius: b.radius,
      logo: b.logo || null, icon: b.icon || null, version: Number.isInteger(b.version) ? b.version : 0,
    },
  };
}

// Public address of a brand file, for apps that link to it.
const url = (p, f) => (f ? `${p.origin}/.oss-brand/${f}?v=${p.brand.version}` : '');

// Authentik's sign-in pages: PatternFly's colour variables (both its v4 and
// v5 names) and the font, from checked hex values only.
function authentikCss(b) {
  const vars = (t) => [
    ['--pf-global--primary-color--100', t.primary], ['--pf-global--primary-color--200', t.primaryHover],
    ['--pf-global--link--Color', t.link], ['--pf-global--link--Color--hover', t.primaryHover],
    ['--pf-global--active-color--100', t.focus],
    ['--pf-v5-global--primary-color--100', t.primary], ['--pf-v5-global--primary-color--200', t.primaryHover],
    ['--pf-v5-global--link--Color', t.link], ['--pf-v5-global--link--Color--hover', t.primaryHover],
    ['--pf-v5-global--active-color--100', t.focus],
  ].map(([k, v]) => `${k}:${v}`).join(';');
  // Button text: PatternFly sets it on the button itself, so it's set there
  // too. Authentik adds this sheet to every shadow root, where :host is the root.
  const ink = (t) => ['', 'hover--', 'focus--', 'active--'].map((s) => `--pf-c-button--m-primary--${s}Color:${t.onPrimary}`).join(';');
  return `/* The company's brand (People > Branding). Set by n8n; edit it there. */\n`
    + `:root,:host{${vars(b.light)};--pf-global--BorderRadius--sm:${RADII[b.radius]}}\n`
    + `.pf-c-button.pf-m-primary{${ink(b.light)}}\n`
    + `@media (prefers-color-scheme: dark){:root,:host{${vars(b.dark)}}.pf-c-button.pf-m-primary{${ink(b.dark)}}}\n`
    + `body,html{font-family:${FONTS[b.font]}}\n`;
}

// --- databases: SQL for the Postgres steps -----------------------------------
// Run as each app's provisioning role, which may change only these columns
// (scripts/setup-provisioning.sh).
const SKIP = { sql: "SELECT 'skipped' AS status", params: [] };
function sqlFor(p, profiles) {
  const on = (app) => profiles.includes(PROFILE[app]);
  const b = p.brand;
  const out = {};
  // Cal.com: everyone's brand colour (each person's booking pages and app).
  out.calcom = !on('calcom') ? SKIP : {
    sql: 'UPDATE users SET "brandColor" = $1, "darkBrandColor" = $2 RETURNING id',
    params: b ? [b.light.primary, b.dark.primary] : [DEFAULTS.calcom.light, DEFAULTS.calcom.dark],
  };
  // Documenso: the organisation's branding colours and corners, merged into
  // what's there (other colours an admin set in Documenso are kept).
  out.documenso = !on('documenso') ? SKIP : (b ? {
    // Only an object is merged into; anything else (Documenso starts some
    // rows at JSON null) starts again from {}.
    // The logo ($2) is filled in by signSql once the file is read: its
    // {"type":"BYTES_64","data":<base64 PNG>}, '' for none, or 'keep'.
    sql: 'UPDATE "OrganisationGlobalSettings" SET "brandingEnabled" = true, '
      + '"brandingColors" = (CASE WHEN jsonb_typeof("brandingColors") = \'object\' THEN "brandingColors" ELSE \'{}\'::jsonb END) || $1::jsonb, '
      + '"brandingLogo" = CASE WHEN $2 = \'keep\' THEN "brandingLogo" ELSE $2 END RETURNING id',
    params: [JSON.stringify({ primary: b.light.primary, primaryForeground: b.light.onPrimary, ring: b.light.focus, radius: RADII[b.radius] }), 'keep'],
  } : {
    sql: 'UPDATE "OrganisationGlobalSettings" SET "brandingColors" = CASE WHEN jsonb_typeof("brandingColors") = \'object\' '
      + 'THEN "brandingColors" - \'primary\' - \'primaryForeground\' - \'ring\' - \'radius\' ELSE "brandingColors" END, "brandingLogo" = \'\' RETURNING id',
    params: [],
  });
  // Kener: ACCENT is its light tint, ACCENT_FOREGROUND the visible accent;
  // merged into its colour settings (its up/down colours are kept). Its logo
  // (a small circle) and favicon: the icon, else the logo, as a relative
  // address its own host serves (Caddy's `brand`), which its emails prefix
  // with its site address. A reset puts back Kener's own files; the colours
  // stay.
  const kfile = b && (b.icon || b.logo);
  const kpath = kfile ? `/.oss-brand/${kfile}?v=${b.version}` : '';
  out.kener = !on('kener') ? SKIP : (b ? {
    sql: 'UPDATE site_data SET value = CASE key WHEN \'colors\' THEN (value::jsonb || $1::jsonb)::text '
      + 'WHEN \'colorsDark\' THEN (value::jsonb || $2::jsonb)::text WHEN \'logo\' THEN $3 ELSE $4 END '
      + 'WHERE key IN (\'colors\', \'colorsDark\', \'logo\', \'favicon\') RETURNING key',
    params: [JSON.stringify({ ACCENT: b.light.tint, ACCENT_FOREGROUND: b.light.primary }),
      JSON.stringify({ ACCENT: b.dark.tint, ACCENT_FOREGROUND: b.dark.primary }),
      kpath || DEFAULTS.kener.logo, kpath || DEFAULTS.kener.favicon],
  } : {
    sql: 'UPDATE site_data SET value = CASE key WHEN \'logo\' THEN $1 ELSE $2 END WHERE key IN (\'logo\', \'favicon\') RETURNING key',
    params: [DEFAULTS.kener.logo, DEFAULTS.kener.favicon],
  });
  return out;
}

function prepare(body, settings) {
  const p = parse(body);
  const profiles = settings.profiles || [];
  return { ...p, profiles, appsHost: settings.appsHost || '', caddyUrl: settings.caddyUrl || '', sql: sqlFor(p, profiles) };
}

// --- multipart bodies (file uploads) -----------------------------------------
function multipart(fields, file) {
  const boundary = '----oss-brand-' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields || {})) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\n`
      + `Content-Type: ${file.type}\r\n\r\n`));
    parts.push(file.data, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

// A brand file, read through the workspace's Caddy (<id>-caddy, with the
// launcher's public name), as the apps' browsers would.
async function readFile(request, p, f) {
  if (!p.caddyUrl) throw new Error('brand files: no workspace Caddy in the settings (re-run scripts/setup-provisioning.sh)');
  const call = client(request, { base: p.caddyUrl, host: p.appsHost, name: 'brand files' });
  const { body } = await call('GET', `/.oss-brand/${f}`, { binary: true, headers: { Accept: '*/*' } });
  return body;
}

// Sign's logo for its SQL step: Documenso keeps it in its database, as its
// own upload does ({"type":"BYTES_64","data":<base64>}), PNG only. A file
// that can't be read keeps the current logo.
async function signSql(p, request) {
  const d = p.sql.documenso;
  const b = p.brand;
  if (!d || d.sql === SKIP.sql || !b) return { sql: d };
  const f = [b.logo, b.icon].find((x) => x && x.endsWith('.png'));
  if (!f) return { sql: { ...d, params: [d.params[0], ''] }, note: (b.logo || b.icon) ? 'logo needs a PNG' : undefined };
  try {
    const data = await readFile(request, p, f);
    return { sql: { ...d, params: [d.params[0], JSON.stringify({ type: 'BYTES_64', data: Buffer.from(data).toString('base64') })] } };
  } catch (e) {
    return { sql: d, note: 'logo kept: ' + String(e.message || e).slice(0, 200) };
  }
}

// Invoices' portal: a marked block in its custom CSS colours the sign-in
// button (which Invoice Ninja draws in its own blue before anyone signs in).
const PORTAL_START = '/* oss-brand: set by People > Branding; edit outside this block */';
const PORTAL_END = '/* oss-brand end */';
function portalCss(current, b) {
  let css = typeof current === 'string' ? current : '';
  const i = css.indexOf(PORTAL_START);
  const j = css.indexOf(PORTAL_END);
  if (i >= 0 && j > i) css = (css.slice(0, i) + css.slice(j + PORTAL_END.length)).trim();
  if (!b) return css;
  const t = b.light;
  const block = [PORTAL_START,
    `:root:root{--primary-color:${t.primary};--portal-primary:${t.primary}}`,
    `.button-primary,.bg-blue-600{background-color:${t.primary}!important;color:${t.onPrimary}!important}`,
    `.button-primary:hover,.bg-blue-600:hover{background-color:${t.primaryHover}!important}`,
    PORTAL_END].join('\n');
  return css ? `${css}\n${block}` : block;
}

// --- apps with an API ----------------------------------------------------------
const APPLY = {
  async authentik(request, s, p) {
    const a = s.authentik;
    const call = client(request, { base: a.url, host: a.host, name: 'authentik', headers: { Authorization: 'Bearer ' + a.token } });
    const { body } = await call('GET', '/api/v3/core/brands/', { query: { domain: 'authentik-default' } });
    const brand = (body.results || [])[0];
    if (!brand) return { status: 'skipped', note: 'no default brand in Authentik' };
    const b = p.brand;
    const attributes = { ...(brand.attributes || {}) };
    attributes.settings = { ...(attributes.settings || {}), theme: { ...((attributes.settings || {}).theme || {}), base: 'automatic' } };
    await call('PATCH', `/api/v3/core/brands/${brand.brand_uuid}/`, {
      json: {
        branding_logo: (b && url(p, b.logo)) || DEFAULTS.authentik.logo,
        branding_favicon: (b && url(p, b.icon)) || DEFAULTS.authentik.favicon,
        branding_custom_css: b ? authentikCss(b) : '',
        attributes,
      },
    });
    return { status: 'applied' };
  },

  async mattermost(request, s, p) {
    const m = s.mattermost;
    if (!m || !m.token) return { status: 'skipped', note: 'Chat isn\'t set up for provisioning yet' };
    const call = client(request, { base: m.url, host: m.host, name: 'chat', headers: { Authorization: 'Bearer ' + m.token, 'X-Requested-With': 'XMLHttpRequest' } });
    const b = p.brand;
    const notes = [];
    // The sign-in page's brand image.
    if (b && b.logo && b.logo.endsWith('.png')) {
      const data = await readFile(request, p, b.logo);
      const mp = multipart({}, { field: 'image', name: 'logo.png', type: 'image/png', data });
      await call('POST', '/api/v4/brand/image', { body: mp.body, headers: { 'Content-Type': mp.type } });
      await call('PUT', '/api/v4/config/patch', { json: { TeamSettings: { EnableCustomBrand: true } } });
    } else {
      await call('DELETE', '/api/v4/brand/image', { ok: [404] });
      await call('PUT', '/api/v4/config/patch', { json: { TeamSettings: { EnableCustomBrand: false } } });
      if (b && b.logo) notes.push('sign-in logo needs a PNG');
    }
    // The team's icon.
    if (m.team) {
      const { body: team } = await call('GET', `/api/v4/teams/name/${encodeURIComponent(m.team)}`);
      if (b && b.icon && b.icon.endsWith('.png')) {
        const data = await readFile(request, p, b.icon);
        const mp = multipart({}, { field: 'image', name: 'icon.png', type: 'image/png', data });
        await call('POST', `/api/v4/teams/${team.id}/image`, { body: mp.body, headers: { 'Content-Type': mp.type } });
      } else {
        await call('DELETE', `/api/v4/teams/${team.id}/image`, { ok: [404] });
        if (b && b.icon) notes.push('team icon needs a PNG');
      }
    }
    return { status: 'applied', note: notes.join('; ') || undefined };
  },

  async invoiceninja(request, s, p) {
    const n = s.invoiceninja;
    if (!n || !n.password) return { status: 'skipped', note: 'Invoices isn\'t set up for provisioning yet' };
    const call = client(request, { base: n.url, host: n.host, name: 'invoices', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    const { body: login } = await call('POST', '/api/v1/login', { json: { email: n.email, password: n.password } });
    const cu = (login.data || []).find((d) => d.is_owner) || (login.data || [])[0];
    if (!cu || !cu.token || !cu.company) throw new Error('invoices: sign-in gave no token or company');
    const auth = { 'X-API-TOKEN': cu.token.token, 'X-API-PASSWORD': n.password };
    const id = cu.company.id;
    const { body: current } = await call('GET', `/api/v1/companies/${id}`, { headers: auth });
    const b = p.brand;
    const settings = { ...((current.data || {}).settings || {}) };
    // Secondary colour (PDFs, emails): Accent 2 when set, else the hover shade.
    if (b) { settings.primary_color = b.light.primary; settings.secondary_color = b.accent2 ? b.accent2.light.primary : b.light.primaryHover; }
    else { delete settings.primary_color; delete settings.secondary_color; }
    settings.portal_custom_css = portalCss(settings.portal_custom_css, b);
    await call('PUT', `/api/v1/companies/${id}`, { headers: auth, json: { settings } });
    const notes = [];
    if (b && b.logo && b.logo.endsWith('.png')) {
      const data = await readFile(request, p, b.logo);
      const mp = multipart({ _method: 'PUT' }, { field: 'company_logo', name: 'logo.png', type: 'image/png', data });
      await call('POST', `/api/v1/companies/${id}`, { body: mp.body, headers: { ...auth, 'Content-Type': mp.type } });
    } else if (b && b.logo) notes.push('logo needs a PNG');
    // Each person's accent colour in the admin app (links and small controls;
    // its buttons and menus stay its own black and grey). The brand's link
    // colour. A reset removes it, so Invoice Ninja's default applies.
    const { body: users } = await call('GET', '/api/v1/users', { headers: auth, query: { include: 'company_user', per_page: 500 } });
    let accents = 0;
    for (const u of (users && users.data) || []) {
      const cu2 = u.company_user || {};
      const st = { ...(cu2.settings || {}) };
      if (b) st.accent_color = b.light.link; else delete st.accent_color;
      const { company_user: _omit, ...rest } = u;
      await call('PUT', `/api/v1/users/${u.id}`, { headers: auth, query: { include: 'company_user' }, json: { ...rest, company_user: { ...cu2, settings: st } } });
      accents++;
    }
    if (!accents) notes.push('no people to give the accent colour');
    // A reset leaves its logo.
    if (!b) notes.push('the logo stays; remove it in Invoices > Settings > Company Details if needed');
    return { status: 'applied', note: notes.join('; ') || undefined };
  },

  async libredesk(request, s, p) {
    const l = s.libredesk;
    if (!l || !l.token) return { status: 'skipped', note: 'the help desk isn\'t set up yet' };
    const call = client(request, { base: l.url, host: l.host, name: 'help desk', headers: { Authorization: 'token ' + l.token } });
    const b = p.brand;
    const logo = b ? url(p, b.logo || b.icon) : '';
    const icon = b ? url(p, b.icon || b.logo) : '';
    // General: logo and favicon (agent app and emails).
    const general = (await call('GET', '/api/v1/settings/general')).body.data || {};
    const g = { ...general, 'app.logo_url': logo, 'app.favicon_url': icon || `https://${l.host}/favicon.ico` };
    for (const k of ['app.update', 'app.version', 'app.restart_required']) delete g[k];
    await call('PUT', '/api/v1/settings/general', { json: g });
    // Website chat: its colours and logo, light and dark.
    const inboxes = (await call('GET', '/api/v1/inboxes')).body.data || [];
    for (const ib of inboxes.filter((i) => i.channel === 'livechat')) {
      const full = (await call('GET', `/api/v1/inboxes/${ib.id}`)).body.data || {};
      const config = full.config || {};
      const branding = config.branding || {};
      for (const mode of ['light', 'dark']) {
        const t = b && b[mode];
        const m = { ...(branding[mode] || {}) };
        m.colors = { ...(m.colors || {}) };
        m.launcher = { ...(m.launcher || {}) };
        if (t) {
          m.colors.primary = t.primary;
          m.launcher.color = t.primary;
          if (logo) m.logo_url = logo;
        } else {
          // Back to the default look: the colours it started with, no logo.
          m.colors.primary = DEFAULTS.libredesk.primary;
          m.launcher.color = DEFAULTS.libredesk.launcher;
          m.logo_url = '';
        }
        // The home screen's background: Accent 2 with readable header text,
        // or the colours stack/helpdesk/chat-inbox.json starts it with.
        const a2 = b && b.accent2 && b.accent2[mode];
        const hs = { ...(m.home_screen || {}) };
        hs.background = { ...(hs.background || {}), type: 'solid', color: a2 ? a2.primary : DEFAULTS.libredesk.home[mode] };
        hs.header_text_color = a2 ? (a2.onPrimary === '#ffffff' ? 'white' : 'black') : (mode === 'light' ? 'black' : 'white');
        m.home_screen = hs;
        branding[mode] = m;
      }
      await call('PUT', `/api/v1/inboxes/${ib.id}`, { json: { ...full, config: { ...config, branding } } });
    }
    // Help centres: colour and logo.
    const centres = (await call('GET', '/api/v1/help-centers', { ok: [404] })).body;
    for (const hc of ((centres && centres.data) || [])) {
      const theme = { ...(hc.theme || {}) };
      if (b) {
        Object.assign(theme, { color: b.light.primary, color_dark: b.dark.primary });
        if (logo) Object.assign(theme, { logo_url: logo, logo_url_dark: logo });
        if (icon) theme.favicon = icon;
      } else {
        for (const k of ['color', 'color_dark', 'logo_url', 'logo_url_dark', 'favicon']) delete theme[k];
      }
      await call('PUT', `/api/v1/help-centers/${hc.id}`, { json: { ...hc, theme } });
    }
    return { status: 'applied' };
  },

  // CRM (Twenty): the workspace logo, through its metadata API with an API
  // key: asks for an upload in CorePicture, PUTs the file to the address it
  // returns, then makes that file the workspace logo. Twenty has no "remove",
  // so a reset or a brand without a PNG leaves the current one.
  async twenty(request, s, p) {
    const t = s.twenty;
    if (!t || !t.apiKey) return { status: 'skipped', note: 'needs PROVISION_TWENTY_API_KEY (a key from Twenty > Settings > APIs & Webhooks)' };
    const b = p.brand;
    const f = b && [b.logo, b.icon].find((x) => x && x.endsWith('.png'));
    if (!f) return { status: 'skipped', note: !b ? 'the logo stays; change it in Twenty > Settings > General' : 'logo needs a PNG' };
    const data = await readFile(request, p, f);
    const call = client(request, { base: t.url, host: t.host, name: 'crm', headers: { Authorization: 'Bearer ' + t.apiKey } });
    const gql = async (query, variables) => {
      const { body } = await call('POST', '/metadata', { json: { query, variables } });
      if (!body || (body.errors && body.errors.length) || !body.data) throw new Error('crm: ' + String(((body && body.errors) || [{}])[0].message || 'no answer').slice(0, 200));
      return body.data;
    };
    const { createFileUpload: up } = await gql(
      'mutation($filename: String!, $size: Float!) { createFileUpload(filename: $filename, size: $size, fileFolder: CorePicture) { fileId uploadUrl contentType } }',
      { filename: 'logo.png', size: data.length },
    );
    // Its address is public (https://<CRM host>/...); the same path on the
    // internal address, with the CRM's host name.
    const path = new URL(up.uploadUrl).pathname + new URL(up.uploadUrl).search;
    await call('PUT', path, { body: data, headers: { 'Content-Type': up.contentType || 'image/png' } });
    await gql('mutation($fileId: String!) { completeWorkspaceLogoUpload(fileId: $fileId) { __typename } }', { fileId: up.fileId });
    return { status: 'applied' };
  },
};

async function applyApis(prepared, settings, request) {
  const results = {};
  for (const app of Object.keys(APPLY)) {
    if (PROFILE[app] && !prepared.profiles.includes(PROFILE[app])) { results[app] = { status: 'skipped', note: 'not in this workspace' }; continue; }
    try {
      results[app] = await APPLY[app](request, settings, prepared);
    } catch (e) {
      results[app] = { status: 'error', note: String(e.message || e).slice(0, 300) };
    }
  }
  return results;
}

// --- the answer to People ------------------------------------------------------
// db: {calcom: {ran, rows, error}, ...} from the Postgres steps.
function report(prepared, apiResults, db, notes) {
  const out = [];
  for (const [app, r] of Object.entries(apiResults || {})) out.push({ app, label: LABELS[app], ...r });
  for (const app of ['calcom', 'documenso', 'kener']) {
    const planned = prepared.sql[app];
    const d = (db || {})[app] || {};
    let r;
    if (planned === SKIP || planned.sql === SKIP.sql) r = { status: 'skipped', note: prepared.profiles.includes(PROFILE[app]) ? 'nothing to set' : 'not in this workspace' };
    else if (d.error) r = { status: 'error', note: String(d.error).slice(0, 300) };
    else r = { status: 'applied' };
    const note = notes && notes[app];
    if (note && r.status !== 'skipped') r.note = r.note ? `${r.note}; ${note}` : note;
    out.push({ app, label: LABELS[app], ...r });
  }
  return { ok: out.every((r) => r.status !== 'error'), at: new Date().toISOString(), apps: out };
}

module.exports = { parse, prepare, applyApis, report, authentikCss, sqlFor, signSql, portalCss, multipart, FONTS, RADII, LABELS, PROFILE, DEFAULTS };
