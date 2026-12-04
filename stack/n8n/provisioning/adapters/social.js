// Social's chat channels, ~social and Social approvals, follow who has
// Social in People: ensure adds the person's Chat account to both, deactivate
// takes it out of both. Accounts are the Chat users in either channel; the
// channels' bot and the stack's service accounts are left alone. Someone
// without a Chat account yet is pending until Chat makes one. Nothing is
// deleted: a person taken out keeps their Chat account and messages.

const { client } = require('../lib/http.js');

const CHANNELS = ['social', 'social-approvals'];
const SYSTEM_USERS = new Set(['provisioner', 'system-bot', 'calls', 'feedbackbot', 'playbooks', 'boards', 'surveybot', 'appsbot']);

function create(request, settings) {
  const s = settings.mattermost;
  const call = client(request, { base: s.url, host: s.host, name: 'chat', headers: { Authorization: 'Bearer ' + s.token } });
  let found = null;

  // The channels that exist in the team: [{ name, id }].
  async function channels() {
    if (found) return found;
    const team = (await call('GET', `/api/v4/teams/name/${encodeURIComponent(s.team)}`)).body;
    found = [];
    for (const name of CHANNELS) {
      const r = await call('GET', `/api/v4/teams/${team.id}/channels/name/${name}`, { ok: [404] });
      if (r.status === 200 && r.body && r.body.id) found.push({ name, id: r.body.id });
    }
    return found;
  }

  async function members(channelId) {
    const out = [];
    for (let page = 0; page < 20; page++) {
      const r = await call('GET', `/api/v4/channels/${channelId}/members`, { query: { page, per_page: 200 } });
      const list = Array.isArray(r.body) ? r.body : [];
      out.push(...list.map((m) => m.user_id));
      if (list.length < 200) break;
    }
    return out;
  }

  async function list() {
    const chans = await channels();
    if (!chans.length) return [];
    const where = new Map();
    for (const c of chans) for (const id of await members(c.id)) where.set(id, [...(where.get(id) || []), c.name]);
    if (!where.size) return [];
    const users = (await call('POST', '/api/v4/users/ids', { json: [...where.keys()] })).body || [];
    return users.map((u) => {
      const inThem = where.get(u.id) || [];
      return {
        id: u.id,
        email: u.email,
        username: u.username,
        name: [u.first_name, u.last_name].filter(Boolean).join(' '),
        active: !u.delete_at,
        // In only some of the channels: added to the rest.
        needs: chans.every((c) => inThem.includes(c.name)) ? [] : ['channels'],
        protected: !!u.is_bot || SYSTEM_USERS.has(u.username) || (s.protected || []).includes(u.username),
      };
    });
  }

  async function ensure(person, account) {
    const chans = await channels();
    if (!chans.length) return { status: 'manual', note: 'No Social channels in Chat yet: run scripts/setup-social.sh' };
    let id = account && account.id;
    if (!id) {
      const r = await call('GET', `/api/v4/users/email/${encodeURIComponent(person.email)}`, { ok: [404] });
      id = r.status === 200 && r.body && !r.body.delete_at ? r.body.id : null;
    }
    if (!id) return { status: 'pending', note: 'Added to the Social channels once they have a Chat account' };
    for (const c of chans) {
      const r = await call('POST', `/api/v4/channels/${c.id}/members`, { json: { user_id: id }, ok: [403, 404] });
      if (r.status >= 300) return { status: 'error', id, note: `couldn't add them to ${c.name === 'social' ? '~social' : 'Social approvals'} (${r.status})` };
    }
    return { status: 'active', id, note: 'In ~social and Social approvals' };
  }

  async function deactivate(account) {
    const chans = await channels();
    for (const c of chans) {
      const r = await call('DELETE', `/api/v4/channels/${c.id}/members/${account.id}`, { ok: [400, 403, 404] });
      if (r.status >= 300 && r.status !== 404) return { status: 'error', note: `couldn't take them out of ${c.name === 'social' ? '~social' : 'Social approvals'} (${r.status})` };
    }
    return { status: 'deactivated', note: 'Taken out of ~social and Social approvals' };
  }

  return { list, ensure, deactivate };
}

module.exports = { create, CHANNELS };
