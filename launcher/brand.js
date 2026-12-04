// brand.js: one brand colour -> the semantic colour tokens every page and app
// uses, in light and dark. Used by the launcher's pages in the
// browser, by the People page's Branding preview, by n8n when it applies the
// brand to the apps, and by the tests (launcher/test/brand.test.mjs).
//
//   tokens('#0e7490') -> { light: {primary, primaryHover, onPrimary, link,
//                                  focus, tint}, dark: {...} }
//
// Every token is safe however an app uses it, on the pages apps really use
// (PAGES below: white to light grey, near-black to dark grey), in WCAG 2.2
// terms:
//   primary on every page   >= 4.5 (apps use it as text too: Mautic's text
//                                    buttons, Documenso's secondary text)
//   onPrimary on primary    >= 4.5 (button text: white or black, whichever
//                                    reads, per mode)
//   link on every page      >= 4.5
//   focus on every page     >= 3   (focus rings, non-text)
// A colour that can't meet them as it is gets darkened or lightened, never
// swapped for another hue. So a light brand colour is darker in light mode
// and a dark one lighter in dark mode. No dependencies, no DOM: plain
// functions.

export const SURFACE = { light: '#ffffff', dark: '#171d2b' };
// The lightest and darkest page colours the apps put brand colours on, per
// mode: light = white and a light grey (Mautic, Invoices); dark = near-black
// (Invoices) and a dark grey (Documenso's secondary buttons). The launcher's
// own surfaces sit between them.
export const PAGES = { light: ['#ffffff', '#f0f0f0'], dark: ['#121212', '#3b3b3b'] };
export const DEFAULT_COLOR = '#2563eb';
// Font stacks of fonts already on people's devices (from modern-font-stacks,
// CC0); nothing is downloaded.
// stack/launcher/branding.cgi has the same list; a test checks they match.
export const FONTS = {
  system: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
  geometric: 'Avenir, Montserrat, Corbel, "URW Gothic", source-sans-pro, sans-serif',
  rounded: 'ui-rounded, "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, "Arial Rounded MT", "Arial Rounded MT Bold", Calibri, source-sans-pro, sans-serif',
  neutral: 'Inter, Roboto, "Helvetica Neue", "Arial Nova", "Nimbus Sans", Arial, sans-serif',
  serif: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, serif',
};
// Corner styles: small (inputs, chips), medium (buttons), large (cards),
// extra large (the launcher's glass panels, and pill-shaped buttons and
// labels: fully round at their height unless Square). branding.cgi has the same list.
export const RADII = {
  square: { sm: '1px', md: '1px', lg: '1px', xl: '1px' },
  rounded: { sm: '4px', md: '6px', lg: '10px', xl: '16px' },
  soft: { sm: '10px', md: '14px', lg: '20px', xl: '28px' },
};

const HEX = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i;

export function isHex(s) {
  return typeof s === 'string' && HEX.test(s.trim());
}

export function parseHex(s) {
  const m = HEX.exec(String(s).trim());
  if (!m) throw new Error(`not a colour: ${s}`);
  let h = m[1].toLowerCase();
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

export function toHex(rgb) {
  return '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
}

export function normalize(s) {
  return toHex(parseHex(s));
}

// WCAG relative luminance and contrast ratio.
export function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Mix a towards b by t (0 = a, 1 = b), in sRGB.
export function mix(a, b, t) {
  const x = parseHex(a), y = parseHex(b);
  return toHex(x.map((v, i) => v + (y[i] - v) * t));
}

// The first step from `hex` towards `target` (black or white) for which
// ok(colour) holds; the target itself if none does.
function shiftUntil(hex, target, ok) {
  for (let i = 0; i <= 100; i++) {
    const c = mix(hex, target, i / 100);
    if (ok(c)) return c;
  }
  return target;
}

const BLACK = '#000000', WHITE = '#ffffff';

// The shade of `color` nearest to it (towards black or white) for which
// ok(shade) holds.
function nearest(color, ok) {
  if (ok(color)) return color;
  for (let i = 1; i <= 100; i++) {
    for (const target of [BLACK, WHITE]) {
      const c = mix(color, target, i / 100);
      if (ok(c)) return c;
    }
  }
  return null;
}
// The lowest contrast of `c` against the mode's pages.
const onPages = (c, mode) => Math.min(...PAGES[mode].map((p) => contrast(c, p)));
// Button text: white when it reads, else black.
const inkFor = (c) => (contrast(WHITE, c) >= 4.5 ? WHITE : BLACK);
function modeTokens(color, mode) {
  const away = mode === 'light' ? BLACK : WHITE; // towards more contrast with the pages
  // Reads as text on every page, and carries white or black text.
  const primary = nearest(color, (c) => onPages(c, mode) >= 4.5 && Math.max(contrast(WHITE, c), contrast(BLACK, c)) >= 4.5)
    || shiftUntil(color, away, (c) => onPages(c, mode) >= 4.5);
  const onPrimary = inkFor(primary);
  const primaryHover = mix(primary, away, 0.14);
  const link = shiftUntil(color, away, (c) => onPages(c, mode) >= 4.5);
  const focus = shiftUntil(color, away, (c) => onPages(c, mode) >= 3);
  const tint = mix(primary, SURFACE[mode], mode === 'light' ? 0.9 : 0.8);
  return { primary, primaryHover, onPrimary, link, focus, tint };
}
export function tokens(color = DEFAULT_COLOR) {
  const c = normalize(color);
  return { color: c, light: modeTokens(c, 'light'), dark: modeTokens(c, 'dark') };
}

// --- formats the apps want -------------------------------------------------

// Hue (degrees), saturation and lightness (percent), rounded to whole
// numbers. stack/launcher/branding.cgi computes the same in jq, in the same
// order of operations, so both give the same numbers (a test checks).
export function hsl(hex) {
  const [r, g, b] = parseHex(hex).map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = (max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  return [Math.round(h), Math.round(s * 100), Math.round(l * 100)];
}

// "H S% L%" without hsl(), as Documenso and Libredesk (shadcn) store colours.
export function hslTriplet(hex) {
  const [h, s, l] = hsl(hex);
  return `${h} ${s}% ${l}%`;
}

// "R G B", as Vaultwarden's web vault stores colours.
export function rgbTriplet(hex) {
  return parseHex(hex).join(' ');
}

// "rrggbb" without "#", as Mautic stores its brand colour.
export function bare(hex) {
  return normalize(hex).slice(1);
}

// The CSS custom properties for one mode, as launcher/tokens.css names them.
export function cssVars(t, p = '--oss-') {
  return {
    [`${p}primary`]: t.primary,
    [`${p}primary-hover`]: t.primaryHover,
    [`${p}on-primary`]: t.onPrimary,
    [`${p}link`]: t.link,
    [`${p}focus`]: t.focus,
    [`${p}tint`]: t.tint,
  };
}

const NAMES = [['primary', 'primary'], ['primaryHover', 'primary-hover'], ['onPrimary', 'on-primary'],
  ['link', 'link'], ['focus', 'focus'], ['tint', 'tint']];

// Every brand colour in each format the apps' own variables use,
// as [name, value] pairs in a fixed order: hex, "r, g, b", "r g b",
// "h s% l%", "h, s%, l%", and h, s%, l% on their own.
export function formats(t, prefix = '--oss-') {
  const out = [];
  for (const [key, name] of NAMES) {
    const hex = t[key];
    const [r, g, b] = parseHex(hex);
    const [h, s, l] = hsl(hex);
    const p = prefix + name;
    out.push([p, hex], [`${p}-rgb`, `${r}, ${g}, ${b}`], [`${p}-rgb-sp`, `${r} ${g} ${b}`],
      [`${p}-hsl`, `${h} ${s}% ${l}%`], [`${p}-hsl-c`, `${h}, ${s}%, ${l}%`],
      [`${p}-h`, `${h}`], [`${p}-s`, `${s}%`], [`${p}-l`, `${l}%`]);
  }
  return out;
}

// The workspace's /.oss-brand/tokens.css, exactly as stack/launcher/branding.cgi
// writes it (a test compares the two). The --oss-* set follows the person's
// Appearance (data-oss-appearance on <html>), and the device's
// light or dark setting without it, with the same selectors as tokens.css;
// --oss-light-* and --oss-dark-* are both always there, for apps that switch
// with a class of their own (Twenty, Plane).
//   a2: Accent 2's token set ({light, dark}, tokens() of its colour) or null.
export function brandCss(t, font = 'system', radius = 'rounded', a2 = null) {
  const r = RADII[radius];
  const decl = (pairs) => pairs.map(([k, v]) => `${k}:${v}`).join(';');
  const base = [['--oss-font', FONTS[font]], ['--oss-radius-sm', r.sm], ['--oss-radius', r.md],
    ['--oss-radius-lg', r.lg], ['--oss-radius-xl', r.xl],
    ...formats(t.light), ...formats(t.light, '--oss-light-'), ...formats(t.dark, '--oss-dark-')];
  return '/* The company\'s brand, set in People > Branding. */\n'
    + `:root{${decl(base)}}\n`
    + darkSet(decl(formats(t.dark)))
    + invoicesDark(t)
    + (a2 ? accent2Css(a2, decl) : '');
}

// The dark set of --oss-*: when the device is dark unless the person chose
// Light, and whenever they chose Dark, as in tokens.css.
const darkSet = (d) => `@media (prefers-color-scheme: dark){:root:not([data-oss-appearance="light"]){${d}}}\n`
  + `:root[data-oss-appearance="dark"]{${d}}\n`;

// Accent 2 (optional): --oss-accent2-*, -light-* and -dark-*,
// the same tokens and guarantees as the brand colour. Only written when it's
// set, together with the rules that use it.
//   Chat (Mattermost; its theme sits on <html>, so set on its <body>): the
//   sidebar in Accent 2's light-mode set, which always carries white text;
//   the selected channel's marker, unread text and mention badges follow.
export const ACCENT2_CHAT = 'body.app__body{'
  + '--sidebar-bg:var(--oss-accent2-light-primary)!important;--sidebar-bg-rgb:var(--oss-accent2-light-primary-rgb)!important;'
  + '--sidebar-header-bg:var(--oss-accent2-light-primary-hover)!important;--sidebar-header-bg-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;'
  + '--sidebar-teambar-bg:var(--oss-accent2-light-primary-hover)!important;--sidebar-teambar-bg-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;'
  + '--sidebar-team-background:var(--oss-accent2-light-primary-hover)!important;--sidebar-team-background-rgb:var(--oss-accent2-light-primary-hover-rgb)!important;'
  + '--sidebar-text-hover-bg:color-mix(in srgb,var(--oss-accent2-light-primary) 88%,var(--oss-accent2-light-on-primary))!important;--sidebar-text-hover-bg-rgb:var(--oss-accent2-light-primary-rgb)!important;'
  + '--sidebar-text:var(--oss-accent2-light-on-primary)!important;--sidebar-text-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + ['08', '16', '30', '40', '50', '60', '72', '80'].map((n) => `--sidebar-text-${n}:rgba(var(--oss-accent2-light-on-primary-rgb),0.${n})!important;`).join('')
  + '--sidebar-header-text-color:var(--oss-accent2-light-on-primary)!important;--sidebar-header-text-color-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + '--sidebar-header-text-color-80:rgba(var(--oss-accent2-light-on-primary-rgb),0.80)!important;'
  + '--sidebar-text-active-color:var(--oss-accent2-light-on-primary)!important;--sidebar-text-active-color-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + '--sidebar-text-active-border:var(--oss-accent2-light-on-primary)!important;--sidebar-text-active-border-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + '--sidebar-unread-text:var(--oss-accent2-light-on-primary)!important;--sidebar-unread-text-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + '--mention-bg:var(--oss-accent2-light-on-primary)!important;--mention-bg-rgb:var(--oss-accent2-light-on-primary-rgb)!important;'
  + '--mention-color:var(--oss-accent2-light-primary)!important;--mention-color-rgb:var(--oss-accent2-light-primary-rgb)!important}\n';
function accent2Css(a2, decl) {
  return `:root{${decl([...formats(a2.light, '--oss-accent2-'), ...formats(a2.light, '--oss-accent2-light-'), ...formats(a2.dark, '--oss-accent2-dark-')])}}\n`
    + darkSet(decl(formats(a2.dark, '--oss-accent2-')))
    + ACCENT2_CHAT;
}

// Invoices (Invoice Ninja): each person's accent colour is the light link
// colour (set by n8n), one value it writes inline as rgb(r, g, b). In its
// own dark mode (color-scheme: dark on <body>; its top bar marks the app)
// that value becomes the dark set: text the dark link colour, backgrounds
// the dark primary with its text, borders the dark focus colour. Built from
// the saved colours, so it matches exactly what n8n wrote.
function invoicesDark(t) {
  const [r, g, b] = parseHex(t.light.link);
  const v = `rgb(${r}, ${g}, ${b})`;
  const scope = 'body[style*="color-scheme: dark"]:has([data-cy="topNavbar"])';
  return `${scope} :is([style^="color: ${v}"], [style*="; color: ${v}"]){color:var(--oss-dark-link)!important}\n`
    + `${scope} [style*="border-color: ${v}"]{border-color:var(--oss-dark-focus)!important}\n`
    + `${scope} [style*="background-color: ${v}"]{background-color:var(--oss-dark-primary)!important;color:var(--oss-dark-on-primary)!important}\n`;
}
