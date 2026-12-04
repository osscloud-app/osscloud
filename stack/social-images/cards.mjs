// Branded social images as HTML for Chromium to screenshot: tip, quote,
// stat, announcement and blog cover cards, and an AI picture in a branded
// frame, at three sizes and in six styles. Text colours come from the
// brand's readable tokens.
// Every block of text and the logo sit in normal flow, one under the other;
// font sizes are worked out from the room each block has, and a card whose
// text can't fit at the smallest sizes is refused.

export const SIZES = { square: [1080, 1080], portrait: [1080, 1350], landscape: [1200, 675] };

// Each kind's fields and their limits (characters); required ones first.
export const KINDS = {
  tip: { use: 'A short tip or how-to', required: ['text'], fields: { title: 40, text: 220 } },
  quote: { use: 'A customer or team quote', required: ['text'], fields: { text: 240, author: 80, role: 80 } },
  stat: { use: 'One number that matters', required: ['value', 'text'], fields: { value: 12, text: 140, source: 100 } },
  announcement: { use: 'News, a launch or an event', required: ['title'], fields: { title: 90, text: 200, date: 40 } },
  blog_cover: { use: 'The cover for a blog post or guide', required: ['title'], fields: { title: 110, text: 80 }, picture: 'optional' },
  picture: { use: 'An AI picture in the brand frame, with an optional caption', required: [], fields: { text: 120 }, picture: 'required' },
};

// The looks a card can take, and each kind's usual and second look.
export const STYLES = {
  cream: { use: 'Light and calm: a soft brand tint, a quote mark and a side rule' },
  bold: { use: 'Loud: the brand colour edge to edge with large type' },
  blueprint: { use: 'Practical: a deep blue (the brand\'s second colour when set) with a grid, record-style labels and the text in a box' },
  stripes: { use: 'Loud: near-black with brand-colour diagonal stripes; for alerts and important notices, at most one post in four' },
  card: { use: 'On a card: the text on a white card with a brand-colour header' },
  night: { use: 'Dark and minimal: near-black with the brand colour in a light shade' },
};
export const DEFAULT_STYLE = { quote: 'card', stat: 'bold', tip: 'blueprint', announcement: 'night', blog_cover: 'cream', picture: 'bold' };
export const SECOND_STYLE = { quote: 'cream', stat: 'night', tip: 'stripes', announcement: 'bold', blog_cover: 'blueprint', picture: 'night' };

// Brand fonts -> fonts the renderer has (Gotenberg's image).
export const FONTS = {
  system: '"Noto Sans", "DejaVu Sans", sans-serif',
  humanist: 'Carlito, "Noto Sans", sans-serif',
  geometric: '"URW Gothic", "Noto Sans", sans-serif',
  rounded: '"Noto Sans", "DejaVu Sans", sans-serif',
  neutral: '"Nimbus Sans", "Liberation Sans", sans-serif',
  serif: 'Caladea, "Noto Serif", "DejaVu Serif", serif',
};
// The widest average character of each font, bold, as a share of its size.
const WIDTH = { system: 0.62, humanist: 0.56, geometric: 0.68, rounded: 0.62, neutral: 0.62, serif: 0.6 };
// Corner radius per brand corner style, in hundredths of the shorter side.
const RADII = { square: 0.15, rounded: 2.2, soft: 4.4 };

export const DEFAULT_TOKENS = { primary: '#334155', primaryHover: '#1e293b', onPrimary: '#ffffff', link: '#334155', focus: '#334155', tint: '#eef0f3' };
const PAPER = '#ffffff';
const INK = '#1a1a1a';
const MUTED = '#4b5563';
const MONO = '"Liberation Mono", "DejaVu Sans Mono", monospace';

const isHex = (s) => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);

export function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// The better of black and white on a background.
const onColor = (bg) => (contrast('#000000', bg) >= contrast('#ffffff', bg) ? '#000000' : '#ffffff');

// fg moved a share of the way toward bg, when that still reads at 4.5:1; else fg.
function soften(fg, bg, share = 0.2) {
  const a = parseInt(fg.slice(1), 16);
  const b = parseInt(bg.slice(1), 16);
  const mix = [16, 8, 0].map((sh) => Math.round(((a >> sh) & 255) * (1 - share) + ((b >> sh) & 255) * share));
  const out = '#' + mix.map((v) => v.toString(16).padStart(2, '0')).join('');
  return contrast(out, bg) >= 4.5 ? out : fg;
}

// The first colour that reads at 4.5:1 on bg.
const firstReadable = (bg, list, fallback) => list.find((x) => isHex(x) && contrast(x, bg) >= 4.5) || fallback;

// A style's colours and parts, from the card colours and the brand.
export function theme(style, brand, c) {
  const dark = (brand && brand.tokens && brand.tokens.dark) || {};
  const a2 = brand && brand.accent2Tokens && brand.accent2Tokens.light;
  const color = brand && brand.color;
  if (style === 'bold') return { bg: c.primary, ink: c.onPrimary, muted: soften(c.onPrimary, c.primary), accent: c.onPrimary, top: true, deco: 'mark' };
  if (style === 'blueprint') {
    const bg = a2 && isHex(a2.primary) && contrast('#ffffff', a2.primary) >= 4.5 ? a2.primary.toLowerCase() : '#1f4e79';
    return { bg, ink: '#ffffff', muted: soften('#ffffff', bg, 0.18), accent: '#ffffff', top: true, box: true, grid: true, labelFont: MONO };
  }
  if (style === 'stripes') {
    const bg = '#161616';
    const accent = firstReadable(bg, [color, dark.primary], '#f5a524');
    return { bg, ink: '#ffffff', muted: '#c8c4bd', accent, accentOn: onColor(accent), top: true, pill: true, stripes: true, loud: true };
  }
  if (style === 'night') {
    const bg = '#121417';
    return { bg, ink: '#f2efe9', muted: '#a9a49c', accent: firstReadable(bg, [dark.primary, color], '#f2efe9'), top: true, rule: '#2e3238' };
  }
  if (style === 'card') return { bg: c.wash, ink: INK, muted: MUTED, accent: c.accent, panel: PAPER, head: c.primary, headOn: c.onPrimary, card: true };
  return { bg: c.wash, ink: INK, muted: MUTED, accent: c.accent, side: c.primary, deco: 'circle' };
}

// The card colours from the brand's light tokens: every text colour is
// checked against the background it sits on (at least 4.5:1).
export function palette(brand) {
  const t = { ...DEFAULT_TOKENS };
  const light = brand && brand.tokens && brand.tokens.light;
  if (light && isHex(light.primary) && isHex(light.onPrimary)) {
    for (const k of Object.keys(DEFAULT_TOKENS)) if (isHex(light[k])) t[k] = light[k].toLowerCase();
  }
  const primary = t.primary;
  const onPrimary = contrast(t.onPrimary, primary) >= 4.5 ? t.onPrimary : onColor(primary);
  const wash = contrast(INK, t.tint) >= 7 && contrast(MUTED, t.tint) >= 4.5 ? t.tint : '#f4f4f5';
  const accent = Math.min(contrast(t.link, PAPER), contrast(t.link, wash)) >= 4.5 ? t.link : INK;
  return { primary, onPrimary, paper: PAPER, wash, ink: INK, muted: MUTED, accent };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const lines = (s) => esc(s).replace(/\r?\n/g, '<br>');

// How many lines the text takes in a box w px wide at font size fs, with
// characters cw × fs wide; words longer than a line are broken.
export function lineCount(text, w, fs, cw) {
  const per = Math.max(1, Math.floor(w / (fs * cw)));
  let n = 0;
  for (const para of String(text || '').split('\n')) {
    let line = 0;
    let count = 1;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      let len = [...word].length;
      if (line && line + 1 + len <= per) { line += 1 + len; continue; }
      if (line) count += 1;
      while (len > per) { len -= per; count += 1; }
      line = len;
    }
    n += count;
  }
  return n;
}

// The font sizes for a column of text blocks in a box h px high: every
// block scaled down together from its largest size, none below its
// smallest. -> { sizes, need } or null when even the smallest don't fit.
// blocks: [{ text, w, max, min, lh, cw, after (px below it), oneLine }];
// a oneLine block is kept to one line when its smallest size allows.
export function solve(blocks, h) {
  const top = (b) => {
    if (!b.oneLine) return b.max;
    const one = Math.floor(b.w / (Math.max(1, [...String(b.text || '')].length) * b.cw));
    return Math.max(b.min, Math.min(b.max, one));
  };
  blocks = blocks.map((b) => ({ ...b, max: top(b) }));
  const need = (s) => blocks.reduce((sum, b) => {
    const fs = Math.max(b.min, Math.floor(b.max * s));
    return sum + lineCount(b.text, b.w, fs, b.cw) * fs * b.lh + (b.after || 0);
  }, 0);
  for (let s = 1; s > 0; s -= 0.02) {
    const n = need(s);
    if (n <= h) return { sizes: blocks.map((b) => Math.max(b.min, Math.floor(b.max * s))), need: n };
    if (blocks.every((b) => Math.floor(b.max * s) <= b.min)) break;
  }
  return null;
}

// The largest font size (px) at which the text fits the box, between min and max, or null.
export function fit(text, w, h, max, min, { lh = 1.2, cw = 0.6 } = {}) {
  const r = solve([{ text, w, max, min, lh, cw }], h);
  return r ? r.sizes[0] : null;
}

// Fields for a kind, trimmed and checked -> { fields } or throws an Error with a readable message.
export function clean(kind, fields = {}) {
  const k = KINDS[kind];
  if (!k) throw new Error(`kind must be one of: ${Object.keys(KINDS).join(', ')}`);
  const out = {};
  for (const [name, max] of Object.entries(k.fields)) {
    const v = fields[name];
    if (v === undefined || v === null || v === '') continue;
    const s = String(v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    if (!s) continue;
    if ([...s].length > max) throw new Error(`${name} is too long for a ${kind} card (at most ${max} characters)`);
    out[name] = s;
  }
  for (const name of k.required) if (!out[name]) throw new Error(`a ${kind} card needs ${name}`);
  const extra = Object.keys(fields || {}).filter((f) => !(f in k.fields) && fields[f] !== undefined && fields[f] !== null && fields[f] !== '');
  if (extra.length) throw new Error(`a ${kind} card takes ${Object.keys(k.fields).join(', ')}, not ${extra.join(', ')}`);
  return out;
}

// Alt text for the image from its fields.
export function altText(kind, f, picture) {
  const bits = {
    tip: () => `${f.title || 'Tip'}: ${f.text}`,
    quote: () => `Quote: "${f.text}"${f.author ? `, ${f.author}` : ''}${f.role ? `, ${f.role}` : ''}`,
    stat: () => `${f.value} ${f.text}${f.source ? ` (${f.source})` : ''}`,
    announcement: () => `${f.title}${f.text ? `. ${f.text}` : ''}${f.date ? `. ${f.date}` : ''}`,
    blog_cover: () => `${f.title}${f.text ? `: ${f.text}` : ''}`,
    picture: () => f.text || '',
  }[kind]();
  const pic = picture ? `${picture.replace(/\s+/g, ' ').trim().slice(0, 160)}` : '';
  return [pic, bits].filter(Boolean).join('. ').slice(0, 400);
}

// The label a style shows above the text, per kind.
const topLabel = (kind, f) => ({
  tip: f.title || 'Tip', quote: 'In their words', stat: 'By the numbers', announcement: 'News', blog_cover: f.text || 'From the blog', picture: '',
})[kind];

// One card as a page. brand: brand.json; logo: { name } of the file sent
// along (logo or icon), or null; picture: { name } or null; style: a key
// of STYLES (default: the kind's usual one).
// -> { html, width, height, style, pairs: [[text colour, background, what]], layout: { box, need } }
// Throws an Error with a readable message when the text can't fit.
export function build({ kind, fields, size, brand, company = '', logo = null, picture = null, style = null }) {
  const [W, H] = SIZES[size] || SIZES.square;
  const f = clean(kind, fields);
  if (KINDS[kind].picture === 'required' && !picture) throw new Error('a picture card needs an AI picture');
  if (style != null && !STYLES[style]) throw new Error(`style must be one of: ${Object.keys(STYLES).join(', ')}`);
  style = style || DEFAULT_STYLE[kind];
  const c = palette(brand);
  const t = theme(style, brand, c);
  const font = FONTS[brand && brand.font] || FONTS.system;
  const cw = WIDTH[brand && brand.font] || WIDTH.system;
  const u = Math.min(W, H) / 100;
  const r = (RADII[brand && brand.radius] ?? RADII.rounded) * u;
  const wide = W > H;
  const pairs = [];
  const text = (fg, bg, what) => { pairs.push([fg, bg, what]); return fg; };
  const layout = [];
  const column = (blocks, h, field) => {
    const s = solve(blocks, h);
    if (!s) throw new Error(`The text is too long for a ${kind} card in ${size} (${W}×${H}): shorten ${field}.`);
    layout.push({ box: h, need: s.need });
    return s.sizes;
  };
  const block = (fs, lh, weight, color, inner, after = 0, extra = '') => `<p style="font-size:${fs}px;line-height:${lh};font-weight:${weight};color:${color};margin-bottom:${after}px${extra}">${inner}</p>`;

  // Edges: the stripes take room at the top and bottom.
  const pad = 6.5 * u;
  const stripeTop = t.stripes ? 5.5 * u : 0;
  const stripeBottom = t.stripes ? 2.8 * u : 0;
  const padTop = pad + stripeTop;
  const padBottom = pad + stripeBottom;
  const innerW = W - 2 * pad;
  const innerH = H - padTop - padBottom;

  // The logo plate: in the footer row, or in the card's header.
  const plateH = 9 * u;
  const footGap = 4 * u;
  const plate = () => {
    if (!logo && !company) return '';
    const inner = logo ? `<img src="${esc(logo.name)}" alt="">` : `<b style="color:${text(INK, PAPER, 'company name')};font-size:${3.6 * u}px">${esc(company)}</b>`;
    return `<div class="plate"${t.bg === PAPER || t.card ? ` style="box-shadow:0 0 0 ${0.25 * u}px #d4d4d8 inset"` : ''}>${inner}</div>`;
  };

  // The label row above the text, in styles that have one.
  const labelSize = 3.4 * u;
  const pillPad = t.pill ? 1.2 * u : 0;
  const showTop = t.top && kind !== 'picture' && !(kind === 'blog_cover' && picture);
  const topH = showTop ? labelSize * 1.3 + 2 * pillPad + 3.5 * u : 0;
  const topRow = () => {
    if (!showTop) return '';
    const l = topLabel(kind, f);
    if (t.pill) return `<div class="top"><span class="pill" style="background:${t.accent};color:${text(t.accentOn, t.accent, 'label')}">${esc(l)}</span></div>`;
    return `<div class="top" style="color:${text(t.box ? t.muted : t.accent, t.bg, 'label')}${t.labelFont ? `;font-family:${t.labelFont}` : ''}"><span>${esc(l)}</span></div>`;
  };

  // Where the text goes: its width, height, colours and wrapper.
  let areaW = innerW;
  let areaH = innerH - topH - (t.card ? 0 : footGap + plateH);
  let ink = t.ink;
  let muted = t.muted;
  let accent = t.accent;
  let on = t.bg;
  const boxPad = 5 * u;
  const boxLine = 0.4 * u;
  if (t.box) { areaW -= 2 * (boxPad + boxLine); areaH -= 2 * (boxPad + boxLine); }
  if (t.card) {
    areaW = innerW - 2 * boxPad;
    areaH = innerH - (plateH + 4.4 * u) - 2 * boxPad;
    ink = INK; muted = MUTED; accent = c.accent; on = t.panel;
  }

  const label = (s) => ({ text: s, w: areaW, max: labelSize, min: labelSize, lh: 1.3, cw: cw + 0.22, after: 3 * u });
  const upper = t.loud ? ';text-transform:uppercase;letter-spacing:-0.01em' : '';
  const ucw = t.loud ? cw + 0.08 : cw;
  let main = '';
  let deco = '';

  if (kind === 'tip') {
    const own = !showTop && !t.card;
    const blocks = [...(own ? [label(f.title || 'Tip')] : []), { text: f.text, w: areaW, max: (wide ? 7 : 8.5) * u, min: 3.4 * u, lh: 1.22, cw: ucw }];
    const fs = column(blocks, areaH, 'text').at(-1);
    main = (own || t.card ? `<div class="label" style="color:${text(accent, on, 'label')}">${esc(f.title || 'Tip')}</div>` : '')
      + block(fs, 1.22, 700, text(ink, on, 'tip'), lines(f.text), 0, upper);
    if (t.card) main = main.replace('<div class="label"', '<div class="label" data-in-card="1"');
  } else if (kind === 'stat') {
    const blocks = [
      { text: f.value, w: areaW, max: (wide ? 24 : 30) * u, min: 8 * u, lh: 1.05, cw: cw + 0.04, after: 2.5 * u, oneLine: true },
      { text: f.text, w: areaW, max: 6 * u, min: 3 * u, lh: 1.25, cw: ucw, after: f.source ? 2 * u : 0 },
    ];
    if (f.source) blocks.push({ text: f.source, w: areaW, max: 3 * u, min: 2.4 * u, lh: 1.3, cw });
    const [vfs, tfs, sfs] = column(blocks, areaH, 'text');
    const valueColor = t.box || style === 'bold' ? ink : accent;
    main = block(vfs, 1.05, 800, text(valueColor, on, 'value'), esc(f.value), blocks[0].after, ';letter-spacing:-0.02em')
      + block(tfs, 1.25, 600, text(ink, on, 'stat text'), lines(f.text), blocks[1].after, upper)
      + (f.source ? block(sfs, 1.3, 400, text(muted, on, 'source'), esc(f.source)) : '');
  } else if (kind === 'announcement') {
    const pillH = f.date ? labelSize * 1.3 + 2.4 * u + 3 * u : 0;
    const blocks = [{ text: f.title, w: areaW, max: (wide ? 9 : 10.5) * u, min: 4 * u, lh: 1.12, cw: ucw, after: f.text ? 3 * u : 0 }];
    if (f.text) blocks.push({ text: f.text, w: areaW, max: 4.8 * u, min: 2.8 * u, lh: 1.3, cw: cw - 0.04 });
    const [tfs, xfs] = column(blocks, areaH - pillH, 'title or text');
    const pillBg = t.card ? c.primary : t.pill ? t.accent : style === 'cream' ? c.primary : t.box ? '#ffffff' : t.ink;
    const pillFg = t.card || style === 'cream' ? c.onPrimary : t.pill ? t.accentOn : t.box ? t.bg : t.bg;
    main = (f.date ? `<div class="pill date" style="background:${pillBg};color:${text(pillFg, pillBg, 'date')}">${esc(f.date)}</div>` : '')
      + block(tfs, 1.12, 800, text(ink, on, 'title'), lines(f.title), blocks[0].after, upper)
      + (f.text ? block(xfs, 1.3, 400, text(style === 'night' ? muted : ink, on, 'text'), lines(f.text)) : '');
  } else if (kind === 'quote') {
    const mark = style === 'cream' || t.card;
    const markH = mark ? 12 * u : 0;
    const indent = style === 'cream' ? 6 * u + 1.2 * u : 0;
    const w = areaW - indent;
    const words = mark ? f.text : `“${f.text}”`;
    const blocks = [{ text: words, w, max: 7 * u, min: 3 * u, lh: 1.25, cw: ucw, after: f.author || f.role ? 3.5 * u : 0 }];
    if (f.author) blocks.push({ text: f.author, w, max: 4 * u, min: 2.6 * u, lh: 1.25, cw, after: f.role ? 0.6 * u : 0 });
    if (f.role) blocks.push({ text: f.role, w, max: 3.2 * u, min: 2.4 * u, lh: 1.25, cw: cw - 0.04 });
    const sizes = column(blocks, areaH - markH, 'the quote');
    let i = 0;
    const authorColor = style === 'night' ? accent : ink;
    const quoteHtml = block(sizes[i++], 1.25, t.loud ? 800 : 700, text(ink, on, 'quote'), lines(words), blocks[0].after, upper)
      + (f.author ? block(sizes[i++], 1.25, 700, text(authorColor, on, 'author'), esc(f.author), blocks[1].after) : '')
      + (f.role ? block(sizes[i++], 1.25, 400, text(muted, on, 'role'), esc(f.role)) : '');
    main = (mark ? `<div class="mark" style="height:${markH}px;color:${accent}">&ldquo;</div>` : '')
      + (style === 'cream' ? `<div class="side" style="padding-left:${6 * u}px;border-left:${1.2 * u}px solid ${t.side}">${quoteHtml}</div>` : quoteHtml);
    if (t.deco === 'mark') deco = `<div class="bigmark" style="color:${t.ink}">&rdquo;</div>`;
  } else if (kind === 'blog_cover') {
    if (picture) {
      const below = t.card ? PAPER : t.bg;
      const bink = t.card ? INK : t.ink;
      const bacc = t.card ? c.accent : (t.box ? t.muted : t.accent);
      const blocks = [...(f.text ? [label(f.text)] : []), { text: f.title, w: innerW, max: 7.5 * u, min: 3.2 * u, lh: 1.15, cw: ucw }];
      const roomFor = (share) => H - Math.round(share * H) - padBottom - footGap - plateH - 3 * u;
      let share = wide ? 0.5 : 0.52;
      while (share > 0.34 && !solve(blocks.map((b) => ({ ...b, w: innerW })), roomFor(share))) share -= 0.02;
      const ph = Math.round(share * H);
      const tfs = column(blocks.map((b) => ({ ...b, w: innerW })), roomFor(share), 'title or text').at(-1);
      const html = `<div class="cover" style="height:${ph}px;background-image:url('${esc(picture.name)}')"></div>`
        + `<div class="below" style="background:${below}">${f.text ? `<div class="label" style="color:${text(bacc, below, 'category')}">${esc(f.text)}</div>` : ''}`
        + `<div class="main">${block(tfs, 1.15, 800, text(bink, below, 'title'), lines(f.title), 0, upper)}</div>`
        + `<div class="foot">${plate()}</div></div>`;
      return finish(html, 0, below);
    }
    const own = !showTop && !t.card;
    const blocks = [...(own && f.text ? [label(f.text)] : []), { text: f.title, w: areaW, max: (wide ? 8.5 : 9.5) * u, min: 4 * u, lh: 1.12, cw: ucw }];
    const tfs = column(blocks, areaH, 'title or text').at(-1);
    main = ((own || t.card) && f.text ? `<div class="label" style="color:${text(accent, on, 'category')}">${esc(f.text)}</div>` : '')
      + block(tfs, 1.12, 800, text(ink, on, 'title'), lines(f.title), 0, upper);
  } else {
    const capW = W - 2 * 3.2 * u - 42 * u - 3 * u;
    let caption = '';
    const cbg = t.card ? t.bg : t.bg;
    const cink = t.card ? INK : t.ink;
    if (f.text) {
      const [cfs] = column([{ text: f.text, w: capW, max: 4.2 * u, min: 2.2 * u, lh: 1.25, cw }], plateH + 6 * u, 'text');
      caption = `<div class="caption">${block(cfs, 1.25, 600, text(cink, cbg, 'caption'), lines(f.text))}</div>`;
    }
    const html = `<div class="frame" style="border-radius:${r}px;background-image:url('${esc(picture.name)}')"></div>`
      + `<div class="foot picture-foot">${caption || '<span></span>'}${plate()}</div>`;
    return finish(html, 3.2 * u, cbg);
  }

  let html;
  if (t.card) {
    html = `<div class="panel"><div class="head" style="background:${t.head}">${plate()}`
      + `<span style="color:${text(t.headOn, t.head, 'header label')}">${esc(topLabel(kind, f))}</span></div>`
      + `<div class="pbody"><div class="main">${main}</div></div></div>`;
  } else {
    const inner = t.box ? `<div class="box"><div class="main">${main}</div></div>` : `<div class="main">${main}</div>`;
    html = deco + (t.deco === 'circle' && kind !== 'quote' ? '<div class="deco"></div>' : '')
      + topRow() + inner + `<div class="foot${t.rule ? ' ruled' : ''}">${plate()}</div>`;
  }
  return finish(html, null, t.bg);

  // The page around the card's parts.
  function finish(inner, cardPad, bg) {
    const padCss = cardPad == null ? `${padTop}px ${pad}px ${padBottom}px` : `${cardPad}px`;
    const decoRgb = (() => {
      const fg = t.card || style === 'cream' ? c.primary : t.ink;
      const n = parseInt(fg.slice(1), 16);
      return `${n >> 16}, ${(n >> 8) & 255}, ${n & 255}`;
    })();
    const stripe = 4.2 * u;
    const css = [
      '*{box-sizing:border-box;margin:0;padding:0}',
      `html,body{width:${W}px;height:${H}px;overflow:hidden}`,
      `body{font-family:${font};background:${t.bg};-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}`,
      `.card{position:relative;width:${W}px;height:${H}px;padding:${kind === 'blog_cover' && picture ? '0' : padCss};display:flex;flex-direction:column;overflow:hidden}`,
      '.card>*{position:relative;flex:none}',
      t.grid ? `.card{background-image:linear-gradient(rgba(255,255,255,0.09) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,0.09) 1px,transparent 1px);background-size:${5 * u}px ${5 * u}px}` : '',
      t.stripes ? `.card::before,.card::after{content:"";position:absolute;left:0;width:100%;background-image:repeating-linear-gradient(135deg,${t.accent} 0 ${stripe}px,${t.bg} ${stripe}px ${2 * stripe}px)}.card::before{top:0;height:${stripeTop}px}.card::after{bottom:0;height:${stripeBottom}px}` : '',
      `.deco{position:absolute!important;border-radius:50%;background:rgba(${decoRgb},0.09);width:${70 * u}px;height:${70 * u}px;right:${-22 * u}px;top:${-26 * u}px}`,
      `.bigmark{position:absolute!important;right:${-3 * u}px;top:${-14 * u}px;font-family:Georgia,"DejaVu Serif",serif;font-size:${80 * u}px;line-height:1;opacity:0.13}`,
      `.top{height:${topH}px;display:flex;align-items:flex-start;font-size:${labelSize}px;line-height:1.3;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;white-space:nowrap;overflow:hidden}`,
      `.pill{display:inline-block;padding:${pillPad}px ${3 * u}px;border-radius:${Math.max(r, 1.2 * u)}px;font-size:${labelSize}px;line-height:1.3;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}`,
      `.pill.date{align-self:flex-start;margin-bottom:${3 * u}px;padding:${1.2 * u}px ${3 * u}px;letter-spacing:0.02em;text-transform:none}`,
      `.label{font-size:${labelSize}px;line-height:1.3;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;margin-bottom:${3 * u}px;overflow-wrap:anywhere}`,
      `.mark{font-family:Georgia,"DejaVu Serif",serif;font-size:${22 * u}px;line-height:0.85;overflow:hidden}`,
      '.main{flex:1 1 auto!important;min-height:0;display:flex;flex-direction:column;justify-content:center;overflow:hidden}',
      '.main p{overflow-wrap:anywhere}',
      `.box{flex:1 1 auto!important;min-height:0;display:flex;flex-direction:column;border:${boxLine}px solid ${t.ink};border-radius:${Math.max(r, 1.5 * u)}px;padding:${boxPad}px;background:rgba(0,0,0,0.12)}`,
      `.foot{display:flex;align-items:center;justify-content:space-between;gap:${3 * u}px;height:${plateH}px;margin-top:${footGap}px}`,
      t.rule ? `.foot.ruled{border-top:1px solid ${t.rule};padding-top:${2 * u}px;height:${plateH + 2 * u}px;margin-top:${footGap - 2 * u}px}` : '',
      `.plate{flex:none;background:${PAPER};border-radius:${Math.min(r, plateH / 2)}px;height:${plateH}px;max-width:${42 * u}px;padding:${1.6 * u}px ${2.6 * u}px;display:flex;align-items:center;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}`,
      `.plate img{display:block;max-height:${plateH - 3.2 * u}px;max-width:${42 * u - 5.2 * u}px;object-fit:contain}`,
      `.panel{flex:1 1 auto!important;min-height:0;display:flex;flex-direction:column;background:${PAPER};border-radius:${Math.max(r, 2.5 * u)}px;overflow:hidden;box-shadow:0 ${2 * u}px ${5 * u}px rgba(0,0,0,0.12)}`,
      `.head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:${3 * u}px;padding:${2.2 * u}px ${boxPad}px;font-size:${labelSize}px;line-height:1.3;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;white-space:nowrap}`,
      `.head span{overflow:hidden;text-overflow:ellipsis}`,
      `.pbody{flex:1 1 auto;min-height:0;display:flex;align-items:stretch;padding:${boxPad}px}`,
      `.cover{width:${W}px;background-size:cover;background-position:center 25%}`,
      `.below{flex:1 1 auto!important;display:flex;flex-direction:column;min-height:0;padding:${3 * u}px ${pad}px ${padBottom}px}`,
      '.frame{flex:1 1 auto!important;min-height:0;background-size:cover;background-position:center 25%}',
      `.picture-foot{height:auto;min-height:${plateH}px;margin-top:${2.4 * u}px;align-items:center}`,
      `.caption{flex:1 1 auto;min-width:0;max-height:${plateH + 6 * u}px;overflow:hidden}`,
    ].filter(Boolean).join('\n');
    const page = `<!doctype html><html><head><meta charset="utf-8"><style>\n${css}\n</style></head>`
      + `<body><div class="card">${inner}</div></body></html>`;
    void bg;
    return { html: page, width: W, height: H, style, pairs, colors: c, layout };
  }
}
