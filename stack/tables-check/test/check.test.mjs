// tables-check against a fake Teable and a fake Cloudflare siteverify.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeService, safeTarget, COOKIE, PASS_SECONDS, PASS_SUBMITS, PASS_UPLOADS } from '../check.mjs';

const KEYS = { siteKey: '1x00000000000000000000AA', secretKey: '1x0000000000000000000000000000000AA' };

// Teable's share API: shr_form is a form, shr_grid a grid, shr_pw needs a password.
function fakeFetch({ verify = true } = {}) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (url.startsWith('http://teable:3000/api/share/')) {
      const id = url.split('/')[5];
      if (id === 'shr_form') return Response.json({ view: { type: 'form' } });
      if (id === 'shr_grid') return Response.json({ view: { type: 'grid' } });
      if (id === 'shr_pw') return Response.json({ message: 'Unauthorized' }, { status: 401 });
      return Response.json({ message: 'Not found' }, { status: 404 });
    }
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json(verify ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] });
    }
    throw new Error('unexpected fetch ' + url);
  };
  f.calls = calls;
  return f;
}

async function serve(service) {
  const server = http.createServer((req, res) => service.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, { headers = {}, body } = {}) => {
    const res = await fetch(base + p, { method, headers, body, redirect: 'manual' });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  return { call, close: () => server.close() };
}

const page = (s, uri, cookie) => s.call('GET', '/check/page', { headers: { 'X-Forwarded-Uri': uri, ...(cookie ? { Cookie: cookie } : {}) } });
const submit = (s, cookie) => s.call('GET', '/check/submit', { headers: cookie ? { Cookie: cookie } : {} });
const upload = (s, uri, cookie) => s.call('GET', '/check/upload', { headers: { 'X-Forwarded-Uri': uri, ...(cookie ? { Cookie: cookie } : {}) } });
const verify = (s, token = 'XXXX.DUMMY.TOKEN.XXXX') => s.call('POST', '/.oss-check/verify', { headers: { 'Content-Type': 'application/json', 'X-Oss-Client-Ip': '198.51.100.7' }, body: JSON.stringify({ token }) });
const passCookie = (res) => res.headers.get('set-cookie').split(';')[0];

test('without both keys, everything goes through', async () => {
  for (const keys of [{}, { siteKey: KEYS.siteKey }, { secretKey: KEYS.secretKey }]) {
    const f = fakeFetch();
    const s = await serve(makeService({ ...keys, fetchImpl: f }));
    assert.equal((await page(s, '/share/shr_form/view')).status, 200);
    assert.equal((await submit(s)).status, 200);
    assert.equal((await upload(s, '/api/attachments/signature')).status, 200);
    assert.equal((await s.call('GET', '/.oss-check/?to=/share/shr_form/view')).status, 404);
    assert.equal(f.calls.length, 0);
    s.close();
  }
});

test('a form page without a pass goes to the check page', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch() }));
  const r = await page(s, '/share/shr_form/view?hideFields=x');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/.oss-check/?to=' + encodeURIComponent('/share/shr_form/view?hideFields=x'));
  s.close();
});

test('other shared views and unknown links open without the check', async () => {
  const f = fakeFetch();
  const s = await serve(makeService({ ...KEYS, fetchImpl: f }));
  assert.equal((await page(s, '/share/shr_grid/view')).status, 200);
  assert.equal((await page(s, '/share/shr_gone/view')).status, 200);
  assert.equal((await page(s, '/share/shr_grid/view')).status, 200);
  assert.equal(f.calls.filter((c) => c.url.includes('shr_grid')).length, 1, 'the view type is cached');
  s.close();
});

test('a view Tables won\'t describe (password) gets the check', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch() }));
  assert.equal((await page(s, '/share/shr_pw/view')).status, 302);
  s.close();
});

test('a passed check sets a pass that opens forms and allows submits', async () => {
  const f = fakeFetch();
  const s = await serve(makeService({ ...KEYS, fetchImpl: f }));
  assert.equal((await submit(s)).status, 403);
  const v = await verify(s);
  assert.equal(v.status, 200);
  const sc = v.headers.get('set-cookie');
  assert.match(sc, new RegExp(`^${COOKIE}=[^;]+; Path=/; Max-Age=${PASS_SECONDS}; HttpOnly; Secure; SameSite=None; Partitioned$`));
  const sent = f.calls.find((c) => c.url.includes('siteverify')).body;
  assert.equal(sent.secret, KEYS.secretKey);
  assert.equal(sent.response, 'XXXX.DUMMY.TOKEN.XXXX');
  assert.equal(sent.remoteip, '198.51.100.7');
  const cookie = passCookie(v);
  assert.equal((await page(s, '/share/shr_form/view', cookie)).status, 200);
  assert.equal((await submit(s, cookie)).status, 200);
  assert.equal(JSON.parse((await s.call('GET', '/.oss-check/status', { headers: { Cookie: cookie } })).text).pass, true);
  assert.equal(JSON.parse((await s.call('GET', '/.oss-check/status')).text).pass, false);
  s.close();
});

test('a failed check sets nothing', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch({ verify: false }) }));
  const v = await verify(s);
  assert.equal(v.status, 403);
  assert.equal(v.headers.get('set-cookie'), null);
  s.close();
});

test('bad tokens are refused before Cloudflare is asked', async () => {
  const f = fakeFetch();
  const s = await serve(makeService({ ...KEYS, fetchImpl: f }));
  assert.equal((await verify(s, '')).status, 400);
  assert.equal((await verify(s, 'x'.repeat(2049))).status, 400);
  assert.equal((await s.call('POST', '/.oss-check/verify', { body: 'not json' })).status, 400);
  assert.equal(f.calls.length, 0);
  s.close();
});

test('a pass allows a limited number of submits', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch() }));
  const cookie = passCookie(await verify(s));
  for (let i = 0; i < PASS_SUBMITS; i++) assert.equal((await submit(s, cookie)).status, 200);
  const r = await submit(s, cookie);
  assert.equal(r.status, 403);
  assert.match(JSON.parse(r.text).message, /reload this page/);
  s.close();
});

test('a pass expires, and forged or foreign passes count for nothing', async () => {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch(), now: () => t }));
  const cookie = passCookie(await verify(s));
  const [id, exp] = cookie.split('=')[1].split('.');
  assert.equal((await submit(s, `${COOKIE}=${id}.${Number(exp) + 9999}.${cookie.split('.')[2]}`)).status, 403, 'changed expiry');
  assert.equal((await submit(s, `${COOKIE}=${id}.${exp}.AAAA`)).status, 403, 'bad signature');
  const other = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch(), now: () => t }));
  assert.equal((await submit(other, cookie)).status, 403, 'another instance\'s pass');
  other.close();
  t += (PASS_SECONDS - 1) * 1000;
  assert.equal((await submit(s, cookie)).status, 200);
  t += 2000;
  assert.equal((await submit(s, cookie)).status, 403);
  assert.equal((await page(s, '/share/shr_form/view', cookie)).status, 302);
  s.close();
});

test('the check page returns only to a shared view on this host', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch() }));
  for (const to of ['https://evil.example/share/x/view', '//evil.example/share/x/view', '/api/table', '/share/x/view/../../admin', '']) {
    assert.equal((await s.call('GET', '/.oss-check/?to=' + encodeURIComponent(to))).status, 404, to);
  }
  const r = await s.call('GET', '/.oss-check/?to=' + encodeURIComponent('/share/shr_form/view?a="</script><b>'));
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'nonce-[^']+' https:\/\/challenges\.cloudflare\.com/);
  assert.ok(r.text.includes(`sitekey: "${KEYS.siteKey}"`));
  assert.ok(!r.text.includes('</script><b>'), 'the target is escaped in the page');
  s.close();
});

test('safeTarget', () => {
  assert.equal(safeTarget('/share/shrAbc_1-2/view'), '/share/shrAbc_1-2/view');
  assert.equal(safeTarget('/share/shrAbc/view/?x=1'), '/share/shrAbc/view/?x=1');
  assert.equal(safeTarget('/share/a/b/view'), null);
  assert.equal(safeTarget(null), null);
});

test('prune drops expired passes', async () => {
  let t = Date.parse('2026-01-01T00:00:00Z');
  const svc = makeService({ ...KEYS, fetchImpl: fakeFetch(), now: () => t });
  const s = await serve(svc);
  const cookie = passCookie(await verify(s));
  await submit(s, cookie);
  t += (PASS_SECONDS + 1) * 1000;
  svc.prune();
  assert.equal((await submit(s, cookie)).status, 403);
  s.close();
});

test('uploads need a pass, and each signature counts against its own limit', async () => {
  const s = await serve(makeService({ ...KEYS, fetchImpl: fakeFetch() }));
  const r = await upload(s, '/api/attachments/signature');
  assert.equal(r.status, 403);
  assert.match(JSON.parse(r.text).message, /add the file again/);
  assert.equal((await upload(s, '/api/attachments/notify/tok1')).status, 403);
  const cookie = passCookie(await verify(s));
  for (let i = 0; i < PASS_UPLOADS; i++) {
    assert.equal((await upload(s, '/api/attachments/signature', cookie)).status, 200);
    assert.equal((await upload(s, `/api/attachments/notify/tok${i}?filename=a.png`, cookie)).status, 200);
  }
  assert.equal((await upload(s, '/api/attachments/signature', cookie)).status, 403);
  assert.equal((await upload(s, '/api/attachments/notify/tokX', cookie)).status, 200);
  // Uploads don't use up submits.
  assert.equal((await submit(s, cookie)).status, 200);
  s.close();
});
