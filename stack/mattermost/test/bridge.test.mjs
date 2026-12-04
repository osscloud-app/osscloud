// The launcher bridge plugin's post check (stack/mattermost/bridge), run in a
// fake Mattermost page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../bridge/webapp/dist/main.js', import.meta.url), 'utf8');
const CH = 'c'.repeat(26);
const post = (id, at) => ({ id, create_at: at, root_id: '' });

// A page holding `held` posts in the open channel's newest block, with a
// server that answers with `server` posts (null: unreachable).
function page({ held, server, connected = true, downFor = 0, typed = '', framed = true }) {
  const now = 1_000_000;
  let clock = now;
  const timers = [];
  const sent = [];
  const listeners = {};
  const docListeners = {};
  const storage = new Map();
  const state = {
    websocket: { connected, lastConnectAt: 1, lastDisconnectAt: connected ? 0 : now - downFor },
    entities: {
      users: { currentUserId: 'u'.repeat(26) },
      channels: { currentChannelId: CH },
      posts: {
        posts: Object.fromEntries(held.map((p) => [p.id, p])),
        postsInChannel: { [CH]: [{ order: held.map((p) => p.id), recent: true }] },
      },
    },
  };
  const parent = { postMessage: (m) => sent.push(m) };
  const win = {
    addEventListener: (t, f) => { (listeners[t] ||= []).push(f); },
    registerPlugin: (id, p) => { win.plugin = p; },
  };
  win.parent = framed ? parent : win;
  const ctx = {
    window: win,
    document: {
      title: '',
      cookie: '',
      visibilityState: 'visible',
      querySelector: () => null,
      querySelectorAll: () => [{ value: typed }],
      addEventListener: (t, f) => { (docListeners[t] ||= []).push(f); },
    },
    location: { hostname: 'chat.acme.example', reloads: 0, reload() { this.reloads++; } },
    sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    MutationObserver: class { observe() {} },
    Date: { now: () => clock },
    setTimeout: (f, ms) => timers.push({ f, at: clock + ms }),
    setInterval: () => 0,
    fetch: async () => (server === null
      ? { ok: false }
      : { ok: true, json: async () => ({ order: server.map((p) => p.id), posts: Object.fromEntries(server.map((p) => [p.id, p])) }) }),
    encodeURIComponent,
    Number, String, Boolean, Infinity,
  };
  vm.runInNewContext(src, ctx);
  let onChange = () => {};
  win.plugin.initialize({}, { getState: () => state, subscribe: (f) => { onChange = f; } });
  return {
    ctx, sent, state,
    async check() {
      clock += 10_000;
      (listeners.focus || []).forEach((f) => f());
      await new Promise((r) => { setImmediate(r); });
      await new Promise((r) => { setImmediate(r); });
    },
    // Runs the timers due within `ms`.
    elapse(ms) {
      clock += ms;
      for (const t of timers.splice(0)) { if (t.at <= clock) t.f(); else timers.push(t); }
    },
    arrive(p) { state.entities.posts.posts[p.id] = p; },
    // The connection drops and comes back.
    reconnect() {
      state.websocket = { ...state.websocket, connected: false };
      onChange();
      state.websocket = { ...state.websocket, connected: true };
      onChange();
    },
  };
}

const held = [post('a'.repeat(26), 100), post('b'.repeat(26), 200)];
const missed = post('m'.repeat(26), 150);

test('a post the page never got reloads it', async () => {
  const p = page({ held, server: [...held, missed] });
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 1);
});

test('a post that arrives while settling is not a miss', async () => {
  const p = page({ held, server: [...held, missed] });
  await p.check();
  p.arrive(missed);
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 0);
  assert.ok(!p.sent.some((m) => m.type === 'oss:chat-stale'));
});

test('while the person is typing, the launcher is told instead', async () => {
  const p = page({ held, server: [...held, missed], typed: 'half a sentence' });
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 0);
  assert.ok(p.sent.some((m) => m.type === 'oss:chat-stale'));
});

test('posts older than the newest block are not checked', async () => {
  const p = page({ held, server: [...held, post('o'.repeat(26), 50)] });
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 0);
});

test('a connection down for 15 s reloads when the server answers', async () => {
  const p = page({ held, server: held, connected: false, downFor: 20_000 });
  await p.check();
  assert.equal(p.ctx.location.reloads, 1);
});

test('nothing reloads while the server does not answer', async () => {
  const p = page({ held, server: null, connected: false, downFor: 20_000 });
  await p.check();
  assert.equal(p.ctx.location.reloads, 0);
});

test('at most one reload in two minutes', async () => {
  const p = page({ held, server: [...held, missed] });
  await p.check();
  p.elapse(5000);
  p.reconnect();
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 1);
  assert.ok(p.sent.some((m) => m.type === 'oss:chat-stale'));
  p.elapse(120_000);
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 2);
});

test('no second reload when the first did not bring the connection back', async () => {
  const p = page({ held, server: held, connected: false, downFor: 20_000 });
  await p.check();
  p.elapse(300_000);
  await p.check();
  assert.equal(p.ctx.location.reloads, 1);
  assert.ok(p.sent.some((m) => m.type === 'oss:chat-stale'));
});

test('connection changes go to the launcher, and nothing is sent in its own tab', () => {
  const framed = page({ held, server: held, connected: false, downFor: 1000 });
  assert.ok(framed.sent.some((m) => m.type === 'oss:chat-conn' && m.connected === false));
  const own = page({ held, server: held, framed: false });
  assert.equal(own.sent.length, 0);
});

test('the check also runs in its own tab', async () => {
  const p = page({ held, server: [...held, missed], framed: false });
  await p.check();
  p.elapse(5000);
  assert.equal(p.ctx.location.reloads, 1);
});
