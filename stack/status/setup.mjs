// Kener's one-time setup, run inside the status container by
// scripts/setup-status.sh (node -e, settings as JSON on stdin). Talks to
// Kener on localhost the way its admin pages do
// (/manage/api with a session cookie). Safe to re-run.
//
// stdin: {adminEmail, adminPassword, companyName, statusHost, authHost, oidcSecret}

const BASE = 'http://localhost:3000';
const ORIGIN = process.env.ORIGIN;
const DEFAULT_TITLE = 'Kener - Open source status page system';
const DEMO_MONITORS = ['kener', 'earth'];
// The status page's members (People: Member) post incidents and maintenance,
// see the checks, and nothing else: their menu shows only those. Admins
// (People: Admin, and the workspace's admins) get Kener's Administrator role.
const EDITOR_PERMS = ['incidents.read', 'incidents.write', 'maintenances.read', 'maintenances.write',
  'subscribers.read', 'subscribers.write', 'monitors.read', 'images.write'];
const GROUP_ROLES = [['authentik Admins', 'admin'], ['admins', 'admin'], ['app-status-admin', 'admin'], ['app-status', 'status_editor']];

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const cfg = JSON.parse(Buffer.concat(chunks).toString('utf8'));

const cookies = new Map();
const cookieHeader = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
function keepCookies(res) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
}
const say = (s) => console.log(`  ${s}`);
const die = (s, code = 1) => { console.error(`error: ${s}`); process.exit(code); };

async function form(path, fields) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: ORIGIN,
      // Ask SvelteKit for the action's result as JSON instead of a page.
      'x-sveltekit-action': 'true',
      Cookie: cookieHeader(),
    },
    body: new URLSearchParams(fields),
  });
  keepCookies(res);
  let body = {};
  try { body = await res.json(); } catch { /* not JSON */ }
  return { status: res.status, body };
}

async function api(action, data = {}) {
  const res = await fetch(`${BASE}/manage/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, Cookie: cookieHeader() },
    body: JSON.stringify({ action, data }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || (out && out.error)) throw new Error(`${action}: ${out.error || res.status}`);
  return out;
}

// 1) Sign in as the break-glass admin, creating it if Kener has no users yet.
const page = await (await fetch(`${BASE}/account/signin`)).text();
const fresh = page.includes('isAdminAccountCreated:false');
// Kener wants an uppercase letter; the generated secrets are lowercase hex.
const creds = { email: cfg.adminEmail, password: `Kener-${cfg.adminPassword}` };
const r = fresh
  ? await form('/account/signin?/signup', { name: 'Platform admin', ...creds })
  : await form('/account/signin?/login', creds);
const failure = r.body?.type === 'failure' ? JSON.stringify(r.body.data || '') : '';
if (failure.includes('Local login is disabled')) {
  // Already set up: setup-status.sh says so and carries on.
  process.exit(3);
}
if (failure || cookies.size === 0) die(`couldn't sign in to Kener as ${cfg.adminEmail}: ${failure || r.status}`);
await api('getRoles'); // proves the session works
say(fresh ? `created the local admin ${cfg.adminEmail} (password: Kener- then KENER_ADMIN_PASSWORD)` : `signed in as ${cfg.adminEmail}`);

// 2) Branding, only while it's still Kener's demo (admins may change it later).
const site = await api('getAllSiteData');
if (site.title === DEFAULT_TITLE) {
  await api('storeSiteData', {
    title: `${cfg.companyName} status`,
    siteName: cfg.companyName,
    siteURL: `https://${cfg.statusHost}`,
    nav: JSON.stringify([]),
    hero: JSON.stringify({ title: `${cfg.companyName} status`, subtitle: 'Live status of our services, and any incidents or planned maintenance.' }),
    metaTags: JSON.stringify([{ key: 'description', value: `Current status of ${cfg.companyName}'s services` }]),
  });
  say('set the page title and heading');
}

// Kener's default footer (crediting Kener and its author) becomes the
// company's name while it's still the default (admins may change it:
// Customizations).
if (String(site.footerHTML || '').includes('Raj Nandan Sharma')) {
  const name = cfg.companyName.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  await api('storeSiteData', {
    footerHTML: `<div class="container mx-auto mt-4 max-w-[655px] px-8 py-6 text-center text-xs text-muted-foreground">${name}</div>`,
  });
  say("replaced Kener's footer with the company's name");
}

// 3) Kener's demo checks, removed once there are other checks (Kener re-adds
// them at start-up whenever it has no checks at all).
const monitors = await api('getMonitors', {});
const demos = monitors.filter((m) => DEMO_MONITORS.includes(m.tag));
if (demos.length && demos.length === monitors.length) {
  say(`Kener's demo checks stay until you add your own; re-run this afterwards to remove them`);
} else {
  for (const m of demos) {
    await api('deleteMonitor', { tag: m.tag });
    say(`removed demo check "${m.name}"`);
  }
}

// 4) The workspace admins' role.
const roles = await api('getRoles');
if (!roles.some((x) => x.id === 'status_editor')) {
  await api('createRole', { role_id: 'status_editor', name: 'Status editor' });
  say('created role "Status editor"');
}
const perms = (await api('getAllPermissions')).map((p) => p.id);
await api('updateRolePermissions', { roleId: 'status_editor', permissionIds: EDITOR_PERMS.filter((p) => perms.includes(p)) });
say('"Status editor": incidents, maintenance and subscribers, and sees the checks');

// 5) Sign-in through Authentik. New admins get an account at their first
// sign-in, with the role their Authentik group maps to; the password form is
// hidden (break-glass: KENER_FORCE_LOCAL_LOGIN=true).
const oidc = {
  enabled: true,
  provider_name: 'your work account',
  issuer_url: `https://${cfg.authHost}/application/o/kener/`,
  client_id: 'kener',
  client_secret: cfg.oidcSecret,
  scopes: 'openid profile email',
  groups_claim: 'groups',
  allow_local_login: false,
  auto_create_users: true,
  default_role_id: 'member',
};
await api('storeSiteData', { oidcSettings: JSON.stringify(oidc) });
const mappings = await api('getOidcGroupRoleMappings');
const ours = new Map(GROUP_ROLES);
for (const m of mappings.filter((m) => ours.has(m.oidc_group) && ours.get(m.oidc_group) !== m.role_id)) {
  await api('deleteOidcGroupRoleMapping', { id: m.id });
}
for (const [group, role] of GROUP_ROLES) {
  if (!mappings.some((m) => m.oidc_group === group && m.role_id === role)) {
    await api('upsertOidcGroupRoleMapping', { oidc_group: group, role_id: role });
  }
}
say(`sign-in through Authentik on: ${GROUP_ROLES.map(([g, r]) => `${g} -> ${r}`).join(', ')}`);
try {
  const t = await api('testOidcConnection', { settings: oidc });
  say(t.success ? `Authentik answers at ${oidc.issuer_url}` : `Authentik check failed: ${t.error}`);
} catch (e) {
  say(`Authentik check failed: ${e.message}`);
}
