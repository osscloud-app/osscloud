// Email marketing (Mautic). REST API with basic auth as mautic-api, a local
// Mautic user that scripts/setup-provisioning.sh creates (never an Authentik
// user).
//
// People sign in with SAML through Authentik; Mautic matches them by
// username, so n8n creates each account ahead of time with the Authentik
// username and the right role ("Member", made by the setup script, or
// "Administrator"). The random password is never used.
// Deactivate = unpublish (isPublished false): they can't sign in, and their
// campaigns, emails and history stay.

const { client } = require('../lib/http.js');

function create(request, settings) {
  const s = settings.mautic;
  const auth = 'Basic ' + base64(`${s.user}:${s.password}`);
  const call = client(request, { base: s.url, host: s.host, name: 'mautic', headers: { Authorization: auth } });
  const protectedNames = new Set(['admin', s.user, ...(s.protected || [])].map((x) => String(x).toLowerCase()));

  function toAccount(u) {
    const role = u.role || {};
    return {
      id: u.id,
      email: u.email,
      username: u.username,
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      first_name: u.firstName,
      last_name: u.lastName,
      active: !!u.isPublished,
      // Any non-admin role (Member, or one an admin made in Mautic) counts as
      // member, so a custom role is only replaced when someone becomes admin.
      role: role.id === s.adminRole || role.isAdmin ? 'admin' : 'member',
      roleId: role.id,
      protected: protectedNames.has(String(u.username).toLowerCase()) || protectedNames.has(String(u.email).toLowerCase()),
    };
  }

  function names(person) {
    const parts = String(person.name || '').trim().split(/\s+/).filter(Boolean);
    return { firstName: parts[0] || person.username || person.email.split('@')[0], lastName: parts.slice(1).join(' ') || '-' };
  }

  const roleId = (person) => (person.role === 'admin' ? s.adminRole : s.memberRole);

  return {
    async list() {
      const out = [];
      for (let start = 0; start < 100000; start += 100) {
        const { body } = await call('GET', '/api/users', { query: { limit: 100, start } });
        const users = Object.values(body.users || {});
        out.push(...users.map(toAccount));
        if (users.length < 100) break;
      }
      return out;
    },

    async ensure(person, account) {
      if (!account) {
        const password = require('crypto').randomBytes(24).toString('hex') + 'aA1!';
        const res = await call('POST', '/api/users/new', {
          json: {
            username: person.username || person.email,
            email: person.email,
            ...names(person),
            plainPassword: { password, confirm: password },
            role: roleId(person),
            isPublished: true,
            timezone: s.timezone || 'UTC',
            locale: 'en_US',
          },
          ok: [400, 422],
        });
        if (res.status >= 400) {
          // Another sync made it a moment ago (one change in Authentik can
          // start several): find it and carry on.
          const existing = (await this.list()).find((a) => a.email.toLowerCase() === person.email.toLowerCase() ||
            String(a.username).toLowerCase() === String(person.username || person.email).toLowerCase());
          if (existing) return this.ensure(person, existing);
          throw new Error(`mautic: couldn't create ${person.email}: ${JSON.stringify((res.body && res.body.errors) || res.body).slice(0, 250)}`);
        }
        return { status: 'active', id: res.body.user.id, note: 'signs in with their work account' };
      }
      const patch = {};
      const notes = [];
      if (!account.active) { patch.isPublished = true; notes.push('reactivated'); }
      if (account.role !== person.role) patch.role = roleId(person);
      if (account.email && account.email.toLowerCase() !== person.email.toLowerCase()) { patch.email = person.email; notes.push('email updated'); }
      if (Object.keys(patch).length) await call('PATCH', `/api/users/${account.id}/edit`, { json: patch });
      return { status: 'active', id: account.id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      await call('PATCH', `/api/users/${account.id}/edit`, { json: { isPublished: false } });
      return { status: 'deactivated', id: account.id, note: 'unpublished; their work is kept' };
    },
  };
}

// No Buffer inside n8n's sandbox: a small base64 for the basic-auth header.
function base64(str) {
  const bytes = unescape(encodeURIComponent(str));
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes.charCodeAt(i), b = bytes.charCodeAt(i + 1), c = bytes.charCodeAt(i + 2);
    const n = (a << 16) | ((b || 0) << 8) | (c || 0);
    out += chars[(n >> 18) & 63] + chars[(n >> 12) & 63] + (isNaN(b) ? '=' : chars[(n >> 6) & 63]) + (isNaN(c) ? '=' : chars[n & 63]);
  }
  return out;
}

module.exports = { create, base64 };
