// Invoices (Invoice Ninja). API v1, signed in as the company's owner
// account (INVOICENINJA_ADMIN_EMAIL/PASSWORD); user changes also need that
// password in X-API-PASSWORD.
//
// People sign in through Authentik, but Invoice Ninja only lets in people it
// already knows (same email), so n8n creates them first. Deactivate = lock
// (company_user.is_locked): the account, its invoices and history stay.
// Never "detach" or "delete": detach removes the account for good.
// The owner is never touched. Admin = company_user.is_admin.

const { client } = require('../lib/http.js');
const { cache } = require('../lib/cache.js');

const TOKEN_MAX_AGE = 60 * 60 * 1000;
// Non-admins see nothing in Invoice Ninja without permissions. New members
// get these (settings.invoiceninja.memberPermissions overrides); permissions
// an admin later changes in Invoice Ninja are kept.
const MEMBER_PERMISSIONS = 'view_all,create_all,edit_all';

function create(request, settings) {
  const s = settings.invoiceninja;
  const call = client(request, { base: s.url, host: s.host, name: 'invoiceninja', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  const store = cache(settings);
  const memberPermissions = s.memberPermissions || MEMBER_PERMISSIONS;

  async function signIn() {
    const { body } = await call('POST', '/api/v1/login', { json: { email: s.email, password: s.password } });
    const cu = (body.data || []).find((d) => d.is_owner) || (body.data || [])[0];
    if (!cu || !cu.token || !cu.token.token) throw new Error('invoiceninja: sign-in gave no API token');
    store.set('invoiceninja-token', cu.token.token);
    return cu.token.token;
  }

  async function api(method, path, opts = {}) {
    let token = store.get('invoiceninja-token', TOKEN_MAX_AGE) || (await signIn());
    const headers = { 'X-API-TOKEN': token, ...(method === 'GET' ? {} : { 'X-API-PASSWORD': s.password }) };
    let res = await call(method, path, { ...opts, headers, ok: [401, 403] });
    if (res.status === 401 || res.status === 403) {
      store.clear('invoiceninja-token');
      token = await signIn();
      res = await call(method, path, { ...opts, headers: { ...headers, 'X-API-TOKEN': token } });
    }
    return res;
  }

  function toAccount(u) {
    const cu = u.company_user || {};
    return {
      id: u.id,
      email: u.email,
      name: [u.first_name, u.last_name].filter(Boolean).join(' '),
      first_name: u.first_name || '',
      last_name: u.last_name || '',
      active: !cu.is_locked && !u.is_deleted && !u.archived_at,
      role: cu.is_admin ? 'admin' : 'member',
      protected: !!cu.is_owner || (s.protected || []).includes(String(u.email).toLowerCase()),
      archived: !!u.archived_at || !!u.is_deleted,
      permissions: cu.permissions || '',
    };
  }

  function names(person) {
    const parts = String(person.name || '').trim().split(/\s+/).filter(Boolean);
    return { first_name: parts[0] || person.email.split('@')[0], last_name: parts.slice(1).join(' ') };
  }

  async function update(id, fields) {
    const { body } = await api('PUT', `/api/v1/users/${id}`, { query: { include: 'company_user' }, json: fields });
    return body.data;
  }

  return {
    async list() {
      const out = [];
      for (let page = 1; page < 100; page++) {
        const { body } = await api('GET', '/api/v1/users', { query: { per_page: 100, page, include: 'company_user', status: 'active,archived' } });
        out.push(...(body.data || []).map(toAccount));
        const meta = body.meta && body.meta.pagination;
        if (!meta || meta.current_page >= meta.total_pages) break;
      }
      return out;
    },

    async ensure(person, account) {
      const admin = person.role === 'admin';
      if (!account) {
        const res = await api('POST', '/api/v1/users', {
          query: { include: 'company_user' },
          json: { ...names(person), email: person.email, company_user: { is_admin: admin, is_locked: false, permissions: admin ? '' : memberPermissions } },
          ok: [422],
        });
        if (res.status === 422) {
          // Another sync made it a moment ago (one change in Authentik can
          // start several), or it exists archived: find it and carry on.
          const existing = (await this.list()).find((a) => a.email.toLowerCase() === person.email.toLowerCase());
          if (existing) return this.ensure(person, existing);
          throw new Error(`invoiceninja: couldn't create ${person.email}: ${JSON.stringify(res.body && (res.body.errors || res.body.message)).slice(0, 200)}`);
        }
        return { status: 'active', id: res.body.data.id, note: 'signs in with their work account' };
      }
      const notes = [];
      if (account.archived) {
        await api('POST', '/api/v1/users/bulk', { json: { action: 'restore', ids: [account.id] } });
        notes.push('restored');
      }
      const fields = {
        first_name: account.first_name || names(person).first_name,
        last_name: account.last_name || names(person).last_name,
        email: person.email,
        company_user: {
          is_admin: admin,
          is_locked: false,
          // Keep what an admin set in Invoice Ninja unless the role changes.
          permissions: account.role === person.role ? account.permissions : (admin ? '' : memberPermissions),
        },
      };
      if (!account.active && !account.archived) notes.push('unlocked');
      if (account.email && account.email.toLowerCase() !== person.email.toLowerCase()) notes.push('email updated');
      await update(account.id, fields);
      return { status: 'active', id: account.id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      await update(account.id, {
        first_name: account.first_name,
        last_name: account.last_name,
        email: account.email,
        company_user: { is_admin: account.role === 'admin', is_locked: true, permissions: account.permissions || '' },
      });
      return { status: 'deactivated', id: account.id, note: 'locked; invoices and history kept' };
    },
  };
}

module.exports = { create };
