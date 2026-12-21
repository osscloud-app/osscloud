// Sales setup: the one record per workspace that the sales flows read, kept in
// <dir>/sales-setup.json, with every saved change in sales-setup-history.jsonl.
// A change is first proposed (shown to the person), then saved when confirmed.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const MODES = ['off', 'trial', 'on'];

class SetupError extends Error {
  constructor(message) { super(message); this.userMessage = message; }
}

// --- field types ------------------------------------------------------------------
// Each check returns the cleaned value or throws a SetupError naming the field.

const fail = (where, what) => { throw new SetupError(`${where}: ${what}`); };

const text = (max) => ({
  kind: 'text', max,
  check(v, where) {
    if (typeof v !== 'string' || !v.trim()) fail(where, 'needs some text');
    if (v.trim().length > max) fail(where, `at most ${max} characters`);
    return v.trim();
  },
});

const email = () => ({
  kind: 'email',
  check(v, where) {
    const s = String(v || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 200) fail(where, `"${v}" isn't an email address`);
    return s;
  },
});

export function validZone(z) {
  try { new Intl.DateTimeFormat('en', { timeZone: z }); return /\//.test(z) || z === 'UTC'; } catch { return false; }
}

const zone = () => ({
  kind: 'time_zone',
  check(v, where) {
    if (typeof v !== 'string' || !validZone(v)) fail(where, `"${v}" isn't a time zone (use a name like America/New_York)`);
    return v;
  },
});

const time = () => ({
  kind: 'time',
  check(v, where) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) fail(where, `"${v}" isn't a time (use 24-hour HH:MM)`);
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  },
});

const int = (min, max, { nullable = false } = {}) => ({
  kind: 'number', min, max, nullable,
  check(v, where) {
    if (nullable && v === null) return null;
    if (!Number.isInteger(v) || v < min || v > max) fail(where, `a whole number from ${min} to ${max}${nullable ? ', or null' : ''}`);
    return v;
  },
});

const days = () => ({
  kind: 'days',
  check(v, where) {
    if (!Array.isArray(v) || !v.length) fail(where, `a list of days (${DAYS.join(', ')})`);
    const out = [...new Set(v.map((d) => String(d).toLowerCase().slice(0, 3)))];
    for (const d of out) if (!DAYS.includes(d)) fail(where, `"${d}" isn't a day (${DAYS.join(', ')})`);
    return DAYS.filter((d) => out.includes(d));
  },
});

const oneOf = (values) => ({
  kind: 'choice', values,
  check(v, where) {
    if (!values.includes(v)) fail(where, `one of ${values.join(', ')}`);
    return v;
  },
});

// Working hours: "booking" (the person's Booking availability) or fixed days and times.
const hours = () => ({
  kind: 'hours',
  check(v, where) {
    if (v === 'booking') return v;
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, '"booking", or {days, start, end}');
    const out = { days: days().check(v.days, `${where}.days`), start: time().check(v.start, `${where}.start`), end: time().check(v.end, `${where}.end`) };
    if (out.start >= out.end) fail(where, 'start must be before end');
    return out;
  },
});

const list = (item, max, { key } = {}) => ({
  kind: 'list', item, max,
  check(v, where) {
    if (!Array.isArray(v)) fail(where, 'a list');
    if (v.length > max) fail(where, `at most ${max} items`);
    const out = v.map((x, i) => item.check(x, `${where}[${i + 1}]`));
    if (key) {
      const seen = new Set();
      for (const x of out) {
        const k = String(key(x)).toLowerCase();
        if (seen.has(k)) fail(where, `"${key(x)}" is listed twice`);
        seen.add(k);
      }
    }
    return out;
  },
});

const record = (fields, required) => ({
  kind: 'record', fields, required,
  check(v, where) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, `an object with ${Object.keys(fields).join(', ')}`);
    for (const k of Object.keys(v)) if (!fields[k]) fail(where, `unknown field "${k}" (fields: ${Object.keys(fields).join(', ')})`);
    const out = {};
    for (const [k, t] of Object.entries(fields)) {
      if (v[k] === undefined || v[k] === null || v[k] === '') {
        if (required.includes(k)) fail(`${where}.${k}`, 'is required');
        continue;
      }
      out[k] = t.check(v[k], `${where}.${k}`);
    }
    return out;
  },
});

// --- topics -----------------------------------------------------------------------
// What a company answers. `suggest` is the common answer offered as a default.

export const TOPICS = {
  team: {
    title: 'Team',
    about: 'Who sells, their time zones, and where their working hours come from.',
    fields: {
      sellers: {
        about: 'Each seller: work email, name, time zone, and hours ("booking" = their Booking availability, or {days, start, end}).',
        hint: 'Each seller\'s work email, name, time zone, and whether their working hours come from Booking or are fixed.',
        type: list(record({ email: email(), name: text(100), time_zone: zone(), hours: hours() }, ['email', 'time_zone', 'hours']), 50, { key: (s) => s.email }),
      },
    },
  },
  calls: {
    title: 'Customer calling hours',
    about: 'When customers can be called, in their own time zone. Call tasks only go to sellers who are working then.',
    fields: {
      days: { about: 'Days customers take calls.', type: days(), suggest: ['mon', 'tue', 'wed', 'thu', 'fri'] },
      start: { about: 'Start of the customer\'s business day.', type: time(), suggest: '09:00' },
      end: { about: 'End of the customer\'s business day.', type: time(), suggest: '17:00' },
      default_time_zone: { about: 'Used when a customer\'s time zone can\'t be worked out from their address or phone.', type: zone() },
    },
  },
  stages: {
    title: 'Deal stages',
    about: 'The stages a deal moves through, and how long it may sit in each with no sales step before it counts as stalled.',
    fields: {
      stages: {
        about: 'Each stage in order: name, and stall_days (working days with no sales step before it stalls; null = never stalls).',
        hint: 'Each stage in order, and how many working days a deal may sit there with no sales step before it stalls. Leave it empty for stages that never stall.',
        type: list(record({ name: text(60), stall_days: int(0, 60, { nullable: true }) }, ['name']), 20, { key: (s) => s.name }),
        suggest: [
          { name: 'New', stall_days: null }, { name: 'Qualified', stall_days: 3 }, { name: 'Quote sent', stall_days: 2 },
          { name: 'Verbal yes', stall_days: 2 }, { name: 'Signed', stall_days: null }, { name: 'Won', stall_days: null }, { name: 'Lost', stall_days: null },
        ],
      },
      helper_wait_days: { about: 'Working days a helper task waits before it moves to the next seller who is on.', type: int(1, 10), suggest: 1 },
    },
  },
  steps: {
    title: 'Sales steps',
    about: 'Which finished tasks count as sales work. They decide when a deal is stalled.',
    fields: {
      steps: {
        about: 'Names of the task types that count.',
        type: list(text(60), 30, { key: (s) => s }),
        suggest: ['Quote sent', 'Follow-up call', 'Meeting held', 'Objection handled', 'Signed'],
      },
    },
  },
  flows: {
    title: 'Flows',
    about: 'Each flow is off, in trial (posts in chat what it would do, without doing it), or on.',
    fields: {
      stalled_deals: { about: 'Helper tasks for stalled deals.', type: oneOf(MODES), suggest: 'trial' },
    },
  },
};

const FIELD = (topic, field) => TOPICS[topic] && TOPICS[topic].fields[field];

// Checks one topic's values; null clears a field.
export function check(topic, values) {
  if (!TOPICS[topic]) throw new SetupError(`There's no "${topic}" topic (topics: ${Object.keys(TOPICS).join(', ')}).`);
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
    throw new SetupError(`Give the ${topic} fields to set (${Object.keys(TOPICS[topic].fields).join(', ')}).`);
  }
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    const f = FIELD(topic, k);
    if (!f) throw new SetupError(`${topic} has no "${k}" field (fields: ${Object.keys(TOPICS[topic].fields).join(', ')}).`);
    out[k] = v === null ? null : f.type.check(v, `${topic}.${k}`);
  }
  return out;
}

// A field type's shape, for forms and for the assistant.
export function describe(t) {
  const d = { kind: t.kind };
  if (t.values) d.values = t.values;
  if (t.min !== undefined) Object.assign(d, { min: t.min, max: t.max, nullable: t.nullable });
  if (t.max !== undefined && t.kind !== 'number') d.max = t.max;
  if (t.item) d.item = describe(t.item);
  if (t.fields) d.fields = Object.fromEntries(Object.entries(t.fields).map(([k, f]) => [k, describe(f)]));
  if (t.required && t.required.length) d.required = t.required;
  return d;
}

// The topics with each field's description, current value and suggestion.
export function overview(rec) {
  const out = {};
  for (const [t, def] of Object.entries(TOPICS)) {
    const cur = (rec.topics && rec.topics[t]) || {};
    out[t] = {
      title: def.title, about: def.about,
      fields: Object.fromEntries(Object.entries(def.fields).map(([k, f]) => [k, {
        about: f.about, ...(f.hint ? { hint: f.hint } : {}), ...describe(f.type), value: cur[k] === undefined ? null : cur[k], ...(f.suggest !== undefined ? { suggest: f.suggest } : {}),
      }])),
    };
  }
  return out;
}

// Fields with no answer yet, as "topic.field".
export function unanswered(rec) {
  const out = [];
  for (const [t, def] of Object.entries(TOPICS)) {
    for (const k of Object.keys(def.fields)) if (!rec.topics || !rec.topics[t] || rec.topics[t][k] === undefined) out.push(`${t}.${k}`);
  }
  return out;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// One line for a value, for change cards.
export function show(v) {
  if (v === undefined || v === null) return 'not set';
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(', ') || 'none';
  if (Array.isArray(v)) return v.length ? v.map(show).join('; ') : 'none';
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k} ${show(x)}`).join(', ');
  return String(v);
}

// --- store ------------------------------------------------------------------------

// `oldDir`: where an earlier version kept the record; it's copied into `dir`
// once, when `dir` has none yet.
export function makeSalesSetup({ dir, oldDir = '', now = () => new Date(), ttlMs = 30 * 60_000, random = () => crypto.randomBytes(4).toString('hex') }) {
  const file = path.join(dir, 'sales-setup.json');
  const histFile = path.join(dir, 'sales-setup-history.jsonl');
  const pending = new Map();
  if (oldDir && path.resolve(oldDir) !== path.resolve(dir) && !fs.existsSync(file) && fs.existsSync(path.join(oldDir, 'sales-setup.json'))) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['sales-setup-history.jsonl', 'sales-setup.json']) {
      const from = path.join(oldDir, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, name));
    }
  }

  function read() {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 0, topics: {} };
      throw e;
    }
  }

  function write(rec) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function history(limit = 20) {
    let lines;
    try { lines = fs.readFileSync(histFile, 'utf8').split('\n').filter(Boolean); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return lines.slice(-limit).reverse().map((l) => JSON.parse(l));
  }

  // The changes values would make to the current record.
  function changes(rec, topic, values) {
    const cur = (rec.topics && rec.topics[topic]) || {};
    return Object.entries(values)
      .filter(([k, v]) => !same(cur[k] === undefined ? null : cur[k], v))
      .map(([k, v]) => ({ field: `${topic}.${k}`, from: cur[k] === undefined ? null : cur[k], to: v }));
  }

  function save(rec, topic, values, { by, via, note, undoOf }) {
    const diff = changes(rec, topic, values);
    const topics = { ...rec.topics, [topic]: { ...(rec.topics[topic] || {}) } };
    for (const [k, v] of Object.entries(values)) {
      if (v === null) delete topics[topic][k];
      else topics[topic][k] = v;
    }
    if (!Object.keys(topics[topic]).length) delete topics[topic];
    const at = now().toISOString();
    const next = { version: rec.version + 1, updated_at: at, updated_by: by, topics };
    write(next);
    const entry = { version: next.version, at, by, via, topic, changes: diff, ...(note ? { note } : {}), ...(undoOf ? { undo_of: undoOf } : {}) };
    fs.appendFileSync(histFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
    return entry;
  }

  function sweep() {
    const t = now().getTime();
    for (const [id, p] of pending) if (p.expires <= t) pending.delete(id);
  }

  return {
    read,
    history,

    // A change to show the person; nothing is saved yet.
    propose({ topic, values, by, via = 'assistant', note, undoOf }) {
      sweep();
      const clean = check(topic, values);
      const rec = read();
      const diff = changes(rec, topic, clean);
      if (!diff.length) return { change_id: null, changes: [], message: 'Nothing would change: the setup already says this.' };
      const id = random();
      const expires = now().getTime() + ttlMs;
      pending.set(id, { topic, values: clean, by, via, note, undoOf, base: rec.version, expires });
      return { change_id: id, base_version: rec.version, topic, changes: diff, expires_at: new Date(expires).toISOString() };
    },

    // Saves a proposed change, if the same person confirms it before it expires
    // and nobody changed the setup since.
    confirm({ change_id: id, by }) {
      sweep();
      const p = pending.get(id);
      if (!p) throw new SetupError('That change has expired or was already saved. Propose it again.');
      if (p.by !== by) throw new SetupError('Only the person who asked for this change can confirm it.');
      const rec = read();
      if (rec.version !== p.base) {
        pending.delete(id);
        throw new SetupError('The setup changed since this was proposed. Look at it again and propose the change again.');
      }
      pending.delete(id);
      return save(rec, p.topic, p.values, p);
    },

    // Saves a change straight away (the setup page, where pressing Save is the
    // confirmation), if the setup is still at base_version.
    change({ topic, values, by, via = 'page', base_version: base }) {
      const clean = check(topic, values);
      const rec = read();
      if (rec.version !== base) throw new SetupError('Someone changed the setup while you were editing. Reload to see their change.');
      if (!changes(rec, topic, clean).length) return { version: rec.version, changes: [] };
      return save(rec, topic, clean, { by, via });
    },

    // A change that puts back what one saved version changed, as a proposal,
    // refused when those fields have changed again since.
    undo({ version, by, via = 'assistant' }) {
      const entry = history(10_000).find((h) => h.version === version);
      if (!entry) throw new SetupError(`There's no saved change ${version}.`);
      const rec = read();
      const cur = (rec.topics && rec.topics[entry.topic]) || {};
      const values = {};
      for (const c of entry.changes) {
        const k = c.field.split('.')[1];
        if (!same(cur[k] === undefined ? null : cur[k], c.to)) {
          throw new SetupError(`${c.field} has changed again since change ${version}, so it can't simply be undone. Change it directly instead.`);
        }
        values[k] = c.from;
      }
      return this.propose({ topic: entry.topic, values, by, via, note: `Undo of change ${version}`, undoOf: version });
    },
  };
}

export { SetupError };
