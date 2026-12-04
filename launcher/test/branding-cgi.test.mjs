// Runs stack/launcher/branding.cgi as busybox httpd would (sh, CGI env,
// body on stdin), against a temporary BRAND_DIR. Needs sh, jq, base64, od.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokens, brandCss, FONTS, RADII } from '../brand.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CGI = join(ROOT, 'stack/launcher/branding.cgi');
const KEY = 'test-key';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201f5a2ba2c0000000049454e44ae426082', 'hex');

function run(dir, { method = 'GET', body, groups = 'admins', key = KEY, type = 'application/json' } = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  const r = spawnSync('sh', [CGI], {
    input: data,
    env: {
      PATH: process.env.PATH, BRAND_DIR: dir, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: key,
      HTTP_X_AUTHENTIK_GROUPS: groups, HTTP_X_AUTHENTIK_NAME: 'Sam Lee',
      REQUEST_METHOD: method, CONTENT_TYPE: type, CONTENT_LENGTH: String(Buffer.byteLength(data)),
    },
  });
  const out = r.stdout.toString();
  const json = out.slice(out.indexOf('\r\n\r\n') + 4);
  return JSON.parse(json);
}

function save(color, extra = {}) {
  return { action: 'save', color, tokens: tokens(color), font: 'humanist', radius: 'soft', ...extra };
}

const fresh = () => join(mkdtempSync(join(tmpdir(), 'brand-')), 'brand');

test('nothing set: everyone reads null, only admins may edit', () => {
  const dir = fresh();
  assert.deepEqual(run(dir, { groups: 'app-crm' }), { ok: true, canEdit: false, brand: null, applied: null, voice: null });
  assert.equal(run(dir).canEdit, true);
});

test('wrong key is refused', () => {
  assert.equal(run(fresh(), { key: 'nope' }).error, 'forbidden');
});

test('save writes tokens.css exactly as brand.js renders it', () => {
  const dir = fresh();
  const body = save('#0e7490');
  delete body.tokens.color;
  const r = run(dir, { method: 'POST', body });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.brand.color, '#0e7490');
  assert.equal(r.brand.updatedBy, 'Sam Lee');
  const css = readFileSync(join(dir, 'tokens.css'), 'utf8');
  assert.equal(css.trim(), brandCss(tokens('#0e7490'), 'humanist', 'soft').trim());
});

test('the script computes every colour format exactly as brand.js does', () => {
  // A spread of colours, including greys, pure hues and near-ties in rounding.
  const colours = ['#000000', '#ffffff', '#808080', '#7f7f7f', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff',
    '#2563eb', '#0e7490', '#ffd60a', '#16a34a', '#f97316', '#db2777', '#7c3aed', '#ca8a04', '#0b1f3a', '#123456', '#abcdef',
    '#fedcba', '#010101', '#fefefe', '#808081', '#c0ffee', '#bada55', '#5e5e5f', '#996633', '#336699'];
  for (const c of colours) {
    const dir = fresh();
    const body = save(c);
    body.font = 'system'; body.radius = 'square';
    delete body.tokens.color;
    const r = run(dir, { method: 'POST', body });
    assert.equal(r.ok, true, c);
    assert.equal(readFileSync(join(dir, 'tokens.css'), 'utf8').trim(), brandCss(tokens(c), 'system', 'square').trim(), c);
  }
});

test('every font and corner style is accepted and renders as in the browser', () => {
  for (const font of Object.keys(FONTS)) {
    for (const radius of Object.keys(RADII)) {
      const dir = fresh();
      const r = run(dir, { method: 'POST', body: { ...save('#0e7490'), font, radius } });
      assert.equal(r.ok, true, `${font} ${radius}`);
      assert.equal(readFileSync(join(dir, 'tokens.css'), 'utf8').trim(), brandCss(tokens('#0e7490'), font, radius).trim(), `${font} ${radius}`);
    }
  }
});

test('non-admins cannot save', () => {
  const r = run(fresh(), { method: 'POST', body: save('#0e7490'), groups: 'app-crm|app-chat' });
  assert.equal(r.error, 'forbidden');
});

test('anything that is not a checked value is refused', () => {
  const dir = fresh();
  const bad = [
    { ...save('#0e7490'), color: 'red' },
    { ...save('#0e7490'), font: 'Comic Sans' },
    { ...save('#0e7490'), radius: '50%' },
    { ...save('#0e7490'), tokens: { ...tokens('#0e7490'), light: { ...tokens('#0e7490').light, primary: '#fff;}body{display:none' } } },
    { ...save('#0e7490'), tokens: { ...tokens('#0e7490'), dark: { ...tokens('#0e7490').dark, extra: '#000000' } } },
  ];
  for (const b of bad) {
    delete b.tokens.color;
    assert.equal(run(dir, { method: 'POST', body: b }).error, 'bad_settings', JSON.stringify(b).slice(0, 80));
  }
  assert.equal(existsSync(join(dir, 'tokens.css')), false);
});

test('logo: a real PNG is kept, a renamed file or a scripted SVG is refused', () => {
  const dir = fresh();
  const b = save('#2563eb', { logo: { type: 'image/png', data: PNG.toString('base64') } });
  delete b.tokens.color;
  let r = run(dir, { method: 'POST', body: b });
  assert.equal(r.brand.logo, 'logo.png', JSON.stringify(r));
  assert.deepEqual(readFileSync(join(dir, 'logo.png')), PNG);

  const fake = { ...b, logo: { type: 'image/png', data: Buffer.from('<svg/>').toString('base64') } };
  assert.equal(run(dir, { method: 'POST', body: fake }).error, 'bad_image');
  const svg = { ...b, logo: { type: 'image/svg+xml', data: Buffer.from('<svg onload="alert(1)"/>').toString('base64') } };
  assert.equal(run(dir, { method: 'POST', body: svg }).error, 'bad_image');
  const big = { ...b, icon: { type: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(300000)]).toString('base64') } };
  assert.equal(run(dir, { method: 'POST', body: big }).error, 'too_big');

  // Left out = kept; null = removed.
  const keep = { ...b }; delete keep.logo;
  assert.equal(run(dir, { method: 'POST', body: keep }).brand.logo, 'logo.png');
  r = run(dir, { method: 'POST', body: { ...keep, logo: null } });
  assert.equal(r.brand.logo, null);
  assert.equal(existsSync(join(dir, 'logo.png')), false);
});

test('reset goes back to the default look and keeps the old files aside', () => {
  const dir = fresh();
  const b = save('#7c3aed'); delete b.tokens.color;
  run(dir, { method: 'POST', body: b });
  const r = run(dir, { method: 'POST', body: { action: 'reset' } });
  assert.equal(r.brand, null);
  assert.ok(readdirSync(dir).includes('tokens.css.old'));
  rmSync(dir, { recursive: true });
});

test('the script and brand.js list the same fonts and corners', () => {
  const src = readFileSync(CGI, 'utf8');
  for (const [k, v] of Object.entries(FONTS)) assert.ok(src.includes(`${k}: "${v.replaceAll('"', '\\"')}"`), `font ${k}`);
  for (const [k, r] of Object.entries(RADII)) {
    assert.ok(src.includes(`${k}: {sm: "${r.sm}", md: "${r.md}", lg: "${r.lg}", xl: "${r.xl}"}`), `radius ${k}`);
  }
});

// The same, but not blocking, so a fake n8n in this process can answer.
function runAsync(dir, { method = 'POST', body, env = {} } = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  return new Promise((resolve) => {
    const child = spawn('sh', [CGI], {
      env: {
        PATH: process.env.PATH, BRAND_DIR: dir, LAUNCHER_API_KEY: KEY, HTTP_X_LAUNCHER_KEY: KEY,
        HTTP_X_AUTHENTIK_GROUPS: 'admins', HTTP_X_AUTHENTIK_NAME: 'Sam Lee',
        REQUEST_METHOD: method, CONTENT_TYPE: 'application/json', CONTENT_LENGTH: String(Buffer.byteLength(data)), ...env,
      },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => resolve(JSON.parse(out.slice(out.indexOf('\r\n\r\n') + 4))));
    child.stdin.end(data);
  });
}

test('after a save, n8n is asked to apply the brand, and its answer comes back per app', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push({ secret: req.headers['x-provision-secret'], body: JSON.parse(b) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, at: '2026-11-22T00:00:00Z', extra: 'dropped', apps: [
        { app: 'calcom', label: 'Booking', status: 'applied', note: null, secret: 'dropped' },
        { app: 'mattermost', label: 'Chat', status: 'error', note: 'chat: 500' }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { COMPOSE_PROFILES: 'crm,chat,flows', APPS_HOST: 'apps.acme.example', PROVISION_WEBHOOK_SECRET: 'sek',
    BRAND_APPLY_URL: `http://127.0.0.1:${server.address().port}/webhook/brand-apply` };
  const dir = fresh();
  const body = save('#0e7490'); delete body.tokens.color;
  const r = await runAsync(dir, { body, env });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].secret, 'sek');
  assert.equal(seen[0].body.origin, 'https://apps.acme.example');
  assert.equal(seen[0].body.brand.color, '#0e7490');
  assert.deepEqual(r.applied.apps.map((a) => [a.app, a.status]), [['calcom', 'applied'], ['mattermost', 'error']]);
  assert.equal(r.applied.extra, undefined);
  assert.equal(r.applied.apps[0].secret, undefined);
  // A reset asks too, with no brand.
  const reset = await runAsync(dir, { body: { action: 'reset' }, env });
  assert.equal(reset.brand, null);
  assert.equal(seen[1].body.brand, null);
  server.close();
  // n8n down: the save still works, with one line saying the apps weren't updated.
  const down = await runAsync(fresh(), { body, env: { ...env, BRAND_APPLY_URL: 'http://127.0.0.1:9/none' } });
  assert.equal(down.ok, true);
  assert.equal(down.applied.ok, false);
  assert.match(down.applied.error, /couldn't be updated/);
  // No n8n in this workspace: nothing is asked, nothing is reported.
  const none = await runAsync(fresh(), { body, env: { ...env, COMPOSE_PROFILES: 'crm,chat' } });
  assert.equal(none.applied, null);
});

test('Accent 2: written exactly as brand.js renders it, kept when left out, removed with null', () => {
  const dir = fresh();
  const a2 = tokens('#1e3a8a');
  const a2t = { light: a2.light, dark: a2.dark };
  const body = save('#facc15', { accent2: '#1e3a8a', accent2Tokens: a2t });
  delete body.tokens.color;
  let r = run(dir, { method: 'POST', body });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.brand.accent2, '#1e3a8a');
  const t = tokens('#facc15');
  assert.equal(readFileSync(join(dir, 'tokens.css'), 'utf8').trim(), brandCss(t, 'humanist', 'soft', a2t).trim());
  assert.match(readFileSync(join(dir, 'tokens.css'), 'utf8'), /body\.app__body\{--sidebar-bg:var\(--oss-accent2-light-primary\)!important/);
  // Left out (as setup-brand.sh sends it): kept.
  const again = save('#fa6400');
  delete again.tokens.color;
  r = run(dir, { method: 'POST', body: again });
  assert.equal(r.brand.accent2, '#1e3a8a');
  assert.equal(readFileSync(join(dir, 'tokens.css'), 'utf8').trim(), brandCss(tokens('#fa6400'), 'humanist', 'soft', a2t).trim());
  // null: removed, and no Accent 2 rules are left.
  r = run(dir, { method: 'POST', body: { ...again, accent2: null } });
  assert.equal(r.brand.accent2, null);
  assert.doesNotMatch(readFileSync(join(dir, 'tokens.css'), 'utf8'), /accent2|app__body/);
  // Bad values are refused.
  assert.equal(run(dir, { method: 'POST', body: { ...again, accent2: 'red', accent2Tokens: a2t } }).ok, false);
  assert.equal(run(dir, { method: 'POST', body: { ...again, accent2: '#1e3a8a' } }).ok, false);
});

test('rail: admins set the company default in brand.json, without touching the look', () => {
  const dir = fresh();
  const rail = { order: ['crm', 'chat'], hidden: ['pm'], icons: 'soft' };
  // No brand yet: brand.json holds only the rail.
  let r = run(dir, { method: 'POST', body: { action: 'rail', rail } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.brand, { rail });
  assert.equal(existsSync(join(dir, 'tokens.css')), false);
  assert.deepEqual(run(dir, { groups: 'app-crm' }).brand, { rail });
  // Extra keys are dropped, missing ones are null.
  r = run(dir, { method: 'POST', body: { action: 'rail', rail: { icons: 'mono', extra: 'x' } } });
  assert.deepEqual(r.brand.rail, { order: null, hidden: null, icons: 'mono' });
  // Every icon style is accepted.
  for (const icons of ['apps', 'brand', 'accent2', 'soft', 'mono', 'aurora', 'neon']) {
    assert.equal(run(dir, { method: 'POST', body: { action: 'rail', rail: { icons } } }).brand.rail.icons, icons);
  }
  // null removes it, and with no brand saved brand.json goes too.
  r = run(dir, { method: 'POST', body: { action: 'rail', rail: null } });
  assert.equal(r.brand, null);
  assert.equal(existsSync(join(dir, 'brand.json')), false);
});

test('rail: added to a saved brand, its tokens.css unchanged; null removes only the rail', () => {
  const dir = fresh();
  const b = save('#0e7490'); delete b.tokens.color;
  const saved = run(dir, { method: 'POST', body: b }).brand;
  const css = readFileSync(join(dir, 'tokens.css'), 'utf8');
  const rail = { order: ['chat'], hidden: null, icons: 'aurora' };
  let r = run(dir, { method: 'POST', body: { action: 'rail', rail } });
  assert.deepEqual(r.brand, { ...saved, rail });
  assert.equal(readFileSync(join(dir, 'tokens.css'), 'utf8'), css);
  r = run(dir, { method: 'POST', body: { action: 'rail', rail: null } });
  assert.deepEqual(r.brand, saved);
});

test('rail: non-admins and bad values are refused', () => {
  const dir = fresh();
  const rail = { order: ['crm'], hidden: null, icons: 'mono' };
  assert.equal(run(dir, { method: 'POST', body: { action: 'rail', rail }, groups: 'app-crm' }).error, 'forbidden');
  const many = Array.from({ length: 65 }, (_, i) => `app-${i}`);
  for (const bad of [
    {}, { rail: 'mono' }, { rail: [] }, { rail: { icons: 'rainbow' } }, { rail: { icons: 'Accent2' } }, { rail: { order: ['CRM'] } },
    { rail: { order: ['crm', 'crm'] } }, { rail: { hidden: many } }, { rail: { hidden: 'pm' } },
  ]) {
    assert.equal(run(dir, { method: 'POST', body: { action: 'rail', ...bad } }).error, 'bad_rail', JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(existsSync(join(dir, 'brand.json')), false);
});

test('rail: kept by a save and by a reset of the look', () => {
  const dir = fresh();
  const rail = { order: ['crm', 'chat'], hidden: ['pm'], icons: 'neon' };
  run(dir, { method: 'POST', body: { action: 'rail', rail } });
  const b = save('#7c3aed'); delete b.tokens.color;
  let r = run(dir, { method: 'POST', body: { ...b, rail: { icons: 'mono' } } });
  assert.equal(r.brand.color, '#7c3aed');
  assert.deepEqual(r.brand.rail, rail);
  r = run(dir, { method: 'POST', body: save('#16a34a') });
  assert.deepEqual(r.brand.rail, rail);
  r = run(dir, { method: 'POST', body: { action: 'reset' } });
  assert.deepEqual(r.brand, { rail });
  assert.equal(existsSync(join(dir, 'tokens.css')), false);
  // A save after the reset still keeps it.
  r = run(dir, { method: 'POST', body: save('#0e7490') });
  assert.deepEqual(r.brand.rail, rail);
});

test('rail: n8n is not asked for a rail change, and gets no rail with a save or reset', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { seen.push(JSON.parse(b)); res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"apps":[]}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { COMPOSE_PROFILES: 'flows', APPS_HOST: 'apps.acme.example', PROVISION_WEBHOOK_SECRET: 'sek',
    BRAND_APPLY_URL: `http://127.0.0.1:${server.address().port}/webhook/brand-apply` };
  const dir = fresh();
  const rail = { order: ['crm'], hidden: null, icons: 'apps' };
  const r = await runAsync(dir, { body: { action: 'rail', rail }, env });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 0);
  const b = save('#0e7490'); delete b.tokens.color;
  await runAsync(dir, { body: b, env });
  await runAsync(dir, { body: { action: 'rail', rail: { ...rail, icons: 'mono' } }, env });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].brand.color, '#0e7490');
  assert.equal(seen[0].brand.rail, undefined);
  // A reset leaves brand.json with only the rail; n8n still hears "no brand".
  const reset = await runAsync(dir, { body: { action: 'reset' }, env });
  assert.deepEqual(reset.brand, { rail: { ...rail, icons: 'mono' } });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].brand, null);
  server.close();
});

const VOICE = {
  about: 'Acme makes planning tools for small teams.', audience: 'Office managers at firms of 5 to 50',
  tone: ['warm', ' plain '], use: ['plan ahead'], avoid: ['synergy', ''], hashtags: ['planning', '#SmallBiz'],
  cta: { text: 'Book a demo', url: 'https://acme.example/demo' }, examples: ['Monday tip: plan the week in 20 minutes.\nThen enjoy it.'],
};

test('voice: admins save it to voice.json beside brand.json; only admins read it back', () => {
  const dir = fresh();
  const r = run(dir, { method: 'POST', body: { action: 'voice', voice: VOICE } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.voice.about, VOICE.about);
  assert.deepEqual(r.voice.tone, ['warm', 'plain']);
  assert.deepEqual(r.voice.avoid, ['synergy']);
  assert.deepEqual(r.voice.hashtags, ['#planning', '#SmallBiz']);
  assert.deepEqual(r.voice.cta, VOICE.cta);
  assert.equal(r.voice.examples[0], VOICE.examples[0]);
  assert.equal(r.voice.updatedBy, 'Sam Lee');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'voice.json'), 'utf8')), r.voice);
  assert.equal(existsSync(join(dir, 'brand.json')), false, 'the look is untouched');
  assert.equal(run(dir).voice.about, VOICE.about);
  assert.equal(run(dir, { groups: 'app-crm|app-social' }).voice, null);
});

test('voice: non-admins and bad values are refused; null removes it; save and reset keep it', () => {
  const dir = fresh();
  assert.equal(run(dir, { method: 'POST', body: { action: 'voice', voice: VOICE }, groups: 'app-social' }).error, 'forbidden');
  for (const bad of [
    { about: 'x'.repeat(1001) }, { tone: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, { hashtags: ['two words'] },
    { cta: { text: 'Go', url: 'http://acme.example' } }, { cta: { text: 'Go', url: 'javascript:alert(1)' } },
    { examples: ['a', 'b', 'c', 'd'] }, { extra: 'x' }, { use: 'one string' }, { about: 5 },
  ]) {
    assert.equal(run(dir, { method: 'POST', body: { action: 'voice', voice: bad } }).error, 'bad_voice', JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(existsSync(join(dir, 'voice.json')), false);
  run(dir, { method: 'POST', body: { action: 'voice', voice: { about: 'Acme\u0007 \u001b', cta: { text: '', url: '' } } } });
  const kept = JSON.parse(readFileSync(join(dir, 'voice.json'), 'utf8'));
  assert.equal(kept.about, 'Acme');
  assert.equal(kept.cta, null);
  const b = save('#0e7490'); delete b.tokens.color;
  run(dir, { method: 'POST', body: b });
  run(dir, { method: 'POST', body: { action: 'reset' } });
  assert.equal(run(dir).voice.about, 'Acme');
  assert.equal(run(dir, { method: 'POST', body: { action: 'voice', voice: null } }).voice, null);
  assert.equal(existsSync(join(dir, 'voice.json')), false);
});

test('voice: Caddy serves only the brand files, never voice.json', () => {
  const caddy = readFileSync(join(ROOT, 'caddy/Caddyfile'), 'utf8');
  const rule = caddy.match(/@unknown not path ([^\n]+)/)[1];
  assert.ok(!rule.includes('voice'), rule);
  assert.ok(rule.includes('/brand.json'));
});
