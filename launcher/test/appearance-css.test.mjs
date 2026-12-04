// The dark set is written twice in each stylesheet: under the
// device's dark setting unless the person chose Light, and for Dark. The two
// must say the same thing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tokens, brandCss } from '../brand.js';

const here = new URL('..', import.meta.url);
const read = (p) => readFileSync(new URL(p, here), 'utf8');
const norm = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();

// The declarations inside `open { … }`, counting braces.
function block(css, open) {
  const i = css.indexOf(open);
  assert.ok(i >= 0, `missing ${open}`);
  let depth = 0;
  const start = css.indexOf('{', i + open.length - 1);
  for (let j = start; j < css.length; j++) {
    if (css[j] === '{') depth++;
    if (css[j] === '}' && --depth === 0) return css.slice(start + 1, j);
  }
  throw new Error(`unclosed ${open}`);
}

function darkBlocks(css) {
  const media = block(css, '@media (prefers-color-scheme: dark)');
  const auto = block(media, ':root:not([data-oss-appearance="light"])');
  const forced = block(css, ':root[data-oss-appearance="dark"] {');
  return [norm(auto), norm(forced)];
}

for (const file of ['tokens.css', 'styles.css', '../hub/tokens.css']) {
  test(`${file}: Auto's dark set and Dark's are the same`, () => {
    const [auto, forced] = darkBlocks(read(file));
    assert.ok(auto.length > 100);
    assert.equal(forced, auto);
  });
}

test('tokens.css: Light and Dark set color-scheme too', () => {
  const css = read('tokens.css');
  assert.match(css, /:root\[data-oss-appearance="light"\] \{ color-scheme: light; \}/);
  assert.match(css, /:root\[data-oss-appearance="dark"\] \{ color-scheme: dark; \}/);
});

test('the brand tokens: the same dark set for Auto and Dark', () => {
  const css = brandCss(tokens('#fa6400'));
  const auto = css.match(/@media \(prefers-color-scheme: dark\)\{:root:not\(\[data-oss-appearance="light"\]\)\{([^}]*)\}\}/);
  const forced = css.match(/\n:root\[data-oss-appearance="dark"\]\{([^}]*)\}/);
  assert.ok(auto && forced);
  assert.equal(forced[1], auto[1]);
  assert.match(auto[1], /--oss-primary:#/);
});

// Invoices' client portal carries a copy of the neutrals, light and dark.
test('Invoices\' portal sheet: the design system\'s neutrals, light and dark', () => {
  const sheet = read('../stack/brand/apps/invoice.css');
  const sys = read('tokens.css');
  const names = ['--oss-bg', '--oss-surface', '--oss-surface-2', '--oss-ink', '--oss-ink-2', '--oss-ink-3', '--oss-line'];
  const values = (css) => Object.fromEntries(names.map((n) => [n, (new RegExp(`${n}:\\s*([^;]+);`).exec(css) || [])[1]]));
  const sysLight = values(block(sys, ':root {'));
  const [sysDark] = darkBlocks(sys);
  assert.deepEqual(values(block(sheet, ':root:not(:has(#root)) {')), sysLight);
  assert.deepEqual(values(block(block(sheet, '@media (prefers-color-scheme: dark)'), ':root:not([data-oss-appearance="light"]):not(:has(#root))')), values(sysDark));
  assert.deepEqual(values(block(sheet, ':root[data-oss-appearance="dark"]:not(:has(#root)) {')), values(sysDark));
});
