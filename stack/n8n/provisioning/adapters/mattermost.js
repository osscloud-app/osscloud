// Chat (Mattermost Team Edition). REST API v4 as the "provisioner" system
// admin (token from scripts/setup-provisioning.sh).
//
// People sign in to Chat with their workspace sign-in (Authentik), through
// Team Edition's free "GitLab" login and sso-bridge.
// Mattermost keys those accounts on auth_service "gitlab" + auth_data = the
// person's Authentik id, so:
// - a new account is created that way, with no password and no email: the
//   person just opens Chat from the launcher;
// - an existing password account is switched over (PUT /users/{id}/auth;
//   ends its sessions, the next page load signs it in again). Without that,
//   Mattermost refuses the sign-in ("already attached").
// Deactivate = PUT /users/{id}/active false (the account and its messages
// stay; reactivating restores everything). Admin = system_admin.

const { client } = require('../lib/http.js');

// The sign-in service Mattermost calls it (its free "GitLab" login).
const AUTH_SERVICE = 'gitlab';

// Mattermost's own and the stack's service accounts: never managed.
const SYSTEM_USERS = new Set(['provisioner', 'system-bot', 'calls', 'feedbackbot', 'playbooks', 'boards', 'surveybot', 'appsbot']);

function create(request, settings) {
  const s = settings.mattermost;
  const call = client(request, { base: s.url, host: s.host, name: 'mattermost', headers: { Authorization: 'Bearer ' + s.token } });
  let teamId = null;

  async function team() {
    if (teamId) return teamId;
    const { body } = await call('GET', `/api/v4/teams/name/${encodeURIComponent(s.team)}`);
    teamId = body.id;
    return teamId;
  }

  function toAccount(u) {
    const roles = String(u.roles || '').split(' ');
    return {
      id: u.id,
      email: u.email,
      username: u.username,
      name: [u.first_name, u.last_name].filter(Boolean).join(' '),
      active: !u.delete_at,
      role: roles.includes('system_admin') ? 'admin' : 'member',
      // Which Authentik person this account signs in as (null: not linked).
      signInId: u.auth_service === AUTH_SERVICE && u.auth_data ? String(u.auth_data) : null,
      protected: !!u.is_bot || SYSTEM_USERS.has(u.username) || (s.protected || []).includes(u.username),
    };
  }

  // Mattermost usernames: 3-22 characters, lowercase letters, digits, . - _
  function usernameFor(person, attempt) {
    let base = String(person.username || person.email).split('@')[0].toLowerCase().replace(/[^a-z0-9._-]+/g, '.');
    base = base.replace(/^[^a-z]+/, '').replace(/[._-]+$/, '') || 'user';
    const suffix = attempt ? String(attempt + 1) : '';
    return (base.slice(0, 22 - suffix.length) + suffix).padEnd(3, '0');
  }

  function names(person) {
    const parts = String(person.name || '').trim().split(/\s+/);
    return { first_name: parts[0] || '', last_name: parts.slice(1).join(' ') };
  }

  async function addToTeam(userId) {
    const tid = await team();
    await call('POST', `/api/v4/teams/${tid}/members`, { json: { team_id: tid, user_id: userId } });
  }

  // Adds the account to the team's Celebrations channel, when it has one.
  async function joinCelebrations(userId) {
    const tid = await team();
    const res = await call('GET', `/api/v4/teams/${tid}/channels/name/celebrations`, { ok: [403, 404] });
    if (res.status !== 200 || !res.body || !res.body.id) return;
    await call('POST', `/api/v4/channels/${res.body.id}/members`, { json: { user_id: userId } });
  }

  // Link the account to the person's Authentik id.
  async function linkSignIn(userId, person) {
    const res = await call('PUT', `/api/v4/users/${userId}/auth`, {
      json: { auth_service: AUTH_SERVICE, auth_data: String(person.pk) },
      ok: [400],
    });
    if (res.status === 400) {
      throw new Error(`mattermost: can't link ${person.email} to their sign-in: ${res.body && res.body.message} (another Chat account may already be linked to them)`);
    }
  }

  async function setRole(userId, role) {
    const roles = role === 'admin' ? 'system_user system_admin' : 'system_user';
    await call('PUT', `/api/v4/users/${userId}/roles`, { json: { roles } });
  }

  return {
    async list() {
      const out = [];
      for (let page = 0; page < 100; page++) {
        const { body } = await call('GET', '/api/v4/users', { query: { per_page: 200, page } });
        out.push(...body.map(toAccount));
        if (body.length < 200) break;
      }
      return out;
    },

    async ensure(person, account) {
      const notes = [];
      let id = account && account.id;
      let linked = !!account && account.signInId === String(person.pk);
      if (!id) {
        let created = null;
        for (let attempt = 0; attempt < 5 && !created; attempt++) {
          // No password: they sign in with their workspace sign-in.
          const res = await call('POST', '/api/v4/users', {
            json: {
              email: person.email, username: usernameFor(person, attempt), ...names(person),
              auth_service: AUTH_SERVICE, auth_data: String(person.pk),
            },
            ok: [400],
          });
          if (res.status === 201 || res.status === 200) created = res.body;
          else if (/username/i.test(res.body && res.body.id)) continue; // taken: try name2, name3...
          else if (/email_exists/i.test(res.body && res.body.id)) {
            // Created meanwhile (two syncs at once): use that account.
            const { body } = await call('GET', `/api/v4/users/email/${encodeURIComponent(person.email)}`);
            created = body;
          } else if (/auth_data|authdata/i.test(res.body && res.body.id)) {
            throw new Error(`mattermost: another Chat account is already linked to ${person.email}'s sign-in`);
          } else throw new Error(`mattermost: create ${person.email}: ${res.body && res.body.message}`);
        }
        if (!created) throw new Error(`mattermost: no free username for ${person.email}`);
        id = created.id;
        linked = created.auth_service === AUTH_SERVICE && String(created.auth_data) === String(person.pk);
        notes.push('created; opens from the launcher');
      } else if (!account.active) {
        await call('PUT', `/api/v4/users/${id}/active`, { json: { active: true } });
        notes.push('reactivated');
      }
      if (account && account.email && account.email.toLowerCase() !== person.email.toLowerCase()) {
        await call('PUT', `/api/v4/users/${id}/patch`, { json: { email: person.email } });
        notes.push('email updated');
      }
      if (!linked) {
        await linkSignIn(id, person);
        if (account) notes.push('switched to the workspace sign-in');
      }
      await addToTeam(id); // idempotent
      if (!account) await joinCelebrations(id);
      if (!account || account.role !== person.role) await setRole(id, person.role);
      return { status: 'active', id, note: notes.join('; ') || undefined };
    },

    async deactivate(account) {
      await call('PUT', `/api/v4/users/${account.id}/active`, { json: { active: false } });
      return { status: 'deactivated', id: account.id };
    },
  };
}

module.exports = { create };
