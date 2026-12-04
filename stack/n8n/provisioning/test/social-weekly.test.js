// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const weekly = require('../social/weekly.js');
const L = require('../social/lib.js');
const { build, ensureCompanyLinks } = require('../social/setup.js');

const NOW = Date.parse('2027-05-31T07:00:00Z'); // a Monday

// A state folder where idea i0 and blog post 102 were used last week.
const usedDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-weekly-'));
  fs.writeFileSync(path.join(dir, 'weekly.json'), JSON.stringify({ ideas: { i0: NOW - 864e5 }, blog: { 102: NOW - 864e5 } }));
  return dir;
};

const settings = (over = {}) => ({
  timezone: 'UTC',
  stateDir: usedDir(),
  trypost: { url: 'http://social:80', host: 'social.acme.test', apiKey: 'key-1' },
  chat: { url: 'http://mattermost:8065', host: 'chat.acme.test', token: 'bot-1', channelId: 'ch-social' },
  images: { url: 'http://social-images:8080', key: 'rk' },
  automations: { url: 'http://social:80', key: 'ak' },
  weekly: { maxPosts: 4, aiPictures: 1, blogUrl: 'https://blog.acme.example' },
  ...over,
});

// A fake for n8n's httpRequest: routes are 'METHOD host/path' -> ({ query, body, headers }) -> body | { status, body }.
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
    return r && r.status ? { statusCode: r.status, headers: {}, body: r.body } : { statusCode: 200, headers: {}, body: r };
  };
  request.binary = request;
  request.calls = calls;
  return request;
}

const account = (id, platform, over = {}) => ({ id, platform, display_name: `Acme ${id}`, status: 'connected', has_posting_schedule: true, max_content_length: platform === 'x' ? 280 : 3000, ...over });

function world({ slots, ideas, posts, brand, research, planned } = {}) {
  const st = { renders: [], uploads: [], creates: [], notes: [], moved: [], said: [] };
  const free = slots || {
    ax: ['2027-05-31T07:10:00Z', '2027-06-01T15:00:00Z', '2027-06-02T15:00:00Z', '2027-06-03T15:00:00Z', '2027-06-08T15:00:00Z'],
    al: ['2027-06-01T16:00:00Z'],
    ai: ['2027-06-01T17:00:00Z', '2027-06-04T17:00:00Z'],
  };
  const req = fake({
    'GET social/api/social-accounts': () => ({
      data: [account('ax', 'x'), account('al', 'linkedin-page'), account('ai', 'instagram-facebook'),
        account('af', 'facebook', { has_posting_schedule: false }), account('ay', 'youtube'), account('ad', 'x', { status: 'disconnected' })],
      meta: { last_page: 1 },
    }),
    'GET social/api/channels/*/queue/slots': ({ url }) => ({ slots: free[url.pathname.split('/')[3]] || [] }),
    'GET social/api/posts': () => ({ data: planned || [], meta: { last_page: 1 } }),
    'GET social/storage/medias/*': ({ url }) => Buffer.from(`bytes-of-${url.pathname.split('/').pop()}`),
    'GET social/api/idea-stages': () => [{ id: 'st1', name: 'To Do' }, { id: 'st2', name: 'In Progress' }],
    'GET social/api/ideas': ({ query }) => ({ data: (ideas || [
      { id: 'i0', idea_stage_id: 'st1', title: 'Used already', body: '' },
      { id: 'i1', idea_stage_id: 'st1', title: 'Monday planning tip', body: 'Plan the week in 20 minutes: list, rank, block time.' },
    ]).filter(() => query['stages[]'] === 'st1'), meta: { last_page: 1 } }),
    'GET blog.acme.example/wp-json/wp/v2/posts': () => posts || [
      { id: 101, link: 'https://blog.acme.example/guide/', slug: 'planning-guide', title: { rendered: 'Our Planning Guide &amp; checklist' }, excerpt: { rendered: '<p>Twelve pages on planning.</p>' } },
      { id: 102, link: 'https://blog.acme.example/old/', slug: 'old', title: { rendered: 'Old' }, excerpt: { rendered: '' } },
    ],
    'GET social-images:8080/brand': ({ headers }) => (headers['X-Render-Key'] === 'rk' ? (brand || { voice_prompt: 'Brand voice for Acme. Tone: warm.', ai_pictures: true }) : { status: 403, body: {} }),
    'POST social-images:8080/render': ({ body }) => {
      st.renders.push(body);
      if (body.kind === 'stat' && !body.fields.text) return { status: 400, body: { message: 'a stat card needs text' } };
      return { kind: body.kind, ai_picture: !!body.ai_prompt, alt: 'card alt', images: body.sizes.map((size) => ({ size, type: 'image/jpeg', data: Buffer.from(`img-${body.kind}-${size}`).toString('base64') })) };
    },
    'POST social/api/uploads': ({ body, headers }) => {
      st.uploads.push({ text: body.toString('latin1'), type: headers['Content-Type'] });
      return { status: 201, body: { upload_token: `tok-${st.uploads.length}` } };
    },
    'POST social/oss-automations.php': ({ body, headers }) => {
      st.creates.push({ body, key: headers['X-Oss-Automations-Key'], host: headers.Host });
      if (body.social_account_id === 'al') return { status: 500, body: { ok: false, message: 'TryPost didn\'t hold the post for approval; it was saved as a draft instead.' } };
      const id = `p${st.creates.length}`;
      return { status: 201, body: { ok: true, post: { id, status: 'pending_approval', scheduled_at: (body.queue_slot || body.scheduled_at).replace('T', ' ').replace('Z', '') } } };
    },
    'POST social/api/posts/*/notes': ({ body }) => { st.notes.push(body.body); return { id: 'n1' }; },
    'PUT social/api/ideas/*': ({ body, url }) => { st.moved.push([url.pathname.split('/')[3], body.idea_stage_id]); return { id: 'i1' }; },
    'POST mattermost:8065/api/v4/posts': ({ body }) => { st.said.push(body.message); (st.threads = st.threads || []).push(body); return { id: 'm1' }; },
    'POST api.anthropic.com/v1/messages': ({ body }) => {
      (st.asked = st.asked || []).push(body);
      if (/^Shorten this/.test(body.system)) return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ text: st.short || 'Plan the week in 20 minutes. https://blog.acme.example/guide/' }) }] };
      return research || { content: [], stop_reason: 'end_turn' };
    },
  });
  return { req, st };
}

const answer = (obj) => ({ content: [{ type: 'text', text: 'Here you go:\n' + JSON.stringify(obj) }] });

test('plan: one post per free slot this week on X, LinkedIn and Instagram, ideas first, capped per run', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'weekly.json'), JSON.stringify({ ideas: { i0: NOW - 864e5 }, blog: { 102: NOW - 864e5 } }));
  const { req } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => [i.topic.source, i.topic.id]), [['idea', 'i1'], ['blog', 101]]);
  assert.deepEqual(items[0].channels.map((c) => [c.id, c.slot]), [['ax', '2027-06-01T15:00:00Z'], ['al', '2027-06-01T16:00:00Z'], ['ai', '2027-06-01T17:00:00Z']]);
  assert.deepEqual(items[1].channels.map((c) => c.id), ['ax'], 'four posts at most');
  assert.equal(items[0].picture, true);
  assert.equal(items[1].picture, false, 'one AI picture a week');
  assert.match(items[0].system, /Brand voice for Acme\. Tone: warm\./);
  assert.match(items[0].system, /"x", "linkedin", "instagram"/);
  assert.match(items[0].system, /"picture"/);
  assert.doesNotMatch(items[1].system, /"picture"/);
  assert.match(items[0].prompt, /- "x": at most 270 characters/);
  assert.match(items[1].system, /written as \{url\}/);
  assert.match(items[1].prompt, /Title: Our Planning Guide & checklist\nTwelve pages on planning\.\nLink: https:\/\/blog\.acme\.example\/guide\//);
  assert.equal(items[1].campaign, 'planning-guide');
  assert.equal(items[0].campaign, 'weekly-2027-05-31');
  assert.ok(!req.calls.some((c) => c.key.includes('/channels/af/') || c.key.includes('/channels/ay/') || c.key.includes('/channels/ad/')));
});

test('finish: posts wait for approval in their slots with their image; a summary goes to ~social', async () => {
  const s = settings();
  const { req, st } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const answers = [
    answer({ posts: { x: 'Plan the week in 20 minutes. https://acme.example/tips', linkedin: 'A longer LinkedIn post.', instagram: 'Plan your week.\n#planning' }, card: { kind: 'tip', title: 'Monday tip', text: 'Plan the week in 20 minutes.' }, picture: 'A tidy desk with a paper planner in morning light', alt: 'A desk with a planner' }),
    answer({ posts: { x: 'Our Planning Guide is out: {url}' }, card: { kind: 'stat', value: '12' }, alt: '' }),
  ];
  const out = await weekly.finish({ settings: s, fs, request: req, plan: items, answers, now: NOW });

  assert.deepEqual(st.renders[0], { kind: 'picture', fields: {}, ai_prompt: 'A tidy desk with a paper planner in morning light', sizes: ['landscape', 'portrait'] });
  // The stat card is refused; the blog post falls back to a cover.
  assert.deepEqual(st.renders.slice(1).map((r) => r.kind), ['stat', 'blog_cover']);
  assert.deepEqual(st.renders[2].sizes, ['landscape']);

  assert.equal(st.creates.length, 4);
  for (const c of st.creates) {
    assert.equal(c.key, 'ak');
    assert.equal(c.host, 'social.acme.test');
    assert.ok(c.body.queue_slot && c.body.media[0].upload_token);
  }
  const x = st.creates[0].body;
  assert.equal(x.social_account_id, 'ax');
  assert.equal(x.queue_slot, '2027-06-01T15:00:00Z');
  assert.equal(x.content, 'Plan the week in 20 minutes. https://acme.example/tips?utm_source=x&utm_medium=social&utm_campaign=weekly-2027-05-31');
  assert.deepEqual(x.media, [{ upload_token: 'tok-1', alt: 'A desk with a planner' }]);
  assert.match(st.uploads[0].text, /name="media"; filename="picture-landscape\.jpg"\r\nContent-Type: image\/jpeg\r\n\r\nimg-picture-landscape/);
  assert.match(st.uploads[2].text, /img-picture-portrait/, 'Instagram gets the portrait size');
  assert.equal(st.creates[3].body.content, 'Our Planning Guide is out: https://blog.acme.example/guide/?utm_source=x&utm_medium=social&utm_campaign=planning-guide');
  // A topic's posts share one group, so they make one approval message.
  const groups = st.creates.map((c) => c.body.post_group_id);
  assert.equal(groups[0], groups[1]);
  assert.notEqual(groups[0], groups[3]);
  const topics = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'topics.json'), 'utf8'));
  assert.deepEqual(topics[groups[0]].title, 'Monday planning tip');
  assert.deepEqual(topics[groups[3]].notes, ['From the blog post https://blog.acme.example/guide/']);

  assert.equal(st.notes.length, 3);
  assert.match(st.notes[0], /^Written by Claude for the week of May 31 to Jun 6, from the idea "Monday planning tip"/);
  assert.match(st.notes[0], /publishes only once someone approves it/);
  assert.deepEqual(st.moved, [['i1', 'st2']]);
  const saved = JSON.parse(fs.readFileSync(path.join(s.stateDir, 'weekly.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved.ideas), ['i0', 'i1']);
  assert.deepEqual(Object.keys(saved.blog), ['101', '102']);

  assert.deepEqual([out.made, out.skipped, out.ai_pictures], [3, 1, 1]);
  const msg = st.said.at(-1);
  assert.match(msg, /^#### Social: posts for the week of May 31 to Jun 6/);
  assert.match(msg, /3 posts are waiting for approval in their queue slots\. Nothing publishes until someone approves it/);
  assert.match(msg, /- Tue Jun 1, 15:00 · Acme ax · Plan the week .* · \[Review\]\(https:\/\/social\.acme\.test\/posts\/p1\/edit\)/);
  assert.match(msg, /1 AI picture made \(billed to the company's OpenAI account\)/);
  assert.match(msg, /Left out \(1\):\n- "Monday planning tip" on Acme al: TryPost didn't hold the post for approval/);
});

test('finish: an unreadable answer, or a post over the limit with no Claude key to shorten it, is left out', async () => {
  const s = settings();
  const { req, st } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const out = await weekly.finish({
    settings: s, fs, request: req, plan: items,
    answers: [{ error: 'overloaded' }, answer({ posts: { x: 'x'.repeat(300) }, card: { kind: 'blog_cover', title: 'Guide' } })],
    now: NOW,
  });
  assert.equal(out.made, 0);
  assert.equal(st.creates.length, 0);
  assert.match(out.text, /Claude gave no usable answer/);
  assert.match(out.text, /300 characters, over its limit of 280/);
  assert.match(out.text, /No posts were made this week/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.stateDir, 'weekly.json'), 'utf8')).blog[101], undefined, 'the topic stays for next week');
});

test('plan: nothing to do is said in chat; not set up is an error', async () => {
  const none = world({ slots: { ax: ['2027-06-08T15:00:00Z'] } });
  assert.deepEqual(await weekly.plan({ settings: settings(), fs, request: none.req, now: NOW }), []);
  assert.match(none.st.said[0], /No free queue slots left in that week/);
  const empty = world({ ideas: [], posts: [] });
  assert.deepEqual(await weekly.plan({ settings: settings(), fs, request: empty.req, now: NOW }), []);
  assert.match(empty.st.said[0], /No ideas in the first stage of the Ideas board and no new blog posts/);
  await assert.rejects(weekly.plan({ settings: settings({ automations: { key: '' } }), fs, request: none.req, now: NOW }), /not set up: run scripts\/setup-social\.sh/);
  await assert.rejects(weekly.plan({ settings: null, fs, request: none.req, now: NOW }), /not set up/);
});

test('plan: without AI pictures in the workspace, every topic gets a card', async () => {
  const { req } = world({ brand: { voice_prompt: '', ai_pictures: false } });
  const items = await weekly.plan({ settings: settings({ weekly: { maxPosts: 12, aiPictures: 5, blogUrl: '' } }), fs, request: req, now: NOW });
  assert.ok(items.length >= 1);
  assert.ok(items.every((i) => !i.picture));
  assert.match(items[0].system, /No brand voice is set/);
  assert.ok(!req.calls.some((c) => c.key.startsWith('GET blog.')), 'no blog without its address');
});

test('settings: the weekly limits are clamped; the blog address must be https', () => {
  const s = build({ SOCIAL_HOST: 'social.acme.test', RENDER_KEY: 'rk', AUTOMATIONS_KEY: 'ak', WEEKLY_MAX_POSTS: '99', WEEKLY_AI_PICTURES: '-1', WEEKLY_BLOG_URL: 'https://blog.acme.example/' });
  assert.deepEqual(s.images, { url: 'http://social-images:8080', key: 'rk' });
  assert.deepEqual(s.automations, { url: 'http://social:80', key: 'ak' });
  assert.deepEqual(s.weekly, { maxPosts: 30, aiPictures: 0, blogUrl: 'https://blog.acme.example' });
  assert.deepEqual(build({ WEEKLY_BLOG_URL: 'http://blog.acme.example' }).weekly, { maxPosts: 12, aiPictures: 2, blogUrl: '' });
});

test('plan: the workspace\'s picture rules go with a picture, never with a card', async () => {
  const { req } = world({ brand: { voice_prompt: '', ai_pictures: true, picture_rules: 'Show people in a bright office.' } });
  const items = await weekly.plan({ settings: settings({ weekly: { maxPosts: 12, aiPictures: 1, blogUrl: '' } }), fs, request: req, now: NOW });
  const withPicture = items.filter((i) => i.picture);
  assert.equal(withPicture.length, 1);
  assert.match(withPicture[0].system, /Every picture description follows these rules:\n"""\nShow people in a bright office\.\n"""/);
  assert.ok(items.filter((i) => !i.picture).every((i) => !/picture description follows/.test(i.system)));
});

test('brand voice with pictures: the voice, then the picture rules when set', async () => {
  const { req } = world({ brand: { voice_prompt: 'Voice.', picture_rules: ' No pets. ' } });
  assert.equal(await L.brandVoice({ settings: settings(), request: req, pictures: true }), 'Voice.\n\nEvery picture description follows these rules:\n"""\nNo pets.\n"""');
  assert.equal(await L.brandVoice({ settings: settings(), request: req }), 'Voice.');
  assert.equal(L.pictureRules(''), '');
});

test('brand voice for the content workflows: empty when not set up or not answering', async () => {
  const { req } = world();
  assert.equal(await L.brandVoice({ settings: settings(), request: req }), 'Brand voice for Acme. Tone: warm.');
  assert.equal(await L.brandVoice({ settings: settings({ images: { key: '' } }), request: req }), '');
  assert.equal(await L.brandVoice({ settings: settings({ images: { url: 'http://nowhere:1', key: 'rk' } }), request: req }), '');
  assert.equal(await L.brandVoice({ settings: null, request: req }), '');
});

test('the workflows: weekly posts run Claude with the Anthropic credential; the blog workflow adds the voice', () => {
  const w = JSON.parse(fs.readFileSync(path.join(__dirname, '../social/workflows/social-weekly.json'), 'utf8'));
  const claude = w.nodes.find((n) => n.type === '@n8n/n8n-nodes-langchain.anthropic');
  assert.deepEqual(claude.credentials, { anthropicApi: { id: 'anthropic', name: 'Anthropic' } });
  assert.equal(claude.parameters.options.system, '={{ $json.system }}');
  assert.deepEqual(w.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger').parameters.rule.interval[0], { field: 'minutes', minutesInterval: 2 });
  assert.match(w.nodes.find((n) => n.name === 'Plan the week').parameters.jsCode, /weekly\.due\(\{ settings, fs, trigger: manual \? 'manual' : 'poll' \}\);\nif \(!job\) return \[\];/);
  assert.deepEqual(w.connections['Plan the week'].main[0].map((c) => c.node), ['Claude writes the posts']);
  assert.match(w.nodes.find((n) => n.name === 'Make the posts').parameters.jsCode, /weekly\.js'\)\.finish/);
  const blog = JSON.parse(fs.readFileSync(path.join(__dirname, '../../content/content-blog-to-social.json'), 'utf8'));
  assert.deepEqual(blog.connections['One item per post'].main[0].map((c) => c.node), ['Brand voice']);
  assert.deepEqual(blog.connections['Brand voice'].main[0].map((c) => c.node), ['Claude writes the social posts']);
  assert.match(blog.nodes.find((n) => n.name === 'Brand voice').parameters.jsCode, /brandVoice/);
  assert.equal(blog.nodes.find((n) => n.name === 'Claude writes the social posts').parameters.options.system, '={{ $json.system }}');
});

test('CRM link fields: adds only the missing ones, X included', async () => {
  const posted = [];
  const call = async (method, p, opts = {}) => {
    if (method === 'GET') return { body: { data: { objects: [{ id: 'obj-co', nameSingular: 'company', fields: [{ name: 'linkedinLink' }, { name: 'facebookLink' }] }] } } };
    posted.push(opts.json);
    return { body: {} };
  };
  assert.deepEqual(await ensureCompanyLinks(call), ['xLink', 'instagramLink']);
  assert.deepEqual(posted.map((f) => [f.name, f.label, f.icon, f.objectMetadataId]), [['xLink', 'X', 'IconBrandX', 'obj-co'], ['instagramLink', 'Instagram', 'IconBrandInstagram', 'obj-co']]);
});

test('links: tracking on most networks; on Instagram the bare address', () => {
  assert.equal(weekly.tagLinks('See https://acme.example/a.', 'x', 'c1'), 'See https://acme.example/a?utm_source=x&utm_medium=social&utm_campaign=c1.');
  assert.equal(weekly.tagLinks('See https://www.acme.example/guide/?utm_source=x#top, then https://acme.example!', 'instagram', 'c1'), 'See acme.example/guide, then acme.example!');
});

const STYLE_LIST = {
  cream: { use: 'light', usual_for: ['blog_cover'], second_for: ['quote'] },
  bold: { use: 'loud', usual_for: ['stat', 'picture'], second_for: ['announcement'] },
  blueprint: { use: 'grid', usual_for: ['tip'], second_for: ['blog_cover'] },
  stripes: { use: 'striped', usual_for: [], second_for: ['tip'] },
  card: { use: 'card', usual_for: ['quote'], second_for: [] },
  night: { use: 'dark', usual_for: ['announcement'], second_for: ['stat', 'picture'] },
};

test('styles: the kind\'s usual look, its second after a repeat, stripes at most once in four unless asked', () => {
  const pick = (o) => L.pickStyle({ styles: STYLE_LIST, ...o });
  assert.equal(pick({ kind: 'quote' }), 'card');
  assert.equal(pick({ kind: 'quote', recent: ['card'] }), 'cream');
  assert.equal(pick({ kind: 'tip', wanted: 'stripes', recent: ['bold'] }), 'stripes');
  assert.equal(pick({ kind: 'tip', wanted: 'stripes', recent: ['stripes', 'bold', 'card'] }), 'blueprint');
  assert.equal(pick({ kind: 'tip', wanted: 'stripes', asked: true, recent: ['stripes'] }), 'stripes');
  assert.equal(pick({ kind: 'stat', wanted: 'bold', recent: ['bold'] }), 'night');
  assert.equal(pick({ kind: 'stat', wanted: 'neon' }), 'bold');
  assert.equal(pick({ kind: 'tip', recent: ['stripes', 'card', 'blueprint'] }), 'blueprint', 'no second stripes within four');
  assert.equal(L.pickStyle({ kind: 'tip', styles: undefined }), undefined);
});

test('finish: each image gets a style, and the next image of the same kind takes its second look', async () => {
  const s = settings();
  const { req, st } = world({ brand: { voice_prompt: '', ai_pictures: false, styles: STYLE_LIST } });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  assert.match(items[0].system, /"style", one of: cream \(light\)/);
  const answers = items.map(() => answer({ posts: { x: 'A tip.', linkedin: 'A tip.', instagram: 'A tip.' }, card: { kind: 'tip', title: 'Tip', text: 'Plan ahead.' }, alt: 'x' }));
  await weekly.finish({ settings: s, fs, request: req, plan: items, answers, now: NOW });
  assert.deepEqual(st.renders.slice(0, 2).map((r) => r.style), ['blueprint', 'stripes']);
});

test('due: a request first, a manual run is next week, and from Monday 7:00 the following week once; the first check skips ahead', () => {
  const s = settings();
  const fri = Date.parse('2027-05-28T12:00:00Z');
  assert.equal(weekly.due({ settings: s, fs, now: fri }), null, 'the first check only records where to start');
  assert.equal(weekly.due({ settings: s, fs, now: Date.parse('2027-05-31T06:59:00Z') }), null);
  // Monday May 31 plans the week of June 7; the week of May 31 is left to a request.
  assert.deepEqual(weekly.due({ settings: s, fs, now: Date.parse('2027-05-31T07:01:00Z') }), { offset: 1, auto: true });
  assert.equal(weekly.due({ settings: s, fs, now: Date.parse('2027-05-31T07:03:00Z') }), null, 'once a week');
  assert.equal(weekly.due({ settings: s, fs, now: Date.parse('2027-06-04T09:00:00Z') }), null);
  assert.deepEqual(weekly.due({ settings: s, fs, now: Date.parse('2027-06-07T07:01:00Z') }), { offset: 1, auto: true });
  assert.deepEqual(weekly.due({ settings: s, fs, now: Date.parse('2027-06-09T10:00:00Z'), trigger: 'manual' }), { offset: 1 });
  weekly.queueWeek(fs, s, { root: 'r1', from: '2027-06-14', at: 1 });
  assert.deepEqual(weekly.due({ settings: s, fs, now: Date.parse('2027-06-09T10:00:00Z') }), { root: 'r1', from: '2027-06-14', at: 1 });
  assert.equal(weekly.due({ settings: s, fs, now: Date.parse('2027-06-09T10:02:00Z') }), null, 'a request is taken once');
});

test('plan: a requested week uses only that week\'s slots, and answers in the request\'s thread', async () => {
  const s = settings({ chat: { url: 'http://mattermost:8065', host: 'chat.acme.test', token: 'bot-1', channelId: 'ch-social', approvalsChannelId: 'ch-appr' } });
  const { req } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW, job: { root: 'r1', from: '2027-06-07' } });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].channels.map((c) => [c.id, c.slot]), [['ax', '2027-06-08T15:00:00Z']]);
  assert.equal(items[0].reply, 'r1');
  assert.equal(items[0].week, 'Jun 7 to Jun 13');
});

test('research: facts from allowed sites the tools actually opened, linked to their source; others dropped', async () => {
  const s = settings({ sources: ['gov.example'], claude: { key: 'sk-ant', model: 'claude-test' }, quotePages: ['https://www.acme.example/customers'], weekly: { maxPosts: 12, aiPictures: 1, blogUrl: 'https://blog.acme.example' } });
  const answer = { topics: [
    { title: 'Password checks', kind: 'tip', fact: 'Change shared passwords after each staff change.', source_url: 'https://www.gov.example/passwords', evidence: 'Shared passwords should be changed whenever someone leaves.' },
    { title: 'Made up', kind: 'stat', fact: '99% of something.', source_url: 'https://www.gov.example/never-opened', evidence: 'This page was never opened by the tools.' },
    { title: 'Off site', kind: 'stat', fact: 'A number.', source_url: 'https://competitor.example/blog', evidence: 'A sentence from a site that is not allowed.' },
  ] };
  const { req, st } = world({ research: { stop_reason: 'end_turn', content: [
    { type: 'server_tool_use', name: 'web_search', input: { query: 'shared password changes' } },
    { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://www.gov.example/passwords/', title: 'Passwords' }] },
    { type: 'text', text: JSON.stringify(answer) },
  ] } });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const asked = st.asked[0];
  assert.deepEqual(asked.tools.map((t) => [t.type, t.allowed_domains]), [
    ['web_search_20260209', ['acme.example', 'blog.acme.example', 'gov.example']], ['web_fetch_20260209', ['acme.example', 'blog.acme.example', 'gov.example']]]);
  assert.match(asked.system, /Copy the sentence the fact comes from, word for word/);
  assert.match(asked.system, /Stay on the company's own subject.*Leave out awareness days, tragedies/);
  assert.deepEqual(await weekly.research({ settings: s, request: req, want: 1, label: 'x', voice: '' }), [], 'no brand voice, no research');
  const r = items.map((i) => i.topic).filter((t) => t.source === 'research');
  assert.deepEqual(r.map((t) => [t.title, t.url]), [['Password checks', 'https://www.gov.example/passwords']]);
  const item = items.find((i) => i.topic.source === 'research');
  assert.match(item.prompt, /Topic \(a fact from gov\.example, with the sentence it comes from\)/);
  assert.match(item.system, /link the source page with \{url\}/);
  assert.deepEqual(items.map((i) => i.topic.source), ['idea', 'blog', 'research'], 'a third researched');
});

test('links: tracking only on the company\'s own sites; outside sources are left as they are', () => {
  const own = L.ownHosts({ quotePages: ['https://www.acme.example/customers'], weekly: { blogUrl: 'https://blog.acme.example' } });
  assert.deepEqual(own.sort(), ['acme.example', 'blog.acme.example']);
  assert.equal(weekly.tagLinks('See https://www.gov.example/rule and https://acme.example/demo.', 'x', 'c1', own),
    'See https://www.gov.example/rule and https://acme.example/demo?utm_source=x&utm_medium=social&utm_campaign=c1.');
});

test('finish: a post over its limit is shortened by Claude, keeping the link; still too long is left out', async () => {
  const s = settings({ claude: { key: 'sk-ant', model: 'claude-test' } });
  const { req, st } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const long = `${'Planning matters. '.repeat(16)}{url}`;
  const out = await weekly.finish({ settings: s, fs, request: req, plan: items.slice(1), answers: [answer({ posts: { x: long }, card: { kind: 'blog_cover', title: 'Guide' } })], now: NOW });
  const ask = st.asked.find((b) => /^Shorten this/.test(b.system));
  assert.match(ask.system, /at most 265 characters, counting every character, links included/);
  assert.match(ask.system, /keep a quote word for word or leave it out/);
  assert.equal(out.made, 1);
  assert.equal(st.creates[0].body.content, 'Plan the week in 20 minutes. https://blog.acme.example/guide/?utm_source=x&utm_medium=social&utm_campaign=planning-guide');
  st.short = 'x'.repeat(400);
  const again = await weekly.finish({ settings: s, fs, request: req, plan: items.slice(1), answers: [answer({ posts: { x: long }, card: { kind: 'blog_cover', title: 'Guide' } })], now: NOW });
  assert.equal(again.made, 0);
  assert.match(again.text, /over its limit of 280/);
});

test('plan: the link counts at its real length in each network\'s limit', async () => {
  const s = settings();
  const { req } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const blog = items.find((i) => i.topic.source === 'blog');
  const len = [...'https://blog.acme.example/guide/?utm_source=x&utm_medium=social&utm_campaign=planning-guide'].length;
  assert.match(blog.prompt, new RegExp(`- "x": at most 270 characters, where \\{url\\} counts as ${len} \\(the real link's length\\)`));
  assert.doesNotMatch(items.find((i) => i.topic.source === 'idea').prompt, /counts as/);
});

test('plan: versions for a network a planned topic is missing, in that week\'s free slot, same group and card', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'topics.json'), JSON.stringify({ g9: { title: 'Password checks', at: NOW, notes: ['Fact from https://www.gov.example/passwords'], card: { kind: 'tip', fields: { title: 'Tip', text: 'Change passwords.' } } } }));
  const planned = [
    { id: 'f1', post_group_id: 'g9', status: 'scheduled', platform: 'facebook', scheduled_at: '2027-06-08 16:00:00', content: 'Change shared passwords after each staff change, says the security office: https://www.gov.example/passwords How do you check yours?' },
    { id: 'i1', post_group_id: 'g9', status: 'pending_approval', platform: 'instagram-facebook', scheduled_at: '2027-06-08 18:00:00', content: 'Password checks. gov.example/passwords' },
    { id: 'x0', post_group_id: 'g8', status: 'scheduled', platform: 'x', scheduled_at: '2027-06-09 16:00:00', content: 'Already on X.' },
  ];
  const { req, st } = world({ planned });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW, job: { from: '2027-06-07', add: ['x'], root: 'r1' } });
  assert.equal(items.length, 1, 'only the topic without X; g8 already has it');
  const it = items[0];
  assert.deepEqual([it.group, it.topic.source, it.topic.url, it.channels.map((c) => [c.id, c.slot])], ['g9', 'version', 'https://www.gov.example/passwords', [['ax', '2027-06-08T15:00:00Z']]]);
  assert.match(it.prompt, /a post already written for another network: write the same topic/);
  assert.match(it.prompt, /Change shared passwords after each staff change, says the security office: \{url\}/);
  const out = await weekly.finish({ settings: s, fs, request: req, plan: items, answers: [answer({ posts: { x: 'Change shared passwords after each staff change: {url}' }, card: { kind: 'tip', text: 'Other' } })], now: NOW });
  assert.equal(out.made, 1);
  assert.equal(st.creates[0].body.post_group_id, 'g9');
  assert.equal(st.creates[0].body.content, 'Change shared passwords after each staff change', 'no outside link on X');
  assert.deepEqual(st.renders[0].fields, { title: 'Tip', text: 'Change passwords.' }, 'the topic\'s own card');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.stateDir, 'topics.json'), 'utf8')).g9.title, 'Password checks', 'the topic keeps its notes');
});

test('plan: each topic goes out on every network the same day; a network with no slot that day posts at the topic\'s time', async () => {
  const s = settings({ weekly: { maxPosts: 12, aiPictures: 0, blogUrl: 'https://blog.acme.example' } });
  const { req } = world();
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  assert.deepEqual(items.map((i) => i.channels.map((c) => [c.id, c.slot || `at ${c.at}`])), [
    [['ax', '2027-06-01T15:00:00Z'], ['al', '2027-06-01T16:00:00Z'], ['ai', '2027-06-01T17:00:00Z']],
    [['ax', '2027-06-02T15:00:00Z'], ['al', 'at 2027-06-02T15:00:00Z'], ['ai', 'at 2027-06-02T15:00:00Z']],
  ]);
  const days = items.map((i) => new Set(i.channels.map((c) => (c.slot || c.at).slice(0, 10))).size);
  assert.deepEqual(days, [1, 1]);
});

test('add versions: the new network goes out on the topic\'s own day, in a free slot or at the topic\'s time', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'topics.json'), JSON.stringify({}));
  const planned = [
    { id: 'f1', post_group_id: 'g1', status: 'scheduled', platform: 'facebook', scheduled_at: '2027-06-08 16:00:00', content: 'First topic.' },
    { id: 'f2', post_group_id: 'g2', status: 'scheduled', platform: 'facebook', scheduled_at: '2027-06-10 17:30:00', content: 'Second topic.' },
  ];
  const { req } = world({ planned, slots: { ax: ['2027-06-08T15:00:00Z', '2027-06-09T15:00:00Z'] } });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW, job: { from: '2027-06-07', add: ['x'] } });
  assert.deepEqual(items.map((i) => [i.group, i.channels.map((c) => c.slot || `at ${c.at}`)]), [
    ['g1', ['2027-06-08T15:00:00Z']],
    ['g2', ['at 2027-06-10T17:30:00Z']],
  ], 'never the free Jun 9 slot: a topic keeps its day');
  const { req: r2, st } = world({ planned, slots: { ax: ['2027-06-08T15:00:00Z', '2027-06-09T15:00:00Z'] } });
  await weekly.finish({ settings: s, fs, request: r2, plan: items.slice(1), answers: [answer({ posts: { x: 'Second topic, on X.' }, card: { kind: 'tip', text: 'Second.' } })], now: NOW });
  assert.equal(st.creates[0].body.scheduled_at, '2027-06-10T17:30:00Z');
  assert.equal(st.creates[0].body.queue_slot, undefined);
});

test('add versions: the new network gets the topic\'s own image, not a new drawing', async () => {
  const s = settings();
  fs.writeFileSync(path.join(s.stateDir, 'topics.json'), JSON.stringify({ g1: { title: 'First', at: NOW, card: { kind: 'tip', fields: { text: 'Tip.' }, style: 'blueprint' } } }));
  const planned = [
    { id: 'f1', post_group_id: 'g1', status: 'scheduled', platform: 'facebook', scheduled_at: '2027-06-08 16:00:00', content: 'First topic.', media: [{ url: 'https://social.acme.test/storage/medias/fb-landscape.jpg', type: 'image', alt: 'A tip card' }] },
    { id: 'i1', post_group_id: 'g1', status: 'scheduled', platform: 'instagram-facebook', scheduled_at: '2027-06-08 18:00:00', content: 'First topic.', media: [{ url: 'https://social.acme.test/storage/medias/ig-portrait.jpg', type: 'image' }] },
  ];
  const { req, st } = world({ planned, slots: { ax: ['2027-06-08T15:00:00Z'] } });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW, job: { from: '2027-06-07', add: ['x'] } });
  assert.deepEqual(items[0].reuse.landscape, { url: 'https://social.acme.test/storage/medias/fb-landscape.jpg', alt: 'A tip card' });
  await weekly.finish({ settings: s, fs, request: req, plan: items, answers: [answer({ posts: { x: 'First topic on X.' }, card: { kind: 'tip', text: 'Other' } })], now: NOW });
  assert.equal(st.renders.length, 0, 'nothing is drawn');
  assert.match(st.uploads[0].text, /bytes-of-fb-landscape\.jpg/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.stateDir, 'topics.json'), 'utf8')).g1.card.style, 'blueprint', 'the topic keeps its card and style');
});

test('X: links to the company\'s own sites stay; outside links are taken out and the source named in words', async () => {
  const own = ['acme.example', 'blog.acme.example'];
  assert.equal(weekly.xLinks('Passwords must be changed: https://www.gov.example/passwords\nBook a demo https://acme.example/demo/', own),
    'Passwords must be changed\nBook a demo https://acme.example/demo/');
  assert.equal(weekly.xLinks('Source: the security office (https://gov.example/x). More soon.', own), 'Source: the security office. More soon.');
  assert.equal(weekly.xLinks('Read https://gov.example/x', []), 'Read https://gov.example/x', 'no own sites known: left as it is');
  const s = settings({ sources: ['gov.example'], claude: { key: 'sk-ant', model: 'claude-test' }, weekly: { maxPosts: 12, aiPictures: 0, blogUrl: 'https://blog.acme.example' } });
  const { req } = world({ research: { stop_reason: 'end_turn', content: [
    { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://www.gov.example/passwords' }] },
    { type: 'text', text: JSON.stringify({ topics: [{ title: 'Password checks', kind: 'tip', fact: 'Change shared passwords.', source_url: 'https://www.gov.example/passwords', evidence: 'Shared passwords should be changed whenever someone leaves.' }] }) },
  ] } });
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  const research = items.find((i) => i.topic.source === 'research');
  assert.match(research.prompt, /- "x": at most 270 characters, with no link: leave out \{url\} and name the source in words instead/);
  assert.match(research.system, /written as \{url\}, except on x, which gets no link/);
  const blog = items.find((i) => i.topic.source === 'blog');
  assert.match(blog.prompt, /- "x": at most 270 characters, where \{url\} counts as/, 'the company\'s own link stays on X');
});

// A fake Links: every address gets the next code; records each call.
function fakeShort(host = 'l.acme.example') {
  const calls = [];
  const short = async (longUrl, tags) => { calls.push({ longUrl, tags }); return `https://${host}/c${calls.length}`; };
  short.host = host;
  return { short, calls };
}

test('shortLinks: own links become tagged short links, one per network; others stay', async () => {
  const own = ['acme.example'];
  const { short, calls } = fakeShort();
  const text = 'Read https://acme.example/guide. Source: https://www.gov.example/rule';
  assert.equal(await weekly.shortLinks(text, 'facebook', 'spring', own, short), 'Read https://l.acme.example/c1. Source: https://www.gov.example/rule');
  assert.deepEqual(calls, [{ longUrl: 'https://acme.example/guide?utm_source=facebook&utm_medium=social&utm_campaign=spring', tags: ['social', 'facebook', 'spring'] }]);
  assert.equal(await weekly.shortLinks('Read https://acme.example/guide', 'instagram', 'spring', own, short), 'Read l.acme.example/c2');
  assert.equal(calls[1].longUrl, 'https://acme.example/guide?utm_source=instagram&utm_medium=social&utm_campaign=spring');
});

test('shortLinks: without Links, or when it fails, the same as tagLinks; short links stay as they are', async () => {
  const own = ['acme.example'];
  const text = 'See https://acme.example/a.';
  assert.equal(await weekly.shortLinks(text, 'x', 'c1', own, null), weekly.tagLinks(text, 'x', 'c1', own));
  const broken = async () => { throw new Error('down'); };
  broken.host = 'l.acme.example';
  assert.equal(await weekly.shortLinks(text, 'x', 'c1', own, broken), weekly.tagLinks(text, 'x', 'c1', own));
  const { short, calls } = fakeShort();
  assert.equal(await weekly.shortLinks('Now https://l.acme.example/c9', 'x', 'c1', [], short), 'Now https://l.acme.example/c9');
  assert.equal(calls.length, 0);
});

test('shortener: one call per address and tags, findIfExists; null without a key', async () => {
  assert.equal(L.shortener({ links: { key: '' } }, async () => ({})), null);
  const seen = [];
  const request = async (o) => { seen.push(o); return { statusCode: 200, headers: {}, body: { shortUrl: 'https://l.acme.example/Ab3xZ' } }; };
  const s = L.shortener({ links: { url: 'http://links:8080', key: 'k1', host: 'l.acme.example' } }, request);
  assert.equal(await s('https://acme.example/a', ['social', 'x']), 'https://l.acme.example/Ab3xZ');
  assert.equal(await s('https://acme.example/a', ['social', 'x']), 'https://l.acme.example/Ab3xZ');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://links:8080/rest/v3/short-urls');
  assert.equal(seen[0].headers['X-Api-Key'], 'k1');
  assert.deepEqual(seen[0].body, { longUrl: 'https://acme.example/a', tags: ['social', 'x'], findIfExists: true });
  assert.equal(s.host, 'l.acme.example');
  assert.equal(L.shortLen({ links: { key: 'k1', host: 'l.acme.example' } }), 'https://l.acme.example/'.length + 5);
  assert.equal(L.shortLen({}), 0);
});

test('setup build: Links settings from LINKS_KEY and LINKS_SHORT_HOST', () => {
  assert.deepEqual(build({ LINKS_KEY: 'k1', LINKS_SHORT_HOST: 'l.acme.example' }).links, { url: 'http://links:8080', key: 'k1', host: 'l.acme.example' });
  assert.equal(build({}).links.key, '');
});

test('finish with Links: own links in posts are short links tagged per network; the prompt counts a short link', async () => {
  const s = settings({ links: { url: 'http://links:8080', key: 'lk', host: 'l.acme.example' } });
  const { req: base, st } = world();
  const made = [];
  const req = async (o) => {
    if (!o.url.startsWith('http://links:8080/')) return base(o);
    made.push({ url: o.url, key: o.headers['X-Api-Key'], body: o.body });
    return { statusCode: 200, headers: {}, body: { shortUrl: `https://l.acme.example/k${made.length}` } };
  };
  req.binary = req;
  const items = await weekly.plan({ settings: s, fs, request: req, now: NOW });
  assert.match(items[1].prompt, new RegExp(`\\{url\\} counts as ${'https://l.acme.example/'.length + 5} `));
  const answers = [
    answer({ posts: { x: 'Plan the week. https://acme.example/tips', linkedin: 'Longer. https://acme.example/tips', instagram: 'Plan. https://acme.example/tips' }, card: { kind: 'tip', title: 'Tip', text: 'Plan.' } }),
    answer({ posts: { x: 'Our guide: {url}' }, card: { kind: 'blog_cover', title: 'Guide' } }),
  ];
  await weekly.finish({ settings: s, fs, request: req, plan: items, answers, now: NOW });
  assert.deepEqual(st.creates.map((c) => [c.body.social_account_id, c.body.content]), [
    ['ax', 'Plan the week. https://l.acme.example/k1'],
    ['al', 'Longer. https://l.acme.example/k2'],
    ['ai', 'Plan. l.acme.example/k3'],
    ['ax', 'Our guide: https://l.acme.example/k4'],
  ]);
  assert.deepEqual(made.map((m) => m.body.tags), [['social', 'x', 'weekly-2027-05-31'], ['social', 'linkedin', 'weekly-2027-05-31'], ['social', 'instagram', 'weekly-2027-05-31'], ['social', 'x', 'planning-guide']]);
  assert.equal(made[0].body.longUrl, 'https://acme.example/tips?utm_source=x&utm_medium=social&utm_campaign=weekly-2027-05-31');
  assert.equal(made[0].key, 'lk');
});
