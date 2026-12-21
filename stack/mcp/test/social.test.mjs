// Social tools against a fake TryPost: each person's sign-in, the numbered
// lists, approvals, edits and what they refuse.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApps } from '../lib/apps.mjs';
import { access } from '../lib/auth.mjs';
import { norm, score, tagLinks, utmSource, slug, iso, parseWhen, weekOf } from '../lib/social.mjs';
import { visible, TOOLS } from '../tools/index.mjs';
import { handle, IMAGES } from '../lib/rpc.mjs';
import { fakeRequest, user } from './helpers.mjs';

const baseEnv = () => ({
  MCP_HOST: 'mcp.acme.test', SOCIAL_HOST: 'social.acme.test', COMPOSE_PROFILES: 'flows,social',
  MCP_SOCIAL_KEY: 'k'.repeat(48), AUDIT_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-social-')),
});

// A small TryPost: channels, posts, labels, notes, ideas, its approval rules and OAuth.
function fakeTryPost({ approver = true, sse = false } = {}) {
  const accounts = [
    { id: 'sx', platform: 'x', display_name: 'Acme on X', username: 'acme', status: 'connected', max_content_length: 280, has_posting_schedule: true, timezone: 'UTC' },
    { id: 'sl', platform: 'linkedin-page', display_name: 'Acme on LinkedIn', username: 'acme-co', status: 'connected', max_content_length: 3000, has_posting_schedule: false, timezone: 'UTC' },
    { id: 'sf', platform: 'facebook', display_name: 'Acme on Facebook', username: null, status: 'connected', max_content_length: 10000, has_posting_schedule: false, timezone: 'UTC' },
  ];
  const s = {
    me: { is_admin: false, requires_approval: !approver, publishes_directly: approver },
    tokens: new Set(), refresh: new Set(), labels: [], notes: [], calls: [], accounts,
    slots: ['2027-06-02T16:00:00Z', '2027-06-03T16:00:00Z'],
    stages: [{ id: 'st1', name: 'To Do', ideas_count: 1 }, { id: 'st2', name: 'In Progress', ideas_count: 0 }],
    ideas: [{ id: 'i1', idea_stage_id: 'st1', title: 'Customer story', body: 'Ask Globex for a quote.', created_at: '2027-04-01 10:00:00' }],
    posts: [
      { id: 'p1', post_group_id: 'g1', status: 'pending_approval', platform: 'x', display_name: 'Acme on X', social_account: { id: 'sx' }, content: 'Our “Planning Guide” is live!  Read it: https://acme.example/guide', media: [], scheduled_at: '2027-06-01 15:00:00', labels: [], author: { name: 'Sam' }, approval_requested_by: { name: 'Sam' } },
      { id: 'p2', post_group_id: 'g1', status: 'pending_approval', platform: 'linkedin-page', display_name: 'Acme on LinkedIn', social_account: { id: 'sl' }, content: 'We wrote a guide to planning a month of posts.', media: [], scheduled_at: '2027-06-01 15:00:00', labels: [], author: { name: 'Sam' } },
      { id: 'p3', post_group_id: 'g3', status: 'scheduled', platform: 'facebook', display_name: 'Acme on Facebook', social_account: { id: 'sf' }, content: 'Spring opening hours: 9 to 5, Monday to Saturday.', media: [], scheduled_at: '2027-05-01 09:00:00', labels: [], author: { name: 'Alex' } },
      { id: 'p4', post_group_id: 'g4', status: 'published', platform: 'x', display_name: 'Acme on X', social_account: { id: 'sx' }, content: 'Old news about the launch party.', media: [], scheduled_at: null, labels: [] },
    ],
  };
  const post = (id) => s.posts.find((p) => p.id === id);
  let made = 0;
  const ok = (v) => ({ result: { content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v } });
  const err = (t) => ({ result: { content: [{ type: 'text', text: t }], isError: true } });
  const tools = {
    'get-workspace-tool': () => ok({ name: 'Acme', me: s.me }),
    'list-labels-tool': () => ok({ labels: s.labels }),
    'create-label-tool': (a) => { const l = { id: 'l' + (s.labels.length + 1), name: a.name, color: a.color }; s.labels.push(l); return ok(l); },
    'list-posts-tool': (a) => ok({
      posts: s.posts.filter((p) => (!a.status || p.status === a.status) && (!a.labels || p.labels.some((l) => a.labels.includes(l.id)))),
      current_page: 1, last_page: 1,
    }),
    'get-post-tool': (a) => (post(a.post_id) ? ok(post(a.post_id)) : err('Post not found.')),
    'create-post-note-tool': (a) => { s.notes.push(a); return ok({ id: 'n' + s.notes.length }); },
    'approve-post-tool': (a) => {
      const p = post(a.post_id);
      if (!s.me.publishes_directly) return err('You are not allowed to approve posts.');
      if (p.status !== 'pending_approval') return err('This post is no longer waiting for approval.');
      p.status = 'scheduled'; p.approved_by = { name: 'me' };
      return ok(p);
    },
    'reject-post-tool': (a) => { const p = post(a.post_id); p.status = 'draft'; return ok(p); },
    'update-post-tool': (a) => {
      const p = post(a.post_id);
      if (['published', 'publishing'].includes(p.status)) return err('This post can no longer be edited.');
      if (a.content !== undefined) p.content = a.content;
      if (a.label_ids) p.labels = a.label_ids.map((id) => s.labels.find((l) => l.id === id));
      if (a.status) p.status = a.status === 'scheduled' && !s.me.publishes_directly ? 'pending_approval' : a.status;
      if (a.scheduled_at) p.scheduled_at = a.scheduled_at.replace('T', ' ').replace('Z', '');
      if (a.queue) { p.scheduled_at = s.slots[0].replace('T', ' ').replace('Z', ''); p.schedule_mode = 'queue'; }
      return ok(p);
    },
    'list-social-accounts-tool': () => ok({ social_accounts: s.accounts, current_page: 1, last_page: 1 }),
    'create-posts-tool': (a) => {
      const group = 'g' + (100 + made);
      const posts = a.destinations.map((d) => {
        const acct = s.accounts.find((x) => x.id === d.social_account_id);
        made += 1;
        const p = {
          id: 'n' + made, post_group_id: group, status: a.status, platform: acct.platform, display_name: acct.display_name,
          social_account: acct, content: d.content ?? a.content, scheduled_at: null, labels: [], author: { name: 'Jane Doe' },
          media: (d.media || []).map((m, i) => ({ id: `m${made}-${i}`, url: m.url, type: 'image' })),
        };
        s.posts.push(p);
        return p;
      });
      return ok({ posts });
    },
    'preview-post-tool': (a) => {
      const p = post(a.post_id);
      return ok({ post_id: p.id, original_content: p.content, sanitized_content: p.content, sanitized_length: [...p.content].length, max_content_length: (p.social_account || {}).max_content_length });
    },
    'list-free-slots-tool': (a) => ok({ slots: a.account_id === 'sx' ? s.slots : [] }),
    'get-analytics-report-tool': () => ok({
      range: { start: '2027-05-25', end: '2027-05-31' },
      bounds: { min: '2027-05-25', max: '2027-05-31' },
      previous_range: { start: '2027-05-18', end: '2027-05-24' },
      summary: { posts: { value: 3, previous: 2, change: 50 }, reactions: { value: 12, previous: 8, change: 50 } },
      followers: { accounts: [{ name: 'Acme on X', series: [1, 2, 3] }] },
      top_posts: { reactions: [{ id: 'pub1', excerpt: 'Our guide is live', permalink: 'https://x.example/acme/1', avatar_url: 'https://cdn.example/a.png', reactions: { value: 9 } }], comments: [] },
      performance: [{ platform: 'x', name: 'Acme on X', username: 'acme', avatar_url: 'https://cdn.example/a.png', posts: { value: 3 }, reactions: { value: 12 }, comments: { value: 2 }, impressions: { value: 900 }, clicks: { value: 15 }, engagement_rate: { value: 1.6 } }],
    }),
    'get-channel-insights-tool': (a) => ok({
      filters: { range: a.range, sort: a.sort || 'reactions' },
      available_metrics: ['reactions', 'comments', 'impressions'],
      summary: { reactions: { value: 12, previous: 4, change: 200 } },
      metric_series: { reactions: [1, 2, 3] },
    }),
    'list-channel-publications-tool': () => ok({
      publications: [{ id: 'pub1', rank: 1, post_id: 'p4', excerpt: 'Old news about the launch party.', thumbnail_url: 'https://cdn.example/t.jpg', permalink: 'https://x.example/acme/4', published_at: '2027-05-26T10:00:00Z', metrics: { reactions: 9, comments: 1 } }],
      total: 1, per_page: 10, current_page: 1, last_page: 1,
    }),
    'get-post-metrics-tool': (a) => (post(a.post_id) ? ok({ metrics: { reactions: 9, comments: 1, reach: 400 }, synced_at: '2027-05-27T00:00:00Z' }) : err('Post not found.')),
    'list-idea-stages-tool': () => ok({ stages: s.stages }),
    'list-ideas-tool': (a) => ok({ ideas: s.ideas.filter((i) => !a.stages || a.stages.includes(i.idea_stage_id)), current_page: 1, last_page: 1 }),
    'create-idea-tool': (a) => { const i = { id: 'i' + (s.ideas.length + 1), title: a.title, body: a.body, idea_stage_id: a.idea_stage_id || null, created_at: '2027-05-01 10:00:00' }; s.ideas.unshift(i); return ok(i); },
    'request-media-upload-tool': () => {
      const t = `00000000-0000-4000-8000-${String(s.uploads.length + 1).padStart(12, '0')}`;
      return ok({ upload_token: t, upload_url: `https://${s.uploadHost}/api/uploads/${t}?expires=1800000000&workspace_id=w1&signature=sig`, field_name: 'media', expires_at: '2027-06-01T00:00:00Z' });
    },
  };
  s.uploads = [];
  s.renders = [];
  s.uploadHost = 'social.acme.test';
  s.brand = { company: 'Acme', brand: { color: '#0e7490', font: 'system', radius: 'rounded', logo: true }, voice: { about: 'Acme makes planning tools.' }, voice_prompt: 'Brand voice for Acme. Tone: warm.', ai_pictures: true, ai_left_today: 5, kinds: { tip: {} }, sizes: { square: '1080x1080' } };
  const jpeg = (n) => Buffer.from(`jpeg-${n}`).toString('base64');
  const req = fakeRequest({
    'GET /brand': ({ headers }) => (headers['X-Render-Key'] === 'rk' ? s.brand : { status: 403, body: { error: 'forbidden' } }),
    'POST /render': ({ body, headers }) => {
      s.renders.push({ body, key: headers['X-Render-Key'] });
      if (body.ai_prompt && !s.brand.ai_pictures) return { status: 503, body: { error: 'refused', message: 'AI pictures are off in this workspace (no OpenAI key). Use a card instead.' } };
      const dims = { square: [1080, 1080], portrait: [1080, 1350], landscape: [1200, 675] };
      return {
        kind: body.kind, ai_picture: !!body.ai_prompt, alt: 'Tip: Plan on Mondays.',
        images: body.sizes.map((size) => ({ size, width: dims[size][0], height: dims[size][1], type: 'image/jpeg', data: jpeg(size) })),
        preview: body.preview ? { type: 'image/jpeg', data: jpeg('preview') } : undefined,
      };
    },
    'POST /api/uploads/*': ({ body, headers, query }) => {
      const text = body.toString('latin1');
      s.uploads.push({ text, headers, query });
      return { upload_token: text.match(/jpeg-\w+/) ? `00000000-0000-4000-8000-${String(s.uploads.length).padStart(12, '0')}` : null, media_id: 'm' + s.uploads.length };
    },
    'POST /oauth/register': ({ body }) => ({ client_id: 'client-1', redirect_uris: body.redirect_uris }),
    'POST /oauth/token': ({ body }) => {
      const f = Object.fromEntries(new URLSearchParams(body));
      if (f.grant_type === 'authorization_code' && f.code === 'good' && f.code_verifier && f.client_id === 'client-1') {
        s.tokens.add('tok-1'); s.refresh.add('ref-1');
        return { access_token: 'tok-1', refresh_token: 'ref-1', expires_in: 3600 };
      }
      if (f.grant_type === 'refresh_token' && s.refresh.has(f.refresh_token)) {
        s.tokens.add('tok-2'); s.refresh.add('ref-2');
        return { access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 3600 };
      }
      return { status: 400, body: { error: 'invalid_grant' } };
    },
    'POST /mcp/trypost': ({ body, headers }) => {
      const t = String(headers.Authorization || '').replace('Bearer ', '');
      if (!s.tokens.has(t)) return { status: 401, body: { message: 'Unauthenticated.' } };
      const { name, arguments: args } = body.params;
      s.calls.push({ name, args });
      const out = { jsonrpc: '2.0', id: body.id, ...tools[name](args) };
      return sse ? `event: message\ndata: ${JSON.stringify(out)}\n\n` : out;
    },
  });
  req.binary = req;
  return { s, req };
}

function setup(opts = {}, groups = ['app-assistant', 'app-social'], envOver = {}) {
  const tp = fakeTryPost(opts);
  const env = { ...baseEnv(), ...envOver };
  const apps = makeApps(env, tp.req);
  const u = user(groups);
  const can = access(groups);
  const tools = visible(can, apps);
  const run = (name, args = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`${name} isn't visible`);
    return t.run(args, { user: u, can, apps });
  };
  const connect = async () => {
    const link = new URL(await apps.social.connect(u));
    await apps.social.finish({ state: link.searchParams.get('state'), code: 'good', email: u.email });
  };
  return { ...tp, env, apps, run, connect, names: tools.map((t) => t.name), u };
}

test('social tools need the social profile, the key, and Social in People', () => {
  assert.ok(setup().names.includes('social_approve'));
  assert.ok(!setup({}, ['app-assistant', 'app-social'], { COMPOSE_PROFILES: 'flows' }).names.some((n) => n.startsWith('social_')));
  assert.ok(!setup({}, ['app-assistant', 'app-social'], { MCP_SOCIAL_KEY: '' }).names.some((n) => n.startsWith('social_')));
  assert.ok(!setup({}, ['app-assistant', 'app-crm']).names.some((n) => n.startsWith('social_')));
  const t = setup().apps;
  assert.ok(t.social);
});

test('connect: a one-time link with PKCE; only the person who asked can finish it; tokens are stored encrypted', async () => {
  const { run, apps, u, env, s } = setup();
  const first = await run('social_connect');
  assert.equal(first.connected, false);
  const link = new URL(first.link);
  assert.equal(link.host, 'social.acme.test');
  assert.equal(link.pathname, '/oauth/authorize');
  assert.equal(link.searchParams.get('redirect_uri'), 'https://mcp.acme.test/social/callback');
  assert.equal(link.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(link.searchParams.get('scope'), 'mcp:use');
  const state = link.searchParams.get('state');
  await assert.rejects(apps.social.finish({ state, code: 'good', email: 'someone.else@acme.example' }), /someone else/);
  // A refused attempt uses the link up.
  await assert.rejects(apps.social.finish({ state, code: 'good', email: u.email }), /expired/);
  const again = new URL((await run('social_connect')).link);
  await apps.social.finish({ state: again.searchParams.get('state'), code: 'good', email: u.email.toUpperCase() });
  const stored = fs.readFileSync(path.join(env.AUDIT_DIR, 'social.json'), 'utf8');
  assert.ok(!stored.includes('tok-1') && !stored.includes('ref-1'));
  const now = await run('social_connect');
  assert.deepEqual(now, { connected: true, workspace: 'Acme', can_approve: true, needs_approval: false, admin: false });
  assert.ok(s.tokens.has('tok-1'));
});

test('without a sign-in the tools say to connect first', async () => {
  const { run } = setup();
  await assert.rejects(run('social_list_pending'), /social_connect/);
});

test('list, review notes, then approve and reject by the numbers in the reply', async () => {
  const { run, connect, s } = setup();
  await connect();
  const list = await run('social_list_pending');
  assert.equal(list.count, 2);
  assert.deepEqual(list.posts.map((p) => [p.n, p.channel, p.status]), [[1, 'Acme on X', 'pending_approval'], [2, 'Acme on LinkedIn', 'pending_approval']]);
  assert.equal(list.posts[0].text, s.posts[0].content);
  assert.equal(list.posts[0].url, 'https://social.acme.test/posts/p1/edit');

  const review = await run('social_review', { review_id: list.review_id, findings: [{ n: 1, verdict: 'fits the rules', note: 'Clear, one link.' }] });
  assert.deepEqual(review.notes, [{ n: 1, saved: true }]);
  assert.match(s.notes[0].body, /^Review \(fits the rules\): Clear, one link\./);
  assert.equal(s.posts[0].status, 'pending_approval');

  await assert.rejects(run('social_approve', { review_id: 'nope', approve: [1], user_reply: 'approve 1' }), /out of date/);
  await assert.rejects(run('social_approve', { review_id: list.review_id, approve: [1, 2], user_reply: 'approve 1' }), /doesn't name 2/);
  await assert.rejects(run('social_approve', { review_id: list.review_id, approve: [1], user_reply: 'yes, all of them' }), /doesn't name 1/);
  await assert.rejects(run('social_approve', { review_id: list.review_id, approve: [3], user_reply: 'approve 3' }), /isn't in that list/);
  await assert.rejects(run('social_approve', { review_id: list.review_id, user_reply: 'approve' }), /at least one/);

  const done = await run('social_approve', { review_id: list.review_id, approve: [1], reject: [2], reason: 'Wrong link.', user_reply: 'Approve 1, reject 2' });
  assert.deepEqual(done.results.map((r) => [r.n, r.action, r.status]), [[1, 'approved', 'scheduled'], [2, 'rejected', 'draft']]);
  assert.match(s.notes.at(-2).body, /^Approved in the Claude chat by Jane Doe: "Approve 1, reject 2"/);
  assert.match(s.notes.at(-1).body, /Rejected .*\nReason: Wrong link\./);
  const twice = await run('social_approve', { review_id: list.review_id, approve: [1], user_reply: 'approve 1' });
  assert.equal(twice.results[0].done, false);
  assert.match(twice.results[0].why, /already handled/);
});

test('a post that changed since the list is skipped', async () => {
  const { run, connect, s } = setup();
  await connect();
  const list = await run('social_list_pending');
  s.posts[0].content = 'Changed in TryPost meanwhile.';
  const r = await run('social_approve', { review_id: list.review_id, approve: [1, 2], user_reply: 'approve 1 and 2' });
  assert.deepEqual(r.results.map((x) => x.done), [false, true]);
  assert.match(r.results[0].why, /changed since the list/);
  assert.equal(s.posts[0].status, 'pending_approval');
});

test('someone TryPost doesn\'t let approve is refused before anything changes', async () => {
  const { run, connect, s } = setup({ approver: false });
  await connect();
  const list = await run('social_list_pending');
  assert.equal(list.you_can_approve, false);
  await assert.rejects(run('social_approve', { review_id: list.review_id, approve: [1], user_reply: 'approve 1' }), /doesn't let you approve/);
  assert.ok(!s.calls.some((c) => c.name === 'approve-post-tool'));
});

test('another person can\'t use someone else\'s list', async () => {
  const a = setup();
  await a.connect();
  const list = await a.run('social_list_pending');
  const other = { ...a.u, sub: 'u2', email: 'pat@acme.example', name: 'Pat' };
  const t = visible(access(['app-assistant', 'app-social']), a.apps).find((x) => x.name === 'social_approve');
  await assert.rejects(t.run({ review_id: list.review_id, approve: [1], user_reply: 'approve 1' }, { user: other, can: access(['app-social']), apps: a.apps }), /not yours|connect/);
});

test('find matches pasted text with curly quotes, extra spaces, line breaks or only part of it', async () => {
  const { run, connect } = setup();
  await connect();
  const exact = await run('social_find', { text: 'Our "Planning Guide" is live! Read it: https://acme.example/guide' });
  assert.equal(exact.matches[0].channel, 'Acme on X');
  assert.equal(exact.matches[0].match, 'exact');
  assert.deepEqual(exact.matches[0].same_post_on, ['Acme on LinkedIn']);
  const spaced = await run('social_find', { text: '  our  planning guide\n  is live!\n\nread it: https://acme.example/guide ' });
  assert.equal(spaced.matches[0].match, 'exact');
  const part = await run('social_find', { text: 'Spring opening hours: 9 to 5' });
  assert.equal(part.matches[0].channel, 'Acme on Facebook');
  assert.equal(part.matches[0].match, 'part');
  const none = await run('social_find', { text: 'Completely unrelated words about something else entirely.' });
  assert.equal(none.count, 0);
  const published = await run('social_find', { text: 'Old news about the launch party.' });
  assert.equal(published.count, 0);
});

test('editing a scheduled post sends it back for approval; approving it schedules it again', async () => {
  const { run, connect, s } = setup();
  await connect();
  const found = await run('social_find', { text: 'Spring opening hours: 9 to 5, Monday to Saturday.' });
  const edit = await run('social_edit', { find_id: found.find_id, n: 1, new_text: 'Spring hours: 9 to 6, Monday to Saturday.', user_reply: 'Yes, change it' });
  assert.equal(edit.status, 'edited, needs approval');
  assert.match(edit.next, /won't publish until approved/);
  const p3 = s.posts.find((p) => p.id === 'p3');
  assert.equal(p3.status, 'draft');
  assert.equal(p3.content, 'Spring hours: 9 to 6, Monday to Saturday.');
  assert.deepEqual(p3.labels.map((l) => l.name), ['Edited, needs approval']);
  assert.match(s.notes.at(-1).body, /^Text changed in the Claude chat by Jane Doe: "Yes, change it"/);
  await assert.rejects(run('social_edit', { find_id: found.find_id, n: 1, new_text: 'Again', user_reply: 'yes' }), /already changed/);

  const list = await run('social_list_pending');
  const item = list.posts.find((p) => p.channel === 'Acme on Facebook');
  assert.equal(item.status, 'edited, needs approval');
  assert.equal(item.publishes, '2027-05-01 09:00:00');
  const ok = await run('social_approve', { review_id: list.review_id, approve: [item.n], user_reply: `approve ${item.n}` });
  assert.equal(ok.results[0].status, 'scheduled');
  assert.equal(p3.status, 'scheduled');
  assert.equal(p3.scheduled_at, '2027-05-01 09:00:00');
  assert.deepEqual(p3.labels, []);
});

test('editing a waiting post keeps it waiting; published posts and stale searches are refused', async () => {
  const { run, connect, s } = setup();
  await connect();
  const found = await run('social_find', { text: 'We wrote a guide to planning a month of posts.' });
  const n = found.matches.find((m) => m.channel === 'Acme on LinkedIn').n;
  const e = await run('social_edit', { find_id: found.find_id, n, new_text: 'We wrote a short guide to planning a month of posts.', user_reply: 'yes' });
  assert.equal(e.status, 'pending_approval');
  assert.equal(s.posts[1].status, 'pending_approval');

  const again = await run('social_find', { text: 'Our Planning Guide is live' });
  s.posts[0].content = 'Edited by someone else in TryPost.';
  await assert.rejects(run('social_edit', { find_id: again.find_id, n: 1, new_text: 'x', user_reply: 'yes' }), /changed since the search/);

  s.posts[3].status = 'scheduled';
  const pub = await run('social_find', { text: 'Old news about the launch party.' });
  s.posts[3].status = 'published';
  await assert.rejects(run('social_edit', { find_id: pub.find_id, n: 1, new_text: 'x', user_reply: 'yes' }), /changed since the search/);
});

test('an expired TryPost token is refreshed once; a refused refresh asks to connect again', async () => {
  const { run, connect, s } = setup();
  await connect();
  s.tokens.delete('tok-1');
  const r = await run('social_list_pending');
  assert.equal(r.count, 2);
  assert.ok(s.tokens.has('tok-2'));
  s.tokens.clear();
  s.refresh.clear();
  await assert.rejects(run('social_list_pending'), /social_connect/);
  assert.equal((await run('social_connect')).connected, false);
});

// Seals a value as iv | tag | ciphertext with the given tag length.
function sealWith(key, obj, tagLength) {
  const secret = crypto.createHash('sha256').update(String(key)).digest();
  const iv = crypto.randomBytes(12);
  const c = tagLength
    ? crypto.createCipheriv('aes-256-gcm', secret, iv, { authTagLength: tagLength })
    : crypto.createCipheriv('aes-256-gcm', secret, iv);
  const out = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), out]).toString('base64');
}

test('stored tokens: values sealed without an explicit tag length open; short tags are refused', async () => {
  const { run, connect, env, u } = setup();
  await connect();
  const file = path.join(env.AUDIT_DIR, 'social.json');
  const put = (tokens) => {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.people[u.sub].tokens = tokens;
    fs.writeFileSync(file, JSON.stringify(data));
  };
  const t = { access: 'tok-1', refresh: 'ref-1', until: Date.now() + 3600_000 };

  put(sealWith(env.MCP_SOCIAL_KEY, t));
  assert.equal((await run('social_list_pending')).count, 2);

  put(sealWith(env.MCP_SOCIAL_KEY, 1, 4));
  assert.ok(Buffer.from(sealWith(env.MCP_SOCIAL_KEY, 1, 4), 'base64').length < 28);
  await assert.rejects(run('social_list_pending'), /social_connect/);

  await connect();
  put(sealWith(env.MCP_SOCIAL_KEY, t, 12));
  await assert.rejects(run('social_list_pending'), /social_connect/);
});

test('answers sent as server-sent events are read too', async () => {
  const { run, connect } = setup({ sse: true });
  await connect();
  assert.equal((await run('social_list_pending')).count, 2);
});

test('normalising and scoring pasted text', () => {
  assert.equal(norm('“Hi”  there​ — ok'), '"hi" there - ok');
  assert.equal(norm('🚀 Big news: https://example.com/x', true), 'big news');
  assert.equal(score('Hello   World', 'hello world').match, 'exact');
  assert.equal(score('Big news! 🚀', 'big news').match, 'exact');
  assert.ok(score('a guide to planning a month of posts', 'We wrote a guide to planning a month of posts.').score > 0.8);
  assert.ok(score('totally different', 'We wrote a guide to planning a month of posts.').score < 0.45);
});

test('the sign-in callback page: an unknown link is refused with a readable message', async () => {
  const { apps } = setup();
  await assert.rejects(apps.social.finish({ state: 'made-up', code: 'good', email: 'jane@acme.example' }), (e) => /expired/.test(e.userMessage));
});

test('channels: name, network, text limit and queue times', async () => {
  const { run, connect } = setup();
  await connect();
  const r = await run('social_channels');
  assert.equal(r.count, 3);
  assert.deepEqual(r.channels[0], { channel: 'Acme on X', network: 'x', username: 'acme', connected: true, status: 'connected', text_limit: 280, queue: 'has queue posting times', timezone: 'UTC' });
  assert.equal(r.channels[1].queue, 'no queue posting times');
});

test('draft: one draft per channel, links tagged per network, nothing scheduled', async () => {
  const { run, connect, s } = setup();
  await connect();
  const r = await run('social_draft', {
    campaign: 'Spring Guide',
    drafts: [
      { channel: 'Acme on X', text: 'Our guide is out: https://acme.example/guide.' },
      { channel: 'linkedin', text: 'We wrote a guide: https://acme.example/guide?ref=home#top and https://acme.example/news?utm_source=mail', image_url: 'https://acme.example/cover.png' },
    ],
  });
  assert.equal(r.campaign, 'spring-guide');
  assert.deepEqual(r.drafts.map((d) => [d.n, d.channel, d.status]), [[1, 'Acme on X', 'draft'], [2, 'Acme on LinkedIn', 'draft']]);
  assert.equal(r.drafts[0].text, 'Our guide is out: https://acme.example/guide?utm_source=x&utm_medium=social&utm_campaign=spring-guide.');
  assert.equal(r.drafts[1].text, 'We wrote a guide: https://acme.example/guide?ref=home&utm_source=linkedin&utm_medium=social&utm_campaign=spring-guide#top and https://acme.example/news?utm_source=mail');
  assert.equal(r.drafts[1].links_tagged.length, 1);
  assert.equal(r.drafts[0].limit, 280);
  const create = s.calls.find((c) => c.name === 'create-posts-tool');
  assert.equal(create.args.status, 'draft');
  assert.deepEqual(create.args.destinations[1].media, [{ url: 'https://acme.example/cover.png' }]);
  assert.ok(!s.calls.some((c) => c.name === 'update-post-tool' || c.name === 'approve-post-tool'));
  assert.match(s.notes.at(-1).body, /^Drafted in the Claude chat by Jane Doe/);
  assert.ok(r.review_id);
});

test('draft: the default campaign is dated; too long or unknown channels save nothing', async () => {
  const { run, connect, s } = setup();
  await connect();
  const d = await run('social_draft', { drafts: [{ channel: 'facebook', text: 'Hello https://acme.example' }] });
  assert.match(d.campaign, /^social-\d{4}-\d\d-\d\d$/);
  assert.match(d.drafts[0].text, /utm_source=facebook&utm_medium=social&utm_campaign=social-\d{4}-\d\d-\d\d$/);
  const before = s.posts.length;
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'a'.repeat(200) + ' https://acme.example/a-long-page' }] }), /over its limit of 280/);
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'Globex', text: 'hi' }] }), /No channel called "Globex"/);
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'hi', image_url: 'http://acme.example/a.png' }] }), /https URL/);
  assert.equal(s.posts.length, before);
});

test('list drafts: mine by default, everyone on request, edited posts left out', async () => {
  const { run, connect, s } = setup();
  await connect();
  s.posts.push({ id: 'd1', status: 'draft', platform: 'x', display_name: 'Acme on X', social_account: s.accounts[0], content: 'Mine', media: [], scheduled_at: null, labels: [], author: { name: 'Jane Doe' } });
  s.posts.push({ id: 'd2', status: 'draft', platform: 'x', display_name: 'Acme on X', social_account: s.accounts[0], content: 'Someone else\'s', media: [], scheduled_at: null, labels: [], author: { name: 'Sam' } });
  s.labels.push({ id: 'l9', name: 'Edited, needs approval' });
  s.posts.push({ id: 'd3', status: 'draft', platform: 'x', display_name: 'Acme on X', social_account: s.accounts[0], content: 'Edited', media: [], scheduled_at: '2027-06-01 15:00:00', labels: [s.labels[0]], author: { name: 'Jane Doe' } });
  const m = await run('social_list_drafts');
  assert.deepEqual(m.posts.map((p) => [p.n, p.text]), [[1, 'Mine']]);
  const all = await run('social_list_drafts', { whose: 'everyone' });
  assert.deepEqual(all.posts.map((p) => p.text), ['Mine', 'Someone else\'s']);
});

test('schedule: only the numbers named in the reply, at a local time or the next queue slot', async () => {
  const { run, connect, s } = setup({}, undefined, { TIME_ZONE: 'America/New_York' });
  await connect();
  const d = await run('social_draft', { drafts: [{ channel: 'x', text: 'One' }, { channel: 'Acme on LinkedIn', text: 'Two' }, { channel: 'Acme on Facebook', text: 'Three' }] });
  const posts = [{ n: 1, at: 'queue' }, { n: 2, at: '2027-07-01 09:00' }];
  await assert.rejects(run('social_schedule', { review_id: d.review_id, posts, user_reply: 'schedule 1' }), /doesn't name 2/);
  await assert.rejects(run('social_schedule', { review_id: d.review_id, posts, user_reply: 'yes, all of them' }), /doesn't name 1, 2/);
  await assert.rejects(run('social_schedule', { review_id: d.review_id, posts: [{ n: 4, at: 'queue' }], user_reply: 'schedule 4' }), /isn't in that list/);
  await assert.rejects(run('social_schedule', { review_id: 'nope', posts, user_reply: '1 and 2' }), /social_list_drafts/);
  assert.ok(!s.calls.some((c) => c.name === 'update-post-tool'));

  const r = await run('social_schedule', { review_id: d.review_id, posts, user_reply: 'Schedule 1 in the queue and 2 on July 1 at 9am' });
  assert.deepEqual(r.results.map((x) => [x.n, x.done, x.status]), [[1, true, 'scheduled'], [2, true, 'scheduled']]);
  const updates = s.calls.filter((c) => c.name === 'update-post-tool').map((c) => c.args);
  assert.deepEqual(updates[0], { post_id: 'n1', status: 'scheduled', queue: 'next' });
  assert.deepEqual(updates[1], { post_id: 'n2', status: 'scheduled', scheduled_at: '2027-07-01T13:00:00Z' });
  assert.equal(r.results[1].publishes, 'Thu 2027-07-01 09:00 (America/New_York)');
  assert.ok(!updates.some((a) => a.status === 'publishing'));
  assert.match(s.notes.at(-1).body, /^Scheduled in the Claude chat by Jane Doe: "Schedule 1 in the queue and 2 on July 1 at 9am"/);

  const again = await run('social_schedule', { review_id: d.review_id, posts: [{ n: 1, at: 'queue' }], user_reply: '1' });
  assert.match(again.results[0].why, /already scheduled/);
  const noQueue = await run('social_schedule', { review_id: d.review_id, posts: [{ n: 3, at: 'queue' }], user_reply: '3' });
  assert.match(noQueue.results[0].why, /no queue posting times/);
});

test('schedule: a draft changed since the list is skipped; past and unreadable times are refused', async () => {
  const { run, connect, s } = setup();
  await connect();
  const d = await run('social_draft', { drafts: [{ channel: 'x', text: 'One' }, { channel: 'Acme on LinkedIn', text: 'Two' }, { channel: 'Acme on Facebook', text: 'Three' }] });
  s.posts.find((p) => p.id === 'n1').content = 'Changed in TryPost meanwhile.';
  const r = await run('social_schedule', {
    review_id: d.review_id,
    posts: [{ n: 1, at: '2027-07-01 09:00' }, { n: 2, at: '2001-01-01 09:00' }, { n: 3, at: 'next Tuesday' }],
    user_reply: 'schedule 1, 2 and 3',
  });
  assert.deepEqual(r.results.map((x) => x.done), [false, false, false]);
  assert.match(r.results[0].why, /changed since the list/);
  assert.match(r.results[1].why, /has passed/);
  assert.match(r.results[2].why, /can't read the time/);
  assert.ok(!s.calls.some((c) => c.name === 'update-post-tool'));
});

test('schedule: a member whose posts need approval goes to Approvals', async () => {
  const { run, connect } = setup({ approver: false });
  await connect();
  const d = await run('social_draft', { drafts: [{ channel: 'x', text: 'Needs a check' }] });
  const r = await run('social_schedule', { review_id: d.review_id, posts: [{ n: 1, at: '2027-07-01 09:00' }], user_reply: 'yes schedule 1' });
  assert.equal(r.results[0].status, 'pending_approval');
  assert.match(r.results[0].approval, /Sent to Approvals/);
});

test('calendar: posts in the range by status, free queue slots and last week\'s results', async () => {
  const { run, connect } = setup();
  await connect();
  const r = await run('social_calendar', { from: '2027-05-01', to: '2027-06-30' });
  assert.deepEqual(r.range, { from: '2027-05-01', to: '2027-06-30', timezone: 'UTC' });
  assert.deepEqual(r.counts, { scheduled: 1, pending_approval: 2 });
  assert.deepEqual(r.posts.map((p) => [p.when, p.channel, p.status]), [
    ['Sat 2027-05-01 09:00 (UTC)', 'Acme on Facebook', 'scheduled'],
    ['Tue 2027-06-01 15:00 (UTC)', 'Acme on X', 'pending_approval'],
    ['Tue 2027-06-01 15:00 (UTC)', 'Acme on LinkedIn', 'pending_approval'],
  ]);
  assert.deepEqual(r.free_queue_slots, [{ channel: 'Acme on X', next_free_slots: ['Wed 2027-06-02 16:00 (UTC)', 'Thu 2027-06-03 16:00 (UTC)'] }]);
  assert.deepEqual(r.results.channels[0], { channel: 'Acme on X', network: 'x', posts: 3, reactions: 12, comments: 2, impressions: 900, clicks: 15, engagement_rate: 1.6 });
  const one = await run('social_calendar', { from: '2027-05-01', status: 'scheduled' });
  assert.equal(one.range.to, '2027-05-07');
  assert.equal(one.posts.length, 1);
  await assert.rejects(run('social_calendar', { from: '2027-02-30' }), /date like/);
  const week = await run('social_calendar');
  assert.match(week.range.from, /^\d{4}-\d\d-\d\d$/);
});

test('ideas: list with stages, add one to a stage by name', async () => {
  const { run, connect, s } = setup();
  await connect();
  const l = await run('social_ideas');
  assert.deepEqual(l.stages, [{ name: 'To Do', ideas: 1 }, { name: 'In Progress', ideas: 0 }]);
  assert.deepEqual(l.ideas[0], { title: 'Customer story', notes: 'Ask Globex for a quote.', stage: 'To Do', added: '2027-04-01 10:00:00' });
  await assert.rejects(run('social_add_idea', { title: 'x', stage: 'Someday' }), /No stage "Someday"/);
  const a = await run('social_add_idea', { title: 'Behind the scenes', notes: 'Photos of the new office.', stage: 'in progress' });
  assert.equal(a.stage, 'In Progress');
  assert.equal(s.ideas[0].idea_stage_id, 'st2');
  assert.equal(s.ideas[0].body, 'Photos of the new office.\n\nAdded by Jane Doe with Claude.');
  const inProgress = await run('social_ideas', { stage: 'In Progress' });
  assert.deepEqual(inProgress.ideas.map((i) => i.title), ['Behind the scenes']);
});

test('the new tools: reads are read-only, writes are marked', () => {
  const t = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' });
  const tool = (n) => visible(access(['app-assistant', 'app-social']), t.apps).find((x) => x.name === n);
  for (const n of ['social_channels', 'social_calendar', 'social_list_drafts', 'social_ideas', 'social_brand']) assert.ok(tool(n) && !tool(n).write, n);
  for (const n of ['social_draft', 'social_schedule', 'social_add_idea', 'social_make_image']) assert.ok(tool(n) && tool(n).write, n);
});

test('brand and image tools need the images service as well as Social', () => {
  assert.ok(!setup().names.includes('social_brand'));
  assert.ok(!setup().names.includes('social_make_image'));
  assert.ok(setup().names.includes('social_draft'));
  const on = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' }).names;
  assert.ok(on.includes('social_brand') && on.includes('social_make_image'));
  assert.ok(!setup({}, ['app-assistant', 'app-crm'], { SOCIAL_RENDER_KEY: 'rk' }).names.includes('social_brand'));
  const make = TOOLS.find((t) => t.name === 'social_make_image');
  assert.match(make.description, /AI pictures cost money/);
  assert.match(make.description, /at most one per call/);
});

test('brand: the voice to write in, and what images can be made', async () => {
  const { run, s } = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' });
  const r = await run('social_brand');
  assert.equal(r.how_to_write, 'Brand voice for Acme. Tone: warm.');
  assert.equal(r.voice.about, 'Acme makes planning tools.');
  assert.match(r.images.ai_pictures, /billed to the company's OpenAI account; 5 left today/);
  s.brand.voice = null; s.brand.voice_prompt = ''; s.brand.ai_pictures = false;
  const none = await run('social_brand');
  assert.match(none.how_to_write, /No brand voice is set yet/);
  assert.match(none.images.ai_pictures, /Not available/);
});

test('make image: a card in every size with a preview; an AI picture only with the person\'s yes', async () => {
  const { run, s } = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' });
  const card = await run('social_make_image', { kind: 'tip', fields: { text: 'Plan on Mondays.' } });
  assert.match(card.image_id, /^img_/);
  assert.deepEqual(card.sizes, ['square 1080×1080', 'portrait 1080×1350', 'landscape 1200×675']);
  assert.equal(card.cost, 'None (a card).');
  assert.deepEqual(card[IMAGES], [{ data: Buffer.from('jpeg-preview').toString('base64'), mimeType: 'image/jpeg' }]);
  assert.deepEqual(s.renders[0].body, { kind: 'tip', fields: { text: 'Plan on Mondays.' }, sizes: ['square', 'portrait', 'landscape'], preview: true });
  assert.equal(s.renders[0].key, 'rk');
  await run('social_make_image', { kind: 'tip', fields: { text: 'Back up before you update.' }, style: 'stripes', sizes: ['square'] });
  assert.equal(s.renders.at(-1).body.style, 'stripes');
  s.renders.pop();

  await assert.rejects(run('social_make_image', { kind: 'picture', ai_prompt: 'A sunny shop window' }), /billed to the company's OpenAI account/);
  await assert.rejects(run('social_make_image', { kind: 'picture' }), /needs ai_prompt/);
  assert.equal(s.renders.length, 1);
  const pic = await run('social_make_image', { kind: 'picture', ai_prompt: 'A sunny shop window', sizes: ['portrait'], user_reply: 'Yes, make the picture' });
  assert.equal(s.renders[1].body.ai_prompt, 'A sunny shop window');
  assert.match(pic.cost, /1 AI picture, billed/);
  s.brand.ai_pictures = false;
  await assert.rejects(run('social_make_image', { kind: 'picture', ai_prompt: 'Another', user_reply: 'yes' }), /AI pictures are off in this workspace/);
});

test('MCP answers carry a tool\'s images as image content', async () => {
  const tool = { name: 't', input: { properties: {} }, run: async () => ({ ok: true, [IMAGES]: [{ data: 'abc', mimeType: 'image/jpeg' }] }) };
  const a = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 't', arguments: {} } }, { tools: [tool], info: {}, run: (t, args) => t.run(args) });
  assert.deepEqual(a.result.content.map((c) => c.type), ['text', 'image']);
  assert.deepEqual(a.result.content[1], { type: 'image', data: 'abc', mimeType: 'image/jpeg' });
  assert.equal(JSON.parse(a.result.content[0].text).ok, true);
});

test('draft with an image: uploaded to TryPost as the person, in the size each network takes', async () => {
  const { run, connect, s, req } = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' });
  await connect();
  const img = await run('social_make_image', { kind: 'tip', fields: { text: 'Plan on Mondays.' } });
  const r = await run('social_draft', {
    drafts: [
      { channel: 'Acme on X', text: 'Plan on Mondays.', image_id: img.image_id },
      { channel: 'Acme on LinkedIn', text: 'Plan on Mondays, and the week goes better.', image_id: img.image_id, image_size: 'square', image_alt: 'A tip card' },
    ],
  });
  assert.equal(s.uploads.length, 2);
  assert.match(s.uploads[0].text, /name="media"; filename="tip-landscape\.jpg"\r\nContent-Type: image\/jpeg\r\n\r\njpeg-landscape\r\n/);
  assert.match(s.uploads[1].text, /jpeg-square/);
  const up = req.calls.find((c) => c.key.startsWith('POST /api/uploads/'));
  assert.equal(up.host, 'social.acme.test');
  assert.equal(up.headers['X-Forwarded-Proto'], 'https');
  assert.deepEqual(up.query, { expires: '1800000000', workspace_id: 'w1', signature: 'sig' });
  assert.equal(s.calls.filter((c) => c.name === 'request-media-upload-tool').length, 2);
  const create = s.calls.find((c) => c.name === 'create-posts-tool');
  assert.equal(create.args.status, 'draft');
  assert.deepEqual(create.args.destinations[0].media, [{ upload_token: '00000000-0000-4000-8000-000000000001', alt: 'Tip: Plan on Mondays.' }]);
  assert.deepEqual(create.args.destinations[1].media, [{ upload_token: '00000000-0000-4000-8000-000000000002', alt: 'A tip card' }]);
  assert.equal(r.drafts[0].image, 'tip image, landscape 1200×675');
});

test('draft with an image: someone else\'s image, a missing size and an upload link for another host save nothing', async () => {
  const { run, connect, s, apps } = setup({}, undefined, { SOCIAL_RENDER_KEY: 'rk' });
  await connect();
  const img = await run('social_make_image', { kind: 'tip', fields: { text: 'Plan.' }, sizes: ['square'] });
  const other = apps.social.keepImage(user(['app-social'], { sub: 'u2' }), { kind: 'tip', alt: '', files: {} });
  const before = s.posts.length;
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'Hi', image_id: other }] }), /out of date or not yours/);
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'Hi', image_id: img.image_id, image_size: 'portrait' }] }), /no portrait size/);
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'Hi', image_id: img.image_id, image_url: 'https://acme.example/a.png' }] }), /not both/);
  s.uploadHost = 'globex.example';
  await assert.rejects(run('social_draft', { drafts: [{ channel: 'x', text: 'Hi', image_id: img.image_id }] }), /no usable upload link/);
  assert.equal(s.uploads.length, 0);
  assert.equal(s.posts.length, before);
  // Only a size that's there: an X draft takes the square one.
  s.uploadHost = 'social.acme.test';
  const r = await run('social_draft', { drafts: [{ channel: 'x', text: 'Hi', image_id: img.image_id }] });
  assert.equal(r.drafts[0].image, 'tip image, square 1080×1080');
});

test('links get UTM tags once; times read in the workspace\'s time zone', () => {
  const t = tagLinks('See https://acme.example/a, https://acme.example/b?utm_campaign=x and https://acme.example/c?', { source: 'x', campaign: 'c1' });
  // A question mark at the end of a sentence stays after the link.
  assert.equal(t.text, 'See https://acme.example/a?utm_source=x&utm_medium=social&utm_campaign=c1, https://acme.example/b?utm_campaign=x and https://acme.example/c?utm_source=x&utm_medium=social&utm_campaign=c1?');
  assert.equal(utmSource('instagram-facebook'), 'instagram');
  // Instagram captions don't link: the bare address, no tracking.
  assert.deepEqual(tagLinks('Demo: https://www.acme.example/demo/?a=1.', { source: 'instagram', campaign: 'c1' }), { text: 'Demo: acme.example/demo.', links: [] });
  assert.equal(slug('  Spring Guide: 2027! '), 'spring-guide-2027');
  assert.equal(iso(parseWhen('2027-01-15 09:30', 'America/New_York')), '2027-01-15T14:30:00Z');
  assert.equal(iso(parseWhen('2027-07-15T09:30', 'Europe/London')), '2027-07-15T08:30:00Z');
  assert.equal(iso(parseWhen('2027-07-15T09:30:00+02:00', 'UTC')), '2027-07-15T07:30:00Z');
  assert.equal(parseWhen('2027-02-30 09:00', 'UTC'), null);
  assert.deepEqual(weekOf(Date.parse('2027-05-02T12:00:00Z'), 'UTC'), ['2027-04-26', '2027-05-02']);
});

test('results: the period\'s summary, top posts and channels, without pictures; one channel by name', async () => {
  const { run, connect, s } = setup();
  await connect();
  const r = await run('social_results', {});
  assert.deepEqual(s.calls.at(-1), { name: 'get-analytics-report-tool', args: { range: '30d' } });
  assert.equal(r.range, '2027-05-25 to 2027-05-31');
  assert.equal(r.compared_with, '2027-05-18 to 2027-05-24');
  assert.deepEqual(r.summary.posts, { value: 3, previous: 2, change: 50 });
  assert.deepEqual(r.top_posts.by_reactions, [{ id: 'pub1', excerpt: 'Our guide is live', permalink: 'https://x.example/acme/1', reactions: { value: 9, previous: null, change: undefined } }]);
  assert.equal(r.channels[0].name, 'Acme on X');
  assert.equal(r.channels[0].avatar_url, undefined);
  await run('social_results', { period: '7d', channel: 'x' });
  assert.deepEqual(s.calls.at(-1).args, { range: '7d', channels: ['sx'] });
  assert.equal(r.range_note, undefined);
  const custom = await run('social_results', { from: '2027-05-01', to: '2027-05-31' });
  assert.deepEqual(s.calls.at(-1).args, { range: 'custom', start: '2027-05-01', end: '2027-05-31' });
  assert.equal(custom.range_note, 'You asked for 2027-05-01 to 2027-05-31; TryPost showed 2027-05-25 to 2027-05-31 because it has results only from 2027-05-25 to 2027-05-31.');
  const same = await run('social_results', { from: '2027-05-25', to: '2027-05-31' });
  assert.equal(same.range_note, undefined);
  await assert.rejects(run('social_results', { from: '2027-05-01' }), /both from and to/);
  await assert.rejects(run('social_results', { channel: 'myspace' }), /No channel called/);
});

test('channel insights: summary, metrics and best posts of one channel; one post\'s results', async () => {
  const { run, connect, s } = setup();
  await connect();
  const r = await run('social_channel_insights', { channel: 'Acme on X', period: 'mtd', sort: 'Comments' });
  assert.deepEqual(s.calls.filter((c) => c.name === 'get-channel-insights-tool').at(-1).args, { account_id: 'sx', range: 'mtd', sort: 'comments' });
  assert.equal(r.channel, 'Acme on X');
  assert.deepEqual(r.metrics, ['reactions', 'comments', 'impressions']);
  assert.deepEqual(r.summary.reactions, { value: 12, previous: 4, change: 200 });
  assert.equal(r.metric_series, undefined);
  assert.deepEqual(r.best_posts, [{ rank: 1, text: 'Old news about the launch party.', published_at: '2027-05-26T10:00:00Z', link: 'https://x.example/acme/4', post_id: 'p4', metrics: { reactions: 9, comments: 1 } }]);
  const one = await run('social_post_results', { post_id: 'p4' });
  assert.deepEqual(one.metrics, { reactions: 9, comments: 1, reach: 400 });
  await assert.rejects(run('social_post_results', { post_id: 'nope' }), /Post not found/);
  const cal = await run('social_calendar', { from: '2027-05-01', to: '2027-06-30' });
  assert.equal(cal.posts[0].id, 'p3');
});
