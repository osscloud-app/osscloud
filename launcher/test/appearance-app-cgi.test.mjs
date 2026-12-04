// Runs stack/launcher/appearance-app.cgi as busybox httpd would, with a fake
// Help desk, Sign and Status answering "who am I". Needs sh, jq, curl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/appearance-app.cgi');
const KEY = 'test-key';

function store(people) {
  const dir = join(mkdtempSync(join(tmpdir(), 'look-app-')), 'appearance');
  mkdirSync(join(dir, 'by-email'), { recursive: true });
  for (const [email, uid, choice] of people) {
    writeFileSync(join(dir, 'by-email', email), `${uid}\n`);
    if (choice) writeFileSync(join(dir, `${uid}.json`), JSON.stringify(choice));
  }
  return dir;
}

// A fake app: answers its "who am I" path with the email of the session in the cookie,
// or with `out` (default a 401) when there is none.
async function fakeApp(path, sessions, shape, out = null) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie || '', auth: req.headers.authorization });
    const m = /(?:^|; )(libredesk_session|__Secure-sessionId|sessionId|kener-user)=([^;]*)/.exec(req.headers.cookie || '');
    const email = m && sessions[m[2]];
    if (req.url === path && !email && out) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(out)); }
    if (req.url !== path || !email) { res.statusCode = 401; return res.end('{"status":"error"}'); }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(shape(email)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

function run(dir, { app, cookie = '', key = KEY, method = 'GET', env = {} }) {
  return new Promise((resolve) => {
    const child = spawn('sh', [CGI], {
      env: {
        PATH: process.env.PATH, APPEARANCE_DIR: dir, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
        PATH_INFO: `/${app}`, REQUEST_METHOD: method, HTTP_COOKIE: cookie, ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => {
      const i = out.indexOf('\r\n\r\n');
      resolve({ head: out.slice(0, i), json: JSON.parse(out.slice(i + 4)) });
    });
    child.stdin.end();
  });
}

test("Help desk: the signed-in agent's choice, found by their email", async () => {
  const dir = store([['sam@acme.example', 'u1', { mode: 'light', at: 1796 }], ['kim@acme.example', 'u2', { mode: 'dark', at: 1800 }]]);
  const hd = await fakeApp('/api/v1/agents/me', { s1: 'Sam@Acme.Example', s2: 'kim@acme.example' }, (email) => ({ status: 'success', data: { id: 3, email } }));
  const env = { APPEARANCE_HELPDESK_URL: hd.url };
  const r = await run(dir, { app: 'helpdesk', cookie: 'csrf_token=t; libredesk_session=s1; other=x', env });
  assert.deepEqual(r.json, { ok: true, mode: 'light', at: 1796 });
  assert.match(r.head, /Cache-Control: no-store/);
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'libredesk_session=s2', env })).json, { ok: true, mode: 'dark', at: 1800 });
  // Only the session cookie went to the app, and no Authorization.
  assert.equal(hd.seen[0].cookie, 'libredesk_session=s1');
  assert.equal(hd.seen[0].auth, undefined);
  // Signed out, an unknown session, or a cookie that isn't plain: no answer.
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'other=x', env })).json, { ok: false });
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'libredesk_session=nope', env })).json, { ok: false });
  const n = hd.seen.length;
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'libredesk_session=s1\r\nX-Evil: 1', env })).json, { ok: false });
  assert.equal(hd.seen.length, n);
  hd.close();
});

test("Sign: the signed-in person's choice, from Documenso's session", async () => {
  const dir = store([['sam@acme.example', 'u1', { mode: 'auto', at: 42 }]]);
  const sign = await fakeApp('/api/auth/session', { 'abc.sig%3D': 'sam@acme.example' }, (email) => ({ isAuthenticated: true, user: { id: 1, email }, session: {} }));
  const env = { APPEARANCE_SIGN_URL: sign.url };
  assert.deepEqual((await run(dir, { app: 'sign', cookie: '__Secure-sessionId=abc.sig%3D', env })).json, { ok: true, mode: 'auto', at: 42 });
  assert.deepEqual((await run(dir, { app: 'sign', cookie: 'sessionId=abc.sig%3D', env })).json, { ok: true, mode: 'auto', at: 42 });
  assert.equal(sign.seen[0].cookie, '__Secure-sessionId=abc.sig%3D');
  sign.close();
});

test("Status: the signed-in admin's choice, from Kener's admin page data", async () => {
  const dir = store([['sam@acme.example', 'u1', { mode: 'dark', at: 7 }]]);
  // SvelteKit page data: objects point at their values by index into `data`.
  const page = (email) => ({
    type: 'data',
    nodes: [null, { type: 'skip' }, {
      type: 'data',
      data: [
        { site: 1, userDb: 3, defaultSiteTheme: 8 },
        { email: 2 }, 'help@globex.example',
        { id: 4, email: 5, name: 6, is_active: 7 }, 9, email, 'Sam', true, 'system',
      ],
    }],
  });
  const st = await fakeApp('/manage/app/incidents/__data.json', { 'eyJ.a-b_c.d': 'Sam@acme.example' }, page,
    { type: 'redirect', location: '/account/signin' });
  const env = { APPEARANCE_STATUS_URL: st.url };
  assert.deepEqual((await run(dir, { app: 'status', cookie: 'localLang=en; kener-user=eyJ.a-b_c.d', env })).json, { ok: true, mode: 'dark', at: 7 });
  assert.equal(st.seen[0].cookie, 'kener-user=eyJ.a-b_c.d');
  // Signed out, Kener answers a redirect: no answer.
  assert.deepEqual((await run(dir, { app: 'status', cookie: 'kener-user=nope', env })).json, { ok: false });
  assert.deepEqual((await run(dir, { app: 'status', cookie: 'localLang=en', env })).json, { ok: false });
  st.close();
});

test('no choice stored, an email nobody has, or a tampered file: no answer', async () => {
  const dir = store([['sam@acme.example', 'u1', null], ['kim@acme.example', '../u2', { mode: 'dark', at: 1 }], ['lee@acme.example', 'u3', { mode: 'x', at: '1; y' }]]);
  const hd = await fakeApp('/api/v1/agents/me', { a: 'sam@acme.example', b: 'nobody@acme.example', c: 'kim@acme.example', d: 'lee@acme.example', e: '../etc@x' }, (email) => ({ data: { email } }));
  const env = { APPEARANCE_HELPDESK_URL: hd.url };
  for (const s of ['a', 'b', 'c', 'd', 'e']) {
    assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: `libredesk_session=${s}`, env })).json, { ok: false }, s);
  }
  hd.close();
});

test('wrong key, an unknown app or another method: no answer, and the app is never asked', async () => {
  const dir = store([['sam@acme.example', 'u1', { mode: 'dark', at: 1 }]]);
  const hd = await fakeApp('/api/v1/agents/me', { s: 'sam@acme.example' }, (email) => ({ data: { email } }));
  const env = { APPEARANCE_HELPDESK_URL: hd.url };
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'libredesk_session=s', key: 'nope', env })).json, { ok: false });
  assert.deepEqual((await run(dir, { app: 'crm', cookie: 'libredesk_session=s', env })).json, { ok: false });
  assert.deepEqual((await run(dir, { app: 'helpdesk', cookie: 'libredesk_session=s', method: 'POST', env })).json, { ok: false });
  assert.equal(hd.seen.length, 0);
  hd.close();
});
