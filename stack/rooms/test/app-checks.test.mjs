// The app checks' headless browser and s3 client, against fake answers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Browser, makeS3 } from '../e2e/app-checks.mjs';

// fake <routes>: send() answering "<METHOD> <host><path>" from a table;
// records each request.
function fake(routes) {
  const seen = [];
  const send = async ({ method, url, headers, body }) => {
    const u = new URL(url);
    const key = `${method} ${headers.Host}${u.pathname}${u.search}`;
    seen.push({ key, headers, body });
    const r = routes[key] || routes[`${method} ${headers.Host}${u.pathname}`];
    if (!r) return { status: 404, headers: {}, body: 'no route ' + key };
    return typeof r === 'function' ? r({ headers, body }) : r;
  };
  return { send, seen };
}
const go = (location, cookies = []) => ({ status: 302, headers: { location, 'set-cookie': cookies }, body: '' });
const page = (body, cookies = []) => ({ status: 200, headers: { 'content-type': 'text/html', 'set-cookie': cookies }, body });

test('follows an app sign-in through an Authentik flow, keeping cookies per host', async () => {
  const flow = 'default-authentication-flow';
  const q = 'next=%2Fapplication%2Fo%2Fauthorize%2F%3Fclient_id%3Dx';
  let step = 0;
  const { send, seen } = fake({
    'GET app.acme.test/login': go('https://auth.acme.test/application/o/authorize/?client_id=x', ['app_state=s1; Path=/; HttpOnly']),
    'GET auth.acme.test/application/o/authorize/': ({ headers }) => (/authentik_session=ok/.test(headers.Cookie || '')
      ? go('https://app.acme.test/callback?code=c1')
      : go(`https://auth.acme.test/if/flow/${flow}/?${q}`)),
    [`GET auth.acme.test/if/flow/${flow}/`]: page('<html></html>', ['authentik_csrf=t0k; Path=/']),
    [`GET auth.acme.test/api/v3/flows/executor/${flow}/`]: { status: 200, headers: {}, body: { component: 'ak-stage-identification', password_fields: false } },
    [`POST auth.acme.test/api/v3/flows/executor/${flow}/`]: ({ headers, body }) => {
      assert.equal(headers['X-authentik-CSRF'], 't0k');
      const b = JSON.parse(body);
      step++;
      if (step === 1) { assert.equal(b.uid_field, 'oss-checks'); return { status: 200, headers: {}, body: { component: 'ak-stage-password' } }; }
      assert.equal(b.password, 'pw');
      return { status: 200, headers: { 'set-cookie': ['authentik_session=ok; Path=/; Secure'] }, body: { component: 'xak-flow-redirect', to: '/application/o/authorize/?client_id=x' } };
    },
    'GET app.acme.test/callback': ({ headers }) => {
      assert.match(headers.Cookie, /app_state=s1/);
      assert.doesNotMatch(headers.Cookie, /authentik/);
      return go('/home', ['app_session=yes; Path=/']);
    },
    'GET app.acme.test/home': page('signed in'),
  });
  const b = new Browser({ send, caddy: 'http://caddy:80', authHost: 'auth.acme.test', user: 'oss-checks', password: 'pw' });
  const r = await b.go('https://app.acme.test/login');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'signed in');
  assert.equal(new URL(r.url).pathname, '/home');
  assert.equal(b.cookie('app.acme.test', 'app_session'), 'yes');
  assert.ok(seen.every((s) => s.headers['X-Forwarded-Proto'] === 'https'));
  const exec = seen.find((s) => s.key.startsWith('GET auth.acme.test/api/v3/flows/executor/'));
  assert.match(exec.key, /query=next%3D%252Fapplication/);
});

test('posts a SAML auto-submit form and stops on access denied', async () => {
  const html = '<html><body onload="document.forms[0].submit()"><form method="post" action="https://mkt.acme.test/s/saml/login_check"><input type="hidden" name="SAMLResponse" value="abc&#x3D;"></form></body></html>';
  const { send, seen } = fake({
    'GET auth.acme.test/saml/start': page(html),
    'POST mkt.acme.test/s/saml/login_check': go('/s/dashboard', ['mautic=1']),
    'GET mkt.acme.test/s/dashboard': page('dashboard'),
  });
  const b = new Browser({ send, authHost: 'auth.acme.test' });
  const r = await b.go('https://auth.acme.test/saml/start');
  assert.equal(r.body, 'dashboard');
  assert.equal(seen[1].body, 'SAMLResponse=abc%3D');

  const denied = fake({
    'GET auth.acme.test/if/flow/f/': page('', ['authentik_csrf=x']),
    'GET auth.acme.test/api/v3/flows/executor/f/': { status: 200, headers: {}, body: { component: 'ak-stage-access-denied', error_message: 'not in the group' } },
  });
  const b2 = new Browser({ send: denied.send, authHost: 'auth.acme.test', user: 'u', password: 'p' });
  await assert.rejects(b2.go('https://auth.acme.test/if/flow/f/'), /not in the group/);
});

test('cookies: domain cookies reach subdomains, expired ones are dropped', () => {
  const b = new Browser({ send: async () => ({}), authHost: 'auth.acme.test' });
  b.keep('auth.acme.test', ['sso=1; Domain=.acme.test; Path=/', 'only=1; Path=/']);
  assert.equal(b.cookieHeader('crm.acme.test'), 'sso=1');
  assert.equal(b.cookieHeader('auth.acme.test'), 'sso=1; only=1');
  b.keep('auth.acme.test', ['only=; Max-Age=0']);
  assert.equal(b.cookieHeader('auth.acme.test'), 'sso=1');
});

test('s3: signs requests with AWS Signature v4', async () => {
  const calls = [];
  const s3 = makeS3('AKIDEXAMPLE', 'secret', { send: async (r) => { calls.push(r); return { status: 200, headers: {}, body: 'x' }; } });
  await s3('PUT', '/bucket/key.txt', Buffer.from('hello'));
  const h = calls[0].headers;
  assert.equal(h['x-amz-content-sha256'], '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.match(h.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  await assert.rejects(makeS3('k', 's', { send: async () => ({ status: 403, headers: {} }) })('GET', '/b'), /answered 403/);
});
