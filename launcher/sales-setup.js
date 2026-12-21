// Sales tab on the People page (workspace admins): the sales setup, one card
// per topic with an editor built from each field's shape, and the change
// history with Undo. Reads and saves through /sales-setup (stack/mcp).

const $ = (id) => document.getElementById(id);
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAMES = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
const LABELS = { stall_days: 'Stalls after (working days)', time_zone: 'Time zone', helper_wait_days: 'Helper task waits (working days)', stalled_deals: 'Stalled deals' };
const MODES = { off: 'Off', trial: 'Trial (posts what it would do)', on: 'On' };
const ZONES = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

let data = null;
let loaded = false;
let busy = false;

const label = (k) => LABELS[k] || (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'text') e.textContent = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
}

function notice(text, kind = '') {
  const n = $('sNotice');
  n.textContent = text || '';
  n.className = `notice${kind ? ' ' + kind : ''}`;
  n.hidden = !text;
}

async function api(body) {
  const res = await fetch('/sales-setup', {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.type === 'opaqueredirect' || res.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
  if (res.status === 502) throw new Error('The sales setup needs the AI assistant. Turn it on for this workspace, then reload.');
  if ([503, 504].includes(res.status)) throw new Error('The workspace is restarting. Wait a moment, then try again.');
  let out;
  try { out = await res.json(); } catch { throw new Error(`Unexpected answer (${res.status}).`); }
  if (!out.ok) throw new Error(out.message || 'Something went wrong.');
  return out;
}

// --- showing values -----------------------------------------------------------

function days(v) {
  const i = v.map((d) => DAYS.indexOf(d));
  const run = i.length > 2 && i.every((x, n) => n === 0 || x === i[n - 1] + 1);
  return run ? `${DAY_NAMES[v[0]]}–${DAY_NAMES[v[v.length - 1]]}` : v.map((d) => DAY_NAMES[d] || d).join(', ');
}

function fmt(d, v) {
  if (v === null || v === undefined) return 'Not set';
  switch (d.kind) {
    case 'days': return days(v);
    case 'choice': return MODES[v] || v;
    case 'hours': return v === 'booking' ? 'From Booking' : `${days(v.days)} ${v.start}–${v.end}`;
    case 'list':
      if (!v.length) return 'None';
      if (d.item.kind === 'record') return v.map((x) => fmt(d.item, x)).join(' · ');
      return v.join(', ');
    case 'record': {
      if ('stall_days' in d.fields) return `${v.name} (${v.stall_days === undefined || v.stall_days === null ? 'never stalls' : `${v.stall_days} d`})`;
      return Object.entries(d.fields).filter(([k]) => v[k] !== undefined).map(([k, f]) => fmt(f, v[k])).join(', ');
    }
    default: return String(v);
  }
}

// One line for a history entry's value.
function short(v) {
  if (v === null || v === undefined) return 'not set';
  if (Array.isArray(v)) return v.length ? v.map(short).join('; ') : 'none';
  if (typeof v === 'object') return Object.values(v).map(short).join(' ');
  return String(v);
}

// --- editors -------------------------------------------------------------------
// Each editor is { node, value() }; value() throws an Error with a message.

function textInput(d, v, name) {
  const i = el('input', { value: v ?? '', 'aria-label': name, maxLength: d.max || 200, type: d.kind === 'email' ? 'email' : 'text', autocomplete: 'off' });
  if (d.kind === 'time_zone') i.setAttribute('list', 'sZones');
  return { node: i, value: () => i.value.trim() || null };
}

function editor(d, v, name) {
  switch (d.kind) {
    case 'time': {
      const i = el('input', { type: 'time', value: v || '', 'aria-label': name });
      return { node: i, value: () => i.value || null };
    }
    case 'number': {
      const i = el('input', { type: 'number', min: d.min, max: d.max, step: 1, value: v ?? '', 'aria-label': name, placeholder: d.nullable ? 'never' : '' });
      return { node: i, value: () => (i.value === '' ? null : Number(i.value)) };
    }
    case 'choice': {
      const s = el('select', { 'aria-label': name }, el('option', { value: '', text: 'Not set' }), d.values.map((x) => el('option', { value: x, text: MODES[x] || x, selected: x === v })));
      return { node: s, value: () => s.value || null };
    }
    case 'days': {
      const boxes = DAYS.map((x) => el('input', { type: 'checkbox', value: x, checked: Array.isArray(v) && v.includes(x) }));
      const node = el('span', { className: 's-days', role: 'group', 'aria-label': name }, DAYS.map((x, n) => el('label', {}, boxes[n], DAY_NAMES[x])));
      return { node, value: () => { const out = boxes.filter((b) => b.checked).map((b) => b.value); return out.length ? out : null; } };
    }
    case 'hours': {
      const fixed = v && v !== 'booking';
      const mode = el('select', { 'aria-label': name }, el('option', { value: '', text: 'Not set' }),
        el('option', { value: 'booking', text: 'From Booking', selected: v === 'booking' }), el('option', { value: 'fixed', text: 'Fixed hours', selected: fixed }));
      const dEd = editor({ kind: 'days' }, fixed ? v.days : ['mon', 'tue', 'wed', 'thu', 'fri'], `${name} days`);
      const sEd = editor({ kind: 'time' }, fixed ? v.start : '09:00', `${name} start`);
      const eEd = editor({ kind: 'time' }, fixed ? v.end : '17:00', `${name} end`);
      const more = el('span', { className: 's-hours', hidden: !fixed }, dEd.node, sEd.node, '–', eEd.node);
      mode.addEventListener('change', () => { more.hidden = mode.value !== 'fixed'; });
      return {
        node: el('span', { className: 's-hoursed' }, mode, more),
        value: () => (mode.value === 'fixed' ? { days: dEd.value(), start: sEd.value(), end: eEd.value() } : mode.value || null),
      };
    }
    case 'list':
      return d.item.kind === 'record' ? rows(d, v || [], name) : lines(v || [], name);
    default:
      return textInput(d, v, name);
  }
}

function lines(v, name) {
  const t = el('textarea', { rows: Math.max(3, v.length + 1), 'aria-label': name, value: v.join('\n') });
  return { node: el('span', { className: 's-lines' }, t, el('span', { className: 'hint', text: 'One per line.' })), value: () => t.value.split('\n').map((x) => x.trim()).filter(Boolean) };
}

// A table of records: one row each, with move and remove buttons.
function rows(d, v, name) {
  const keys = Object.keys(d.item.fields);
  const body = el('tbody');
  const list = [];
  const draw = () => {
    body.replaceChildren(...list.map((r, n) => el('tr', {}, r.cells.map((c) => el('td', {}, c.node)),
      el('td', { className: 's-rowacts' },
        el('button', { type: 'button', className: 'link', text: '↑', 'aria-label': 'Move up', disabled: n === 0, on: { click: () => { list.splice(n - 1, 0, list.splice(n, 1)[0]); draw(); } } }),
        el('button', { type: 'button', className: 'link', text: '↓', 'aria-label': 'Move down', disabled: n === list.length - 1, on: { click: () => { list.splice(n + 1, 0, list.splice(n, 1)[0]); draw(); } } }),
        el('button', { type: 'button', className: 'link', text: 'Remove', on: { click: () => { list.splice(n, 1); draw(); } } })))));
  };
  const add = (x = {}) => { list.push({ cells: keys.map((k) => editor(d.item.fields[k], x[k], label(k))) }); draw(); };
  v.forEach(add);
  const table = el('table', { className: 's-rows' }, el('thead', {}, el('tr', {}, keys.map((k) => el('th', { text: label(k) })), el('th', {}, el('span', { className: 'sr', text: 'Actions' })))), body);
  return {
    node: el('div', { className: 's-rowsed' }, el('div', { className: 's-rowswrap' }, table), el('button', { type: 'button', text: `Add ${name === 'Sellers' ? 'a seller' : 'a row'}`, on: { click: () => add() } })),
    value: () => list.map((r) => Object.fromEntries(keys.map((k, n) => [k, r.cells[n].value()]).filter(([, x]) => x !== null))),
  };
}

// --- topics --------------------------------------------------------------------

function topicCard(key, t) {
  const card = el('article', { className: 's-topic', 'aria-labelledby': `sT-${key}` });
  // A list of records shows one per line.
  const shown = (f) => (f.value !== null && f.kind === 'list' && f.item.kind === 'record' && f.value.length
    ? f.value.map((x) => el('div', { text: fmt(f.item, x) }))
    : fmt(f, f.value));
  const view = () => {
    card.replaceChildren(
      el('header', {}, el('h2', { id: `sT-${key}`, text: t.title }), el('button', { type: 'button', text: 'Edit', 'aria-label': `Edit ${t.title}`, on: { click: edit } })),
      el('p', { className: 'hint', text: t.about }),
      el('dl', {}, Object.entries(t.fields).map(([k, f]) => [el('dt', { text: label(k) }), el('dd', { className: f.value === null ? 'unset' : '' }, shown(f))])),
    );
  };
  const edit = () => {
    // An unanswered field starts with its usual answer, if it has one.
    const start = (f) => (f.value === null && f.suggest !== undefined ? f.suggest : f.value);
    const eds = Object.fromEntries(Object.entries(t.fields).map(([k, f]) => [k, editor(f, start(f), label(k))]));
    const usual = Object.values(t.fields).some((f) => f.value === null && f.suggest !== undefined);
    const err = el('p', { className: 'error', role: 'alert', hidden: true });
    const form = el('form', { className: 's-form', novalidate: true },
      usual ? el('p', { className: 'notice', text: 'Empty fields start with the usual answer. Change them, or Save to use them.' }) : null,
      Object.entries(t.fields).map(([k, f]) => el('div', { className: 'field' }, el('span', { className: 's-label', text: label(k) }), el('span', { className: 'hint', text: f.hint || f.about }), eds[k].node)),
      err,
      el('div', { className: 'actions' }, el('button', { type: 'button', text: 'Cancel', on: { click: view } }), el('button', { className: 'primary', text: 'Save' })));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      err.hidden = true;
      try {
        const values = Object.fromEntries(Object.entries(eds).map(([k, x]) => [k, x.value()]));
        const out = await api({ topic: key, values, base_version: data.version });
        notice(out.changes.length ? `Saved ${t.title}.` : 'Nothing changed.');
        await load();
      } catch (x) {
        err.textContent = x.message;
        err.hidden = false;
      } finally {
        busy = false;
      }
    });
    card.replaceChildren(el('header', {}, el('h2', { id: `sT-${key}`, text: t.title })), form);
    form.querySelector('input, select, textarea')?.focus();
  };
  view();
  return card;
}

function historyItem(h) {
  const when = new Date(h.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const undo = el('button', { type: 'button', className: 'link', text: 'Undo', 'aria-label': `Undo change ${h.version}`, on: { click: async () => {
    if (busy || !confirm(`Undo change ${h.version}? Its fields go back to what they were before.`)) return;
    busy = true;
    try {
      await api({ undo: h.version, base_version: data.version });
      notice(`Change ${h.version} undone.`);
      await load();
    } catch (x) {
      notice(x.message, 'bad');
    } finally {
      busy = false;
    }
  } } });
  return el('li', {},
    el('div', { className: 's-hhead' }, el('strong', { text: `#${h.version}` }), ` ${when} · ${h.by} · ${h.via === 'page' ? 'on this page' : `with ${h.via === 'claude' ? 'Claude' : h.via}`}`, h.undo_of ? ` · undid #${h.undo_of}` : '', ' ', undo),
    el('ul', {}, h.changes.map((c) => {
      const [t, k] = c.field.split('.');
      const f = data.topics[t] && data.topics[t].fields[k];
      const say = (v) => (f ? fmt(f, v) : short(v));
      return el('li', { text: `${f ? `${data.topics[t].title}, ${label(k)}` : c.field}: ${say(c.from)} → ${say(c.to)}` });
    })),
    h.note ? el('p', { className: 'hint', text: h.note }) : null);
}

async function load() {
  try {
    data = await api();
  } catch (x) {
    notice(x.message, 'bad');
    return;
  }
  const blank = data.version === 0;
  if (blank) notice('Nothing is set yet. Ask the AI assistant to "set up our sales flow", or fill in each part below.');
  else if (!$('sNotice').textContent) notice('');
  $('sTopics').replaceChildren(...Object.entries(data.topics).map(([k, t]) => topicCard(k, t)));
  $('sHistory').replaceChildren(...data.history.map(historyItem));
  $('sHistEmpty').hidden = data.history.length > 0;
}

const zones = el('datalist', { id: 'sZones' }, ZONES.map((z) => el('option', { value: z })));
document.body.append(zones);

// Loads the first time the tab is shown.
const panel = $('sales-panel');
const show = () => { if (!panel.hidden && !loaded) { loaded = true; load(); } };
new MutationObserver(show).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
show();
