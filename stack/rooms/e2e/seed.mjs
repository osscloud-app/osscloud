// Fills a throwaway workspace with made-up Acme and Globex data in each app,
// through the assistant's own tools (stack/mcp/tools). Run by
// scripts/seed-canary.sh in a container on the workspace's network.
// Prints one line per app: "ok", "FAIL" or "skip", and a note.

import crypto from 'node:crypto';
import { httpCall } from '../lib/apps.mjs';
import { makeApps } from '../../mcp/lib/apps.mjs';
import { access } from '../../mcp/lib/auth.mjs';
import { TOOLS } from '../../mcp/tools/index.mjs';

const env = process.env;
const apps = makeApps(env);
const groups = [...new Set(['admins', ...TOOLS.map((t) => `app-${t.group || t.app}`), ...TOOLS.map((t) => `app-${t.app}-admin`)])];
const user = { email: `checks@${env.DOMAIN || 'example.com'}`, name: 'Upgrade checks', groups, sub: 'oss-checks' };
const can = access(groups);
const profiles = new Set(String(env.COMPOSE_PROFILES || '').split(',').map((p) => p.trim()));
let failed = 0;

class Skip extends Error {}
async function tool(name, a = {}) {
  const t = TOOLS.find((x) => x.name === name);
  if (!apps[t.app]) throw new Skip(`${t.app} has no key for the assistant`);
  try {
    return await t.run(a, { user, can, apps });
  } catch (e) {
    if (/isn't connected for you/.test(e.message)) throw new Skip(`${t.app}: the check user hasn't connected it (social_connect)`);
    throw e;
  }
}
async function seed(app, fn) {
  if (!profiles.has(app)) return;
  try {
    console.log(`ok    ${app.padEnd(10)} ${await fn()}`);
  } catch (e) {
    if (e instanceof Skip) console.log(`skip  ${app.padEnd(10)} ${e.message}`);
    else { failed++; console.log(`FAIL  ${app.padEnd(10)} ${e.message}`); }
  }
}

const PEOPLE = [
  ['Alex', 'Rivera', 'alex@acme.example', 'Acme Corporation'],
  ['Sam', 'Lee', 'sam@acme.example', 'Acme Corporation'],
  ['Jordan', 'Park', 'jordan@globex.example', 'Globex'],
  ['Casey', 'Moore', 'casey@globex.example', 'Globex'],
];

await seed('crm', async () => {
  const ids = {};
  for (const name of ['Acme Corporation', 'Globex']) {
    const c = await tool('crm_create_company', { name, domain: name === 'Globex' ? 'globex.example' : 'acme.example' });
    ids[name] = c.id;
  }
  const people = [];
  for (const [first, last, email, co] of PEOPLE) people.push(await tool('crm_create_person', { email, first_name: first, last_name: last, company_id: ids[co] }));
  await tool('crm_create_opportunity', { name: 'Acme rockets, 2027', person_id: people[0].id, company_id: ids['Acme Corporation'], amount: 12000 });
  return '2 companies, 4 people, 1 opportunity';
});

await seed('chat', async () => {
  const r = await tool('chat_list_channels', {});
  const list = r.channels || r || [];
  const town = list.find((c) => /town/i.test(c.name || c.display_name)) || list[0];
  if (!town) throw new Skip('no channel');
  await tool('chat_post', { channel: town.name || town.id, message: 'Welcome to the Acme canary workspace.' });
  return `a post in ${town.display_name || town.name}`;
});

await seed('invoice', async () => {
  const c = await tool('invoice_create_client', { name: 'Globex', contact_email: 'billing@globex.example', contact_first_name: 'Jordan', contact_last_name: 'Park' });
  const id = c.id || (c.client && c.client.id);
  await tool('invoice_create_draft', { client_id: id, items: [{ description: 'Anvil, large', quantity: 2, cost: 150 }] });
  return 'a client and a draft invoice';
});

await seed('pm', async () => {
  const r = await tool('projects_list', {});
  const p = (r.projects || r || [])[0];
  if (!p) throw new Skip('no project (make one in Projects first)');
  await tool('projects_create_issue', { project_id: p.id, title: 'Order more Acme anvils' });
  return `an issue in ${p.name}`;
});

await seed('marketing', async () => {
  for (const [first, last, email, co] of PEOPLE) await tool('marketing_create_contact', { email, firstname: first, lastname: last, company: co });
  await tool('marketing_create_segment', { name: 'Acme canary' }).catch(() => {});
  return '4 contacts, a segment';
});

await seed('tables', async () => {
  const bases = await tool('tables_list', {});
  let base = (bases.bases || [])[0];
  if (!base) base = (await apps.tables.call('POST', '/api/base', { json: { spaceId: apps.tables.space, name: 'Acme' } })).body;
  const t = await tool('tables_create_table', { base_id: base.id, name: 'Acme orders', fields: [{ name: 'Name', type: 'singleLineText' }, { name: 'Amount', type: 'number' }] });
  const id = t.table_id || t.id || (t.table && t.table.id);
  for (const [n, a] of [['Globex anvils', 300], ['Acme rockets', 1200]]) await tool('tables_add_record', { base_id: base.id, table_id: id, fields: { Name: n, Amount: a } });
  return 'a table with 2 records';
});

await seed('links', async () => {
  await tool('links_create', { long_url: 'https://example.com/acme-catalogue', title: 'Acme catalogue', code: 'acme' }).catch(async (e) => {
    if (!/already|exists|taken/i.test(e.message)) throw e;
  });
  return 'a short link /acme';
});

await seed('rooms', async () => {
  const r = await tool('room_create', { title: 'Acme rockets proposal', company: 'Acme Corporation' });
  return `a room (${(r.room || r).id || 'made'})`;
});

await seed('social', async () => {
  await tool('social_add_idea', { title: 'How Acme anvils are made' });
  return 'an idea';
});

// The vault check account: the check user's own email, which provisioning
// invites to Vault; registered here with a master password (written to .env
// by scripts/seed-canary.sh).
await seed('vault', async () => {
  if (!env.VAULTWARDEN_ADMIN_TOKEN) throw new Skip('no VAULTWARDEN_ADMIN_TOKEN');
  const email = user.email;
  const password = crypto.randomBytes(18).toString('base64url');
  const vw = (method, path, { json, headers = {}, body } = {}) => httpCall({
    method, url: `http://vaultwarden:80${path}`, timeout: 30000, body: json ? JSON.stringify(json) : body,
    headers: { Host: env.VAULT_HOST, 'X-Forwarded-Proto': 'https', ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
  });
  const login = await vw('POST', '/admin/', { body: `token=${encodeURIComponent(env.VAULTWARDEN_ADMIN_TOKEN)}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const cookie = [].concat(login.headers['set-cookie'] || []).map((x) => x.split(';')[0]).find((x) => x.startsWith('VW_ADMIN='));
  if (!cookie) throw new Error('the admin page refused the admin token');
  const { body: users } = await vw('GET', '/admin/users', { headers: { Cookie: cookie } });
  const mine = (users || []).find((u) => String(u.email).toLowerCase() === email.toLowerCase());
  if (!mine) throw new Skip(`${email} isn't invited to Vault yet (provisioning invites it)`);
  if (mine._status === 0 || mine.status === 0) throw new Skip(`${email} is already registered (its password is in .env)`);
  // Without mail, Vaultwarden answers the verification token itself.
  const v = await vw('POST', '/identity/accounts/register/send-verification-email', { json: { email, name: 'Upgrade checks', receiveMarketingEmails: false } });
  const token = typeof v.body === 'string' ? v.body.replace(/^"|"$/g, '').trim() : '';
  if (v.status >= 300 || !/^ey/.test(token)) throw new Error(`Vault sent no registration token (${v.status}); with mail on, register ${email} by hand and put it in .env`);
  const r = await vw('POST', '/identity/accounts/register/finish', { json: { ...registration(email, password), emailVerificationToken: token } });
  if (r.status >= 300) throw new Error(`registering ${email} answered ${r.status}: ${JSON.stringify(r.body).slice(0, 160)}`);
  console.log(`VAULT ${email} ${password}`);
  return `the account ${email}`;
});

// A Bitwarden account registration: the master key from the password
// (PBKDF2), a new symmetric key encrypted with it, and an RSA key pair.
function registration(email, password, iterations = 600000) {
  const masterKey = crypto.pbkdf2Sync(password, email.toLowerCase(), iterations, 32, 'sha256');
  const hash = crypto.pbkdf2Sync(masterKey, password, 1, 32, 'sha256').toString('base64');
  const expand = (info) => crypto.createHmac('sha256', masterKey).update(Buffer.concat([Buffer.from(info), Buffer.from([1])])).digest();
  const encKey = expand('enc');
  const macKey = expand('mac');
  const encrypt = (data, ek, mk) => {
    const iv = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-cbc', ek, iv);
    const ct = Buffer.concat([c.update(data), c.final()]);
    const mac = crypto.createHmac('sha256', mk).update(Buffer.concat([iv, ct])).digest();
    return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`;
  };
  const sym = crypto.randomBytes(64);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' });
  const key = encrypt(sym, encKey, macKey);
  const keys = { publicKey: pub, encryptedPrivateKey: encrypt(priv, sym.subarray(0, 32), sym.subarray(32)) };
  return {
    email, name: 'Upgrade checks', masterPasswordHash: hash, masterPasswordHint: null,
    userSymmetricKey: key, userAsymmetricKeys: keys, kdf: 0, kdfIterations: iterations,
  };
}

process.exit(failed ? 1 : 0);
