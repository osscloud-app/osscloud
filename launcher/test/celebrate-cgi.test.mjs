// Runs stack/launcher/celebrate.cgi as busybox httpd would (sh, CGI env,
// body on stdin), against a temporary CELEBRATE_DIR, with a fixed clock and
// a stand-in curl that records chat calls. Needs sh and jq.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/celebrate.cgi');
const KEY = 'test-key';
const T0 = 1_800_000_000;

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'celebrate-'));
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  const log = join(dir, 'curl.log');
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
url=""; data=""; method=""
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method=$2; shift ;;
    --data-binary) data=$2; shift ;;
    -H|-m) shift ;;
    http*) url=$1 ;;
  esac
  shift
done
printf '%s %s %s\\n' "$method" "$url" "$data" >> "${log}"
[ "$method" = POST ] && printf '{"id":"post0000abcd"}'
exit 0
`);
  chmodSync(join(bin, 'curl'), 0o755);
  return { dir, bin, log };
}

function run(ctx, { method = 'GET', body, key = KEY, uid = 'u1', name = 'Ana', now = T0, query = '', chat = false } = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  const env = {
    PATH: `${ctx.bin}:${process.env.PATH}`, CELEBRATE_DIR: ctx.dir, CELEBRATE_NOW: String(now),
    LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key, PATH_INFO: `/${uid}`, HTTP_X_AUTHENTIK_NAME: name,
    REQUEST_METHOD: method, CONTENT_TYPE: 'application/json', CONTENT_LENGTH: String(Buffer.byteLength(data)),
    QUERY_STRING: query, TZ: 'UTC',
  };
  if (chat) Object.assign(env, { CELEBRATE_CHAT_TOKEN: 'tok', CELEBRATE_CHAT_CHANNEL_ID: 'chan1', CELEBRATE_CHAT_URL: 'http://chat.test' });
  const r = spawnSync('sh', [CGI], { input: data, env });
  const out = r.stdout.toString();
  const i = out.indexOf('\r\n\r\n');
  assert.ok(i > 0, `no reply: ${out} ${r.stderr}`);
  return JSON.parse(out.slice(i + 4));
}
const press = (ctx, kind, opts = {}) => run(ctx, { method: 'POST', body: { action: 'press', kind }, ...opts });
const calls = (ctx) => (existsSync(ctx.log) ? readFileSync(ctx.log, 'utf8').trim().split('\n') : []);

test('nothing yet: no live celebration, none today', () => {
  const r = run(fresh());
  assert.deepEqual(r, { ok: true, now: T0, today: 0, live: null, joins: [], missed: [] });
});

test('a press starts a celebration; a press within 60 s joins it', () => {
  const ctx = fresh();
  const a = press(ctx, 'sale');
  assert.equal(a.started, true);
  assert.equal(a.live.by, 'Ana');
  assert.equal(a.live.kind, 'sale');
  assert.equal(a.live.mine, true);
  assert.equal(a.today, 1);
  const b = press(ctx, 'five', { uid: 'u2', name: 'Lee', now: T0 + 30 });
  assert.equal(b.started, false);
  assert.equal(b.live.id, a.live.id);
  assert.equal(b.live.presses, 2);
  assert.equal(b.live.mine, false);
  assert.deepEqual(b.joins, [{ seq: b.seq, name: 'Lee', kind: 'five', mine: true }]);
  assert.deepEqual(b.live.people, [{ name: 'Ana', n: 1 }, { name: 'Lee', n: 1 }]);
  assert.equal(b.today, 1);
});

test('after 60 s a press starts a new one and today counts both', () => {
  const ctx = fresh();
  press(ctx, 'sale');
  const r = press(ctx, 'cheers', { now: T0 + 61 });
  assert.equal(r.started, true);
  assert.equal(r.live.kind, 'cheers');
  assert.equal(r.today, 2);
});

test('after returns only newer joins, at most 60', () => {
  const ctx = fresh();
  press(ctx, 'sale');
  let last;
  for (let i = 0; i < 70; i++) last = press(ctx, 'fire', { uid: `p${i}`, name: `P${i}`, now: T0 + 1 });
  const all = run(ctx, { now: T0 + 2 });
  assert.equal(all.joins.length, 60);
  assert.equal(all.joins.at(-1).seq, last.seq);
  const some = run(ctx, { now: T0 + 2, query: `after=${last.seq - 3}` });
  assert.deepEqual(some.joins.map((j) => j.seq), [last.seq - 2, last.seq - 1, last.seq]);
  assert.equal(some.live.presses, 71);
});

test('4 presses a second and 120 per celebration for each person', () => {
  const ctx = fresh();
  press(ctx, 'sale', { uid: 'starter' });
  for (let i = 0; i < 4; i++) assert.equal(press(ctx, 'five', { now: T0 + 1 }).ok, true);
  assert.equal(press(ctx, 'five', { now: T0 + 1 }).error, 'too_fast');
  assert.equal(press(ctx, 'five', { now: T0 + 2 }).ok, true);
  const ctx2 = fresh();
  press(ctx2, 'sale', { uid: 'starter' });
  for (let i = 0; i < 120; i++) press(ctx2, 'five', { now: T0 + 1 + Math.floor(i / 4) });
  assert.equal(press(ctx2, 'five', { now: T0 + 40 }).error, 'limit');
  assert.equal(run(ctx2, { now: T0 + 40 }).live.presses, 121);
});

test('only the starter may add a note, within 15 s, up to 80 characters', () => {
  const ctx = fresh();
  const { live } = press(ctx, 'sale');
  const note = (opts) => run(ctx, { method: 'POST', body: { action: 'note', id: live.id, note: '  Globex, two-year deal ' }, ...opts });
  assert.equal(note({ uid: 'u2' }).error, 'forbidden');
  assert.equal(note({ now: T0 + 16 }).error, 'too_late');
  assert.equal(run(ctx, { method: 'POST', body: { action: 'note', id: live.id, note: 'x'.repeat(81) } }).error, 'bad_note');
  assert.equal(note({ now: T0 + 5 }).live.note, 'Globex, two-year deal');
  assert.equal(run(ctx, { method: 'POST', body: { action: 'note', id: 'nope', note: 'x' } }).error, 'not_found');
});

test('unknown kinds and actions are refused, and nothing is stored', () => {
  const ctx = fresh();
  assert.equal(press(ctx, 'party').error, 'bad_kind');
  assert.equal(run(ctx, { method: 'POST', body: { action: 'wipe' } }).error, 'bad_request');
  assert.equal(existsSync(join(ctx.dir, 'celebrate.json')), false);
});

test('no key, no uid or a bad method is refused', () => {
  const ctx = fresh();
  assert.equal(run(ctx, { key: 'wrong' }).error, 'forbidden');
  assert.equal(run(ctx, { uid: '' }).error, 'bad_user');
  assert.equal(run(ctx, { method: 'DELETE' }).error, 'bad_method');
});

test('finished celebrations since a time are listed as missed, with their joins', () => {
  const ctx = fresh();
  press(ctx, 'sale');
  press(ctx, 'five', { uid: 'u2', name: 'Lee', now: T0 + 5 });
  press(ctx, 'fire', { now: T0 + 100 });
  const r = run(ctx, { now: T0 + 130, query: `since=${T0 - 1}` });
  assert.equal(r.missed.length, 1);
  assert.equal(r.missed[0].kind, 'sale');
  assert.deepEqual(r.missed[0].joins, [{ name: 'Lee', kind: 'five' }]);
  assert.equal(run(ctx, { now: T0 + 200, query: `since=${T0 + 50}` }).missed.length, 1);
  assert.equal(run(ctx, { now: T0 + 200, query: `since=${T0 + 100}` }).missed.length, 0);
  assert.equal(run(ctx, { now: T0 + 90_000 }).today, 0);
});

test('without chat settings nothing is posted', () => {
  const ctx = fresh();
  press(ctx, 'sale');
  press(ctx, 'five', { uid: 'u2', name: 'Lee', now: T0 + 10 });
  assert.deepEqual(calls(ctx), []);
});

test('chat: posted on start, edited at most every 5 s and once more at the end', () => {
  const ctx = fresh();
  const { live } = press(ctx, 'sale', { chat: true });
  let c = calls(ctx);
  assert.equal(c.length, 1);
  assert.match(c[0], /^POST http:\/\/chat\.test\/api\/v4\/posts /);
  assert.equal(JSON.parse(c[0].split(' ').slice(2).join(' ')).message, '🏆 **Ana** landed a sale');
  assert.equal(JSON.parse(c[0].split(' ').slice(2).join(' ')).channel_id, 'chan1');

  run(ctx, { method: 'POST', body: { action: 'note', id: live.id, note: 'Globex' }, now: T0 + 2, chat: true });
  press(ctx, 'five', { uid: 'u2', name: 'Lee', now: T0 + 3, chat: true });
  assert.equal(calls(ctx).length, 1);
  press(ctx, 'five', { uid: 'u3', name: 'Kim', now: T0 + 6, chat: true });
  c = calls(ctx);
  assert.equal(c.length, 2);
  assert.match(c[1], /^PUT http:\/\/chat\.test\/api\/v4\/posts\/post0000abcd\/patch /);
  assert.equal(JSON.parse(c[1].split(' ').slice(2).join(' ')).message, '🏆 **Ana** landed a sale · Globex\nLee and Kim joined in (3 presses)');

  press(ctx, 'cheers', { uid: 'u4', name: 'Jo', now: T0 + 8, chat: true });
  press(ctx, 'fire', { uid: 'u5', name: 'Omar', now: T0 + 9, chat: true });
  assert.equal(calls(ctx).length, 2);
  run(ctx, { now: T0 + 61, chat: true });
  c = calls(ctx);
  assert.equal(c.length, 3);
  assert.equal(JSON.parse(c[2].split(' ').slice(2).join(' ')).message, '🏆 **Ana** landed a sale · Globex\nLee, Kim and 2 others joined in (5 presses)');
  run(ctx, { now: T0 + 70, chat: true });
  assert.equal(calls(ctx).length, 3);
});

test('a broken state file is treated as empty', () => {
  const ctx = fresh();
  writeFileSync(join(ctx.dir, 'celebrate.json'), 'not json');
  assert.equal(run(ctx).ok, true);
  assert.equal(press(ctx, 'sale').started, true);
});
