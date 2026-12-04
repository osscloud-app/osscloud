// Runs stack/launcher/appearance.cgi as busybox httpd would (sh, CGI env,
// body on stdin), against a temporary APPEARANCE_DIR. Needs sh, jq, curl.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/appearance.cgi');
const KEY = 'test-key';
const UID = 'a1b2c3d4e5';

const fresh = () => join(mkdtempSync(join(tmpdir(), 'look-')), 'appearance');

function run(dir, { method = 'GET', body, key = KEY, uid = UID, env = {}, raw } = {}) {
  const data = raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve) => {
    const child = spawn('sh', [CGI], {
      env: {
        PATH: process.env.PATH, APPEARANCE_DIR: dir, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
        PATH_INFO: `/${uid}`, HTTP_X_AUTHENTIK_USERNAME: 'sam', HTTP_X_AUTHENTIK_EMAIL: 'sam@acme.example',
        DOMAIN: 'acme.example.com', REQUEST_METHOD: method, CONTENT_TYPE: 'application/json',
        CONTENT_LENGTH: String(Buffer.byteLength(data)), ...env,
      },
    });
    let out = '';
    // The script may answer and exit before reading the body.
    child.stdin.on('error', () => {});
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => {
      const i = out.indexOf('\r\n\r\n');
      const head = out.slice(0, i);
      const cookie = (head.match(/^Set-Cookie: (.*)$/m) || [])[1] || null;
      resolve({ json: JSON.parse(out.slice(i + 4)), cookie: cookie && cookie.replace(/\r$/, '') });
    });
    child.stdin.end(data);
  });
}

test('nothing chosen yet: Auto, and the cookie says so', async () => {
  const { json, cookie } = await run(fresh());
  assert.deepEqual(json, { ok: true, mode: 'auto', at: 0, device: null, applied: null });
  assert.equal(cookie, 'oss_appearance=auto.0; Path=/; Max-Age=31536000; Secure; SameSite=Lax; Domain=acme.example.com');
});

test('choosing Dark keeps it for this person only, with a time, and sets the cookie', async () => {
  const dir = fresh();
  const before = Math.floor(Date.now() / 1000);
  const { json, cookie } = await run(dir, { method: 'POST', body: { mode: 'dark' } });
  assert.equal(json.ok, true);
  assert.equal(json.mode, 'dark');
  assert.ok(json.at >= before);
  assert.match(cookie, new RegExp(`^oss_appearance=dark\\.${json.at}; `));
  assert.match(cookie, /; Domain=acme\.example\.com$/);
  assert.doesNotMatch(cookie, /HttpOnly/i); // look.js reads it
  assert.deepEqual(JSON.parse(readFileSync(join(dir, `${UID}.json`), 'utf8')), { mode: 'dark', at: json.at });
  // Someone else still has Auto.
  assert.equal((await run(dir, { uid: 'z9y8x7' })).json.mode, 'auto');
  assert.equal((await run(dir)).json.mode, 'dark');
});

test('a later choice always gets a later time, even in the same second', async () => {
  const dir = fresh();
  const future = Math.floor(Date.now() / 1000) + 1000;
  await run(dir, { method: 'POST', body: { mode: 'light' } });
  writeFileSync(join(dir, `${UID}.json`), JSON.stringify({ mode: 'light', at: future }));
  const { json } = await run(dir, { method: 'POST', body: { mode: 'auto' } });
  assert.equal(json.at, future + 1);
});

test('only auto, light or dark; anything else changes nothing', async () => {
  const dir = fresh();
  for (const body of [{ mode: 'Dark' }, { mode: 'blue' }, { mode: ['dark'] }, ['dark'], { mode: 'dark;Domain=evil' }, {}, { device: 'auto' }, { mode: 'dark', device: 'dim' }]) {
    const { json, cookie } = await run(dir, { method: 'POST', body });
    assert.equal(json.error, 'bad_mode', JSON.stringify(body));
    assert.equal(cookie, null);
  }
  assert.equal((await run(dir, { method: 'POST', raw: 'not json' })).json.error, 'bad_mode');
  assert.equal((await run(dir, { method: 'POST', raw: JSON.stringify({ mode: 'dark', pad: 'x'.repeat(300) }) })).json.error, 'too_big');
  assert.equal(existsSync(join(dir, `${UID}.json`)), false);
});

test('a stored file that was tampered with is read as Auto', async () => {
  const dir = fresh();
  await run(dir, { method: 'POST', body: { mode: 'dark' } });
  writeFileSync(join(dir, `${UID}.json`), JSON.stringify({ mode: 'x; Domain=evil', at: '1; HttpOnly' }));
  const { json, cookie } = await run(dir);
  assert.equal(json.mode, 'auto');
  assert.equal(json.at, 0);
  assert.match(cookie, /^oss_appearance=auto\.0; /);
});

test('wrong key, a bad uid and other methods are refused', async () => {
  assert.equal((await run(fresh(), { key: 'nope' })).json.error, 'forbidden');
  assert.equal((await run(fresh(), { uid: '' })).json.error, 'bad_user');
  assert.equal((await run(fresh(), { uid: '../etc' })).json.error, 'bad_user');
  assert.equal((await run(fresh(), { method: 'DELETE' })).json.error, 'bad_method');
});

test('a DOMAIN that is not a plain host name gives a host-only cookie', async () => {
  for (const DOMAIN of ['', 'acme.example.com; HttpOnly', '.acme.example.com']) {
    const { cookie } = await run(fresh(), { env: { DOMAIN } });
    assert.equal(cookie, 'oss_appearance=auto.0; Path=/; Max-Age=31536000; Secure; SameSite=Lax', DOMAIN);
  }
});

test('after a change, n8n is asked in the background, and its answer is kept per app', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push({ url: req.url, secret: req.headers['x-provision-secret'], body: JSON.parse(b) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, apps: [
        { app: 'mattermost', label: 'Chat', status: 'applied', note: null, extra: 'dropped' },
        { app: 'plane', label: 'Projects', status: 'error', note: 'pm: 500' }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { COMPOSE_PROFILES: 'chat,pm,flows', PROVISION_WEBHOOK_SECRET: 'sek',
    APPEARANCE_APPLY_URL: `http://127.0.0.1:${server.address().port}/webhook/appearance-apply` };
  const dir = fresh();
  const { json } = await run(dir, { method: 'POST', body: { mode: 'light' }, env });
  assert.equal(json.mode, 'light');
  for (let i = 0; i < 50 && !existsSync(join(dir, `${UID}.applied.json`)); i++) await new Promise((r) => setTimeout(r, 100));
  server.close();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/webhook/appearance-apply');
  assert.equal(seen[0].secret, 'sek');
  assert.deepEqual(seen[0].body, { username: 'sam', email: 'sam@acme.example', mode: 'light', at: json.at, device: null, deviceOnly: false });
  const applied = (await run(dir, { env })).json.applied;
  assert.deepEqual(applied, { ok: true, at: json.at, apps: [
    { app: 'mattermost', label: 'Chat', status: 'applied', note: null },
    { app: 'plane', label: 'Projects', status: 'error', note: 'pm: 500' }] });
});

test('n8n down: the choice is still saved, and the answer says so', async () => {
  const dir = fresh();
  const env = { COMPOSE_PROFILES: 'flows', PROVISION_WEBHOOK_SECRET: 'sek', APPEARANCE_APPLY_URL: 'http://127.0.0.1:9/webhook/appearance-apply' };
  const { json } = await run(dir, { method: 'POST', body: { mode: 'dark' }, env });
  assert.equal(json.ok, true);
  for (let i = 0; i < 50 && !existsSync(join(dir, `${UID}.applied.json`)); i++) await new Promise((r) => setTimeout(r, 100));
  const applied = JSON.parse(readFileSync(join(dir, `${UID}.applied.json`), 'utf8'));
  assert.equal(applied.ok, false);
  assert.match(applied.error, /n8n didn't answer/);
});

test('no "flows" profile: n8n is never asked', async () => {
  const dir = fresh();
  const { json } = await run(dir, { method: 'POST', body: { mode: 'dark' }, env: { COMPOSE_PROFILES: 'chat', PROVISION_WEBHOOK_SECRET: 'sek', APPEARANCE_APPLY_URL: 'http://127.0.0.1:9/x' } });
  assert.equal(json.ok, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(existsSync(join(dir, `${UID}.applied.json`)), false);
});

test("the device's light or dark: kept without a new time, and with Auto n8n hears about it", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { seen.push(JSON.parse(b)); res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"apps":[]}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { COMPOSE_PROFILES: 'chat,flows', PROVISION_WEBHOOK_SECRET: 'sek', APPEARANCE_APPLY_URL: `http://127.0.0.1:${server.address().port}/webhook/appearance-apply` };
  const dir = fresh();
  const wait = async (n) => { for (let i = 0; i < 50 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 100)); };
  const chose = (await run(dir, { method: 'POST', body: { mode: 'auto', device: 'dark' }, env })).json;
  assert.equal(chose.device, 'dark');
  await wait(1);
  assert.deepEqual([seen[0].mode, seen[0].device, seen[0].deviceOnly], ['auto', 'dark', false]);
  // The device switches to light: same time (the cookie doesn't change), n8n told, device only.
  const r = await run(dir, { method: 'POST', body: { device: 'light' }, env });
  assert.deepEqual([r.json.mode, r.json.at, r.json.device], ['auto', chose.at, 'light']);
  assert.match(r.cookie, new RegExp(`oss_appearance=auto\\.${chose.at};`));
  await wait(2);
  assert.deepEqual([seen[1].mode, seen[1].device, seen[1].deviceOnly, seen[1].at], ['auto', 'light', true, chose.at]);
  // The same again: nothing to tell.
  await run(dir, { method: 'POST', body: { device: 'light' }, env });
  // With Dark chosen, the device is kept but nobody is told.
  await run(dir, { method: 'POST', body: { mode: 'dark' }, env });
  await wait(3);
  const n = seen.length;
  const kept = await run(dir, { method: 'POST', body: { device: 'dark' }, env });
  assert.deepEqual([kept.json.mode, kept.json.device], ['dark', 'dark']);
  await new Promise((res) => setTimeout(res, 400));
  server.close();
  assert.equal(seen.length, n);
  assert.equal(seen.filter((x) => x.deviceOnly).length, 1);
});

test('it keeps who has which email, lower-cased, for plain emails only', async () => {
  const dir = fresh();
  await run(dir, { env: { HTTP_X_AUTHENTIK_EMAIL: 'Sam@Acme.Example' } });
  assert.equal(readFileSync(join(dir, 'by-email', 'sam@acme.example'), 'utf8'), `${UID}\n`);
  await run(dir, { uid: 'z9y8x7', env: { HTTP_X_AUTHENTIK_EMAIL: 'sam@acme.example' } });
  assert.equal(readFileSync(join(dir, 'by-email', 'sam@acme.example'), 'utf8'), 'z9y8x7\n');
  for (const HTTP_X_AUTHENTIK_EMAIL of ['../x@acme.example', '.x@acme.example', 'x y@acme.example', 'no-at', 'a@b@c', 'x@']) {
    const d = fresh();
    const { json } = await run(d, { env: { HTTP_X_AUTHENTIK_EMAIL } });
    assert.equal(json.ok, true, HTTP_X_AUTHENTIK_EMAIL);
    assert.equal(existsSync(join(d, 'by-email')), false, HTTP_X_AUTHENTIK_EMAIL);
  }
});
