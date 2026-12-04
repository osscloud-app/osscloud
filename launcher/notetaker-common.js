// Shared by the Notetaker pages (home, meeting, settings).
// They talk to /notetaker/*, which this workspace's Caddy forwards to the
// platform's notetaker gateway with the signed-in person attached.
'use strict';

const $ = (id) => document.getElementById(id);
const platformName = { zoom: 'Zoom', google_meet: 'Google Meet', teams: 'Teams' };

function notice(text, kind = 'info') {
  const n = $('notice');
  if (!n) return;
  n.textContent = text;
  n.className = `notice ${kind}`;
  n.hidden = !text;
}

async function api(path, opts = {}) {
  const r = await fetch(`/notetaker/${path}`, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
  });
  let data = null;
  try { data = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(data?.error || (r.status === 502 ? 'The notetaker is not available right now. Try again in a minute.' : `Error ${r.status}`));
  return data;
}

const when = (iso, opts = { dateStyle: 'medium', timeStyle: 'short' }) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(undefined, opts).format(d);
};
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
};
// "Zoom", "Zoom or Google Meet", "Zoom, Google Meet or Teams"
const joinNames = (ps, word = 'or') => {
  const n = ps.map((p) => platformName[p] || p);
  return n.length < 2 ? (n[0] || '') : `${n.slice(0, -1).join(', ')} ${word} ${n[n.length - 1]}`;
};

// A yes/no question in the page's own style (not the browser's
// confirm() pop-up). Resolves true for the main button, false otherwise.
function ask(text, { ok = 'OK', danger = false } = {}) {
  return new Promise((done) => {
    const d = el('dialog', 'ask');
    const f = el('form');
    f.method = 'dialog';
    const no = el('button', '', 'Cancel');
    no.type = 'button';
    no.value = 'no';
    const yes = el('button', danger ? 'danger' : 'primary', ok);
    yes.type = 'submit';
    yes.value = 'yes';
    const row = el('div', 'row end');
    row.append(no, yes);
    f.append(el('p', '', text), row);
    d.append(f);
    no.onclick = () => d.close('no');
    d.addEventListener('close', () => { d.remove(); done(d.returnValue === 'yes'); });
    document.body.append(d);
    d.showModal();
    yes.focus();
  });
}

// Inside the launcher, say which page this is, so the launcher's and the
// hub's address follow it and a reload comes back here (oss:where; the
// launcher checks the page, appPath).
function tellWhere() {
  if (window.parent === window) return;
  try { window.parent.postMessage({ type: 'oss:where', path: location.pathname + location.search }, location.origin); } catch { /* not in the launcher */ }
}
tellWhere();
