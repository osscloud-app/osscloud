// Runs stack/launcher/meetings.cgi as busybox httpd would, with a fake curl
// on PATH standing in for n8n. Needs sh, jq and grep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/meetings.cgi');
const KEY = 'test-key';
const FROM = '2026-11-23T08:00:00.000Z';
const TO = '2026-11-30T08:00:00.000Z';

// A fake curl: saves its headers file and request body, prints $FAKE_OUT.
function fakeCurl(out, status = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'meetings-'));
  writeFileSync(join(dir, 'curl'), `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -H) cp "\${2#@}" "${dir}/headers"; shift ;;
    --data-binary) cp "\${2#@}" "${dir}/body"; shift ;;
  esac
  shift
done
cat "${dir}/out"
exit ${status}
`);
  chmodSync(join(dir, 'curl'), 0o755);
  writeFileSync(join(dir, 'out'), typeof out === 'string' ? out : JSON.stringify(out));
  return dir;
}

function run(dir, { key = KEY, email = 'Pat@Example.com', query = `from=${FROM}&to=${TO}`, method = 'GET',
  profiles = 'booking,flows,assistant', secret = 'n8n-secret' } = {}) {
  const r = spawnSync('sh', [CGI], {
    env: {
      PATH: `${dir}:${process.env.PATH}`, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
      HTTP_X_AUTHENTIK_EMAIL: email, QUERY_STRING: query, REQUEST_METHOD: method,
      COMPOSE_PROFILES: profiles, MCP_N8N_SECRET: secret,
    },
  });
  const out = r.stdout.toString();
  const i = out.indexOf('\r\n\r\n');
  return { head: out.slice(0, i), json: JSON.parse(out.slice(i + 4)) };
}

const row = (o = {}) => ({
  uid: 'abc123', title: 'Product demo', startTime: '2026-11-26T23:00:00.000Z', endTime: '2026-11-26T23:30:00.000Z',
  location: 'integrations:zoom', video_url: 'https://zoom.us/j/123', guest: 'Sam Ortiz', ...o,
});

test('asks n8n for the signed-in person only, with the secret in a header file', () => {
  const dir = fakeCurl([row()]);
  const { json, head } = run(dir);
  assert.match(head, /Cache-Control: no-store/);
  assert.deepEqual(json, { ok: true, items: [{
    uid: 'abc123', title: 'Product demo', start: '2026-11-26T23:00:00.000Z', end: '2026-11-26T23:30:00.000Z',
    where: 'Zoom', join: 'https://zoom.us/j/123', guest: 'Sam Ortiz',
  }] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'body'), 'utf8')),
    { op: 'agenda', from: FROM, to: TO, host_email: 'pat@example.com' });
  assert.match(readFileSync(join(dir, 'headers'), 'utf8'), /^X-Assistant-Secret: n8n-secret$/m);
});

test('one row as an object, none as {}', () => {
  assert.equal(run(fakeCurl(row())).json.items.length, 1);
  assert.deepEqual(run(fakeCurl({})).json, { ok: true, items: [] });
});

test('places and join links', () => {
  const items = run(fakeCurl([
    row({ uid: 'a', location: 'integrations:google:meet', video_url: null }),
    row({ uid: 'b', location: 'https://meet.google.com/abc-defg-hij', video_url: null }),
    row({ uid: 'c', location: '+1 555 555 0100', video_url: null }),
    row({ uid: 'd', location: '123 Main St, Springfield', video_url: null, guest: null }),
    row({ uid: 'e', location: null, video_url: 'javascript:alert(1)' }),
    row({ uid: 'f', location: 'http://example.com/call', video_url: null }),
  ])).json.items;
  assert.deepEqual(items.map((m) => [m.uid, m.where, m.join, m.guest]), [
    ['a', 'Google Meet', null, 'Sam Ortiz'],
    ['b', 'Google Meet', 'https://meet.google.com/abc-defg-hij', 'Sam Ortiz'],
    ['c', 'Phone', null, 'Sam Ortiz'],
    ['d', '123 Main St, Springfield', null, null],
    ['e', null, null, 'Sam Ortiz'],
    ['f', 'Video call', null, 'Sam Ortiz'],
  ]);
});

test('wrong key, bad range or method: refused, n8n not asked', () => {
  const dir = fakeCurl([row()]);
  assert.equal(run(dir, { key: 'nope' }).json.error, 'forbidden');
  assert.equal(run(dir, { method: 'POST' }).json.error, 'bad_method');
  assert.equal(run(dir, { query: 'from=2026-11-23&to=2026-11-30' }).json.error, 'bad_request');
  assert.equal(run(dir, { query: `from=${TO}&to=${FROM}` }).json.error, 'bad_request');
  assert.equal(run(dir, { query: `from=${FROM}&to=2026-12-15T08:00:00.000Z` }).json.error, 'bad_request');
  assert.equal(run(fakeCurl([row()]), { query: `from=${FROM}&to=2026-12-07T08:00:00.000Z` }).json.ok, true);
  assert.equal(run(dir, { query: `from=${FROM}&to=${TO}%3Bx` }).json.error, 'bad_request');
  assert.equal(existsSync(join(dir, 'body')), false);
});

test('encoded colons in the times are read', () => {
  const q = `from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}`;
  assert.equal(run(fakeCurl([row()]), { query: q }).json.items.length, 1);
});

test('no Booking, n8n, assistant, secret or email: an empty list', () => {
  for (const opts of [{ profiles: 'flows,assistant' }, { profiles: 'booking,assistant' }, { profiles: 'booking,flows' },
    { secret: '' }, { email: '' }, { email: 'nobody' }]) {
    const dir = fakeCurl([row()]);
    assert.deepEqual(run(dir, opts).json, { ok: true, items: [] }, JSON.stringify(opts));
    assert.equal(existsSync(join(dir, 'body')), false);
  }
});

test('n8n down or answering junk: unavailable', () => {
  assert.equal(run(fakeCurl('', 7)).json.error, 'unavailable');
  assert.equal(run(fakeCurl('<html>')).json.error, 'unavailable');
});
