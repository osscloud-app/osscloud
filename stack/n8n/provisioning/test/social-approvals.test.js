// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const approvals = require('../social/approvals.js');
const requests = require('../social/requests.js');

const NOW = Date.parse('2027-05-31T16:00:00Z');
const BOT = 'u-bot';

const settings = (over = {}) => ({
  timezone: 'UTC',
  stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'social-approvals-')),
  trypost: { url: 'http://social:80', host: 'social.acme.test', apiKey: 'key-1' },
  chat: { url: 'http://mattermost:8065', host: 'chat.acme.test', token: 'bot-1', channelId: 'ch-social', approvalsChannelId: 'ch-appr', team: 'acme' },
  images: { url: 'http://social-images:8080', key: 'rk' },
  automations: { url: 'http://social:80', key: 'ak' },
  claude: { key: 'sk-ant', model: 'claude-test' },
  crm: { url: 'http://twenty-server:3000', host: 'crm.acme.test', key: 'tw' },
  quotePages: ['https://www.acme.example/customers'],
  ...over,
});

function fake(routes) {
  const calls = [];
  const request = async (o) => {
    const u = new URL(o.url);
    const key = `${o.method} ${u.host}${u.pathname}`;
    const query = Object.fromEntries(u.searchParams);
    calls.push({ key, query, body: o.body, headers: o.headers });
    const h = routes[key] || Object.entries(routes).find(([k]) => k.includes('*') && new RegExp('^' + k.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+') + '$').test(key))?.[1];
    if (!h) return { statusCode: 404, headers: {}, body: { error: 'no route ' + key } };
    const r = await h({ query, body: o.body, headers: o.headers, url: u });
    return r && r.status ? { statusCode: r.status, headers: r.headers || {}, body: r.body } : { statusCode: 200, headers: {}, body: r };
  };
  request.binary = request;
  request.calls = calls;
  return request;
}

const post = (id, platform, over = {}) => ({
  id, post_group_id: 'g1', status: 'pending_approval', platform, content: `Plan the week in 20 minutes. (${platform})`,
  scheduled_at: '2027-06-01 15:00:00', display_name: `Acme on ${platform}`, display_username: 'acme',
  media: [{ id: `m-${id}`, url: `https://social.acme.test/storage/media/${id}.jpg`, type: 'image', mime_type: 'image/jpeg' }],
  social_account: { id: `a-${platform}`, max_content_length: platform === 'x' ? 280 : 2200 }, ...over,
});

// TryPost, chat, the images service, Claude, the CRM and a website, in memory.
function world({ claude = [], approvers = ['pat@acme.example'] } = {}) {
  const w = {
    posts: [post('p1', 'x'), post('p2', 'instagram-facebook'), post('p3', 'facebook', { post_group_id: 'g3', content: 'Opening hours change in June.' })],
    chat: [], files: [], reactions: {}, notes: [], approved: [], rejected: [], puts: [], creates: [], unapproved: [], renders: [], claudeAsked: [],
    users: { 'u-pat': { id: 'u-pat', email: 'Pat@acme.example', first_name: 'Pat', last_name: 'Example' }, 'u-sam': { id: 'u-sam', email: 'sam@acme.example', username: 'sam' }, [BOT]: { id: BOT, email: 'social-bot@acme.example' } },
    incoming: [], claude: [...claude], seq: 0,
  };
  const find = (id) => w.posts.find((p) => p.id === id);
  const human = (user, message, root = '') => {
    const p = { id: `h${++w.seq}`, user_id: user, message, root_id: root, create_at: NOW - 30_000, channel_id: 'ch-appr', type: '' };
    w.incoming.push(p);
    return p.id;
  };
  w.human = human;
  const req = fake({
    'GET social/api/posts': () => ({ data: w.posts, meta: { last_page: 1 } }),
    'GET social/api/posts/*': ({ url }) => (find(url.pathname.split('/')[3]) ? { status: 200, body: find(url.pathname.split('/')[3]) } : { status: 404, body: { message: 'Not found' } }),
    'GET social/storage/media/*': ({ url }) => ({ status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from(`jpeg ${url.pathname}`) }),
    'POST social/api/posts/*/approve': ({ url }) => { const p = find(url.pathname.split('/')[3]); p.status = 'scheduled'; w.approved.push(p.id); return { status: 200, body: p }; },
    'POST social/api/posts/*/reject': ({ url }) => { const p = find(url.pathname.split('/')[3]); p.status = 'draft'; w.rejected.push(p.id); return { status: 200, body: p }; },
    'DELETE social/api/posts/*': ({ url }) => { const id = url.pathname.split('/')[3]; (w.deleted = w.deleted || []).push(id); return id === 'p2' && w.keepP2 ? { status: 422, body: {} } : { status: 204, body: null }; },
    'POST social/api/posts/*/notes': ({ url, body }) => { w.notes.push([url.pathname.split('/')[3], body.body]); return { id: 'n' }; },
    'PUT social/api/posts/*': ({ url, body }) => { const p = find(url.pathname.split('/')[3]); w.puts.push([p.id, body]); Object.assign(p, body.content ? { content: body.content } : {}); if (body.media) p.media = [{ id: 'm-new', url: `https://social.acme.test/storage/media/${p.id}-new.jpg`, type: 'image' }]; return { status: 200, body: p }; },
    'POST social/api/uploads': () => ({ status: 201, body: { upload_token: `tok-${++w.seq}` } }),
    'GET social/api/social-accounts': () => ({ data: [
      { id: 'ax', platform: 'x', display_name: 'Acme on X', username: 'acme', status: 'connected', max_content_length: 280, has_posting_schedule: true },
      { id: 'al', platform: 'linkedin-page', display_name: 'Acme on LinkedIn', status: 'connected', max_content_length: 3000, has_posting_schedule: true },
      { id: 'ai', platform: 'instagram-facebook', display_name: 'Acme on Instagram', username: 'acme', status: 'connected', max_content_length: 2200, has_posting_schedule: true },
    ], meta: { last_page: 1 } }),
    'GET social/api/channels/*/queue/slots': () => ({ slots: ['2027-05-31T16:10:00Z', '2027-06-02T15:00:00Z'] }),
    'GET social/oss-automations.php': ({ query, headers }) => (headers['X-Oss-Automations-Key'] === 'ak' && query.action === 'approvers' ? { ok: true, emails: approvers } : { status: 403, body: {} }),
    'POST social/oss-automations.php': ({ body }) => {
      if (body.action === 'unapprove') {
        const p = find(body.post_id);
        p.status = 'pending_approval';
        w.unapproved.push(p.id);
        return { status: 200, body: { ok: true, post: p } };
      }
      w.creates.push(body);
      const p = { id: `new${w.creates.length}`, post_group_id: body.post_group_id, status: 'pending_approval', platform: { ax: 'x', al: 'linkedin-page', ai: 'instagram-facebook' }[body.social_account_id], content: body.content, scheduled_at: (body.queue_slot || body.scheduled_at).replace('T', ' ').replace('Z', ''), display_username: 'acme', display_name: 'Acme', media: [] };
      w.posts.push(p);
      return { status: 201, body: { ok: true, post: p } };
    },
    'GET mattermost:8065/api/v4/users/me': () => ({ id: BOT }),
    'GET mattermost:8065/api/v4/users/*': ({ url }) => w.users[url.pathname.split('/')[4]] || { status: 404, body: {} },
    'GET mattermost:8065/api/v4/channels/ch-appr/posts': () => ({ order: w.incoming.map((p) => p.id), posts: Object.fromEntries(w.incoming.map((p) => [p.id, p])) }),
    'POST mattermost:8065/api/v4/files': ({ body }) => {
      const name = (body.toString('latin1').match(/filename="([^"]+)"/) || [])[1];
      w.files.push(name);
      return { status: 201, body: { file_infos: [{ id: `f${w.files.length}`, name }] } };
    },
    'POST mattermost:8065/api/v4/posts': ({ body }) => {
      const id = `b${++w.seq}`;
      w.chat.push({ id, ...body });
      return { status: 201, body: { id } };
    },
    'GET mattermost:8065/api/v4/posts/*/reactions': ({ url }) => w.reactions[url.pathname.split('/')[4]] || [],
    'GET mattermost:8065/api/v4/posts/*/thread': ({ url }) => {
      const root = url.pathname.split('/')[4];
      const all = [...w.chat.filter((p) => p.id === root || p.root_id === root).map((p) => ({ ...p, user_id: BOT, create_at: NOW - 60_000 })), ...w.incoming.filter((p) => p.id === root || p.root_id === root)];
      return { order: all.map((p) => p.id), posts: Object.fromEntries(all.map((p) => [p.id, p])) };
    },
    'GET social-images:8080/brand': () => ({ voice_prompt: 'Brand voice for Acme. Tone: warm.', ai_pictures: false }),
    'POST social-images:8080/render': ({ body }) => {
      w.renders.push(body);
      return { kind: body.kind, ai_picture: false, alt: 'card', images: body.sizes.map((size) => ({ size, type: 'image/jpeg', data: Buffer.from(`img-${size}`).toString('base64') })) };
    },
    'POST api.anthropic.com/v1/messages': ({ body, headers }) => {
      w.claudeAsked.push({ body, key: headers['x-api-key'] });
      const next = w.claude.shift();
      return { content: [{ type: 'text', text: JSON.stringify(next || { reply: 'What should change?', ready: false }) }] };
    },
    'GET twenty-server:3000/rest/companies': () => ({ data: { companies: [{ id: 'c1', name: 'Globex Labs', xLink: { primaryLinkUrl: 'https://x.com/globexlabs' }, linkedinLink: { primaryLinkUrl: 'https://www.linkedin.com/company/globex-labs' }, instagramLink: { primaryLinkUrl: '' } }] } }),
    'GET twenty-server:3000/rest/noteTargets': () => ({ data: { noteTargets: [{ note: { title: 'Call', bodyV2: { markdown: 'Jo said: "Acme’s planner cut our month-end close from two weeks to three days." Happy to be quoted.' } } }] } }),
    'GET twenty-server:3000/rest/people': () => ({ data: { people: [{ name: { firstName: 'Jo', lastName: 'Rivera' }, jobTitle: 'Operations lead' }] } }),
    'GET www.acme.example/customers': () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html><body><h2>Globex Labs</h2><p>"Planning is easier now." Jo Rivera</p></body></html>' }),
  });
  return { w, req };
}

const run = (s, req, now = NOW) => approvals.run({ settings: s, fs, request: req, now, requests });
const rootOf = (w, n = 0) => w.chat.filter((m) => !m.root_id)[n];

test('waiting posts become one message per topic, with each version\'s text, time, link, tag notes and image', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'topics.json'), JSON.stringify({ g1: { title: 'Monday planning tip', notes: ['From the Ideas board'] } }));
  const { w, req } = world();
  const out = await run(s, req);
  assert.equal(out.announced, 2);
  const m = rootOf(w);
  assert.equal(m.channel_id, 'ch-appr');
  assert.match(m.message, /^#### Waiting for approval: Monday planning tip\nGoes to: X, Instagram\n_From the Ideas board_\nReact with :white_check_mark: to approve every version below, or :no_entry_sign:/);
  assert.match(m.message, /\*\*X · @acme\*\*\nTue Jun 1, 15:00 \(UTC\) · \[Open in Social\]\(https:\/\/social\.acme\.test\/posts\/p1\/edit\)\n```\nPlan the week in 20 minutes\. \(x\)\n```\n_Tags: an @handle links to that account on X\._/);
  assert.match(m.message, /\*\*Instagram · @acme\*\*/);
  assert.deepEqual(w.files.slice(0, 2), ['X.jpg', 'Instagram.jpg']);
  assert.deepEqual(m.file_ids, ['f1', 'f2']);
  const lone = rootOf(w, 1);
  assert.match(lone.message, /Waiting for approval: Opening hours change in June\.\nGoes to: Facebook/);
  assert.match(lone.message, /\*\*Facebook · Acme on facebook\*\*/);
  assert.match(lone.message, /names show as plain text; pages aren't tagged/);
  // Announced once.
  assert.equal((await run(s, req, NOW + 60_000)).announced, 0);
  assert.equal(w.chat.filter((x) => !x.root_id).length, 2);
});

test('✅ from an approver approves every version; others\' reactions and the bot are ignored', async () => {
  const s = settings();
  const { w, req } = world();
  await run(s, req);
  const root = rootOf(w).id;
  w.reactions[root] = [{ user_id: 'u-sam', emoji_name: 'white_check_mark' }, { user_id: BOT, emoji_name: 'white_check_mark' }];
  await run(s, req, NOW + 60_000);
  assert.deepEqual(w.approved, []);
  w.reactions[root].push({ user_id: 'u-pat', emoji_name: 'white_check_mark' });
  const out = await run(s, req, NOW + 120_000);
  assert.equal(out.approved, 1);
  assert.deepEqual(w.approved, ['p1', 'p2']);
  assert.deepEqual(w.notes, [['p1', 'Approved in chat by Pat Example.'], ['p2', 'Approved in chat by Pat Example.']]);
  const reply = w.chat.at(-1);
  assert.equal(reply.root_id, root);
  assert.equal(reply.message, 'Approved: X · @acme Tue Jun 1, 15:00, Instagram · @acme Tue Jun 1, 15:00.');
  // Nothing again on the next check.
  await run(s, req, NOW + 180_000);
  assert.deepEqual(w.approved, ['p1', 'p2']);
  // ✅ taken away: the posts go back to waiting for approval.
  w.reactions[root] = [];
  await run(s, req, NOW + 240_000);
  assert.deepEqual(w.unapproved, ['p1', 'p2']);
  assert.match(w.chat.at(-1).message, /^Back to waiting for approval: X · @acme, Instagram · @acme\./);
  assert.ok(!w.chat.some((m) => /white_check_mark/.test(JSON.stringify(m.props || {}))), 'the bot adds no reactions');
});

test('✅ after a change in Social approves nothing and posts the current version', async () => {
  const s = settings();
  const { w, req } = world();
  await run(s, req);
  const root = rootOf(w).id;
  w.posts[0].content = 'Plan the week in 15 minutes.';
  w.reactions[root] = [{ user_id: 'u-pat', emoji_name: 'white_check_mark' }];
  await run(s, req, NOW + 60_000);
  assert.deepEqual(w.approved, []);
  const fresh = w.chat.filter((m) => !m.root_id).at(-1);
  assert.match(fresh.message, /Plan the week in 15 minutes\./);
  const why = w.chat.find((m) => m.root_id === root);
  assert.match(why.message, /^Nothing was approved: X · @acme changed in Social since this message\. The current version is here: https:\/\/chat\.acme\.test\/acme\/pl\/b\d+\. React on that one\./);
});

test('🚫 starts a fix: Claude asks, then on a clear yes the posts change and a new message replaces the old', async () => {
  const s = settings();
  const { w, req } = world({ claude: [
    { reply: 'Shall I make the X post shorter: "Plan your week in 20 minutes."?', ready: false },
    { reply: 'Done.', ready: true, texts: { x: 'Plan your week in 20 minutes. https://acme.example/tips' }, image: { kind: 'tip', title: 'Tip', text: 'Plan your week in 20 minutes.' } },
  ] });
  await run(s, req);
  const root = rootOf(w).id;
  w.reactions[root] = [{ user_id: 'u-pat', emoji_name: 'no_entry_sign' }];
  await run(s, req, NOW + 60_000);
  assert.match(w.chat.at(-1).message, /^These stay unpublished\. What should change\?/);
  w.human('u-pat', 'The X one is too long', root);
  await run(s, req, NOW + 120_000);
  assert.equal(w.chat.at(-1).message, 'Shall I make the X post shorter: "Plan your week in 20 minutes."?');
  const asked = w.claudeAsked[0];
  assert.equal(asked.key, 'sk-ant');
  assert.match(asked.body.system, /Brand voice for Acme/);
  assert.match(asked.body.messages[0].content, /x \(X · @acme\), Tue Jun 1, 15:00/);
  w.human('u-sam', 'yes do it', root);
  w.human('u-pat', 'Yes, go with that', root);
  await run(s, req, NOW + 180_000);
  assert.equal(w.claudeAsked.length, 2);
  assert.ok(!w.claudeAsked[1].body.messages.some((m) => /yes do it/.test(m.content)), 'non-approvers are left out');
  assert.deepEqual(w.puts.map(([id, b]) => [id, Object.keys(b).sort()]), [['p1', ['content', 'media']], ['p2', ['media']]]);
  assert.equal(w.puts[0][1].content, 'Plan your week in 20 minutes. https://acme.example/tips?utm_source=x&utm_medium=social&utm_campaign=social-fix');
  assert.deepEqual(w.renders.at(-1), { kind: 'tip', fields: { title: 'Tip', text: 'Plan your week in 20 minutes.' }, sizes: ['landscape', 'portrait'] });
  const next = w.chat.filter((m) => !m.root_id).at(-1);
  assert.match(next.message, /Plan your week in 20 minutes\. https:\/\/acme\.example\/tips\?utm_source=x/);
  assert.match(w.chat.at(-1).message, new RegExp(`^Done\\.\\n\\nReplaced by the new version: https://chat\\.acme\\.test/acme/pl/${next.id}$`));
  assert.equal(w.chat.at(-1).root_id, root);
  // The old message is no longer acted on.
  w.reactions[root] = [{ user_id: 'u-pat', emoji_name: 'white_check_mark' }];
  await run(s, req, NOW + 240_000);
  assert.deepEqual(w.approved, []);
});

test('"drop it" in the thread rejects and deletes the posts', async () => {
  const s = settings();
  const { w, req } = world();
  await run(s, req);
  const root = rootOf(w).id;
  w.human('u-sam', 'drop it', root);
  await run(s, req, NOW + 60_000);
  assert.deepEqual(w.rejected, [], 'only approvers');
  w.human('u-pat', 'Drop it.', root);
  const out = await run(s, req, NOW + 120_000);
  assert.equal(out.dropped, 1);
  assert.deepEqual(w.rejected, ['p1', 'p2']);
  assert.deepEqual(w.deleted, ['p1', 'p2'], 'dropped posts are deleted, not left as drafts');
  assert.equal(w.chat.at(-1).message, 'Rejected and deleted in Social: X · @acme, Instagram · @acme. They won\'t be published.');
  assert.ok(approvals.DROP.test('please reject them'));
  assert.ok(!approvals.DROP.test('drop it to 100 characters'));
});

test('a request: found in the CRM, quoted word for word, tagged per network, waiting for approval, then linked', async () => {
  const s = settings();
  const { w, req } = world({ claude: [
    { company: 'Globex Labs', quote: true, picture: false, customer_logo: false, when: null, about: 'Globex Labs quote', question: null },
    {
      question: null, quote: { text: 'Acme\'s planner cut our month-end close from two weeks to three days.', author: 'Jo Rivera', source: 'a CRM note' },
      posts: { x: '{tag} cut month-end close from two weeks to three days.', linkedin: 'How {tag} cut month-end close to three days.', instagram: 'Three days, not two weeks. {tag}' },
      card: { kind: 'quote' }, picture: null, alt: 'A quote card',
    },
  ] });
  w.posts = [];
  const ask = w.human('u-pat', 'Create a post and tag Globex Labs quoting their quote');
  w.human('u-sam', 'Make a post about Globex');
  const out = await run(s, req);
  assert.equal(out.requests, 1);
  assert.equal(w.claudeAsked.length, 2);
  assert.match(w.claudeAsked[1].body.messages[0].content, /Jo said: "Acme’s planner/);
  assert.match(w.claudeAsked[1].body.messages[0].content, /Website page https:\/\/www\.acme\.example\/customers/);
  assert.deepEqual(w.renders[0], { kind: 'quote', fields: { text: 'Acme\'s planner cut our month-end close from two weeks to three days.', author: 'Jo Rivera', role: 'Globex Labs' }, sizes: ['landscape', 'portrait'] });
  assert.deepEqual(w.creates.map((c) => [c.social_account_id, c.content, c.queue_slot]), [
    ['ax', '@globexlabs cut month-end close from two weeks to three days.', '2027-06-02T15:00:00Z'],
    ['al', 'How Globex Labs cut month-end close to three days.', '2027-06-02T15:00:00Z'],
    ['ai', 'Three days, not two weeks. Globex Labs', '2027-06-02T15:00:00Z'],
  ]);
  assert.equal(new Set(w.creates.map((c) => c.post_group_id)).size, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'topics.json'), 'utf8'))[w.creates[0].post_group_id];
  assert.deepEqual(saved.card, { kind: 'quote', fields: { text: 'Acme\'s planner cut our month-end close from two weeks to three days.', author: 'Jo Rivera', role: 'Globex Labs' } }, 'the card is kept for fixes');
  const reply = w.chat.find((m) => m.root_id === ask);
  assert.match(reply.message, /^Drafted 3 posts \(X · @acme, LinkedIn · Acme on LinkedIn, Instagram · @acme\)\./);
  assert.match(reply.message, /No Instagram handle on Globex Labs's CRM record: the Instagram post names it without a tag\./);
  // The approval message, linked from the request.
  await run(s, req, NOW + 60_000);
  const m = w.chat.filter((x) => !x.root_id).at(-1);
  assert.match(m.message, /^#### Waiting for approval: Globex Labs quote\nGoes to: X, LinkedIn, Instagram/);
  assert.match(m.message, /Quote from a CRM note\./);
  assert.equal(w.chat.at(-1).root_id, ask);
  assert.equal(w.chat.at(-1).message, `The posts are waiting for approval here: https://chat.acme.test/acme/pl/${m.id}`);
});

test('a request: the company\'s name shows once on the card; limits are in the prompt; a long X post drops link tracking to fit', async () => {
  const s = settings();
  const link = 'https://www.acme.example/demo/';
  const x = `"Planning is easier now." {tag} ${'a'.repeat(280 - 47 - link.length)} ${link}`;
  const { w, req } = world({ claude: [
    { company: 'Globex Labs', quote: true, picture: false, customer_logo: false, when: null, about: 'Globex Labs quote', question: null },
    {
      question: null, quote: { text: 'Planning is easier now.', author: 'Globex Labs', source: 'the customers page' },
      posts: { x, linkedin: `{tag}: "Planning is easier now." ${'b'.repeat(2990)}`, instagram: '"Planning is easier now." {tag} Book a demo: https://www.acme.example/demo/?ref=1.' },
      card: { kind: 'quote' }, picture: null, alt: 'A quote card',
    },
  ] });
  w.posts = [];
  const ask = w.human('u-pat', 'Quote Globex Labs');
  await run(s, req);
  assert.match(w.claudeAsked[1].body.messages[0].content, /- "x": at most 270 characters; one clear point/);
  assert.match(w.claudeAsked[1].body.messages[0].content, /- "linkedin": at most 1300 characters/);
  assert.deepEqual(w.renders[0].fields, { text: 'Planning is easier now.', author: 'Globex Labs' });
  const toX = w.creates.find((c) => c.social_account_id === 'ax');
  assert.ok([...toX.content].length <= 280);
  assert.ok(toX.content.endsWith(link), 'the link without tracking');
  assert.equal(w.creates.find((c) => c.social_account_id === 'ai').content, '"Planning is easier now." Globex Labs Book a demo: acme.example/demo.', 'Instagram gets the bare address');
  assert.match(w.claudeAsked[1].body.messages[0].content, /- "instagram": at most 1000 characters; .*links in captions don't work/);
  assert.match(w.chat.find((m) => m.root_id === ask).message, /^Drafted 2 posts \(X · @acme, Instagram · @acme\)\.[\s\S]*Left out: LinkedIn · Acme on LinkedIn: \d+ characters, over its limit of 3000\./);
});

test('a request with a quote that isn\'t in the sources, or an unknown company, gets a question', async () => {
  const s = settings();
  const { w, req } = world({ claude: [
    { company: 'Globex Labs', quote: true },
    { quote: { text: 'Acme is the best partner we ever had.' }, posts: { x: 'x' }, card: { kind: 'quote' } },
  ] });
  w.posts = [];
  const ask = w.human('u-pat', 'Quote Globex Labs');
  await run(s, req);
  assert.match(w.chat.find((m) => m.root_id === ask).message, /^I couldn't find a quote from Globex Labs word for word in the CRM notes or the website pages\./);
  assert.equal(w.creates.length, 0);
  assert.equal(requests.handleFromLink('x', 'https://twitter.com/globex'), '@globex');
  assert.equal(requests.handleFromLink('instagram', 'https://www.instagram.com/globex.co/'), '@globex.co');
  assert.equal(requests.handleFromLink('x', 'https://x.com/intent/follow'), null);
  assert.equal(requests.tagFor('linkedin', { name: 'Globex', handles: { x: '@globex' } }), 'Globex');
  assert.equal(requests.tagFor('x', { name: 'Globex', handles: {} }), 'Globex');
});

test('not set up, or another check running: nothing happens', async () => {
  const { req } = world();
  assert.deepEqual(await run(settings({ chat: { token: 'b', approvalsChannelId: '' } }), req), { skipped: 'no approvals channel' });
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'approvals.lock'), 'x');
  assert.deepEqual(await run(s, req, Date.now()), { skipped: 'another check is running' });
});

test('n8n Code nodes have no URL class: the Social code splits addresses itself', () => {
  const L = require('../social/lib.js');
  assert.deepEqual(L.parseUrl('https://Social.Acme.test/storage/m/1.jpg?x=1#top'), { protocol: 'https:', hostname: 'social.acme.test', host: 'social.acme.test', origin: 'https://social.acme.test', pathname: '/storage/m/1.jpg', search: '?x=1' });
  assert.equal(L.parseUrl('/storage/m/1.jpg', 'https://social.acme.test').host, 'social.acme.test');
  assert.equal(L.parseUrl('http://social:80/a').host, 'social:80');
  assert.equal(L.parseUrl('javascript:alert(1)'), null);
  assert.equal(L.parseUrl('//globex.example/a', 'https://social.acme.test'), null);
  for (const f of ['approvals.js', 'requests.js', 'weekly.js', 'lib.js', 'alerts.js', 'digest.js', 'wins.js']) {
    const src = fs.readFileSync(path.join(__dirname, '../social', f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\bnew URL\(|\bURLSearchParams\b|\bfetch\(/, f);
  }
});

test('an image that can\'t be read from Social is said in the message, not dropped silently', async () => {
  const s = settings();
  const { w, req } = world();
  w.posts[0].media = [{ id: 'm-x', url: 'https://cdn.globex.example/a.jpg', type: 'image' }];
  await run(s, req);
  assert.match(rootOf(w).message, /\*\*X · @acme\*\*[\s\S]*_The image couldn't be attached here \(the image is at https:\/\/cdn\.globex\.example\/a\.jpg, not in Social\); see it in Social\._/);
  assert.deepEqual(rootOf(w).file_ids, ['f1'], 'the Instagram image is still attached');
});

test('a fix that changes only the look, or leaves fields out, keeps the card the posts were made with', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'topics.json'), JSON.stringify({ g1: { title: 'Monday planning tip', card: { kind: 'quote', fields: { text: 'Planning is easier now.', author: 'Globex' } } } }));
  const { w, req } = world({ claude: [
    { reply: 'Done.', ready: true, image: { style: 'cream' } },
    { reply: 'Done.', ready: true, image: { kind: 'quote', role: 'Operations' } },
  ] });
  await run(s, req);
  const root = rootOf(w).id;
  w.reactions[root] = [{ user_id: 'u-pat', emoji_name: 'no_entry_sign' }];
  await run(s, req, NOW + 60_000);
  w.human('u-pat', 'Use the cream look', root);
  await run(s, req, NOW + 120_000);
  assert.deepEqual(w.renders.at(-1).fields, { text: 'Planning is easier now.', author: 'Globex' });
  assert.equal(w.renders.at(-1).kind, 'quote');
  const next = w.chat.filter((m) => !m.root_id).at(-1).id;
  w.reactions[next] = [{ user_id: 'u-pat', emoji_name: 'no_entry_sign' }];
  await run(s, req, NOW + 180_000);
  w.human('u-pat', 'Add their team under the name', next);
  await run(s, req, NOW + 240_000);
  assert.deepEqual(w.renders.at(-1).fields, { text: 'Planning is easier now.', author: 'Globex', role: 'Operations' });
  const kept = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'topics.json'), 'utf8')).g1.card;
  assert.deepEqual(kept, { kind: 'quote', fields: { text: 'Planning is easier now.', author: 'Globex', role: 'Operations' } });
});

test('a request for a week\'s posts queues that week for the weekly posts and says so', async () => {
  const s = settings();
  const { w, req } = world({ claude: [{ company: null, quote: false, week: 'next', about: 'Next week\'s posts', question: null }] });
  w.posts = [];
  const ask = w.human('u-pat', 'Create next week\'s posts');
  await run(s, req);
  assert.equal(w.claudeAsked.length, 1, 'no posts are written here');
  assert.match(w.claudeAsked[0].body.system, /"week": when they ask for a whole week's posts/);
  const queued = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'week-requests.json'), 'utf8')).list;
  assert.deepEqual(queued.map((q) => [q.root, q.from]), [[ask, '2027-06-07']]);
  assert.match(w.chat.find((m) => m.root_id === ask).message, /^On it: drafting the posts for the week of Jun 7 to Jun 13/);
  assert.equal(w.creates.length, 0);
});

test('"drop it": a post that can\'t be deleted stays as a draft, and says so', async () => {
  const s = settings();
  const { w, req } = world();
  w.keepP2 = true;
  await run(s, req);
  const root = rootOf(w).id;
  w.human('u-pat', 'drop it', root);
  await run(s, req, NOW + 60_000);
  assert.equal(w.chat.at(-1).message, 'Rejected and deleted in Social: X · @acme. They won\'t be published.\nRejected, but kept as drafts in Social (they couldn\'t be deleted): Instagram · @acme.');
  assert.deepEqual(w.notes.map(([id]) => id), ['p2']);
});

test('in an approved message\'s thread: "add an X version" queues one for that topic; anything else gets how-to', async () => {
  const s = settings();
  const { w, req } = world();
  await run(s, req);
  const root = rootOf(w).id;
  w.reactions[root] = [{ user_id: 'u-pat', emoji_name: 'white_check_mark' }];
  await run(s, req, NOW + 60_000);
  assert.deepEqual(w.approved, ['p1', 'p2']);
  w.human('u-pat', 'Can we move it?', root);
  await run(s, req, NOW + 120_000);
  assert.match(w.chat.at(-1).message, /^These are approved and stay as they are\. To change them, take back your ✅ first\. To add another network, say "add an X version"/);
  w.human('u-pat', 'Add a LinkedIn version', root);
  await run(s, req, NOW + 180_000);
  const q = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'week-requests.json'), 'utf8')).list;
  assert.deepEqual(q.map((e) => [e.root, e.from, e.add, e.groups]), [[root, '2027-05-31', ['linkedin'], ['g1']]]);
  assert.match(w.chat.at(-1).message, /^On it: writing a LinkedIn version of this topic for a free slot in the week of May 31 to Jun 6\./);
  assert.deepEqual(w.approved, ['p1', 'p2'], 'the approved posts stay approved');
  assert.ok(approvals.ADD.test('add an X version'));
  assert.ok(approvals.ADD.test('Please add a twitter one too.'));
  assert.ok(!approvals.ADD.test('add an X version and change the time'));
});

test('a request to add X versions of a week\'s posts queues them as such', async () => {
  const s = settings();
  const { w, req } = world({ claude: [{ company: null, week: 'next', add: ['x'], about: 'X versions', question: null }] });
  w.posts = [];
  const ask = w.human('u-pat', 'Add X versions of next week\'s posts');
  await run(s, req);
  const q = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'week-requests.json'), 'utf8')).list;
  assert.deepEqual(q.map((e) => [e.root, e.from, e.add]), [[ask, '2027-06-07', ['x']]]);
  assert.match(w.chat.find((m) => m.root_id === ask).message, /^On it: writing X versions of the topics planned for the week of Jun 7 to Jun 13/);
});
