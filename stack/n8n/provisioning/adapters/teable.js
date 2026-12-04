// Tables (Teable). REST API with the service account's API token, made by
// scripts/setup-tables.sh (Authorization: Bearer <token>), on the one space
// TABLES_SPACE_ID. Calls go through Caddy, which passes Bearer API calls to
// Teable.
//
// People sign in through Authentik (OIDC); Teable makes their account at the
// first sign-in. n8n sets their role in the space by email: owner (admin) or
// creator (member; a member an owner set to editor, commenter or viewer
// keeps that role). An invitation adds them straight in, before their first
// sign-in. Deactivate = removed from the space: their account and records
// stay, and their tokens reach nothing. (Teable doesn't share a base
// directly with someone who is already in its space.)

const { client } = require('../lib/http.js');

const SERVICE = 'tables-service@service.invalid';
const LOWER = new Set(['editor', 'commenter', 'viewer']);

function create(request, settings) {
  const s = settings.teable;
  if (!s || !s.token || !s.space) throw new Error('tables: no API token or space yet (run scripts/setup-tables.sh, then scripts/setup-provisioning.sh)');
  const call = client(request, { base: s.url, host: s.host, name: 'tables', headers: { Authorization: 'Bearer ' + s.token } });
  const space = encodeURIComponent(s.space);
  const protectedEmails = new Set([SERVICE, ...(s.protected || [])].map((x) => String(x).toLowerCase()));
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  function toAccount(c) {
    return {
      id: c.userId,
      email: c.email,
      name: c.userName || c.email,
      active: true,
      role: c.role === 'owner' ? 'admin' : 'member',
      access: c.role,
      protected: protectedEmails.has(String(c.email).toLowerCase()),
    };
  }

  function roleFor(person, account) {
    if (person.role === 'admin') return 'owner';
    return account && LOWER.has(account.access) ? account.access : 'creator';
  }

  async function collaborators(path) {
    const out = [];
    for (let skip = 0; ; skip += 500) {
      const { body } = await call('GET', `${path}?take=500&skip=${skip}`);
      const page = (body && body.collaborators) || [];
      out.push(...page);
      if (page.length < 500 || out.length >= ((body && body.total) || 0)) return out;
    }
  }

  async function setRole(id, role) {
    await call('PATCH', `/api/space/${space}/collaborators`, { json: { principalId: id, principalType: 'user', role } });
  }

  return {
    async list() {
      return (await collaborators(`/api/space/${space}/collaborators`))
        .filter((c) => c.type === 'user' && c.email)
        .map(toAccount);
    },

    async ensure(person, account) {
      if (!account) {
        await call('POST', `/api/space/${space}/invitation/email`, { json: { emails: [person.email], role: roleFor(person, null) } });
        const added = (await this.list()).find((a) => same(a.email, person.email));
        return { status: 'active', id: added && added.id, note: 'signs in with their work account' };
      }
      const notes = [];
      const role = roleFor(person, account);
      if (role !== account.access) await setRole(account.id, role);
      if (!same(account.email, person.email)) notes.push(`signs in as ${person.email}; Tables keeps ${account.email}`);
      return { status: 'active', id: account.id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      await call('DELETE', `/api/space/${space}/collaborators?principalId=${encodeURIComponent(account.id)}&principalType=user`);
      return { status: 'deactivated', id: account.id, note: 'removed from the space; their account and records are kept' };
    },
  };
}

module.exports = { create, SERVICE };
