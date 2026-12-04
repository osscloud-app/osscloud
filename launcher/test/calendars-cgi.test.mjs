// Runs stack/launcher/calendars.cgi as busybox httpd would, against a
// temporary CAL_DIR, with a fake curl on PATH standing in for the calendar
// servers. Needs sh, jq, awk, find and md5sum.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/calendars.cgi');
const KEY = 'test-key';
const UID = 'a1b2c3d4e5';
const URL1 = 'https://calendar.example.com/ical/abc123/private-xyz/basic.ics';
const Q = 'from=2026-11-23T05:00:00.000Z&to=2026-11-30T05:00:00.000Z';

const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0',
  'BEGIN:VEVENT', 'UID:old', 'SUMMARY:Last year', 'DTSTART:20251126T230000Z', 'DTEND:20251127T000000Z', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:dinner', 'SUMMARY:Family', '  dinner', 'DTSTART:20261126T233000Z', 'DTEND:20261127T013000Z', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:gym', 'SUMMARY:Gym', 'DTSTART:20250106T120000Z', 'DTEND:20250106T130000Z', 'RRULE:FREQ=WEEKLY', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:ended', 'SUMMARY:Ended', 'DTSTART:20250106T120000Z', 'DTEND:20250106T130000Z', 'RRULE:FREQ=WEEKLY;UNTIL=20250301T000000Z', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:trip', 'SUMMARY:Trip', 'DTSTART;VALUE=DATE:20261120', 'DTEND;VALUE=DATE:20261125', 'END:VEVENT',
  'END:VCALENDAR'].join('\r\n');

// A temp dir with a fake curl: writes $dir/body to -o, prints $dir/ip, counts calls.
function setup({ body = ICS, ip = '93.184.216.34', status = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calendars-'));
  writeFileSync(join(dir, 'curl'), `#!/bin/sh
echo x >> "${dir}/calls"
out=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; esac
  last=$1
  shift
done
echo "$last" > "${dir}/last-url"
[ ${status} -eq 0 ] || exit ${status}
cat "${dir}/body" > "$out"
cat "${dir}/ip"
`);
  chmodSync(join(dir, 'curl'), 0o755);
  writeFileSync(join(dir, 'body'), body);
  writeFileSync(join(dir, 'ip'), ip);
  return dir;
}
const calls = (dir) => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length : 0);

function run(dir, { method = 'GET', body, query = '', key = KEY, uid = UID } = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  const r = spawnSync('sh', [CGI], {
    input: data,
    env: {
      PATH: `${dir}:${process.env.PATH}`, CAL_DIR: join(dir, 'data'), LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
      PATH_INFO: `/${uid}`, REQUEST_METHOD: method, CONTENT_TYPE: 'application/json',
      CONTENT_LENGTH: String(Buffer.byteLength(data)), QUERY_STRING: query,
    },
  });
  const out = r.stdout.toString();
  const i = out.indexOf('\r\n\r\n');
  assert.ok(i > 0, r.stderr.toString());
  return JSON.parse(out.slice(i + 4));
}
const post = (dir, body, opts) => run(dir, { method: 'POST', body, ...opts });

test('nothing saved: Booking meetings shown, no calendars', () => {
  assert.deepEqual(run(setup()), { ok: true, bookings: true, feeds: [] });
});

test('add a calendar: checked first, kept for this person, address never shown', () => {
  const dir = setup();
  const r = post(dir, { action: 'add', name: ' Family ', url: URL1.replace('https://', 'webcal://') });
  assert.equal(r.ok, true);
  assert.equal(r.feeds.length, 1);
  const [f] = r.feeds;
  assert.match(f.id, /^[a-z0-9]{12}$/);
  assert.deepEqual({ ...f, id: '' }, { id: '', name: 'Family', hidden: false, host: 'calendar.example.com' });
  assert.equal(readFileSync(join(dir, 'last-url'), 'utf8').trim(), URL1);
  assert.equal(JSON.stringify(run(dir)).includes('private-xyz'), false);
  assert.equal(statSync(join(dir, 'data', `${UID}.json`)).mode & 0o777, 0o600);
  assert.deepEqual(run(dir, { uid: 'z9y8x7' }).feeds, []);
});

test("a range: each shown calendar's events near it, unfolded", () => {
  const dir = setup();
  post(dir, { action: 'add', name: 'Family', url: URL1 });
  const [f] = run(dir, { query: Q }).feeds;
  const uids = [...f.ics.matchAll(/^UID:(.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(uids, ['dinner', 'gym', 'trip']);
  assert.match(f.ics, /^SUMMARY:Family dinner$/m);
});

test('fetched at most every 10 minutes, every minute on refresh', () => {
  const dir = setup();
  post(dir, { action: 'add', name: 'Family', url: URL1 });
  assert.equal(calls(dir), 1);
  run(dir, { query: Q });
  assert.equal(calls(dir), 1);
  run(dir, { query: `${Q}&refresh=1` });
  assert.equal(calls(dir), 1);
  const cache = join(dir, 'data', 'cache', readdirSync(join(dir, 'data', 'cache'))[0]);
  const ago = (min) => { const t = new Date(Date.now() - min * 60_000); utimesSync(cache, t, t); };
  ago(3);
  run(dir, { query: Q });
  assert.equal(calls(dir), 1);
  run(dir, { query: `${Q}&refresh=1` });
  assert.equal(calls(dir), 2);
  ago(11);
  run(dir, { query: Q });
  assert.equal(calls(dir), 3);
});

test('a calendar server that stops answering: the last copy, or an error', () => {
  const dir = setup();
  post(dir, { action: 'add', name: 'Family', url: URL1 });
  writeFileSync(join(dir, 'body'), 'not a calendar');
  const cache = join(dir, 'data', 'cache', readdirSync(join(dir, 'data', 'cache'))[0]);
  const t = new Date(Date.now() - 11 * 60_000);
  utimesSync(cache, t, t);
  assert.match(run(dir, { query: Q }).feeds[0].ics, /UID:dinner/);
  writeFileSync(cache, '');
  utimesSync(cache, t, t);
  assert.equal(run(dir, { query: Q }).feeds[0].error, 'unavailable');
});

test('hide, show and remove a calendar; hidden ones are not fetched', () => {
  const dir = setup();
  const id = post(dir, { action: 'add', name: 'Family', url: URL1 }).feeds[0].id;
  assert.equal(post(dir, { action: 'hide', id, hidden: true }).feeds[0].hidden, true);
  const [f] = run(dir, { query: Q }).feeds;
  assert.equal(f.hidden, true);
  assert.equal('ics' in f, false);
  assert.equal(post(dir, { action: 'hide', id, hidden: false }).feeds[0].hidden, false);
  assert.deepEqual(post(dir, { action: 'remove', id }).feeds, []);
  assert.deepEqual(readdirSync(join(dir, 'data', 'cache')), []);
  assert.equal(post(dir, { action: 'remove', id }).error, 'not_found');
});

test('Booking meetings can be hidden and shown again', () => {
  const dir = setup();
  assert.equal(post(dir, { action: 'bookings', shown: false }).bookings, false);
  assert.equal(run(dir).bookings, false);
  assert.equal(post(dir, { action: 'bookings', shown: true }).bookings, true);
});

test('bad addresses, private servers and non-calendars are refused and not saved', () => {
  for (const url of ['http://calendar.example.com/a.ics', 'https://localhost/a.ics', 'https://10.0.0.5/a.ics', 'https://n8n:5678/x',
    'ftp://example.com/a.ics', 'https://example.com/a b.ics', '']) {
    const dir = setup();
    assert.equal(post(dir, { action: 'add', name: 'X', url }).error, 'bad_url', url);
    assert.equal(calls(dir), 0, url);
  }
  for (const ip of ['10.1.2.3', '172.20.0.4', '192.168.1.1', '127.0.0.1', '169.254.169.254', '::1', 'fd00::1', '']) {
    const dir = setup({ ip });
    assert.equal(post(dir, { action: 'add', name: 'X', url: URL1 }).error, 'bad_feed', ip);
  }
  const html = setup({ body: '<html>Sign in</html>' });
  assert.equal(post(html, { action: 'add', name: 'X', url: URL1 }).error, 'bad_feed');
  const down = setup({ status: 22 });
  assert.equal(post(down, { action: 'add', name: 'X', url: URL1 }).error, 'bad_feed');
  assert.deepEqual(run(down).feeds, []);
});

test('names, repeats and the limit of 5', () => {
  const dir = setup();
  assert.equal(post(dir, { action: 'add', name: '', url: URL1 }).error, 'bad_name');
  assert.equal(post(dir, { action: 'add', name: 'x'.repeat(41), url: URL1 }).error, 'bad_name');
  for (let i = 0; i < 5; i++) assert.equal(post(dir, { action: 'add', name: `C${i}`, url: `${URL1}?n=${i}` }).ok, true);
  assert.equal(post(dir, { action: 'add', name: 'C0', url: `${URL1}?n=0` }).error, 'too_many');
  const two = setup();
  post(two, { action: 'add', name: 'A', url: URL1 });
  assert.equal(post(two, { action: 'add', name: 'B', url: URL1 }).error, 'duplicate');
});

test('wrong key, bad uid, bad range or method are refused', () => {
  const dir = setup();
  assert.equal(run(dir, { key: 'nope' }).error, 'forbidden');
  assert.equal(run(dir, { uid: '../x' }).error, 'bad_user');
  assert.equal(run(dir, { query: 'from=2026-11-23&to=2026-11-30' }).error, 'bad_request');
  assert.equal(run(dir, { query: 'from=2026-11-23T05:00:00Z&to=2026-12-23T05:00:00Z' }).error, 'bad_request');
  assert.equal(run(dir, { query: 'from=2026-11-23T05:00:00Z&to=2026-12-07T05:00:00Z' }).ok, true);
  assert.equal(run(dir, { method: 'PUT' }).error, 'bad_method');
  assert.equal(post(dir, { action: 'nope' }).error, 'bad_request');
});
