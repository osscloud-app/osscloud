// node --test 'launcher/test/*.test.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokens, contrast, SURFACE, PAGES, isHex, normalize, hslTriplet, rgbTriplet, bare, cssVars, DEFAULT_COLOR, brandCss,
} from '../brand.js';

// A spread that catches the hard cases: very light, very dark, mid-grey,
// saturated hues that sit near 4.5:1 with both white and black.
const COLOURS = [
  '#2563eb', '#ffd60a', '#0b1f3a', '#808080', '#ff0000', '#e11d48', '#16a34a',
  '#f97316', '#0e7490', '#7c3aed', '#ca8a04', '#ffffff', '#000000', '#00ffff', '#f0f',
];

for (const c of COLOURS) {
  test(`tokens(${c}) meet WCAG contrast in both modes`, () => {
    const t = tokens(c);
    for (const mode of ['light', 'dark']) {
      const x = t[mode], s = SURFACE[mode];
      assert.ok(contrast(x.onPrimary, x.primary) >= 4.5, `${mode}: button text ${contrast(x.onPrimary, x.primary)}`);
      assert.ok(contrast(x.primary, s) >= 3, `${mode}: button edge ${contrast(x.primary, s)}`);
      assert.ok(contrast(x.link, s) >= 4.5, `${mode}: link ${contrast(x.link, s)}`);
      assert.ok(contrast(x.focus, s) >= 3, `${mode}: focus ${contrast(x.focus, s)}`);
      for (const v of Object.values(x)) assert.match(v, /^#[0-9a-f]{6}$/);
    }
  });
}

test('every token is safe however an app uses it, on the pages apps use (PAGES)', () => {
  for (const c of COLOURS) {
    const t = tokens(c);
    for (const mode of ['light', 'dark']) {
      const k = t[mode];
      for (const page of PAGES[mode]) {
        assert.ok(contrast(k.primary, page) >= 4.5, `${c} ${mode} primary as text on ${page}`);
        assert.ok(contrast(k.link, page) >= 4.5, `${c} ${mode} link on ${page}`);
        assert.ok(contrast(k.focus, page) >= 3, `${c} ${mode} focus on ${page}`);
      }
      assert.ok(contrast(k.onPrimary, k.primary) >= 4.5, `${c} ${mode} button text`);
      assert.ok(contrast(k.onPrimary, k.primaryHover) >= 4.5, `${c} ${mode} button text on hover`);
    }
  }
});

test('a colour that already works is left as it is', () => {
  const t = tokens('#2563eb');
  assert.equal(t.light.primary, '#2563eb');
  assert.equal(t.light.link, '#2563eb');
  assert.equal(t.light.onPrimary, '#ffffff');
});

test('button text: white in light mode, black in dark, for colours that need adjusting (found on a canary: yellow text on white)', () => {
  // A colour that reads as text on light pages also carries white text; one
  // that reads on dark pages carries black.
  for (const c of ['#facc15', '#fa6400', '#16a34a', '#ff0000']) {
    assert.equal(tokens(c).light.onPrimary, '#ffffff', c);
    assert.equal(tokens(c).dark.onPrimary, '#000000', c);
  }
  assert.equal(tokens('#facc15').dark.primary, '#facc15'); // bright yellow stays bright where it reads
});

test('default colour and parsing', () => {
  assert.equal(tokens().color, DEFAULT_COLOR);
  assert.equal(normalize('#ABC'), '#aabbcc');
  assert.equal(normalize('0E7490'), '#0e7490');
  assert.ok(isHex('#0e7490') && isHex('fff'));
  for (const bad of ['', 'red', '#12345', '#ggg000', 'url(x)', '#0e7490;}', null]) assert.equal(isHex(bad), false, String(bad));
  assert.throws(() => tokens('red'));
});

test('formats for the apps', () => {
  assert.equal(hslTriplet('#2563eb'), '221 83% 53%');
  assert.equal(hslTriplet('#808080'), '0 0% 50%');
  assert.equal(rgbTriplet('#0e7490'), '14 116 144');
  assert.equal(bare('#0E7490'), '0e7490');
  assert.deepEqual(Object.keys(cssVars(tokens().light)), [
    '--oss-primary', '--oss-primary-hover', '--oss-on-primary', '--oss-link', '--oss-focus', '--oss-tint',
  ]);
});

test('tokens.css: Invoices\' inline accent (the light link colour) becomes the dark set in its dark mode', () => {
  const t = tokens('#facc15');
  const css = brandCss(t, 'system', 'rounded');
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(t.light.link.slice(i, i + 2), 16));
  assert.ok(css.includes(`[style*="; color: rgb(${r}, ${g}, ${b})"]){color:var(--oss-dark-link)!important}`));
  assert.ok(css.includes(`[style*="background-color: rgb(${r}, ${g}, ${b})"]{background-color:var(--oss-dark-primary)!important;color:var(--oss-dark-on-primary)!important}`));
  assert.ok(css.includes('body[style*="color-scheme: dark"]:has([data-cy="topNavbar"])'));
});
