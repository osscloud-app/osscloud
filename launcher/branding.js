// Branding tab on the People page (workspace admins): logo,
// icon, brand colour, font and corners, the app rail everyone starts with
// and the brand voice for social posts, with a live preview in light and
// dark and the readability of each pairing. Saves through /branding
// (stack/launcher/branding.cgi), which writes /.oss-brand/. Also switches
// between the page's tabs (People, Branding, Sales).
import { tokens, contrast, cssVars, normalize, isHex, FONTS, RADII, DEFAULT_COLOR, PAGES } from '/brand.js';

const $ = (id) => document.getElementById(id);
const MAX_FILE = 256 * 1024;
const TYPES = ['image/png', 'image/webp', 'image/svg+xml'];
const FONT_LABELS = { system: 'System', humanist: 'Humanist', geometric: 'Geometric', rounded: 'Rounded', neutral: 'Neutral', serif: 'Serif' };
const RADIUS_LABELS = { square: 'Square', rounded: 'Rounded', soft: 'Soft' };

// The form's state. logo/icon: undefined = keep the saved one, null = remove,
// {type, data, url} = a new file.
const form = { color: DEFAULT_COLOR, accent2: null, font: 'system', radius: 'rounded', logo: undefined, icon: undefined };
let saved = null; // brand.json as saved, or null
let busy = false;

// --- tabs -----------------------------------------------------------------------
const tabs = [...document.querySelectorAll('.pagetabs [role="tab"]')];
const TAB_HASH = { 'tab-brand': '#branding', 'tab-sales': '#sales' };
function selectTab(tab, focus = false) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (focus) tab.focus();
  history.replaceState(null, '', TAB_HASH[tab.id] || location.pathname + location.search);
  // Inside the launcher, its address names the tab too (#people/people.html#branding),
  // so a reload of the launcher or the hub comes back to it.
  if (window.parent !== window) window.parent.postMessage({ type: 'oss:where', path: location.pathname + location.hash }, location.origin);
}
tabs.forEach((t, i) => {
  t.addEventListener('click', () => selectTab(t));
  t.addEventListener('keydown', (e) => {
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    selectTab(tabs[(next + tabs.length) % tabs.length], true);
  });
});
const startTab = tabs.find((t) => TAB_HASH[t.id] === location.hash);
if (startTab) selectTab(startTab);

// --- loading --------------------------------------------------------------------
async function api(body) {
  const res = await fetch('/branding', {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.type === 'opaqueredirect' || res.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
  let data;
  // 502-504: the workspace is restarting (an update) and didn't come back in time.
  if ([502, 503, 504].includes(res.status)) throw new Error('The workspace is restarting. Wait a moment, then try again.');
  try { data = await res.json(); } catch { throw new Error(`Unexpected answer (${res.status}).`); }
  if (!data.ok) throw new Error(data.message || 'Something went wrong.');
  return data;
}

const file = (name) => (saved?.[name] ? `/.oss-brand/${saved[name]}?v=${encodeURIComponent(saved.version || '')}` : '');

// What n8n reported when the brand was last put into the apps' own settings
// (sign-in pages, Chat, Invoices, Help desk, Booking, Sign, Status page).
const STATUS = { applied: ['Done', 'ok'], skipped: ['Not needed', 'mute'], error: ['Failed', 'bad'] };
function showApplied(a) {
  const box = $('bApplied');
  box.hidden = !a;
  if (!a) return;
  $('bAppliedWhen').textContent = a.error
    ? a.error
    : `Last done ${a.at ? new Date(a.at).toLocaleString() : ''}. The rest of each app's look comes from the stylesheet and needs nothing here.`;
  $('bAppliedList').replaceChildren(...(a.apps || []).map((x) => {
    const li = document.createElement('li');
    const [label, cls] = STATUS[x.status] || [x.status, 'mute'];
    const name = document.createElement('span');
    name.textContent = x.label || x.app;
    const st = document.createElement('span');
    st.className = `st st-${cls === 'ok' ? 'active' : cls === 'bad' ? 'error' : 'off'}`;
    st.textContent = label;
    li.append(name, st);
    if (x.note) {
      const n = document.createElement('small');
      n.textContent = x.note;
      li.append(n);
    }
    return li;
  }));
}

function fromSaved(b) {
  saved = b;
  railFromSaved(b);
  Object.assign(form, {
    color: b?.color || DEFAULT_COLOR, accent2: b?.accent2 || null, font: b?.font || 'system', radius: b?.radius || 'rounded',
    logo: undefined, icon: undefined,
  });
  $('bLogo').value = ''; $('bIcon').value = '';
  $('bSaved').textContent = b?.updatedAt ? `Saved by ${b.updatedBy || 'an admin'}, ${new Date(b.updatedAt).toLocaleString()}` : 'The default look';
  draw();
}

async function load() {
  try {
    const d = await api();
    if (!d.canEdit) {
      for (const n of $('brandForm').elements) n.disabled = true;
      notice('Only workspace admins can change the branding.');
    }
    if (!d.canEdit) $('bRail').disabled = true;
    $('bVoice').hidden = !d.canEdit;
    if (d.canEdit) voiceFromSaved(d.voice);
    await loadRailApps();
    fromSaved(d.brand);
    showApplied(d.applied);
  } catch (err) {
    notice(err.message, true);
  }
}

function notice(text, bad = false) {
  const n = $('bNotice');
  n.textContent = text;
  n.classList.toggle('bad', bad);
  n.hidden = !text;
}

// --- the form -------------------------------------------------------------------
function choices(box, name, labels, values) {
  box.replaceChildren(...Object.keys(values).map((k) => {
    const l = document.createElement('label');
    l.className = 'choice';
    const i = document.createElement('input');
    Object.assign(i, { type: 'radio', name, value: k });
    i.addEventListener('change', () => { form[name] = k; draw(); });
    const span = document.createElement('span');
    span.textContent = labels[k];
    if (name === 'font') span.style.fontFamily = values[k];
    if (name === 'radius') span.style.setProperty('--r', values[k].md);
    l.append(i, span);
    return l;
  }));
}
choices($('bFonts'), 'font', FONT_LABELS, FONTS);
choices($('bRadii'), 'radius', RADIUS_LABELS, RADII);

$('bColor').addEventListener('input', (e) => { form.color = e.target.value; draw(); });
$('bHex').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  if (isHex(v) && /^#?[0-9a-f]{6}$/i.test(v)) { form.color = normalize(v); draw({ keepHex: true }); }
});
$('bHex').addEventListener('blur', () => draw());
// Accent 2: optional; the colour last picked comes back if it's switched off and on.
let lastA2 = '#1e3a8a';
$('bA2On').addEventListener('change', (e) => { form.accent2 = e.target.checked ? (form.accent2 || lastA2) : null; draw(); });
$('bA2Color').addEventListener('input', (e) => { form.accent2 = lastA2 = e.target.value; draw(); });
$('bA2Hex').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  if (isHex(v) && /^#?[0-9a-f]{6}$/i.test(v)) { form.accent2 = lastA2 = normalize(v); draw({ keepA2Hex: true }); }
});
$('bA2Hex').addEventListener('blur', () => draw());

function pick(name) {
  const input = $(name === 'logo' ? 'bLogo' : 'bIcon');
  input.addEventListener('change', () => {
    const f = input.files[0];
    if (!f) return;
    if (!TYPES.includes(f.type)) { error(`The ${name} must be a PNG, WebP or SVG image.`); input.value = ''; return; }
    if (f.size > MAX_FILE) { error(`The ${name} is too big. It can be up to 256 KB.`); input.value = ''; return; }
    error('');
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      form[name] = { type: f.type, data: url.slice(url.indexOf(',') + 1), url };
      draw();
    };
    r.readAsDataURL(f);
  });
  $(name === 'logo' ? 'bLogoRm' : 'bIconRm').addEventListener('click', () => {
    form[name] = null;
    input.value = '';
    draw();
  });
}
pick('logo');
pick('icon');

function imageUrl(name) {
  if (form[name] === null) return '';
  if (form[name]) return form[name].url;
  return file(name);
}

function showImage(name) {
  const cap = name === 'logo' ? 'Logo' : 'Icon';
  const url = imageUrl(name);
  const img = $(`b${cap}Img`);
  img.hidden = !url;
  if (url) img.src = url; else img.removeAttribute('src');
  $(`b${cap}None`).hidden = Boolean(url);
  $(`b${cap}Rm`).hidden = !url;
}

// --- preview --------------------------------------------------------------------
function preview(box, mode, t, a2) {
  for (const [k, v] of Object.entries(cssVars(t[mode]))) box.style.setProperty(k, v);
  box.style.setProperty('--oss-font', FONTS[form.font]);
  const r = RADII[form.radius];
  box.style.setProperty('--pv-r', r.md);
  box.style.setProperty('--pv-r-lg', r.lg);
  box.style.setProperty('--pv-r-xl', r.xl);
  const logo = imageUrl('logo') || imageUrl('icon');
  box.replaceChildren();
  const head = document.createElement('div');
  head.className = 'pv-head';
  if (logo) {
    const img = document.createElement('img');
    img.src = logo; img.alt = '';
    head.append(img);
  } else {
    const b = document.createElement('strong');
    b.textContent = 'Your company';
    head.append(b);
  }
  const m = document.createElement('span');
  m.className = 'pv-mode';
  m.textContent = mode === 'light' ? 'Light' : 'Dark';
  head.append(m);
  const p = document.createElement('p');
  p.append('Body text with ');
  const a = document.createElement('span');
  a.className = 'pv-link';
  a.textContent = 'a link';
  p.append(a, '.');
  const row = document.createElement('div');
  row.className = 'pv-row';
  for (const [cls, text] of [['pv-btn', 'Save'], ['pv-btn2', 'Cancel'], ['pv-chip', 'Selected']]) {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    row.append(s);
  }
  const input = document.createElement('span');
  input.className = 'pv-input';
  input.textContent = 'A field with keyboard focus';
  box.append(head, p, row, input);
  if (a2) {
    // Accent 2 as Chat's sidebar shows it: its light-mode set in both modes.
    for (const [k, v] of Object.entries(cssVars(a2.light, '--oss-a2-'))) box.style.setProperty(k, v);
    const side = document.createElement('div');
    side.className = 'pv-side';
    side.append('# general');
    const n = document.createElement('span');
    n.textContent = 'Chat sidebar (Accent 2)';
    side.append(n);
    box.append(side);
  }
}

const fmt = (n) => `${(Math.floor(n * 10) / 10).toFixed(1)}:1`;
// The same guarantees tokens() makes, on the pages apps use (PAGES).
const onPages = (c, mode) => Math.min(...PAGES[mode].map((p) => contrast(c, p)));
function checks(t, a2) {
  const items = [];
  for (const mode of ['light', 'dark']) {
    const x = t[mode], name = mode === 'light' ? 'Light' : 'Dark';
    items.push([`${name}: button text ${fmt(contrast(x.onPrimary, x.primary))}`, contrast(x.onPrimary, x.primary) >= 4.5]);
    items.push([`${name}: brand colour as text ${fmt(onPages(x.primary, mode))}`, onPages(x.primary, mode) >= 4.5]);
    items.push([`${name}: links ${fmt(onPages(x.link, mode))}`, onPages(x.link, mode) >= 4.5]);
    items.push([`${name}: focus ring ${fmt(onPages(x.focus, mode))}`, onPages(x.focus, mode) >= 3]);
  }
  if (a2) {
    const x = a2.light;
    items.push([`Accent 2: sidebar text ${fmt(contrast(x.onPrimary, x.primary))}`, contrast(x.onPrimary, x.primary) >= 4.5]);
  }
  const shifts = [];
  if (t.light.primary !== t.color) shifts.push(`buttons use ${t.light.primary} in light mode`);
  if (t.dark.primary !== t.color) shifts.push(`buttons use ${t.dark.primary} in dark mode`);
  if (t.light.link !== t.color) shifts.push(`links use ${t.light.link} in light mode`);
  if (t.dark.link !== t.color) shifts.push(`links use ${t.dark.link} in dark mode`);
  if (a2 && a2.light.primary !== a2.color) shifts.push(`Accent 2 uses ${a2.light.primary}`);
  $('bChecks').replaceChildren(...items.map(([text, ok]) => {
    const li = document.createElement('li');
    li.className = ok ? 'ok' : 'bad';
    li.textContent = `${ok ? '✓' : '✗'} ${text}`;
    return li;
  }), ...(shifts.length ? [Object.assign(document.createElement('li'), {
    className: 'note', textContent: `So text stays readable, ${shifts.join(', ')}.`,
  })] : []));
}

function draw({ keepHex = false, keepA2Hex = false } = {}) {
  $('bColor').value = form.color;
  if (!keepHex) $('bHex').value = form.color;
  $('bA2On').checked = !!form.accent2;
  $('bA2Row').hidden = !form.accent2;
  if (form.accent2) {
    $('bA2Color').value = form.accent2;
    if (!keepA2Hex) $('bA2Hex').value = form.accent2;
  }
  for (const n of document.querySelectorAll('#bFonts input')) n.checked = n.value === form.font;
  for (const n of document.querySelectorAll('#bRadii input')) n.checked = n.value === form.radius;
  showImage('logo');
  showImage('icon');
  const t = tokens(form.color);
  const a2 = form.accent2 ? tokens(form.accent2) : null;
  preview($('pvLight'), 'light', t, a2);
  preview($('pvDark'), 'dark', t, a2);
  checks(t, a2);
}

// --- saving ---------------------------------------------------------------------
function error(text) {
  $('bErr').textContent = text;
  $('bErr').hidden = !text;
}

function applied() {
  // This page, and the launcher around it, use the new brand at once.
  const css = $('brand-css');
  if (css) css.href = `/.oss-brand/tokens.css?v=${Date.now()}`;
  if (window.parent !== window) window.parent.postMessage({ type: 'oss:brand' }, location.origin);
}

$('brandForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  busy = true;
  $('bSave').disabled = true;
  error('');
  const t = tokens(form.color);
  const body = { action: 'save', color: t.color, tokens: { light: t.light, dark: t.dark }, font: form.font, radius: form.radius };
  if (form.accent2) {
    const a2 = tokens(form.accent2);
    Object.assign(body, { accent2: a2.color, accent2Tokens: { light: a2.light, dark: a2.dark } });
  } else body.accent2 = null;
  for (const name of ['logo', 'icon']) {
    if (form[name] === null) body[name] = null;
    else if (form[name]) body[name] = { type: form[name].type, data: form[name].data };
  }
  notice('Saving, and updating each app\'s own settings. This can take up to a minute.');
  try {
    const d = await api(body);
    fromSaved(d.brand);
    showApplied(d.applied);
    const failed = d.applied && (d.applied.error || (d.applied.apps || []).some((x) => x.status === 'error'));
    notice(failed ? 'Saved. Some apps couldn\'t take it in their own settings: see below.' : 'Saved. The launcher, these pages and the apps use it now.', failed);
    applied();
  } catch (err) {
    error(err.message);
  } finally {
    busy = false;
    $('bSave').disabled = false;
  }
});

$('bReset').addEventListener('click', async () => {
  if (busy || !window.confirm('Go back to the default look? The logo, icon and colour are removed.')) return;
  busy = true;
  try {
    notice('Going back to the default look, in each app too…');
    const d = await api({ action: 'reset' });
    fromSaved(d.brand);
    showApplied(d.applied);
    notice('Back to the default look.');
    applied();
  } catch (err) {
    error(err.message);
  } finally {
    busy = false;
  }
});

// --- the app rail everyone starts with ------------------------------------------------
// Saved into brand.json's rail by /branding (action "rail"); see rail.js.
let railApps = [];
let railDraft = null;
showRailIcons(readRailCache().icons);
window.addEventListener('storage', (e) => { if (e.key === RAIL_CACHE) showRailIcons(readRailCache().icons); });

async function loadRailApps() {
  try {
    const get = (u) => fetch(u, { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.json());
    const [cfg, cat] = await Promise.all([get('/config.json'), get('/apps.json')]);
    const on = new Set(cfg.profiles || []);
    railApps = (cat.apps || []).filter((a) => on.has(a.profile));
  } catch { railApps = []; }
}
function railGlyph(a) {
  const g = document.createElement('span');
  g.className = 'glyph';
  g.style.setProperty('--app', /^#[0-9a-fA-F]{3,8}$/.test(a.color || '') ? a.color : '#64748b');
  g.setAttribute('aria-hidden', 'true');
  const paths = typeof APP_ICONS === 'object' ? APP_ICONS[a.icon || a.id] : '';
  if (paths) g.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  else g.textContent = a.glyph || '';
  return g;
}
function drawRail() {
  const m = mergeRail(railApps, null, railDraft);
  railEditor($('bRailEd'), {
    apps: m.all, hidden: m.hidden.map((a) => a.id), icons: m.icons, accent2: !!saved?.accent2, glyph: railGlyph,
    onChange: (v) => { railDraft = v; railDirty(true); },
    resetLabel: 'Back to the standard order and colours',
    onReset: () => { railDraft = null; drawRail(); railDirty(true); },
  });
}
function railDirty(on) {
  $('bRailSave').disabled = !on || $('bRail').disabled;
  if (on) $('bRailSaved').textContent = 'Not saved yet';
}
function railFromSaved(b) {
  railDraft = b?.rail || null;
  drawRail();
  railDirty(false);
  $('bRailSaved').textContent = b?.rail ? 'Saved' : 'The standard order and colours';
}
$('bRailSave').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  $('bRailSave').disabled = true;
  $('bRailErr').hidden = true;
  try {
    const d = await api({ action: 'rail', rail: railDraft });
    saved = d.brand;
    railFromSaved(d.brand);
    $('bRailSaved').textContent = 'Saved. People see it the next time the launcher loads.';
    applied();
  } catch (err) {
    $('bRailErr').textContent = err.message;
    $('bRailErr').hidden = false;
    railDirty(true);
  } finally {
    busy = false;
  }
});

// --- the brand voice for social posts ---------------------------------------------
// Saved into voice.json by /branding (action "voice"); admins only.
const linesOf = (id) => $(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
const EXAMPLES = ['vEx1', 'vEx2', 'vEx3'];

function voiceFromSaved(v) {
  $('vAbout').value = v?.about || '';
  $('vAudience').value = v?.audience || '';
  $('vTone').value = (v?.tone || []).join(', ');
  $('vUse').value = (v?.use || []).join('\n');
  $('vAvoid').value = (v?.avoid || []).join('\n');
  $('vTags').value = (v?.hashtags || []).join(' ');
  $('vCtaText').value = v?.cta?.text || '';
  $('vCtaUrl').value = v?.cta?.url || '';
  EXAMPLES.forEach((id, i) => { $(id).value = v?.examples?.[i] || ''; });
  $('vSaved').textContent = v?.updatedAt ? `Saved by ${v.updatedBy || 'an admin'}, ${new Date(v.updatedAt).toLocaleString()}` : 'Not set yet';
}

// The form -> what /branding takes, or a message saying what to fix.
function voiceBody() {
  const tone = $('vTone').value.split(',').map((s) => s.trim()).filter(Boolean);
  const use = linesOf('vUse');
  const avoid = linesOf('vAvoid');
  const hashtags = $('vTags').value.split(/[\s,]+/).map((s) => s.trim()).filter((s) => s && s !== '#');
  const url = $('vCtaUrl').value.trim();
  if (tone.length > 6 || tone.some((t) => t.length > 40)) return 'Tone: up to 6 words or short phrases.';
  if (use.length > 20 || use.some((t) => t.length > 80)) return 'Words to use: up to 20 lines of 80 characters.';
  if (avoid.length > 20 || avoid.some((t) => t.length > 80)) return 'Words to avoid: up to 20 lines of 80 characters.';
  if (hashtags.length > 10 || hashtags.some((t) => t.length > 50)) return 'Hashtags: up to 10.';
  if (url && !/^https:\/\/\S+$/.test(url)) return 'The call to action\'s link must start with https://.';
  const examples = EXAMPLES.map((id) => $(id).value.trim()).filter(Boolean);
  return {
    about: $('vAbout').value.trim(), audience: $('vAudience').value.trim(), tone, use, avoid, hashtags,
    cta: $('vCtaText').value.trim() || url ? { text: $('vCtaText').value.trim(), url } : null, examples,
  };
}

$('voiceForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const voice = voiceBody();
  $('vErr').hidden = typeof voice !== 'string';
  if (typeof voice === 'string') { $('vErr').textContent = voice; return; }
  busy = true;
  $('vSave').disabled = true;
  try {
    const d = await api({ action: 'voice', voice });
    voiceFromSaved(d.voice);
    $('vSaved').textContent = 'Saved. New posts are written in this voice.';
  } catch (err) {
    $('vErr').textContent = err.message;
    $('vErr').hidden = false;
  } finally {
    busy = false;
    $('vSave').disabled = false;
  }
});

load();
