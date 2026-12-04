// The hub: one app for all of a person's workspaces, like Slack. Each
// workspace is a separate stack at <id>.<base>. The hub shows
// that workspace's launcher (apps.<id>.<base>) full-screen in a frame and keeps
// every opened workspace loaded, so switching is instant and each stays
// signed in.
//
// The hub has no bar of its own: the top icon of each launcher's rail is the
// workspace switcher. The launcher and the hub talk by postMessage, always
// to and from exact origins:
//   launcher -> hub   oss:workspace {id, name, short, user, icon}  (I'm loaded;
//                     icon: its own https://…/.oss-brand/icon.* URL)
//                     oss:select {id} or {index}, oss:add
//                     oss:notify {on}, oss:push-device {id, secret},
//                     oss:unread {count, chat} (Chat mentions + open Help desk
//                                     tickets; chat = the Chat part), oss:seen {tag},
//                     oss:app {app, path}  (the app now open, '' = home, and
//                                     the page in it; kept in the hub's address,
//                                     #acme/crm/settings/…, for reloads)
//                     oss:skip {items}  (its skip links' texts)
//                     oss:skip-open  (Alt+/ was pressed in it: open the menu)
//   hub -> launcher   oss:list {workspaces}, oss:ping, oss:hub {skip: true}
//                     (answers oss:workspace: the hub draws the skip links),
//                     oss:push {permission, subscription}, oss:open {app, path},
//                     oss:skip-go {text}  (one of its skip links was used here)
//                     oss:skip-back  (Escape closed the menu Alt+/ opened from
//                     it: put focus back, down into the app)
// There is no sign-in and no server state here: the list of workspaces lives
// in this browser (localStorage).
//
// Notifications: the hub owns the browser's notification
// permission and this device's one Web Push subscription, and hands the
// subscription to every workspace (oss:push). Each workspace's notify service
// pushes to it; sw.js shows the notification, and a click opens that
// workspace at that page (oss:open).
'use strict';

const STORE_KEY = 'hub:v1';
const FRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen; camera; microphone; display-capture';
const COLORS = ['#4F46E5', '#0F766E', '#B45309', '#BE185D', '#1D4ED8', '#7C3AED', '#15803D', '#C2410C'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const APP_RE = /^[a-z]{2,20}$/;
// A page inside an app (/settings/accounts?x=1#y): a path on the app's own
// host, never a full address. The launcher checks it again (appPath).
const PATH_RE = /^\/(?![/\\])[^\s\\]{0,999}$/;
// How long a workspace may take to show its launcher before the corner
// switcher appears (it's on its sign-in page, or slow).
const CORNER_DELAY_MS = 2500;

const $ = (id) => document.getElementById(id);
// hub.example.com -> example.com
const BASE = location.hostname.split('.').slice(1).join('.');
const launcherOrigin = (id) => `https://apps.${id}.${BASE}`;
const frames = new Map(); // id -> { iframe, ready, timer, skips }

// Appearance: {mode, t}, the newest choice the hub has seen
// from any workspace (t in ms, from the workspace's own clock).
const LOOKS = ['auto', 'light', 'dark'];
function lookOf(l) {
  return l && LOOKS.includes(l.mode) && Number.isSafeInteger(l.t) && l.t >= 0 ? { mode: l.mode, t: l.t } : null;
}
let store = load();

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    const list = (Array.isArray(s.workspaces) ? s.workspaces : []).filter((w) => w && ID_RE.test(w.id));
    return { workspaces: list, current: s.current || null, sound: s.sound !== false, look: lookOf(s.look) };
  } catch { return { workspaces: [], current: null, sound: true, look: null }; }
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch { /* private window */ }
}

const find = (id) => store.workspaces.find((w) => w.id === id);
const colorOf = (id) => COLORS[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const letters = (w) => (w.short || w.name || w.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
const labelOf = (w) => w.name || w.id;

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v);
  }
  e.append(...[].concat(children).filter(Boolean));
  return e;
}
// A workspace's badge: its brand icon when it has one (People > Branding),
// else its letters on a colour of its own.
const badge = (w, cls = 'ws mini') => (w.icon
  ? el('span', { class: `${cls} has-icon`, 'aria-hidden': 'true' }, [el('img', { src: w.icon, alt: '' })])
  : el('span', { class: cls, style: `background:${colorOf(w.id)}`, 'aria-hidden': 'true', text: letters(w) }));
// Only the workspace's own brand icon: same origin as its launcher, under
// /.oss-brand/, an https URL. Anything else is ignored.
function iconFrom(raw, origin) {
  try {
    const u = new URL(String(raw || ''));
    return u.protocol === 'https:' && u.origin === origin && /^\/\.oss-brand\/icon\.(png|webp|svg)$/.test(u.pathname) ? u.href.slice(0, 300) : '';
  } catch { return ''; }
}

// --- talking to launchers ---------------------------------------------------------
function sendList(id) {
  const f = frames.get(id);
  if (!f) return;
  const workspaces = store.workspaces.map(({ id: i, name, short, user, unread, icon }) => ({ id: i, name, short, user, icon: icon || '', unread: unread || 0 }));
  try { f.iframe.contentWindow.postMessage({ type: 'oss:list', workspaces }, launcherOrigin(id)); } catch { /* gone */ }
}
const broadcast = () => { for (const id of frames.keys()) sendList(id); };

// --- appearance -----------------------------------------------
// The person chooses Auto, Light or Dark in a workspace's launcher (its
// person menu); each workspace keeps its own copy for that person. The hub
// keeps the newest it has heard of, shows it on its own pages, and asks every
// workspace whose copy is older and different to take it (oss:look-set), so
// one choice reaches them all. A workspace saves only a different mode, so
// this settles after one round.
function showLook() {
  window.ossHubLook?.(store.look ? store.look.mode : 'auto');
}
function reconcileLook() {
  let newest = store.look;
  for (const f of frames.values()) if (f.look && (!newest || f.look.t > newest.t)) newest = f.look;
  if (newest && newest !== store.look) {
    store.look = { mode: newest.mode, t: newest.t };
    save();
    showLook();
  }
  if (!store.look) return;
  for (const [id, f] of frames) {
    if (!f.ready || !f.look || f.look.mode === store.look.mode || f.look.t >= store.look.t || f.lookAsked === store.look.t) continue;
    f.lookAsked = store.look.t;
    try { f.iframe.contentWindow.postMessage({ type: 'oss:look-set', mode: store.look.mode }, launcherOrigin(id)); } catch { /* gone */ }
  }
}

window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked below
  const d = e.data;
  if (!d || typeof d.type !== 'string') return;
  // Only from a workspace in the list, from that workspace's own frame.
  const w = store.workspaces.find((x) => launcherOrigin(x.id) === e.origin);
  const f = w && frames.get(w.id);
  if (!f || f.iframe.contentWindow !== e.source) return;
  if (d.type === 'oss:workspace' || d.type === 'oss:look') {
    const l = d.type === 'oss:look' ? d : d.look;
    if (l && LOOKS.includes(l.mode) && Number.isSafeInteger(l.at) && l.at >= 0) {
      f.look = { mode: l.mode, t: l.at * 1000 };
      reconcileLook();
    }
    if (d.type === 'oss:look') return;
  }
  if (d.type === 'oss:workspace') {
    const clean = (s, n) => String(s || '').slice(0, n);
    Object.assign(w, { name: clean(d.name, 60), short: clean(d.short, 3), user: clean(d.user, 120), icon: iconFrom(d.icon, e.origin) });
    f.ready = true;
    reconcileLook();
    // The hub draws the skip links; the launcher hides its own.
    try { f.iframe.contentWindow.postMessage({ type: 'oss:hub', skip: true }, launcherOrigin(w.id)); } catch { /* gone */ }
    save();
    render();
    broadcast();
    sendPush(w.id);
    if (f.pendingOpen) { const o = f.pendingOpen; f.pendingOpen = null; openIn(w.id, o.app, o.path); }
  } else if (d.type === 'oss:notify') {
    if (d.on) turnOn(); else turnOff();
  } else if (d.type === 'oss:sound') {
    // One setting for this device, every workspace.
    store.sound = Boolean(d.on);
    save();
    shareSound();
    sendPushAll();
    tellTabs();
    if (store.sound) chime();
  } else if (d.type === 'oss:push-device') {
    const ok = (x, re) => typeof x === 'string' && re.test(x);
    if (ok(d.id, /^[0-9a-f]{32}$/) && ok(d.secret, /^[A-Za-z0-9_-]{20,64}$/)) { w.push = { id: d.id, secret: d.secret }; save(); }
  } else if (d.type === 'oss:unread') {
    // count: Chat's unread mentions plus open Help desk tickets (the badge);
    // chat: Chat's part alone (older launchers send only count).
    const n = Number.isInteger(d.count) && d.count >= 0 ? Math.min(d.count, 9999) : 0;
    const chat = Number.isInteger(d.chat) && d.chat >= 0 ? Math.min(d.chat, n) : n;
    const prev = w.unread || 0;
    // Kept with the workspace (like unread), across reloads.
    const prevChat = Number.isInteger(w.chat) ? w.chat : chat;
    // No push on this device (notifications off or blocked): still say
    // something when Chat's count goes up, from what Chat reports live.
    if (chat > prevChat && !pushSub) {
      const more = chat - prevChat;
      showToast({ ws: w.id, app: 'chat', path: '', tag: `${w.id}:chat:unread`, title: `${labelOf(w)} Chat`,
        body: more === 1 ? 'New direct message or mention' : `${more} new direct messages or mentions` });
    }
    if (prev !== n || w.chat !== chat) { w.unread = n; w.chat = chat; save(); broadcast(); setUnread(w.id, n, n - chat); }
  } else if (d.type === 'oss:seen') {
    if (typeof d.tag === 'string' && d.tag.startsWith(`${w.id}:`)) closeNotifications(d.tag);
  } else if (d.type === 'oss:app') {
    // Which app this workspace shows. In the address while it's the current
    // workspace, so a reload reopens it (#acme/people; see main()).
    f.app = typeof d.app === 'string' && APP_RE.test(d.app) ? d.app : '';
    f.path = f.app && typeof d.path === 'string' && PATH_RE.test(d.path) ? d.path : '';
    if (store.current === w.id) history.replaceState(null, '', hubHash(w.id, f.app, f.path));
  } else if (d.type === 'oss:select') {
    const target = typeof d.index === 'number' ? store.workspaces[d.index] : find(String(d.id || ''));
    if (target) select(target.id);
  } else if (d.type === 'oss:add') {
    openAdd();
  } else if (d.type === 'oss:skip-open') {
    if (store.current === w.id) openSkip(f.iframe);
  } else if (d.type === 'oss:skip' && Array.isArray(d.items)) {
    f.skips = d.items.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 100).slice(0, 12);
    if (store.current === w.id) renderSkip();
  }
});

// --- rendering ------------------------------------------------------------------
function render() {
  renderSkipSoon();
  $('welcome').hidden = store.workspaces.length > 0;
  const cur = find(store.current);
  document.title = cur ? `${labelOf(cur)} · OSS Cloud` : 'OSS Cloud';

  // Corner switcher: only when the current workspace isn't showing its
  // launcher (e.g. its sign-in page).
  const f = cur && frames.get(cur.id);
  $('corner').hidden = !f || f.ready || !f.late;
  if (cur) {
    const b = $('corner-btn');
    b.replaceChildren(cur.icon ? el('img', { src: cur.icon, alt: '' }) : letters(cur));
    b.classList.toggle('has-icon', Boolean(cur.icon));
    b.style.background = cur.icon ? '' : colorOf(cur.id);
    b.setAttribute('aria-label', `Workspace: ${labelOf(cur)}. Switch workspace`);
    b.title = labelOf(cur);
  }
  $('corner-list').replaceChildren(...store.workspaces.map((w) => el('button', {
    type: 'button', class: 'citem', 'aria-current': w.id === store.current ? 'true' : 'false',
    onclick: () => { closeCorner(); select(w.id); },
  }, [badge(w), el('span', { class: 'txt' }, [el('span', { text: labelOf(w) }), el('small', { text: w.user || `${w.id}.${BASE}` })])])));

  $('manage-list').replaceChildren(...store.workspaces.map((w) => el('li', {}, [
    badge(w),
    el('span', { class: 'who' }, [el('span', { text: labelOf(w) }), el('small', { text: w.user || `${w.id}.${BASE}` })]),
    el('button', { type: 'button', class: 'rm', text: 'Remove', 'aria-label': `Remove ${labelOf(w)} from this list`, onclick: () => remove(w.id) }),
  ])));
  $('manage').hidden = store.workspaces.length === 0;
}

// --- workspaces -----------------------------------------------------------------
// The hub's address: the workspace, and the app and page open in it if any
// (#acme/crm, #acme/crm/settings/accounts).
const hubHash = (id, app, path = '') => `#${id}${app ? `/${app}${path}` : ''}`;

// `app`, `path`: open the workspace at that app and page when its frame is
// first made (the launcher reopens the page named in its own address,
// #crm/settings/accounts, e.g. after a reload).
function select(id, app = '', path = '') {
  const w = find(id);
  if (!w) return;
  store.current = id;
  save();
  let f = frames.get(id);
  if (!f) {
    const first = APP_RE.test(app) ? app : '';
    const page = first && PATH_RE.test(path) ? path : '';
    const iframe = el('iframe', {
      title: `${labelOf(w)} workspace`, allow: FRAME_ALLOW,
      referrerpolicy: 'strict-origin-when-cross-origin', src: `${launcherOrigin(id)}/${first ? `#${first}${page}` : ''}`,
    });
    f = { iframe, ready: false, late: false, timer: 0, app: first, path: page, skips: [] };
    const frame = f;
    // Every page load in the frame (launcher, sign-in page, back to the
    // launcher) resets "ready"; the launcher answers the ping, a sign-in
    // page can't (the message is addressed to the launcher's origin only).
    iframe.addEventListener('load', () => {
      frame.ready = false;
      frame.late = false;
      clearTimeout(frame.timer);
      frame.skips = [];
      try { iframe.contentWindow.postMessage({ type: 'oss:ping' }, launcherOrigin(id)); } catch { /* ignore */ }
      frame.timer = setTimeout(() => { frame.late = true; render(); }, CORNER_DELAY_MS);
      render();
    });
    frames.set(id, f);
    $('frames').append(iframe);
  }
  for (const [k, x] of frames) x.iframe.hidden = k !== id;
  history.replaceState(null, '', hubHash(id, f.app, f.path));
  render();
  f.iframe.focus();
}

function remove(id) {
  forgetIn(find(id));
  store.workspaces = store.workspaces.filter((w) => w.id !== id);
  const f = frames.get(id);
  if (f) { clearTimeout(f.timer); f.iframe.remove(); }
  frames.delete(id);
  if (store.current === id) store.current = store.workspaces[0]?.id || null;
  save();
  if (store.current) select(store.current);
  else { history.replaceState(null, '', location.pathname); render(); }
  broadcast();
  setUnread(id, 0);
}

// The front door answers /check/<id> with 204 for a workspace on this server
// and 404 otherwise; a 404 shows a message.
async function add(raw) {
  const id = String(raw || '').trim().toLowerCase().replace(new RegExp(`\\.${BASE.replace(/\./g, '\\.')}$`), '');
  if (!ID_RE.test(id)) return 'Use letters, numbers and dashes, like your-company.';
  if (!find(id)) {
    let res;
    try { res = await fetch(`/check/${encodeURIComponent(id)}`, { cache: 'no-store' }); } catch { return 'Could not reach the server. Check your connection.'; }
    if (res.status === 404) return `There's no workspace at ${id}.${BASE}. Check the address with your admin.`;
    if (!res.ok) return 'Something went wrong. Try again in a moment.';
    store.workspaces.push({ id, name: '', short: '', user: '' });
    save();
    broadcast();
  }
  select(id);
  return null;
}

// --- add dialog, corner menu ---------------------------------------------------------
function openAdd() {
  const f = $('add-dlg').querySelector('form[data-add]');
  f.reset();
  f.querySelector('.err').hidden = true;
  if (!$('add-dlg').open) $('add-dlg').showModal();
}
document.querySelectorAll('.suffix').forEach((s) => { s.textContent = `.${BASE}`; });
document.querySelectorAll('form[data-add]').forEach((form) => {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    const err = form.querySelector('.err');
    btn.disabled = true; err.hidden = true;
    const problem = await add(form.elements.id.value);
    btn.disabled = false;
    if (problem) { err.textContent = problem; err.hidden = false; return; }
    form.reset();
    if ($('add-dlg').open) $('add-dlg').close();
  });
});

function closeCorner() {
  $('corner-menu').hidden = true;
  $('corner-btn').setAttribute('aria-expanded', 'false');
}
$('corner-btn').addEventListener('click', () => {
  const open = $('corner-menu').hidden;
  $('corner-menu').hidden = !open;
  $('corner-btn').setAttribute('aria-expanded', String(open));
});
$('corner-add').addEventListener('click', () => { closeCorner(); openAdd(); });
document.addEventListener('click', (e) => { if (!e.target.closest('.corner')) closeCorner(); });
window.addEventListener('blur', closeCorner);

// Ctrl+1…9 while focus is in the hub itself (inside a launcher, the launcher
// forwards the same keys).
document.addEventListener('keydown', (e) => {
  if (isSkipKey(e)) { e.preventDefault(); openSkip(document.activeElement); return; }
  if (e.key === 'Escape') { closeCorner(); return; }
  if (!e.ctrlKey || e.altKey || e.metaKey) return;
  const m = /^Digit([1-9])$/.exec(e.code);
  const w = m && store.workspaces[Number(m[1]) - 1];
  if (w) { e.preventDefault(); select(w.id); }
});

// --- notifications ----------------------------------------------------
// One switch per device: notifications are on when the browser allows them
// and this device has a push subscription. Every hub tab reads the same
// subscription, and a tab that changes it or the sound tells the others.
// w.push: that workspace's device id and secret (to forget it when the
// workspace is removed). w.unread: unread Chat mentions there.
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const permission = () => (pushSupported() ? Notification.permission : 'unsupported');
let pushSub = null; // this device's PushSubscription while notifications are on
// Nothing is sent to launchers until it is known whether there's a subscription:
// "no subscription" makes a launcher forget this device.
let pushReady = false;
// The subscription couldn't be read: launchers are told nothing until it is.
let pushUnknown = false;
const PUSH_RETRY_MS = 30_000;
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('hub') : null;
const tellTabs = () => { try { tabs?.postMessage({ type: 'prefs' }); } catch { /* closed */ } };

async function vapidKey() {
  try {
    const r = await fetch('/vapid.json', { cache: 'no-store' });
    const k = r.ok ? (await r.json()).key : '';
    return typeof k === 'string' && /^[A-Za-z0-9_-]{80,100}$/.test(k) ? k : '';
  } catch { return ''; }
}
const keyBytes = (k) => Uint8Array.from(atob(k.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameKey = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((x, i) => x === b[i]);

// This device's subscription, or null when notifications are off. One made
// with an older platform key is replaced (the workspaces then register the
// new one).
async function currentSubscription() {
  if (!pushSupported() || permission() !== 'granted') return null;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return null;
  const key = await vapidKey();
  if (!key || sameKey(sub.options?.applicationServerKey, keyBytes(key))) return sub;
  await sub.unsubscribe().catch(() => {});
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
}
// A new subscription (or the current one), or null when the server has no
// platform key.
async function subscribe() {
  const key = await vapidKey();
  if (!key) return null;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub && sameKey(sub.options?.applicationServerKey, keyBytes(key))) return sub;
  if (sub) await sub.unsubscribe().catch(() => {});
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
}

// Reads the subscription; sets pushUnknown when that fails.
async function loadSubscription() {
  try {
    pushSub = await currentSubscription();
    pushUnknown = false;
  } catch (err) {
    console.warn('notifications:', err);
    pushUnknown = true;
  }
}

// Tries again to read the subscription, then tells every workspace.
let pushRetry = 0;
let pushChecking = false;
async function recheckPush() {
  clearTimeout(pushRetry);
  if (!pushUnknown || pushChecking) return;
  pushChecking = true;
  await loadSubscription();
  pushChecking = false;
  if (pushUnknown) pushRetry = setTimeout(recheckPush, PUSH_RETRY_MS);
  else sendPushAll();
}
window.addEventListener('online', recheckPush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') recheckPush(); });

// Another hub tab turned notifications or the sound on or off.
tabs?.addEventListener('message', async (e) => {
  if (e.data?.type !== 'prefs') return;
  store.sound = load().sound;
  await loadSubscription();
  if (pushUnknown) { clearTimeout(pushRetry); pushRetry = setTimeout(recheckPush, PUSH_RETRY_MS); }
  sendPushAll();
});

// Tell one workspace whether to use this device for notifications. While the
// subscription is unknown, only "off" is sent.
function sendPush(id) {
  const f = frames.get(id);
  if (!find(id) || !f?.ready || !pushReady) return;
  const granted = permission() === 'granted';
  if (granted && pushUnknown) return;
  const sub = granted ? pushSub : null;
  try {
    f.iframe.contentWindow.postMessage({ type: 'oss:push', permission: permission(), subscription: sub ? sub.toJSON() : null, sound: store.sound }, launcherOrigin(id));
  } catch { /* gone */ }
}
const sendPushAll = () => { for (const id of frames.keys()) sendPush(id); };

// Once per browser: removes each workspace's w.mute, and turns notifications
// off for the device when every workspace had it set.
const PUSH_MIGRATED_KEY = 'hub:push-switch';
async function migratePush() {
  try { if (localStorage.getItem(PUSH_MIGRATED_KEY)) return; } catch { return; }
  const allMuted = store.workspaces.length > 0 && store.workspaces.every((w) => w.mute === true);
  if (allMuted && pushSupported()) {
    try { await (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.unsubscribe(); } catch { /* ignore */ }
  }
  for (const w of store.workspaces) delete w.mute;
  save();
  try { localStorage.setItem(PUSH_MIGRATED_KEY, '1'); } catch { /* private window */ }
}

async function initPush() {
  await migratePush();
  await loadSubscription();
  if (pushUnknown) pushRetry = setTimeout(recheckPush, PUSH_RETRY_MS);
  pushReady = true;
  shareSound();
  sendPushAll();
  // Badges from the last session (the service worker keeps them up to date).
  for (const w of store.workspaces) setUnread(w.id, w.unread || 0, deskPart(w));
}

async function turnOn() {
  if (permission() === 'default' && navigator.userActivation?.isActive) {
    // The click in the launcher counts as a gesture here (Chrome, Edge).
    await Notification.requestPermission().catch(() => {});
  }
  if (permission() === 'granted') return finishOn();
  showNotifyDialog();
}
async function finishOn() {
  let sub = null;
  try { sub = await subscribe(); } catch (err) { console.warn('notifications:', err); }
  if (!sub) {
    showNotifyDialog("Notifications aren't available on this server yet.");
    return;
  }
  pushSub = sub;
  pushUnknown = false;
  if ($('notify-dlg').open) $('notify-dlg').close();
  sendPushAll();
  tellTabs();
}
async function turnOff() {
  let sub = pushSub;
  pushSub = null;
  pushUnknown = false;
  clearTimeout(pushRetry);
  sendPushAll();
  try { sub = sub || await (await navigator.serviceWorker.ready).pushManager.getSubscription(); } catch { /* ignore */ }
  if (sub) await sub.unsubscribe().catch(() => {});
  tellTabs();
}

// This device: its system, browser, and whether the hub runs as an installed app.
function deviceInfo() {
  const ua = navigator.userAgent;
  const ipad = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  const os = /Android/.test(ua) ? 'android'
    : /iP(hone|ad|od)/.test(ua) || ipad ? 'ios'
      : /Mac OS X/.test(ua) ? 'mac'
        : /Windows/.test(ua) ? 'windows' : 'other';
  const browser = /Edg\//.test(ua) ? 'edge'
    : /Firefox\//.test(ua) ? 'firefox'
      : /Chrome\//.test(ua) ? 'chrome'
        : /Safari\//.test(ua) ? 'safari' : 'other';
  return { os, browser, app: matchMedia('(display-mode: standalone)').matches };
}

const BROWSER_NAMES = { chrome: 'Chrome', edge: 'Edge', firefox: 'Firefox', safari: 'Safari' };
const SYSTEM_NAMES = { chrome: 'Google Chrome', edge: 'Microsoft Edge', firefox: 'Firefox', safari: 'Safari' };

// What to do when the browser blocked notifications: lead, groups of
// numbered steps ({title, steps: [[text, detail?]]}), note, and reload (the
// still-blocked line).
function blockedSteps() {
  const { os, browser, app } = deviceInfo();
  const name = BROWSER_NAMES[browser];
  const host = location.host;
  const phone = os === 'ios' || os === 'android';
  const key = os === 'mac' ? ' (⌘R)' : os === 'windows' || os === 'other' ? ' (Ctrl+R)' : '';
  const restart = phone && (app || os === 'ios') ? 'Close OSS Cloud and open it again' : `Reload this page${key}`;
  const reload = `Still blocked. ${restart}, then turn on notifications again.`;
  const back = { title: 'Then back here', steps: [[`${phone ? 'Tap' : 'Click'} Check again`, `Still blocked? ${restart}, then turn on notifications again.`]] };
  const blockedLead = `${name || 'Your browser'} is blocking notifications for this site. Do every step, in order:`;
  const offLead = 'Notifications are turned off for OSS Cloud. Do every step, in order:';
  const inBrowser = `First, in ${name || 'your browser'}`;
  if (os === 'ios') {
    return { lead: offLead, groups: [{ title: 'First, in the Settings app', steps: [['Notifications → OSS Cloud'], ['Turn on Allow Notifications']] }, back], reload };
  }
  if (os === 'android') {
    return app
      ? { lead: offLead, groups: [{ title: 'First, on your phone', steps: [['Hold the OSS Cloud icon, then tap App info'], ['Notifications → turn them on']] }, back], reload }
      : { lead: blockedLead, groups: [{ title: inBrowser, steps: [['Tap the icon to the left of the web address'], ['Permissions → turn on Notifications', 'Not there? Tap ⋮ → Settings → Site settings → Notifications, then allow this site.']] }, back], reload };
  }
  let steps;
  if (app && browser === 'chrome') steps = [['Click ⋮ at the top right of this window, then App info'], ['Turn on Notifications']];
  else if (app && browser === 'edge') steps = [['Click … at the top right of this window, then App info'], ['Turn on Notifications']];
  else if (app) steps = [];
  else if (browser === 'chrome') {
    steps = [
      ['Click the icon to the left of the web address', 'No address bar? Click ⋮ at the top right of this window, then App info.'],
      ['Turn on Notifications', `Not there? Open chrome://settings/content/notifications and set ${host} to Allow.`],
    ];
  } else if (browser === 'edge') {
    steps = [
      ['Click the icon to the left of the web address', 'No address bar? Click … at the top right of this window, then App info.'],
      ['Set Notifications to Allow', `Not there? Open edge://settings/content/notifications and set ${host} to Allow.`],
    ];
  } else if (browser === 'firefox') {
    steps = [
      ['Click the icon to the left of the web address'],
      ['Next to Send notifications: Blocked, click ×', `Not there? Open about:preferences#privacy, click Settings next to Notifications, and remove ${host}.`],
    ];
  } else if (browser === 'safari') steps = [['Safari → Settings → Websites'], ['Click Notifications on the left'], [`Set ${host} to Allow`]];
  else steps = [['Open your browser’s settings for this site'], ['Set Notifications to Allow']];
  const groups = steps.length ? [{ title: inBrowser, steps }] : [];
  const sysName = app && browser === 'safari' ? 'OSS Cloud' : SYSTEM_NAMES[browser];
  const first = groups.length ? 'Then' : 'First,';
  if (sysName && os === 'mac') groups.push({ title: `${first} on your Mac`, steps: [[`System Settings → Notifications → ${sysName}`, 'Turn on Allow notifications']] });
  if (sysName && os === 'windows') groups.push({ title: `${first} on Windows`, steps: [[`Settings → System → Notifications → ${sysName}`, 'Turn it on']] });
  groups.push(back);
  const note = !app && name && browser !== 'safari' ? `${name} shows notifications only while it’s open. You can close this tab.` : '';
  return { lead: steps.length ? blockedLead : offLead, groups, note, reload };
}

// Headed groups of step rows, numbered straight through.
function stepGroups(groups) {
  let n = 0;
  return groups.flatMap(({ title, steps }) => [
    el('h3', { text: title }),
    el('ol', { class: 'manage steps' }, steps.map(([text, detail]) => el('li', {}, [
      el('span', { class: 'ws mini plus' }, [String(++n)]),
      el('span', { class: 'who' }, [el('span', { text }), detail && el('small', { text: detail })]),
    ]))),
  ]);
}

function showNotifyDialog(problem) {
  const p = permission();
  const { os, app } = deviceInfo();
  const ios = os === 'ios' && !app;
  const blocked = !problem && p === 'denied';
  let hint = problem || '';
  if (!problem && p === 'unsupported') hint = ios
    ? 'On iPhone and iPad, add OSS Cloud to your Home Screen first (Share → Add to Home Screen), then open it from there.'
    : 'This browser can’t show notifications.';
  if (blocked) {
    const fix = blockedSteps();
    $('notify-fix-lead').textContent = fix.lead;
    $('notify-groups').replaceChildren(...stepGroups(fix.groups));
    hint = fix.note || '';
    $('notify-still').textContent = fix.reload;
  }
  $('notify-text').hidden = blocked;
  $('notify-fix').hidden = !blocked;
  $('notify-still').hidden = true;
  $('notify-on').hidden = p === 'unsupported' || p === 'denied' || Boolean(problem);
  $('notify-hint').textContent = hint;
  $('notify-hint').hidden = !hint;
  if (!$('notify-dlg').open) $('notify-dlg').showModal();
}
$('notify-on').addEventListener('click', async () => {
  if (permission() === 'default') await Notification.requestPermission().catch(() => {});
  if (permission() === 'granted') finishOn();
  else showNotifyDialog();
});
$('notify-check').addEventListener('click', () => {
  if (permission() === 'granted') finishOn();
  else if (permission() === 'denied') $('notify-still').hidden = false;
  else showNotifyDialog();
});
// The person changes the permission in the browser while the dialog is open.
if (pushSupported() && navigator.permissions?.query) {
  navigator.permissions.query({ name: 'notifications' }).then((status) => {
    status.addEventListener('change', () => {
      if ($('notify-dlg').open && !$('notify-fix').hidden) showNotifyDialog();
    });
  }).catch(() => {});
}

// Removing a workspace: it stops pushing to this device. Called from outside
// its sign-in gate, with the device's secret. no-cors: the answer isn't
// read.
function forgetIn(w) {
  if (!w?.push) return;
  fetch(`${launcherOrigin(w.id)}/push/forget`, {
    method: 'POST', mode: 'no-cors', keepalive: true, credentials: 'omit',
    body: JSON.stringify({ id: w.push.id, secret: w.push.secret }),
  }).catch(() => {});
}

// Unread counts per workspace, shared with the service worker (which updates
// them when a push arrives) through the Cache API; the app icon shows the sum.
const BADGE_CACHE = 'hub-badges';
// The sound setting, where the service worker can read it (it has no
// localStorage). audioOk: the browser lets this page play sound, which it
// only does once the person has clicked or typed somewhere in it (inside a
// workspace counts). Until then the service worker also shows the OS
// notification, so a message still makes a sound.
let audioOk = false;
async function shareSound() {
  try { await (await caches.open(BADGE_CACHE)).put('/prefs', new Response(JSON.stringify({ sound: store.sound, audioOk }))); } catch { /* ignore */ }
}
const audioCheck = setInterval(() => {
  if (!navigator.userActivation?.hasBeenActive) return;
  clearInterval(audioCheck);
  audioOk = true;
  shareSound();
}, 1500);

// A short, soft two-note chime made in the page (no audio file). Only while
// this window is the one in use: otherwise the OS notification makes the
// sound, if any.
let audio = null;
function chime() {
  if (!store.sound || !audioOk || !document.hasFocus()) return;
  try {
    audio = audio || new AudioContext();
    if (audio.state === 'suspended') audio.resume();
    const now = audio.currentTime;
    [[660, 0], [880, 0.12]].forEach(([freq, at]) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, now + at);
      gain.gain.linearRampToValueAtTime(0.06, now + at + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.25);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.27);
    });
  } catch { /* no audio: the toast still shows */ }
}
// A workspace's open Help desk tickets: its number less Chat's part.
const deskPart = (w) => (Number.isInteger(w.chat) ? Math.max(0, (w.unread || 0) - w.chat) : 0);
// n: the workspace's number; desk: its Help desk part, kept for the service
// worker, which only gets Chat's part with a push.
async function setUnread(id, n, desk = 0) {
  try {
    const c = await caches.open(BADGE_CACHE);
    const r = await c.match('/badges');
    const all = r ? await r.json() : {};
    if (n > 0) all[id] = n; else delete all[id];
    for (const k of Object.keys(all)) if (!find(k)) delete all[k];
    await c.put('/badges', new Response(JSON.stringify(all)));
    const rd = await c.match('/desk');
    const desks = rd ? await rd.json() : {};
    if (desk > 0) desks[id] = desk; else delete desks[id];
    for (const k of Object.keys(desks)) if (!find(k)) delete desks[k];
    await c.put('/desk', new Response(JSON.stringify(desks)));
    const sum = Object.values(all).reduce((a, b) => a + b, 0);
    if ('setAppBadge' in navigator) await (sum ? navigator.setAppBadge(sum) : navigator.clearAppBadge());
  } catch { /* no badge support */ }
}

async function closeNotifications(tag) {
  try {
    const reg = await navigator.serviceWorker.ready;
    for (const n of await reg.getNotifications({ tag })) n.close();
  } catch { /* ignore */ }
}

// Open a workspace at an app's page (a notification was clicked).
function openIn(id, app, path) {
  if (!find(id) || !/^[a-z]{2,20}$/.test(app || '')) return;
  select(id);
  const f = frames.get(id);
  const msg = { type: 'oss:open', app, path: typeof path === 'string' ? path : '' };
  if (f?.ready) {
    try { f.iframe.contentWindow.postMessage(msg, launcherOrigin(id)); } catch { /* gone */ }
  } else if (f) {
    f.pendingOpen = msg; // sent once its launcher says it's ready
  }
}
// --- in-app notifications (toasts) ----------------------------------------------------
// Drawn by the hub on top of every workspace and app, so they show whatever is
// open. The service worker sends them while a hub window is in front (and
// then skips the OS notification where the browser allows that).
const TOAST_MS = 7000;
const MAX_TOASTS = 3;
function showToast(n) {
  const w = find(n.ws);
  if (!w || typeof n.title !== 'string') return;
  const box = $('toasts');
  const tag = typeof n.tag === 'string' ? n.tag.slice(0, 120) : '';
  // A newer one for the same conversation replaces the old one.
  if (tag) for (const old of box.querySelectorAll('.toast')) if (old.dataset.tag === tag) old.remove();
  const t = el('div', { class: 'toast', 'data-tag': tag || null });
  let timer = 0;
  const dismiss = () => { clearTimeout(timer); t.classList.add('out'); setTimeout(() => t.remove(), 200); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(dismiss, TOAST_MS); };
  t.append(
    el('button', {
      type: 'button', class: 'main',
      onclick: () => { dismiss(); if (tag) closeNotifications(tag); openIn(w.id, n.app, n.path); },
    }, [
      badge(w),
      el('span', { class: 'txt' }, [el('strong', { text: n.title.slice(0, 120) }), el('span', { class: 'body', text: String(n.body || '').slice(0, 200) })]),
    ]),
    el('button', { type: 'button', class: 'x', 'aria-label': 'Dismiss', text: '×', onclick: dismiss }),
  );
  // Stays while the pointer or keyboard focus is on it.
  t.addEventListener('pointerenter', () => clearTimeout(timer));
  t.addEventListener('pointerleave', arm);
  t.addEventListener('focusin', () => clearTimeout(timer));
  t.addEventListener('focusout', arm);
  box.prepend(t);
  while (box.children.length > MAX_TOASTS) box.lastElementChild.remove();
  arm();
  chime();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.type === 'oss:toast' && typeof d.ws === 'string') showToast(d);
    if (d.type === 'oss:open' && typeof d.ws === 'string') openIn(d.ws, d.app, d.path);
    // count: the workspace's number; chat: Chat's part (an older service
    // worker sends only Chat's part as count).
    if (d.type === 'oss:unread' && typeof d.ws === 'string' && find(d.ws) && Number.isInteger(d.count)) {
      const w = find(d.ws);
      if (Number.isInteger(d.chat)) { w.unread = d.count; w.chat = d.chat; } else { w.unread = d.count + deskPart(w); w.chat = d.count; }
      save(); broadcast();
      // Asks the workspace's launcher to report its live count again.
      const f = frames.get(d.ws);
      if (f?.ready) try { f.iframe.contentWindow.postMessage({ type: 'oss:unread-sync' }, launcherOrigin(d.ws)); } catch { /* gone */ }
    }
  });
}

// --- skip links --------------------------------------------------
// One menu for the whole window: the open workspace's skip links (its
// launcher's, which follow the app open in it), then the hub's own. Using a
// workspace's link focuses its frame and asks its launcher to do the rest.
let skipActions = [];
let skipKey = '';
const SKIP_TIP = `Tip: press ${/Mac|iPhone|iPad/.test(navigator.platform) ? 'Option' : 'Alt'}+/ to open this menu`;
function renderSkip() {
  const w = find(store.current);
  const f = w && frames.get(w.id);
  const items = [];
  if (!w) {
    items.push({ text: 'Skip to main content', go: () => $('welcome-id').focus() });
  } else if (f?.ready && f.skips.length) {
    for (const text of f.skips) {
      items.push({ text, go: () => {
        f.iframe.focus();
        try { f.iframe.contentWindow.postMessage({ type: 'oss:skip-go', text }, launcherOrigin(w.id)); } catch { /* gone */ }
      } });
    }
  } else {
    // A sign-in page, or a launcher still loading.
    items.push({ text: `Skip to ${labelOf(w)}`, go: () => f?.iframe.focus() });
  }
  const toast = $('toasts').querySelector('.toast .main');
  if (toast) items.push({ text: 'Skip to notifications', go: () => toast.isConnected && toast.focus() });
  if (!$('corner').hidden) items.push({ text: 'Skip to workspace switcher', go: () => $('corner-btn').focus() });
  skipActions = items;
  // Rebuilt only when the links change, so a link that has focus keeps it.
  const key = items.map((x) => x.text).join('\n');
  if (key === skipKey) return;
  skipKey = key;
  const list = $('skip-list');
  const at = [...list.querySelectorAll('a')].indexOf(document.activeElement);
  list.replaceChildren(
    ...items.map((x, i) => el('li', {}, el('a', { href: '#', 'data-i': String(i), text: x.text }))),
    el('li', { class: 'skip-tip', text: SKIP_TIP }),
  );
  if (at >= 0) list.querySelectorAll('a')[Math.min(at, items.length - 1)].focus();
}

// Alt+/ (Option+/ on a Mac) opens the menu from anywhere, text fields
// included (on a Mac that key would otherwise type ÷); a launcher passes the
// key on from its own page and its apps (oss:skip-open). Escape in the menu
// puts focus back where it was: in a workspace's frame, the frame keeps its
// own focus, so that lands back in the app too.
const isSkipKey = (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'Slash';
let skipReturn = null;
function openSkip(from) {
  renderSkip();
  const first = $('skip-list').querySelector('a');
  if (!first) return;
  skipReturn = from && from !== document.body && from !== document.documentElement ? from : null;
  first.focus();
}
$('skip').addEventListener('focusout', (e) => { if (!$('skip').contains(e.relatedTarget)) skipReturn = null; });
// render() runs before the corner's state is final; draw after it.
let skipQueued = false;
function renderSkipSoon() {
  if (skipQueued) return;
  skipQueued = true;
  queueMicrotask(() => { skipQueued = false; renderSkip(); });
}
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
    const back = skipReturn;
    skipReturn = null;
    if (back?.isConnected) {
      back.focus();
      // Focusing a frame doesn't reach the element inside it (two frames
      // down, in an app): its launcher puts that back itself.
      const id = [...frames.keys()].find((k) => frames.get(k).iframe === back);
      if (id) try { back.contentWindow.postMessage({ type: 'oss:skip-back' }, launcherOrigin(id)); } catch { /* gone */ }
    } else document.activeElement?.blur();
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
new MutationObserver(renderSkipSoon).observe($('toasts'), { childList: true });

// --- start ----------------------------------------------------------------------
(async function main() {
  // hub.example.com/#acme opens (and if needed adds) that workspace: a link
  // an admin can send new people.
  // #acme/crm/settings/accounts: the app and page that were open before a
  // reload (the hub's address follows them, oss:app), or a notification's
  // page when no hub window was open. Only the workspace id is decoded; the
  // page stays as it is (the launcher checks it, appPath).
  const [, rawId = '', rawApp = '', rawPath = ''] = /^#([^/]*)(?:\/([a-z]{2,20})(\/.*)?)?/.exec(location.hash) || [];
  let wanted = '';
  try { wanted = decodeURIComponent(rawId).toLowerCase(); } catch { /* not an id */ }
  // (No such workspace: start as usual.)
  if (wanted && !find(wanted) && ID_RE.test(wanted)) await add(wanted);
  const start = find(wanted) ? wanted : store.current && find(store.current) ? store.current : store.workspaces[0]?.id;
  // A new frame opens the page from the launcher's own address; one already
  // made (a workspace just added) is told once its launcher is ready.
  if (start && start === wanted && rawApp) {
    if (frames.has(start)) openIn(start, rawApp, rawPath); else select(start, rawApp, rawPath);
  } else if (start) select(start); else render();
  if (!start) $('welcome-id').focus();
  initPush();
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
