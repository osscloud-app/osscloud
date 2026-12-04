// Service worker: makes the launcher installable and lets the shell open
// offline. Bump VERSION whenever a shell file changes.
'use strict';

const VERSION = 'launcher-v66';
const SHELL = [
  '/',
  '/app.js',
  '/app-icons.js',
  '/rail.js',
  '/ical.js',
  '/celebrate.js',
  '/phone.js',
  '/phone.css',
  '/boot.js',
  '/appearance.js',
  '/tokens.css',
  '/styles.css',
  '/icons.css',
  '/apps.json',
  '/home.json',
  '/backdrops/dusk.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
];
// Always live: identity, config, health, Authentik's outpost endpoints, and
// the home page's photos, weather and announcements, and notification
// registration (the browser's own cache handles images). Share links
// (/notetaker-share*) are never cached. /.oss/ is the front door's (a11y.js,
// served no-cache).
const NETWORK_ONLY = [/^\/\.oss\//, /^\/me\.json$/, /^\/config\.json$/, /^\/health\//, /^\/outpost\.goauthentik\.io\//,
  /^\/photos\.json$/, /^\/photos\//, /^\/unsplash\//, /^\/weather\//, /^\/announcements$/, /^\/people$/, /^\/appearance$/, /^\/rail$/, /^\/branding$/, /^\/sales-setup$/, /^\/start$/, /^\/meetings$/, /^\/calendars$/, /^\/celebrate$/, /^\/push\//, /^\/notetaker\//, /^\/notetaker-share/];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // Individually, so one failed asset doesn't abort the whole install.
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(url, { credentials: 'same-origin', redirect: 'manual' });
        if (res.ok && res.type === 'basic') await cache.put(url, res);
      } catch { /* offline during install: cached on next visit */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

const cacheable = (res) => res && res.ok && res.type === 'basic';

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (NETWORK_ONLY.some((re) => re.test(url.pathname))) return;

  // Navigations: network first so forward-auth can redirect to sign-in;
  // fall back to the cached shell when offline.
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (cacheable(res)) (await caches.open(VERSION)).put('/', res.clone());
        return res;
      } catch {
        return (await caches.match('/')) || Response.error();
      }
    })());
    return;
  }

  // Shell assets: network first, the cache only when offline.
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await fetch(req, { redirect: 'manual', cache: 'no-cache' });
      if (cacheable(res)) cache.put(req, res.clone());
      return res;
    } catch {
      return (await cache.match(req, { ignoreSearch: true })) || Response.error();
    }
  })());
});
