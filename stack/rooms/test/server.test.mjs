// The rooms server as a process: who may use /api and /manage, templates,
// uploads, publishing, a customer's link, files with ranges, and visit beacons.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { browser } from './browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-srv-'));
let srv;
let base;

test.before(async () => {
  const port = 21000 + Math.floor(Math.random() * 2000);
  srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
    env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: data, ROOMS_API_KEY: 'test-key', ROOMS_HOST: 'rooms.acme.test', COMPANY_NAME: 'Acme' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => srv.kill());

const STAFF = { 'X-Rooms-Key': 'test-key', 'X-Rooms-As': 'dana@acme.example', 'X-Rooms-As-Name': 'Dana Reyes', 'X-Rooms-Groups': 'app-chat|app-crm' };
const api = (method, p, body, headers = {}) => fetch(`${base}/api/rooms${p}`, {
  method, headers: { ...STAFF, ...(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
});
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

test('only requests with the key, from a workspace admin or a CRM user, get in', async () => {
  assert.equal((await fetch(`${base}/api/rooms`)).status, 403);
  assert.equal((await api('GET', '', null, { 'X-Rooms-Key': 'wrong' })).status, 403);
  const r = await api('GET', '', null, { 'X-Rooms-Groups': 'app-chat' });
  assert.equal(r.status, 403);
  assert.match((await r.json()).message, /CRM/);
  assert.equal((await api('GET', '', null, { 'X-Rooms-Groups': 'admins' })).status, 200);
  assert.equal((await fetch(`${base}/manage`)).status, 403);
  const root = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/manage');
  const page = await fetch(`${base}/manage`, { headers: { ...STAFF, 'X-Rooms-Groups': 'app-chat' } });
  assert.equal(page.status, 403);
  assert.match(await page.text(), /Ask your workspace admin to give you the CRM/);
});

test('a room goes from draft to a customer link, with files, versions and visits', async () => {
  const c = await (await api('POST', '', { title: 'Rollout', company: 'Globex', template: 'quick-quote' })).json();
  assert.equal(c.room.owner.name, 'Dana Reyes');
  assert.deepEqual(c.room.page.content.map((b) => b.type), ['hero', 'price', 'cta']);
  const id = c.room.id;
  assert.match(id, /^[a-f0-9]{32}$/);
  const blocks = c.room.page.content;
  blocks[0].props.headline = 'A rollout plan';
  blocks.push({ type: 'files', props: { title: 'Files' } });
  const put = await (await api('PUT', `/${id}`, { page: { root: c.room.page.root, content: blocks } })).json();
  assert.equal(put.room.page.content[0].props.headline, 'A rollout plan');
  const priceId = put.room.page.content[1].props.id;
  const wrong = await api('PUT', `/${id}`, { content: { headline: 'x' } });
  assert.equal(wrong.status, 400);
  assert.match((await wrong.json()).message, /page/);

  const img = await (await api('POST', `/${id}/files?kind=image&title=Map`, PNG, { 'Content-Type': 'image/png' })).json();
  assert.equal(img.file.mime, 'image/png');
  const notImg = await api('POST', `/${id}/files?kind=image&title=Map`, PDF, { 'Content-Type': 'image/png' });
  assert.equal(notImg.status, 400);

  const bad = await api('POST', `/${id}/files?kind=pdf&title=Bad`, new TextEncoder().encode('not a pdf'), { 'Content-Type': 'application/pdf' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).message, /PDF/);
  const up = await (await api('POST', `/${id}/files?kind=pdf&title=Product%20overview&purpose=procurement`, PDF, { 'Content-Type': 'application/pdf' })).json();
  assert.equal(up.file.purpose, 'procurement');
  const fid = up.file.id;

  assert.equal((await api('POST', `/${id}/people`, { name: 'Sam Ortiz' })).status, 400, 'people need an email');
  const person = await (await api('POST', `/${id}/people`, { name: 'Sam Ortiz', email: 'sam@globex.example' })).json();
  assert.match(person.person.link, /^https:\/\/rooms\.acme\.test\/r\/[A-Za-z0-9_-]{32}$/);
  assert.equal(person.person.link, (await (await api('GET', `/${id}`)).json()).room.link, 'everyone has the room link');
  assert.equal(person.live, false);
  const sam = browser(base, person.person.link);
  const tok = sam.tok;
  assert.equal((await fetch(`${base}/r/${tok}`)).status, 404);

  const pub = await (await api('POST', `/${id}/publish`, { note: '' })).json();
  assert.equal(pub.version, 1);

  const entry = await (await fetch(`${base}/r/${tok}`)).text();
  assert.match(entry, /Enter your work email/);
  assert.ok(!entry.includes('A rollout plan') && !entry.includes('Product overview'), 'nothing of the room before entry');
  assert.equal((await fetch(`${base}/r/${tok}/f/${fid}`)).status, 401);
  assert.deepEqual((await sam.enter('Sam@Globex.example')).body, { ok: true, code: false });
  const page = await sam.go('GET');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  const html = await page.text();
  assert.ok(html.includes('A rollout plan') && html.includes('Product overview'));

  const file = await fetch(`${base}/r/${tok}/f/${fid}`, { headers: { Range: 'bytes=0-4', Cookie: sam.cookie } });
  assert.equal(file.status, 206);
  assert.equal(await file.text(), '%PDF-');
  assert.equal((await sam.go('GET', `/f/${fid}/view`)).status, 200);
  assert.equal((await sam.go('GET', '/f/nope')).status, 404);

  // A file added after publishing isn't served until the next version.
  const later = await (await api('POST', `/${id}/files?kind=pdf&title=Later`, PDF, { 'Content-Type': 'application/pdf' })).json();
  assert.equal((await sam.go('GET', `/f/${later.file.id}`)).status, 404);

  // The image isn't in any block, so the published version leaves it out.
  assert.equal((await sam.go('GET', `/f/${img.file.id}`)).status, 404);

  const ev = await sam.go('POST', '/e', { events: [{ type: 'open', tz: 'Europe/Lisbon' }, { type: 'section', section: priceId, ms: 5000 }, { type: 'section', section: 'price', ms: 5000 }, { type: 'file', file: fid }] });
  assert.equal(ev.status, 204);
  const seen = (await (await api('GET', `/${id}`)).json()).room.people.find((p) => p.email === 'sam@globex.example');
  assert.equal(seen.browsers.length, 1);
  assert.equal(seen.browsers[0].place, 'Lisbon');
  assert.equal(seen.browsers[0].visits, 1);
  const act = await (await api('GET', `/${id}/activity`)).json();
  assert.equal(act.activity.people[0].visits, 1);
  assert.deepEqual(act.activity.sections, [{ section: priceId, label: 'The price', ms: 5000 }]);
  assert.deepEqual(act.activity.files, [{ file: 'Product overview', opens: 1 }]);

  blocks[0].props.headline = 'A rollout plan for 14 seats';
  await api('PUT', `/${id}`, { page: { content: blocks } });
  await api('POST', `/${id}/publish`, { note: 'Now 14 people' });
  assert.match(await (await sam.go('GET')).text(), /New since your last visit:<\/strong> Now 14 people/);
  const versions = await (await api('GET', `/${id}/versions`)).json();
  assert.deepEqual(versions.versions.map((v) => v.version), [2, 1]);

  await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@globex.example' });
  const lee = browser(base, person.person.link);
  await lee.enter('lee@globex.example');
  const preview = await fetch(`${base}/manage/rooms/${id}/preview`, { headers: STAFF });
  assert.match(await preview.text(), /Nothing is tracked/);
  const styled = await (await api('PUT', `/${id}/style`, { design: { accent: '#123456', palette: 'cool' } })).json();
  assert.equal(styled.room.page.root.props.palette, 'cool');
  await api('POST', `/${id}/publish`, { note: '' });
  const designed = await (await lee.go('GET')).text();
  assert.match(designed, /data-palette="cool"/);
  const sheet = await lee.go('GET', '/design.css');
  assert.equal(sheet.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.match(await sheet.text(), /--accent: #123456/);
  const editor = await fetch(`${base}/manage/rooms/${id}`, { headers: STAFF });
  assert.match(await editor.text(), /\/a\/editor\.js/);
  assert.match(editor.headers.get('content-security-policy'), /style-src 'self' 'unsafe-inline'/);
  assert.equal((await fetch(`${base}/a/editor.js`)).status, 200);

  // Removing someone locks out their remembered browser; a reset link stops the old one.
  await api('DELETE', `/${id}/people/${person.person.id}`);
  assert.match(await (await sam.go('GET')).text(), /Enter your work email/);
  assert.equal((await sam.go('GET', `/f/${fid}`)).status, 401);
  assert.match(await (await lee.go('GET')).text(), /data-palette="cool"/);
  const reset = await (await api('POST', `/${id}/link/reset`)).json();
  assert.notEqual(reset.room.link, person.person.link);
  assert.equal((await fetch(`${base}/r/${tok}`)).status, 404);
  assert.match(await (await fetch(reset.room.link.replace('https://rooms.acme.test', base), { headers: { Cookie: lee.cookie } })).text(), /data-palette="cool"/, 'remembered browsers keep working on the new link');
});

test('room images: the first loads at once, all carry their size; browsers keep them and get 304s', async () => {
  const png = (w, h) => { const b = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]).copy(b); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
  const c = await (await api('POST', '', { title: 'Pictures', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const one = (await (await api('POST', `/${id}/files?kind=image&title=One`, png(1600, 900), { 'Content-Type': 'image/png' })).json()).file;
  const two = (await (await api('POST', `/${id}/files?kind=image&title=Two`, png(800, 600), { 'Content-Type': 'image/png' })).json()).file;
  const content = [...c.room.page.content, { type: 'image', props: { image: one.id, alt: 'One' } }, { type: 'image', props: { image: two.id, alt: 'Two' } }];
  await api('PUT', `/${id}`, { page: { root: c.room.page.root, content } });
  const link = (await (await api('POST', `/${id}/people`, { name: 'Ida Park', email: 'ida@globex.example' })).json()).person.link;
  await api('POST', `/${id}/publish`, { note: '' });
  const ida = browser(base, link);
  await ida.enter('ida@globex.example');
  const html = await (await ida.go('GET')).text();
  assert.match(html, new RegExp(`<img src="/r/${ida.tok}/f/${one.id}" alt="One" width="1600" height="900" fetchpriority="high">`));
  assert.match(html, new RegExp(`<img src="/r/${ida.tok}/f/${two.id}" alt="Two" width="800" height="600" loading="lazy">`));

  const got = await ida.go('GET', `/f/${one.id}`);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  const etag = got.headers.get('etag');
  assert.ok(etag && got.headers.get('last-modified'));
  const again = await fetch(`${ida.url}/f/${one.id}`, { headers: { Cookie: ida.cookie, 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  assert.equal(await again.text(), '');
  const since = await fetch(`${ida.url}/f/${one.id}`, { headers: { Cookie: ida.cookie, 'If-Modified-Since': got.headers.get('last-modified') } });
  assert.equal(since.status, 304);

  // A file converted in place to WebP is sent as WebP, with a new ETag and size.
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1'); webp.write('WEBPVP8X', 8, 'latin1'); webp.writeUIntLE(1199, 24, 3); webp.writeUIntLE(674, 27, 3);
  const fpath = path.join(data, 'rooms', id, 'files', one.id);
  fs.writeFileSync(fpath, webp);
  fs.utimesSync(fpath, new Date(), new Date(Date.now() + 5000));
  const conv = await fetch(`${ida.url}/f/${one.id}`, { headers: { Cookie: ida.cookie, 'If-None-Match': etag } });
  assert.equal(conv.status, 200);
  assert.equal(conv.headers.get('content-type'), 'image/webp');
  assert.match(conv.headers.get('content-disposition'), /One\.webp/);
  assert.match(await (await ida.go('GET')).text(), /alt="One" width="1200" height="675" fetchpriority="high"/);
});

test('an upload over the size limit is refused before it is stored', async () => {
  const c = await (await api('POST', '', { title: 'Big', company: 'Globex' })).json();
  const r = await api('POST', `/${c.room.id}/files?kind=pdf`, PDF, { 'Content-Type': 'application/pdf', 'Content-Length': String(31 * 1024 * 1024) }).catch((e) => e);
  if (r instanceof Error) return; // the server may close the connection first
  assert.equal(r.status, 413);
});

test('the room list is sorted and filtered by the server', async () => {
  for (const [title, company] of [['Alpha', 'Initech'], ['Beta', 'Umbrella']]) await api('POST', '', { title, company, template: 'blank' });
  const d = await (await api('GET', '?status=&sort=title&dir=asc&company=umbrel')).json();
  assert.deepEqual(d.rooms.map((r) => r.title), ['Beta']);
  const all = await (await api('GET', '?status=&sort=title&dir=asc&limit=2')).json();
  assert.equal(all.rooms[0].title, 'Alpha');
  const list = await fetch(`${base}/manage`, { headers: STAFF });
  assert.match(await list.text(), /\/a\/tokens\.css[\s\S]*\/\.oss-brand\/tokens\.css[\s\S]*\/a\/manage\.js/);
});

test('an HTML block is served on its own signed address, sandboxed, without the customer\'s link', async () => {
  const c = await (await api('POST', '', { title: 'Code', company: 'Globex', page: { content: [{ type: 'html', props: { id: 'h1', code: '<p id=x>Hi</p><script>1</script>', css: 'p { color: red }', js: 'window.x = 1; // </script> stays inside', height: 300 } }] } })).json();
  const id = c.room.id;
  const sam = browser(base, (await (await api('POST', `/${id}/people`, { name: 'Sam', email: 'sam@globex.example' })).json()).person.link);
  const tok = sam.tok;
  await api('POST', `/${id}/publish`, { note: '' });
  await sam.enter('sam@globex.example');
  const page = await (await sam.go('GET')).text();
  const src = /<iframe class="code-frame" src="([^"]+)" sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" height="300"/.exec(page)[1];
  assert.ok(!src.includes(tok), 'the customer link is not in the address');
  assert.match(src, new RegExp(`^/x/${id}/1/h1/[0-9a-f]{32}$`));
  const code = await fetch(`${base}${src}`);
  assert.equal(code.status, 200);
  assert.match(code.headers.get('content-security-policy'), /^sandbox allow-scripts/);
  assert.equal(code.headers.get('referrer-policy'), 'no-referrer');
  const doc = await code.text();
  assert.match(doc, /<style>\np \{ color: red \}\n<\/style><\/head><body><p id=x>Hi<\/p><script>1<\/script><script>\nwindow\.x = 1; \/\/ <\\\/script> stays inside\n<\/script><\/body>/);
  assert.equal((await fetch(`${base}${src.replace(/[0-9a-f]{32}$/, '0'.repeat(32))}`)).status, 404);
  assert.equal((await fetch(`${base}/x/${id}/1/nope/${'0'.repeat(32)}`)).status, 404);
  assert.match((await sam.go('GET')).headers.get('content-security-policy'), /frame-src 'self' https:\/\/www\.youtube-nocookie\.com/);
  const draft = await fetch(`${base}/manage/rooms/${id}/preview/x/h1`, { headers: STAFF });
  assert.match(draft.headers.get('content-security-policy'), /^sandbox/);
  assert.equal((await fetch(`${base}/manage/rooms/${id}/preview/x/h1`)).status, 403);
});

test('the AI tab says how to turn it on when there is no key', async () => {
  const status = await (await fetch(`${base}/api/ai`, { headers: STAFF })).json();
  assert.equal(status.enabled, false);
  const c = await (await api('POST', '', { title: 'AI', company: 'Globex', template: 'blank' })).json();
  const r = await api('POST', `/${c.room.id}/ai`, { instruction: 'Shorter' });
  assert.equal(r.status, 400);
  assert.match((await r.json()).message, /ROOMS_ANTHROPIC_API_KEY/);
});

test('templates: built-in and team ones, a fresh page for a room, and the blocks list', async () => {
  const tpl = (method, p, body) => fetch(`${base}/api/templates${p}`, { method, headers: { ...STAFF, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const list = await (await tpl('GET', '')).json();
  assert.ok(list.templates.some((t) => t.id === 'proposal' && !t.team));
  const c = await (await api('POST', '', { title: 'T', company: 'Globex', template: 'renewal' })).json();
  const saved = await (await tpl('POST', '', { name: 'Our renewal', room_id: c.room.id })).json();
  assert.equal(saved.template.team, true);
  const fresh = await (await tpl('GET', `/${saved.template.id}?room=${c.room.id}`)).json();
  assert.equal(fresh.page.root.props.contact_name, 'Dana Reyes');
  assert.equal((await tpl('DELETE', '/proposal')).status, 400);
  assert.equal((await tpl('DELETE', `/${saved.template.id}`)).status, 200);
  const blocks = await (await fetch(`${base}/api/blocks`, { headers: STAFF })).json();
  assert.ok(blocks.blocks.price.fields.lines.item.amount);
  assert.equal(blocks.root.booking_url.type, 'url');
});

test('a closed room\'s link shows a closed page that still takes a message; reopening brings the room back', async () => {
  const c = await (await api('POST', '', { title: 'Pilot', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const person = await (await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@globex.example' })).json();
  const lee = browser(base, person.person.link);
  await api('POST', `/${id}/publish`, { note: '' });
  assert.equal((await (await api('POST', `/${id}/archive`)).json()).room.status, 'archived');
  // A new browser on a closed room: an unlisted email gets the contact, a listed one gets in.
  const stranger = browser(base, person.person.link);
  const no = await stranger.enter('ari@partner.example');
  assert.equal(no.body.requested, false);
  assert.match(no.body.message, /closed/);
  await lee.enter('lee@globex.example');
  const closed = await lee.go('GET');
  assert.equal(closed.status, 200);
  const closedPage = await closed.text();
  assert.match(closedPage, /closed this room\. You can still read it/);
  assert.match(closedPage, /id="late"/);
  assert.equal((await lee.go('POST', '/accept', {})).status, 403);
  const late = await lee.go('POST', '/late', { text: 'Can we pick this up again?' });
  assert.equal(late.status, 200);
  assert.equal((await lee.go('POST', '/late', { text: '' })).status, 400);
  assert.equal((await (await api('POST', `/${id}/reopen`)).json()).room.status, 'live');
  assert.doesNotMatch(await (await lee.go('GET')).text(), /closed this room/);
});

test('/room from Chat needs the command token', async () => {
  const r = await fetch(`${base}/hooks/chat`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=wrong&text=won&channel_id=x' });
  assert.equal(r.status, 403);
});

test('a seller\'s intro video goes into the hero of their new rooms', async () => {
  const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0, 0, 0, 0]);
  const me = (m, body, h = {}) => fetch(`${base}/api/me/video?name=hello.mp4`, { method: m, headers: { ...STAFF, ...h }, body });
  assert.equal((await me('PUT', PDF, { 'Content-Type': 'video/mp4' })).status, 400);
  const up = await (await me('PUT', MP4, { 'Content-Type': 'video/mp4' })).json();
  assert.equal(up.defaults.intro_video.name, 'hello.mp4');
  assert.equal((await me('GET')).status, 200);
  await fetch(`${base}/api/me`, { method: 'PUT', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Dana Reyes', welcome: 'Hi' }) });
  const c = await (await api('POST', '', { title: 'With video', company: 'Globex', template: 'quick-quote' })).json();
  const hero = c.room.page.content.find((b) => b.type === 'hero');
  assert.equal(hero.props.side, 'video');
  assert.ok(c.room.files.some((f) => f.id === hero.props.video && f.kind === 'video'));
  assert.equal((await (await me('DELETE')).json()).defaults.intro_video, null);
  const d = await (await api('POST', '', { title: 'No video', company: 'Globex', template: 'quick-quote' })).json();
  assert.notEqual(d.room.page.content.find((b) => b.type === 'hero').props.side, 'video');
});

test('Start onboarding needs a won deal, then adds the tabs', async () => {
  const c = await (await api('POST', '', { title: 'Later win', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const early = await api('POST', `/${id}/onboarding`, {});
  assert.equal(early.status, 400);
  assert.match((await early.json()).message, /isn't won/);
});

test('a won room gets an onboarding lead from the team, who becomes the Onboarding tab\'s contact', async () => {
  const admin = { ...STAFF, 'X-Rooms-Groups': 'admins' };
  assert.equal((await fetch(`${base}/api/teams`, { method: 'PUT', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: '{"onboarding":"kim@acme.example"}' })).status, 403);
  const t = await (await fetch(`${base}/api/teams`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ onboarding: 'Kim.Lo@acme.example, not an email', support: ['help@acme.example'] }) })).json();
  assert.deepEqual(t.teams, { onboarding: ['kim.lo@acme.example'], support: ['help@acme.example'], pay_other: '' });

  const c = await (await api('POST', '', { title: 'Won later', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const won = (await (await api('POST', `/${id}/outcome`, { outcome: 'won' })).json()).room;
  assert.equal(won.phase, 'onboarding');
  assert.deepEqual(won.onboarding_lead, { email: 'kim.lo@acme.example', name: 'Kim Lo' });
  assert.equal(won.pages.onboarding.root.props.contact_email, 'kim.lo@acme.example');
  assert.equal(won.pages.support.root.props.contact_email, 'help@acme.example');

  const moved = (await (await api('PUT', `/${id}/settings`, { onboarding_lead: 'ana@acme.example' })).json()).room;
  assert.equal(moved.onboarding_lead.email, 'ana@acme.example');
  assert.equal(moved.pages.onboarding.root.props.contact_email, 'ana@acme.example');
  await fetch(`${base}/api/teams`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{"onboarding":[],"support":[]}' });
});

test('the staff API refuses changes from other sites and bodies that aren\'t JSON; names may be percent-encoded', async () => {
  const evil = await fetch(`${base}/api/rooms`, { method: 'POST', headers: { ...STAFF, 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"title":"x","company":"y"}' });
  assert.equal(evil.status, 403);
  const site = await fetch(`${base}/api/rooms`, { method: 'POST', headers: { ...STAFF, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site' }, body: '{"title":"x","company":"y"}' });
  assert.equal(site.status, 403);
  const plain = await fetch(`${base}/api/rooms`, { method: 'POST', headers: { ...STAFF, 'Content-Type': 'text/plain' }, body: '{"title":"x","company":"y"}' });
  assert.equal(plain.status, 415);
  const ok = await (await fetch(`${base}/api/rooms`, { method: 'POST', headers: { ...STAFF, 'X-Rooms-As-Name': encodeURIComponent('Zoë 陈'), 'Content-Type': 'application/json', Origin: 'https://rooms.acme.test' }, body: '{"title":"Names","company":"Globex","template":"blank"}' })).json();
  assert.equal(ok.room.owner.name, 'Zoë 陈');
});

test('after a win a room gets only the tabs that are on, and closes read only with neither', async () => {
  const make = async (title, settings) => {
    const c = await (await api('POST', '', { title, company: 'Globex', template: 'quick-quote' })).json();
    await api('PUT', `/${c.room.id}/settings`, settings);
    return c.room.id;
  };
  const supportOnly = await make('Support only', { onboarding_on: false, support_on: true });
  const r1 = (await (await api('POST', `/${supportOnly}/outcome`, { outcome: 'won' })).json()).room;
  assert.equal(r1.phase, 'onboarding');
  assert.deepEqual(Object.keys(r1.pages), ['support']);
  assert.equal((await api('PUT', `/${supportOnly}`, { tab: 'onboarding', page: r1.pages.support })).status, 400);

  const neither = await make('Neither', { onboarding_on: false, support_on: false });
  const r2 = (await (await api('POST', `/${neither}/outcome`, { outcome: 'won' })).json()).room;
  assert.equal(r2.status, 'archived');
  assert.equal(r2.outcome, 'won');
  // Turning a tab on later opens the room again with that tab.
  const r3 = (await (await api('PUT', `/${neither}/settings`, { onboarding_on: true })).json()).room;
  assert.notEqual(r3.status, 'archived');
  assert.deepEqual(Object.keys(r3.pages), ['onboarding']);
  // On a room with its tabs, a switch adds a missing tab, and off hides one.
  const r4 = (await (await api('PUT', `/${neither}/settings`, { support_on: true })).json()).room;
  assert.deepEqual(Object.keys(r4.pages).sort(), ['onboarding', 'support']);
  const r5 = (await (await api('PUT', `/${neither}/settings`, { onboarding_on: false })).json()).room;
  assert.deepEqual(r5.tabs_hidden, ['onboarding']);
});

test('an onboarding room\'s tabs must be ready to share before publishing, unless published anyway', async () => {
  const c = await (await api('POST', '', { title: 'Ready check', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('PUT', `/${id}/settings`, { onboarding_on: true, support_on: true });
  const won = (await (await api('POST', `/${id}/outcome`, { outcome: 'won' })).json()).room;
  const reasons = won.not_ready.map((g) => `${g.tab}:${g.label}:${g.reason}`);
  assert.ok(reasons.some((x) => /^onboarding:Getting Globex started:Still the template/.test(x)));
  assert.ok(reasons.some((x) => /^onboarding:.*No files to show yet/.test(x)));
  assert.ok(reasons.some((x) => /^support:How to reach us:Still the template/.test(x)));

  const refused = await api('POST', `/${id}/publish`, { note: '' });
  assert.equal(refused.status, 409);
  assert.ok((await refused.json()).not_ready.length);

  // Editing a block clears it; "keep as is" clears another; hiding a tab drops its gaps.
  const page = won.pages.onboarding;
  const hero = page.content.find((b) => b.type === 'hero');
  hero.props.intro = 'Our kick-off with your site leads is on Monday.';
  const edited = (await (await api('PUT', `/${id}`, { tab: 'onboarding', page })).json()).room;
  assert.ok(!edited.not_ready.some((g) => g.block === hero.props.id));
  const faq = page.content.find((b) => b.type === 'faq');
  const kept = (await (await api('POST', `/${id}/ready`, { tab: 'onboarding', block: faq.props.id })).json()).room;
  assert.ok(!kept.not_ready.some((g) => g.block === faq.props.id));
  const hidden = (await (await api('PUT', `/${id}/settings`, { support_on: false })).json()).room;
  assert.ok(!hidden.not_ready.some((g) => g.tab === 'support'));

  const anyway = await (await api('POST', `/${id}/publish`, { note: '', force: true })).json();
  assert.equal(anyway.ok, true);
});

test('a palette picked on a won room\'s Support tab shows on every tab, and its blocks\' colours too', async () => {
  const c = await (await api('POST', '', { title: 'Palette', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('PUT', `/${id}/settings`, { onboarding_on: true, support_on: true });
  const won = (await (await api('POST', `/${id}/outcome`, { outcome: 'won' })).json()).room;
  const sup = won.pages.support;
  sup.root.props.palette = 'warm';
  const block = sup.content.find((b) => b.type !== 'hero' && b.type !== 'spacer');
  block.props.look = { bg: 'custom', bg_color: '#224466' };
  assert.equal((await api('PUT', `/${id}`, { tab: 'support', page: sup })).status, 200);
  for (const tab of ['onboarding', 'support', 'proposal']) {
    const html = await (await fetch(`${base}/manage/rooms/${id}/preview?tab=${tab}`, { headers: STAFF })).text();
    assert.match(html, /<html[^>]* data-palette="warm"/, tab);
  }
  const sheet = await (await fetch(`${base}/manage/rooms/${id}/preview/design.css`, { headers: STAFF })).text();
  assert.ok(sheet.includes(`[data-b="${block.props.id}"] { --block-bg: #224466`));
});

test('showing a hidden tab whose published page isn\'t ready is refused unless forced', async () => {
  const c = await (await api('POST', '', { title: 'Show later', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('PUT', `/${id}/settings`, { onboarding_on: true, support_on: true });
  await api('POST', `/${id}/outcome`, { outcome: 'won' });
  await api('PUT', `/${id}/settings`, { onboarding_on: false });
  await api('POST', `/${id}/publish`, { note: '', force: true });
  const refused = await api('PUT', `/${id}/settings`, { onboarding_on: true });
  assert.equal(refused.status, 409);
  assert.ok((await refused.json()).not_ready.every((g) => g.tab === 'onboarding'));
  const shown = (await (await api('PUT', `/${id}/settings`, { onboarding_on: true, force: true })).json()).room;
  assert.ok(!shown.tabs_hidden.includes('onboarding'));
});

test('team layouts: the Onboarding and Support pages every won room starts from, edited like a room, never listed or published', async () => {
  const first = await (await fetch(`${base}/api/layouts`, { headers: STAFF })).json();
  assert.equal(first.ok, true);
  const id = first.room.id;
  assert.equal(first.room.kind, 'layout');
  assert.ok(first.room.pages.onboarding && first.room.pages.support);
  assert.equal((await (await fetch(`${base}/api/layouts`, { headers: STAFF })).json()).room.id, id, 'one layout for the team');
  const page = first.room.pages.onboarding;
  page.content[0].props.headline = 'Welcome aboard, {company}';
  page.content.push({ type: 'text', props: { id: 'own1', title: 'How we work', body: 'Our own way of starting.' } });
  assert.equal((await api('PUT', `/${id}`, { tab: 'onboarding', page })).status, 200);
  assert.equal((await api('POST', `/${id}/publish`, { note: '' })).status, 400);
  assert.equal((await api('POST', `/${id}/people`, { name: 'Lee', email: 'lee@globex.example' })).status, 400);
  const list = await (await api('GET', '?status=all&limit=100')).json();
  assert.ok(!list.rooms.some((r) => r.id === id), 'not in the room list');

  const c = await (await api('POST', '', { title: 'Won deal', company: 'Initech', template: 'quick-quote' })).json();
  await api('POST', `/${c.room.id}/publish`, { note: '' });
  const won = (await (await api('POST', `/${c.room.id}/outcome`, { outcome: 'won' })).json()).room;
  const ob = won.pages.onboarding;
  assert.equal(ob.content[0].props.headline, 'Welcome aboard, Initech');
  assert.ok(ob.content.some((b) => b.props.title === 'How we work'));
  assert.equal(ob.root.props.contact_email, 'dana@acme.example', 'the tab\'s contact is the lead');
  assert.ok(!won.not_ready.some((g) => g.label === 'How we work'), 'the team\'s own text isn\'t example text');
});

test('clicks and how far each visit scrolled: kept per block, no typed text, shown over the published page', async () => {
  const c = await (await api('POST', '', { title: 'Heat', company: 'Globex', template: 'quick-quote' })).json();
  const id = c.room.id;
  const p = await (await api('POST', `/${id}/people`, { name: 'Kim Lee', email: 'kim@globex.example' })).json();
  await api('POST', `/${id}/publish`, { note: '' });
  const ids = (await (await api('GET', `/${id}`)).json()).room.page.content.map((b) => b.props.id);
  const kim = browser(base, p.person.link);
  await kim.enter('kim@globex.example');
  assert.match(await (await kim.go('GET')).text(), /where people click and how far they scroll/);
  const ev = await kim.go('POST', '/e', { events: [
    { type: 'click', section: ids[0], x: 500, y: 250, kind: 'button', label: '  See the\n price ' },
    { type: 'click', section: ids[0], x: 100, y: 900, kind: 'field', label: 'typed words' },
    { type: 'click', section: 'nope', x: 1, y: 1 },
    { type: 'click', section: ids[1], x: 2000, y: 1 },
    { type: 'depth', view: 'abc123', section: ids[0], n: 0 },
    { type: 'depth', view: 'abc123', section: ids[1], n: 1 },
    { type: 'depth', view: 'zzz999', section: ids[0], n: 0 },
    { type: 'depth', view: 'bad view!', section: ids[1], n: 1 },
  ] });
  assert.equal(ev.status, 204);
  const a = (await (await api('GET', `/${id}/activity`)).json()).activity;
  assert.deepEqual(a.clicks, [{ section: ids[0], x: 500, y: 250, who: 0, kind: 'button', label: 'See the price' }, { section: ids[0], x: 100, y: 900, who: 0, kind: 'field' }], 'a text box click has no label; bad clicks are dropped');
  assert.equal(a.clicked.length, 1);
  assert.equal(a.clicked[0].label, 'See the price');
  assert.equal(a.clicked[0].clicks, 1);
  assert.equal(a.depth.length, 2, 'one furthest block per visit');
  const prop = a.scrolled.find((x) => x.tab === 'proposal');
  assert.equal(prop.visits, 2);
  assert.equal(prop.blocks[0].reached, 100);
  assert.equal(prop.blocks[1].reached, 50);
  const pub = await fetch(`${base}/manage/rooms/${id}/published`, { headers: STAFF });
  assert.equal(pub.status, 200);
  assert.match(await pub.text(), /Version 1: what customers see now/);
  assert.equal((await fetch(`${base}/manage/rooms/${c.room.id}/published`)).status === 200, false, 'staff only');
});

test('Onboarding and Support drafted before the win: from the team layout, edited per deal, published with the room, shown at the win', async () => {
  const c = await (await api('POST', '', { title: 'Early tabs', company: 'Umbrella', template: 'quick-quote' })).json();
  const id = c.room.id;
  await api('POST', `/${id}/people`, { name: 'Lee Park', email: 'lee@umbrella.example' });
  await api('POST', `/${id}/publish`, { note: '' });
  assert.equal((await api('PUT', `/${id}`, { tab: 'support', page: { content: [] } })).status, 400, 'no tab until drafted');
  const drafted = (await (await api('POST', `/${id}/tabs`, { tab: 'onboarding' })).json()).room;
  assert.equal(drafted.phase, 'sales');
  assert.ok(drafted.pages.onboarding.content.length);
  const ob = drafted.pages.onboarding;
  ob.content.push({ type: 'text', props: { id: 'deal1', title: 'Your rollout at Umbrella', body: 'Only for this deal.' } });
  const saved = (await (await api('PUT', `/${id}`, { tab: 'onboarding', page: ob })).json()).room;
  assert.equal(saved.draft_changed, true, 'a tab\'s changes are published with the room');
  const checked = await api('POST', `/${id}/publish`, { note: '' });
  assert.equal(checked.status, 409, 'the tabs are checked before publishing');
  assert.ok((await checked.json()).not_ready.every((g) => g.tab === 'onboarding'));
  const pub = (await (await api('POST', `/${id}/publish`, { note: '', force: true })).json());
  assert.equal(pub.ok, true);
  const lee = browser(base, saved.link);
  await lee.enter('lee@umbrella.example');
  const before = await (await lee.go('GET', '?tab=onboarding')).text();
  assert.doesNotMatch(before, /Your rollout at Umbrella|room-tabs/, 'customers see nothing before the win');
  const pv = (q) => fetch(`${base}/manage/rooms/${id}/preview${q}`, { headers: STAFF }).then((x) => x.text());
  const pvDefault = await pv('');
  assert.match(pvDefault, /room-tabs/, 'the seller previews the drafted tabs before the win');
  assert.doesNotMatch(pvDefault, /Your rollout at Umbrella/, 'the preview opens on the proposal');
  const pvTab = await pv('?tab=onboarding');
  assert.match(pvTab, /Your rollout at Umbrella/);
  assert.match(pvTab, /once the deal is won/);
  const won = (await (await api('POST', `/${id}/outcome`, { outcome: 'won' })).json()).room;
  assert.equal(won.phase, 'onboarding');
  assert.ok(won.pages.onboarding.content.some((b) => b.props.title === 'Your rollout at Umbrella'), 'the deal\'s own draft is kept');
  assert.equal(won.pages.onboarding.root.props.contact_email, 'dana@acme.example');
  assert.ok(won.pages.support, 'the tab not drafted yet is added at the win');
  assert.equal(won.draft_changed, false, 'the win leaves nothing to publish');
  const after = await (await lee.go('GET', '?tab=onboarding')).text();
  assert.match(after, /Your rollout at Umbrella/, 'customers see the published tab at once');
  assert.match(await (await lee.go('GET', '?tab=support')).text(), /room-tabs/, 'and the tab added from the layout');
  assert.match(after, /mailto:dana%40acme\.example/, 'with the lead as its contact');

  const sup = (await (await api('GET', `/${id}`)).json()).room.pages.support;
  sup.content.push({ type: 'text', props: { id: 'oops', title: 'A change to throw away', body: 'x' } });
  assert.equal((await (await api('PUT', `/${id}`, { tab: 'support', page: sup })).json()).room.draft_changed, true);
  const dropped = await (await api('POST', `/${id}/discard`, {})).json();
  assert.equal(dropped.room.draft_changed, false);
  assert.ok(!dropped.room.pages.support.content.some((b) => b.props.id === 'oops'), 'the tab is back to what was published');
  assert.ok(dropped.room.pages.onboarding.content.some((b) => b.props.title === 'Your rollout at Umbrella'));
  assert.equal((await api('POST', `/${id}/discard`, {})).status, 400, 'nothing left to discard');
});

test('a tab starts again: the team layout from the built-in page, a deal\'s tab from the team layout', async () => {
  const layout = (await (await fetch(`${base}/api/layouts`, { headers: STAFF })).json()).room;
  const fresh = (await (await api('POST', `/${layout.id}/tabs`, { tab: 'support', again: true })).json()).room;
  assert.deepEqual(fresh.pages.support.content.map((b) => b.type), ['hero', 'feature_grid', 'steps', 'people', 'faq', 'cta']);
  assert.equal(fresh.pages.support.content[0].props.headline, 'Help for {company}, when you need it');
  const c = await (await api('POST', '', { title: 'Again', company: 'Hooli', template: 'quick-quote' })).json();
  const mine = (await (await api('POST', `/${c.room.id}/tabs`, { tab: 'support' })).json()).room.pages.support;
  mine.content = mine.content.slice(0, 1);
  await api('PUT', `/${c.room.id}`, { tab: 'support', page: mine });
  const back = (await (await api('POST', `/${c.room.id}/tabs`, { tab: 'support', again: true })).json()).room.pages.support;
  assert.equal(back.content.length, 6);
  assert.equal(back.content[0].props.headline, 'Help for Hooli, when you need it');
});

test('tab layouts per template: each template\'s rooms start from its own, others from the team\'s; each room keeps its own copy', async () => {
  const get = (p) => fetch(`${base}/api${p}`, { headers: STAFF }).then((x) => x.json());
  const post = (p, body) => fetch(`${base}/api${p}`, { method: 'POST', headers: { ...STAFF, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
  const src = await (await api('POST', '', { title: 'Source', company: 'Acme', template: 'quick-quote' })).json();
  const pilot = (await post('/templates', { room_id: src.room.id, name: 'Pilot pitch' })).template;
  const renewal = (await post('/templates', { room_id: src.room.id, name: 'Renewal Template' })).template;

  const list = (await get('/layouts?list=1')).layouts;
  assert.equal(list[0].template, null, 'the team layout first');
  assert.equal(list.find((l) => l.template === pilot.id).about, 'For rooms made from the Pilot pitch template.');
  assert.equal(list.find((l) => l.template === renewal.id).about, 'For rooms made from the Renewal Template.', 'no doubled word');
  assert.equal(list.find((l) => l.template === pilot.id).room_id, null, 'not made yet');
  assert.equal((await fetch(`${base}/api/layouts?template=t-none`, { headers: STAFF })).status, 400);

  const lay = (await get(`/layouts?template=${pilot.id}`)).room;
  assert.equal(lay.kind, 'layout');
  assert.equal(lay.layout_for, pilot.id);
  assert.equal(lay.layout_name, 'Pilot pitch');
  assert.equal((await get(`/layouts?template=${pilot.id}`)).room.id, lay.id, 'one per template');
  assert.equal((await get('/layouts?list=1')).layouts.find((l) => l.template === pilot.id).room_id, lay.id);
  const ob = lay.pages.onboarding;
  ob.content[0].props.headline = 'Pilot kick-off for {company}';
  assert.equal((await api('PUT', `/${lay.id}`, { tab: 'onboarding', page: ob })).status, 200);
  const up = await api('POST', `/${lay.id}/files?kind=pdf&name=setup.pdf&title=Welcome%20pack&tab=onboarding`, PDF, { 'Content-Type': 'application/pdf' });
  assert.equal((await up.json()).file.tab, 'onboarding');
  const lp = await (await fetch(`${base}/manage/rooms/${lay.id}/preview`, { headers: STAFF })).text();
  assert.match(lp, /Pilot kick-off for \{company\}/, 'a layout previews its own tabs');
  assert.match(lp, /Preview of a tab layout/);
  assert.match(lp, /Welcome pack/);
  assert.doesNotMatch(lp, />Proposal</, 'no proposal in a layout');
  const sup = lay.pages.support;
  sup.content.push({ type: 'html', props: { id: 'tabcode', code: '<p>Tab code</p>' } });
  await api('PUT', `/${lay.id}`, { tab: 'support', page: sup });
  const code = await fetch(`${base}/manage/rooms/${lay.id}/preview/x/tabcode`, { headers: STAFF });
  assert.equal(code.status, 200, 'a tab\'s HTML block loads in the preview');
  assert.match(await code.text(), /Tab code/);

  const make = async (company, template) => (await (await api('POST', '', { title: company, company, template })).json()).room.id;
  const a = await make('Globex', pilot.id);
  const b = await make('Initech', renewal.id);
  const pa = (await (await api('POST', `/${a}/tabs`, { tab: 'onboarding' })).json()).room;
  assert.equal(pa.pages.onboarding.content[0].props.headline, 'Pilot kick-off for Globex');
  const guide = pa.files.find((f) => f.title === 'Welcome pack');
  assert.equal(guide.tab, 'onboarding', 'the layout\'s PDF comes with its tab');
  const onTab = await (await fetch(`${base}/manage/rooms/${a}/preview?tab=onboarding`, { headers: STAFF })).text();
  assert.ok(onTab.includes(`/preview/f/${guide.id}/view?tab=onboarding`), 'a file opened from a tab carries the tab');
  const viewer = await (await fetch(`${base}/manage/rooms/${a}/preview/f/${guide.id}/view?tab=onboarding`, { headers: STAFF })).text();
  assert.ok(viewer.includes(`href="/manage/rooms/${a}/preview?tab=onboarding#files"`), 'the viewer goes back to that tab');
  const odd = await (await fetch(`${base}/manage/rooms/${a}/preview/f/${guide.id}/view?tab=x%22`, { headers: STAFF })).text();
  assert.ok(odd.includes(`href="/manage/rooms/${a}/preview#files"`), 'an unknown tab is dropped');
  const pb = (await (await api('POST', `/${b}/tabs`, { tab: 'onboarding' })).json()).room;
  assert.notEqual(pb.pages.onboarding.content[0].props.headline, 'Pilot kick-off for Initech', 'another template\'s rooms use the team layout');
  assert.ok(!pb.files.some((f) => f.title === 'Welcome pack'));

  // A room's own changes stay in that room.
  const mine = pa.pages.onboarding;
  mine.content[0].props.headline = 'Only for Globex';
  await api('PUT', `/${a}`, { tab: 'onboarding', page: mine });
  assert.equal((await get(`/layouts?template=${pilot.id}`)).room.pages.onboarding.content[0].props.headline, 'Pilot kick-off for {company}');
  const a2 = await make('Hooli', pilot.id);
  assert.equal((await (await api('POST', `/${a2}/tabs`, { tab: 'onboarding' })).json()).room.pages.onboarding.content[0].props.headline, 'Pilot kick-off for Hooli');
  const back = (await (await api('POST', `/${a}/tabs`, { tab: 'onboarding', again: true })).json()).room;
  assert.equal(back.pages.onboarding.content[0].props.headline, 'Pilot kick-off for Globex', 'again: from the room\'s own template layout');

  // The tab's PDF isn't on the proposal.
  const prop = (await (await api('GET', `/${a}`)).json()).room.page;
  prop.content.push({ type: 'files', props: { id: 'pf', title: 'Proposal files', group: 'all' } });
  await api('PUT', `/${a}`, { page: prop });
  assert.doesNotMatch(await (await fetch(`${base}/manage/rooms/${a}/preview`, { headers: STAFF })).text(), /Welcome pack/);

  // Deleting the template deletes its layout; the rooms keep their tabs.
  assert.equal((await fetch(`${base}/api/templates/${pilot.id}`, { method: 'DELETE', headers: STAFF })).status, 200);
  assert.equal((await get('/layouts?list=1')).layouts.some((l) => l.template === pilot.id), false);
  assert.equal((await api('GET', `/${lay.id}`)).status, 404);
  assert.equal((await (await api('GET', `/${a}`)).json()).room.pages.onboarding.content[0].props.headline, 'Pilot kick-off for Globex');
});

test('a person\'s Appearance, sent with the key, marks their room list and builder; an older one is ignored', async () => {
  const put = (body, headers = {}) => fetch(`${base}/api/appearance`, { method: 'PUT', headers: { ...STAFF, 'X-Rooms-Groups': '', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const html = async (p = '/manage') => (await (await fetch(`${base}${p}`, { headers: STAFF })).text()).match(/<html[^>]*>/)[0];
  assert.equal(await html(), '<html lang="en">');
  assert.equal((await put({ mode: 'dark', at: 200 }, { 'X-Rooms-Key': 'wrong' })).status, 403);
  assert.equal((await put({ mode: 'dark', at: 200 }, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await put({ mode: 'dim', at: 200 })).status, 400);
  assert.deepEqual(await (await put({ mode: 'dark', at: 200 })).json(), { ok: true, mode: 'dark' });
  assert.equal(await html(), '<html lang="en" data-oss-appearance="dark">');
  const c = await (await api('POST', '', { title: 'Look', company: 'Globex', template: 'quick-quote' })).json();
  assert.equal(await html(`/manage/rooms/${c.room.id}`), '<html lang="en" data-oss-appearance="dark">');
  assert.deepEqual(await (await put({ mode: 'light', at: 100 })).json(), { ok: true, mode: 'dark' });
  await put({ mode: 'light', at: 300 });
  assert.equal(await html(), '<html lang="en" data-oss-appearance="light">');
  const other = await (await fetch(`${base}/manage`, { headers: { ...STAFF, 'X-Rooms-As': 'lee@acme.example' } })).text();
  assert.match(other, /<html lang="en">/);
});
