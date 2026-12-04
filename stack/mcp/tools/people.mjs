// People (Authentik), workspace admins only, read-only, with n8n's
// provisioning token (PROVISION_AK_TOKEN: reads people and groups). No tool
// changes access: that happens on the People page.

import { str, limit } from './util.mjs';

const LABEL = {
  crm: 'CRM', chat: 'Chat', booking: 'Booking', sign: 'Sign', invoice: 'Invoices', pm: 'Projects',
  marketing: 'Email marketing', vault: 'Passwords', notetaker: 'Notetaker', status: 'Status page',
  helpdesk: 'Help desk', assistant: 'Claude assistant',
};

function person(u) {
  const groups = (u.groups_obj || []).map((g) => g.name);
  const apps = {};
  for (const g of groups) {
    const m = /^app-([a-z]+)(-admin)?$/.exec(g);
    if (!m) continue;
    const app = LABEL[m[1]] || m[1];
    apps[app] = (m[2] || apps[app] === 'admin') ? 'admin' : 'member';
  }
  const prov = (u.attributes && u.attributes.provisioning) || {};
  return {
    name: u.name, email: u.email, active: u.is_active,
    workspace_admin: groups.includes('admins') || undefined,
    last_login: u.last_login || undefined,
    apps,
    accounts: Object.fromEntries(Object.entries(prov).filter(([, v]) => v && typeof v === 'object' && v.status).map(([k, v]) => [LABEL[k] || k, v.note ? `${v.status} (${v.note})` : v.status])),
  };
}

async function users(ctx, query) {
  const { body } = await ctx.apps.people.call('GET', '/api/v3/core/users/', {
    query: { search: query || undefined, type: 'internal', include_groups: true, page_size: 100, ordering: 'name' },
  });
  return (body.results || []).map(person);
}

export default [
  {
    name: 'people_list', app: 'people', title: 'List people',
    description: 'People in this workspace with the apps they have. Workspace admins only.',
    input: { properties: { query: str('Name or email to filter by', 100), limit: limit(100) } },
    async run({ query, limit: n = 50 }, ctx) {
      return { people: (await users(ctx, query)).slice(0, n).map(({ accounts, ...p }) => p) };
    },
  },
  {
    name: 'people_get', app: 'people', title: 'One person\'s access',
    description: 'One person\'s apps and the state of their account in each app (from provisioning). Workspace admins only.',
    input: { properties: { email: str('Their work email', 200) }, required: ['email'] },
    async run({ email }, ctx) {
      const p = (await users(ctx, email)).find((x) => String(x.email).toLowerCase() === email.toLowerCase());
      return p || { found: false };
    },
  },
];
