// Help desk (Libredesk). REST API with the API key of Libredesk's built-in
// "System" user, made by scripts/setup-helpdesk.sh (Authorization: token
// key:secret).
//
// People sign in through Authentik (OIDC). Libredesk only lets in an agent
// that already exists, matched by email, so n8n creates each one ahead of
// time with the role "Agent" (member) or "Admin" (admin). No welcome email and
// no password: they never sign in with one.
// Deactivate = enabled false: Libredesk ends their sessions, they can't sign
// in, and their tickets and replies stay. Never DELETE: that is Libredesk's
// soft delete, which also unassigns their open tickets.

const { client } = require('../lib/http.js');

const ADMIN = 'Admin';
const AGENT = 'Agent';

function create(request, settings) {
  const s = settings.libredesk;
  if (!s || !s.token) throw new Error('help desk: no API key yet (run scripts/setup-helpdesk.sh, then scripts/setup-provisioning.sh)');
  const call = client(request, { base: s.url, host: s.host, name: 'help desk', headers: { Authorization: 'token ' + s.token } });
  // "System" is Libredesk's own first admin (the break-glass account and
  // n8n's API key). It never comes from People.
  const protectedEmails = new Set(['system', ...(s.protected || [])].map((x) => String(x).toLowerCase()));
  // The Deal rooms user made by scripts/setup-rooms.sh: never from People.
  const SERVICE_USERS = new Set(['deal-rooms']);
  const isProtected = (email) => {
    const e = String(email).toLowerCase();
    return protectedEmails.has(e) || SERVICE_USERS.has(e.split('@')[0]);
  };

  function toAccount(a) {
    const roles = a.roles || [];
    return {
      id: a.id,
      email: a.email,
      name: [a.first_name, a.last_name].filter(Boolean).join(' '),
      first_name: a.first_name || '',
      last_name: a.last_name || '',
      active: !!a.enabled,
      role: roles.includes(ADMIN) ? 'admin' : 'member',
      roles,
      availability: a.availability_status || 'offline',
      protected: isProtected(a.email),
    };
  }

  function names(person) {
    const parts = String(person.name || '').trim().split(/\s+/).filter(Boolean);
    return { first_name: parts[0] || person.email.split('@')[0], last_name: parts.slice(1).join(' ') };
  }

  // Admin gets "Admin". A member keeps any roles an admin gave them in
  // Libredesk (a custom one, say) unless they were Admin; then just "Agent".
  function rolesFor(person, account) {
    if (person.role === 'admin') return account && account.roles.includes(ADMIN) ? account.roles : [ADMIN];
    const kept = ((account && account.roles) || []).filter((r) => r !== ADMIN);
    return kept.length ? kept : [AGENT];
  }

  // PUT replaces every field, so send the account as it is plus the changes.
  async function update(account, changes) {
    await call('PUT', `/api/v1/agents/${account.id}`, {
      json: {
        first_name: account.first_name || account.email.split('@')[0],
        last_name: account.last_name,
        email: account.email,
        roles: account.roles.length ? account.roles : [AGENT],
        enabled: account.active,
        availability_status: account.availability,
        ...changes,
      },
    });
  }

  return {
    async list() {
      const { body } = await call('GET', '/api/v1/agents');
      const rows = (body && body.data) || [];
      const out = [];
      // The list has no roles: read each agent.
      for (const row of rows) {
        if (row.type && row.type !== 'agent') continue; // AI assistants: skipped
        const { body: one } = await call('GET', `/api/v1/agents/${row.id}`);
        out.push(toAccount((one && one.data) || row));
      }
      return out;
    },

    async ensure(person, account) {
      if (!account) {
        const res = await call('POST', '/api/v1/agents', {
          json: { ...names(person), email: person.email, roles: rolesFor(person, null), enabled: true, send_welcome_email: false },
          ok: [400, 409],
        });
        if (res.status >= 400) {
          // Another sync made it a moment ago (one change in Authentik can
          // start several): find it and carry on.
          const existing = (await this.list()).find((a) => a.email.toLowerCase() === person.email.toLowerCase());
          if (existing) return this.ensure(person, existing);
          throw new Error(`help desk: couldn't create ${person.email}: ${String((res.body && res.body.message) || '').slice(0, 200)}`);
        }
        return { status: 'active', id: res.body.data.id, note: 'signs in with their work account' };
      }
      const changes = {};
      const notes = [];
      if (!account.active) { changes.enabled = true; notes.push('reactivated'); }
      const roles = rolesFor(person, account);
      if (roles.join('|') !== account.roles.join('|')) changes.roles = roles;
      if (account.email.toLowerCase() !== person.email.toLowerCase()) { changes.email = person.email; notes.push('email updated'); }
      if (Object.keys(changes).length) await update(account, changes);
      return { status: 'active', id: account.id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      await update(account, { enabled: false });
      return { status: 'deactivated', id: account.id, note: 'switched off; their tickets and replies are kept' };
    },
  };
}

module.exports = { create };
