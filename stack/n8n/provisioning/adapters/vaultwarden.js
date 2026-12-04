// Passwords (Vaultwarden). Its admin API, signed in with the plaintext
// VAULTWARDEN_ADMIN_TOKEN (the container only knows its hash). /admin is
// tailnet-only at Caddy; n8n calls the container directly.
//
// New person: an invitation (Vaultwarden emails it when mail is set up).
// SSO sign-ups are off (stack/vaultwarden.yaml), so only invited people get
// a vault; their first sign-in through Authentik takes up the invitation and
// they set their own master password, which Authentik never sees.
// Deactivate = disable: logs them out everywhere, keeps the vault.
// Vaultwarden has no admin role of its own here: everyone is a member.

const { client } = require('../lib/http.js');
const { cache } = require('../lib/cache.js');

// Vaultwarden allows few admin sign-ins (3 per 5 minutes by default) and a
// session lasts 20 minutes, so the session is reused across n8n executions.
const SESSION_MAX_AGE = 15 * 60 * 1000;

function create(request, settings) {
  const s = settings.vaultwarden;
  const call = client(request, { base: s.url, host: s.host, name: 'vaultwarden' });
  const store = cache(settings);

  async function signIn() {
    const res = await call('POST', '/admin', { form: { token: s.adminToken }, redirect: false, ok: [302, 303] });
    const set = [].concat(res.headers['set-cookie'] || []);
    const m = set.map((c) => /VW_ADMIN=([^;]+)/.exec(c)).find(Boolean);
    if (!m) throw new Error('vaultwarden: admin sign-in failed (check VAULTWARDEN_ADMIN_TOKEN)');
    const cookie = 'VW_ADMIN=' + m[1];
    store.set('vaultwarden-admin', cookie);
    return cookie;
  }

  async function admin(method, path, opts = {}) {
    let cookie = store.get('vaultwarden-admin', SESSION_MAX_AGE) || (await signIn());
    const okList = opts.ok === 'any' ? 'any' : [...(opts.ok || []), 401, 403];
    const send = (c) => call(method, path, { ...opts, ok: okList, headers: { ...(opts.headers || {}), Cookie: c } });
    let res = await send(cookie);
    if (res.status === 401 || res.status === 403) {
      // Session expired early (Vaultwarden restarted): sign in once more.
      store.clear('vaultwarden-admin');
      cookie = await signIn();
      res = await send(cookie);
      if (res.status === 401 || res.status === 403) throw new Error(`vaultwarden: ${method} ${path} -> ${res.status}`);
    }
    if (opts.ok !== 'any' && res.status >= 300 && !(opts.ok || []).includes(res.status)) {
      throw new Error(`vaultwarden: ${method} ${path} -> ${res.status}`);
    }
    return res;
  }

  function toAccount(u) {
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      // _status: 0 enabled, 1 invited (no vault yet), 2 disabled
      active: u.userEnabled !== false && u._status !== 2,
      pending: u._status === 1,
      role: null,
    };
  }

  return {
    async list() {
      const { body } = await admin('GET', '/admin/users');
      return body.map(toAccount);
    },

    async ensure(person, account) {
      if (!account) {
        const res = await admin('POST', '/admin/invite', { json: { email: person.email }, ok: [409] });
        if (res.status === 409) {
          const { body } = await admin('GET', `/admin/users/by-mail/${encodeURIComponent(person.email)}`);
          return { status: body._status === 1 ? 'invited' : 'active', id: body.id };
        }
        return { status: 'invited', id: res.body && res.body.id, note: 'sign in to Passwords with your work account to set up your vault' };
      }
      const notes = [];
      if (!account.active) {
        await admin('POST', `/admin/users/${account.id}/enable`, { json: {} });
        notes.push('reactivated');
      }
      if (account.email && account.email.toLowerCase() !== person.email.toLowerCase()) {
        // Vaultwarden's admin API can't change an email; the person can, in
        // their account settings. Their sign-in still matches by SSO identity.
        notes.push(`email in Passwords is still ${account.email}`);
      }
      if (account.pending) {
        // Still an open invitation: send it again only when asked to
        // reactivate, otherwise just report it.
        if (!account.active) await admin('POST', `/admin/users/${account.id}/invite/resend`, { json: {}, ok: 'any' });
        return { status: 'invited', id: account.id, note: notes.join('; ') || undefined };
      }
      return { status: 'active', id: account.id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      // Its admin routes only match JSON requests (404 otherwise).
      await admin('POST', `/admin/users/${account.id}/disable`, { json: {} });
      return { status: 'deactivated', id: account.id };
    },
  };
}

module.exports = { create };
