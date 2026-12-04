// Launcher: a left icon rail that's always visible, a home page (photo of the
// day, clocks, weather, calendar, quick actions, announcements) and an app view
// that shows each app inside the launcher (one iframe per app, kept loaded so
// switching back keeps its state).
//
// Everything is served same-origin by Caddy (see caddy/Caddyfile):
//   /me.json /config.json   identity (Authentik) and stack config
//   /apps.json /home.json   app catalogue; quick actions, announcements, defaults
//   /photos.json /unsplash/ photo of the day, refreshed monthly (stack/launcher/)
//   /weather/               Open-Meteo, proxied
// Each person's clocks, weather places and quick actions are kept in their
// browser (localStorage).
'use strict';

const POLL_MS = 60_000;
const HEALTH_TIMEOUT_MS = 8_000;
const SLOW_LOAD_MS = 20_000;
const WEATHER_MS = 15 * 60_000;
// Apps kept loaded in the background; past this the least recently used one is
// unloaded (and reloads next time). Phones get fewer.
const MAX_FRAMES = matchMedia('(max-width: 700px)').matches ? 3 : 8;
const MAX_PLACES = 3;
const MAX_ACTIONS = 6;
const STORE_KEY = 'launcher:v1';
const PREFS_KEY = 'launcher:prefs:v1';
const ADMIN_GROUPS = ['admins', 'authentik Admins'];
// Features apps may use inside their frame (Mattermost calls, copy buttons…).
const FRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen; camera; microphone; display-capture';

// The browser's own time zone and region: the default clock, and whether a
// city's country is worth showing.
const LOCAL_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
const LOCAL_REGION = (() => { try { return new Intl.Locale(navigator.language).maximize().region || ''; } catch { return ''; } })();
const localClock = () => ({ name: LOCAL_TZ.split('/').pop().replace(/_/g, ' '), region: '', tz: LOCAL_TZ });

// When home.json's defaults have no clocks or weather places: one clock in
// the browser's time zone, and no weather until the person picks a place.
const FALLBACK_HOME = {
  defaults: {
    clocks: [],
    weather: [],
    actions: [],
  },
  actions: [],
  announcements: [],
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const state = { cfg: null, me: null, catalogue: null, home: FALLBACK_HOME, news: null, tab: null, health: {}, offline: false, current: null };
// app start href -> { iframe, app, loaded, used, slowTimer, path,
//   bridged, landmarks, pendingFocus, focusFrom, focusRegion, focusTimer }
const frames = new Map();

// --- storage (best effort: private windows can throw) -----------------------
function load(key = STORE_KEY) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}
function save(patch, key = STORE_KEY) {
  try { localStorage.setItem(key, JSON.stringify({ ...load(key), ...patch })); } catch { /* ignore */ }
}

// Personal home settings: up to 3 clocks, 3 weather places, 6 quick actions,
// and whether a phone shows all 5 forecast days.
let prefs = { clocks: null, weather: null, actions: null, photoTheme: null, wxDaysOpen: false };
function initPrefs() {
  const p = load(PREFS_KEY);
  const d = state.home.defaults || FALLBACK_HOME.defaults;
  const places = (v, def) => (Array.isArray(v) && v.length ? v : structuredClone(def || [])).slice(0, MAX_PLACES);
  prefs = {
    clocks: places(p.clocks, d.clocks?.length ? d.clocks : [localClock()]),
    weather: places(p.weather, d.weather),
    actions: (Array.isArray(p.actions) ? p.actions : structuredClone(d.actions || [])).slice(0, MAX_ACTIONS),
    photoTheme: typeof p.photoTheme === 'string' ? p.photoTheme : null,
    wxDaysOpen: p.wxDaysOpen === true,
  };
}
const savePrefs = () => save(prefs, PREFS_KEY);

// --- data ---------------------------------------------------------------------
async function getJSON(url) {
  // redirect:'manual': an expired session (302 to the auth host) shows up as
  // an opaque redirect.
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
  if (res.type === 'opaqueredirect') throw Object.assign(new Error('session expired'), { auth: true });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

// --- the workspace's brand (People > Branding) -------------------
// Its colours, font and corners arrive as /.oss-brand/tokens.css (linked in
// the page, over tokens.css). Here: the icon, on the workspace button, as the
// tab icon and for the hub. Nothing set: brand.json is 404 and the defaults
// stay.
const brandFile = (f) => (f ? `/.oss-brand/${f}?v=${encodeURIComponent(state.brand?.version || '')}` : '');
async function loadBrand() {
  try { state.brand = await getJSON('/.oss-brand/brand.json'); } catch { state.brand = null; }
  const icon = brandFile(state.brand?.icon);
  document.querySelector('link[rel="icon"]')?.setAttribute('href', icon || '/icons/icon-192.png');
  document.querySelector('link[rel="icon"]')?.setAttribute('type', icon ? '' : 'image/png');
}
// People's Branding tab saved a new brand (same origin only): reload the
// stylesheet and the icon here too, and tell the hub.
window.addEventListener('message', async (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- same origin only, and it only triggers a reload of our own brand files
  if (e.origin !== location.origin || e.data?.type !== 'oss:brand') return;
  const css = $('brand-css');
  if (css) css.href = `/.oss-brand/tokens.css?v=${Date.now()}`;
  await loadBrand();
  applyRailIcons();
  render();
  renderWorkspace();
  tellHub();
});

// --- appearance ----------------------------------------------
// One choice per person, Auto, Light or Dark, kept by the workspace
// (/appearance, stack/launcher/appearance.cgi), which also sets the cookie
// oss_appearance on the workspace's domain. The launcher's pages follow it
// (appearance.js: data-oss-appearance on <html>), and so does every app:
// look.js (added by the front door) writes each app's own setting once per
// choice, and n8n sets the apps that keep it on their server. In the hub the
// hub shows it too and passes a choice made here to the person's other
// workspaces (oss:look / oss:look-set). The last change wins: someone who
// then changes one app's own setting keeps it until they choose here again.
// With Auto, this launcher also tells the workspace which the device shows
// now (device), when it loads and when it switches: Chat, Invoices and Email
// marketing keep one theme per account, so n8n sets them to it.
const LOOKS = ['auto', 'light', 'dark'];
const validLook = (l) => l && LOOKS.includes(l.mode) && Number.isSafeInteger(l.at) && l.at >= 0;
const darkDevice = matchMedia('(prefers-color-scheme: dark)');
const deviceScheme = () => (darkDevice.matches ? 'dark' : 'light');
state.look = { mode: window.ossAppearance?.fromCookie() || 'auto', at: 0, device: null };
let lookMessage = { text: '', err: false };

function renderLook() {
  for (const b of document.querySelectorAll('[data-look]')) b.setAttribute('aria-pressed', String(b.dataset.look === state.look.mode));
  const note = $('look-note');
  if (!note) return;
  note.textContent = lookMessage.text;
  note.classList.toggle('err', lookMessage.err);
}
// To one frame: the launcher's own pages directly, an app through look.js.
function sendLook(f) {
  const doc = ownDocument(f);
  if (doc) {
    try { doc.defaultView.ossAppearance?.show(state.look.mode); } catch { /* not loaded yet: it reads the cookie */ }
    return;
  }
  postFrame(f, { type: 'oss:look', mode: state.look.mode, at: state.look.at });
}
// chosen: the person chose it here (the hub then passes it on).
function showLook(l, { chosen = false } = {}) {
  if (!validLook(l)) return;
  const changed = l.mode !== state.look.mode || l.at !== state.look.at;
  state.look = { mode: l.mode, at: l.at, device: l.device === 'light' || l.device === 'dark' ? l.device : null };
  window.ossAppearance?.show(l.mode);
  renderLook();
  if (!changed && !chosen) return;
  for (const f of frames.values()) sendLook(f);
  postHub({ type: 'oss:look', mode: l.mode, at: l.at, chosen });
}
async function loadLook() {
  try {
    const res = await fetch('/appearance', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    if (!res.ok) return;
    const d = await res.json();
    if (d.ok) showLook(d);
    tellDevice();
  } catch { /* offline: the cookie's choice stays */ }
}
// With Auto: the device's light or dark, when the workspace doesn't have it.
async function tellDevice() {
  if (state.look.mode !== 'auto' || state.look.device === deviceScheme()) return;
  try {
    const res = await fetch('/appearance', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: deviceScheme() }),
    });
    const d = res.type === 'basic' ? await res.json() : null;
    if (d?.ok) showLook(d);
  } catch { /* told next time */ }
}
darkDevice.addEventListener('change', tellDevice);
async function setLook(mode, { chosen = true } = {}) {
  if (!LOOKS.includes(mode)) return;
  const fail = (text) => { lookMessage = { text, err: true }; renderLook(); };
  try {
    const res = await fetch('/appearance', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mode === 'auto' ? { mode, device: deviceScheme() } : { mode }),
    });
    if (res.type === 'opaqueredirect') return fail('Your session expired. Reload the page to sign in again.');
    const d = await res.json();
    if (!d.ok) return fail(d.message || "That couldn't be saved. Try again.");
    lookMessage = { text: '', err: false };
    showLook(d, { chosen });
  } catch { fail("That couldn't be saved. Check your connection and try again."); }
}
for (const b of document.querySelectorAll('[data-look]')) {
  b.addEventListener('click', () => { if (b.dataset.look !== state.look.mode || lookMessage.err) setLook(b.dataset.look); });
}
// look.js in an app's frame is ready for the choice.
window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked in frameFor
  if (e.data?.type !== 'oss:look-ready') return;
  const f = frameFor(e);
  if (f) sendLook(f);
});

async function loadAll() {
  const cached = load();
  try {
    const [cfg, me, catalogue, home] = await Promise.all([
      getJSON('/config.json'), getJSON('/me.json'), getJSON('/apps.json'),
      getJSON('/home.json').catch((e) => { if (e.auth) throw e; return cached.home || FALLBACK_HOME; }),
    ]);
    Object.assign(state, { cfg, me, catalogue, home, offline: false });
    save({ cfg, me, catalogue, home });
    // Notetaker: tell it, once per launcher start, whether
    // this person has it, so Booking meetings are recorded only for people
    // who do (People page). Fire and forget.
    if ((cfg.profiles || []).includes('notetaker')) fetch('/notetaker/ping', { credentials: 'same-origin', cache: 'no-store' }).catch(() => {});
  } catch (err) {
    if (err.auth && navigator.onLine) {
      // Session gone. Forget the cached identity, then let a
      // top-level navigation go back through forward-auth. Throttled so a
      // cached page can never put the browser in a reload loop.
      save({ me: null });
      let last = 0;
      try { last = Number(sessionStorage.getItem('launcher:reauth')) || 0; } catch { /* ignore */ }
      if (Date.now() - last > 30_000) {
        try { sessionStorage.setItem('launcher:reauth', String(Date.now())); } catch { /* ignore */ }
        location.replace('/');
        return false;
      }
      throw Object.assign(new Error('signed out'), { signedOut: true });
    }
    if (!cached.cfg) throw err;
    Object.assign(state, { cfg: cached.cfg, me: cached.me, catalogue: cached.catalogue, home: cached.home || FALLBACK_HOME, offline: true });
  }
  state.tab = cached.tab || null;
  initPrefs();
  return true;
}

// --- access rules -------------------------------------------------------------
const groups = () => (state.me?.groups || []).filter(Boolean);
const isAdmin = () => groups().some((g) => ADMIN_GROUPS.includes(g));

// The company block of config.json when it has one (everyone who can sign in
// here belongs to it); else the catalogue's companies this person may see.
function visibleCompanies() {
  const own = state.cfg?.company;
  if (own?.id) return [{ id: own.id, label: own.label || own.id, short: own.short || '' }];
  const email = (state.me?.email || '').toLowerCase();
  const domains = state.cfg?.emailDomains || {};
  return state.catalogue.companies.filter((c) => {
    if (isAdmin() || groups().includes(c.group)) return true;
    const d = (domains[c.id] || '').toLowerCase();
    return d !== '' && email.endsWith('@' + d);
  });
}

function appsFor(company) {
  if (!company) return [];
  const enabled = new Set(state.cfg.profiles || []);
  return state.catalogue.apps
    .filter((a) => enabled.has(a.profile))
    .filter((a) => !a.adminOnly || isAdmin())
    // Only apps whose Authentik group (app-<app> or app-<app>-admin) the
    // person is in, admins included.
    .filter((a) => !a.group || groups().some((g) => g === a.group || g === a.group + '-admin'))
    .map((a) => {
      const host = state.cfg.hosts[a.id] || '';
      // Twenty in single-workspace mode serves its one workspace at crm.<domain>.
      const url = a.id === 'crm' && state.cfg.company?.id && !state.cfg.crmMultiWorkspace ? 'https://{host}/' : a.url;
      // Apps on the company's own domain (sign.acme.example) open in the
      // frame too, with partitioned cookies (caddy/Caddyfile, "partitioned"),
      // except where opensInTab says they open in their own tab.
      return { ...a, href: url.replace('{host}', host).replace('{company}', encodeURIComponent(company.id)) };
    });
}

function currentCompany() {
  const companies = visibleCompanies();
  if (!companies.some((c) => c.id === state.tab)) state.tab = companies[0]?.id || null;
  return { companies, company: companies.find((c) => c.id === state.tab) || null };
}

// --- helpers ------------------------------------------------------------------
function el(tag, attrs = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') n.textContent = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) n.append(c);
  return n;
}

const healthOf = (app) => state.health[app.profile] || 'unknown';

// Ctrl/Cmd/Shift/middle click keep the browser's own behaviour (new tab or
// window); a plain click opens the app inside the launcher.
function plainClick(e) {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

function firstName() {
  const me = state.me || {};
  return (me.name || '').trim().split(/\s+/)[0] || me.username || '';
}

function initials() {
  const me = state.me || {};
  const words = (me.name || me.username || me.email || '?').trim().split(/[\s@._-]+/).filter(Boolean);
  return ((words[0]?.[0] || '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

function dayNumber(d = new Date()) {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

function relativeDay(iso) {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  const n = dayNumber() - dayNumber(d);
  if (n <= 0) return 'today';
  if (n === 1) return 'yesterday';
  if (n < 7) return `${n} days ago`;
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(d);
}

// --- app icons -----------------------------------------------------------------
// APP_ICONS comes from app-icons.js (loaded first); apps without one show
// their two-letter glyph.
function appGlyph(app, size = 20) {
  const paths = APP_ICONS[app.icon || app.id];
  return paths
    ? el('span', { class: 'glyph', style: `--app:${app.color}`, 'aria-hidden': 'true',
        html: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>` })
    : el('span', { class: 'glyph', style: `--app:${app.color}`, 'aria-hidden': 'true', text: app.glyph });
}

// --- the rail: order, hidden apps, icon style ------------------------------------
// The person's own settings (/rail, kept by the workspace and cached in this
// browser) over the workspace default (brand.json's rail); see rail.js.
const railCache = readRailCache();
state.railPerson = cleanRail(railCache.person);
let railSeen = Array.isArray(railCache.seen) ? new Set(railCache.seen) : null;
let railNote = '';

const railFor = (company) => mergeRail(appsFor(company), state.railPerson, state.brand?.rail);
function applyRailIcons() {
  const style = mergeRail([], state.railPerson, state.brand?.rail).icons;
  showRailIcons(style);
  writeRailCache({ icons: style });
}
async function loadRail() {
  try {
    const res = await fetch('/rail', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    if (!res.ok || !/json/.test(res.headers.get('content-type') || '')) return;
    const d = await res.json();
    if (!d.ok) return;
    state.railPerson = cleanRail(d);
    writeRailCache({ person: state.railPerson });
  } catch { /* offline: the cached settings stay */ }
}
// patch: some of {order, hidden, icons}; null goes back to the default.
// fromPanel: the change was made in Customize apps, which already shows it.
async function saveRail(patch, { fromPanel = false } = {}) {
  state.railPerson = patch ? cleanRail({ ...state.railPerson, ...patch }) : cleanRail(null);
  writeRailCache({ person: state.railPerson });
  applyRailIcons();
  render();
  if (!fromPanel && !$('rail-panel').hidden) drawRailPanel();
  try {
    const res = await fetch('/rail', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch ? state.railPerson : { action: 'reset' }),
    });
    if (res.type === 'opaqueredirect') throw new Error('Your session expired. Reload the page to sign in again.');
    const d = await res.json();
    if (!d.ok) throw new Error(d.message || '');
    railNote = '';
  } catch (err) {
    railNote = err.message.startsWith('Your session') ? err.message : 'Saved in this browser only. Your other devices keep the old layout.';
  }
  showRailNote();
}
// The full order with the apps in `ids` rearranged among their own slots;
// every other app keeps its place.
function withVisibleOrder(rail, ids) {
  const moved = ids.filter((id) => rail.all.some((a) => a.id === id));
  const slots = new Set(moved);
  return rail.all.map((a) => (slots.has(a.id) ? moved.shift() : a.id));
}
function moveApp(id, step) {
  const rail = railFor(currentCompany().company);
  const ids = rail.visible.map((a) => a.id);
  const i = ids.indexOf(id);
  const j = i + step;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  saveRail({ order: withVisibleOrder(rail, ids) });
}
function setHidden(id, hide) {
  const rail = railFor(currentCompany().company);
  const hidden = new Set(rail.hidden.map((a) => a.id));
  if (hide) hidden.add(id); else hidden.delete(id);
  saveRail({ hidden: rail.all.map((a) => a.id).filter((x) => hidden.has(x)) });
}
function markSeen(ids) {
  if (railSeen && ids.every((id) => railSeen.has(id))) return;
  railSeen = new Set([...(railSeen || []), ...ids]);
  writeRailCache({ seen: [...railSeen] });
}
// Apps that don't fit in the rail's height move to More apps, from the end;
// the open app keeps its slot.
let railOverflow = [];
function fitRail(list, rail) {
  railOverflow = [];
  const more = $('rail-more');
  more.hidden = !rail.hidden.length;
  if (list.scrollHeight <= list.clientHeight + 1) return;
  more.hidden = false;
  const lis = [...list.children];
  const cs = getComputedStyle(list);
  const gap = parseFloat(cs.rowGap) || 0;
  const room = list.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const fits = Math.max(1, Math.floor((room + gap) / (lis[0].offsetHeight + gap)));
  if (lis.length <= fits) return;
  const at = lis.findIndex((li) => li.dataset.id === state.current);
  const keep = new Set(lis.slice(0, at >= fits ? fits - 1 : fits));
  if (at >= fits) keep.add(lis[at]);
  for (const li of lis) {
    if (keep.has(li)) continue;
    const app = rail.all.find((a) => a.id === li.dataset.id);
    if (app && !li.classList.contains('temp')) railOverflow.push(app);
    li.remove();
  }
}
let fitFrame = 0;
window.addEventListener('resize', () => {
  cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => { if (state.catalogue) renderRail(...Object.values(currentCompany())); });
});

// Unread mentions (Chat) or open tickets (Help desk) on an app's icon.
function unreadOf(app) {
  const n = app.id === 'chat' ? chatUnread() : app.id === 'helpdesk' ? helpdeskOpen() : 0;
  return { n, what: app.id === 'helpdesk' ? (n === 1 ? 'open ticket' : 'open tickets') : 'unread mentions' };
}

// --- rendering: rail, menu, hero ------------------------------------------------
function renderRail(companies, company) {
  $('home').setAttribute('aria-current', state.current ? 'false' : 'page');

  const cbtn = $('company');
  cbtn.hidden = companies.length < 2 || !company;
  if (company) {
    cbtn.textContent = company.short || company.label;
    const next = companies[(companies.indexOf(company) + 1) % companies.length];
    cbtn.dataset.label = `${company.label}\nSwitch to ${next?.label || ''}`;
    cbtn.setAttribute('aria-label', `Company: ${company.label}. Switch to ${next?.label || ''}`);
  }

  const list = $('rail-apps');
  const rail = railFor(company);
  if (railSeen === null && rail.all.length) markSeen(rail.all.map((a) => a.id));
  // The list is rebuilt on every render (health checks, unread counts): keep
  // keyboard focus on the same app's link. Not mid-drag.
  if (!railDrag.active()) {
    const hadFocus = list.contains(document.activeElement) ? document.activeElement.dataset.app : '';
    list.replaceChildren();
    // Hidden apps that are open, or loaded in the background, follow at the end.
    const temp = rail.hidden.filter((a) => state.current === a.id || frames.has(a.href));
    [...rail.visible, ...temp].forEach((app, i) => {
      const isTemp = i >= rail.visible.length;
      const h = healthOf(app);
      const active = state.current === app.id;
      const background = !active && frames.has(app.href);
      const shortcut = !isTemp && i < 9 ? `  Alt+${i + 1}` : '';
      const { n: unread, what: unreadWhat } = unreadOf(app);
      const fresh = !!railSeen && !railSeen.has(app.id);
      list.append(el('li', { class: isTemp ? 'temp' : null, 'data-id': app.id }, el('a', {
        class: 'rail-app', href: app.href, 'data-app': app.id,
        'aria-current': active ? 'page' : 'false',
        'aria-label': `${app.name}, ${h}${background ? ', open in background' : ''}${unread ? `, ${unread} ${unreadWhat}` : ''}${isTemp ? ', hidden from the rail' : ''}${fresh ? ', new' : ''}`,
        'data-label': `${app.name}${shortcut}${h === 'down' ? '\nDown' : ''}${isTemp ? '\nHidden from the rail' : ''}${fresh ? '\nNew' : ''}`,
        onclick: (e) => { if (plainClick(e)) { e.preventDefault(); openApp(app.id); } },
        oncontextmenu: (e) => { e.preventDefault(); openAppMenu(app, e.currentTarget); },
      }, [
        appGlyph(app),
        el('span', { class: 'dot', 'data-state': h, 'aria-hidden': 'true' }),
        background ? el('span', { class: 'bg', 'aria-hidden': 'true' }) : null,
        unread ? el('span', { class: 'count', 'aria-hidden': 'true', text: unread > 99 ? '99+' : String(unread) })
          : fresh ? el('span', { class: 'new', 'aria-hidden': 'true' }) : null,
      ])));
    });
    fitRail(list, rail);
    if (hadFocus) [...list.querySelectorAll('a')].find((a) => a.dataset.app === hadFocus)?.focus();
  }
  renderMore(rail);
  renderNotifyItem();

  $('me-btn').textContent = initials();
  $('me-btn').setAttribute('aria-label', `Account: ${state.me?.name || state.me?.username || ''}`);
  $('me-name').textContent = state.me?.name || state.me?.username || '';
  $('me-email').textContent = state.me?.email || '';
  const auth = state.cfg?.hosts?.auth;
  $('account').hidden = !auth;
  if (auth) $('account').href = `https://${auth}/if/user/#/settings`;
  $('idadmin').hidden = !auth || !isAdmin();
  if (auth) $('idadmin').href = `https://${auth}/if/admin/`;
}

function renderTabs(companies) {
  const nav = $('tabs');
  nav.replaceChildren();
  nav.hidden = companies.length < 2;
  companies.forEach((c) => {
    const selected = c.id === state.tab;
    nav.append(el('button', {
      type: 'button', role: 'tab', id: `tab-${c.id}`,
      'aria-selected': String(selected), tabindex: selected ? '0' : '-1', text: c.label,
      onclick: () => setCompany(c.id),
      onkeydown: (e) => {
        const i = companies.findIndex((x) => x.id === state.tab);
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        const next = companies[(i + step + companies.length) % companies.length];
        setCompany(next.id);
        $(`tab-${next.id}`)?.focus();
      },
    }));
  });
}

function renderSummary(company) {
  const apps = appsFor(company);
  const down = apps.filter((a) => healthOf(a) === 'down').length;
  const unknown = apps.filter((a) => healthOf(a) === 'unknown').length;
  const name = company?.label ? `${company.label} · ` : '';
  let text, dot;
  if (state.offline) { text = 'Offline: showing last known apps'; dot = 'unknown'; }
  else if (!apps.length) { text = 'No apps yet'; dot = 'unknown'; }
  else if (down) { text = `${name}${down} app${down > 1 ? 's' : ''} down`; dot = 'down'; }
  else if (unknown === apps.length) { text = `${name}checking status…`; dot = 'unknown'; }
  else { text = `${name}all ${apps.length} apps up`; dot = 'up'; }
  $('status-summary').textContent = text;
  $('chip-dot').dataset.state = dot;
}

function renderGreeting() {
  const now = new Date();
  const h = now.getHours();
  const part = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const name = firstName();
  $('greeting').textContent = name ? `${part}, ${name}` : part;
  $('today').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(now);
}

function renderView(company) {
  const app = appsFor(company).find((a) => a.id === state.current);
  $('home-view').hidden = !!app;
  $('app-view').hidden = !app;
  document.title = app ? `${app.name} · Apps` : 'Apps';
  if (!app) return;
  $('app-name').textContent = app.name;
  $('app-sub').textContent = [app.product, company?.label].filter(Boolean).join(' · ');
  const f = frames.get(app.href);
  $('newtab').href = f ? frameUrl(f) : app.href;
}

function render() {
  const { companies, company } = currentCompany();
  renderGreeting();
  const notice = $('notice');
  notice.hidden = !!company;
  notice.textContent = company ? '' :
    'Your account is not assigned to a company yet. Ask an admin to add you to your company\u2019s group in Authentik.';
  renderRail(companies, company);
  renderTabs(companies);
  renderSummary(company);
  renderActions(company);
  renderNews(company);
  renderCalendarLink(company);
  renderView(company);
  renderSkip();
}

// --- photo of the day ------------------------------------------------------------
// /photos.json holds one monthly set per theme; each person picks a theme and
// sees its photo of the day (the same for everyone on that theme).
// A person can also type their own theme (/photos/custom): the server allows
// one new one per person per day and keeps it across devices.
let photoData = null;
const cleanPhotos = (list) => (Array.isArray(list) ? list : [])
  .filter((p) => typeof p?.src === 'string' && p.src.startsWith('/unsplash/'));
async function loadPhoto() {
  let data;
  try { data = await getJSON('/photos.json'); } catch { return; }
  let themes = Array.isArray(data?.themes)
    ? data.themes.map((t) => ({ id: String(t.id), label: String(t.label || t.id), photos: cleanPhotos(t.photos) }))
    : [];
  if (!themes.length && Array.isArray(data?.photos)) themes = [{ id: 'photos', label: 'Photos', photos: cleanPhotos(data.photos) }];
  photoData = { themes: themes.filter((t) => t.photos.length), own: null, canChange: true };
  if (photoData.themes.length) {
    try { setOwn(await getJSON('/photos/custom')); } catch { /* own themes unavailable */ }
  }
  showPhoto();
}
function setOwn(d) {
  if (!d?.ok) return;
  const photos = cleanPhotos(d.photos);
  photoData.own = d.query && photos.length ? { id: 'own', label: String(d.label || d.query), photos, own: true } : null;
  photoData.canChange = d.canChange !== false;
}
const allThemes = () => (photoData ? [...photoData.themes, ...(photoData.own ? [photoData.own] : [])] : []);
const photoOfDay = (t) => t.photos[dayNumber() % t.photos.length];
const thumb = (src) => src.replace(/([?&])w=\d+/, '$1w=480').replace(/([?&])q=\d+/, '$1q=70');
function currentTheme() {
  const all = allThemes();
  return all.find((t) => t.id === prefs.photoTheme) || all[0] || null;
}
function showPhoto() {
  const t = currentTheme();
  $('theme-btn').hidden = !allThemes().length;
  if (!t) return;
  $('theme-name').textContent = t.own ? `Yours: ${t.label}` : t.label;
  $('theme-btn').setAttribute('aria-label', `Photo theme: ${t.label}`);
  const p = photoOfDay(t);
  const img = $('photo');
  if (img.getAttribute('src') !== p.src) {
    // Put the outgoing photo underneath, so the change fades photo to photo
    // instead of through the default illustration.
    const old = img.getAttribute('src');
    if (old && img.classList.contains('on')) {
      document.documentElement.style.setProperty('--photo', `url("${old}")`);
      document.documentElement.style.setProperty('--photo-pos', 'center');
    }
    img.classList.remove('on');
    img.onload = () => img.classList.add('on');
    img.src = p.src;
  }
  // Remembered so the next visit can show it before anything loads (boot.js).
  save({ src: p.src, color: p.color || '' }, 'launcher:lastPhoto');
  if (p.color) document.querySelector('.backdrop').style.backgroundColor = p.color;
  const credit = $('credit');
  credit.replaceChildren(
    'Photo by ',
    el('a', { href: p.authorUrl, target: '_blank', rel: 'noopener', text: p.author || 'Unknown' }),
    ' on ',
    el('a', { href: p.photoUrl, target: '_blank', rel: 'noopener', text: 'Unsplash' }),
  );
  credit.hidden = false;
}

function closeThemes() {
  if ($('theme-pop').hidden) return;
  $('theme-pop').hidden = true;
  $('theme-btn').setAttribute('aria-expanded', 'false');
}
function drawThemes() {
  const grid = $('theme-grid');
  grid.replaceChildren();
  const cur = currentTheme();
  const own = photoData?.own;
  const canChange = photoData?.canChange !== false;
  $('own-form').hidden = !canChange;
  const note = $('own-note');
  note.classList.remove('err');
  note.textContent = canChange
    ? 'You can choose your own theme once a day.'
    : `Your own theme today is "${own?.label || ''}". You can pick a new one tomorrow.`;
  for (const t of allThemes()) {
    const p = photoOfDay(t);
    grid.append(el('button', {
      type: 'button', class: 'theme-card', 'aria-pressed': String(t.id === cur?.id),
      style: p.color ? `background:${p.color}` : null,
      onclick: () => {
        prefs.photoTheme = t.id;
        savePrefs();
        showPhoto();
        drawThemes();
        grid.querySelector('[aria-pressed="true"]')?.focus();
      },
    }, [
      el('img', { src: thumb(p.src), alt: '', loading: 'lazy' }),
      el('span', { text: t.own ? `Yours: ${t.label}` : t.label }),
    ]));
  }
}
$('own-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('own-q');
  const note = $('own-note');
  const q = input.value.trim().replace(/\s+/g, ' ');
  const bad = (msg) => { note.textContent = msg; note.classList.add('err'); input.focus(); };
  if (q.length < 2 || q.length > 40) return bad('Use 2 to 40 characters.');
  if (!/^[A-Za-z0-9 -]+$/.test(q)) return bad('Use letters, numbers and spaces only.');
  note.classList.remove('err');
  note.textContent = 'Finding photos…';
  let d;
  try { d = await getJSON(`/photos/custom?${new URLSearchParams({ q })}`); } catch { return bad('Photo search isn\'t available right now. Try again later.'); }
  if (!d?.ok) return bad(d?.message || 'That didn\'t work. Try other words.');
  setOwn(d);
  if (photoData.own) prefs.photoTheme = 'own';
  savePrefs();
  input.value = '';
  showPhoto();
  drawThemes();
});
$('own-q').addEventListener('input', () => {
  const note = $('own-note');
  if (note.classList.contains('err')) { note.classList.remove('err'); note.textContent = 'You can choose your own theme once a day.'; }
});

// "Show photo": fade the tiles away to see the whole photo.
function setPeek(on) {
  document.body.classList.toggle('peek', on);
  $('peek').setAttribute('aria-pressed', String(on));
  $('peek-label').textContent = on ? 'Show tiles' : 'Show photo';
}
const peeking = () => document.body.classList.contains('peek');
$('peek').addEventListener('click', () => { closeThemes(); setPeek(!peeking()); });
// While peeking the tiles ignore the pointer, so a click lands on the page:
// treat it as "bring the tiles back".
$('home-view').addEventListener('click', (e) => {
  if (peeking() && !e.target.closest('.photo-row') && !e.target.closest('.theme-pop')) setPeek(false);
});
$('theme-btn').addEventListener('click', () => {
  const open = $('theme-pop').hidden;
  closeEditor();
  closeMenu();
  if (!open) { closeThemes(); return; }
  drawThemes();
  $('theme-pop').hidden = false;
  $('theme-btn').setAttribute('aria-expanded', 'true');
  $('theme-grid').querySelector('[aria-pressed="true"]')?.focus();
});

// --- clocks -----------------------------------------------------------------------
function timeParts(tz, now) {
  const p = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).formatToParts(now);
  const hm = p.filter((x) => ['hour', 'literal', 'minute'].includes(x.type)).map((x) => x.value).join('').trim();
  const ap = (p.find((x) => x.type === 'dayPeriod')?.value || '').replace(/\./g, '').toUpperCase();
  return [hm, ap];
}
function offsetMinutes(tz, now) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(now).find((x) => x.type === 'timeZoneName')?.value || '';
  const m = /GMT([+-])(\d{1,2}):?(\d{2})?/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
}
function diffLabel(tz, now) {
  const h = (offsetMinutes(tz, now) - offsetMinutes(prefs.clocks[0].tz, now)) / 60;
  return h === 0 ? 'same time' : `${h > 0 ? '+' : ''}${h}h`;
}
function renderClocks(now = new Date()) {
  if (!prefs.clocks?.length) return;
  const [main, ...rest] = prefs.clocks;
  const [hm, ap] = timeParts(main.tz, now);
  $('time').innerHTML = `${esc(hm)}<small>${esc(ap)}</small>`;
  $('tz1').textContent = main.name;
  $('sec').style.strokeDashoffset = String(289 - 289 * (now.getSeconds() / 60));
  $('clock-more').innerHTML = rest.map((p) => {
    const [h, a] = timeParts(p.tz, now);
    return `<li><span class="nm">${esc(p.name)}<small>${esc(diffLabel(p.tz, now))}</small></span><span class="v">${esc(h)} ${esc(a)}</span></li>`;
  }).join('');
}

// --- weather (Open-Meteo through /weather/, one request for every place) -----------
const CODES = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm', 99: 'Thunderstorm' };
function wxIcon(code, size = 64) {
  const sun = '<circle cx="24" cy="24" r="10" fill="#fcd34d"/>';
  const cloud = '<path d="M20 46h26a10 10 0 0 0 0-20 14 14 0 0 0-27 4 8 8 0 0 0 1 16z" fill="#fff" opacity=".92"/>';
  const drops = '<path d="M24 52l-3 7M34 52l-3 7M44 52l-3 7" stroke="#93c5fd" stroke-width="3" stroke-linecap="round"/>';
  const flakes = '<g fill="#e0f2fe"><circle cx="23" cy="55" r="2.5"/><circle cx="33" cy="58" r="2.5"/><circle cx="43" cy="55" r="2.5"/></g>';
  const bolt = '<path d="M34 46l-6 10h6l-4 8 10-12h-6l4-6z" fill="#fcd34d"/>';
  const fog = '<path d="M12 50h40M16 56h32" stroke="#cbd5e1" stroke-width="3" stroke-linecap="round"/>';
  let body;
  if (code <= 1) body = '<circle cx="32" cy="32" r="13" fill="#fcd34d"/><g stroke="#fcd34d" stroke-width="3" stroke-linecap="round"><path d="M32 8v6M32 50v6M8 32h6M50 32h6M15 15l4 4M45 45l4 4M15 49l4-4M45 19l4-4"/></g>';
  else if (code === 2) body = sun + cloud;
  else if (code === 45 || code === 48) body = cloud + fog;
  else if (code >= 95) body = cloud + bolt;
  else if ((code >= 71 && code <= 77) || code === 85 || code === 86) body = cloud + flakes;
  else if (code >= 51) body = cloud + drops;
  else body = cloud;
  return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true">${body}</svg>`;
}
const hourLabel = (t) => { const h = Number(t.slice(11, 13)); return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`; };
let wxSeq = 0;
async function loadWeather() {
  const seq = ++wxSeq;
  const ps = prefs.weather;
  if (!ps?.length) {
    $('wx-title').textContent = 'Weather';
    $('wx-desc').textContent = 'Pick a place with the edit button.';
    return;
  }
  $('wx-title').textContent = `Weather · ${ps[0].name}`;
  const q = new URLSearchParams({
    latitude: ps.map((p) => p.lat).join(','), longitude: ps.map((p) => p.lon).join(','),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code',
    hourly: 'temperature_2m,weather_code,precipitation_probability',
    daily: 'temperature_2m_max,temperature_2m_min,weather_code',
    forecast_hours: '7', forecast_days: '6', timezone: 'auto',
  });
  try {
    let d = await getJSON(`/weather/forecast?${q}`);
    if (seq !== wxSeq) return;
    if (!Array.isArray(d)) d = [d];
    const [m, ...rest] = d;
    const c = m.current;
    $('wx-src').textContent = 'Live';
    $('wx-ico').innerHTML = wxIcon(c.weather_code, 60);
    $('wx-temp').textContent = `${Math.round(c.temperature_2m)}°`;
    $('wx-desc').textContent = `${CODES[c.weather_code] || 'Now'} · H ${Math.round(m.daily.temperature_2m_max[0])}° L ${Math.round(m.daily.temperature_2m_min[0])}°`;
    const rain = m.hourly.precipitation_probability?.[0];
    $('wx-stats').innerHTML = [
      ['Feels like', `${Math.round(c.apparent_temperature)}°`],
      ['Wind', `${Math.round(c.wind_speed_10m)} km/h`],
      ['Humidity', `${Math.round(c.relative_humidity_2m)}%`],
      ['Rain', rain == null ? '–' : `${Math.round(rain)}%`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    renderWxDays(m.daily);
    $('wx-hours').innerHTML = m.hourly.time.slice(1, 7).map((t, i) =>
      `<div>${hourLabel(t)}${wxIcon(m.hourly.weather_code[i + 1], 22)}<b>${Math.round(m.hourly.temperature_2m[i + 1])}°</b></div>`).join('');
    $('wx-more').innerHTML = rest.map((w, i) => `<li>${wxIcon(w.current.weather_code, 24)}<span class="nm">${esc(ps[i + 1].name)}<small>${esc(CODES[w.current.weather_code] || '')}</small></span><span class="v">${Math.round(w.current.temperature_2m)}°<small>${Math.round(w.daily.temperature_2m_max[0])}° / ${Math.round(w.daily.temperature_2m_min[0])}°</small></span></li>`).join('');
    fitWxDays();
  } catch {
    if (seq !== wxSeq) return;
    $('wx-src').textContent = 'Offline';
    $('wx-desc').textContent = 'Weather is unavailable right now.';
  }
}

// The next 5 days: icon, low, a bar for the day's range on the week's
// scale, high. Rows that don't fit are left out from the end (fitWxDays).
// On a phone only tomorrow shows until "Show all"; the choice is kept in prefs.
function renderWxDays(daily) {
  const ul = $('wx-days');
  const days = (daily?.time || []).slice(1, 6).map((t, i) => ({
    t, code: daily.weather_code?.[i + 1], lo: Math.round(daily.temperature_2m_min?.[i + 1]), hi: Math.round(daily.temperature_2m_max?.[i + 1]),
  })).filter((x) => Number.isFinite(x.lo) && Number.isFinite(x.hi));
  if (!days.length) { ul.hidden = true; ul.replaceChildren(); return; }
  const min = Math.min(...days.map((x) => x.lo)), max = Math.max(...days.map((x) => x.hi));
  const span = Math.max(1, max - min);
  const name = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
  ul.innerHTML = days.map((x) => `<li class="day"><span class="dn">${esc(name.format(new Date(`${x.t}T12:00:00`)))}</span>${wxIcon(x.code ?? 3, 20)}<span class="lo">${x.lo}°</span><span class="rng" aria-hidden="true"><i style="left:${((x.lo - min) / span) * 100}%;right:${((max - x.hi) / span) * 100}%"></i></span><span class="hi">${x.hi}°</span><span class="sr">${esc(CODES[x.code] || '')}</span></li>`).join('')
    + '<li class="more" hidden><span>Next 5 days</span><button type="button" class="wx-days-all"></button></li>';
  ul.hidden = false;
  fitWxDays();
}
// Also, when the weather tile is still too short, leaves out the other
// places from the last, then the hourly row, instead of cutting them off.
function fitWxDays() {
  const ul = $('wx-days');
  const rows = [...ul.querySelectorAll('li.day')];
  const more = ul.querySelector('li.more');
  const places = [...$('wx-more').children];
  places.forEach((li) => { li.hidden = false; });
  $('wx-hours').hidden = false;
  if (!rows.length) return fitWxTile(places);
  rows.forEach((li) => { li.hidden = false; });
  more.hidden = true;
  ul.classList.remove('none');
  if (matchMedia('(max-width: 760px)').matches) {
    const open = Boolean(prefs.wxDaysOpen);
    rows.forEach((li, i) => { li.hidden = !open && i > 0; });
    const b = more.querySelector('button');
    b.textContent = open ? 'Show less \u2303' : 'Show all \u2304';
    b.setAttribute('aria-expanded', String(open));
    b.onclick = () => { prefs.wxDaysOpen = !open; savePrefs(); fitWxDays(); };
    more.hidden = rows.length < 2;
    return;
  }
  for (let i = rows.length - 1; i >= 0 && ul.scrollHeight > ul.clientHeight + 1; i--) rows[i].hidden = true;
  ul.classList.toggle('none', rows.every((li) => li.hidden));
  fitWxTile(places);
}
function fitWxTile(places) {
  if (matchMedia('(max-width: 760px)').matches) return;
  const t = $('wx-tile');
  const over = () => t.scrollHeight > t.clientHeight + 1;
  for (let i = places.length - 1; i >= 0 && over(); i--) places[i].hidden = true;
  if (over()) $('wx-hours').hidden = true;
}

// --- calendar ----------------------------------------------------------------------
// This week and next, and the events of the chosen day (today unless
// another is picked). On a busy day the other week's row folds away.
// Events are the person's Booking meetings (/meetings) and their own
// calendars' iCal feeds (/calendars, read by ical.js), each shown unless hidden.
const MEETINGS_MS = 5 * 60_000;
const JOIN_EARLY_MS = 10 * 60_000;
let calKey = '';
let meetings = null;
let meetingsWeek = -1;
let meetingsOn = false;
let calSettings = null;
let calSeq = 0;
let calSel = null;
let calExpanded = false;
const PHONE_EVENTS = 3;
const CAL_DAYS = 14;

function weekStart(d = new Date()) {
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  s.setDate(s.getDate() - (s.getDay() + 6) % 7);
  return s;
}

// The events of `day` (default today) at `now`: all-day ones first, then by
// start time. Timed ones are past, live, next (today only: the first
// upcoming one when none is live) or later; join when the link opens.
function agendaRows(items, now, day = now) {
  const t = now.getTime();
  const d0 = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const d1 = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  const onDay = (items || [])
    .filter((m) => !Number.isNaN(Date.parse(m.start)) && !Number.isNaN(Date.parse(m.end)) && Date.parse(m.start) < d1 && Math.max(Date.parse(m.end), Date.parse(m.start) + 1) > d0)
    .map((m) => ({ ...m, allDay: Boolean(m.allDay) || (Date.parse(m.start) <= d0 && Date.parse(m.end) >= d1) }))
    .sort((a, b) => (b.allDay - a.allDay) || (Date.parse(a.start) - Date.parse(b.start)));
  const isToday = t >= d0 && t < d1;
  const live = onDay.some((m) => !m.allDay && Date.parse(m.start) <= t && t < Date.parse(m.end));
  let nextSet = live || !isToday;
  return onDay.map((m) => {
    const s = Date.parse(m.start), e = Date.parse(m.end);
    let when = 'later';
    if (m.allDay) when = 'allday';
    else if (e <= t) when = 'past';
    else if (s <= t) when = 'live';
    else if (!nextSet) { when = 'next'; nextSet = true; }
    return { ...m, when, canJoin: !m.allDay && Boolean(m.join) && t >= s - JOIN_EARLY_MS && t < e, mins: Math.ceil((s - t) / 60_000) };
  });
}

// Feed events that aren't a Booking meeting at the same minutes.
function feedItems(settings, bookingItems, fromMs, toMs) {
  if (typeof icalEvents !== 'function') return [];
  const minute = (s, e) => `${Math.round(s / 60_000)} ${Math.round(e / 60_000)}`;
  const taken = new Set(bookingItems.map((m) => minute(Date.parse(m.start), Date.parse(m.end))));
  return (settings?.feeds || []).filter((f) => !f.hidden && typeof f.ics === 'string').flatMap((f) => {
    let evs = [];
    try { evs = icalEvents(f.ics, fromMs, toMs); } catch { evs = []; }
    return evs.filter((e) => !taken.has(minute(e.start, e.end))).map((e) => ({
      uid: `${f.id}:${e.uid}:${e.start}`, title: e.title, start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString(),
      allDay: e.allDay, where: e.where, join: e.join, cal: f.name, feed: true,
    }));
  });
}

// Reads every shown source for this week and next; refresh asks for the feeds again.
async function loadMeetings({ refresh = false } = {}) {
  const { company } = currentCompany();
  meetingsOn = appsFor(company).some((a) => a.id === 'booking');
  const from = weekStart();
  if (state.offline) {
    if (meetingsWeek !== dayNumber(from)) meetings = null;
    return renderCalendar(true);
  }
  const to = new Date(from);
  to.setDate(to.getDate() + CAL_DAYS);
  const q = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
  const my = ++calSeq;
  const [book, cals] = await Promise.allSettled([
    meetingsOn ? getJSON(`/meetings?${q}`) : Promise.resolve({ ok: true, items: [] }),
    getJSON(`/calendars?${q}${refresh ? '&refresh=1' : ''}`),
  ]);
  if (my !== calSeq) return;
  const calsOk = cals.status === 'fulfilled' && cals.value?.ok;
  const bookOk = book.status === 'fulfilled' && book.value?.ok;
  if (calsOk) calSettings = cals.value;
  const shownBookings = bookOk && calSettings?.bookings !== false ? (Array.isArray(book.value.items) ? book.value.items : []) : [];
  if (bookOk || calsOk) {
    meetings = [...shownBookings, ...feedItems(calSettings, shownBookings, from.getTime(), to.getTime())];
    meetingsWeek = dayNumber(from);
  } else if (meetingsWeek !== dayNumber(from)) meetings = null;
  renderCalendar(true);
}

const dateOf = (n) => { const u = new Date(n * 86_400_000); return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()); };

function renderCalendar(force = false) {
  const now = new Date();
  const ws = dayNumber(weekStart(now));
  const today = dayNumber(now);
  if (meetings && meetingsWeek !== ws) { meetings = null; loadMeetings(); }
  if (calSel != null && (calSel < ws || calSel >= ws + CAL_DAYS || calSel === today)) calSel = null;
  const selN = calSel ?? today;
  const sel = dateOf(selN);
  const rows = meetings ? agendaRows(meetings, now, sel) : [];
  const key = JSON.stringify([today, selN, meetings ? meetings.length : -1, rows.map((r) => [r.uid, r.when, r.canJoin, r.when === 'next' && r.mins <= 60 ? r.mins : 0])]);
  if (!force && key === calKey) return;
  calKey = key;
  $('month').textContent = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(sel);
  $('weekday').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(sel);

  const count = new Map();
  for (const m of meetings || []) {
    const s = new Date(m.start), e = Date.parse(m.end);
    for (let d = new Date(s.getFullYear(), s.getMonth(), s.getDate()), i = 0; i < CAL_DAYS + 1 && (d.getTime() < e || i === 0); d.setDate(d.getDate() + 1), i++) {
      count.set(dayNumber(d), (count.get(dayNumber(d)) || 0) + 1);
    }
  }
  const long = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const g = $('grid7');
  g.replaceChildren();
  'MTWTFSS'.split('').forEach((d) => g.append(el('div', { class: 'dow', text: d, 'aria-hidden': 'true' })));
  for (let i = 0; i < CAL_DAYS; i++) {
    const n = ws + i;
    const d = dateOf(n);
    const c = count.get(n) || 0;
    const cls = ['d', n === today && 'today', n === selN && 'sel', n < today && 'gone', i % 7 >= 5 && 'wkend'].filter(Boolean).join(' ');
    g.append(el('button', {
      type: 'button', class: cls, 'data-w': String(Math.floor(i / 7)), 'aria-pressed': String(n === selN),
      'aria-label': `${long.format(d)}${n === today ? ', today' : ''}${meetings ? `, ${c ? `${c} event${c === 1 ? '' : 's'}` : 'nothing scheduled'}` : ''}`,
      onclick: () => { calSel = n === today ? null : n; calExpanded = false; renderCalendar(true); },
    }, [String(d.getDate()), el('span', { class: 'dots', 'aria-hidden': 'true' }, Array.from({ length: Math.min(c, 3) }, () => el('i')))]));
  }
  $('cal-tile').classList.toggle('busy', rows.length > 0);
  renderAgenda(now, rows, selN === today ? 'Today' : new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' }).format(sel));
}

let dayRows = [];
let dayLabel = '';

// One event row: time, title, guest or calendar, place; a Booking row opens
// that booking; Join while the call is on.
function eventRow(r, booking) {
  const [time, period] = r.allDay ? ['All', 'day'] : timeParts(undefined, new Date(r.start));
  const timing = r.when === 'live' ? 'now' : r.when === 'next' && r.mins <= 60 ? `in ${r.mins} min` : '';
  const sub = [r.feed ? r.cal : r.guest, r.where, timing].filter(Boolean).join(' · ');
  const body = [
    el('span', { class: 'tm', text: time }, [period && el('small', { text: period })]),
    el('span', { class: 'tx' }, [el('b', { text: r.title }), sub && el('span', { text: sub })]),
  ];
  const path = `/booking/${encodeURIComponent(r.uid)}`;
  const row = r.feed || !booking ? el('div', { class: 'ev' }, body) : el('a', {
    class: 'ev', href: new URL(path, booking.href).href,
    onclick: (e) => { if (plainClick(e)) { e.preventDefault(); openApp('booking', path); } },
  }, body);
  const join = r.canJoin && el('a', { class: 'join', href: r.join, target: '_blank', rel: 'noopener', text: 'Join', 'aria-label': `Join ${r.title}` });
  const cls = [r.when === 'live' || r.when === 'next' ? 'now' : r.when === 'past' ? 'past' : r.when === 'allday' ? 'allday' : '', r.feed ? 'feed' : ''].filter(Boolean).join(' ');
  return el('li', { class: cls || undefined }, [row, join]);
}

function renderAgenda(now, rows, label) {
  const booking = appsFor(currentCompany().company).find((a) => a.id === 'booking');
  dayRows = rows;
  dayLabel = label;
  $('agenda-list').replaceChildren(...rows.map((r) => eventRow(r, booking)));
  if (editor?.dataset.kind === 'day') drawDayPanel();
  const n = rows.length;
  const word = rows.length && rows.every((r) => !r.feed) ? 'meeting' : 'event';
  $('agenda-lbl').textContent = !meetings ? label : n ? `${label} · ${n} ${word}${n === 1 ? '' : 's'}` : `${label} · Nothing scheduled`;
  $('agenda').hidden = false;
  fitAgenda();
}

// When the chosen day's events don't fit, folds away the other week's row,
// then hides events (finished ones first, then all-day ones, then the last
// ones, the live or next one last) and counts them in "+N more". On a phone
// the tile grows instead: it shows 3 events and a button to show them all.
function fitAgenda() {
  const list = $('agenda-list');
  const more = $('agenda-more');
  const items = [...list.children];
  const days = [...$('grid7').querySelectorAll('.d[data-w]')];
  const jump = $('week-jump');
  const all = $('agenda-all');
  days.forEach((d) => { d.hidden = false; });
  $('grid7').style.setProperty('--rows', '2');
  items.forEach((li) => { li.hidden = false; });
  more.hidden = true;
  jump.hidden = true;
  all.hidden = true;
  $('cal-tile').classList.remove('squeezed');
  if (!items.length || $('agenda').hidden) return;
  const is = (c) => (li) => li.classList.contains(c);
  const rest = items.filter((li) => !is('past')(li) && !is('allday')(li) && !is('now')(li));
  const order = [...items.filter(is('past')), ...items.filter(is('allday')).reverse(), ...rest.reverse(), ...items.filter(is('now'))];
  if (matchMedia('(max-width: 760px)').matches) {
    if (items.length <= PHONE_EVENTS) return;
    if (!calExpanded) order.slice(0, items.length - PHONE_EVENTS).forEach((li) => { li.hidden = true; });
    all.textContent = calExpanded ? 'Show less' : `Show all ${items.length}`;
    all.setAttribute('aria-expanded', String(calExpanded));
    all.onclick = () => { calExpanded = !calExpanded; fitAgenda(); };
    all.hidden = false;
    return;
  }
  const over = () => list.scrollHeight > list.clientHeight + 1;
  if (over()) {
    const sel = days.find((d) => d.classList.contains('sel'));
    const selW = sel?.dataset.w || '0';
    days.forEach((d) => { if (d.dataset.w !== selW) d.hidden = true; });
    $('grid7').style.setProperty('--rows', '1');
    const other = days[(days.indexOf(sel) + 7) % 14];
    jump.textContent = selW === '0' ? '\u203a' : '\u2039';
    jump.title = selW === '0' ? 'Next week' : 'This week';
    jump.setAttribute('aria-label', jump.title);
    jump.onclick = () => other?.click();
    jump.hidden = false;
  }
  let hidden = 0;
  while (over() && hidden < items.length - 1) {
    order[hidden].hidden = true;
    hidden += 1;
    more.textContent = `+${hidden} more`;
    more.hidden = false;
  }
  if (over()) $('cal-tile').classList.add('squeezed');
}

// All of the chosen day's events, over the calendar tile (opened by "+N more").
function drawDayPanel() {
  const booking = appsFor(currentCompany().company).find((a) => a.id === 'booking');
  const n = dayRows.length;
  editor.replaceChildren(
    el('h3', {}, [el('span', { text: dayLabel }), el('small', { text: `${n} event${n === 1 ? '' : 's'}` }),
      el('button', { type: 'button', class: 'x-close', 'aria-label': 'Close', onclick: closeEditor },
        el('span', { html: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>' }))]),
    el('ol', { class: 'agenda-list day-all' }, dayRows.map((r) => eventRow(r, booking))),
  );
}

function renderCalendarLink(company) {
  const booking = appsFor(company).find((a) => a.id === 'booking');
  const link = $('cal-link');
  link.hidden = !booking;
  if (Boolean(booking) !== meetingsOn) loadMeetings();
  if (!booking) return;
  link.href = new URL('/bookings/upcoming', booking.href).href;
  link.onclick = (e) => { if (plainClick(e)) { e.preventDefault(); openApp('booking', '/bookings/upcoming'); } };
}

// --- quick actions -------------------------------------------------------------------
const ICONS = {
  invoice: '<path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6"/>',
  quote: '<path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h3"/>',
  client: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
  contact: '<circle cx="10" cy="8" r="4"/><path d="M3 20c1-4 4-6 7-6s6 2 7 6M19 8v6M16 11h6"/>',
  building: '<path d="M4 21V5l8-2v18M12 21V9l8 2v10M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2"/>',
  deal: '<path d="M3 17l5-5 4 4 8-8M14 8h6v6"/>',
  sign: '<path d="M3 17c3 0 4-8 7-8s1 8 4 8 3-4 5-4M3 21h18"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12l3 3 5-6"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"/>',
};
const actionIcon = (name) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.link}</svg>`;

// Actions this person can use right now: catalogue entries whose app is
// enabled and visible to them, resolved against the current company.
function availableActions(company) {
  const apps = new Map(appsFor(company).map((a) => [a.id, a]));
  return (state.home.actions || [])
    .filter((x) => apps.has(x.app))
    .map((x) => ({ ...x, appInfo: apps.get(x.app) }));
}
// The person's chosen actions, in their order. Catalogue ids or custom links.
function chosenActions(company) {
  const avail = new Map(availableActions(company).map((a) => [a.id, a]));
  return prefs.actions.map((x) => (typeof x === 'string' ? avail.get(x) : (x && x.url ? { ...x, custom: true } : null))).filter(Boolean);
}
function safeUrl(u) {
  try { const url = new URL(u); return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null; } catch { return null; }
}
function renderActions(company) {
  const box = $('actions');
  box.replaceChildren();
  const list = chosenActions(company);
  box.style.gridTemplateColumns = `repeat(${list.length > 4 ? 3 : 2}, minmax(0, 1fr))`;
  if (!list.length) {
    box.append(el('p', { class: 'empty', text: 'No quick actions yet. Use the pencil to add some.' }));
    return;
  }
  for (const a of list) {
    if (a.custom) {
      const href = safeUrl(a.url);
      if (!href) continue;
      box.append(el('a', { class: 'action', href, target: '_blank', rel: 'noopener' }, [
        el('span', { class: 'ico glyph', style: '--app:#334155', html: actionIcon('link') }),
        el('span', {}, [a.label || new URL(href).hostname, el('small', { text: new URL(href).hostname })]),
      ]));
      continue;
    }
    const href = new URL(a.path || '/', a.appInfo.href).href;
    box.append(el('a', {
      class: 'action', href,
      onclick: (e) => { if (plainClick(e)) { e.preventDefault(); openApp(a.app, a.path); } },
    }, [
      el('span', { class: 'ico glyph', style: `--app:${a.appInfo.color}`, html: actionIcon(a.icon) }),
      el('span', {}, [a.label, el('small', { text: a.appInfo.name })]),
    ]));
  }
}

// --- announcements -----------------------------------------------------------------
// Posted by admins from the launcher (/announcements); falls back to any in
// home.json if that isn't reachable. Newest first; company-specific ones
// only show to that company.
async function loadNews() {
  try {
    const d = await getJSON('/announcements');
    if (d?.ok) state.news = { items: Array.isArray(d.items) ? d.items : [], canEdit: !!d.canEdit };
  } catch { /* keep what we have */ }
  renderNews(currentCompany().company);
}
async function postNews(payload) {
  let res;
  try {
    res = await fetch('/announcements', {
      method: 'POST', credentials: 'same-origin', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  } catch { return { ok: false, message: 'Could not reach the server. Try again.' }; }
  if (res.type === 'opaqueredirect') return { ok: false, message: 'Your session expired. Reload the page to sign in again.' };
  const d = await res.json().catch(() => null);
  if (d?.ok) state.news = { items: d.items || [], canEdit: !!d.canEdit };
  return d || { ok: false, message: 'Something went wrong. Try again.' };
}
function renderNews(company) {
  const box = $('news');
  const canEdit = !!state.news?.canEdit;
  $('news-new').hidden = !canEdit;
  const items = (state.news ? state.news.items : (state.home.announcements || []))
    .filter((a) => !a.company || a.company === company?.id)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const fresh = items.filter((a) => a.date && dayNumber() - dayNumber(new Date(`${a.date}T12:00:00`)) < 7).length;
  $('news-count').textContent = fresh ? `${fresh} new` : '';
  box.replaceChildren();
  if (!items.length) { box.append(el('p', { class: 'empty', text: canEdit ? 'Nothing yet. Use + to post one.' : 'Nothing new.' })); return; }
  const companies = new Map((state.catalogue?.companies || []).map((c) => [c.id, c.label]));
  for (const a of items) {
    const meta = [a.author, a.date ? relativeDay(a.date) : '', canEdit && visibleCompanies().length > 1 ? (a.company ? companies.get(a.company) || a.company : 'Everyone') : '']
      .filter(Boolean).join(' · ');
    let del = null;
    if (canEdit && a.id) {
      // Two clicks to delete: "Delete" then "Confirm".
      let armed = 0;
      del = el('button', {
        type: 'button', class: 'mini post-del', text: 'Delete', 'aria-label': `Delete announcement: ${a.title || ''}`,
        onclick: async (e) => {
          const b = e.currentTarget;
          if (!armed) {
            b.textContent = 'Confirm'; b.classList.add('armed');
            armed = setTimeout(() => { armed = 0; b.textContent = 'Delete'; b.classList.remove('armed'); }, 4000);
            return;
          }
          clearTimeout(armed);
          b.textContent = 'Deleting…';
          const r = await postNews({ action: 'delete', id: a.id });
          if (!r.ok) { b.textContent = 'Delete'; b.classList.remove('armed'); armed = 0; alertNews(r.message); }
          renderNews(currentCompany().company);
        },
      });
    }
    box.append(el('article', { class: 'post' }, [
      el('div', { class: 'post-head' }, [el('h3', { text: a.title || '' }), del]),
      a.body ? el('p', { text: a.body }) : null,
      el('div', { class: 'meta', text: meta }),
    ]));
  }
}
function alertNews(msg) {
  const box = $('news');
  const n = el('p', { class: 'note err', role: 'alert', text: msg });
  box.prepend(n);
  setTimeout(() => n.remove(), 6000);
}
function drawNewsEditor() {
  const { companies } = currentCompany();
  editor.innerHTML = `
    <h3>New announcement<small>Admins only</small></h3>
    <input type="text" id="an-title" maxlength="80" placeholder="Title, e.g. Office closed Friday" aria-label="Title">
    <textarea id="an-body" maxlength="500" rows="4" placeholder="Message (optional)" aria-label="Message"></textarea>
    <label class="field"${companies.length < 2 ? ' hidden' : ''}>Who sees it
      <select id="an-company">
        <option value="">Everyone</option>
        ${companies.map((c) => `<option value="${esc(c.id)}">${esc(c.label)} only</option>`).join('')}
      </select>
    </label>
    <p class="note" id="an-err" hidden></p>
    <div class="ed-actions"><button type="button" class="mini" id="an-cancel">Cancel</button><button type="button" class="done" id="an-post">Post</button></div>`;
  const err = editor.querySelector('#an-err');
  const show = (m) => { err.textContent = m; err.classList.add('err'); err.hidden = false; };
  editor.querySelector('#an-title').oninput = () => { err.hidden = true; };
  editor.querySelector('#an-cancel').onclick = closeEditor;
  editor.querySelector('#an-post').onclick = async (e) => {
    const title = editor.querySelector('#an-title').value.trim();
    const body = editor.querySelector('#an-body').value.trim();
    const company = editor.querySelector('#an-company').value || null;
    if (!title) { show('Give it a title.'); editor.querySelector('#an-title').focus(); return; }
    const b = e.currentTarget;
    b.textContent = 'Posting…';
    const r = await postNews({ action: 'create', title, body, company });
    if (!r.ok) { b.textContent = 'Post'; show(r.message || 'That didn\'t work. Try again.'); return; }
    closeEditor();
    renderNews(currentCompany().company);
  };
}

// --- editors: clocks, weather places, quick actions ---------------------------------
let editor = null;
function closeEditor() {
  if (!editor) return;
  const kind = editor.dataset.kind;
  editor.remove();
  editor = null;
  document.querySelector(`[data-edit="${kind}"]`)?.focus();
}
function openEditor(kind) {
  closeEditor();
  closeMenu();
  const tile = { clocks: 'clock-tile', weather: 'wx-tile', actions: 'act-tile', news: 'news-tile', calendar: 'cal-tile', day: 'cal-tile' }[kind];
  editor = el('div', { class: 'editor', role: 'dialog', 'data-kind': kind, 'aria-label': kind === 'day' ? 'All events' : `Edit ${kind}` });
  $(tile).append(editor);
  if (kind === 'actions') drawActionEditor();
  else if (kind === 'news') drawNewsEditor();
  else if (kind === 'calendar') drawCalendarEditor();
  else if (kind === 'day') drawDayPanel();
  else drawPlaceEditor(kind);
  editor.querySelector('input, button')?.focus();
}
function placeChanged(kind) {
  savePrefs();
  if (kind === 'clocks') renderClocks(); else loadWeather();
  if (editor) drawPlaceEditor(kind);
}
function drawPlaceEditor(kind) {
  const list = prefs[kind];
  const full = list.length >= MAX_PLACES;
  editor.innerHTML = `
    <h3>${kind === 'clocks' ? 'Clocks' : 'Weather places'}<small>${list.length} of ${MAX_PLACES}</small></h3>
    <ul class="ed-list">${list.map((p, i) => `
      <li><span class="nm">${esc(p.name)}<small>${esc(p.region || '')}</small></span>
        ${i === 0 ? '<span class="badge">Main</span>' : `<button type="button" class="mini" data-main="${i}" aria-label="Make ${esc(p.name)} the main place">Make main</button>`}
        ${list.length > 1 ? `<button type="button" class="mini" data-del="${i}" aria-label="Remove ${esc(p.name)}">✕</button>` : ''}
      </li>`).join('')}
    </ul>
    ${full ? `<p class="note">That's the maximum of ${MAX_PLACES}. Remove one to add another.</p>`
           : '<input type="search" placeholder="Add a city, e.g. London" aria-label="Search for a city" autocomplete="off"><ul class="sugg"></ul>'}
    <button type="button" class="done">Done</button>`;
  editor.querySelectorAll('[data-main]').forEach((b) => { b.onclick = () => { list.unshift(list.splice(Number(b.dataset.main), 1)[0]); placeChanged(kind); }; });
  editor.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { list.splice(Number(b.dataset.del), 1); placeChanged(kind); }; });
  editor.querySelector('.done').onclick = closeEditor;
  const input = editor.querySelector('input');
  if (!input) return;
  let timer = 0, seq = 0;
  input.oninput = () => {
    clearTimeout(timer);
    const q = input.value.trim();
    const box = editor.querySelector('.sugg');
    if (q.length < 2) { box.replaceChildren(); return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const d = await getJSON(`/weather/geocode?${new URLSearchParams({ name: q, count: '5', language: 'en', format: 'json' })}`);
        if (my !== seq || !editor) return;
        const results = (d.results || []).filter((x) => x.timezone);
        box.replaceChildren();
        if (!results.length) { box.append(el('li', { class: 'note', text: 'No matching city.' })); return; }
        results.forEach((x) => box.append(el('li', {}, el('button', {
          type: 'button',
          onclick: () => {
            const p = { name: x.name, region: [x.admin1, x.country_code === LOCAL_REGION ? '' : x.country].filter(Boolean).join(', '), lat: x.latitude, lon: x.longitude, tz: x.timezone };
            if (!list.some((y) => y.name === p.name && Math.abs(y.lat - p.lat) < 0.05)) list.push(p);
            placeChanged(kind);
            editor?.querySelector('input')?.focus();
          },
        }, [x.name, el('small', { text: [x.admin1, x.country].filter(Boolean).join(', ') })]))));
      } catch {
        if (editor) { box.replaceChildren(el('li', { class: 'note', text: 'City search is unavailable right now.' })); }
      }
    }, 250);
  };
}
function actionsChanged() {
  savePrefs();
  renderActions(currentCompany().company);
  if (editor) drawActionEditor();
}
function drawActionEditor() {
  const { company } = currentCompany();
  const avail = availableActions(company);
  const byId = new Map(avail.map((a) => [a.id, a]));
  const chosen = prefs.actions;
  const full = chosen.length >= MAX_ACTIONS;
  const label = (x) => (typeof x === 'string' ? byId.get(x)?.label || x : x.label || x.url);
  const sub = (x) => (typeof x === 'string' ? byId.get(x)?.appInfo.name || 'Not available' : 'Custom link');
  const unused = avail.filter((a) => !chosen.includes(a.id));
  editor.innerHTML = `
    <h3>Quick actions<small>${chosen.length} of ${MAX_ACTIONS}</small></h3>
    <ul class="ed-list">${chosen.map((x, i) => `
      <li><span class="nm">${esc(label(x))}<small>${esc(sub(x))}</small></span>
        ${i > 0 ? `<button type="button" class="mini" data-up="${i}" aria-label="Move ${esc(label(x))} up">↑</button>` : ''}
        <button type="button" class="mini" data-del="${i}" aria-label="Remove ${esc(label(x))}">✕</button>
      </li>`).join('')}
    </ul>
    ${full ? `<p class="note">That's the maximum of ${MAX_ACTIONS}. Remove one to add another.</p>` : `
      ${unused.length ? `<p class="note">Add</p><ul class="sugg">${unused.map((a) => `<li><button type="button" data-add="${esc(a.id)}">${esc(a.label)}<small>${esc(a.appInfo.name)}</small></button></li>`).join('')}</ul>` : ''}
      <p class="note">Or add a link</p>
      <input type="text" id="cl-label" placeholder="Label, e.g. Payroll" aria-label="Link label" maxlength="40">
      <input type="url" id="cl-url" placeholder="https://…" aria-label="Link address">
      <button type="button" class="mini" id="cl-add" style="align-self:flex-start">Add link</button>
      <p class="note" id="cl-err" hidden></p>`}
    <button type="button" class="done">Done</button>`;
  editor.querySelectorAll('[data-up]').forEach((b) => { b.onclick = () => { const i = Number(b.dataset.up); [chosen[i - 1], chosen[i]] = [chosen[i], chosen[i - 1]]; actionsChanged(); }; });
  editor.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { chosen.splice(Number(b.dataset.del), 1); actionsChanged(); }; });
  editor.querySelectorAll('[data-add]').forEach((b) => { b.onclick = () => { chosen.push(b.dataset.add); actionsChanged(); }; });
  editor.querySelector('.done').onclick = closeEditor;
  const add = editor.querySelector('#cl-add');
  if (add) {
    const err = editor.querySelector('#cl-err');
    const clear = () => { err.hidden = true; };
    editor.querySelector('#cl-label').oninput = clear;
    editor.querySelector('#cl-url').oninput = clear;
    add.onclick = () => {
      const lbl = editor.querySelector('#cl-label').value.trim();
      const url = safeUrl(editor.querySelector('#cl-url').value.trim());
      if (!lbl) { err.textContent = 'Enter a label.'; err.hidden = false; return; }
      if (!url) { err.textContent = 'Enter a full web address starting with https://'; err.hidden = false; return; }
      chosen.push({ label: lbl, url });
      actionsChanged();
    };
  }
}
async function postCalendars(body) {
  try {
    const res = await fetch('/calendars', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok || !/json/.test(res.headers.get('content-type') || '')) throw new Error(String(res.status));
    return await res.json();
  } catch {
    return { ok: false, message: 'Calendars can’t be changed right now. Try again in a moment.' };
  }
}
// Booking meetings shown or hidden, and the person's own calendar feeds:
// add (name and iCal address), hide or show, remove.
function drawCalendarEditor(error = '', typed = {}) {
  const set = calSettings;
  const feeds = set?.feeds || [];
  const full = feeds.length >= 5;
  const icon = (hidden) => (hidden ? 'Show' : 'Hide');
  editor.innerHTML = `
    <h3>Calendar<small>${feeds.length} of 5 calendars</small></h3>
    ${!set ? '<p class="note">Calendars can’t be read right now.</p>' : `
    <ul class="ed-list">
      ${meetingsOn ? `<li class="${set.bookings === false ? 'off' : ''}"><span class="nm">Booking meetings<small>Your bookings</small></span>
        <button type="button" class="mini" data-bookings aria-label="${icon(set.bookings === false)} Booking meetings">${icon(set.bookings === false)}</button></li>` : ''}
      ${feeds.map((f) => `<li class="${f.hidden ? 'off' : ''}"><span class="nm">${esc(f.name)}<small>${esc(f.host)}</small></span>
        <button type="button" class="mini" data-hide="${esc(f.id)}" aria-label="${icon(f.hidden)} ${esc(f.name)}">${icon(f.hidden)}</button>
        <button type="button" class="mini" data-del="${esc(f.id)}" aria-label="Remove ${esc(f.name)}">✕</button></li>`).join('')}
    </ul>
    ${full ? '<p class="note">That’s the maximum of 5. Remove one to add another.</p>' : `
    <p class="note">Add a calendar</p>
    <input type="text" id="cf-name" placeholder="Name, e.g. Family" aria-label="Calendar name" maxlength="40">
    <input type="url" id="cf-url" placeholder="Secret iCal address (https:// or webcal://)" aria-label="Calendar's iCal address">
    <button type="button" class="mini" id="cf-add" style="align-self:flex-start">Add calendar</button>
    <p class="note err" id="cf-err" role="alert"${error ? '' : ' hidden'}>${esc(error)}</p>
    <p class="note">Google Calendar: Settings, your calendar, then “Secret address in iCal format”. Apple Calendar and Outlook can share one too. Their changes can take a few hours to reach this link.</p>`}`}
    <button type="button" class="done">Done</button>`;
  editor.querySelector('.done').onclick = closeEditor;
  if (!set) return;
  const after = async (body) => {
    const typed = { name: editor.querySelector('#cf-name')?.value || '', url: editor.querySelector('#cf-url')?.value || '' };
    const r = await postCalendars(body);
    if (r.ok) { calSettings = { ...calSettings, ...r }; await loadMeetings(); }
    if (editor?.dataset.kind === 'calendar') drawCalendarEditor(r.ok ? '' : r.message || 'That didn’t work. Try again.', r.ok && body.action === 'add' ? {} : typed);
  };
  editor.querySelector('[data-bookings]')?.addEventListener('click', () => after({ action: 'bookings', shown: set.bookings === false }));
  editor.querySelectorAll('[data-hide]').forEach((b) => { b.onclick = () => after({ action: 'hide', id: b.dataset.hide, hidden: !feeds.find((f) => f.id === b.dataset.hide)?.hidden }); });
  editor.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => after({ action: 'remove', id: b.dataset.del }); });
  const add = editor.querySelector('#cf-add');
  if (!add) return;
  const err = editor.querySelector('#cf-err');
  const clear = () => { err.hidden = true; };
  editor.querySelector('#cf-name').value = typed.name || '';
  editor.querySelector('#cf-url').value = typed.url || '';
  editor.querySelector('#cf-name').oninput = clear;
  editor.querySelector('#cf-url').oninput = clear;
  add.onclick = async () => {
    const name = editor.querySelector('#cf-name').value.trim();
    const url = editor.querySelector('#cf-url').value.trim();
    if (!name) { err.textContent = 'Enter a name.'; err.hidden = false; return; }
    if (!/^(https|webcals?):\/\/\S+$/i.test(url)) { err.textContent = 'Paste the full address, starting with https:// or webcal://'; err.hidden = false; return; }
    add.disabled = true;
    add.textContent = 'Checking…';
    await after({ action: 'add', name, url });
  };
}
$('cal-refresh').onclick = async () => {
  const b = $('cal-refresh');
  if (b.classList.contains('spin')) return;
  b.classList.add('spin');
  await Promise.all([loadMeetings({ refresh: true }), new Promise((r) => { setTimeout(r, 600); })]);
  b.classList.remove('spin');
};
document.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => openEditor(b.dataset.edit); });

// --- app frames ------------------------------------------------------------------
function showLoading(f) {
  $('loading').hidden = f.loaded;
  $('loading').querySelector('.spinner').hidden = false;
  if (!f.loaded) $('loading-text').replaceChildren(`Loading ${f.app.name}…`);
}

// True on iPhone and iPad below iOS 26.2 (every browser there) and in Safari
// below 26.2 on the Mac: WebKit versions without partitioned cookies.
function framesLoseCookies(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints || 0) {
  const below = (major, minor) => major < 26 || (major === 26 && minor < 2);
  const ios = /\b(?:iPhone|iPad|iPod)\b.*?\bOS (\d+)_(\d+)/.exec(ua);
  if (ios) return below(Number(ios[1]), Number(ios[2]));
  const ipadOrSafari = (/\bMacintosh\b/.test(ua) && touchPoints > 1)
    || (/\bSafari\//.test(ua) && !/\b(Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|Firefox|FxiOS)\//.test(ua));
  if (!ipadOrSafari) return false;
  const v = /\bVersion\/(\d+)(?:\.(\d+))?/.exec(ua);
  return v ? below(Number(v[1]), Number(v[2] || 0)) : false;
}

// The last two labels of a host name (crm.acme.example → acme.example).
const siteOf = (host) => host.toLowerCase().replace(/\.$/, '').split('.').slice(-2).join('.');

// An app on another site than the launcher opens in its own tab on the
// browsers framesLoseCookies names; every other app opens in a frame.
function opensInTab(app, here = location.href, loses = framesLoseCookies()) {
  if (!loses) return false;
  try { return siteOf(new URL(app.href, here).hostname) !== siteOf(new URL(here).hostname); } catch { return false; }
}

// Opens the app in a new tab when the click that asked for it still counts;
// otherwise shows a link to open it there.
function openInTab(app, url) {
  const tab = navigator.userActivation?.isActive === false ? null : window.open(url, '_blank');
  if (tab) { tab.opener = null; return; }
  state.current = app.id;
  for (const x of frames.values()) x.iframe.hidden = true;
  $('loading').hidden = false;
  $('loading').querySelector('.spinner').hidden = true;
  $('loading-text').replaceChildren(
    `${app.name} opens in its own tab on this browser. `,
    el('a', { href: url, target: '_blank', rel: 'noopener', text: `Open ${app.name}` }),
  );
  history.replaceState(null, '', `#${app.id}`);
  postHub({ type: 'oss:app', app: app.id, path: '' });
  render();
}

function slowLoading(f) {
  if (f.loaded || frames.get(f.app.href) !== f || state.current !== f.app.id) return;
  $('loading-text').replaceChildren(
    `${f.app.name} is taking a while. `,
    el('a', { href: f.app.href, target: '_blank', rel: 'noopener', text: 'Open it in a new tab' }),
  );
}

// A page inside an app ("/settings/accounts?x=1#y"), or '' for its start
// page. Only a path on the app's own host: never another site, so nothing in
// the address or a message can send an app's frame elsewhere. The launcher's
// own pages (People) take only a tab name on their own page
// (/people.html#branding), so a reload comes back to that tab. The
// Conversations page (the Notetaker and Phone tiles) also takes its own
// address with the table's settings (?tab=calls&page=2…), one meeting or call
// (?id=bot_… or call_…, optionally &t=seconds) and Settings.
function appPath(app, raw) {
  if (typeof raw !== 'string' || raw.length > 1000 || !/^\/(?![/\\])[^\s\\]*$/.test(raw)) return '';
  try {
    const start = new URL(app.href, location.href);
    const url = new URL(raw, start);
    if (start.origin === location.origin) {
      if ((start.pathname === '/notetaker.html' || start.pathname === '/phone.html') && url.origin === start.origin) {
        const page = url.pathname + url.search;
        if (url.hash || page === start.pathname) return '';
        if (url.pathname === start.pathname) return /^\?[A-Za-z0-9=&%._+~-]{1,400}$/.test(url.search) ? page : '';
        return /^\/notetaker-settings\.html$|^\/notetaker-meeting\.html\?id=(?:bot_[A-Za-z0-9]{8,40}|call_[a-z0-9-]{1,31}_[0-9]{14}_[0-9]{1,24})(?:&t=\d{1,6})?$/.test(page) ? page : '';
      }
      return url.origin === start.origin && url.pathname === start.pathname && !url.search && /^#[a-z][a-z-]{0,30}$/.test(url.hash) ? url.pathname + url.hash : '';
    }
    return url.origin === start.origin && url.href !== start.href ? raw : '';
  } catch { return ''; }
}

// The launcher's address names the open app and the page in it (#crm or
// #crm/settings/accounts), and so does the hub's (#acme/crm/settings/…), so a
// reload of either comes back to that page.
function showAddress(f) {
  history.replaceState(null, '', `#${f.app.id}${f.path}`);
  $('newtab').href = frameUrl(f);
  postHub({ type: 'oss:app', app: f.app.id, path: f.path });
}

function navigateFrame(f, url) {
  f.loaded = false;
  // Chat's launcher bridge says "ready" again once the new page is up.
  if (f.app.id === 'chat') { push.chatReady = false; push.live = null; resetChatLink(); }
  clearTimeout(f.slowTimer);
  f.slowTimer = setTimeout(() => slowLoading(f), SLOW_LOAD_MS);
  f.iframe.src = url;
}

function evictFrames() {
  if (frames.size <= MAX_FRAMES) return;
  const victims = [...frames.values()]
    .filter((f) => f.app.id !== state.current)
    .sort((a, b) => a.used - b.used);
  while (frames.size > MAX_FRAMES && victims.length) {
    const f = victims.shift();
    clearTimeout(f.slowTimer);
    if (f.app.id === 'chat') { push.chatReady = false; push.live = null; resetChatLink(); }
    f.iframe.remove();
    frames.delete(f.app.href);
  }
}

// The signed-in person's joining link for an app they're invited to, if any,
// and only on that app's own site.
function joinLink(app) {
  const link = state.startLinks?.[app.id];
  if (typeof link !== 'string') return '';
  try {
    return new URL(link).origin === new URL(app.href).origin ? link : '';
  } catch { return ''; }
}
async function loadStartLinks() {
  try {
    const res = await fetch('/start', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(4000) });
    const data = res.ok ? await res.json() : null;
    state.startLinks = data && data.links && typeof data.links === 'object' ? data.links : {};
  } catch { state.startLinks = {}; }
}

// Open an app inside the launcher; `path` (optional) opens a page within it,
// e.g. a quick action. The app's frame is reused if it's already loaded.
// Focus moves to the app's main content once it's there,
// except when `focus` is false (reopening the app named in the address,
// switching company).
function openApp(id, path = '', { focus = true } = {}) {
  const { company } = currentCompany();
  const app = appsFor(company).find((a) => a.id === id);
  if (!app) return goHome();
  closeMenu();
  closeEditor();
  const page = appPath(app, path);
  const target = page ? new URL(page, new URL(app.href, location.href)).href : '';
  markSeen([app.id]);
  if (opensInTab(app)) return openInTab(app, target || joinLink(app) || app.href);
  const switched = state.current !== app.id;
  state.current = app.id;

  let f = frames.get(app.href);
  if (!f) {
    // Invited but not joined yet (the CRM, Booking): open their joining link,
    // so clicking the app is all they do (/start).
    const join = joinLink(app);
    const iframe = el('iframe', {
      title: `${app.name} (${app.product})`, allow: FRAME_ALLOW,
      referrerpolicy: 'strict-origin-when-cross-origin',
    });
    f = { iframe, app, loaded: false, used: 0, slowTimer: 0, path: '', bridged: false, landmarks: [], pendingFocus: false };
    const frame = f;
    iframe.addEventListener('load', () => {
      frame.loaded = true;
      clearTimeout(frame.slowTimer);
      if (state.current === frame.app.id && frames.get(frame.app.href) === frame) $('loading').hidden = true;
      frameLoaded(frame);
    });
    frames.set(app.href, f);
    $('frames').append(iframe);
    navigateFrame(f, target || join || app.href);
  } else if (target) {
    navigateFrame(f, target);
  }
  if (target) f.path = page;
  f.used = Date.now();
  for (const x of frames.values()) x.iframe.hidden = x !== f;
  evictFrames();
  showLoading(f);
  showAddress(f);
  render();
  renderChatBar();
  if (app.id === 'chat' && switched) postChat({ type: 'oss:chat-check' });
  if (focus) {
    if (switched) announce(`${app.name} opened`);
    requestFocus(f);
  }
}

// `focus`: from the keyboard, focus goes to the home page's heading (focus
// inside the app's frame, now hidden, would otherwise be lost).
function goHome({ focus = false } = {}) {
  const was = state.current;
  state.current = null;
  for (const x of frames.values()) { x.iframe.hidden = true; x.pendingFocus = false; }
  $('loading').hidden = true;
  history.replaceState(null, '', location.pathname);
  postHub({ type: 'oss:app', app: '' });
  render();
  renderChatBar();
  if (was) announce('Home');
  if (focus) focusEl($('greeting'));
}

// The address of the page an app's frame shows, or its start page.
function frameUrl(f) {
  if (!f.path) return f.app.href;
  try { return new URL(f.path, new URL(f.app.href, location.href)).href; } catch { return f.app.href; }
}

// Reloads the open app at the page it shows.
function reloadCurrent() {
  const f = [...frames.values()].find((x) => x.app.id === state.current);
  if (!f) return;
  navigateFrame(f, frameUrl(f));
  showLoading(f);
}

// Which page an app shows, from where.js inside its frame (added by the front
// door, edge/oss/where.js). Only from that app's own frame and host.
window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked in frameFor
  if (e.data?.type !== 'oss:where') return;
  const f = frameFor(e);
  if (!f) return;
  f.path = appPath(f.app, e.data.path);
  if (state.current === f.app.id && !f.iframe.hidden) showAddress(f);
});

// The app frame a message came from: its own window and its app's host only.
function frameFor(e) {
  const f = [...frames.values()].find((x) => x.iframe.contentWindow === e.source);
  if (!f) return null;
  try { return e.origin === new URL(f.app.href, location.href).origin ? f : null; } catch { return null; }
}

function setCompany(id) {
  state.tab = id;
  save({ tab: id });
  // CRM and Chat point at a different workspace per company: reopen the
  // current app for the new company (other apps are shared and stay as is).
  if (state.current) openApp(state.current, '', { focus: false });
  else render();
}

// --- tooltip, menu, keyboard ---------------------------------------------------
const tip = $('tip');
function showTip(target) {
  const label = target?.dataset?.label;
  if (!label) return;
  const r = target.getBoundingClientRect();
  tip.textContent = label;
  tip.style.left = `${r.right + 12}px`;
  tip.style.top = `${r.top + r.height / 2}px`;
  tip.hidden = false;
}
function hideTip() { tip.hidden = true; }
const rail = document.querySelector('.rail');
rail.addEventListener('pointerover', (e) => showTip(e.target.closest('[data-label]')));
rail.addEventListener('pointerout', (e) => { if (!e.relatedTarget?.closest?.('[data-label]')) hideTip(); });
rail.addEventListener('focusin', (e) => { if (e.target.matches(':focus-visible')) showTip(e.target.closest('[data-label]')); });
rail.addEventListener('focusout', hideTip);
$('rail-apps').addEventListener('scroll', hideTip, { passive: true });

// --- rail menus: an app's quick menu, More apps, Customize apps --------------------
// While Customize apps is open, the rail's icons can be dragged too.
const railDrag = railDragSort($('rail-apps'), {
  item: 'li:not(.temp)', handle: '.rail-app', enabled: () => !$('rail-panel').hidden,
  onDrop: (ids) => saveRail({ order: withVisibleOrder(railFor(currentCompany().company), ids) }),
});
// Up/Down, Home/End between a menu's items.
function menuKeys(menu, e) {
  const items = [...menu.querySelectorAll('button:not([disabled]), a[href]')];
  const at = items.indexOf(document.activeElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
  if (to === undefined || !items.length) return;
  e.preventDefault();
  items[(to + items.length) % items.length].focus();
}
function placeBeside(menu, anchor) {
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.max(8, Math.min(r.top, innerHeight - menu.offsetHeight - 8))}px`;
  menu.style.bottom = 'auto';
}

let appMenuFor = null;
function openAppMenu(app, anchor) {
  closeMenu(); closeMore(); hideTip();
  const menu = $('app-menu');
  const rail = railFor(currentCompany().company);
  const i = rail.visible.findIndex((a) => a.id === app.id);
  const hidden = i < 0;
  const item = (text, onclick, disabled = false) => el('button', { type: 'button', role: 'menuitem', text, disabled, onclick: () => { closeAppMenu(false); onclick(); } });
  menu.replaceChildren(
    el('p', { class: 'menu-who' }, el('strong', { text: app.name })),
    hidden ? null : item('Move up', () => moveApp(app.id, -1), i === 0),
    hidden ? null : item('Move down', () => moveApp(app.id, 1), i === rail.visible.length - 1),
    item(hidden ? 'Show in the rail' : 'Hide from the rail', () => { setHidden(app.id, !hidden); focusRail(); }),
    el('a', { role: 'menuitem', href: app.href, target: '_blank', rel: 'noopener', text: 'Open in a new tab', onclick: () => closeAppMenu(false) }),
    item('Customize apps…', () => openRailPanel()),
  );
  menu.hidden = false;
  placeBeside(menu, anchor);
  appMenuFor = anchor;
  menu.querySelector('button:not([disabled]), a')?.focus();
}
function closeAppMenu(refocus = false) {
  if ($('app-menu').hidden) return false;
  $('app-menu').hidden = true;
  if (refocus && appMenuFor?.isConnected) appMenuFor.focus();
  appMenuFor = null;
  return true;
}
$('app-menu').addEventListener('keydown', (e) => menuKeys($('app-menu'), e));

// More apps: apps that didn't fit in the rail, then hidden ones, with their
// unread counts added up on the button.
function renderMore(rail) {
  const btn = $('rail-more');
  const all = [...railOverflow, ...rail.hidden];
  btn.hidden = !all.length;
  const unread = all.reduce((n, a) => n + unreadOf(a).n, 0);
  btn.querySelector('.count')?.remove();
  if (unread) btn.append(el('span', { class: 'count', 'aria-hidden': 'true', text: unread > 99 ? '99+' : String(unread) }));
  const what = [railOverflow.length ? `${railOverflow.length} that didn't fit` : '', rail.hidden.length ? `${rail.hidden.length} hidden` : ''].filter(Boolean).join(', ');
  btn.setAttribute('aria-label', `More apps: ${what}${unread ? `, ${unread} unread` : ''}`);
  btn.dataset.label = `More apps (${all.length})`;
  if (!$('more-menu').hidden) drawMore(rail);
}
function moreRow(app, show) {
  const { n } = unreadOf(app);
  return el('div', { class: 'more-row' }, [
    el('button', { type: 'button', class: 'more-open', 'aria-label': `Open ${app.name}${n ? `, ${n} unread` : ''}`, onclick: () => { closeMore(); openApp(app.id); } }, [
      appGlyph(app, 16),
      el('span', { class: 'more-nm', text: app.name }),
      el('span', { class: 'dot', 'data-state': healthOf(app), 'aria-hidden': 'true' }),
      n ? el('span', { class: 'more-count', text: n > 99 ? '99+' : String(n) }) : null,
    ]),
    show ? el('button', { type: 'button', class: 'mini', text: 'Show', 'aria-label': `Show ${app.name} in the rail`, onclick: () => setHidden(app.id, false) }) : null,
  ]);
}
function drawMore(rail) {
  const menu = $('more-menu');
  if (!railOverflow.length && !rail.hidden.length) return closeMore();
  menu.replaceChildren(...[
    el('p', { class: 'menu-who' }, el('strong', { text: 'More apps' })),
    railOverflow.length ? el('p', { class: 'more-head', text: "Didn't fit in the rail" }) : null,
    ...railOverflow.map((app) => moreRow(app, false)),
    rail.hidden.length ? el('p', { class: 'more-head', text: 'Hidden from the rail' }) : null,
    ...rail.hidden.map((app) => moreRow(app, true)),
    el('button', { type: 'button', class: 'more-edit', text: 'Customize apps…', onclick: () => { closeMore(); openRailPanel(); } }),
  ].filter(Boolean));
}
function openMore() {
  closeMenu(); closeAppMenu(); hideTip();
  const menu = $('more-menu');
  drawMore(railFor(currentCompany().company));
  menu.hidden = false;
  $('rail-more').setAttribute('aria-expanded', 'true');
  menu.querySelector('button')?.focus();
}
function closeMore(refocus = false) {
  if ($('more-menu').hidden) return false;
  $('more-menu').hidden = true;
  $('rail-more').setAttribute('aria-expanded', 'false');
  if (refocus) $('rail-more').focus();
  return true;
}
$('rail-more').addEventListener('click', () => { if ($('more-menu').hidden) openMore(); else closeMore(); });
$('more-menu').addEventListener('keydown', (e) => menuKeys($('more-menu'), e));

// Customize apps: order, hidden apps and icon colours (rail.js's editor).
function openRailPanel() {
  closeMenu(); closeAppMenu(); closeMore(); closeEditor(); hideTip();
  const panel = $('rail-panel');
  panel.hidden = false;
  document.body.classList.add('rail-editing');
  drawRailPanel();
  panel.querySelector('h2').focus();
}
function drawRailPanel() {
  const rail = railFor(currentCompany().company);
  railEditor($('rail-ed'), {
    apps: rail.all, hidden: rail.hidden.map((a) => a.id), icons: rail.icons, accent2: !!state.brand?.accent2,
    glyph: (a) => appGlyph(a, 16),
    onChange: (v) => {
      const now = railFor(currentCompany().company);
      const patch = {};
      if (v.order.join() !== now.all.map((a) => a.id).join()) patch.order = v.order;
      if (v.hidden.join() !== now.hidden.map((a) => a.id).join()) patch.hidden = v.hidden;
      if (v.icons !== now.icons) patch.icons = v.icons;
      if (Object.keys(patch).length) saveRail(patch, { fromPanel: true });
    },
    resetLabel: state.brand?.rail ? "Reset to your company's default" : 'Reset',
    onReset: () => { saveRail(null); $('rail-title').focus(); },
  });
  showRailNote();
}
function showRailNote() {
  const note = $('rail-note');
  note.textContent = railNote;
  note.hidden = !railNote;
}
function closeRailPanel(refocus = false) {
  if ($('rail-panel').hidden) return false;
  $('rail-panel').hidden = true;
  document.body.classList.remove('rail-editing');
  $('rail-ed').replaceChildren();
  if (refocus) focusRail();
  return true;
}
$('rail-done').addEventListener('click', () => closeRailPanel(true));
$('rail-x').addEventListener('click', () => closeRailPanel(true));
$('customize').addEventListener('click', () => openRailPanel());
// Escape closes the innermost of these first.
function closeRailMenus() {
  if (closeSwitcher()) return true;
  if (closeAppMenu(true)) return true;
  if (closeMore(true)) return true;
  return closeRailPanel(true);
}

// --- app switcher (Ctrl/Cmd+K, Alt+K) -----------------------------------------------
// Every app this person has, hidden ones too, and their quick actions.
let switcherItems = [];
let switcherAt = 0;
function openSwitcher() {
  const dlg = $('switcher');
  if (dlg.open) { $('sw-q').select(); return; }
  closeMenu(); closeWs(); closeAppMenu(); closeMore(); closeEditor(); hideTip();
  $('sw-q').value = '';
  drawSwitcher();
  dlg.showModal();
  $('sw-q').focus();
}
function closeSwitcher() {
  if (!$('switcher').open) return false;
  $('switcher').close();
  return true;
}
function drawSwitcher() {
  const { company } = currentCompany();
  const rail = railFor(company);
  const q = $('sw-q').value.trim().toLowerCase();
  const hit = (...xs) => !q || xs.some((x) => String(x || '').toLowerCase().includes(q));
  const hiddenIds = new Set(rail.hidden.map((a) => a.id));
  switcherItems = [
    ...rail.all.filter((a) => hit(a.name, a.product, a.description)).map((a) => ({
      kind: 'app', id: a.id, label: a.name, sub: hiddenIds.has(a.id) ? 'Hidden from the rail' : a.product, glyph: appGlyph(a, 16),
      go: () => openApp(a.id),
    })),
    ...chosenActions(company).filter((a) => hit(a.label, a.appInfo?.name, a.url)).map((a) => ({
      kind: 'action', id: a.id || a.url, label: a.label || a.url, sub: a.custom ? 'Link' : a.appInfo.name,
      glyph: el('span', { class: 'glyph', style: `--app:${a.custom ? '#334155' : a.appInfo.color}`, 'aria-hidden': 'true', html: actionIcon(a.icon) }),
      go: () => {
        if (!a.custom) return openApp(a.app, a.path);
        const href = safeUrl(a.url);
        if (href) window.open(href, '_blank', 'noopener');
      },
    })),
  ];
  switcherAt = Math.min(switcherAt, Math.max(0, switcherItems.length - 1));
  if (q) switcherAt = 0;
  const list = $('sw-list');
  list.replaceChildren(...switcherItems.map((x, i) => el('li', {
    id: `sw-${i}`, role: 'option', 'aria-selected': String(i === switcherAt),
    onclick: () => pickSwitcher(i), onpointermove: () => selectSwitcher(i),
  }, [x.glyph, el('span', { class: 'sw-nm', text: x.label }), el('small', { text: x.sub || '' })])));
  if (!switcherItems.length) list.append(el('li', { class: 'sw-none', text: 'No app or action matches.' }));
  $('sw-q').setAttribute('aria-activedescendant', switcherItems.length ? `sw-${switcherAt}` : '');
}
function selectSwitcher(i) {
  if (i === switcherAt) return;
  $(`sw-${switcherAt}`)?.setAttribute('aria-selected', 'false');
  switcherAt = i;
  const li = $(`sw-${i}`);
  li?.setAttribute('aria-selected', 'true');
  li?.scrollIntoView({ block: 'nearest' });
  $('sw-q').setAttribute('aria-activedescendant', `sw-${i}`);
}
function pickSwitcher(i) {
  const x = switcherItems[i];
  if (!x) return;
  closeSwitcher();
  x.go();
}
$('sw-q').addEventListener('input', drawSwitcher);
$('sw-q').addEventListener('keydown', (e) => {
  const n = switcherItems.length;
  if (e.key === 'ArrowDown' && n) { e.preventDefault(); selectSwitcher((switcherAt + 1) % n); }
  else if (e.key === 'ArrowUp' && n) { e.preventDefault(); selectSwitcher((switcherAt - 1 + n) % n); }
  else if (e.key === 'Enter') { e.preventDefault(); pickSwitcher(switcherAt); }
});
$('switcher').addEventListener('click', (e) => { if (e.target === $('switcher')) closeSwitcher(); });

function closeMenu() {
  $('me-menu').hidden = true;
  $('me-btn').setAttribute('aria-expanded', 'false');
}
$('me-btn').addEventListener('click', () => {
  const open = $('me-menu').hidden;
  $('me-menu').hidden = !open;
  $('me-btn').setAttribute('aria-expanded', String(open));
  hideTip();
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.me')) closeMenu();
  if (e.target.isConnected && !e.target.closest('#app-menu')) closeAppMenu();
  if (e.target.isConnected && !e.target.closest('#more-menu, #rail-more')) closeMore();
  if (e.target.isConnected && !e.target.closest('#rail-panel, .rail-apps, #customize, #app-menu, #more-menu')) closeRailPanel();
  if (!e.target.closest('.wsw')) closeWs();
  // Editors redraw themselves after each change, which detaches the button
  // that was clicked; a detached target isn't a click outside.
  if (editor && e.target.isConnected && !e.target.closest('.editor') && !e.target.closest('[data-edit]')) closeEditor();
  if (e.target.isConnected && !e.target.closest('#theme-pop') && !e.target.closest('#theme-btn')) closeThemes();
});
// Clicking inside an app moves focus into its frame; close the menu then too.
window.addEventListener('blur', () => { closeMenu(); closeWs(); closeAppMenu(); closeMore(); });

// detail 0: Enter on the link rather than a mouse click.
$('home').addEventListener('click', (e) => { if (plainClick(e)) { e.preventDefault(); goHome({ focus: e.detail === 0 }); } });
$('company').addEventListener('click', () => {
  const { companies, company } = currentCompany();
  const next = companies[(companies.indexOf(company) + 1) % companies.length];
  if (next) setCompany(next.id);
  showTip($('company'));
});
$('reload').addEventListener('click', reloadCurrent);
$('chat-reload').addEventListener('click', reloadChat);

// Alt+1…9 opens an app, Alt+0 goes home. A page inside an app frame receives
// its own keys; a11y.js there passes these on (oss:key, below).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (peeking()) setPeek(false);
    if (!$('theme-pop').hidden) { closeThemes(); $('theme-btn').focus(); }
    if (closeRailMenus()) return;
    closeMenu(); closeWs(); closeEditor(); return;
  }
  // Ctrl/Cmd+K here, Alt+K anywhere (also from inside an app): the app switcher.
  if (e.code === 'KeyK' && !e.shiftKey && (((e.ctrlKey || e.metaKey) && !e.altKey) || (e.altKey && !e.ctrlKey && !e.metaKey))) {
    e.preventDefault(); openSwitcher(); return;
  }
  if (isSkipKey(e)) { e.preventDefault(); openSkip(document.activeElement); return; }
  // Ctrl+1…9 switches workspace (the hub's order), as in Slack.
  if (e.ctrlKey && !e.altKey && !e.metaKey && inHub()) {
    const n = /^Digit([1-9])$/.exec(e.code);
    if (n) { e.preventDefault(); postHub({ type: 'oss:select', index: Number(n[1]) - 1 }); return; }
  }
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  const m = /^Digit(\d)$/.exec(e.code);
  if (!m) return;
  e.preventDefault();
  shortcut(Number(m[1]));
});
// Alt+0 home, Alt+1…9 the apps in rail order. Also sent by a11y.js from
// inside an app's frame (oss:key).
function shortcut(n) {
  if (n === 0) return goHome({ focus: true });
  const app = railFor(currentCompany().company).visible[n - 1];
  if (app) openApp(app.id);
}

// --- skip links, landmarks, focus ---------------------------
// The skip links follow what's open: the home page's own, or the open app's
// landmarks as a11y.js reports them from inside its frame ("Skip to CRM:
// main content"). Activating one moves focus into the frame and onto that
// landmark; a11y.js finds it from its own list (a message carries only an
// id). Apps without a11y.js (Sign, whose CSP refuses it; a page still
// loading; a sign-in page) get one link that focuses their frame.
const LANDMARK_ID = /^[a-z][a-z0-9-]{0,19}$/;
const MAX_LANDMARKS = 8;
const FOCUS_FALLBACK_MS = 1500;
let skipActions = [];
let skipKey = '';
// Inside the hub, the hub draws the skip links (its own and these, sent as
// oss:skip) and this page's stay hidden, so there's one menu, not two. Only
// once the hub says it does (oss:hub {skip: true}).
let hubSkips = false;
const SKIP_TIP = `Tip: press ${/Mac|iPhone|iPad/.test(navigator.platform) ? 'Option' : 'Alt'}+/ to open this menu`;

const currentFrame = () => [...frames.values()].find((x) => x.app.id === state.current && !x.iframe.hidden) || null;
// The launcher's own pages (People, Notetaker) are on its host: their
// document is read directly.
function ownDocument(f) {
  try {
    if (new URL(f.app.href, location.href).origin !== location.origin) return null;
    return f.iframe.contentDocument;
  } catch { return null; }
}
function postFrame(f, msg) {
  try { f.iframe.contentWindow?.postMessage(msg, new URL(f.app.href, location.href).origin); } catch { /* frame gone */ }
}

function focusEl(n) {
  if (!n) return;
  if (n.tabIndex < 0 && !n.hasAttribute('tabindex')) n.setAttribute('tabindex', '-1');
  n.focus();
}
function focusRail() {
  ($('rail-apps').querySelector('[aria-current="page"]') || $('home')).focus();
}
function focusInApp(f, id) {
  const doc = ownDocument(f);
  f.iframe.focus();
  if (doc) {
    const main = doc.querySelector('main');
    focusEl(main?.querySelector('h1') || main);
  } else if (f.bridged) {
    postFrame(f, { type: 'oss:focus', id: id || (f.landmarks.find((l) => l.id === 'main') || f.landmarks[0])?.id || 'main' });
  }
}

// Screen readers announce what opened (the skip links and focus say where).
function announce(text) {
  const s = $('sr-status');
  s.textContent = '';
  setTimeout(() => { s.textContent = text; }, 60);
}

function renderSkip() {
  const f = currentFrame();
  const items = [];
  if (!state.current) {
    items.push({ text: 'Skip to main content', go: () => focusEl($('greeting')) });
  } else if (f) {
    const name = f.app.name;
    if (f.landmarks.length) {
      for (const l of f.landmarks) items.push({ text: `Skip to ${name}: ${l.label.charAt(0).toLowerCase()}${l.label.slice(1)}`, go: () => focusInApp(f, l.id) });
    } else {
      items.push({ text: `Skip to ${name}`, go: () => focusInApp(f, null) });
    }
  }
  items.push({ text: 'Skip to app list', go: focusRail });
  skipActions = items;
  $('skip').hidden = hubSkips;
  // Rebuilt only when the links change, so a link that has focus keeps it.
  const key = items.map((x) => x.text).join('\n');
  if (key === skipKey) return;
  skipKey = key;
  postHub({ type: 'oss:skip', items: items.map((x) => x.text) });
  const list = $('skip-list');
  const at = [...list.querySelectorAll('a')].indexOf(document.activeElement);
  list.replaceChildren(
    ...items.map((x, i) => el('li', {}, el('a', { href: '#', 'data-i': String(i), text: x.text }))),
    el('li', { class: 'skip-tip', text: SKIP_TIP }),
  );
  if (at >= 0) list.querySelectorAll('a')[Math.min(at, items.length - 1)].focus();
}

// Alt+/ (Option+/ on a Mac) opens the skip menu from anywhere, text fields
// included; a11y.js passes it on from inside an app (oss:skip-open). Inside
// the hub it's the hub's menu that opens. Escape in the menu puts focus back
// where it was (in an app's frame, the frame keeps its own focus).
const isSkipKey = (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'Slash';
let skipReturn = null;
function openSkip(from) {
  const back = from && from !== document.body && from !== document.documentElement ? from : null;
  // The hub's menu: Escape there sends oss:skip-back, and focus comes back here.
  if (hubSkips) { skipReturn = back; return postHub({ type: 'oss:skip-open' }); }
  renderSkip();
  const first = $('skip-list').querySelector('a');
  if (!first) return;
  skipReturn = back;
  first.focus();
}
// Put focus back where Alt+/ was pressed: here, or inside an app's frame,
// whose a11y.js does the same for the element it had (focusing a frame
// doesn't reach it).
function skipBack() {
  const back = skipReturn;
  skipReturn = null;
  if (!back?.isConnected) return false;
  back.focus();
  const f = [...frames.values()].find((x) => x.iframe === back);
  if (f?.bridged) postFrame(f, { type: 'oss:skip-back' });
  return true;
}
$('skip').addEventListener('focusout', (e) => { if (!hubSkips && !$('skip').contains(e.relatedTarget)) skipReturn = null; });
$('skip-list').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-i]');
  if (!a) return;
  e.preventDefault();
  skipActions[Number(a.dataset.i)]?.go();
});

// Up and Down move between the links (round from the last to the first),
// Home and End to the first and last. Tab still leaves the menu as usual.
$('skip-list').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!skipBack()) document.activeElement?.blur();
    return;
  }
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const links = [...$('skip-list').querySelectorAll('a')];
  const at = links.indexOf(document.activeElement);
  if (at < 0) return;
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: links.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  links[(to + links.length) % links.length].focus();
});

// The rail: Up and Down move between its buttons, Home and End to the first
// and last ("Skip to app list" lands here), like the menus inside apps
// (a11y.js). Tab still goes through every one; its pop-up
// menus are left alone.
document.querySelector('nav.rail').addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || e.target.closest('.menu')) return;
  const items = [...e.currentTarget.querySelectorAll('a[href], button')]
    .filter((n) => !n.closest('.menu') && !n.disabled && n.getClientRects().length);
  const at = items.indexOf(e.target);
  if (at < 0) return;
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
  e.preventDefault();
  items[Math.max(0, Math.min(items.length - 1, to))].focus();
});

// Focus on open: once the app has said which landmarks it has, or at once
// if it already has. Not if the person has moved on meanwhile (typed
// somewhere else, opened a menu). Without a11y.js, the frame itself gets
// focus a moment after it has loaded.
function requestFocus(f) {
  clearTimeout(f.focusTimer);
  const a = document.activeElement;
  f.pendingFocus = true;
  f.focusFrom = a;
  f.focusRegion = a?.closest?.('.rail, #skip') || null;
  if (ownDocument(f) && f.loaded) return tryFocus(f);
  if (f.landmarks.length) return tryFocus(f);
  if (f.loaded) f.focusTimer = setTimeout(() => tryFocus(f, true), FOCUS_FALLBACK_MS);
}
function tryFocus(f, force = false) {
  if (!f.pendingFocus) return;
  if (state.current !== f.app.id || f.iframe.hidden) { f.pendingFocus = false; return; }
  const a = document.activeElement;
  const still = a === document.body || a === f.iframe || a === f.focusFrom || f.focusRegion?.contains(a);
  if (!still) { f.pendingFocus = false; return; }
  if (!force && !f.landmarks.length && !ownDocument(f)) return;
  f.pendingFocus = false;
  clearTimeout(f.focusTimer);
  focusInApp(f, null);
}
function frameLoaded(f) {
  const doc = ownDocument(f);
  if (doc) {
    f.landmarks = doc.querySelector('main') ? [{ id: 'main', label: 'Main content' }] : [];
    if (state.current === f.app.id) renderSkip();
    tryFocus(f);
  } else if (f.pendingFocus) {
    clearTimeout(f.focusTimer);
    f.focusTimer = setTimeout(() => tryFocus(f, true), FOCUS_FALLBACK_MS);
  }
}

// Messages from a11y.js inside an app's frame.
window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked in frameFor
  const d = e.data;
  if (!d || !['oss:a11y-ready', 'oss:a11y-bye', 'oss:landmarks', 'oss:key', 'oss:skip-open'].includes(d.type)) return;
  const f = frameFor(e);
  if (!f) return;
  const current = state.current === f.app.id && !f.iframe.hidden;
  if (d.type === 'oss:a11y-ready') {
    f.bridged = true;
    f.landmarks = [];
    postFrame(f, { type: 'oss:app', app: f.app.id });
  } else if (d.type === 'oss:a11y-bye') {
    // The page in the frame is going; the next one reports its own.
    f.bridged = false;
    f.landmarks = [];
    if (current) renderSkip();
  } else if (d.type === 'oss:landmarks' && Array.isArray(d.items)) {
    f.bridged = true;
    f.landmarks = d.items
      .filter((x) => x && typeof x.id === 'string' && LANDMARK_ID.test(x.id) && typeof x.label === 'string')
      .map((x) => ({ id: x.id, label: x.label.replace(/[\u0000-\u001f\u007f]/g, '').trim() }))
      .filter((x) => x.label && x.label.length <= 60)
      .slice(0, MAX_LANDMARKS);
    if (current) renderSkip();
    tryFocus(f);
  } else if (d.type === 'oss:key' && current && Number.isInteger(d.n) && d.n >= 0 && d.n <= 9) {
    shortcut(d.n);
  } else if (d.type === 'oss:key' && current && d.k === 'k') {
    openSwitcher();
  } else if (d.type === 'oss:skip-open' && current) {
    openSkip(f.iframe);
  }
});

// --- health -------------------------------------------------------------------
async function probe(profile) {
  if (!navigator.onLine) return 'unknown';
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`/health/${profile}`, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: ctl.signal,
    });
    if (res.type === 'opaqueredirect') return 'unknown'; // session expired, not the app
    return res.status < 500 ? 'up' : 'down';
  } catch {
    return 'down';
  } finally {
    clearTimeout(t);
  }
}

async function pollHealth() {
  const profiles = [...new Set(state.catalogue.apps.map((a) => a.profile))]
    .filter((p) => (state.cfg.profiles || []).includes(p));
  const results = await Promise.all(profiles.map(async (p) => [p, await probe(p)]));
  state.health = Object.fromEntries(results);
  render();
}

// --- install + service worker ---------------------------------------------
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  $('install').hidden = false;
});
$('install').addEventListener('click', async () => {
  closeMenu();
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $('install').hidden = true;
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('SW registration failed', err));
}

// --- notifications -----------------------------------------------
// The hub owns notification permission and this device's one Web Push
// subscription; it hands the subscription to every workspace it shows
// (oss:push). It is registered with this workspace's notify service (as the
// signed-in person) and pass the device id it returns to Mattermost, whose
// launcher bridge plugin attaches it to the person's Mattermost session.
// Mattermost then sends their notifications to notify, notify to the hub.
// Unread counts come live from that plugin while Chat is loaded, otherwise
// from notify (the last count Mattermost sent).
const PUSH_KEY = 'launcher:push:v1';
const PUSH_RENEW_MS = 7 * 24 * 3600_000;
const push = { permission: null, on: false, sound: true, sub: null, device: null, renewed: false, chatReady: false, live: null, server: null };
// Chat's live connection, from the bridge plugin: when it went down (0 while
// up), and whether the plugin found posts missing while someone was typing.
const chatLink = { downSince: 0, stale: false, timer: 0 };
const CHAT_DOWN_MS = 10_000;

const chatApp = () => (state.catalogue && state.cfg ? appsFor(currentCompany().company).find((a) => a.id === 'chat') || null : null);
const chatOrigin = () => (state.cfg?.hosts?.chat ? `https://${state.cfg.hosts.chat}` : '');
function chatFrame() {
  const app = chatApp();
  return app ? frames.get(app.href) || null : null;
}
function postChat(msg) {
  const f = chatFrame();
  if (!f || !chatOrigin()) return;
  try { f.iframe.contentWindow.postMessage(msg, chatOrigin()); } catch { /* not loaded */ }
}
function resetChatLink() {
  clearTimeout(chatLink.timer);
  chatLink.downSince = 0;
  chatLink.stale = false;
  renderChatBar();
}
// The bar over Chat: shown while Chat is open and its connection has been
// down for CHAT_DOWN_MS, or posts were found missing.
function renderChatBar() {
  const bar = $('chat-bar');
  if (!bar) return;
  const down = chatLink.downSince > 0 && Date.now() - chatLink.downSince >= CHAT_DOWN_MS;
  bar.hidden = !(state.current === 'chat' && chatFrame() && (chatLink.stale || down));
}
// Reloads Chat at the page it shows.
function reloadChat() {
  const f = chatFrame();
  if (!f) return;
  navigateFrame(f, frameUrl(f));
  showLoading(f);
}

// Live count while Chat is loaded; else the last one Mattermost sent.
// Nothing when Chat isn't one of this person's apps here (no access, or the
// app is off).
function chatUnread() {
  if (!chatApp()) return 0;
  const n = push.chatReady && push.live !== null ? push.live : push.server;
  return Number.isInteger(n) && n > 0 ? n : 0;
}
// The hub's number for this workspace: Chat's unread mentions plus open
// Help desk tickets. `chat` on its own lets the hub tell new Chat messages
// (a toast when this device has no push) from new tickets.
let lastToldUnread = -1;
const totalUnread = () => chatUnread() + helpdeskOpen();
function tellHubUnread() {
  lastToldUnread = totalUnread();
  postHub({ type: 'oss:unread', count: lastToldUnread, chat: chatUnread() });
}
function unreadChanged() {
  render();
  if (totalUnread() !== lastToldUnread) tellHubUnread();
}

// --- Help desk badge ---------------------------------------------------------------
// Open tickets assigned to the person plus open unassigned ones, from notify
// (/push/helpdesk, which asks Libredesk as the person's agent account). It
// rises with new tickets and drops as they're resolved, snoozed or taken by
// someone else. Only when the Help desk is one of this person's apps here.
const HELPDESK_POLL_MS = 30_000;
const desk = { count: null };
const helpdeskApp = () => (state.catalogue && state.cfg ? appsFor(currentCompany().company).find((a) => a.id === 'helpdesk') || null : null);
function helpdeskOpen() {
  if (!helpdeskApp()) return 0;
  return Number.isInteger(desk.count) && desk.count > 0 ? desk.count : 0;
}
async function loadHelpdeskCount() {
  if (!helpdeskApp() || state.offline || document.visibilityState !== 'visible') return;
  try {
    const r = await pushJSON('/push/helpdesk');
    const n = Number.isInteger(r.count) && r.count >= 0 ? r.count : null;
    if (n !== desk.count) { desk.count = n; unreadChanged(); }
  } catch { /* keep the last count */ }
}

async function pushJSON(url, body) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Object.assign(new Error(`${url}: ${res.status}`), { status: res.status });
  return res.json();
}

// The hub sent this device's subscription (or null: notifications are off
// for this workspace on this device).
async function setSubscription(sub, renew = false) {
  const saved = load(PUSH_KEY);
  const who = state.me?.username || '';
  if (!sub) {
    push.device = null;
    push.sub = null;
    if (saved.device) await forgetDevice(saved.device);
    return;
  }
  push.sub = sub;
  let d = saved.device;
  if (renew || !d || d.endpoint !== sub.endpoint || d.user !== who || Date.now() - (d.at || 0) > PUSH_RENEW_MS) {
    try {
      const r = await pushJSON('/push/subscribe', { subscription: sub });
      d = { id: r.id, secret: r.secret, deviceId: r.deviceId, endpoint: sub.endpoint, user: who, at: Date.now() };
      save({ device: d }, PUSH_KEY);
    } catch (err) {
      console.warn('notifications: could not register this device', err);
      return;
    }
  }
  push.device = d;
  sentChatUnread = null;
  if (push.chatReady) sendChatUnread();
  // The hub keeps the secret, to forget the device if this workspace is
  // removed from its list.
  postHub({ type: 'oss:push-device', id: d.id, secret: d.secret });
  if (push.chatReady) postChat({ type: 'oss:device', deviceId: d.deviceId });
  loadServerUnread();
}

async function forgetDevice(d) {
  try { localStorage.removeItem(PUSH_KEY); } catch { /* ignore */ }
  try {
    await fetch('/push/forget', {
      method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: d.id, secret: d.secret }),
    });
  } catch { /* best effort */ }
}

async function loadServerUnread() {
  if (!push.device || state.offline) return;
  try {
    const r = await pushJSON(`/push/state?id=${encodeURIComponent(push.device.id)}`);
    push.server = Number.isInteger(r.badge) ? r.badge : null;
    unreadChanged();
    // notify no longer knows this device (the push service dropped it, or
    // its data was reset): register again, once per page load.
    if (r.push && r.device === false && push.sub && !push.renewed) {
      push.renewed = true;
      setSubscription(push.sub, true);
    }
  } catch { /* keep the last count */ }
}

// Sends Chat's live count to notify when it differs from the last one sent,
// and keeps the fallback count in step.
let sentChatUnread = null;
async function sendChatUnread() {
  const n = push.live;
  if (!push.device || !Number.isInteger(n) || n === sentChatUnread || state.offline) return;
  sentChatUnread = n;
  push.server = n;
  try { await pushJSON('/push/state', { badge: Math.min(n, 9999) }); } catch { sentChatUnread = null; }
}

// Messages from Mattermost's launcher bridge plugin, inside the Chat frame.
window.addEventListener('message', (e) => {
  const f = chatFrame();
  if (!f || e.source !== f.iframe.contentWindow || e.origin !== chatOrigin()) return;
  const d = e.data || {};
  if (d.type === 'oss:chat-ready') {
    push.chatReady = true;
    resetChatLink();
    if (push.device) postChat({ type: 'oss:device', deviceId: push.device.deviceId });
  } else if (d.type === 'oss:chat-conn' && typeof d.connected === 'boolean') {
    if (d.connected) resetChatLink();
    else if (!chatLink.downSince) {
      chatLink.downSince = Date.now();
      clearTimeout(chatLink.timer);
      chatLink.timer = setTimeout(renderChatBar, CHAT_DOWN_MS);
    }
  } else if (d.type === 'oss:chat-stale') {
    chatLink.stale = true;
    renderChatBar();
  } else if (d.type === 'oss:chat-unread' && Number.isInteger(d.count) && d.count >= 0) {
    push.live = d.count;
    unreadChanged();
    sendChatUnread();
  } else if (d.type === 'oss:chat-seen' && /^[a-z0-9]{26}$/.test(String(d.channel || ''))) {
    // The hub closes this channel's notifications.
    postHub({ type: 'oss:seen', tag: `${state.cfg?.company?.id || ''}:chat:${d.channel}` });
  }
});

// Open an app at a page, from a notification click (via the hub). Chat
// navigates in place when its plugin is there, so it doesn't reload.
function openFromNotification(appId, path) {
  const p = typeof path === 'string' && /^\/[A-Za-z0-9_\-/]{0,300}$/.test(path) ? path : '';
  if (appId === 'chat' && push.chatReady && chatFrame()) {
    openApp('chat');
    if (p) postChat({ type: 'oss:navigate', path: p });
  } else {
    openApp(appId, p);
  }
}

function renderNotifyItem() {
  const b = $('notify');
  // Only inside the hub, which can ask for permission and show notifications.
  b.hidden = !inHub() || push.permission === null || push.permission === 'unsupported';
  // Notifications and their sound are each one switch per device (the hub
  // keeps them), for every workspace.
  b.textContent = push.permission === 'granted' && push.on ? 'Turn off notifications on this device' : 'Turn on notifications';
  const snd = $('notify-sound');
  snd.hidden = b.hidden || !(push.permission === 'granted' && push.on);
  snd.textContent = push.sound ? 'Turn off notification sound' : 'Turn on notification sound';
}
$('notify-sound').addEventListener('click', () => {
  closeMenu();
  postHub({ type: 'oss:sound', on: !push.sound });
});
$('notify').addEventListener('click', () => {
  closeMenu();
  // The hub asks the browser for permission (this click counts as the
  // gesture where browsers pass it up to the parent; otherwise the hub shows
  // its own button).
  postHub({ type: 'oss:notify', on: !(push.permission === 'granted' && push.on) });
});

// Sign out: this device stops getting this person's notifications.
$('logout').addEventListener('click', () => {
  const d = load(PUSH_KEY).device;
  if (d) forgetDevice(d);
});

// --- workspaces (the hub) -------------------------------------------------------
// The hub (hub.example.com) is the one app for all of a person's workspaces:
// it shows this launcher full-screen and keeps the list of workspaces. The
// rail's top icon is this workspace; its menu lists the others (sent by the
// hub) and switches between them. Messages go to and come from the hub's
// exact origin only, and the CSP frame-ancestors refuses other parents.
const WS_COLORS = ['#4F46E5', '#0F766E', '#B45309', '#BE185D', '#1D4ED8', '#7C3AED', '#15803D', '#C2410C'];
const wsColor = (id) => WS_COLORS[[...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % WS_COLORS.length];
const wsLetters = (w) => String(w.short || w.name || w.id || '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
const hubOrigin = () => (state.cfg?.shellHost ? `https://${state.cfg.shellHost}` : '');
const inHub = () => Boolean(hubOrigin()) && window.parent !== window;
let hubList = null; // [{ id, name, short, user }] from the hub, in its order

function postHub(msg) {
  if (!inHub()) return;
  try { window.parent.postMessage(msg, hubOrigin()); } catch { /* not in the hub */ }
}
// Tell the hub this workspace's name, letters and who is signed in.
function tellHub() {
  const c = state.cfg?.company || {};
  const icon = brandFile(state.brand?.icon);
  postHub({ type: 'oss:workspace', id: c.id || '', name: c.label || '', short: c.short || '', user: state.me?.email || '',
    icon: icon ? new URL(icon, location.href).href : '', look: state.look });
  // And the current unread count, so a count the hub kept from before
  // (another sign-in, lost access to Chat) is corrected at once.
  tellHubUnread();
}
window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked below
  if (!inHub() || e.source !== window.parent || e.origin !== hubOrigin()) return;
  const d = e.data || {};
  if (d.type === 'oss:ping') tellHub();
  // Sends Chat's live count to the hub and notify again while Chat is loaded.
  if (d.type === 'oss:unread-sync' && push.chatReady) {
    tellHubUnread();
    sentChatUnread = null;
    sendChatUnread();
  }
  if (d.type === 'oss:hub') {
    hubSkips = d.skip === true;
    renderSkip();
    postHub({ type: 'oss:skip', items: skipActions.map((x) => x.text) });
  }
  // The hub's copy of a skip link was used (it has already focused this frame).
  if (d.type === 'oss:skip-go' && typeof d.text === 'string') skipActions.find((x) => x.text === d.text)?.go();
  // Escape closed the hub's menu that Alt+/ opened from here.
  if (d.type === 'oss:skip-back') skipBack();
  if (d.type === 'oss:list' && Array.isArray(d.workspaces)) {
    hubList = d.workspaces.filter((w) => w && typeof w.id === 'string').slice(0, 50);
    renderWorkspace();
  }
  if (d.type === 'oss:push') {
    push.permission = typeof d.permission === 'string' ? d.permission : 'unsupported';
    push.on = Boolean(d.subscription);
    push.sound = d.sound !== false;
    renderNotifyItem();
    if (state.me) setSubscription(d.subscription && typeof d.subscription.endpoint === 'string' ? d.subscription : null);
  }
  if (d.type === 'oss:open' && typeof d.app === 'string') openFromNotification(d.app, d.path);
  // Chosen in another of the person's workspaces (or the hub knows a later
  // choice): take it here too. Only a different mode is saved, so this ends.
  if (d.type === 'oss:look-set' && LOOKS.includes(d.mode) && d.mode !== state.look.mode) setLook(d.mode, { chosen: false });
});

function renderWorkspace() {
  const c = state.cfg?.company || {};
  const self = { id: c.id || state.cfg?.domain || 'ws', name: c.label, short: c.short };
  const name = c.label || self.id;
  const btn = $('ws-btn');
  const icon = brandFile(state.brand?.icon);
  btn.replaceChildren(icon ? el('img', { src: icon, alt: '' }) : wsLetters(self));
  btn.classList.toggle('has-icon', Boolean(icon));
  btn.style.background = icon ? '' : wsColor(self.id);
  btn.dataset.label = `${name}\nSwitch workspace`;
  btn.setAttribute('aria-label', `Workspace: ${name}. Switch workspace`);
  $('ws-name').textContent = name;
  $('ws-host').textContent = state.cfg?.domain || location.hostname.replace(/^apps\./, '');
  const list = hubList || [];
  $('ws-others').replaceChildren(...list.map((w, i) => (w.id === self.id ? null : el('button', {
    type: 'button', class: 'ws-item',
    onclick: () => { closeWs(); postHub({ type: 'oss:select', id: w.id }); },
  }, [
    w.icon && /^https:\/\//.test(w.icon)
      ? el('span', { class: 'ws-mini has-icon', 'aria-hidden': 'true' }, [el('img', { src: w.icon, alt: '' })])
      : el('span', { class: 'ws-mini', style: `background:${wsColor(w.id)}`, 'aria-hidden': 'true', text: wsLetters(w) }),
    el('span', { class: 'ws-txt' }, [el('span', { text: w.name || w.id }), w.user ? el('small', { text: w.user }) : null]),
    w.unread > 0 ? el('span', { class: 'ws-count', 'aria-label': `${w.unread} unread`, text: w.unread > 99 ? '99+' : String(w.unread) }) : null,
    i < 9 ? el('span', { class: 'ws-key', 'aria-hidden': 'true', text: `Ctrl+${i + 1}` }) : null,
  ]))).filter(Boolean));
  // A dot on the switcher when another workspace has unread mentions.
  btn.toggleAttribute('data-unread', list.some((w) => w.id !== self.id && w.unread > 0));
  $('ws-add').hidden = !inHub();
  // Opened on its own (not in the hub): offer the hub instead.
  $('ws-hub').hidden = inHub() || !hubOrigin();
  if (hubOrigin()) $('ws-hub').href = `${hubOrigin()}/#${encodeURIComponent(c.id || '')}`;
}
function closeWs() {
  $('ws-menu').hidden = true;
  $('ws-btn').setAttribute('aria-expanded', 'false');
}
$('ws-btn').addEventListener('click', () => {
  const open = $('ws-menu').hidden;
  closeMenu();
  $('ws-menu').hidden = !open;
  $('ws-btn').setAttribute('aria-expanded', String(open));
  hideTip();
});
$('ws-add').addEventListener('click', () => { closeWs(); postHub({ type: 'oss:add' }); });

window.addEventListener('online', () => { state.offline = false; pollHealth(); loadWeather(); loadHelpdeskCount(); loadMeetings(); });
window.addEventListener('offline', () => { state.health = {}; state.offline = true; render(); });

(async function main() {
  try {
    if (!(await loadAll())) return;
  } catch (err) {
    $('notice').hidden = false;
    if (err.signedOut) {
      $('notice').replaceChildren('You are signed out. ', el('a', { href: '/', text: 'Sign in' }));
    } else {
      $('notice').textContent = 'Could not load your apps. Check your connection and reload.';
    }
    console.error(err);
    return;
  }
  await loadStartLinks();
  await Promise.all([loadBrand(), loadLook(), loadRail()]);
  applyRailIcons();
  renderLook();
  // Reopen the app and page named in the address (#crm/settings/accounts),
  // e.g. after a reload. The page is checked by openApp (appPath).
  const [, wanted, page] = /^#([a-z]{2,20})(\/.*)?$/.exec(location.hash) || [];
  if (wanted && appsFor(currentCompany().company).some((a) => a.id === wanted)) openApp(wanted, page || '', { focus: false });
  else render();
  renderWorkspace();
  tellHub();

  renderCalendar();
  if (meetingsWeek < 0) loadMeetings();
  if ('ResizeObserver' in window) {
    new ResizeObserver(() => fitAgenda()).observe($('cal-tile'));
    new ResizeObserver(() => fitWxDays()).observe($('wx-tile'));
  }
  renderClocks();
  setInterval(() => {
    renderClocks();
    if (new Date().getSeconds() === 0) { renderGreeting(); renderCalendar(); if (photoData) showPhoto(); }
  }, 1000);
  loadPhoto();
  if (!state.offline) {
    loadWeather();
    setInterval(() => { if (document.visibilityState === 'visible') loadWeather(); }, WEATHER_MS);
    pollHealth();
    loadNews();
    loadHelpdeskCount();
    setInterval(() => { if (document.visibilityState === 'visible') { pollHealth(); loadNews(); if (!push.chatReady) loadServerUnread(); } }, POLL_MS);
    setInterval(loadHelpdeskCount, HELPDESK_POLL_MS);
    setInterval(() => { if (document.visibilityState === 'visible') loadMeetings(); }, MEETINGS_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      pollHealth(); loadHelpdeskCount(); loadMeetings();
      if (state.current === 'chat') postChat({ type: 'oss:chat-check' });
    });
  }
})();
