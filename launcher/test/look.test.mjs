// stack/brand/look/look.js in a fake page: what it writes for
// each app, when, and which messages it takes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../../stack/brand/look/look.js', import.meta.url), 'utf8');
const LAUNCHER = 'https://apps.acme.example.com';

function page({ app, cookie = '', framed = false, storage = {}, fetchOk = true, deviceLight = true, classes = [], ask = false, answer = null } = {}) {
  const ls = new Map(Object.entries(storage));
  const listeners = {};
  const posted = [];
  const fetches = [];
  const events = [];
  const channels = [];
  const mediaListeners = [];
  const attrs = {};
  const parent = { postMessage: (m, o) => posted.push([m, o]) };
  const win = {
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
    },
    addEventListener: (t, f) => { (listeners[t] ||= []).push(f); },
    fetch: (url, o) => {
      fetches.push([url, o]);
      if (url === '/.oss-brand/appearance') {
        const a = typeof answer === 'function' ? answer() : answer;
        return Promise.resolve({ ok: a !== null, json: () => Promise.resolve(a) });
      }
      return Promise.resolve({ ok: fetchOk });
    },
    dispatchEvent: (e) => { events.push(e); return true; },
    StorageEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    BroadcastChannel: class {
      constructor(name) { this.name = name; this.sent = []; this.closed = false; channels.push(this); }
      postMessage(m) { this.sent.push(m); }
      close() { this.closed = true; }
    },
    matchMedia: (q) => ({
      matches: q === '(prefers-color-scheme: light)' ? deviceLight : q === '(prefers-color-scheme: dark)' ? !deviceLight : false,
      addEventListener: (t, f) => mediaListeners.push(f),
    }),
    location: { href: 'https://app.acme.example.com/x' },
  };
  win.window = win;
  win.parent = framed ? parent : win;
  const cls = new Set(classes);
  const classList = { contains: (c) => cls.has(c), add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)) };
  const documentElement = { setAttribute: (k, v) => { attrs[k] = v; }, dataset: {}, classList };
  const bodyAttrs = {};
  const body = { setAttribute: (k, v) => { bodyAttrs[k] = v; }, removeAttribute: (k) => { delete bodyAttrs[k]; } };
  win.document = {
    cookie, documentElement, body, hidden: false,
    currentScript: { dataset: framed ? { launcher: LAUNCHER } : {} },
  };
  const ctx = vm.createContext(win);
  vm.runInContext(SRC.replace('{{placeholder "http.vars.oss_app"}}', app).replace('{{placeholder "http.vars.oss_look_ask"}}', ask ? '1' : ''), ctx);
  const fire = (t, e = {}) => (listeners[t] || []).forEach((f) => f(e));
  return { ls, attrs, posted, fetches, events, channels, fire, win, parent, documentElement, cls, bodyAttrs, mediaListeners };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

test('it sets data-oss-appearance from the cookie, for every app', () => {
  for (const app of ['chat', 'crm', 'invoice', 'nothing']) {
    assert.equal(page({ app, cookie: 'a=1; oss_appearance=dark.100; b=2' }).attrs['data-oss-appearance'], 'dark');
  }
  assert.equal(page({ app: 'chat' }).attrs['data-oss-appearance'], undefined);
});

test("each app's own setting, in the form it stores it", () => {
  const cases = {
    crm: ['persistedColorSchemeState', '"Dark"', '"System"'],
    booking: ['app-theme', 'dark', 'system'],
    pm: ['theme', 'dark', 'system'],
    tables: ['theme', 'dark', 'system'],
    helpdesk: ['vueuse-color-scheme', 'dark', 'auto'],
    flows: ['N8N_THEME', 'dark', 'system'],
    vault: ['global_theming_selection', '"dark"', '"system"'],
    status: ['mode-watcher-mode', 'dark', 'system'],
    auth: ['theme', 'dark', 'auto'],
  };
  for (const [app, [key, dark, auto]] of Object.entries(cases)) {
    assert.equal(page({ app, cookie: 'oss_appearance=dark.100' }).ls.get(key), dark, app);
    assert.equal(page({ app, cookie: 'oss_appearance=auto.100' }).ls.get(key), auto, app);
  }
  assert.equal(page({ app: 'auth', cookie: 'oss_appearance=light.5' }).documentElement.dataset.themeChoice, 'light');
});

test('the last change wins: written once per choice, never over a later change in the app', () => {
  const p = page({ app: 'flows', cookie: 'oss_appearance=dark.100' });
  assert.equal(p.ls.get('N8N_THEME'), 'dark');
  assert.equal(p.ls.get('oss:look-applied'), '100');
  // The person switches n8n to light in n8n itself, then the page loads again.
  const again = page({ app: 'flows', cookie: 'oss_appearance=dark.100', storage: Object.fromEntries(p.ls) });
  again.ls.set('N8N_THEME', 'light');
  const third = page({ app: 'flows', cookie: 'oss_appearance=dark.100', storage: Object.fromEntries(again.ls) });
  assert.equal(third.ls.get('N8N_THEME'), 'light');
  // A new choice in the launcher wins again.
  const fourth = page({ app: 'flows', cookie: 'oss_appearance=auto.101', storage: Object.fromEntries(third.ls) });
  assert.equal(fourth.ls.get('N8N_THEME'), 'system');
});

test('never chosen (at 0), or no cookie: nothing of the app is touched', () => {
  assert.equal(page({ app: 'pm', cookie: 'oss_appearance=auto.0' }).ls.size, 0);
  assert.equal(page({ app: 'pm' }).ls.size, 0);
});

test('bad cookies are ignored', () => {
  for (const cookie of ['oss_appearance=blue.100', 'oss_appearance=dark', 'oss_appearance=dark.-1', 'xoss_appearance=dark.100', 'oss_appearance=dark.100x']) {
    const p = page({ app: 'pm', cookie });
    assert.equal(p.ls.size, 0, cookie);
    assert.equal(p.attrs['data-oss-appearance'], undefined, cookie);
  }
});

test('apps set on their server (Chat, Invoices, Email marketing) get only the attribute', () => {
  for (const app of ['chat', 'invoice', 'marketing']) {
    const p = page({ app, cookie: 'oss_appearance=dark.100' });
    assert.deepEqual([...p.ls.keys()], [], app);
  }
  // Social keeps only the record, for its live switch.
  assert.deepEqual([...page({ app: 'social', cookie: 'oss_appearance=dark.100' }).ls.entries()], [['oss:look-applied', '100']]);
});

test("Sign: its own theme endpoint, System as null, counted only once it worked", async () => {
  const p = page({ app: 'sign', cookie: 'oss_appearance=auto.100' });
  assert.equal(p.fetches.length, 1);
  assert.equal(p.fetches[0][0], '/api/theme');
  assert.deepEqual(JSON.parse(p.fetches[0][1].body), { theme: null });
  await settle(); await settle();
  assert.equal(p.ls.get('oss:look-applied'), '100');
  const failed = page({ app: 'sign', cookie: 'oss_appearance=dark.100', fetchOk: false });
  assert.deepEqual(JSON.parse(failed.fetches[0][1].body), { theme: 'dark' });
  await settle(); await settle();
  assert.equal(failed.ls.has('oss:look-applied'), false);
});

test('in the frame: says hello to the launcher, takes oss:look only from it', () => {
  const p = page({ app: 'pm', framed: true });
  assert.equal(JSON.stringify(p.posted), JSON.stringify([[{ type: 'oss:look-ready' }, LAUNCHER]]));
  p.fire('message', { source: p.parent, origin: 'https://evil.example', data: { type: 'oss:look', mode: 'dark', at: 5 } });
  p.fire('message', { source: {}, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 5 } });
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'evil', at: 5 } });
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: '5' } });
  assert.equal(p.ls.size, 0);
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 5 } });
  assert.equal(p.ls.get('theme'), 'dark');
  assert.equal(p.attrs['data-oss-appearance'], 'dark');
});

test("in its own tab: no messages taken, and a change shows when the tab's back", () => {
  const p = page({ app: 'pm', cookie: 'oss_appearance=light.10' });
  assert.equal(p.posted.length, 0);
  p.win.document.cookie = 'oss_appearance=dark.11';
  p.fire('visibilitychange');
  assert.equal(p.attrs['data-oss-appearance'], 'dark');
  assert.equal(p.ls.get('theme'), 'dark');
});

test('a change while the app is open: the app is told with a storage event for its own key', () => {
  const p = page({ app: 'crm', framed: true, cookie: 'oss_appearance=light.10' });
  assert.equal(p.events.length, 1); // the first write, before the app starts: nobody listens
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 11 } });
  const e = p.events.at(-1);
  assert.deepEqual([e.type, e.key, e.oldValue, e.newValue], ['storage', 'persistedColorSchemeState', '"Light"', '"Dark"']);
  assert.equal(e.storageArea, p.win.localStorage);
  // Nothing for look.js's own bookkeeping key, and nothing when the value didn't change.
  assert.ok(p.events.every((x) => x.key !== 'oss:look-applied'));
  p.ls.set('persistedColorSchemeState', '"Dark"');
  const n = p.events.length;
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 12 } });
  assert.equal(p.events.length, n);
});

test("Sign: once its theme is saved, its open page is told on its own theme channel", async () => {
  const p = page({ app: 'sign', cookie: 'oss_appearance=dark.100' });
  await settle(); await settle();
  assert.equal(p.channels.length, 1);
  assert.equal(p.channels[0].name, 'remix-themes-channel');
  assert.deepEqual(JSON.parse(JSON.stringify(p.channels[0].sent)), [{ theme: 'dark', definedBy: 'USER' }]);
  assert.equal(p.channels[0].closed, true);
  // Auto is its system theme, the device's light or dark now.
  const auto = page({ app: 'sign', cookie: 'oss_appearance=auto.100', deviceLight: false });
  await settle(); await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(auto.channels[0].sent)), [{ theme: 'dark', definedBy: 'SYSTEM' }]);
  // Not saved: not told.
  const failed = page({ app: 'sign', cookie: 'oss_appearance=light.100', fetchOk: false });
  await settle(); await settle();
  assert.equal(failed.channels.length, 0);
});

test("Links: ui.theme in Shlink's saved settings, its other settings kept; Auto removes it", () => {
  const saved = JSON.stringify({ realTimeUpdates: { enabled: false }, ui: { theme: 'dark' }, visits: { defaultInterval: 'last7Days' } });
  const light = JSON.parse(page({ app: 'links', cookie: 'oss_appearance=light.100', storage: { 'shlink.settings': saved } }).ls.get('shlink.settings'));
  assert.deepEqual(light, { realTimeUpdates: { enabled: false }, ui: { theme: 'light' }, visits: { defaultInterval: 'last7Days' } });
  const auto = JSON.parse(page({ app: 'links', cookie: 'oss_appearance=auto.100', storage: { 'shlink.settings': saved } }).ls.get('shlink.settings'));
  assert.deepEqual(auto, { realTimeUpdates: { enabled: false }, ui: {}, visits: { defaultInterval: 'last7Days' } });
  // Nothing saved yet, or something unreadable: only the theme is written.
  assert.deepEqual(JSON.parse(page({ app: 'links', cookie: 'oss_appearance=dark.100' }).ls.get('shlink.settings')), { ui: { theme: 'dark' } });
  assert.deepEqual(JSON.parse(page({ app: 'links', cookie: 'oss_appearance=dark.100', storage: { 'shlink.settings': '[1' } }).ls.get('shlink.settings')), { ui: { theme: 'dark' } });
});

test("Links: a choice marked applied under the shared key is still written, then kept under its own", () => {
  const storage = { 'oss:look-applied': '100', 'shlink.settings': JSON.stringify({ ui: { theme: 'dark' } }) };
  const p = page({ app: 'links', cookie: 'oss_appearance=light.100', storage });
  assert.deepEqual(JSON.parse(p.ls.get('shlink.settings')), { ui: { theme: 'light' } });
  assert.equal(p.ls.get('oss:look-applied:links'), '100');
  // The person then picks dark in Links itself: the same choice isn't written again.
  p.ls.set('shlink.settings', JSON.stringify({ ui: { theme: 'dark' } }));
  const again = page({ app: 'links', cookie: 'oss_appearance=light.100', storage: Object.fromEntries(p.ls) });
  assert.deepEqual(JSON.parse(again.ls.get('shlink.settings')), { ui: { theme: 'dark' } });
});

test("Links: a change while it's open sets data-theme on <html>, as its own switch does", () => {
  const p = page({ app: 'links', framed: true, cookie: 'oss_appearance=light.10', deviceLight: false });
  assert.equal(p.attrs['data-theme'], undefined); // at load Shlink applies its own setting
  const look = (mode, at) => p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode, at } });
  look('dark', 11);
  assert.equal(p.attrs['data-theme'], 'dark');
  look('auto', 12);
  assert.equal(p.attrs['data-theme'], 'dark'); // the device is dark
  assert.deepEqual(JSON.parse(p.ls.get('shlink.settings')), { ui: {} });
});

test("Tables: a change while it's open is a storage event for next-themes' theme", () => {
  const p = page({ app: 'tables', framed: true, cookie: 'oss_appearance=light.10' });
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'auto', at: 11 } });
  const e = p.events.at(-1);
  assert.deepEqual([e.type, e.key, e.oldValue, e.newValue], ['storage', 'theme', 'light', 'system']);
});

test("Tables: a choice marked applied under the shared key is still written, then kept under its own", () => {
  const p = page({ app: 'tables', cookie: 'oss_appearance=light.100', storage: { 'oss:look-applied': '100', theme: 'dark' } });
  assert.equal(p.ls.get('theme'), 'light');
  assert.equal(p.ls.get('oss:look-applied:tables'), '100');
  // The person then picks dark in Tables itself: the same choice isn't written again.
  p.ls.set('theme', 'dark');
  assert.equal(page({ app: 'tables', cookie: 'oss_appearance=light.100', storage: Object.fromEntries(p.ls) }).ls.get('theme'), 'dark');
});

test("Social: the choice it loaded with isn't applied again when the launcher or the tab's focus repeats it", () => {
  const p = page({ app: 'social', framed: true, cookie: 'oss_appearance=dark.10' });
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 10 } });
  p.fire('focus');
  assert.equal(p.attrs['data-theme'], undefined); // what its server rendered stays
  // Its next page load: the same.
  const again = page({ app: 'social', cookie: 'oss_appearance=dark.10', storage: Object.fromEntries(p.ls) });
  again.fire('focus');
  assert.equal(again.attrs['data-theme'], undefined);
});

test("Social: a change while it's open sets data-theme and the dark class on <html>, as its own switch does", () => {
  const p = page({ app: 'social', framed: true, cookie: 'oss_appearance=light.10', deviceLight: false });
  assert.equal(p.attrs['data-theme'], undefined); // at load its server renders its own setting
  assert.equal(p.cls.has('dark'), false);
  const look = (mode, at) => p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode, at } });
  look('dark', 11);
  assert.equal(p.attrs['data-theme'], 'dark');
  assert.equal(p.cls.has('dark'), true);
  look('light', 12);
  assert.equal(p.attrs['data-theme'], 'light');
  assert.equal(p.cls.has('dark'), false);
  look('auto', 13);
  assert.equal(p.attrs['data-theme'], 'system');
  assert.equal(p.cls.has('dark'), true); // the device is dark
  // An older choice than the one taken changes nothing.
  look('light', 12);
  assert.equal(p.attrs['data-theme'], 'system');
  assert.deepEqual([...p.ls.keys()], ['oss:look-applied']);
  const light = page({ app: 'social', framed: true, cookie: 'oss_appearance=dark.10', classes: ['dark'], deviceLight: true });
  light.fire('message', { source: light.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'auto', at: 11 } });
  assert.equal(light.cls.has('dark'), false);
});

test("n8n: a change while it's open sets its body's data-theme, as its own switch does", () => {
  const p = page({ app: 'flows', framed: true, cookie: 'oss_appearance=light.10' });
  assert.equal(p.bodyAttrs['data-theme'], undefined); // at load n8n applies its own setting
  const look = (mode, at) => p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode, at } });
  look('dark', 11);
  assert.equal(p.bodyAttrs['data-theme'], 'dark');
  look('auto', 12);
  assert.equal('data-theme' in p.bodyAttrs, false);
  assert.equal(p.ls.get('N8N_THEME'), 'system');
});

test("Passwords: a change while it's open sets the vault's theme class; Auto then follows the device", () => {
  const p = page({ app: 'vault', cookie: 'oss_appearance=light.10', classes: ['locale_en', 'theme_light'], deviceLight: false });
  assert.deepEqual([...p.cls], ['locale_en', 'theme_light']); // at load the vault applies its own
  p.win.document.cookie = 'oss_appearance=dark.11';
  p.fire('focus');
  assert.deepEqual([...p.cls].sort(), ['locale_en', 'theme_dark']);
  p.win.document.cookie = 'oss_appearance=auto.12';
  p.fire('focus');
  assert.ok(p.cls.has('theme_dark') && !p.cls.has('theme_light')); // the device is dark
  assert.equal(p.mediaListeners.length, 1);
  p.mediaListeners[0]({ matches: false });
  assert.ok(p.cls.has('theme_light') && !p.cls.has('theme_dark'));
  // The person picks Dark in the vault itself: the device no longer moves it.
  p.ls.set('global_theming_selection', '"dark"');
  p.cls.delete('theme_light'); p.cls.add('theme_dark');
  p.mediaListeners[0]({ matches: false });
  assert.ok(p.cls.has('theme_dark'));
});

test('a host that offers it and has no cookie: asks for the choice and takes it', async () => {
  const p = page({ app: 'helpdesk', ask: true, answer: { ok: true, mode: 'light', at: 1796 } });
  assert.deepEqual(p.fetches.map((f) => f[0]), ['/.oss-brand/appearance']);
  assert.equal(p.fetches[0][1].credentials, 'same-origin');
  await settle(); await settle(); await settle();
  assert.equal(p.attrs['data-oss-appearance'], 'light');
  assert.equal(p.ls.get('vueuse-color-scheme'), 'light');
  assert.equal(p.ls.get('oss:look-applied'), '1796');
  assert.equal(p.ls.get('oss:look-here'), 'light.1796');
  // The app is told at once (it is running by then).
  assert.equal(p.events.at(-1).key, 'vueuse-color-scheme');
});

test('the next page paints with the last answer before asking again', () => {
  const p = page({ app: 'helpdesk', ask: true, storage: { 'oss:look-here': 'dark.50', 'oss:look-applied': '50' }, answer: null });
  assert.equal(p.attrs['data-oss-appearance'], 'dark');
  assert.equal(p.fetches.length, 1);
});

test('a change shows when the tab comes back, asked at most every 10 seconds', async () => {
  let reply = { ok: true, mode: 'light', at: 10 };
  const p = page({ app: 'helpdesk', ask: true, answer: () => reply });
  await settle(); await settle(); await settle();
  reply = { ok: true, mode: 'dark', at: 11 };
  p.fire('focus');
  assert.equal(p.fetches.length, 1); // too soon
  const now = Date.now;
  p.win.Date = { now: () => now() + 11000 };
  p.fire('visibilitychange');
  await settle(); await settle(); await settle();
  assert.equal(p.fetches.length, 2);
  assert.equal(p.attrs['data-oss-appearance'], 'dark');
  assert.equal(p.ls.get('vueuse-color-scheme'), 'dark');
});

test('no answer, a bad one, or an older one than taken: nothing changes', async () => {
  for (const answer of [null, { ok: false }, { ok: true, mode: 'blue', at: 1 }, { ok: true, mode: 'dark', at: '1' }, { ok: true, mode: 'dark', at: -1 }]) {
    const p = page({ app: 'helpdesk', ask: true, answer });
    await settle(); await settle(); await settle();
    assert.equal(p.attrs['data-oss-appearance'], undefined, JSON.stringify(answer));
    assert.equal(p.ls.size, 0, JSON.stringify(answer));
  }
  const p = page({ app: 'helpdesk', ask: true, framed: true, answer: { ok: true, mode: 'light', at: 5 } });
  p.fire('message', { source: p.parent, origin: LAUNCHER, data: { type: 'oss:look', mode: 'dark', at: 6 } });
  await settle(); await settle(); await settle();
  assert.equal(p.attrs['data-oss-appearance'], 'dark');
  assert.equal(p.ls.get('vueuse-color-scheme'), 'dark');
});

test('with the cookie, or on a host that does not offer it: never asks', () => {
  assert.equal(page({ app: 'helpdesk', ask: true, cookie: 'oss_appearance=dark.100' }).fetches.length, 0);
  assert.equal(page({ app: 'helpdesk' }).fetches.length, 0);
});

test('Sign: the answer goes to its own theme endpoint', async () => {
  const p = page({ app: 'sign', ask: true, answer: { ok: true, mode: 'dark', at: 7 } });
  await settle(); await settle(); await settle(); await settle();
  assert.deepEqual(p.fetches.map((f) => f[0]), ['/.oss-brand/appearance', '/api/theme']);
  assert.deepEqual(JSON.parse(p.fetches[1][1].body), { theme: 'dark' });
  await settle(); await settle();
  assert.equal(p.ls.get('oss:look-applied'), '7');
});
