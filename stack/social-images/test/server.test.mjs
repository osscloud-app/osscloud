// The images service against a fake Gotenberg and a fake OpenAI.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeService } from '../server.mjs';
import { pictureSize, picturePrompt } from '../render.mjs';
import { tokens } from '../../../launcher/brand.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201f5a2ba2c0000000049454e44ae426082', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

function brandDir({ voice = null, logo = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-images-'));
  const t = tokens('#0e7490');
  fs.writeFileSync(path.join(dir, 'brand.json'), JSON.stringify({ color: '#0e7490', tokens: { light: t.light, dark: t.dark }, font: 'humanist', radius: 'soft', logo: logo ? 'logo.png' : null, icon: null }));
  if (logo) fs.writeFileSync(path.join(dir, 'logo.png'), PNG);
  if (voice) fs.writeFileSync(path.join(dir, 'voice.json'), JSON.stringify(voice));
  return dir;
}

// Records Gotenberg and OpenAI calls; answers like they do.
function fakeFetch({ openai = 'ok' } = {}) {
  const calls = [];
  const f = async (url, opts) => {
    if (url.endsWith('/forms/chromium/screenshot/html')) {
      const form = opts.body;
      const files = form.getAll('files').map((b) => b.name);
      const html = await form.getAll('files')[0].text();
      calls.push({ to: 'gotenberg', files, html, width: form.get('width'), height: form.get('height'), format: form.get('format'), scale: form.get('deviceScaleFactor') });
      return new Response(JPEG, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url === 'https://api.openai.com/v1/images/generations') {
      const body = JSON.parse(opts.body);
      calls.push({ to: 'openai', body, auth: opts.headers.Authorization });
      if (openai === 'refuse') return new Response(JSON.stringify({ error: { message: 'Your request was rejected by the safety system.' } }), { status: 400 });
      return new Response(JSON.stringify({ created: 1, data: [{ b64_json: JPEG.toString('base64') }] }), { status: 200 });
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
  const call = async (method, p, body, key = 'render-key') => {
    const res = await fetch(base + p, { method, headers: { 'X-Render-Key': key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => server.close() };
}

const env = (dir, over = {}) => ({ RENDER_KEY: 'render-key', BRAND_DIR: dir, GOTENBERG_URL: 'http://gotenberg:3000', COMPANY_NAME: 'Acme', ...over });

test('every call but the health check needs the key', async () => {
  const s = await serve(makeService(env(brandDir()), { fetch: fakeFetch() }));
  assert.equal((await s.call('GET', '/brand', null, 'wrong')).status, 403);
  assert.equal((await s.call('POST', '/render', { kind: 'tip', fields: { text: 'x' } }, '')).status, 403);
  s.close();
});

test('brand: the voice and what can be made; AI pictures off without a key', async () => {
  const dir = brandDir({ voice: { about: 'Acme makes planning tools.', tone: ['warm'] } });
  const s = await serve(makeService(env(dir), { fetch: fakeFetch() }));
  const { body } = await s.call('GET', '/brand');
  assert.equal(body.company, 'Acme');
  assert.deepEqual(body.brand, { color: '#0e7490', font: 'humanist', radius: 'soft', logo: true });
  assert.equal(body.voice.about, 'Acme makes planning tools.');
  assert.match(body.voice_prompt, /Tone: warm\./);
  assert.equal(body.ai_pictures, false);
  assert.equal(body.picture_rules, '');
  assert.deepEqual(Object.keys(body.sizes), ['square', 'portrait', 'landscape']);
  assert.ok(body.kinds.picture);
  s.close();
});

test('render: one screenshot per size, with the logo sent along; a small preview on request', async () => {
  const f = fakeFetch();
  const s = await serve(makeService(env(brandDir()), { fetch: f }));
  const { status, body } = await s.call('POST', '/render', { kind: 'tip', fields: { text: 'Plan on Mondays.' }, sizes: ['square', 'landscape'], preview: true });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.images.map((i) => [i.size, i.width, i.height, i.type]), [['square', 1080, 1080, 'image/jpeg'], ['landscape', 1200, 675, 'image/jpeg']]);
  assert.equal(Buffer.from(body.images[0].data, 'base64').toString('hex'), JPEG.toString('hex'));
  const shots = f.calls.filter((c) => c.to === 'gotenberg');
  assert.equal(shots.length, 3);
  assert.deepEqual(shots[0].files, ['index.html', 'logo.png']);
  assert.equal(shots[1].scale, '0.5');
  assert.ok(shots[0].html.includes('<img src="logo.png"'));
  assert.equal(body.alt, 'Tip: Plan on Mondays.');
  assert.equal(body.ai_picture, false);
  assert.ok(body.preview.data);
  s.close();
});

test('render: bad kinds, sizes and fields are refused before anything is made', async () => {
  const f = fakeFetch();
  const s = await serve(makeService(env(brandDir()), { fetch: f }));
  assert.match((await s.call('POST', '/render', { kind: 'poster' })).body.message, /kind must be/);
  assert.match((await s.call('POST', '/render', { kind: 'tip', fields: { text: 'x' }, sizes: ['huge'] })).body.message, /sizes must be/);
  assert.match((await s.call('POST', '/render', { kind: 'stat', fields: { value: '1' } })).body.message, /needs text/);
  assert.match((await s.call('POST', '/render', { kind: 'tip', fields: { text: 'x' }, ai_prompt: 'a dog' })).body.message, /has no AI picture/);
  assert.match((await s.call('POST', '/render', { kind: 'tip', fields: { text: 'x' }, style: 'neon' })).body.message, /style must be one of/);
  assert.equal(f.calls.length, 0);
  const ok = await s.call('POST', '/render', { kind: 'tip', fields: { text: 'x' }, style: 'stripes' });
  assert.equal(ok.body.style, 'stripes');
  assert.equal((await s.call('POST', '/render', { kind: 'quote', fields: { text: 'Great.' } })).body.style, 'card');
  assert.equal((await s.call('GET', '/brand')).body.styles.card.usual_for[0], 'quote');
  s.close();
});

test('AI pictures: off without a key; one OpenAI call for every size; never a logo; a daily cap', async () => {
  const off = await serve(makeService(env(brandDir()), { fetch: fakeFetch() }));
  const r0 = await off.call('POST', '/render', { kind: 'picture', fields: {}, ai_prompt: 'A sunny shop window' });
  assert.equal(r0.status, 503);
  assert.match(r0.body.message, /AI pictures are off/);
  off.close();

  const f = fakeFetch();
  const s = await serve(makeService(env(brandDir(), { OPENAI_API_KEY: 'sk-test', AI_PICTURES_PER_DAY: '2', PICTURE_RULES: ' Show people in a bright office. ' }), { fetch: f }));
  const r = await s.call('POST', '/render', { kind: 'picture', fields: { text: 'Spring hours' }, ai_prompt: 'A sunny shop window', sizes: ['square', 'portrait', 'landscape'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ai_picture, true);
  const ai = f.calls.filter((c) => c.to === 'openai');
  assert.equal(ai.length, 1);
  assert.equal(ai[0].auth, 'Bearer sk-test');
  assert.equal(ai[0].body.model, 'gpt-image-2');
  assert.equal(ai[0].body.size, '1024x1024');
  assert.match(ai[0].body.prompt, /No text, letters.*logos, brand marks.*\nShow people in a bright office\.$/s);
  assert.equal((await s.call('GET', '/brand')).body.picture_rules, 'Show people in a bright office.');
  const shots = f.calls.filter((c) => c.to === 'gotenberg');
  assert.equal(shots.length, 3);
  assert.deepEqual(shots[0].files, ['index.html', 'logo.png', 'picture.jpg']);
  assert.ok(shots[0].html.includes('<img src="logo.png"'), 'the real logo is on top of the picture');

  const logo = await s.call('POST', '/render', { kind: 'picture', fields: {}, ai_prompt: 'Our logo on a mug' });
  assert.equal(logo.status, 400);
  assert.match(logo.body.message, /without a logo/);

  assert.equal((await s.call('GET', '/brand')).body.ai_left_today, 1);
  assert.equal((await s.call('POST', '/render', { kind: 'blog_cover', fields: { title: 'Guide' }, ai_prompt: 'A desk with a planner', sizes: ['landscape'] })).status, 200);
  assert.equal(f.calls.filter((c) => c.to === 'openai').at(-1).body.size, '1536x1024');
  const capped = await s.call('POST', '/render', { kind: 'picture', fields: {}, ai_prompt: 'A third picture' });
  assert.equal(capped.status, 429);
  s.close();
});

test('AI pictures: a refused prompt is reported and not counted', async () => {
  const s = await serve(makeService(env(brandDir(), { OPENAI_API_KEY: 'sk-test', AI_PICTURES_PER_DAY: '1' }), { fetch: fakeFetch({ openai: 'refuse' }) }));
  const r = await s.call('POST', '/render', { kind: 'picture', fields: {}, ai_prompt: 'Something odd' });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /OpenAI refused the picture: Your request was rejected/);
  assert.equal((await s.call('GET', '/brand')).body.ai_left_today, 1);
  s.close();
});

test('picture sizes and prompt rules', () => {
  assert.equal(pictureSize(['landscape']), '1536x1024');
  assert.equal(pictureSize(['portrait']), '1024x1536');
  assert.equal(pictureSize(['landscape', 'portrait']), '1024x1024');
  assert.match(picturePrompt('A café', { color: '#0e7490' }), /^A café\n.*\n.*#0e7490\.\nNo text/);
  assert.match(picturePrompt('A meeting room'), /watermarks or user-interface elements anywhere in the picture\.$/, 'no extra rules unless set');
  assert.match(picturePrompt('A meeting room', { rules: 'No pets.' }), /in the picture\.\nNo pets\.$/);
});
