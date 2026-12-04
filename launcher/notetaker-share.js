// A shared meeting: /notetaker-share.html#<token>, for people
// outside the workspace. The token stays after the # (never sent in the
// address to a server). The page trades it (and, for invite-only links, an emailed
// code) for a short session at /notetaker-share/open|code|verify, then gets
// the meeting from /notetaker-share/meeting and the video from
// /notetaker-share/video. Helpers ($, el, fmt, when, notice) in
// notetaker-common.js; the look is the meeting page's.
'use strict';

const token = location.hash.slice(1);
const store = `nt-share:${token.slice(0, 12)}`;
let session = '';
let data = null;
let lines = [];
let lineEls = [];
let current = -1;
let userScrolledAt = 0;

const remember = (s) => { try { if (s) localStorage.setItem(store, s); else localStorage.removeItem(store); } catch { /* private window */ } };
const recall = () => { try { return localStorage.getItem(store) || ''; } catch { return ''; } };

async function call(path, body) {
  const r = await fetch(`/notetaker-share/${path}`, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...body }), credentials: 'omit' }
    : { headers: { Authorization: `Bearer ${session}` }, credentials: 'omit' });
  let d = null;
  try { d = await r.json(); } catch { /* not JSON */ }
  if (!r.ok) throw Object.assign(new Error(d?.error || (r.status === 502 ? 'The recording isn\'t available right now. Try again in a minute.' : `Error ${r.status}`)), { gone: Boolean(d?.gone), status: r.status });
  return d;
}

function seek(t, play = true) {
  const v = $('video');
  if (t === null || t === undefined || !v.src) return;
  const go = () => { v.currentTime = t; if (play) v.play().catch(() => {}); };
  if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  if (play && $('playerBox').getBoundingClientRect().top < 0) $('playerBox').scrollIntoView({ block: 'start', behavior: 'smooth' });
}
function seg(content, t, cls = '') {
  const b = el('button', `seg ${cls}`.trim());
  b.type = 'button';
  const body = el('span', 'segtext');
  if (typeof content === 'string') body.textContent = content; else body.append(...content);
  b.append(body);
  if (t !== null && t !== undefined) {
    b.append(el('span', 'time', fmt(t)));
    b.title = `Play from ${fmt(t)}`;
    b.onclick = () => seek(t);
  } else {
    b.disabled = true;
  }
  return b;
}

function drawSummary(s) {
  $('overview').hidden = !s?.overview;
  $('overview').textContent = s?.overview || '';
  $('purposeBox').hidden = !s?.purpose?.text;
  if (s?.purpose?.text) $('purpose').replaceChildren(seg(s.purpose.text, s.purpose.t));
  $('takeawaysBox').hidden = !s?.takeaways?.length;
  $('takeaways').replaceChildren(...(s?.takeaways || []).map((k) => {
    const li = el('li');
    li.append(seg(k.label ? [el('b', '', `${k.label}: `), k.text] : k.text, k.t));
    return li;
  }));
  $('topicsBox').hidden = !s?.topics?.length;
  $('topics').replaceChildren(...(s?.topics || []).map((tp) => {
    const d = el('div', 'topic');
    d.append(seg(tp.title, tp.t, 'head'));
    const ul = el('ul', 'segs sub');
    for (const p of tp.points || []) { const li = el('li'); li.append(seg(p.text, p.t)); ul.append(li); }
    d.append(ul);
    return d;
  }));
  $('tabActions').hidden = !s?.actionItems?.length;
  $('actionItems').replaceChildren(...(s?.actionItems || []).map((a) => {
    const li = el('li');
    const b = el('button', 'action');
    b.type = 'button';
    b.append(el('b', '', a.task));
    const meta = el('span', 'mmeta');
    if (a.t !== null && a.t !== undefined) meta.append(el('span', 'time', `@ ${fmt(a.t)}`), ' ');
    meta.append(el('span', `pill ${a.owner === 'Unassigned' ? '' : 'info'}`, a.owner));
    b.append(meta);
    if (a.t !== null && a.t !== undefined) b.onclick = () => seek(a.t); else b.disabled = true;
    li.append(b);
    return li;
  }));
}

function drawLines(ls) {
  lines = ls;
  lineEls = [];
  current = -1;
  const frag = document.createDocumentFragment();
  let last = null;
  for (const l of ls) {
    const row = el('div', 'line');
    if (l.s !== last) { row.append(el('div', 'who', l.s)); row.classList.add('first'); }
    last = l.s;
    const p = el('p');
    const tb = el('button', 'time', fmt(l.t));
    tb.type = 'button';
    tb.title = `Play from ${fmt(l.t)}`;
    tb.onclick = () => seek(l.t);
    p.append(tb, ' ', el('span', 'txt', l.text));
    row.append(p);
    frag.append(row);
    lineEls.push(row);
  }
  $('lines').replaceChildren(frag);
}

const tabs = { summary: ['tabSummary', 'summaryPanel'], actions: ['tabActions', 'actionsPanel'], transcript: ['tabTranscript', 'transcriptPanel'] };
function showTab(which) {
  if ((which === 'summary' || which === 'actions') && !data?.summary) which = 'transcript';
  for (const [k, [b, panel]] of Object.entries(tabs)) {
    $(b).setAttribute('aria-selected', String(k === which));
    $(panel).hidden = k !== which;
  }
}
for (const k of Object.keys(tabs)) $(tabs[k][0]).onclick = () => showTab(k);

function draw(d) {
  data = d;
  $('gate').hidden = true;
  notice('');
  document.title = `${d.title} · ${d.from}`;
  $('title').textContent = d.title;
  const mins = d.durationS ? `${Math.max(1, Math.round(d.durationS / 60))} min` : '';
  $('meta').textContent = [d.platformName, when(d.when), mins, d.by ? `shared by ${d.by}` : '', d.from].filter(Boolean).join(' · ');
  $('layout').hidden = false;
  $('playerBox').hidden = false;
  const v = $('video');
  const q = `s=${encodeURIComponent(session)}`;
  if (d.thumb) v.poster = `/notetaker-share/thumb?${q}`;
  v.src = `/notetaker-share/video?${q}`;
  drawSummary(d.summary);
  drawLines(d.lines || []);
  const any = Boolean(d.summary) || lines.length > 0;
  $('tabs').hidden = !any;
  $('tabSummary').hidden = !d.summary;
  if (any) showTab(d.summary ? 'summary' : 'transcript');
  else for (const [, panel] of Object.values(tabs)) $(panel).hidden = true;
  $('side').hidden = !any;
  $('layout').classList.toggle('solo', !any);
  $('foot').textContent = `Shared with you by ${d.by || 'a member'} of ${d.from}. The link works until ${when(d.exp)}.`;
}

function gone(msg) {
  remember('');
  session = '';
  data = null;
  $('layout').hidden = true;
  $('gate').hidden = true;
  const v = $('video');
  v.pause();
  v.removeAttribute('src');
  v.load();
  notice(msg, 'bad');
}

// The link was turned off or expired while someone watches: the video stops
// (the gateway refuses the next range request) and the page says why.
$('video').addEventListener('error', () => {
  if (!session) return;
  call('meeting').catch((e) => { if (e.gone) gone(e.message); });
});

async function start() {
  if (!/^[A-Za-z0-9_-]{44}$/.test(token)) { notice('This link is incomplete. Copy the whole link from the email and try again.', 'bad'); return; }
  session = recall();
  if (session) {
    try { draw((await call('meeting')).meeting); return; } catch (e) { if (!e.gone && e.status !== 401) { notice(e.message, 'bad'); return; } session = ''; remember(''); }
  }
  try {
    const r = await call('open', {});
    if (r.verify) {
      $('gateText').textContent = `${r.by || 'Someone'} at ${r.from} shared this recording with invited people only. Type your email address and we'll send you a code.`;
      $('gate').hidden = false;
      $('email').focus();
      return;
    }
    session = r.session;
    remember(session);
    draw(r.meeting);
  } catch (e) {
    notice(e.message, 'bad');
  }
}

$('emailForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('emailGo').disabled = true;
  try {
    const r = await call('code', { email: $('email').value });
    notice(`If ${$('email').value.trim()} was invited, a code is on its way. It works for ${r.minutes} minutes; check your spam folder too.`, 'info');
    $('emailForm').hidden = true;
    $('codeForm').hidden = false;
    $('code').value = '';
    $('code').focus();
  } catch (x) {
    if (x.gone) gone(x.message); else notice(x.message, 'bad');
  }
  $('emailGo').disabled = false;
});
$('codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('codeGo').disabled = true;
  try {
    const r = await call('verify', { email: $('email').value, code: $('code').value });
    session = r.session;
    remember(session);
    draw(r.meeting);
  } catch (x) {
    if (x.gone) gone(x.message); else notice(x.message, 'bad');
  }
  $('codeGo').disabled = false;
});
$('again').onclick = () => { $('codeForm').hidden = true; $('emailForm').hidden = false; notice(''); $('email').focus(); };

// Follow the video in the transcript, and keep the line in view unless the
// person scrolled.
$('video').addEventListener('timeupdate', () => {
  const t = $('video').currentTime;
  let i = current;
  if (i < 0 || i >= lines.length || lines[i].t > t) i = -1;
  while (i + 1 < lines.length && lines[i + 1].t <= t) i++;
  if (i === current) return;
  lineEls[current]?.classList.remove('now');
  current = i;
  const row = lineEls[i];
  if (!row) return;
  row.classList.add('now');
  if (!$('transcriptPanel').hidden && Date.now() - userScrolledAt > 5000) {
    const box = $('lines');
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 60) box.scrollTo({ top: top - 40, behavior: 'smooth' });
  }
});
$('lines').addEventListener('wheel', () => { userScrolledAt = Date.now(); }, { passive: true });
$('lines').addEventListener('touchmove', () => { userScrolledAt = Date.now(); }, { passive: true });
$('find').addEventListener('input', () => {
  const q = $('find').value.trim().toLowerCase();
  for (const row of lineEls) {
    const txt = row.querySelector('.txt').textContent.toLowerCase();
    const who = (row.querySelector('.who')?.textContent || '').toLowerCase();
    row.hidden = Boolean(q) && !txt.includes(q) && !who.includes(q);
    row.classList.toggle('hit', Boolean(q) && !row.hidden);
  }
});
window.addEventListener('hashchange', () => location.reload());

start();
