// node --test stack/social-images/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { build, clean, palette, contrast, fit, altText, lineCount, solve, KINDS, SIZES, FONTS, STYLES, DEFAULT_STYLE, SECOND_STYLE } from '../cards.mjs';
import { readVoice, voicePrompt } from '../voice.mjs';
import { tokens, FONTS as BRAND_FONTS } from '../../../launcher/brand.js';

const brandOf = (color, over = {}) => {
  const t = tokens(color);
  return { color, tokens: { light: t.light, dark: t.dark }, font: 'system', radius: 'rounded', ...over };
};
const sample = {
  tip: { title: 'Quick tip', text: 'Batch your posts on Monday.' },
  quote: { text: 'Acme cut our onboarding time in half.', author: 'Pat Example', role: 'Operations, Globex' },
  stat: { value: '72%', text: 'of customers book again', source: 'Acme survey' },
  announcement: { title: 'Our guide is out', text: 'Twelve pages on planning.', date: 'June 4' },
  blog_cover: { title: 'How to plan a month of posts', text: 'Guides' },
  picture: { text: 'Spring opening hours' },
};

test('every text colour on every card is readable on its background, for any brand colour', () => {
  const colours = ['#000000', '#ffffff', '#808080', '#ffff00', '#00ffff', '#ffd60a', '#0e7490', '#2563eb', '#16a34a', '#f97316',
    '#db2777', '#7c3aed', '#ca8a04', '#0b1f3a', '#abcdef', '#fedcba', '#c0ffee', '#bada55', '#996633', '#ff0000'];
  for (const color of [...colours, null]) {
    const brand = color ? brandOf(color) : null;
    for (const style of Object.keys(STYLES)) {
      for (const kind of Object.keys(KINDS)) {
        for (const size of Object.keys(SIZES)) {
          const page = build({ kind, fields: sample[kind], size, brand, company: 'Acme', logo: null, picture: { name: 'picture.jpg' }, style });
          assert.ok(page.pairs.length > 0, `${kind} has text`);
          for (const [fg, bg, what] of page.pairs) {
            assert.ok(contrast(fg, bg) >= 4.5, `${color} ${style} ${kind} ${size} ${what}: ${fg} on ${bg} is ${contrast(fg, bg).toFixed(2)}:1`);
          }
        }
      }
    }
  }
});

test('cards use the brand\'s readable shades, not the raw colour', () => {
  const brand = brandOf('#ffd60a');
  const c = palette(brand);
  assert.equal(c.primary, brand.tokens.light.primary);
  assert.notEqual(c.primary, '#ffd60a');
  assert.equal(c.onPrimary, brand.tokens.light.onPrimary);
  const page = build({ kind: 'tip', fields: sample.tip, size: 'square', brand, style: 'bold' });
  assert.ok(page.html.includes(`background:${brand.tokens.light.primary}`));
  assert.ok(!page.html.includes('#ffd60a'));
});

test('sizes, fonts and corners follow the brand', () => {
  for (const [size, [w, h]] of Object.entries(SIZES)) {
    const p = build({ kind: 'stat', fields: sample.stat, size, brand: brandOf('#0e7490') });
    assert.deepEqual([p.width, p.height], [w, h]);
    assert.ok(p.html.includes(`width:${w}px;height:${h}px`));
  }
  assert.deepEqual(Object.keys(FONTS).sort(), Object.keys(BRAND_FONTS).sort());
  const serif = build({ kind: 'tip', fields: sample.tip, size: 'square', brand: brandOf('#0e7490', { font: 'serif', radius: 'soft' }) });
  assert.ok(serif.html.includes(`font-family:${FONTS.serif}`));
  const square = build({ kind: 'picture', fields: {}, size: 'square', brand: brandOf('#0e7490', { radius: 'square' }), picture: { name: 'picture.jpg' } });
  assert.match(square.html, /border-radius:1\.62px;background-image:url\('picture\.jpg'\)/);
});

test('the logo goes on a white plate; without one, the company name', () => {
  const withLogo = build({ kind: 'tip', fields: sample.tip, size: 'square', brand: brandOf('#0e7490'), logo: { name: 'logo.png' }, company: 'Acme' });
  assert.match(withLogo.html, /<div class="plate"[^>]*><img src="logo\.png" alt=""><\/div>/);
  const noLogo = build({ kind: 'tip', fields: sample.tip, size: 'square', brand: null, company: 'Acme & Co' });
  assert.ok(noLogo.html.includes('Acme &amp; Co</b>'));
});

test('text is escaped and line breaks kept', () => {
  const p = build({ kind: 'tip', fields: { text: 'Use <b>bold</b> & "quotes"\nsecond line' }, size: 'square', brand: null });
  assert.ok(p.html.includes('Use &lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot;<br>second line'));
  assert.ok(!p.html.includes('<b>bold</b>'));
});

test('fields are checked per kind', () => {
  assert.throws(() => clean('poster', {}), /kind must be one of/);
  assert.throws(() => clean('stat', { value: '72%' }), /needs text/);
  assert.throws(() => clean('tip', { text: 'x'.repeat(221) }), /too long/);
  assert.throws(() => clean('tip', { text: 'ok', author: 'Pat' }), /takes title, text, not author/);
  assert.deepEqual(clean('quote', { text: '  Great\tservice ', author: '' }), { text: 'Great service' });
  assert.throws(() => build({ kind: 'picture', fields: {}, size: 'square', brand: null }), /needs an AI picture/);
});

test('long text gets a smaller font; alt text describes the card', () => {
  const short = fit('A short line', 900, 500, 90, 40);
  const long = fit('A much longer piece of text that needs to wrap over several lines to fit into the same box as before', 900, 500, 90, 40);
  assert.ok(long < short);
  assert.equal(altText('stat', sample.stat), '72% of customers book again (Acme survey)');
  assert.equal(altText('picture', { text: 'Spring' }, 'A sunny shop window'), 'A sunny shop window. Spring');
});

// Text of exactly n characters, in words of mixed lengths.
const words = (n, seed = 'Planning ahead keeps small teams calm, focused and ready for whatever the busy week brings next ') => {
  let s = '';
  while (s.length < n) s += seed;
  return s.slice(0, n).replace(/\s+$/, '') + 'x'.repeat(n - s.slice(0, n).replace(/\s+$/, '').length);
};
const longest = (kind) => Object.fromEntries(Object.entries(KINDS[kind].fields).map(([k, max]) => [k, k === 'value' ? '1,234,567.8%' : words(max)]));

test('the longest allowed fields fit at every size, kind and font, with the logo in its own row', () => {
  for (const style of Object.keys(STYLES)) {
    for (const font of Object.keys(FONTS)) {
      for (const kind of Object.keys(KINDS)) {
        for (const size of Object.keys(SIZES)) {
          for (const picture of KINDS[kind].picture === 'optional' ? [null, { name: 'picture.jpg' }] : [KINDS[kind].picture ? { name: 'picture.jpg' } : null]) {
            const what = `${style} ${font} ${kind} ${size}${picture ? ' with a picture' : ''}`;
            const page = build({ kind, fields: longest(kind), size, brand: brandOf('#0e7490', { font }), company: 'Acme', logo: { name: 'logo.png' }, picture, style });
            assert.ok(page.layout.length > 0, what);
            for (const l of page.layout) assert.ok(l.need <= l.box, `${what}: needs ${Math.round(l.need)}px of ${Math.round(l.box)}px`);
            // The logo sits in its own row, never laid over the text: the
            // footer after the text, or the card style's header before it.
            const plateAt = page.html.indexOf('class="plate"');
            const inHead = page.html.lastIndexOf('class="head"', plateAt) > -1 && style === 'card' && kind !== 'picture' && !(kind === 'blog_cover' && picture);
            if (inHead) assert.ok(plateAt < page.html.indexOf('<p style'), what);
            else assert.ok(plateAt > page.html.lastIndexOf('<p style'), what);
            assert.doesNotMatch(page.html.slice(page.html.lastIndexOf('<div', plateAt - 1), plateAt), /position:absolute/, what);
          }
        }
      }
    }
  }
});

test('text that can\'t fit even at the smallest sizes is refused with a clear message', () => {
  assert.equal(solve([{ text: 'W'.repeat(400), w: 300, max: 40, min: 30, lh: 1.2, cw: 0.6 }], 100), null);
  assert.deepEqual(solve([{ text: 'Short', w: 300, max: 40, min: 30, lh: 1.2, cw: 0.6 }], 100).sizes, [40]);
  assert.equal(lineCount('one two three', 1000, 10, 0.6), 1);
  assert.equal(lineCount('one two three', 40, 10, 0.6), 3);
  assert.equal(lineCount('abcdefghijkl', 60, 10, 0.6), 2, 'a long word is broken');
  assert.equal(lineCount('a\nb', 1000, 10, 0.6), 2);
});

test('voice: only what is set, as a prompt block', () => {
  assert.equal(readVoice(null), null);
  assert.equal(readVoice({ about: '  ', tone: [] }), null);
  assert.equal(voicePrompt({}), '');
  const v = {
    about: 'Acme makes planning tools for small teams.', audience: 'Office managers', tone: ['warm', 'plain'],
    use: ['plan ahead'], avoid: ['synergy'], hashtags: ['planning', '#SmallBusiness'],
    cta: { text: 'Book a demo', url: 'https://acme.example/demo' }, examples: ['Monday tip: plan the week in 20 minutes.'],
  };
  const p = voicePrompt(v, 'Acme');
  for (const bit of ['Brand voice for Acme', 'Acme makes planning tools', 'Office managers', 'Tone: warm, plain.', '"plan ahead"',
    'Never use these words or phrases: "synergy"', '#planning #SmallBusiness', 'Book a demo https://acme.example/demo', 'Example 1:']) {
    assert.ok(p.includes(bit), bit);
  }
});

test('styles: each kind has a usual and a second look; an unknown style is refused', () => {
  for (const kind of Object.keys(KINDS)) {
    assert.ok(STYLES[DEFAULT_STYLE[kind]] && STYLES[SECOND_STYLE[kind]] && DEFAULT_STYLE[kind] !== SECOND_STYLE[kind], kind);
    assert.equal(build({ kind: 'tip', fields: sample.tip, size: 'square', brand: null }).style, DEFAULT_STYLE.tip);
  }
  assert.throws(() => build({ kind: 'tip', fields: sample.tip, size: 'square', brand: null, style: 'neon' }), /style must be one of/);
  const brand = { ...brandOf('#0e7490'), accent2Tokens: { light: { primary: '#2563eb' } } };
  assert.match(build({ kind: 'tip', fields: sample.tip, size: 'square', brand, style: 'blueprint' }).html, /background:#2563eb/);
  assert.match(build({ kind: 'tip', fields: sample.tip, size: 'square', brand: brandOf('#0e7490'), style: 'blueprint' }).html, /background:#1f4e79/);
  assert.match(build({ kind: 'stat', fields: sample.stat, size: 'square', brand: brandOf('#f5a524'), style: 'stripes' }).html, /repeating-linear-gradient\(135deg,#f5a524/);
  const card = build({ kind: 'quote', fields: sample.quote, size: 'square', brand: null, style: 'card' }).html;
  assert.match(card, /class="panel"/);
  assert.doesNotMatch(card, /motif/, 'no decorative pattern');
});
