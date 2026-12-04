// Service worker: makes the hub installable (one app on the dock / home
// screen for every workspace) and lets it open offline. The workspaces
// themselves load in frames from their own sites and aren't cached here.
// Bump VERSION whenever a file below changes.
'use strict';

const VERSION = 'hub-v24';
const SHELL = ['/', '/hub.js', '/appearance.js', '/tokens.css', '/hub.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Shell: network first, cache when offline.
// /check/* and /vapid.json are always live.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/check/') || url.pathname === '/vapid.json') return;
  event.respondWith((async () => {
    try {
      // (A navigation request can't take options.)
      const res = await (event.request.mode === 'navigate' ? fetch(event.request) : fetch(event.request, { cache: 'no-cache' }));
      if (res.ok) (await caches.open(VERSION)).put(event.request, res.clone());
      return res;
    } catch {
      return (await caches.match(event.request, { ignoreSearch: true })) || caches.match('/');
    }
  })());
});

// --- notifications ---------------------------------------------
// Each workspace's notify service sends Web Push here:
//   {v:1, ws, kind:'message', app, title, body, tag, path, badge?}
// Every push shows something: a toast in a hub window that's in use, else an
// OS notification.
const WS_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const APP_RE = /^[a-z]{2,20}$/;
const PATH_RE = /^\/[A-Za-z0-9_\-/]{0,300}$/;

// Unread counts per workspace, shared with the page (hub.js setUnread).
// chat: Chat's part from a push; the workspace's number adds its Help desk
// part (/desk, kept by the page). Returns that number.
async function setChatUnread(ws, chat) {
  let n = chat;
  try {
    const c = await caches.open('hub-badges');
    const rd = await c.match('/desk');
    const desk = (rd ? await rd.json() : {})[ws];
    if (Number.isInteger(desk) && desk > 0) n += desk;
    const r = await c.match('/badges');
    const all = r ? await r.json() : {};
    if (n > 0) all[ws] = n; else delete all[ws];
    await c.put('/badges', new Response(JSON.stringify(all)));
    const sum = Object.values(all).reduce((a, b) => a + b, 0);
    if ('setAppBadge' in self.navigator) await (sum ? self.navigator.setAppBadge(sum) : self.navigator.clearAppBadge());
  } catch { /* no badge support */ }
  return n;
}

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { /* not ours */ }
  const ws = WS_RE.test(d.ws || '') ? d.ws : '';
  const text = (s, n) => String(s || '').slice(0, n);
  event.waitUntil((async () => {
    if (ws && Number.isInteger(d.badge) && d.badge >= 0) {
      const count = await setChatUnread(ws, d.badge);
      for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'oss:unread', ws, count, chat: d.badge });
    }
    const n = {
      ws,
      app: APP_RE.test(d.app || '') ? d.app : '',
      path: PATH_RE.test(d.path || '') ? d.path : '',
      title: text(d.title, 120) || 'OSS Cloud',
      body: text(d.body, 200),
      tag: typeof d.tag === 'string' ? d.tag.slice(0, 120) : '',
    };
    // A hub window on screen shows it as a toast, on top of whatever app is
    // open. If that window is also the one in use, the OS notification is
    // skipped in Chromium; Safari and Firefox get both.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const shown = wins.filter((c) => c.visibilityState === 'visible');
    if (ws) for (const c of shown) c.postMessage({ type: 'oss:toast', ...n });
    // Sound: the person's setting (on unless turned off). A hub window in use
    // plays its own chime with the toast, but only once the browser lets it
    // (after a click there); until then the OS notification brings the sound.
    let prefs = {};
    try { prefs = (await (await (await caches.open('hub-badges')).match('/prefs'))?.json()) || {}; } catch { /* defaults */ }
    const sound = prefs.sound !== false;
    const chimed = sound && prefs.audioOk === true;
    const chromium = /\b(Chrome|Chromium|Edg)\//.test(self.navigator.userAgent);
    const inUse = shown.some((c) => c.focused);
    if (ws && chromium && inUse && (chimed || !sound)) return;
    await self.registration.showNotification(n.title, {
      body: n.body,
      tag: n.tag || undefined,
      renotify: Boolean(n.tag),
      silent: !sound || (inUse && chimed),
      icon: '/icons/icon-192.png',
      timestamp: Date.now(),
      data: { ws: n.ws, app: n.app, path: n.path },
    });
  })());
});

// Click: bring the hub forward (or open it) at that workspace and page.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { ws, app, path } = event.notification.data || {};
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((c) => new URL(c.url).origin === self.location.origin);
    if (win) {
      await win.focus().catch(() => {});
      if (ws && app) win.postMessage({ type: 'oss:open', ws, app, path });
      return;
    }
    await self.clients.openWindow(ws && app ? `/#${ws}/${app}${path || ''}` : '/');
  })());
});

// The push service replaced the subscription. Make a new one with the same
// key; each workspace registers it the next time the hub opens it (the old
// one's pushes fail, and notify forgets it).
self.addEventListener('pushsubscriptionchange', (event) => {
  const key = event.oldSubscription?.options?.applicationServerKey;
  if (!key) return;
  event.waitUntil(self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch(() => {}));
});
