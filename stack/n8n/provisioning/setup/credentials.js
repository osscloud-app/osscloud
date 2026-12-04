// Run by scripts/setup-provisioning.sh inside the n8n container: writes the
// credentials the provisioning workflows use, for `n8n import:credentials`
// (which encrypts them with n8n's key). The script deletes the file right
// after the import. Values arrive on stdin as KEY=VALUE lines.

const fs = require('fs');
const env = {};
for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
}
const port = Number(env.SMTP_PORT || 587);
const creds = [
  {
    // Authentik sends this header with every change it reports.
    id: 'prov-webhook-secret',
    name: 'Provisioning webhook secret',
    type: 'httpHeaderAuth',
    data: { name: 'X-Provision-Secret', value: env.PROVISION_WEBHOOK_SECRET },
  },
  {
    id: 'prov-smtp',
    name: 'Provisioning email (SMTP)',
    type: 'smtp',
    data: { user: env.SMTP_USER || '', password: env.SMTP_PASSWORD || '', host: env.SMTP_HOST || '', port, secure: port === 465, disableStartTls: false },
  },
  {
    id: 'prov-db-calcom',
    name: 'Booking database (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'calcom', user: 'prov_calcom', password: env.PROVISION_CALCOM_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
  {
    id: 'prov-db-documenso',
    name: 'Sign database (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'documenso', user: 'prov_documenso', password: env.PROVISION_DOCUMENSO_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
  {
    id: 'prov-db-kener',
    name: 'Status page database (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'kener', user: 'prov_kener', password: env.PROVISION_KENER_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
  {
    id: 'prov-db-plane',
    name: 'Projects database (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'plane', user: 'prov_plane', password: env.PROVISION_PLANE_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
  {
    id: 'prov-db-twenty',
    name: 'CRM database (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'twenty', user: 'prov_twenty', password: env.PROVISION_TWENTY_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
  {
    // Only allowed to call oss_end_proxy_sessions() in Authentik's database
    // (scripts/setup-provisioning.sh): ends one person's app-gate sign-ins.
    id: 'prov-db-authentik',
    name: 'Authentik gate sign-ins (provisioning)',
    type: 'postgres',
    data: { host: 'postgres', database: 'authentik', user: 'prov_authentik', password: env.PROVISION_AUTHENTIK_DB_PASSWORD, port: 5432, ssl: 'disable', allowUnauthorizedCerts: false },
  },
];
for (const c of creds) {
  if (c.type === 'httpHeaderAuth' && !c.data.value) throw new Error('PROVISION_WEBHOOK_SECRET is empty in .env');
}
const dir = '/home/node/.n8n/provisioning';
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(dir + '/credentials.json', JSON.stringify(creds), { mode: 0o600 });
console.log('  credentials: webhook secret, SMTP, the Booking, Sign, Projects and CRM databases, and gate sign-ins');
