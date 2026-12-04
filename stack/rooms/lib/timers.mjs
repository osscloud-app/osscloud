// Timers kept in a file, so they still fire after a restart: each has a key,
// a kind (with a handler registered by `on`), a time and its data. Ones due
// while the server was down fire soon after `start`.

import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from './files.mjs';

export function makeTimers({ file, log = () => {}, now = () => Date.now() }) {
  const handlers = {};
  const running = new Map();
  // Retries that couldn't be saved, kept here until they run.
  const unsaved = new Map();
  let started = false;
  // No file means no timers. A file that isn't JSON is renamed to
  // <file>.broken-<time> and the timers start empty. Other read errors throw.
  const read = () => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw e;
    }
    try { return JSON.parse(text); } catch (e) {
      const aside = `${file}.broken-${now()}`;
      try { fs.renameSync(file, aside); log(`timers: ${file} can't be read (${e.message}); moved to ${aside}`); } catch { /* already moved */ }
      return {};
    }
  };
  const write = (all) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, all, { pretty: false });
  };

  function schedule(key, t) {
    clearTimeout(running.get(key));
    const wait = Math.min(Math.max(0, t.at - now()), 2 ** 31 - 1);
    const h = setTimeout(() => fire(key), wait);
    if (h.unref) h.unref();
    running.set(key, h);
  }

  // A timer whose file can't be read or written is tried again in a minute.
  async function fire(key) {
    running.delete(key);
    let t;
    try {
      const all = read();
      t = all[key] || unsaved.get(key);
      if (!t) return;
      if (t.at > now()) { schedule(key, t); return; }
      if (all[key]) {
        delete all[key];
        write(all);
      }
      unsaved.delete(key);
    } catch (e) {
      log(`timer ${key}: ${e.message}; trying again in a minute`);
      if (started) schedule(key, { at: now() + 60_000 });
      return;
    }
    const fn = handlers[t.kind];
    if (!fn) { log(`timer ${key}: nothing handles "${t.kind}"`); return; }
    try { await fn(t.data, key); } catch (e) {
      // Tried again after 2, 4 and 8 minutes, then given up.
      const tries = (t.tries || 0) + 1;
      log(`timer ${key}: ${e.message}${tries <= 3 ? '; trying again' : '; giving up'}`);
      if (tries <= 3) {
        const again = { ...t, at: now() + 2 ** tries * 60_000, tries };
        try {
          const cur = read();
          cur[key] = again;
          write(cur);
        } catch (x) {
          log(`timer ${key}: ${x.message}; the retry isn't saved and is lost on a restart`);
          unsaved.set(key, again);
        }
        if (started) schedule(key, again);
      }
    }
  }

  const api = {
    on(kind, fn) { handlers[kind] = fn; },
    // Runs `kind` with `data` at `at` (ms), replacing a timer with this key.
    set(key, kind, at, data = {}) {
      const all = read();
      all[key] = { kind, at, data };
      write(all);
      unsaved.delete(key);
      if (started) schedule(key, all[key]);
    },
    has(key) { return unsaved.has(key) || !!read()[key]; },
    cancel(key) {
      clearTimeout(running.get(key));
      running.delete(key);
      unsaved.delete(key);
      const all = read();
      if (all[key]) { delete all[key]; write(all); }
    },
    // Schedules every saved timer; call once the handlers are registered.
    // A file that can't be read is tried again every 30 seconds.
    start() {
      started = true;
      let all;
      try { all = read(); } catch (e) {
        log(`timers: ${e.message}; trying again in 30 seconds`);
        const h = setTimeout(() => { if (started) api.start(); }, 30_000);
        if (h.unref) h.unref();
        return;
      }
      for (const [key, t] of Object.entries(all)) schedule(key, t);
    },
    stop() { for (const h of running.values()) clearTimeout(h); running.clear(); started = false; },
  };
  return api;
}
