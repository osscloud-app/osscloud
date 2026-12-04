// Authentik, the source of truth: who exists, who is active, which app groups
// they're in. Read with svc-provisioning's token; the only write is sync
// status into each user's attributes.provisioning (shown on the People page).

const { client } = require('./http.js');

function authentik(request, settings) {
  const a = settings.authentik;
  const call = client(request, {
    base: a.url,
    host: a.host,
    name: 'authentik',
    headers: { Authorization: 'Bearer ' + a.token },
  });

  async function all(path, params) {
    const out = [];
    let page = 1;
    for (;;) {
      const { body } = await call('GET', path, { query: { ...params, page, page_size: 100 } });
      out.push(...(body.results || []));
      if (!body.pagination || !body.pagination.next) break;
      page = body.pagination.next;
      if (page > 200) throw new Error('authentik: too many pages');
    }
    return out;
  }

  return {
    // Groups whose attributes carry a `provision` entry: the app registry.
    async appGroups() {
      const groups = await all('/api/v3/core/groups/', { include_users: false, search: 'app-' });
      return groups.filter((g) => g.name.startsWith('app-') && g.attributes && g.attributes.provision);
    },
    // Every user (active or not) with their group names.
    async users() {
      const users = await all('/api/v3/core/users/', { include_groups: true });
      return users.map((u) => ({
        pk: u.pk,
        uuid: u.uuid,
        username: u.username,
        name: u.name || '',
        email: (u.email || '').trim(),
        is_active: !!u.is_active,
        type: u.type,
        is_superuser: !!u.is_superuser,
        attributes: u.attributes || {},
        groups: (u.groups_obj || []).map((g) => g.name),
      }));
    },
    async user(pk) {
      const { body: u } = await call('GET', `/api/v3/core/users/${encodeURIComponent(pk)}/`, { query: { include_groups: true } });
      return u;
    },
    // Replace attributes.provisioning (and any `extra` attributes, e.g.
    // provisioning_access), keeping every other attribute.
    async setProvisioning(user, provisioning, extra = {}) {
      const attributes = { ...(user.attributes || {}), provisioning, ...extra };
      await call('PATCH', `/api/v3/core/users/${user.pk}/`, { json: { attributes } });
    },
  };
}

module.exports = { authentik };
