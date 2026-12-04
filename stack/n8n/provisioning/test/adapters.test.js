// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const calcom = require('../adapters/calcom.js');
const documenso = require('../adapters/documenso.js');
const kener = require('../adapters/kener.js');
const R = require('../lib/reconcile.js');
const plane = require('../adapters/plane.js');
const twenty = require('../adapters/twenty.js');
const { base64 } = require('../adapters/mautic.js');
const mattermost = require('../adapters/mattermost.js');

const settings = { workspaceName: 'Acme', calcom: { host: 'book.example.com' }, plane: { host: 'pm.example.com', workspace: '' }, twenty: { host: 'crm.example.com' } };
const person = (extra = {}) => ({ pk: 1, email: 'jo@example.com', name: 'Jo Tester', role: 'member', ...extra });

test('booking: emails the sign-up link once, then waits', () => {
  const first = calcom.prepare({ op: 'ensure', person: person(), reasons: ['create'] }, settings);
  assert.equal(first.sql, undefined);
  assert.equal(first.result.status, 'invited');
  assert.match(first.result.mail.text, /https:\/\/book\.example\.com\/signup\?email=jo%40example\.com/);
  assert.match(first.result.mail.text, /https:\/\/book\.example\.com\/apps\/google-calendar\n/);
  const again = calcom.prepare({ op: 'ensure', person: person({ prevStatus: 'invited', prevAt: '2026-11-18T00:00:00Z' }), reasons: ['create'] }, settings);
  assert.equal(again.result.mail, undefined);
  assert.match(again.result.note, /2026-11-18/);
});

test('booking: lock, unlock with role; dry run touches nothing', () => {
  const off = calcom.prepare({ op: 'deactivate', account: { id: 7 } }, settings);
  assert.match(off.sql, /SET locked = true/);
  assert.doesNotMatch(off.sql, /DELETE/i);
  assert.deepEqual(off.params, [7]);
  const on = calcom.prepare({ op: 'ensure', person: person({ role: 'admin' }), account: { id: 7, active: false } }, settings);
  assert.deepEqual(on.params, [7, 'ADMIN']);
  const member = calcom.prepare({ op: 'ensure', person: person(), account: { id: 8, active: true } }, settings);
  assert.deepEqual(member.params, [8, 'USER']);
  assert.doesNotMatch(member.sql, /DELETE/i);
  assert.equal(calcom.prepare({ op: 'deactivate', dryRun: true, account: { id: 7 } }, settings).result.status, 'would-deactivate');
  const listed = calcom.finish({ op: 'list' }, [{ id: 7, email: 'a@x', locked: true, role: 'ADMIN' }], settings);
  assert.deepEqual(listed.accounts[0], { id: 7, email: 'a@x', username: undefined, name: undefined, active: false, role: 'admin', protected: false });
  const address = calcom.finish({ op: 'list' }, [{ id: 9, email: 'acme@page-address.invalid', username: 'acme', locked: false, role: 'USER' }], settings);
  assert.equal(address.accounts[0].protected, true);
  assert.equal(calcom.finish(on, [{ id: 7 }], settings).note, 'unlocked');
  assert.equal(calcom.finish(member, [{ id: 8 }], settings).note, undefined);
});

test('booking: no teams (cal.diy has none); old memberships are left alone', () => {
  const sql = ['list', 'deactivate', 'ensure'].map((op) => calcom.prepare({ op, person: person(), account: { id: 7, active: true } }, settings).sql).join('\n');
  assert.doesNotMatch(sql, /Membership|Team/);
  const listed = calcom.finish({ op: 'list' }, [{ id: 7, email: 'a@x', locked: false, role: 'USER' }], settings);
  assert.equal(listed.accounts[0].needs, undefined);
});

test('sign: nothing to create; disable also ends sessions; system accounts protected', () => {
  assert.equal(documenso.prepare({ op: 'ensure', person: person(), reasons: ['create'] }).result.status, 'pending');
  assert.match(documenso.prepare({ op: 'deactivate', account: { id: 3 } }).sql, /DELETE FROM "Session"/);
  const listed = documenso.finish({ op: 'list' }, [{ id: 1, email: 'serviceaccount@sign.x', disabled: false }, { id: 3, email: 'jo@example.com', disabled: true }], settings);
  assert.deepEqual(listed.accounts.map((a) => [a.id, a.active, a.protected]), [[1, true, true], [3, false, false]]);
});

test('sign: no organisation set: SQL and results as before', () => {
  assert.doesNotMatch(documenso.prepare({ op: 'list' }, settings).sql, /Organisation/);
  assert.doesNotMatch(documenso.prepare({ op: 'deactivate', account: { id: 3 } }, settings).sql, /Organisation/);
  assert.equal(documenso.prepare({ op: 'ensure', person: person(), account: { id: 3, active: true } }, settings).result.status, 'active');
  const listed = documenso.finish({ op: 'list' }, [{ id: 3, email: 'jo@example.com', disabled: false, in_org: false }], settings);
  assert.equal(listed.accounts[0].needs, undefined);
});

test('sign: organisation by name or url; people not in it need adding', () => {
  const s = { ...settings, documenso: { organisation: ' Acme Corp ' } };
  const list = documenso.prepare({ op: 'list' }, s);
  assert.deepEqual(list.params, ['Acme Corp']);
  assert.match(list.sql, /url = \$1 OR \(lower\(name\) = lower\(\$1\)/);
  assert.match(list.sql, /type = 'ORGANISATION'/);
  const listed = documenso.finish(list, [
    { id: 1, email: 'serviceaccount@sign.x', disabled: false, in_org: false },
    { id: 3, email: 'jo@example.com', disabled: false, in_org: true },
    { id: 4, email: 'ann@example.com', disabled: false, in_org: false },
  ], s);
  assert.deepEqual(listed.accounts.map((a) => [a.id, a.needs]), [[1, ['organisation']], [3, undefined], [4, ['organisation']]]);
  // The sync asks for an ensure only for the one not in it (the service account is protected).
  const d = R.diff({ app: 'sign' }, [person({ pk: 3, email: 'jo@example.com' }), person({ pk: 4, email: 'ann@example.com' })], listed.accounts);
  assert.deepEqual(d.actions.map((a) => [a.op, a.account.id, a.reasons]), [['ensure', 4, ['organisation']]]);
});

test('sign: ensure adds a member in the MEMBER group once; dry run touches nothing', () => {
  const s = { ...settings, documenso: { organisation: 'acme' } };
  const p = documenso.prepare({ op: 'ensure', reasons: ['organisation'], person: person(), account: { id: 4, active: true } }, s);
  assert.deepEqual(p.params, [4, 'acme']);
  assert.match(p.sql, /INSERT INTO "OrganisationMember" \(id, "createdAt", "updatedAt", "userId", "organisationId"\)/);
  assert.match(p.sql, /ON CONFLICT \("userId", "organisationId"\) DO NOTHING/);
  assert.match(p.sql, /INSERT INTO "OrganisationGroupMember" .* FROM g, m\) /);
  assert.match(p.sql, /type = 'INTERNAL_ORGANISATION' AND "organisationRole" = 'MEMBER'/);
  assert.match(p.sql, /'member_' \|\| .*'group_member_' \|\| /);
  assert.doesNotMatch(p.sql, /UPDATE "User"/);
  assert.equal(documenso.finish(p, [{ id: 4, orgs: '1', groups: '1', added: '1' }], s).note, 'added to "acme"');
  const again = documenso.finish(p, [{ id: 4, orgs: '1', groups: '1', added: '0' }], s);
  assert.equal(again.status, 'active');
  assert.equal(again.note, undefined);
  const back = documenso.prepare({ op: 'ensure', reasons: ['reactivate'], person: person(), account: { id: 4, active: false } }, s);
  assert.match(back.sql, /UPDATE "User" SET disabled = false WHERE id = \$1/);
  assert.equal(documenso.finish(back, [{ id: 4, orgs: '1', groups: '1', added: '1' }], s).note, 'enabled again; added to "acme"');
  const dry = documenso.prepare({ op: 'ensure', reasons: ['organisation'], person: person(), account: { id: 4, active: true }, dryRun: true }, s);
  assert.equal(dry.sql, undefined);
  assert.equal(dry.result.status, 'would-update');
  assert.equal(documenso.prepare({ op: 'ensure', reasons: ['create'], person: person() }, s).result.status, 'pending');
});

test('sign: an organisation that is missing or named twice is an error, not a guess', () => {
  const s = { ...settings, documenso: { organisation: 'Acme' } };
  const p = documenso.prepare({ op: 'ensure', reasons: ['organisation'], person: person(), account: { id: 4, active: true } }, s);
  assert.match(p.sql, /WHERE \(SELECT count\(\*\) FROM o\) = 1 AND/);
  const none = documenso.finish(p, [{ id: 4, orgs: '0', groups: '0', added: '0' }], s);
  assert.equal(none.status, 'error');
  assert.match(none.note, /no Sign organisation named "Acme" \(DOCUMENSO_ORGANISATION\)/);
  assert.match(documenso.finish(p, [{ id: 4, orgs: '2', groups: '0', added: '0' }], s).note, /2 Sign organisations .* url slug/);
  assert.match(documenso.finish(p, [{ id: 4, orgs: '1', groups: '0', added: '0' }], s).note, /has no member group/);
});

test('sign: deactivate disables, ends sessions and leaves the organisation, never as its owner', () => {
  const s = { ...settings, documenso: { organisation: 'acme' } };
  const p = documenso.prepare({ op: 'deactivate', account: { id: 4, active: true } }, s);
  assert.deepEqual(p.params, [4, 'acme']);
  assert.match(p.sql, /UPDATE "User" SET disabled = true WHERE id = \$1/);
  assert.match(p.sql, /DELETE FROM "Session" WHERE "userId" = \$1/);
  assert.match(p.sql, /DELETE FROM "OrganisationMember" WHERE "userId" = \$1 AND .* "ownerUserId" <> \$1/);
  assert.doesNotMatch(p.sql, /Envelope|Document/);
  assert.equal(documenso.finish(p, [{ id: 4, orgs: '1', removed: '1', owner: false }], s).note, 'disabled and signed out; removed from "acme"; documents kept');
  assert.equal(documenso.finish(p, [{ id: 4, orgs: '1', removed: '0', owner: false }], s).note, 'disabled and signed out; not in "acme"; documents kept');
  assert.equal(documenso.finish(p, [{ id: 4, orgs: '1', removed: '0', owner: true }], s).note, 'disabled and signed out; still in "acme" (they own it); documents kept');
  const missing = documenso.finish(p, [{ id: 4, orgs: '0', removed: '0', owner: false }], s);
  assert.equal(missing.status, 'deactivated');
  assert.match(missing.note, /not removed from an organisation: no Sign organisation named "acme"/);
});

test('sign: notes name the organisation, not the url slug in the setting', () => {
  const s = { ...settings, documenso: { organisation: 'org_acmeslug' } };
  const add = documenso.prepare({ op: 'ensure', reasons: ['organisation'], person: person(), account: { id: 4, active: true } }, s);
  assert.match(add.sql, /\(SELECT min\(name\) FROM o\) AS org_name/);
  assert.equal(documenso.finish(add, [{ id: 4, orgs: '1', org_name: 'Acme Corp', groups: '1', added: '1' }], s).note, 'added to "Acme Corp"');
  const off = documenso.prepare({ op: 'deactivate', account: { id: 4, active: true } }, s);
  assert.match(off.sql, /AS org_name/);
  assert.equal(documenso.finish(off, [{ id: 4, orgs: '1', org_name: 'Acme Corp', removed: '1', owner: false }], s).note, 'disabled and signed out; removed from "Acme Corp"; documents kept');
  // Not found: the note repeats the setting.
  assert.match(documenso.finish(add, [{ id: 4, orgs: '0', org_name: null, groups: '0', added: '0' }], s).note, /no Sign organisation named "org_acmeslug"/);
});

test('status page: nothing to create; roles follow People; local and workspace-admin accounts left alone', () => {
  assert.equal(kener.prepare({ op: 'ensure', person: person(), reasons: ['create'] }).result.status, 'pending');
  const list = kener.prepare({ op: 'list', admins: ['Boss@Example.com'] });
  const listed = kener.finish(list, [
    { id: 1, email: 'status-admin@ws.example', is_active: 1, auth_provider: 'local', roles: 'admin' },
    { id: 2, email: 'boss@example.com', is_active: 1, auth_provider: 'oidc', roles: 'admin' },
    { id: 3, email: 'jo@example.com', is_active: 1, auth_provider: 'oidc', roles: 'status_editor' },
    { id: 4, email: 'ann@example.com', is_active: 0, auth_provider: 'oidc', roles: '' },
  ], {});
  assert.deepEqual(listed.accounts.map((a) => [a.id, a.active, a.role, a.protected]),
    [[1, true, 'admin', true], [2, true, 'admin', true], [3, true, 'member', false], [4, false, 'none', false]]);
  // Made admin in People: the sync asks for a role change, and the SQL swaps the role.
  const d = R.diff({ app: 'status' }, [person({ role: 'admin' })], listed.accounts);
  assert.deepEqual(d.actions.map((a) => [a.op, a.reasons]), [['ensure', ['role']]]);
  const up = kener.prepare({ op: 'ensure', person: person({ role: 'admin' }), account: { id: 3 }, reasons: ['role'] });
  assert.deepEqual(up.params, [3, 'admin']);
  assert.match(up.sql, /DELETE FROM users_roles .* roles_id IN \('admin', 'status_editor'\) AND roles_id <> \$2/);
  assert.equal(kener.finish(up, [{ id: 3 }], {}).note, 'role in Kener: Administrator');
  // Taken off in People: switched off (the workspace admin and the local admin are not).
  const gone = R.diff({ app: 'status' }, [], listed.accounts);
  assert.deepEqual(gone.actions.map((a) => [a.op, a.account.id]), [['deactivate', 3]]);
  assert.match(kener.prepare({ op: 'deactivate', account: { id: 3 } }).sql, /SET is_active = 0/);
});

test('projects: accepted invitation for new people; members and open invitations listed', () => {
  const inv = plane.prepare({ op: 'ensure', person: person({ role: 'admin' }), reasons: ['create'] }, settings);
  assert.match(inv.sql, /INSERT INTO workspace_member_invites/);
  assert.deepEqual(inv.params, ['', 'jo@example.com', 20]);
  const done = plane.finish(inv, [{ id: 'i1', slug: 'acme' }], settings);
  assert.equal(done.status, 'invited');
  assert.match(done.mail.text, /https:\/\/pm\.example\.com\//);
  const listed = plane.finish({ op: 'list' }, [
    { kind: 'workspace', id: 'w', email: 'acme' },
    { kind: 'member', id: 'm1', email: 'a@x', role: 20, active: false },
    { kind: 'invite', id: 'i1', email: 'b@x', role: 15, active: true },
  ], settings);
  assert.deepEqual(listed.accounts.map((a) => [a.id, a.active, a.pending, a.role]), [['m1', false, false, 'admin'], ['i1', true, true, 'member']]);
  assert.equal(plane.finish({ op: 'list' }, [], settings).status, 'error'); // no workspace yet
  assert.match(plane.prepare({ op: 'deactivate', account: { id: 'i1', pending: true } }, settings).sql, /workspace_member_invites SET deleted_at/);
});

test('crm: real Twenty invitations; withdrawn before joining, blocked after', () => {
  const rows = [
    { kind: 'workspace', id: 'w', email: 'HASH' },
    { kind: 'member', id: 'uw1', email: 'a@x', name: 'A', role: 'Admin' },
    { kind: 'invite', id: 'i1', email: 'b@x', role: 'Member' },
  ];
  const listed = twenty.finish({ op: 'list' }, rows, settings);
  assert.deepEqual(listed.accounts.map((a) => [a.id, a.pending, a.role, a.canDeactivate]), [['uw1', false, 'admin', false], ['i1', true, 'member', true]]);
  // New person: an INVITATION_TOKEN row with a fresh 64-hex token and the role.
  const p = twenty.prepare({ op: 'ensure', person: person({ role: 'admin' }), reasons: ['create'] });
  assert.match(p.sql, /INSERT INTO core."appToken"/);
  assert.match(p.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(p.params, ['jo@example.com', 'Admin', p.token]);
  const inv = twenty.finish(p, [{ id: 'i9', invite_hash: 'HASH' }], settings);
  assert.equal(inv.status, 'invited');
  assert.ok(inv.mail.text.includes(`https://crm.example.com/invite/HASH?inviteToken=${p.token}&email=jo%40example.com`));
  assert.equal(twenty.finish(p, [], settings).status, 'manual'); // no workspace yet
  // Pending: same role = nothing to do; new role = update; removed = withdrawn.
  assert.equal(twenty.prepare({ op: 'ensure', person: person(), account: { id: 'i1', pending: true, role: 'member' }, reasons: ['pending'] }).result.status, 'invited');
  assert.match(twenty.prepare({ op: 'ensure', person: person({ role: 'admin' }), account: { id: 'i1', pending: true, role: 'member' } }).sql, /UPDATE core."appToken" t SET context/);
  assert.match(twenty.prepare({ op: 'deactivate', account: { id: 'i1', pending: true } }).sql, /SET "deletedAt" = now\(\)/);
  // Joined: a role change is manual.
  assert.equal(twenty.prepare({ op: 'ensure', person: person({ role: 'admin' }), account: { id: 'uw2', role: 'member' } }).result.status, 'manual');
});

test("diff: accounts that can't be deactivated are reported as blocked, not acted on", () => {
  const R = require('../lib/reconcile.js');
  const accounts = [{ id: 'm', email: 'gone@x', active: true, canDeactivate: false }, { id: 'i', email: 'left@x', active: true, pending: true }];
  const d = R.diff({ app: 'crm' }, [], accounts);
  assert.deepEqual(d.actions.map((a) => a.account.id), ['i']);
  assert.deepEqual(d.blocked.map((a) => a.id), ['m']);
});

test('mautic basic auth: base64 without Buffer', () => {
  assert.equal(base64('mautic-api:pässword!'), Buffer.from('mautic-api:pässword!').toString('base64'));
  assert.equal(base64('ab'), 'YWI=');
});

// Chat: a fake Mattermost that records the calls.
function fakeMattermost(users = [], { celebrations = false } = {}) {
  const calls = [];
  const request = async ({ method, url, body }) => {
    const path = url.replace('http://mm', '').split('?')[0];
    calls.push([method, path, body]);
    const reply = (statusCode, b) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: b });
    if (method === 'GET' && path === '/api/v4/teams/name/team') return reply(200, { id: 'T' });
    if (method === 'GET' && path === '/api/v4/teams/T/channels/name/celebrations') return celebrations ? reply(200, { id: 'C1' }) : reply(404, {});
    if (method === 'POST' && path === '/api/v4/users') {
      const u = { id: 'new', ...body };
      users.push(u);
      return reply(201, u);
    }
    if (method === 'PUT' && /\/auth$/.test(path)) return reply(200, body);
    return reply(200, {});
  };
  return { calls, request };
}
const mmSettings = { mattermost: { url: 'http://mm', host: 'chat.example.com', token: 't', team: 'team' } };

test('chat: a new person gets a sign-in-linked account, no password, no email', async () => {
  const mm = fakeMattermost();
  const r = await mattermost.create(mm.request, mmSettings).ensure(person({ pk: 9 }), null);
  const created = mm.calls.find(([m, p]) => m === 'POST' && p === '/api/v4/users')[2];
  assert.equal(created.auth_service, 'gitlab');
  assert.equal(created.auth_data, '9');
  assert.equal(created.password, undefined);
  assert.ok(!mm.calls.some(([, p]) => /password\/reset/.test(p)), 'no reset email');
  assert.ok(!mm.calls.some(([m, p]) => m === 'PUT' && /\/auth$/.test(p)), 'already linked at creation');
  assert.ok(mm.calls.some(([m, p]) => m === 'POST' && p === '/api/v4/teams/T/members'));
  assert.equal(r.status, 'active');
});

test('chat: a new account joins the Celebrations channel when there is one; existing ones are left alone', async () => {
  const mm = fakeMattermost([], { celebrations: true });
  await mattermost.create(mm.request, mmSettings).ensure(person({ pk: 9 }), null);
  assert.deepEqual(mm.calls.find(([m, p]) => m === 'POST' && p === '/api/v4/channels/C1/members')[2], { user_id: 'new' });
  const none = fakeMattermost();
  assert.equal((await mattermost.create(none.request, mmSettings).ensure(person({ pk: 9 }), null)).status, 'active');
  assert.ok(!none.calls.some(([m, p]) => m === 'POST' && /\/channels\//.test(p)));
  const existing = fakeMattermost([], { celebrations: true });
  await mattermost.create(existing.request, mmSettings).ensure(person({ pk: 9 }), { id: 'u1', email: 'jo@example.com', active: true, role: 'member', signInId: '9' });
  assert.ok(!existing.calls.some(([, p]) => /celebrations|\/channels\//.test(p)));
});

test('chat: an existing password account is switched to the workspace sign-in', async () => {
  const mm = fakeMattermost();
  const account = { id: 'u1', email: 'jo@example.com', active: true, role: 'member', signInId: null };
  const r = await mattermost.create(mm.request, mmSettings).ensure(person({ pk: 9 }), account);
  assert.deepEqual(mm.calls.find(([m, p]) => m === 'PUT' && p === '/api/v4/users/u1/auth')[2], { auth_service: 'gitlab', auth_data: '9' });
  assert.match(r.note, /switched to the workspace sign-in/);
  // Already linked: no switch.
  const again = fakeMattermost();
  await mattermost.create(again.request, mmSettings).ensure(person({ pk: 9 }), { ...account, signInId: '9' });
  assert.ok(!again.calls.some(([m, p]) => m === 'PUT' && /\/auth$/.test(p)));
});

test('crm: with sso-bridge, the join link is the bridge\'s, signed for that email only', () => {
  const s = { ...settings, twenty: { host: 'crm.example.com', bridgeKey: 'k3y' } };
  const p = twenty.prepare({ op: 'ensure', person: person({ email: 'Jo@Example.com' }), reasons: ['create'] });
  const inv = twenty.finish(p, [{ id: 'i9', invite_hash: 'HASH' }], s);
  // The same formula as stack/sso-bridge/bridge.mjs (joinSignature): keep them in step.
  const sig = require('crypto').createHmac('sha256', 'k3y').update(`crm-join\njo@example.com\n${p.token}`).digest('hex');
  assert.equal(inv.link, `https://crm.example.com/crm/sso?join=${p.token}&sig=${sig}`);
  assert.ok(inv.mail.text.includes(inv.link));
  assert.notEqual(twenty.joinSignature('k3y', 'sam@example.com', p.token), sig);
});

test('booking: with sso-bridge, nothing to send: the account is made at their first visit', () => {
  const s = { ...settings, calcom: { host: 'book.example.com', bridgeKey: 'k' } };
  const r = calcom.prepare({ op: 'ensure', person: person(), reasons: ['create'] }, s);
  assert.equal(r.sql, undefined);
  assert.equal(r.result.status, 'pending');
  assert.equal(r.result.mail, undefined);
  // An existing account is still unlocked and given its role (params: id, role).
  assert.deepEqual(calcom.prepare({ op: 'ensure', person: person({ role: 'admin' }), account: { id: 7, active: false } }, s).params, [7, 'ADMIN']);
});

// Help desk: a fake Libredesk that records the calls.
const libredesk = require('../adapters/libredesk.js');
function fakeLibredesk(agents = []) {
  const calls = [];
  const request = async ({ method, url, body, headers }) => {
    const path = url.replace('http://ld', '').split('?')[0];
    calls.push([method, path, body, headers.Authorization]);
    const reply = (statusCode, data) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: { status: 'success', data } });
    if (method === 'GET' && path === '/api/v1/agents') return reply(200, agents.map(({ roles, ...a }) => a));
    const one = path.match(/^\/api\/v1\/agents\/(\d+)$/);
    if (method === 'GET' && one) return reply(200, agents.find((a) => a.id === Number(one[1])));
    if (method === 'POST' && path === '/api/v1/agents') {
      if (agents.some((a) => a.email === body.email)) return { statusCode: 400, headers: {}, body: { status: 'error', message: 'exists' } };
      const a = { id: 50 + agents.length, type: 'agent', ...body };
      agents.push(a);
      return reply(200, a);
    }
    if (method === 'PUT' && one) return reply(200, body);
    return reply(404, null);
  };
  return { calls, request };
}
const ldSettings = { libredesk: { url: 'http://ld', host: 'support.example.com', token: 'k:s' } };

test('help desk: a new person is made with the right role, no password, no welcome email', async () => {
  const ld = fakeLibredesk();
  const r = await libredesk.create(ld.request, ldSettings).ensure(person({ role: 'admin' }), null);
  const [, , made, auth] = ld.calls.find(([m]) => m === 'POST');
  assert.equal(auth, 'token k:s');
  assert.deepEqual(made.roles, ['Admin']);
  assert.equal(made.send_welcome_email, false);
  assert.equal(made.new_password, undefined);
  assert.equal(made.first_name, 'Jo');
  assert.equal(r.status, 'active');
});

test('help desk: list reads roles; System and the Deal rooms user are protected; AI assistants skipped', async () => {
  const ld = fakeLibredesk([
    { id: 1, email: 'System', first_name: 'System', type: 'agent', enabled: true, roles: ['Admin'] },
    { id: 2, email: 'jo@example.com', first_name: 'Jo', type: 'agent', enabled: false, roles: ['Admin'] },
    { id: 3, email: 'bot@x', type: 'ai_assistant', enabled: true, roles: [] },
    { id: 4, email: 'deal-rooms@example.com', first_name: 'Deal', type: 'agent', enabled: true, roles: ['Deal rooms'] },
  ]);
  const list = await libredesk.create(ld.request, ldSettings).list();
  assert.deepEqual(list.map((a) => [a.id, a.role, a.active, a.protected]), [[1, 'admin', true, true], [2, 'admin', false, false], [4, 'member', true, true]]);
});

test('help desk: deactivate switches off and keeps everything else; never DELETE', async () => {
  const ld = fakeLibredesk();
  const account = { id: 2, email: 'jo@example.com', first_name: 'Jo', last_name: 'T', active: true, role: 'member', roles: ['Agent', 'Billing'], availability: 'online' };
  const r = await libredesk.create(ld.request, ldSettings).deactivate(account);
  const put = ld.calls.find(([m]) => m === 'PUT');
  assert.equal(put[1], '/api/v1/agents/2');
  assert.deepEqual(put[2], { first_name: 'Jo', last_name: 'T', email: 'jo@example.com', roles: ['Agent', 'Billing'], enabled: false, availability_status: 'online' });
  assert.ok(!ld.calls.some(([m]) => m === 'DELETE'));
  assert.equal(r.status, 'deactivated');
});

test('help desk: reactivate and role swaps; custom roles kept for members', async () => {
  const base = { id: 2, email: 'jo@example.com', first_name: 'Jo', last_name: '', availability: 'offline' };
  const run = async (p, acc) => { const ld = fakeLibredesk(); await libredesk.create(ld.request, ldSettings).ensure(p, acc); return ld.calls.find(([m]) => m === 'PUT'); };
  const back = await run(person(), { ...base, active: false, role: 'member', roles: ['Agent'] });
  assert.equal(back[2].enabled, true);
  assert.deepEqual((await run(person({ role: 'admin' }), { ...base, active: true, role: 'member', roles: ['Agent'] }))[2].roles, ['Admin']);
  assert.deepEqual((await run(person(), { ...base, active: true, role: 'admin', roles: ['Admin', 'Billing'] }))[2].roles, ['Billing']);
  assert.equal(await run(person(), { ...base, active: true, role: 'member', roles: ['Billing'] }), undefined, 'nothing to change');
});

test('help desk: a create race finds the account made a moment ago', async () => {
  const ld = fakeLibredesk([{ id: 7, email: 'jo@example.com', first_name: 'Jo', type: 'agent', enabled: true, roles: ['Agent'] }]);
  const r = await libredesk.create(ld.request, ldSettings).ensure(person(), null);
  assert.equal(r.id, 7);
  assert.equal(r.status, 'active');
});

// Tables: a fake Teable that records the calls.
const teable = require('../adapters/teable.js');
function fakeTeable({ space = [] } = {}) {
  const calls = [];
  const request = async ({ method, url, body, headers }) => {
    const u = new URL(url);
    const path = u.pathname;
    calls.push([method, path + (method === 'DELETE' ? u.search : ''), body, headers.Authorization, headers.Host]);
    const reply = (statusCode, data) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: data });
    if (method === 'GET' && path === '/api/space/spc1/collaborators') return reply(200, { collaborators: space, total: space.length });
    if (method === 'POST' && path === '/api/space/spc1/invitation/email') {
      for (const email of body.emails) space.push({ type: 'user', resourceType: 'space', userId: 'usr' + (60 + space.length), email, userName: email.split('@')[0], role: body.role });
      return reply(201, null);
    }
    if (method === 'PATCH' && path === '/api/space/spc1/collaborators') return reply(200, null);
    if (method === 'DELETE' && path === '/api/space/spc1/collaborators') return reply(200, null);
    return reply(404, null);
  };
  return { calls, request };
}
const tbSettings = { teable: { url: 'http://caddy:80', host: 'tables.example.com', token: 'k1', space: 'spc1' } };
const collab = (userId, email, role, resourceType = 'space') => ({ type: 'user', resourceType, userId, email, userName: email.split('@')[0], role });

test('tables: list maps roles; the service account is protected', async () => {
  const t = fakeTeable({ space: [
    collab('usr5', teable.SERVICE, 'owner'),
    collab('usr6', 'jo@example.com', 'creator'),
    collab('usr7', 'al@example.com', 'owner'),
    collab('usr8', 'vi@example.com', 'viewer'),
  ] });
  const list = await teable.create(t.request, tbSettings).list();
  assert.deepEqual(list.map((a) => [a.id, a.role, a.access, a.active, a.protected]), [
    ['usr5', 'admin', 'owner', true, true], ['usr6', 'member', 'creator', true, false],
    ['usr7', 'admin', 'owner', true, false], ['usr8', 'member', 'viewer', true, false],
  ]);
  assert.deepEqual(t.calls[0].slice(3), ['Bearer k1', 'tables.example.com']);
});

test('tables: no token or space yet is a clear error', () => {
  assert.throws(() => teable.create(async () => ({}), { teable: { token: 'k1' } }), /setup-tables/);
});

test('tables: a new person is invited by email as creator, or owner for admins', async () => {
  const t = fakeTeable();
  const r = await teable.create(t.request, tbSettings).ensure(person(), null);
  const invite = t.calls.find(([m]) => m === 'POST');
  assert.equal(invite[1], '/api/space/spc1/invitation/email');
  assert.deepEqual(invite[2], { emails: ['jo@example.com'], role: 'creator' });
  assert.equal(r.status, 'active');
  assert.equal(r.id, 'usr60');
  const t2 = fakeTeable();
  await teable.create(t2.request, tbSettings).ensure(person({ role: 'admin' }), null);
  assert.equal(t2.calls.find(([m]) => m === 'POST')[2].role, 'owner');
});

test('tables: demote an owner, promote to owner, keep a lower role', async () => {
  const run = async (p, acc) => { const t = fakeTeable(); const r = await teable.create(t.request, tbSettings).ensure(p, acc); return { r, calls: t.calls }; };
  const base = { id: 'usr6', email: 'jo@example.com', active: true };
  const demoted = await run(person(), { ...base, access: 'owner' });
  assert.deepEqual(demoted.calls.map(([m, p, b]) => [m, p, b]), [['PATCH', '/api/space/spc1/collaborators', { principalId: 'usr6', principalType: 'user', role: 'creator' }]]);
  const promoted = await run(person({ role: 'admin' }), { ...base, access: 'creator' });
  assert.equal(promoted.calls[0][2].role, 'owner');
  for (const lower of ['editor', 'commenter', 'viewer']) {
    const kept = await run(person(), { ...base, access: lower });
    assert.equal(kept.calls.length, 0, lower);
  }
});

test('tables: deactivate removes them from the space, nothing else', async () => {
  const t = fakeTeable();
  const r = await teable.create(t.request, tbSettings).deactivate({ id: 'usr6', email: 'jo@example.com', active: true, access: 'creator' });
  assert.deepEqual(t.calls.map(([m, p]) => [m, p]), [['DELETE', '/api/space/spc1/collaborators?principalId=usr6&principalType=user']]);
  assert.equal(r.status, 'deactivated');
});

// Chat with the two Social channels: members by channel, users by id.
function fakeSocialChat({ members = { social: [], 'social-approvals': [] }, users = {}, channels = ['social', 'social-approvals'] } = {}) {
  const calls = [];
  const ids = { social: 'CS', 'social-approvals': 'CA' };
  const request = async (o) => {
    const u = new URL(o.url);
    const p = u.pathname;
    calls.push([o.method, p, o.body]);
    const ok = (body, statusCode = 200) => ({ statusCode, headers: {}, body });
    if (o.method === 'GET' && p === '/api/v4/teams/name/team') return ok({ id: 'T' });
    let m = p.match(/^\/api\/v4\/teams\/T\/channels\/name\/(.+)$/);
    if (m) return channels.includes(m[1]) ? ok({ id: ids[m[1]] }) : ok({}, 404);
    m = p.match(/^\/api\/v4\/channels\/(C[SA])\/members$/);
    const name = m && (m[1] === 'CS' ? 'social' : 'social-approvals');
    if (m && o.method === 'GET') return ok((members[name] || []).map((user_id) => ({ user_id })));
    if (m && o.method === 'POST') { members[name] = [...new Set([...(members[name] || []), o.body.user_id])]; return ok({}, 201); }
    m = p.match(/^\/api\/v4\/channels\/(C[SA])\/members\/(.+)$/);
    if (m && o.method === 'DELETE') { const n = m[1] === 'CS' ? 'social' : 'social-approvals'; members[n] = (members[n] || []).filter((x) => x !== m[2]); return ok({}); }
    if (o.method === 'POST' && p === '/api/v4/users/ids') return ok(o.body.map((id) => users[id]).filter(Boolean));
    m = p.match(/^\/api\/v4\/users\/email\/(.+)$/);
    if (m) { const f = Object.values(users).find((x) => x.email === decodeURIComponent(m[1])); return f ? ok(f) : ok({}, 404); }
    return ok({ error: 'no route ' + o.method + ' ' + p }, 404);
  };
  return { request, calls, members };
}

test('social: the channels follow Social access: added to both, taken out of both, bots left alone', async () => {
  const social = require('../adapters/social.js');
  const users = {
    u1: { id: 'u1', email: 'jo@example.com', username: 'jo' },
    u2: { id: 'u2', email: 'sam@example.com', username: 'sam' },
    b1: { id: 'b1', email: '', username: 'social', is_bot: true },
    p1: { id: 'p1', email: '', username: 'provisioner' },
  };
  const chat = fakeSocialChat({ members: { social: ['u2', 'b1', 'p1'], 'social-approvals': ['b1'] }, users });
  const a = social.create(chat.request, mmSettings);
  const accounts = await a.list();
  assert.deepEqual(accounts.map((x) => [x.username, x.protected, x.needs]), [['sam', false, ['channels']], ['social', true, []], ['provisioner', true, ['channels']]]);
  // Jo has Social: added to both. Sam doesn't: taken out of both.
  const want = [{ pk: 1, email: 'jo@example.com', role: 'member' }];
  const d = R.diff({ app: 'social' }, want, accounts);
  assert.deepEqual(d.actions.map((x) => [x.op, x.person ? x.person.email : x.account.username]), [['ensure', 'jo@example.com'], ['deactivate', 'sam']]);
  assert.equal((await a.ensure(want[0], null)).status, 'active');
  assert.equal((await a.deactivate(accounts[0])).status, 'deactivated');
  assert.deepEqual(chat.members, { social: ['b1', 'p1', 'u1'], 'social-approvals': ['b1', 'u1'] });
});

test('social: no Chat account yet is pending; no channels yet is manual', async () => {
  const social = require('../adapters/social.js');
  const none = social.create(fakeSocialChat().request, mmSettings);
  assert.equal((await none.ensure({ pk: 1, email: 'new@example.com' }, null)).status, 'pending');
  const empty = social.create(fakeSocialChat({ channels: [] }).request, mmSettings);
  assert.equal((await empty.ensure({ pk: 1, email: 'jo@example.com' }, null)).status, 'manual');
  assert.deepEqual(await empty.list(), []);
});
