// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const alerts = require('../social/alerts.js');
const digest = require('../social/digest.js');
const wins = require('../social/wins.js');
const L = require('../social/lib.js');

const SECRET = 'whsec_test';
const settings = () => ({
  timezone: 'UTC',
  webhookSecret: SECRET,
  stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'social-flows-')),
  trypost: { url: 'http://social:80', host: 'social.acme.test', apiKey: 'key-1' },
  chat: { url: 'http://mattermost:8065', host: 'chat.acme.test', token: 'bot-1', channelId: 'ch-social', celebrationsChannelId: 'ch-cele', celebrationsBotId: 'bot-cele' },
});

// A fake for n8n's httpRequest: routes are 'METHOD /path' -> (opts) => body.
function fake(routes) {
  const calls = [];
  const request = async (o) => {
    const u = new URL(o.url);
    const key = `${o.method} ${u.pathname}`;
    calls.push({ key, query: Object.fromEntries(u.searchParams), body: o.body, headers: o.headers });
    const h = routes[key];
    if (!h) return { statusCode: 404, headers: {}, body: { error: 'no route ' + key } };
    return { statusCode: 200, headers: {}, body: await h({ query: Object.fromEntries(u.searchParams), body: o.body }) };
  };
  request.calls = calls;
  return request;
}
const sign = (raw) => crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
const said = (req) => req.calls.filter((c) => c.key === 'POST /api/v4/posts').map((c) => c.body);

const post = (over = {}) => ({
  id: 'p1', status: 'scheduled', platform: 'x', display_name: 'Acme on X', content: 'Our guide is out: https://acme.example/guide',
  scheduled_at: '2027-06-01T15:00:00+00:00', author: { id: 'u1', name: 'Pat Writer' }, platform_url: null, error_message: null, ...over,
});
const event = (type, data, id = 'ev-' + type) => JSON.stringify({ id, type, data, created_at: '2027-06-01T15:00:01+00:00' });

test('webhook: the signature must match the raw body', async () => {
  const s = settings();
  const req = fake({ 'POST /api/v4/posts': () => ({ id: 'm1' }) });
  const raw = event('post.published', post({ status: 'published' }));
  assert.ok(alerts.verify(SECRET, raw, sign(raw)));
  assert.ok(!alerts.verify(SECRET, raw + ' ', sign(raw)));
  await assert.rejects(alerts.onEvent({ settings: s, fs, request: req, raw, signature: 'nope' }), /bad signature/);
  await assert.rejects(alerts.onEvent({ settings: s, fs, request: req, raw, signature: undefined }), /bad signature/);
  assert.equal(said(req).length, 0);
});

test('webhook: published, failed and waiting for approval go to the channel once; other events are skipped', async () => {
  const s = settings();
  const req = fake({ 'POST /api/v4/posts': () => ({ id: 'm1' }) });
  const send = (raw) => alerts.onEvent({ settings: s, fs, request: req, raw, signature: sign(raw), now: Date.parse('2027-05-01T00:00:00Z') });

  const pub = event('post.published', post({ status: 'published', platform_url: 'https://x.example/acme/1' }));
  assert.equal((await send(pub)).kind, 'published');
  assert.equal((await send(pub)).skipped, 'already posted');
  const failed = await send(event('post.failed', post({ id: 'p2', status: 'failed', error_message: 'Token expired. Reconnect @channel.' })));
  assert.equal(failed.kind, 'failed');
  const waiting = await send(event('post.created', post({ id: 'p3', status: 'pending_approval' })));
  assert.equal(waiting.kind, 'approval');
  assert.equal((await send(event('post.created', post({ id: 'p4', status: 'draft' })))).skipped, 'post.created');
  assert.equal((await send(event('post.scheduled', post({ id: 'p5' })))).skipped, 'post.scheduled');

  const msgs = said(req);
  assert.equal(msgs.length, 3);
  assert.ok(msgs.every((m) => m.channel_id === 'ch-social'));
  assert.equal(msgs[0].message, ':white_check_mark: **Published** on **Acme on X** (X)\n> Our guide is out: https://acme.example/guide\n[See it on X](https://x.example/acme/1) · [Open in Social](https://social.acme.test/posts/p1/edit)');
  assert.match(msgs[1].message, /^:warning: \*\*Didn't publish\*\* on \*\*Acme on X\*\* \(X\): Token expired\. Reconnect @​channel\./);
  assert.match(msgs[2].message, /^:hourglass_flowing_sand: \*\*Waiting for approval\*\* on \*\*Acme on X\*\* \(X\), for Tue Jun 1, 15:00\n> Our guide/);
  assert.match(msgs[2].message, /Asked by Pat Writer · \[Review it in Social\]\(https:\/\/social\.acme\.test\/posts\/p3\/edit\)$/);
});

test('approval check: posts waiting for approval are announced once, again after they come back', async () => {
  const s = settings();
  let list = [post({ id: 'p7', status: 'pending_approval', scheduled_at: '2027-06-01 15:00:00', approval_requested_by: { name: 'Riley' } }), post({ id: 'p8', status: 'scheduled', scheduled_at: '2027-06-01 15:00:00' })];
  const req = fake({
    'GET /api/posts': () => ({ data: list, meta: { last_page: 1 } }),
    'POST /api/v4/posts': () => ({ id: 'm1' }),
  });
  const now = Date.parse('2027-05-01T00:00:00Z');
  assert.deepEqual(await alerts.pending({ settings: s, fs, request: req, now }), { posted: 1, waiting: 1 });
  assert.deepEqual(await alerts.pending({ settings: s, fs, request: req, now }), { posted: 0, waiting: 1 });
  assert.match(said(req)[0].message, /Asked by Riley/);
  list = [];
  await alerts.pending({ settings: s, fs, request: req, now: now + 11 * 60_000 });
  list = [post({ id: 'p7', status: 'pending_approval', scheduled_at: '2027-06-01 15:00:00' })];
  assert.equal((await alerts.pending({ settings: s, fs, request: req, now: now + 12 * 60_000 })).posted, 1);
});

test('approval check: a post announced from the webhook is not announced again', async () => {
  const s = settings();
  const req = fake({
    'GET /api/posts': () => ({ data: [post({ id: 'p9', status: 'pending_approval', scheduled_at: '2027-06-01 15:00:00' })], meta: { last_page: 1 } }),
    'POST /api/v4/posts': () => ({ id: 'm1' }),
  });
  const raw = event('post.created', post({ id: 'p9', status: 'pending_approval' }));
  await alerts.onEvent({ settings: s, fs, request: req, raw, signature: sign(raw) });
  assert.equal((await alerts.pending({ settings: s, fs, request: req })).posted, 0);
  assert.equal(said(req).length, 1);
});

test('digest: last week per channel and this week\'s posts, in the time zone', async () => {
  const s = settings();
  s.timezone = 'America/New_York';
  const now = Date.parse('2027-06-07T12:00:00Z');
  const req = fake({
    'GET /api/analytics': ({ query }) => {
      assert.deepEqual(query, { range: 'custom', start: '2027-05-31', end: '2027-06-06' });
      return { performance: [{ platform: 'linkedin-page', name: 'Acme', posts: { value: 2 }, reactions: { value: 30 }, comments: { value: 4 }, impressions: { value: 1200 }, clicks: { value: 18 } }] };
    },
    'GET /api/posts': () => ({
      data: [
        post({ id: 'a', status: 'scheduled', scheduled_at: '2027-06-08 13:00:00', content: 'Tuesday post' }),
        post({ id: 'b', status: 'pending_approval', scheduled_at: '2027-06-10 13:00:00', content: 'Thursday post', display_name: 'Acme on LinkedIn', platform: 'linkedin-page' }),
        post({ id: 'c', status: 'scheduled', scheduled_at: '2027-06-20 13:00:00', content: 'Later' }),
        post({ id: 'd', status: 'failed', scheduled_at: '2027-06-02 13:00:00' }),
        post({ id: 'e', status: 'published', scheduled_at: '2027-05-20 13:00:00' }),
      ],
      meta: { last_page: 1 },
    }),
    'POST /api/v4/posts': () => ({ id: 'm1' }),
  });
  const r = await digest.run({ settings: s, request: req, now });
  assert.equal(said(req)[0].message, r.text);
  assert.equal(r.text, [
    '#### Social: the week of Jun 7 to Jun 13',
    '',
    '**Last week (May 31 to Jun 6)**',
    '',
    '| Channel | Posts | Reactions | Comments | Impressions | Clicks |',
    '|---|--:|--:|--:|--:|--:|',
    '| Acme (LinkedIn) | 2 | 30 | 4 | 1200 | 18 |',
    '',
    ':warning: 1 post didn\'t publish: Acme on X.',
    '',
    '**This week**: 2 posts scheduled, 1 of them waiting for approval',
    '- Tue Jun 8, 09:00 · Acme on X · Tuesday post',
    '- Thu Jun 10, 09:00 · Acme on LinkedIn · waiting for approval · Thursday post',
    '',
    '[Open the calendar](https://social.acme.test/schedule/calendar)',
  ].join('\n'));
});

test('digest: no results yet', () => {
  const t = digest.compose({ settings: settings(), report: { performance: [] }, list: [], now: Date.parse('2027-06-07T12:00:00Z') });
  assert.match(t, /No results from the networks for last week\./);
  assert.match(t, /\*\*This week\*\*: 0 posts scheduled/);
});

test('wins: a finished "landed a sale" celebration becomes one idea', async () => {
  const s = settings();
  const now = Date.parse('2027-06-07T12:00:00Z');
  const posts = {
    a: { id: 'a', user_id: 'bot-cele', create_at: now - 10 * 60_000, delete_at: 0, type: '', message: '🏆 **Dana Lee** landed a sale · Globex, two-year plan\nSam and Pat joined in (5 presses)' },
    b: { id: 'b', user_id: 'bot-cele', create_at: now - 9 * 60_000, delete_at: 0, type: '', message: '🙌 **Sam** sent the team a high five' },
    c: { id: 'c', user_id: 'someone', create_at: now - 8 * 60_000, delete_at: 0, type: '', message: '🏆 **Fake** landed a sale' },
    d: { id: 'd', user_id: 'bot-cele', create_at: now - 30_000, delete_at: 0, type: '', message: '🏆 **Ray** landed a sale' },
  };
  const ideas = [];
  const req = fake({
    'GET /api/v4/channels/ch-cele/posts': () => ({ order: Object.keys(posts), posts }),
    'GET /api/idea-stages': () => [{ id: 'st1', name: 'To Do' }],
    'POST /api/ideas': ({ body }) => { ideas.push(body); return { id: 'i1' }; },
  });
  assert.deepEqual(await wins.run({ settings: s, fs, request: req, now }), { added: 1, seen: 3 });
  assert.deepEqual(ideas[0], {
    title: 'Share the win: Dana Lee landed a sale',
    body: 'Dana Lee landed a sale: Globex, two-year plan (Mon Jun 7).\n\nBefore posting about it, check that the customer is happy to be named.\n\nFrom the Celebrations channel in Chat.',
    idea_stage_id: 'st1',
  });
  assert.deepEqual(await wins.run({ settings: s, fs, request: req, now: now + 60_000 }), { added: 1, seen: 3 });
  assert.equal(ideas[1].title, 'Share the win: Ray landed a sale');
  assert.deepEqual(await wins.run({ settings: s, fs, request: req, now: now + 120_000 }), { added: 0, seen: 3 });
});

test('wins: off without a celebrations channel', async () => {
  const s = settings();
  s.chat.celebrationsChannelId = '';
  assert.deepEqual(await wins.run({ settings: s, fs, request: fake({}) }), { skipped: 'no celebrations channel' });
  assert.equal(wins.parse('🏆 **A B** landed a sale').who, 'A B');
  assert.equal(wins.parse('🍻 **A** raised a glass'), null);
});

test('times: weeks run Monday to Sunday in the time zone', () => {
  const w = L.week(Date.parse('2027-06-07T02:00:00Z'), 'America/New_York');
  assert.equal(w.from, '2027-05-31');
  assert.equal(new Date(w.start).toISOString(), '2027-05-31T04:00:00.000Z');
  assert.equal(L.local(Date.parse('2027-06-08T13:00:00Z'), 'America/New_York', Date.parse('2027-01-01T12:00:00Z')), 'Tue Jun 8, 09:00');
  assert.equal(L.local(Date.parse('2027-06-08T13:00:00Z'), 'America/New_York', Date.parse('2026-12-01T12:00:00Z')), 'Tue Jun 8 2027, 09:00');
});
