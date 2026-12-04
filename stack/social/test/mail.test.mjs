// node --test stack/social/test/
// TryPost's emails with the company's logo and name (mail.sh).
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
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// The shape of TryPost's mail views: header logo, body, footer.
const VIEW = `<div style="text-align: center">
  <a href="https://trypost.it" target="_blank">
    <img src="{{ asset('/images/emails/logo-header.png') }}" width="150" alt="TryPost">
  </a>
</div>
<p>{{ __('mail.post_approved.intro') }}</p>
<img src="{{ asset('images/accounts/'.$network.'.png') }}" alt>
<td>
  <p style="margin: 0 0 8px">
    {!! str_replace(':brand', '<a href="https://trypost.it">TryPost</a>', e(__('mail.layout.tagline'))) !!}
  </p>
  <p style="margin: 8px 0 0">
    <a href="{{ route('app.notifications.preferences') }}">{{ __('mail.layout.manage_notifications') }}</a>
  </p>
  <table role="presentation" cellpadding="0" style="margin-left: auto; margin-right: auto; margin-top: 12px">
    <tr>
      <td><a href="https://github.com/trypostit/trypost"><img src="{{ asset('/images/emails/social/github.png') }}" alt="GitHub"></a></td>
    </tr>
  </table>
  <p style="margin: 12px 0 0">
    &copy; {{ date('Y') }} TryPost.it
  </p>
</td>
`;
const LANG = "<?php\nreturn ['layout' => ['team' => 'The TryPost Team'], 'x' => ['open_in_app' => 'Open in TryPost']];\n";

function tree({ view = VIEW, sums } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trypost-mail-'));
  const views = path.join(dir, 'app/resources/views/mail');
  fs.mkdirSync(views, { recursive: true });
  fs.writeFileSync(path.join(views, 'post-approved.blade.php'), view);
  fs.mkdirSync(path.join(dir, 'app/lang/en'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app/lang/en/mail.php'), LANG);
  const here = path.join(dir, 'oss');
  fs.mkdirSync(here);
  fs.writeFileSync(path.join(here, 'mail.sha256'), sums ?? `# TryPost test\n${sha(VIEW)} post-approved.blade.php\n`);
  const run = (name) => spawnSync('sh', [path.join(HERE, 'mail.sh'), path.join(dir, 'app'), path.join(dir, 'keep'), here], { encoding: 'utf8', env: { ...process.env, OSS_COMPANY_NAME: name } });
  const read = () => fs.readFileSync(path.join(views, 'post-approved.blade.php'), 'utf8');
  const lang = () => fs.readFileSync(path.join(dir, 'app/lang/en/mail.php'), 'utf8');
  return { run, read, lang };
}

test('emails get the company logo and name; the TryPost footer goes; Manage notifications stays', () => {
  const t = tree();
  for (let i = 0; i < 2; i++) {
    const r = t.run('Acme Inc');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /emails branded as Acme Inc \(1 views\)/);
    const v = t.read();
    assert.match(v, /<a href="\{\{ url\('\/'\) \}\}" target="_blank">/);
    assert.match(v, /<img src="\{\{ url\('\/\.oss-brand\/logo\.png'\) \}\}" width="150" alt="\{\{ 'Acme Inc' \}\}">/);
    assert.match(v, /mail\.layout\.manage_notifications/);
    assert.match(v, /images\/accounts\//);
    assert.doesNotMatch(v, /TryPost|trypost|tagline|emails\/social|&copy;/);
  }
  assert.equal(t.lang(), "<?php\nreturn ['layout' => ['team' => 'The Social Team'], 'x' => ['open_in_app' => 'Open in Social']];\n");
});

test('a name with quotes, ampersands or braces stays a plain Blade string', () => {
  const t = tree();
  t.run("Jo's {{ evil }} & Co");
  assert.match(t.read(), /alt="\{\{ 'Jo\\'s  evil  & Co' \}\}"/);
});

test('a changed upstream view is left as TryPost ships it, with a loud error', () => {
  const changed = VIEW.replace('<p>{{', '<p class="new">{{');
  const t = tree({ view: changed });
  const r = t.run('Acme');
  assert.equal(r.status, 0);
  assert.match(r.stderr, /^ERROR: TryPost's mail\/post-approved\.blade\.php isn't the version stack\/social\/mail\.sha256 lists/m);
  assert.equal(t.read(), changed);
  assert.doesNotMatch(r.stdout, /emails branded/);
});

test('the mail checksums were taken from the TryPost version in versions.env', () => {
  const pinned = fs.readFileSync(path.join(ROOT, 'versions.env'), 'utf8').match(/^TRYPOST_VERSION=(.+)$/m)[1].trim();
  const checked = fs.readFileSync(path.join(HERE, 'mail.sha256'), 'utf8').match(/^# TryPost (\S+)$/m)[1];
  assert.equal(checked, pinned, 'TryPost changed version: check stack/social/mail.sh and mail.sha256 against it, then update the version in mail.sha256');
});

test('Caddy opens only the network icons of TryPost\'s images; compose mounts the script', () => {
  const caddy = fs.readFileSync(path.join(ROOT, 'caddy/Caddyfile'), 'utf8');
  const open = caddy.match(/@open path ([^\n]+)/)[1].split(' ');
  assert.ok(open.includes('/images/accounts/*'));
  assert.ok(!open.includes('/images/*'));
  const y = fs.readFileSync(path.join(ROOT, 'stack/social.yaml'), 'utf8');
  assert.match(y, /\.\/stack\/social\/mail\.sh:\/opt\/oss\/prompts\/mail\.sh:ro/);
  assert.match(y, /\.\/stack\/social\/mail\.sha256:\/opt\/oss\/prompts\/mail\.sha256:ro/);
  assert.match(y, /sh \/opt\/oss\/prompts\/mail\.sh \|\|/);
  assert.match(y, /OSS_COMPANY_NAME: \$\{COMPANY_NAME:-\}/);
});
