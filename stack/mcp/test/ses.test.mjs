// SigV4 signing and the SES email check, against a fake fetch.

import test from 'node:test';
import assert from 'node:assert/strict';
import { sign, judge, makeEmailCheck } from '../lib/ses.mjs';

const KEY = 'AKIDEXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

test('sign matches the AWS SigV4 test suite (get-vanilla)', () => {
  const h = sign({ method: 'GET', host: 'example.amazonaws.com', path: '/', region: 'us-east-1', service: 'service', key: KEY, secret: SECRET, now: new Date('2015-08-30T12:36:00Z') });
  assert.equal(h['x-amz-date'], '20150830T123600Z');
  assert.equal(h.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, '
    + 'SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
});

const answer = (valid, ev = {}) => ({
  MailboxValidation: {
    IsValid: { ConfidenceVerdict: valid },
    Evaluations: Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, { ConfidenceVerdict: v }])),
  },
});

test('judge refuses low, throwaway and made-up addresses, and flags medium and role ones', () => {
  assert.deepEqual(judge(answer('HIGH')), { verdict: 'HIGH', refuse: null, risky: [] });
  assert.equal(judge(answer('LOW')).refuse, 'AWS says it is unlikely to be delivered');
  assert.equal(judge(answer('LOW', { IsDisposable: 'HIGH' })).refuse, 'throwaway address');
  assert.equal(judge(answer('MEDIUM', { IsRandomInput: 'HIGH' })).refuse, 'looks made up');
  assert.equal(judge(answer('HIGH', { IsDisposable: 'MEDIUM', IsRandomInput: 'LOW' })).refuse, null);
  assert.deepEqual(judge(answer('MEDIUM', { IsRoleAddress: 'HIGH' })).risky, ['might not be delivered', 'role address (like info@)']);
  assert.deepEqual(judge(answer('LOW', { IsRoleAddress: 'HIGH' })).risky, []);
  assert.deepEqual(judge(answer('HIGH', { IsRandomInput: 'MEDIUM' })).risky, ['might be made up']);
  assert.throws(() => judge({}), /no verdict/);
});

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, ...opts });
    const r = await handler(JSON.parse(opts.body).EmailAddress, calls.length);
    return { status: r.status || 200, text: async () => JSON.stringify(r.body || r) };
  };
  f.calls = calls;
  return f;
}

test('check posts a signed request to the region\'s SES endpoint', async () => {
  const f = fakeFetch(() => answer('HIGH'));
  const ec = makeEmailCheck({ key: KEY, secret: SECRET, region: 'eu-west-1', fetch: f });
  assert.deepEqual(await ec.check('ann@acme.example'), { verdict: 'HIGH', refuse: null, risky: [] });
  const c = f.calls[0];
  assert.equal(c.url, 'https://email.eu-west-1.amazonaws.com/v2/email/email-address-insights/');
  assert.equal(c.method, 'POST');
  assert.deepEqual(JSON.parse(c.body), { EmailAddress: 'ann@acme.example' });
  assert.match(c.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(c.headers.host, undefined);
});

test('check retries when throttled, then gives up with an error', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const once = fakeFetch((_e, n) => (n === 1 ? { status: 429, body: {} } : answer('HIGH')));
  assert.equal((await makeEmailCheck({ key: KEY, secret: SECRET, fetch: once, sleep }).check('a@acme.example')).verdict, 'HIGH');
  assert.deepEqual(waits, [500]);
  const always = fakeFetch(() => ({ status: 429, body: { message: 'slow down' } }));
  await assert.rejects(makeEmailCheck({ key: KEY, secret: SECRET, fetch: always, sleep }).check('a@acme.example'), /429/);
  assert.equal(always.calls.length, 4);
  const denied = fakeFetch(() => ({ status: 403, body: { message: 'not allowed' } }));
  await assert.rejects(makeEmailCheck({ key: KEY, secret: SECRET, fetch: denied, sleep }).check('a@acme.example'), /403/);
});

test('checkMany keeps the order and turns failures into { error }', async () => {
  let open = 0;
  let most = 0;
  const f = fakeFetch(async (email) => {
    open++; most = Math.max(most, open);
    await new Promise((r) => setTimeout(r, 2));
    open--;
    if (email.startsWith('x')) return { status: 500, body: {} };
    return answer(email.startsWith('low') ? 'LOW' : 'HIGH');
  });
  const list = Array.from({ length: 12 }, (_, i) => `u${i}@acme.example`).concat(['low@acme.example', 'x@acme.example']);
  const out = await makeEmailCheck({ key: KEY, secret: SECRET, fetch: f, retries: 0 }).checkMany(list);
  assert.equal(out.length, 14);
  assert.equal(out[0].verdict, 'HIGH');
  assert.equal(out[12].refuse, 'AWS says it is unlikely to be delivered');
  assert.match(out[13].error, /500/);
  assert.ok(most <= 5);
});
