// Runs stack/launcher/rail.cgi as busybox httpd would (sh, CGI env,
// body on stdin), against a temporary RAIL_DIR. Needs sh and jq.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/rail.cgi');
const KEY = 'test-key';
const UID = 'a1b2c3d4e5';
const EMPTY = { ok: true, order: null, hidden: null, icons: null, at: 0 };

const fresh = () => join(mkdtempSync(join(tmpdir(), 'rail-')), 'rail');

function run(dir, { method = 'GET', body, key = KEY, uid = UID, raw, type = 'application/json' } = {}) {
  const data = raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body);
  const r = spawnSync('sh', [CGI], {
    input: data,
    env: {
      PATH: process.env.PATH, RAIL_DIR: dir, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
      PATH_INFO: `/${uid}`, REQUEST_METHOD: method, CONTENT_TYPE: type,
      CONTENT_LENGTH: String(Buffer.byteLength(data)),
    },
  });
  const out = r.stdout.toString();
  const i = out.indexOf('\r\n\r\n');
  return { head: out.slice(0, i), json: JSON.parse(out.slice(i + 4)) };
}

test('nothing saved: every field null, at 0, no cookie', () => {
  const { json, head } = run(fresh());
  assert.deepEqual(json, EMPTY);
  assert.doesNotMatch(head, /Set-Cookie/i);
});

test('a save is kept for this person only and read back', () => {
  const dir = fresh();
  const before = Math.floor(Date.now() / 1000);
  const body = { order: ['crm', 'chat', 'help-desk'], hidden: ['pm'], icons: 'mono' };
  const { json } = run(dir, { method: 'POST', body });
  assert.equal(json.ok, true);
  assert.ok(json.at >= before);
  assert.deepEqual(json, { ok: true, ...body, at: json.at });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, `${UID}.json`), 'utf8')), { ...body, at: json.at });
  assert.deepEqual(run(dir).json, json);
  assert.deepEqual(run(dir, { uid: 'z9y8x7' }).json, EMPTY);
});

test('fields left out keep their value; null clears one', () => {
  const dir = fresh();
  run(dir, { method: 'POST', body: { order: ['crm', 'chat'], icons: 'aurora' } });
  let { json } = run(dir, { method: 'POST', body: { hidden: ['chat'] } });
  assert.deepEqual([json.order, json.hidden, json.icons], [['crm', 'chat'], ['chat'], 'aurora']);
  ({ json } = run(dir, { method: 'POST', body: { icons: null, order: [] } }));
  assert.deepEqual([json.order, json.hidden, json.icons], [[], ['chat'], null]);
});

test('a later save always gets a later time, even in the same second', () => {
  const dir = fresh();
  const future = Math.floor(Date.now() / 1000) + 1000;
  run(dir, { method: 'POST', body: { icons: 'soft' } });
  writeFileSync(join(dir, `${UID}.json`), JSON.stringify({ order: null, hidden: null, icons: 'soft', at: future }));
  assert.equal(run(dir, { method: 'POST', body: { icons: 'neon' } }).json.at, future + 1);
});

test('reset removes the saved settings', () => {
  const dir = fresh();
  run(dir, { method: 'POST', body: { order: ['crm'], icons: 'brand' } });
  assert.deepEqual(run(dir, { method: 'POST', body: { action: 'reset' } }).json, EMPTY);
  assert.equal(existsSync(join(dir, `${UID}.json`)), false);
  assert.deepEqual(run(dir).json, EMPTY);
  assert.equal(run(dir, { method: 'POST', body: { action: 'wipe' } }).json.error, 'bad_request');
});

test('every icon style is accepted; anything else is refused', () => {
  const dir = fresh();
  for (const icons of ['apps', 'brand', 'accent2', 'soft', 'mono', 'aurora', 'neon']) {
    assert.equal(run(dir, { method: 'POST', body: { icons } }).json.icons, icons);
  }
  for (const icons of ['Mono', 'Accent2', 'accent-2', 'rainbow', '', 3, ['mono'], { s: 'mono' }]) {
    assert.equal(run(dir, { method: 'POST', body: { icons } }).json.error, 'bad_style', JSON.stringify(icons));
  }
  assert.equal(run(dir).json.icons, 'neon');
});

test('bad ids, repeats and too many ids are refused and change nothing', () => {
  const dir = fresh();
  const many = Array.from({ length: 65 }, (_, i) => `app-${i}`);
  for (const body of [
    { order: ['CRM'] }, { order: ['crm', 'crm'] }, { hidden: ['../x'] }, { hidden: [''] }, { order: ['a'.repeat(33)] },
    { order: [1] }, { order: 'crm' }, { hidden: { a: 'crm' } }, { order: many }, { hidden: ['crm', 'chat', 'crm'] },
  ]) {
    assert.equal(run(dir, { method: 'POST', body }).json.error, 'bad_ids', JSON.stringify(body).slice(0, 60));
  }
  assert.equal(run(dir, { method: 'POST', body: { order: many.slice(0, 64), hidden: ['a'.repeat(32)] } }).json.ok, true);
  assert.equal(run(fresh(), { method: 'POST', body: { order: many } }).json.error, 'bad_ids');
});

test('not JSON, an empty object, an array, or too much data is refused', () => {
  const dir = fresh();
  assert.equal(run(dir, { method: 'POST', raw: 'not json' }).json.error, 'bad_request');
  assert.equal(run(dir, { method: 'POST', body: {} }).json.error, 'bad_request');
  assert.equal(run(dir, { method: 'POST', body: ['crm'] }).json.error, 'bad_request');
  assert.equal(run(dir, { method: 'POST', body: { icons: 'mono' }, type: 'text/plain' }).json.error, 'bad_request');
  assert.equal(run(dir, { method: 'POST', raw: JSON.stringify({ icons: 'mono', pad: 'x'.repeat(9000) }) }).json.error, 'too_big');
  assert.equal(existsSync(join(dir, `${UID}.json`)), false);
});

test('wrong key, a bad uid and other methods are refused', () => {
  assert.equal(run(fresh(), { key: 'nope' }).json.error, 'forbidden');
  assert.equal(run(fresh(), { uid: '' }).json.error, 'bad_user');
  assert.equal(run(fresh(), { uid: '../etc' }).json.error, 'bad_user');
  assert.equal(run(fresh(), { uid: 'a'.repeat(129) }).json.error, 'bad_user');
  assert.equal(run(fresh(), { method: 'DELETE' }).json.error, 'bad_method');
});

test('a stored file that was tampered with reads as null field by field', () => {
  const dir = fresh();
  run(dir, { method: 'POST', body: { icons: 'mono' } });
  writeFileSync(join(dir, `${UID}.json`), JSON.stringify({ order: ['ok', 'BAD'], hidden: ['pm'], icons: 'x', at: '1' }));
  assert.deepEqual(run(dir).json, { ok: true, order: null, hidden: ['pm'], icons: null, at: 0 });
  writeFileSync(join(dir, `${UID}.json`), 'not json');
  assert.deepEqual(run(dir).json, EMPTY);
});
