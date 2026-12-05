// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/reconcile.js');
const sync = require('../sync.js');

const groups = [
  { name: 'app-chat', attributes: { provision: { app: 'chat', label: 'Chat', adapter: 'mattermost', role: 'member' } } },
  { name: 'app-chat-admin', attributes: { provision: { app: 'chat', label: 'Chat', adapter: 'mattermost', role: 'admin' } } },
  { name: 'app-pm', attributes: { provision: { app: 'pm', label: 'Projects', adapter: 'plane', role: 'member' } } },
  { name: 'app-pm-admin', attributes: { provision: { app: 'pm', label: 'Projects', adapter: 'plane', role: 'admin' } } },
];
const user = (pk, email, groupNames, extra = {}) => ({ pk, uuid: 'u' + pk, username: email, name: 'P ' + pk, email, is_active: true, type: 'internal', attributes: {}, groups: groupNames, ...extra });
const chat = () => R.registry(groups, { profiles: ['chat', 'pm'] }).find((a) => a.app === 'chat');

test('registry: only apps switched on, not paused; dry run per app', () => {
  const apps = R.registry(groups, { profiles: ['chat'], apps: { chat: { dryRun: true } } });
  assert.deepEqual(apps.map((a) => a.app), ['chat']);
  assert.equal(apps[0].workflowId, 'provision-adapter-mattermost');
  assert.equal(apps[0].dryRun, true);
  assert.deepEqual(apps[0].groups, { member: 'app-chat', admin: 'app-chat-admin' });
  assert.equal(R.registry(groups, { profiles: ['chat'], apps: { chat: { paused: true } } }).length, 0);
  // Per app beats global, both ways.
  assert.equal(R.registry(groups, { profiles: ['chat'], dryRun: true, apps: { chat: { dryRun: false } } })[0].dryRun, false);
  assert.equal(R.registry(groups, { profiles: ['chat'], dryRun: false })[0].dryRun, false);
});

test('registry: an admin group without an adapter still counts; apps with no adapter are left out', () => {
  const gs = [
    { name: 'app-social', attributes: { provision: { app: 'social', label: 'Social', adapter: 'social', role: 'member' } } },
    { name: 'app-social-admin', attributes: { provision: { app: 'social', label: 'Social', role: 'admin' } } },
    { name: 'app-notes', attributes: { provision: { app: 'notes', label: 'Notes', role: 'member' } } },
    { name: 'app-notes-admin', attributes: { provision: { app: 'notes', label: 'Notes', role: 'admin' } } },
  ];
  const apps = R.registry(gs, { profiles: ['social', 'notes', 'chat'] });
  assert.deepEqual(apps.map((a) => [a.app, a.adapter]), [['social', 'social']]);
  assert.deepEqual(apps[0].groups, { member: 'app-social', admin: 'app-social-admin' });
  const want = R.desired(apps[0], [user(1, 'admin@example.com', ['app-social-admin']), user(2, 'm@example.com', ['app-social'])]);
  assert.deepEqual(want.map((w) => [w.email, w.role]), [['admin@example.com', 'admin'], ['m@example.com', 'member']]);
});

test('registry: Social is left out without Chat, kept with it', () => {
  const gs = [
    ...groups,
    { name: 'app-social', attributes: { provision: { app: 'social', label: 'Social', adapter: 'social', role: 'member' } } },
  ];
  assert.deepEqual(R.registry(gs, { profiles: ['social', 'pm'] }).map((a) => a.app), ['pm']);
  assert.deepEqual(R.registry(gs, { profiles: ['social', 'chat'] }).map((a) => a.app), ['chat', 'social']);
});

test('desired: active internal users in either group; admin wins; others left out', () => {
  const users = [
    user(1, 'a@x.com', ['app-chat']),
    user(2, 'b@x.com', ['app-chat', 'app-chat-admin']),
    user(3, 'c@x.com', ['app-chat'], { is_active: false }),
    user(4, 'svc@x.com', ['app-chat'], { type: 'service_account' }),
    user(5, 'e@x.com', ['app-pm']),
    user(6, '', ['app-chat']),
  ];
  const want = R.desired(chat(), users);
  assert.deepEqual(want.map((p) => [p.email, p.role]), [['a@x.com', 'member'], ['b@x.com', 'admin']]);
});

test('diff: create, reactivate, role, email, deactivate; protected and inactive left alone', () => {
  const want = [
    { pk: 1, email: 'new@x.com', role: 'member' },
    { pk: 2, email: 'off@x.com', role: 'member' },
    { pk: 3, email: 'boss@x.com', role: 'admin' },
    { pk: 4, email: 'renamed@x.com', role: 'member', knownId: 'id4' },
    { pk: 5, email: 'fine@x.com', role: 'member' },
  ];
  const accounts = [
    { id: 'id2', email: 'OFF@x.com', active: false, role: 'member' },
    { id: 'id3', email: 'boss@x.com', active: true, role: 'member' },
    { id: 'id4', email: 'old-name@x.com', active: true, role: 'member' },
    { id: 'id5', email: 'fine@x.com', active: true, role: 'member' },
    { id: 'id6', email: 'gone@x.com', active: true, role: 'member' },
    { id: 'id7', email: 'bot@x.com', active: true, protected: true },
    { id: 'id8', email: 'already-off@x.com', active: false },
  ];
  const d = R.diff({ app: 'chat' }, want, accounts);
  const got = d.actions.map((a) => [a.op, (a.person && a.person.email) || a.account.email, a.reasons.join('+')]);
  assert.deepEqual(got, [
    ['ensure', 'new@x.com', 'create'],
    ['ensure', 'off@x.com', 'reactivate'],
    ['ensure', 'boss@x.com', 'role'],
    ['ensure', 'renamed@x.com', 'email'],
    ['deactivate', 'gone@x.com', 'no access'],
  ]);
  assert.equal(d.unchanged.length, 1);
  assert.equal(d.breaker, null);
});

test('diff: one-person scope touches only that person', () => {
  const want = [{ pk: 1, email: 'a@x.com', role: 'member' }, { pk: 2, email: 'b@x.com', role: 'member' }];
  const accounts = [{ id: 'x', email: 'stranger@x.com', active: true }];
  const d = R.diff({ app: 'chat' }, want, accounts, { scope: { pk: 2, email: 'b@x.com' } });
  assert.deepEqual(d.actions.map((a) => a.person.email), ['b@x.com']);
  // Their own account is deactivated when they lost access.
  const d2 = R.diff({ app: 'chat' }, [], [{ id: 'b', email: 'B@x.com', active: true }, { id: 'c', email: 'c@x.com', active: true }], { scope: { pk: 2, email: 'b@x.com' } });
  assert.deepEqual(d2.actions.map((a) => [a.op, a.account.id]), [['deactivate', 'b']]);
});

test('breaker: a bad read (nobody wanted) never deactivates everyone', () => {
  const accounts = Array.from({ length: 20 }, (_, i) => ({ id: i, email: `p${i}@x.com`, active: true }));
  const d = R.diff({ app: 'chat' }, [], accounts);
  assert.equal(d.actions.length, 0);
  assert.equal(d.breaker.wanted, 20);
  assert.equal(d.breaker.limit, 5); // max(3, 25% of 20)
  // Up to 3 is always fine; --allow-bulk lifts it.
  assert.equal(R.diff({ app: 'chat' }, [], accounts.slice(0, 3)).actions.length, 3);
  assert.equal(R.diff({ app: 'chat' }, [], accounts, { bulkOk: true }).actions.length, 20);
});

test('triggerOf: user, app group, other', () => {
  assert.deepEqual(sync.triggerOf([{ json: { body: { model: 'user', action: 'model_updated', pk: 7 } } }]).kind, 'user');
  assert.equal(sync.triggerOf([{ json: { body: { model: 'group', action: 'model_updated', name: 'app-chat' } } }]).group, 'app-chat');
  assert.equal(sync.triggerOf([{ json: { body: { model: 'user', action: 'model_deleted', pk: 7 } } }]).kind, 'full');
  assert.equal(sync.triggerOf([{ json: {} }]).kind, 'full');
});

// The whole Sync pipeline against fakes: Authentik + one adapter.
test('plan -> decide -> record writes statuses and emails', async () => {
  const users = [user(1, 'a@x.com', ['app-chat', 'admins']), user(2, 'b@x.com', [])];
  const patched = [];
  const request = async (o) => {
    if (o.method === 'GET' && o.url.includes('/core/groups/')) return { statusCode: 200, body: { results: groups.map((g, i) => ({ pk: 'g' + i, ...g })), pagination: { next: 0 } } };
    if (o.method === 'GET' && o.url.includes('/core/users/')) return { statusCode: 200, body: { results: users.map((u) => ({ ...u, groups_obj: u.groups.map((name) => ({ name })) })), pagination: { next: 0 } } };
    if (o.method === 'PATCH') { patched.push({ url: o.url, body: o.body }); return { statusCode: 200, body: {} }; }
    throw new Error('unexpected ' + o.method + ' ' + o.url);
  };
  const settings = { profiles: ['chat'], authentik: { url: 'http://ak', token: 't' }, alertEmails: ['ops@x.com'], mail: { enabled: true } };
  const planned = await sync.plan(null, [{ json: {} }], { settings, request });
  assert.equal(planned.length, 1);
  const lists = [{ json: { app: 'chat', status: 'ok', accounts: [{ id: 'm2', email: 'b@x.com', active: true, role: 'member' }] } }];
  const decided = sync.decide(planned, lists, { settings });
  const ops = decided.map((i) => i.json.op);
  assert.deepEqual(ops, ['ensure', 'deactivate', 'summary']);
  const results = [
    { json: { ...decided[0].json, status: 'active', id: 'm1', mail: { subject: 's', text: 't' } } },
    { json: { ...decided[1].json, status: 'deactivated', id: 'm2' } },
    decided[2],
  ];
  const r = await sync.record(null, results, { settings, request, now: () => '2026-11-18T00:00:00Z' });
  assert.equal(r.written, 2);
  assert.deepEqual(patched.map((p) => [p.url.split('/').slice(-2)[0], p.body.attributes.provisioning.chat.status]), [['1', 'active'], ['2', 'deactivated']]);
  assert.deepEqual(r.emails, [{ to: 'a@x.com', subject: 's', text: 't' }]);
  assert.equal(r.alert, null);
});

test('record: problems become one alert to ops and the workspace admins, not repeated within a day', async () => {
  const settings = { authentik: { url: 'http://ak', token: 't' }, alertEmails: ['ops@x.com'], workspaceName: 'Acme' };
  const summary = { json: { op: 'summary', baseline: {}, people: [], admins: ['boss@x.com'], errors: [{ app: 'chat', label: 'Chat', note: 'down' }], breakers: [] } };
  const memo = {};
  const r1 = await sync.record(null, [summary], { settings, request: async () => ({}), staticData: memo });
  assert.equal(r1.alert.to, 'ops@x.com,boss@x.com');
  assert.match(r1.alert.text, /Chat: down/);
  const r2 = await sync.record(null, [summary], { settings, request: async () => ({}), staticData: memo });
  assert.equal(r2.alert, null);
});

test('record: without mail, no email is queued and the status carries the link instead', async () => {
  const patched = [];
  const request = async (o) => { patched.push(o.body); return { statusCode: 200, body: {} }; };
  const settings = { authentik: { url: 'http://ak', token: 't' }, mail: { enabled: false } };
  const summary = { json: { op: 'summary', baseline: {}, people: [{ pk: 1, email: 'jo@x.com', attributes: {} }], admins: [], errors: [], breakers: [] } };
  const result = { json: { op: 'ensure', app: 'booking', label: 'Booking', person: { pk: 1, email: 'jo@x.com' }, status: 'invited', note: 'sign-up link emailed',
    mail: { subject: 's', text: 'Create your account here:\n\n  https://book.x.com/signup?email=jo%40x.com\n' } } };
  const r = await sync.record(null, [result, summary], { settings, request, now: () => 'T' });
  assert.deepEqual(r.emails, []);
  assert.equal(patched[0].attributes.provisioning.booking.note, "no email sent (mail isn't set up): send them https://book.x.com/signup?email=jo%40x.com");
});

test('record: people whose app groups changed get their gate sign-ins refreshed, once', async () => {
  const patched = [];
  const request = async (o) => { patched.push(o.body.attributes); return { statusCode: 200, body: {} }; };
  const settings = { authentik: { url: 'http://ak', token: 't' } };
  const people = [
    { pk: 1, email: 'a@x', username: 'a', access: 'app-chat,app-crm', attributes: { provisioning_access: 'app-chat' } },   // got CRM
    { pk: 2, email: 'b@x', username: 'b', access: 'app-chat', attributes: { provisioning_access: 'app-chat' } },           // unchanged
    { pk: 3, email: 'c@x', username: 'c', access: '', attributes: {} },                                                    // first run
  ];
  const summary = { json: { op: 'summary', baseline: {}, people, admins: [], errors: [], breakers: [] } };
  const r = await sync.record(null, [summary], { settings, request, now: () => 'T' });
  assert.deepEqual(r.refresh, ['a', 'c']);
  assert.deepEqual(patched.map((a) => a.provisioning_access), ['app-chat,app-crm', '']);
  // Next run sees the stored value: nothing to refresh.
  people[0].attributes.provisioning_access = 'app-chat,app-crm';
  people[2].attributes.provisioning_access = '';
  assert.deepEqual((await sync.record(null, [summary], { settings, request, now: () => 'T' })).refresh, []);
});

test('diff: a duplicate open invitation for a wanted person is withdrawn, the kept one stays', () => {
  const want = [{ pk: 1, email: 'jo@x', role: 'member' }];
  const accounts = [{ id: 'i1', email: 'jo@x', active: true, pending: true, role: 'member' }, { id: 'i2', email: 'jo@x', active: true, pending: true, role: 'member' }];
  const d = R.diff({ app: 'crm' }, want, accounts);
  assert.deepEqual(d.actions.map((a) => [a.op, a.account.id]), [['ensure', 'i1'], ['deactivate', 'i2']]);
});

test('lock: one run at a time; a second waits until the first gives it back', async () => {
  const fs = require('fs');
  const os = require('os');
  const { acquire } = require('../lib/lock.js');
  const dir = fs.mkdtempSync(os.tmpdir() + '/prov-lock-');
  const settings = { cacheDir: dir };
  const release1 = await acquire(settings);
  let second = false;
  const p = acquire(settings).then((r) => { second = true; return r; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(second, false);
  release1();
  const release2 = await p;
  assert.equal(second, true);
  release2();
  fs.rmSync(dir, { recursive: true });
});

test('diff: what an adapter says an account needs (Booking: join the team) becomes an update', () => {
  const want = [{ pk: 1, email: 'jo@x', role: 'member' }, { pk: 2, email: 'al@x', role: 'member' }];
  const accounts = [{ id: 7, email: 'jo@x', active: true, role: 'member', needs: ['team'] }, { id: 8, email: 'al@x', active: true, role: 'member' }];
  const d = R.diff({ app: 'booking' }, want, accounts);
  assert.deepEqual(d.actions.map((a) => [a.op, a.account.id, a.reasons]), [['ensure', 7, ['team']]]);
  assert.deepEqual(d.unchanged.map((u) => u.account.id), [8]);
});

test('diff: an account not yet linked to the person\'s sign-in is updated (Chat)', () => {
  const want = [
    { pk: 9, email: 'jo@x.com', role: 'member' },
    { pk: 10, email: 'sam@x.com', role: 'member' },
    { pk: 11, email: 'lee@x.com', role: 'member' },
  ];
  const accounts = [
    { id: 'a', email: 'jo@x.com', active: true, role: 'member', signInId: null },  // password account
    { id: 'b', email: 'sam@x.com', active: true, role: 'member', signInId: '10' }, // already linked
    { id: 'c', email: 'lee@x.com', active: true, role: 'member' },                 // app without sign-in ids
  ];
  const d = R.diff({ app: 'chat' }, want, accounts);
  assert.deepEqual(d.actions.map((a) => [a.person.email, a.reasons.join('+')]), [['jo@x.com', 'sign-in']]);
  assert.equal(d.unchanged.length, 2);
});
