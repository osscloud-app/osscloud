import test from 'node:test';
import assert from 'node:assert/strict';
import { makeAuth, access, AuthError } from '../lib/auth.mjs';
import { keys, jwt, claims, ISSUER } from './helpers.mjs';

const { privateKey, jwk } = keys();

function fakeAuthentik({ userinfo = { sub: 'u1', email: 'Jane@Acme.example', name: 'Jane Doe', groups: ['app-assistant', 'app-crm'] }, status = 200 } = {}) {
  const seen = [];
  const f = async (opts) => {
    const { url } = opts;
    seen.push({ url, opts });
    const body = url.endsWith('/jwks/') ? { keys: [jwk] } : url.endsWith('/userinfo/') ? userinfo : {};
    return { status: url.endsWith('/userinfo/') ? status : 200, headers: {}, text: JSON.stringify(body) };
  };
  f.seen = seen;
  return f;
}
const make = (f) => makeAuth({ issuer: ISSUER, clientId: 'mcp', authentik: 'http://ak:9000', authHost: 'auth.example.test', request: f });

test('a good token gives the person and their groups', async () => {
  const f = fakeAuthentik();
  const u = await make(f).check('Bearer ' + jwt(privateKey, claims()));
  assert.equal(u.email, 'jane@acme.example');
  assert.deepEqual(u.groups, ['app-assistant', 'app-crm']);
  const ui = f.seen.find((s) => s.url.endsWith('/userinfo/'));
  assert.equal(ui.opts.headers.Host, 'auth.example.test');
  assert.match(ui.opts.headers.Authorization, /^Bearer /);
});

test('the same token is checked with Authentik once a minute at most', async () => {
  const f = fakeAuthentik();
  const a = make(f);
  const t = 'Bearer ' + jwt(privateKey, claims());
  await a.check(t);
  await a.check(t);
  assert.equal(f.seen.filter((s) => s.url.endsWith('/userinfo/')).length, 1);
});

for (const [why, c, h] of [
  ['another issuer', claims({ iss: 'https://evil.test/application/o/mcp/' })],
  ['another audience', claims({ aud: 'documenso' })],
  ['expired', claims({ exp: Math.floor(Date.now() / 1000) - 5 })],
  ['HS256', claims(), { alg: 'HS256' }],
  ['unknown key', claims(), { kid: 'other' }],
]) {
  test(`refuses a token: ${why}`, async () => {
    await assert.rejects(make(fakeAuthentik()).check('Bearer ' + jwt(privateKey, c, h)), AuthError);
  });
}

test('refuses a token with a forged signature', async () => {
  const other = keys().privateKey;
  await assert.rejects(make(fakeAuthentik()).check('Bearer ' + jwt(other, claims())), /bad signature/);
});

test('refuses no token or a malformed header', async () => {
  const a = make(fakeAuthentik());
  await assert.rejects(a.check(undefined), AuthError);
  await assert.rejects(a.check('Basic abc'), AuthError);
  await assert.rejects(a.check('Bearer not-a-jwt'), AuthError);
});

test('refuses a person Authentik signed out or switched off', async () => {
  await assert.rejects(make(fakeAuthentik({ status: 401 })).check('Bearer ' + jwt(privateKey, claims())), /signed out/);
});

test('refuses when userinfo is for someone else', async () => {
  const f = fakeAuthentik({ userinfo: { sub: 'u2', email: 'x@acme.example', groups: [] } });
  await assert.rejects(make(f).check('Bearer ' + jwt(privateKey, claims())), /disagree/);
});

test('access follows the app groups', () => {
  const a = access(['app-assistant', 'app-crm', 'app-helpdesk-admin']);
  assert.equal(a.connect, true);
  assert.equal(a.member('crm'), true);
  assert.equal(a.admin('crm'), false);
  assert.equal(a.member('helpdesk'), true);
  assert.equal(a.admin('helpdesk'), true);
  assert.equal(a.member('invoice'), false);
  assert.equal(a.member('flows'), false, 'automations are admin-only');
  assert.equal(a.member('people'), false);
});

test('workspace admins get every app, automations and People', () => {
  const a = access(['admins']);
  assert.equal(a.connect, true);
  for (const app of ['crm', 'invoice', 'flows', 'people', 'status']) {
    assert.equal(a.member(app), true, app);
    assert.equal(a.admin(app), true, app);
  }
});

test('no assistant group, no connection', () => {
  assert.equal(access(['app-crm']).connect, false);
});
