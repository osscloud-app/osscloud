// Run by scripts/setup-provisioning.sh inside the n8n container (it can reach
// every app on the workspace's network). One-time and repeatable setup steps
// that need an app's API. Secrets arrive on stdin as KEY=VALUE lines, never
// as arguments; nothing secret is printed.
//
//   node apps.js authentik        check n8n's Authentik token works
//   node apps.js mattermost       check the provisioner token; exit 3 if it doesn't work
//   node apps.js mautic           make the "Member" role and the mautic-api user;
//                                 prints MAUTIC_MEMBER_ROLE=<id>
//   node apps.js seed [--force]   first run only: put everyone who exists today
//                                 into the app groups of the apps they can
//                                 already reach (admins as app admins).
//                                 Not the platform admin (akadmin).

const fs = require('fs');
const SETTINGS = '/home/node/.n8n/provisioning/settings.json';

function stdinEnv() {
  const env = {};
  let text = '';
  try { text = fs.readFileSync(0, 'utf8'); } catch (e) { /* no stdin */ }
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}
const settings = () => JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));

async function http(method, url, { host, headers = {}, json } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (host) { h.Host = host; h['X-Forwarded-Proto'] = 'https'; }
  if (json !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers: h, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch (e) { /* text */ }
  return { status: res.status, body };
}

async function authentikCheck() {
  const s = settings();
  const r = await http('GET', s.authentik.url + '/api/v3/core/users/me/', { host: s.authentik.host, headers: { Authorization: 'Bearer ' + s.authentik.token } });
  if (r.status !== 200) throw new Error(`Authentik refused n8n's token (${r.status}). Is PROVISION_AK_TOKEN in .env and Authentik restarted since?`);
  console.log(`Authentik: n8n signs in as ${r.body.user.username}`);
}

async function mattermostCheck() {
  const s = settings();
  if (!s.mattermost.token) process.exit(3);
  const r = await http('GET', s.mattermost.url + '/api/v4/users/me', { host: s.mattermost.host, headers: { Authorization: 'Bearer ' + s.mattermost.token } });
  if (r.status !== 200) process.exit(3);
  console.log(`Mattermost: token works (${r.body.username})`);
}

async function mautic() {
  const env = stdinEnv();
  const base = 'http://mautic-web:80';
  const host = env.MKT_HOST;
  const admin = { Authorization: 'Basic ' + Buffer.from(`admin:${env.MAUTIC_ADMIN_PASSWORD}`).toString('base64') };
  const ok = (r, what) => { if (r.status >= 300) throw new Error(`Mautic: ${what} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); return r.body; };

  // The "Member" role: everyday marketing work, no users, settings or plugins.
  const roles = Object.values(ok(await http('GET', base + '/api/roles?limit=100', { host, headers: admin }), 'list roles').roles || {});
  let member = roles.find((r) => r.name === 'Member');
  if (!member) {
    const full = ['full'];
    member = ok(await http('POST', base + '/api/roles/new', {
      host, headers: admin, json: {
        name: 'Member',
        description: 'Everyday marketing work; no users, settings or plugins. Set up by provisioning.',
        isAdmin: false,
        rawPermissions: {
          'lead:leads': full, 'lead:lists': full, 'lead:imports': full, 'campaign:campaigns': full,
          'category:categories': full, 'email:emails': full, 'form:forms': full, 'page:pages': full,
          'asset:assets': full, 'point:points': full, 'point:triggers': full, 'stage:stages': full,
          'report:reports': full, 'focus:items': full, 'dynamiccontent:dynamiccontents': full, 'channel:messages': full,
        },
      },
    }), 'create role').role;
    console.error('Mautic: created role Member');
  }
  const adminRole = roles.find((r) => r.isAdmin) || { id: 1 };

  // mautic-api: n8n's own Mautic account (an Administrator, local password).
  const users = Object.values(ok(await http('GET', base + '/api/users?limit=200&search=' + encodeURIComponent('mautic-api'), { host, headers: admin }), 'list users').users || {});
  const apiUser = users.find((u) => u.username === 'mautic-api');
  const pw = env.MAUTIC_API_PASSWORD;
  if (!apiUser) {
    ok(await http('POST', base + '/api/users/new', {
      host, headers: admin, json: {
        username: 'mautic-api', firstName: 'Provisioning', lastName: 'n8n', email: `mautic-api@${env.DOMAIN}`,
        plainPassword: { password: pw, confirm: pw }, role: adminRole.id, isPublished: true,
      },
    }), 'create mautic-api');
    console.error('Mautic: created user mautic-api');
  } else {
    // Keep its password in step with .env (and published).
    ok(await http('PATCH', base + `/api/users/${apiUser.id}/edit`, { host, headers: admin, json: { plainPassword: { password: pw, confirm: pw }, isPublished: true, role: adminRole.id } }), 'update mautic-api');
  }
  console.log(`MAUTIC_MEMBER_ROLE=${member.id}`);
  console.log(`MAUTIC_ADMIN_ROLE=${adminRole.id}`);
}

async function seed(force) {
  const env = stdinEnv();
  const s = settings();
  if (s.seeded && !force) { console.log('app groups: already seeded'); return; }
  const a = s.authentik;
  const headers = { Authorization: 'Bearer ' + env.PEOPLE_AK_TOKEN };
  const all = async (path) => {
    const out = [];
    for (let page = 1; page < 200; page++) {
      const r = await http('GET', `${a.url}${path}${path.includes('?') ? '&' : '?'}page=${page}&page_size=100`, { host: a.host, headers });
      if (r.status !== 200) throw new Error(`Authentik ${path} -> ${r.status}`);
      out.push(...r.body.results);
      if (!r.body.pagination.next) break;
    }
    return out;
  };
  const groups = (await all('/api/v3/core/groups/?search=app-&include_users=false')).filter((g) => g.name.startsWith('app-') && g.attributes && g.attributes.provision);
  const users = await all('/api/v3/core/users/?include_groups=true&type=internal&is_active=true');
  const inAny = users.some((u) => (u.groups_obj || []).some((g) => g.name.startsWith('app-')));
  if (inAny && !force) {
    console.log('app groups: people are already in app groups; not seeding');
  } else {
    const enabled = new Set(s.profiles || []);
    let added = 0;
    for (const u of users) {
      if (!u.email) continue;
      const names = (u.groups_obj || []).map((g) => g.name);
      // The platform admin (akadmin) gets no app accounts by default.
      if (u.is_superuser && !names.includes('admins')) continue;
      const isAdmin = names.includes('admins');
      for (const g of groups) {
        const p = g.attributes.provision;
        if (!enabled.has(p.app) || (p.role === 'admin') !== isAdmin) continue;
        if (names.includes(g.name)) continue;
        const r = await http('POST', `${a.url}/api/v3/core/groups/${g.pk}/add_user/`, { host: a.host, headers, json: { pk: u.pk } });
        if (r.status >= 300) throw new Error(`Authentik: add ${u.username} to ${g.name} -> ${r.status}`);
        added++;
      }
    }
    console.log(`app groups: gave ${users.length} existing people the apps they have today (${added} memberships; admins as app admins)`);
  }
  s.seeded = true;
  fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 1), { mode: 0o600 });
}

const [cmd, flag] = process.argv.slice(2);
const run = { authentik: authentikCheck, mattermost: mattermostCheck, mautic, seed: () => seed(flag === '--force') }[cmd];
if (!run) { console.error('usage: apps.js authentik|mattermost|mautic|seed'); process.exit(2); }
run().catch((e) => { console.error(e.message); process.exit(1); });
