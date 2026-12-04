// node --test stack/social/test/
// TryPost's prompt views with the brand voice (prompts.sh), and the pinned
// TryPost version the overrides were checked against.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(HERE, '..', '..');
const ASSISTANT = 'You are a writing assistant.\n\nStyle notes.\n\nReturn only the proposed caption as plain text.\n';
const IDEAS = 'Suggest one idea.\n\nRules:\n- Be specific.\n';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function tree({ assistant = ASSISTANT, ideas = IDEAS, sums } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trypost-'));
  const views = path.join(dir, 'app/resources/views/prompts');
  fs.mkdirSync(path.join(views, 'post_content'), { recursive: true });
  fs.mkdirSync(path.join(views, 'ideas'), { recursive: true });
  fs.writeFileSync(path.join(views, 'post_content/assistant.blade.php'), assistant);
  fs.writeFileSync(path.join(views, 'ideas/generator.blade.php'), ideas);
  const here = path.join(dir, 'oss');
  fs.mkdirSync(here);
  fs.copyFileSync(path.join(HERE, 'voice.blade.php'), path.join(here, 'voice.blade.php'));
  fs.writeFileSync(path.join(here, 'prompts.sha256'), sums ?? `# TryPost test\n${sha(ASSISTANT)} post_content/assistant.blade.php\n${sha(IDEAS)} ideas/generator.blade.php\n`);
  const run = () => spawnSync('sh', [path.join(HERE, 'prompts.sh'), path.join(dir, 'app'), path.join(dir, 'keep'), here], { encoding: 'utf8' });
  const read = (v) => fs.readFileSync(path.join(views, v), 'utf8');
  return { run, read, views };
}

test('the voice goes into both prompts, once, before their closing instructions', () => {
  const t = tree();
  for (let i = 0; i < 2; i++) {
    const r = t.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /brand voice added/);
    assert.equal(t.read('post_content/assistant.blade.php'), 'You are a writing assistant.\n\nStyle notes.\n\n@include(\'prompts.oss_voice\')\n\nReturn only the proposed caption as plain text.\n');
    assert.equal(t.read('ideas/generator.blade.php'), 'Suggest one idea.\n\n@include(\'prompts.oss_voice\')\n\nRules:\n- Be specific.\n');
  }
  assert.ok(fs.existsSync(path.join(t.views, 'oss_voice.blade.php')));
});

test('a changed upstream view is left as TryPost ships it, with a loud error', () => {
  const t = tree({ assistant: ASSISTANT + 'A new line from upstream.\n' });
  const r = t.run();
  assert.equal(r.status, 0);
  assert.match(r.stderr, /^ERROR: TryPost's prompts\/post_content\/assistant\.blade\.php isn't the version stack\/social\/prompts\.sha256 lists/m);
  assert.equal(t.read('post_content/assistant.blade.php'), ASSISTANT + 'A new line from upstream.\n');
  assert.match(t.read('ideas/generator.blade.php'), /@include/);
  assert.doesNotMatch(r.stdout, /brand voice added/);
});

test('the voice partial reads only the voice, with a short timeout, and fails quietly', () => {
  const v = fs.readFileSync(path.join(HERE, 'voice.blade.php'), 'utf8');
  assert.match(v, /->timeout\(3\)/);
  assert.match(v, /json\('voice_prompt', ''\)/);
  assert.match(v, /rescue\(/);
});

test('the overrides were checked against the TryPost version in versions.env', () => {
  const pinned = fs.readFileSync(path.join(ROOT, 'versions.env'), 'utf8').match(/^TRYPOST_VERSION=(.+)$/m)[1].trim();
  const checked = fs.readFileSync(path.join(HERE, 'prompts.sha256'), 'utf8').match(/^# TryPost (\S+)$/m)[1];
  assert.equal(checked, pinned, 'TryPost changed version: check stack/social/prompts.sh, prompts.sha256 and automations.php against it, then update the version in prompts.sha256');
});

test('the automations endpoint is internal: Caddy refuses it and it checks its key and the member', () => {
  const caddy = fs.readFileSync(path.join(ROOT, 'caddy/Caddyfile'), 'utf8');
  assert.match(caddy, /@sso_direct path \/oss-sso\.php \/oss-automations\.php\n\s*respond @sso_direct 404/);
  const open = caddy.match(/@open path ([^\n]+)/)[1];
  assert.ok(!open.includes('oss-automations'));
  const php = fs.readFileSync(path.join(HERE, 'automations.php'), 'utf8');
  assert.match(php, /hash_equals\(\$key, \(string\) \$request->header\('X-Oss-Automations-Key'\)\)/);
  assert.match(php, /requiresApprovalIn\(\$workspace\)/);
  assert.match(php, /\$post->status !== Status::PendingApproval\) \{\n\s*\$post->forceFill\(\['status' => Status::Draft\]\)/);
  // Taking an approval back keeps a queued post in its queue slot (no explicit time for it).
  assert.match(php, /if \(\$post->schedule_mode !== ScheduleMode::Queue\) \{\n\s*\$data\['scheduled_at'\]/);
  assert.match(php, /\$after->schedule_mode !== \$mode/);
});

test('compose: the images service and Gotenberg are internal, capped and on the social profile', () => {
  const y = fs.readFileSync(path.join(ROOT, 'stack/social.yaml'), 'utf8');
  for (const svc of ['social-images', 'social-gotenberg']) {
    const block = y.slice(y.indexOf(`\n  ${svc}:`), y.indexOf('\n\n', y.indexOf(`\n  ${svc}:`) + 5) + 1 || undefined);
    assert.match(block, /profiles: \[social\]/, svc);
    assert.match(block, /mem_limit: /, svc);
    assert.doesNotMatch(block, /\n\s+ports:/, svc);
  }
  assert.match(y, /launcher_data:\/launcher-data:ro/);
  assert.match(y, /--chromium-deny-public-ips/);
  assert.match(y, /--chromium-deny-private-ips/);
  assert.match(y, /\.\/stack\/social\/automations\.php:\/var\/www\/html\/public\/oss-automations\.php:ro/);
});
