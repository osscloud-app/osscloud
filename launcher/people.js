// People page: everyone in the workspace in a grid, one column per app and
// one small tile per person and app (empty, Member or Admin). A tile opens a
// pop-up to change it and read its status; a name opens a panel with all of
// that person's apps, their password link and deactivation. Saves go through
// /people (stack/launcher/people.cgi), which updates Authentik; n8n then makes
// each app match and records a status per app on the person, shown here
// (stack/n8n/).
'use strict';

const REFRESH_MS = 20_000;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const state = {
  data: null, busy: new Set(), timer: null,
  meta: {},       // apps.json by app id: colour, icon, glyph
  attn: false,    // "Needs attention" filter
  focus: '',      // the grid's one Tab stop, "pk:app" (arrow keys move it)
  pop: '',        // the tile whose pop-up is open
  stale: false,   // new data arrived while the pop-up was open
  panel: 0,       // the person in the panel
  note: { text: '', bad: false },   // the last message (notice())
};

// What a status looks like here (statuses: stack/n8n/provisioning/adapters.js).
const STATUS = {
  active: ['Ready', 'active', 'They have an account and can sign in.'],
  invited: ['Invited', 'invited', "They've been sent a link and haven't used it yet."],
  pending: ['At first sign-in', 'pending', 'The app makes their account the first time they open it.'],
  deactivated: ['Off', 'off', 'Their account is switched off. It and their work are kept.'],
  blocked: ['Blocked', 'blocked', "The app can't switch accounts off, so it refuses them at the sign-in gate. The account stays."],
  manual: ['Needs you', 'manual', 'One step must be done in the app itself.'],
  error: ['Problem', 'error', "The last try failed. It's retried every hour and admins get an email."],
  'would-create': ['Trial run: would add', 'dry', 'Provisioning is in a trial run: this is what it would do.'],
  'would-update': ['Trial run: would update', 'dry', 'Provisioning is in a trial run: this is what it would do.'],
  'would-deactivate': ['Trial run: would switch off', 'dry', 'Provisioning is in a trial run: this is what it would do.'],
};
// Marks on tiles. Ready (and Off, Blocked) show nothing: only what needs a look.
const MARK = { invited: 'ring', pending: 'ring', manual: 'diamond', error: 'bang' };
const ATTENTION = new Set(['manual', 'error']);
const ROLES = [['', 'No access'], ['member', 'Member'], ['admin', 'Admin']];
const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.8"/></svg>';

async function api(body) {
  const res = await fetch('/people', {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.type === 'opaqueredirect' || res.status === 401) {
    throw new Error('Your sign-in has expired. Reload the page.');
  }
  let data;
  // 502-504: the workspace is restarting (an update) and didn't come back in time.
  if ([502, 503, 504].includes(res.status)) throw new Error('The workspace is restarting. Wait a moment, then try again.');
  try { data = await res.json(); } catch { throw new Error(`Unexpected answer (${res.status}).`); }
  if (!data.ok) throw new Error(data.message || 'Something went wrong.');
  return data;
}

// The page's message; the person panel shows the same one, since it covers
// the page.
function notice(text, bad = false) {
  state.note = { text, bad };
  for (const n of [$('notice'), $('personNotice')]) {
    if (!n) continue;
    n.textContent = text;
    n.classList.toggle('bad', bad);
    n.hidden = !text;
  }
}

const displayName = (p) => p.name || p.username || p.email;
const appOf = (id) => state.data.apps.find((a) => a.app === id);
const attention = (p) => p.active && Object.keys(p.apps).some((a) => ATTENTION.has(p.status[a]?.status));
// Saved, but n8n hasn't caught up yet: the status still describes before.
const syncing = (v, entry) => (v ? !entry || entry.status === 'deactivated'
  : !!entry && !['deactivated', 'blocked'].includes(entry.status) && !String(entry.status).startsWith('would-'));

function icon(a) {
  const m = state.meta[a.app] || {};
  const paths = typeof APP_ICONS === 'object' ? APP_ICONS[m.icon || a.app] : '';
  const inner = paths
    ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`
    : esc(m.glyph || a.label.slice(0, 2).toUpperCase());
  return `<span class="glyph" style="--app:${esc(m.color || '#0e7490')}" aria-hidden="true">${inner}</span>`;
}

// A status in words, for the pop-up and the panel.
function statusLine(entry, v) {
  if (syncing(v, entry)) return '<span class="st st-pending">Updating</span>Saved. The app follows within a minute.';
  if (!entry || (!v && entry.status === 'active')) return '';
  const [label, cls, meaning] = STATUS[entry.status] || [entry.status, 'manual', ''];
  const when = entry.at ? `As of ${new Date(entry.at).toLocaleString()}` : '';
  // Ready is the usual case: the badge says it all.
  if (entry.status === 'active') return `<span class="st st-active"${when ? ` title="${esc(when)}"` : ''}>${esc(label)}</span>`;
  // A link to pass on (no outgoing mail in this workspace): make it copyable.
  const link = (String(entry.note || '').match(/https:\/\/\S+/) || [])[0];
  const copy = link ? `<button type="button" class="link copylink" data-link="${esc(link)}">Copy link</button>` : '';
  return `<span class="st st-${cls}">${esc(label)}</span>${esc(entry.note || meaning)}${when ? ` ${esc(when)}.` : ''}${copy}`;
}

function tile(p, a, busy) {
  const v = p.apps[a.app] || '';
  const entry = p.status[a.app];
  const st = entry?.status;
  const live = v && p.active && !syncing(v, entry);
  const mark = live && MARK[st] ? ` mk mk-${MARK[st]}` : '';
  const key = `${p.pk}:${a.app}`;
  const said = [ROLES.find(([r]) => r === v)?.[1] || v, live && st !== 'active' && STATUS[st] ? STATUS[st][0] : ''].filter(Boolean).join(', ');
  const tip = live && entry && st !== 'active' ? entry.note || STATUS[st]?.[2] || '' : '';
  return `<td><button type="button" class="tile${v ? ` r-${v}` : ''}${mark}" data-cell="${key}" tabindex="${key === state.focus ? 0 : -1}"
    aria-haspopup="dialog" aria-expanded="${state.pop === key}" aria-label="${esc(`${a.label} for ${displayName(p)}: ${said}`)}"${tip ? ` title="${esc(tip)}"` : ''}
    ${p.active ? '' : 'disabled'}${busy ? ' aria-disabled="true"' : ''}>${v === 'member' ? CHECK : v === 'admin' ? 'A' : ''}</button></td>`;
}

function render() {
  const d = state.data;
  if (!d) return;
  // Never redraw under an open pop-up; catch up when it closes.
  if (state.pop) { state.stale = true; return; }
  state.stale = false;
  const q = $('q').value.trim().toLowerCase();
  const showOff = $('showOff').checked;
  const flagged = d.people.filter(attention).length;
  if (!flagged) state.attn = false;
  $('attn').hidden = !flagged;
  $('attn').setAttribute('aria-pressed', String(state.attn));
  $('attnN').textContent = flagged;
  $('trial').hidden = !d.people.some((p) => Object.values(p.status || {}).some((e) => String(e?.status).startsWith('would-')));
  $('head').innerHTML = '<th class="who" scope="col">Person</th>' + d.apps.map((a) =>
    `<th class="app" scope="col">${icon(a)}<span>${esc(a.label)}</span></th>`).join('');
  const people = d.people.filter((p) => (showOff || p.active) && (!state.attn || attention(p)) &&
    (!q || `${p.name} ${p.email}`.toLowerCase().includes(q)));
  // Keep keyboard focus on the same tile or name across the redraw.
  const had = $('rows').contains(document.activeElement) ? document.activeElement : null;
  const back = had?.dataset.cell ? `[data-cell="${had.dataset.cell}"]` : had?.dataset.open ? `[data-open="${had.dataset.open}"]` : '';
  if (!people.length) {
    $('rows').innerHTML = `<tr><td class="empty" colspan="${d.apps.length + 1}">${d.people.length ? 'Nobody matches.' : 'Nobody here yet. Add the first person.'}</td></tr>`;
    if (state.panel) renderPanel();
    return;
  }
  const first = people.find((p) => p.active);
  if (!people.some((p) => p.active && d.apps.some((a) => `${p.pk}:${a.app}` === state.focus))) {
    state.focus = first && d.apps[0] ? `${first.pk}:${d.apps[0].app}` : '';
  }
  $('rows').innerHTML = people.map((p) => {
    const busy = state.busy.has(p.pk);
    const tags = [
      p.admin ? '<span class="tag admin">Workspace admin</span>' : '',
      p.self ? '<span class="tag">You</span>' : '',
      p.active ? '' : '<span class="tag">Deactivated</span>',
    ].join('');
    return `<tr class="${p.active ? '' : 'off'}">
      <td class="who"><button type="button" class="name" data-open="${p.pk}" aria-haspopup="dialog">${esc(displayName(p))}</button><span class="email">${esc(p.email)}</span>${tags}</td>
      ${d.apps.map((a) => tile(p, a, busy)).join('')}
    </tr>`;
  }).join('');
  if (back) document.querySelector(`#rows ${back}`)?.focus();
  if (state.panel) renderPanel();
}

// --- a tile's pop-up ----------------------------------------------------------
function openPop(btn) {
  closePop(false);
  const key = btn.dataset.cell;
  const [pk, app] = key.split(':');
  const p = person(pk), a = appOf(app);
  if (!p || !a) return;
  const v = p.apps[app] || '';
  const busy = state.busy.has(p.pk);
  const pop = $('pop');
  pop.setAttribute('aria-label', `${a.label} for ${displayName(p)}`);
  const line = statusLine(p.status[app], v);
  pop.innerHTML = `<div class="pop-title">${icon(a)}<div>${esc(a.label)}<small>${esc(displayName(p))}</small></div></div>
    <div class="seg" role="group" aria-label="Access">${ROLES.map(([r, label]) =>
      `<button type="button" data-set="${key}:${r}" aria-pressed="${v === r}"${busy ? ' aria-disabled="true"' : ''}>${label}</button>`).join('')}</div>
    ${line ? `<p class="why">${line}</p>` : ''}${a.note ? `<p class="why">${esc(a.note)}</p>` : ''}`;
  pop.hidden = false;
  state.pop = key;
  btn.setAttribute('aria-expanded', 'true');
  // Below the tile, or above it when there's no room; inside the window.
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, document.documentElement.clientWidth - w - 8));
  const below = r.bottom + 6 + h <= window.innerHeight - 8 || r.top - h - 6 < 8;
  pop.style.left = `${left + window.scrollX}px`;
  pop.style.top = `${(below ? r.bottom + 6 : r.top - h - 6) + window.scrollY}px`;
  pop.querySelector('[aria-pressed="true"]')?.focus();
}

function closePop(refocus = true) {
  if (!state.pop) return;
  const btn = document.querySelector(`[data-cell="${state.pop}"]`);
  state.pop = '';
  $('pop').hidden = true;
  btn?.setAttribute('aria-expanded', 'false');
  if (refocus) btn?.focus();
  if (state.stale) render();
}

// --- the person panel ---------------------------------------------------------
function renderPanel() {
  const p = person(state.panel);
  if (!p) { $('personDlg').close(); return; }
  const busy = state.busy.has(p.pk);
  const off = busy ? ' aria-disabled="true"' : '';
  // Keep focus on the same control across the redraw.
  const had = $('person').contains(document.activeElement) ? document.activeElement : null;
  const setKey = had?.dataset.set?.split(':').slice(0, 2).join(':');
  const back = setKey ? `[data-set^="${setKey}:"][aria-pressed="true"]`
    : had?.dataset.act ? `[data-act="${had.dataset.act}"]` : had?.id ? `#${had.id}` : '';
  const rows = state.data.apps.map((a) => {
    const v = p.apps[a.app] || '';
    const line = statusLine(p.status[a.app], v);
    return `<div class="arow">${icon(a)}
      <div><div class="aname">${esc(a.label)}</div>${line ? `<p class="why">${line}</p>` : ''}${a.note ? `<p class="why">${esc(a.note)}</p>` : ''}</div>
      <div class="seg" role="group" aria-label="${esc(a.label)}">${ROLES.map(([r, label]) =>
        `<button type="button" data-set="${p.pk}:${esc(a.app)}:${r}" aria-pressed="${v === r}" ${p.active ? '' : 'disabled'}${off}>${r ? label : 'None'}</button>`).join('')}</div>
    </div>`;
  }).join('');
  const n = Object.keys(p.apps).filter((a) => ATTENTION.has(p.status[a]?.status)).length;
  const actions = p.active
    ? `<button type="button" data-act="link" data-pk="${p.pk}"${off}>Password link</button>` +
      (p.self ? '' : `<button type="button" data-act="deactivate" data-pk="${p.pk}"${off}>Deactivate</button>`)
    : `<button type="button" data-act="reactivate" data-pk="${p.pk}"${off}>Reactivate</button>`;
  $('person').innerHTML = `<div class="sheet-head"><div>
      <h2 id="personTitle">${esc(displayName(p))}</h2><span class="email">${esc(p.email)}</span>
      ${p.admin ? '<span class="tag admin">Workspace admin</span>' : ''}${p.self ? '<span class="tag">You</span>' : ''}${p.active ? '' : '<span class="tag">Deactivated</span>'}
    </div><button type="button" class="x" data-act="close" aria-label="Close">×</button></div>
    <p class="notice${state.note.bad ? ' bad' : ''}" id="personNotice" role="status" aria-live="polite"${state.note.text ? '' : ' hidden'}>${esc(state.note.text)}</p>
    ${p.active && n ? `<p class="why"><span class="st st-manual">${n === 1 ? '1 app needs' : `${n} apps need`} you</span>See below for what to do.</p>` : ''}
    <section aria-labelledby="personApps"><h3><span id="personApps">Apps</span>${p.active ? `<button type="button" class="link" data-act="every" data-pk="${p.pk}"${off}>Every app</button>` : ''}</h3>${rows}</section>
    ${p.active && !p.self ? `<label class="check"><input type="checkbox" id="personAdmin" ${p.admin ? 'checked' : ''}${off}> Workspace admin <small>(manages people and their apps)</small></label>` : ''}
    <div class="sheet-actions">${actions}</div>`;
  if (back) $('person').querySelector(back)?.focus();
}

function openPanel(pk) {
  closePop(false);
  notice('');
  state.panel = Number(pk);
  renderPanel();
  $('personDlg').showModal();
  $('person').querySelector('button.x').focus();
}

async function refresh(quiet = false) {
  try {
    state.data = await api();
    if (!quiet) notice('');
    render();
  } catch (e) {
    notice(e.message, true);
  }
}

function person(pk) {
  return state.data.people.find((p) => p.pk === Number(pk));
}

async function save(pk, change) {
  const p = person(pk);
  if (!p) return;
  const apps = { ...p.apps, ...(change.apps || {}) };
  for (const k of Object.keys(apps)) if (!apps[k]) delete apps[k];
  const admin = change.admin !== undefined ? change.admin : p.admin;
  state.busy.add(p.pk);
  render();
  try {
    await api({ action: 'update', pk: p.pk, admin, apps });
    notice(`Saved for ${p.name || p.email}. The apps are updated within a minute.`);
    p.apps = apps;
    p.admin = admin;
  } catch (e) {
    notice(e.message, true);
  } finally {
    state.busy.delete(p.pk);
    render();
    setTimeout(() => refresh(true), 12_000);
  }
}

async function act(pk, action) {
  const p = person(pk);
  if (!p) return;
  if (action === 'deactivate' && !confirm(`Deactivate ${p.name || p.email}? They can't sign in anywhere, and every app account is switched off. Nothing is deleted; you can reactivate them.`)) return;
  state.busy.add(p.pk);
  render();
  try {
    if (action === 'link') {
      const r = await api({ action: 'link', pk: p.pk, how: state.data.mail ? 'email' : 'show' });
      if (r.link) showLink(r.link, p);
      else notice(`Emailed ${p.email} a link to set their password.`);
    } else {
      await api({ action, pk: p.pk });
      notice(action === 'deactivate'
        ? `${p.name || p.email} is deactivated. Their app accounts are switched off within a minute.`
        : `${p.name || p.email} is active again. Their apps come back within a minute.`);
      setTimeout(() => refresh(true), 12_000);
    }
  } catch (e) {
    notice(e.message, true);
  } finally {
    state.busy.delete(p.pk);
    await refresh(true);
  }
}

function showLink(link, p) {
  $('linkText').textContent = p
    ? `Send this to ${p.name || p.email}. It lets them set their password once and works for 3 days.`
    : "Send this to them: no email went out because this workspace's mail isn't set up.";
  $('linkVal').value = link;
  $('linkDlg').showModal();
  $('linkVal').select();
}

// --- add a person -------------------------------------------------------------
function openAdd() {
  const f = $('form');
  f.reset();
  $('dlgErr').hidden = true;
  $('mailRow').hidden = !state.data?.mail;
  $('dlgApps').innerHTML = (state.data?.apps || []).map((a) => `<label>${esc(a.label)}
    <select name="app:${esc(a.app)}"><option value="">—</option><option value="member">Member</option><option value="admin">Admin</option></select></label>`).join('');
  $('dlg').showModal();
  f.elements.name.focus();
}

async function submitAdd(e) {
  e.preventDefault();
  const f = $('form');
  const name = f.elements.name.value.trim();
  const email = f.elements.email.value.trim();
  const err = (m) => { $('dlgErr').textContent = m; $('dlgErr').hidden = false; };
  if (!name) return err('Add their full name.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("That email address doesn't look right.");
  const apps = {};
  for (const el of f.querySelectorAll('select[name^="app:"]')) if (el.value) apps[el.name.slice(4)] = el.value;
  const link = state.data?.mail && f.elements.mail.checked ? 'email' : 'show';
  $('save').disabled = true;
  try {
    const r = await api({ action: 'create', name, email, admin: f.elements.admin.checked, apps, link });
    $('dlg').close();
    if (r.link) showLink(r.link, { name, email });
    notice(r.linkError
      ? `Added ${name}, but the password link failed: ${r.linkError}. Use "Password link" in their row.`
      : `Added ${name}.${r.sent ? ' They have an email to set their password.' : ''} Their apps are set up within a minute.`, !!r.linkError);
    await refresh(true);
    setTimeout(() => refresh(true), 15_000);
  } catch (ex) {
    err(ex.message);
  } finally {
    $('save').disabled = false;
  }
}

// --- wiring -----------------------------------------------------------------------
document.addEventListener('click', (e) => {
  const t = e.target;
  const hit = (sel) => t.closest(sel);
  if (state.pop && !hit('#pop') && !hit('[data-cell]')) closePop(false);
  const cell = hit('[data-cell]');
  if (cell) {
    if (cell.getAttribute('aria-disabled') === 'true') return;
    if (state.pop === cell.dataset.cell) closePop();
    else openPop(cell);
    return;
  }
  const set = hit('[data-set]');
  if (set) {
    if (set.getAttribute('aria-disabled') === 'true' || set.disabled) return;
    const [pk, app, role] = set.dataset.set.split(':');
    const p = person(pk);
    if (state.pop) closePop();
    if (p && (p.apps[app] || '') !== role) save(pk, { apps: { [app]: role } });
    return;
  }
  const open = hit('[data-open]');
  if (open) { openPanel(open.dataset.open); return; }
  const link = hit('button[data-link]');
  if (link) { showLink(link.dataset.link, null); return; }
  const b = hit('button[data-act]');
  if (!b || b.getAttribute('aria-disabled') === 'true') return;
  if (b.dataset.act === 'close') $('personDlg').close();
  else if (b.dataset.act === 'every') {
    const p = person(b.dataset.pk);
    const apps = Object.fromEntries(state.data.apps.filter((a) => !p.apps[a.app]).map((a) => [a.app, 'member']));
    if (Object.keys(apps).length) save(p.pk, { apps });
  } else act(b.dataset.pk, b.dataset.act);
});

// The grid is one Tab stop; arrow keys, Home and End move between tiles.
$('rows').addEventListener('keydown', (e) => {
  const cell = e.target.closest('[data-cell]');
  if (!cell) return;
  const rows = [...$('rows').rows];
  const r = rows.indexOf(cell.closest('tr'));
  const c = cell.closest('td').cellIndex;
  const at = (ri, ci) => rows[ri]?.cells[ci]?.querySelector('[data-cell]:not(:disabled)');
  const along = (ri, from, step) => { for (let ci = from; ci > 0 && ci < rows[ri].cells.length; ci += step) { const x = at(ri, ci); if (x) return x; } return null; };
  const down = (step) => { for (let ri = r + step; ri >= 0 && ri < rows.length; ri += step) { const x = at(ri, c); if (x) return x; } return null; };
  const next = { ArrowRight: () => along(r, c + 1, 1), ArrowLeft: () => along(r, c - 1, -1), ArrowDown: () => down(1), ArrowUp: () => down(-1),
    Home: () => along(r, 1, 1), End: () => along(r, rows[r].cells.length - 1, -1) }[e.key]?.();
  if (e.key in { ArrowRight: 1, ArrowLeft: 1, ArrowDown: 1, ArrowUp: 1, Home: 1, End: 1 }) e.preventDefault();
  if (next) next.focus();
});
$('rows').addEventListener('focusin', (e) => {
  const cell = e.target.closest('[data-cell]');
  if (!cell || cell.dataset.cell === state.focus) return;
  document.querySelector(`#rows [data-cell="${state.focus}"]`)?.setAttribute('tabindex', '-1');
  cell.setAttribute('tabindex', '0');
  state.focus = cell.dataset.cell;
});

$('pop').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closePop(); }
});
$('pop').addEventListener('focusout', (e) => {
  if (state.pop && e.relatedTarget && !$('pop').contains(e.relatedTarget)) closePop(false);
});
window.addEventListener('resize', () => closePop(false));
$('personDlg').addEventListener('close', () => {
  const pk = state.panel;
  state.panel = 0;
  document.querySelector(`#rows [data-open="${pk}"]`)?.focus();
});
$('personDlg').addEventListener('click', (e) => {
  if (e.target === $('personDlg')) $('personDlg').close();   // the backdrop
});
$('person').addEventListener('change', (e) => {
  if (e.target.id === 'personAdmin' && state.panel) save(state.panel, { admin: e.target.checked });
});

$('q').addEventListener('input', render);
$('showOff').addEventListener('change', render);
$('attn').addEventListener('click', () => { state.attn = !state.attn; render(); });
$('add').addEventListener('click', openAdd);
$('cancel').addEventListener('click', () => $('dlg').close());
$('form').addEventListener('submit', submitAdd);
document.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => {
  for (const el of $('form').querySelectorAll('select[name^="app:"]')) el.value = b.dataset.all;
}));
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('linkVal').value); $('copy').textContent = 'Copied'; } catch { $('linkVal').select(); }
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 2000);
});

// App colours and icons, as in the launcher's rail; without them the tiles
// show each app's initials.
const meta = fetch('/apps.json', { credentials: 'same-origin' }).then((r) => r.json())
  .then((j) => { for (const a of j.apps || []) state.meta[a.id] = a; }).catch(() => {});
meta.then(() => refresh());
// Refresh statuses now and then, but never under someone's hands: a redraw
// keeps focus, an open pop-up holds it off, and the dialogs pause it.
state.timer = setInterval(() => {
  const editing = $('dlg').open || $('linkDlg').open || state.pop;
  if (!document.hidden && !state.busy.size && !editing) refresh(true);
}, REFRESH_MS);
