// One recorded meeting: /notetaker-meeting.html?id=bot_…&t=90
// Data from /notetaker/bots/<id>, the video from /notetaker/bots/<id>/video.
// Every summary line, topic, action item and transcript line plays its
// moment; the player stays pinned at the top. Helpers in notetaker-common.js.
'use strict';

const params = new URLSearchParams(location.search);
const id = params.get('id') || '';
let data = null;
let refresh = 0;
let startAt = Number(params.get('t'));
let lineEls = [];
let lines = [];
let current = -1;
let userScrolledAt = 0;
let keepNotice = false;
let drawnSummary = '';

// Play from a moment, and keep it in the address bar so the link can be
// shared (?t=).
function seek(t, play = true) {
  const v = $('video');
  if (!data?.hasRecording || t === null || t === undefined) return;
  const go = () => { v.currentTime = t; if (play) v.play().catch(() => {}); };
  if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  const u = new URL(location.href);
  u.searchParams.set('t', String(Math.floor(t)));
  history.replaceState(null, '', u);
  tellWhere();
  if (play && $('playerBox').getBoundingClientRect().top < 0) $('playerBox').scrollIntoView({ block: 'start', behavior: 'smooth' });
}
const timeChip = (t) => el('span', 'time', fmt(t));
// A summary line: the whole line is the button; its time on the right.
function seg(content, t, cls = '') {
  const b = el('button', `seg ${cls}`.trim());
  b.type = 'button';
  const body = el('span', 'segtext');
  if (typeof content === 'string') body.textContent = content; else body.append(...content);
  b.append(body);
  if (t !== null && t !== undefined) {
    b.append(timeChip(t));
    b.title = `Play from ${fmt(t)}`;
    b.onclick = () => seek(t);
  } else {
    b.disabled = true;
  }
  return b;
}

function drawSummary(s) {
  const key = JSON.stringify(s || null);
  if (key === drawnSummary) return;
  drawnSummary = key;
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
  const n = s?.actionItems?.length || 0;
  $('tabActions').hidden = !n;
  $('tabActions').textContent = n ? `Action items (${n})` : 'Action items';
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

// Phone calls: the coaching scorecard (seller and phone admins only), in
// the left column beside the transcript. Each area opens to its comment and
// moment; the lowest-scored one starts open.
const OUTCOME = { 'meeting booked': 'Meeting booked', 'call back': 'Call back', 'not interested': 'Not interested', 'wrong person': 'Wrong person', 'left a voicemail': 'Left a voicemail' };
let drawnCoach = '';
let openArea = null;
function drawCoach(d) {
  const sc = d.scorecard;
  $('coachPanel').hidden = !sc;
  if (sc && openArea === null) {
    const reached = sc.areas.filter((a) => a.score > 0);
    openArea = reached.length ? reached.reduce((lo, a) => (a.score < lo.score ? a : lo)).area : '';
  }
  const key = JSON.stringify([sc || null, d.talk || null, d.progress || null, d.talkTarget, openArea]);
  if (key === drawnCoach) return;
  drawnCoach = key;
  if (!sc) return;
  const focused = $('coachAreas').contains(document.activeElement) ? document.activeElement.dataset.area : '';
  $('coachScore').textContent = String(sc.overall);
  $('coachRing').style.setProperty('--pct', `${sc.overall * 10}%`);
  $('coachRing').setAttribute('aria-label', `Score ${sc.overall} out of 10`);
  const p = d.progress;
  const outcome = p ? [OUTCOME[p.outcome] ? `${OUTCOME[p.outcome]}${p.outcome === 'call back' && p.callBack ? ` ${p.callBack}` : ''}` : '', p.reached ? `Got to: ${p.reached}` : ''].filter(Boolean).join(' · ') : '';
  $('coachOutcome').hidden = !outcome;
  $('coachOutcome').textContent = outcome;
  $('coachSummary').textContent = sc.summary;
  const t = d.talk;
  $('coachTalkBox').hidden = !t;
  if (t) {
    const target = d.talkTarget || 45;
    const them = d.contact?.name || 'Customer';
    $('coachMe').style.width = `${t.sellerShare}%`;
    $('coachMark').style.left = `${target}%`;
    $('coachBar').classList.toggle('over', t.sellerShare > target);
    $('coachBar').setAttribute('aria-label', `You talked ${t.sellerShare}% of the time, ${them} ${100 - t.sellerShare}%. Aim for under ${target}%.`);
    $('coachTarget').textContent = `Aim: you under ${target}%`;
    $('coachTalk').replaceChildren(
      el('li', 'me', `You ${t.sellerShare}%`),
      el('li', '', `${them} ${100 - t.sellerShare}%`),
      el('li', '', `Longest stretch ${fmt(t.longestMonologueS)}`),
      el('li', '', `Talked over each other ${t.interruptions}×`),
    );
  }
  $('coachAreas').replaceChildren(...sc.areas.map((a, i) => {
    const open = openArea === a.area;
    const li = el('li', `area${open ? ' open' : ''}`);
    const b = el('button', 'area-row');
    b.type = 'button';
    b.dataset.area = a.area;
    b.setAttribute('aria-expanded', String(open));
    b.setAttribute('aria-controls', `area${i}`);
    const bar = el('span', `abar s${a.score}`);
    bar.append(el('i'));
    bar.firstChild.style.width = `${a.score * 20}%`;
    b.append(el('b', '', a.area), bar, el('span', 'ascore', a.score ? `${a.score}/5` : 'Not reached'));
    b.onclick = () => { openArea = open ? '' : a.area; drawCoach(data); };
    li.append(b);
    const body = el('div', 'area-body');
    body.id = `area${i}`;
    body.hidden = !open;
    if (a.comment) body.append(seg(a.comment, a.t));
    li.append(body);
    return li;
  }));
  if (focused) $('coachAreas').querySelector(`[data-area="${CSS.escape(focused)}"]`)?.focus();
  $('coachGoodBox').hidden = !sc.strengths.length;
  $('coachGood').replaceChildren(...sc.strengths.map((x) => { const li = el('li'); li.append(seg(x.text, x.t)); return li; }));
  $('coachTipsBox').hidden = !sc.tips.length;
  $('coachTips').replaceChildren(...sc.tips.map((x) => {
    const li = el('li');
    li.append(seg([el('b', '', x.text), ...(x.instead ? [el('span', 'instead', `What you could have said: “${x.instead}”`)] : [])], x.t));
    return li;
  }));
}
$('callBack').onclick = () => {
  if (data?.call?.tel) window.parent.postMessage({ type: 'oss:phone-dial', number: data.call.tel, personId: data.contact?.id || '' }, location.origin);
};

// "Now playing": a window onto the transcript around the moment playing,
// two lines before and six after, each one clickable.
function drawNow(i) {
  const box = $('nowLines');
  if (!lines.length) { box.replaceChildren(); return; }
  const at = Math.max(0, i);
  const from = Math.max(0, at - 2), to = Math.min(lines.length, at + 7);
  const frag = document.createDocumentFragment();
  let last = from > 0 ? lines[from - 1].s : null;
  for (let j = from; j < to; j++) {
    const l = lines[j];
    const b = el('button', `nl${j === i ? ' now' : ''}`);
    b.type = 'button';
    b.title = `Play from ${fmt(l.t)}`;
    if (l.s !== last) b.append(el('span', 'who', l.s));
    last = l.s;
    const p = el('span', 'nltext');
    p.append(el('span', 'time', fmt(l.t)), ' ', l.text);
    b.append(p);
    b.onclick = () => seek(l.t);
    frag.append(b);
  }
  box.replaceChildren(frag);
  const cur = box.querySelector('.nl.now');
  if (cur) box.scrollTop = Math.max(0, cur.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 40);
}

function drawLines(ls) {
  lines = ls;
  lineEls = [];
  current = -1;
  const frag = document.createDocumentFragment();
  let last = null;
  for (const l of ls) {
    const row = el('div', 'line');
    row.dataset.t = l.t;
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

// Speech recognition runs at about 0.4x the audio's length, one clip at a
// time, and finished clips are collected once a minute: roughly 2 minutes
// plus 40% of the meeting's length.
function transcriptEta(d) {
  if (!d.durationS) return 'It\'s usually ready a few minutes after the meeting ends, plus about 4 minutes for every 10 minutes of talking.';
  const mins = Math.max(2, Math.round(2 + 0.4 * d.durationS / 60));
  const start = Date.parse(d.txAt || '');
  const at = Number.isFinite(start)
    ? ` (around ${new Date(start + mins * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})`
    : '';
  return `It\'s usually ready about ${mins} minutes after the meeting ends${at}.`;
}

function stageText(d) {
  if (!d.hasRecording) return d.reason || `Not recorded: ${String(d.status || '').toLowerCase()}.`;
  if (d.legacy) return 'This meeting was recorded before transcripts existed: there\'s only the recording.';
  if (d.stage === 'transcribing') return `Making the transcript… ${transcriptEta(d)} The page updates on its own.`;
  if (d.stage === 'summarizing') return 'Writing the summary…';
  if (d.coaching) return 'Scoring the call…';
  if (d.transcriptFailed && !d.lines.length) return 'The transcript couldn\'t be made.';
  if (!d.lines.length) return 'Nobody spoke, or the speech couldn\'t be made out.';
  if (d.summaryFailed) return 'The summary couldn\'t be written.';
  if (d.summaryOff === 'no key') return 'Summaries aren\'t set up on this server yet; here is the transcript.';
  return '';
}

// The side panel's tabs. Summary and Action items need a summary; the
// transcript tab is always there once the recording exists.
const tabs = { summary: ['tabSummary', 'summaryPanel'], actions: ['tabActions', 'actionsPanel'], transcript: ['tabTranscript', 'transcriptPanel'] };
let tab = 'summary';
function showTab(which) {
  if ((which === 'summary' || which === 'actions') && !data?.summary) which = 'transcript';
  tab = which;
  for (const [k, [b, panel]] of Object.entries(tabs)) {
    $(b).setAttribute('aria-selected', String(k === which));
    if (bigOpen !== panel) $(panel).hidden = k !== which;
  }
}
for (const k of Object.keys(tabs)) $(tabs[k][0]).onclick = () => showTab(k);

// Expand: move a panel into the large dialog and back when it closes, so its
// buttons keep working and nothing is drawn twice.
let bigOpen = '';
let bigSpot = null;
const bigNames = { summaryPanel: 'Summary', actionsPanel: 'Action items', transcriptPanel: 'Transcript' };
function openBig(panel) {
  const node = $(panel);
  bigSpot = document.createComment('panel');
  node.replaceWith(bigSpot);
  node.hidden = false;
  $('bigBody').replaceChildren(node);
  $('bigTitle').textContent = `${bigNames[panel]} · ${data?.title || ''}`;
  bigOpen = panel;
  syncBig();
  $('bigDlg').showModal();
  if (panel === 'transcriptPanel') scrollToCurrent(true);
}
$('bigDlg').addEventListener('close', () => {
  const node = $(bigOpen);
  if (node && bigSpot) bigSpot.replaceWith(node);
  bigOpen = '';
  bigSpot = null;
  showTab(tab);
});
$('bigClose').onclick = () => $('bigDlg').close();
$('tabExpand').onclick = () => openBig(tabs[tab][1]);
$('nowExpand').onclick = () => openBig('transcriptPanel');
function syncBig() {
  const v = $('video');
  $('bigPlay').textContent = v.paused ? 'Play' : 'Pause';
  $('bigPlay').setAttribute('aria-label', v.paused ? 'Play' : 'Pause');
  $('bigTime').textContent = data?.hasRecording ? `${fmt(v.currentTime)} / ${fmt(v.duration || data.durationS)}` : '';
  $('bigPlay').hidden = !data?.hasRecording;
}
$('bigPlay').onclick = () => { const v = $('video'); if (v.paused) v.play().catch(() => {}); else v.pause(); };
for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata']) $('video').addEventListener(ev, () => { if (bigOpen) syncBig(); });

function draw(d) {
  const first = !data;
  data = d;
  const call = d.kind === 'call';
  document.title = `${d.title} · ${call ? 'Phone' : 'Notetaker'}`;
  $('title').textContent = d.title;
  const mins = d.durationS ? `${Math.max(1, Math.round(d.durationS / 60))} min` : '';
  $('meta').textContent = (call
    ? [d.call.direction === 'out' ? 'Outgoing call' : d.call.direction === 'voicemail' ? 'Voicemail' : 'Incoming call', when(d.when), mins, d.type, d.contact ? `with ${d.contact.name}` : '', d.call.number, d.by ? `${d.call.direction === 'out' ? 'by' : 'for'} ${d.by}` : '']
    : [d.platformName, when(d.when), mins, d.type, d.contact ? `with ${d.contact.name}` : '', d.by ? `sent by ${d.by}` : '']).filter(Boolean).join(' · ');
  $('layout').hidden = false;
  $('playerBox').classList.toggle('audio', call);
  if (call) { $('backLink').href = '/phone.html'; $('backLink').textContent = '← Calls'; }
  $('callBack').hidden = !(call && d.call.tel && window.parent !== window);
  drawCoach(d);

  const v = $('video');
  $('playerBox').hidden = !d.hasRecording;
  if (d.hasRecording && !v.src) {
    v.src = `/notetaker/bots/${encodeURIComponent(id)}/video`;
    if (Number.isFinite(startAt) && startAt > 0) { seek(startAt, false); startAt = NaN; }
  }
  const dl = $('download');
  dl.hidden = !d.hasRecording;
  dl.href = `/notetaker/bots/${encodeURIComponent(id)}/recording`;

  const msg = stageText(d);
  const busy = d.stage === 'transcribing' || d.stage === 'summarizing' || Boolean(d.coaching);
  // A message from the last action (sent, try again) stays until replaced.
  if (msg || !keepNotice) notice(msg, d.hasRecording ? 'info' : 'bad');
  keepNotice = false;
  $('retry').hidden = !d.canRetry;
  $('delOpen').hidden = !(d.mine && d.canDelete);
  $('hideOpen').hidden = !(d.mine && d.canHide);
  $('hideOpen').textContent = d.hidden ? 'Show to team' : 'Hide from team';
  $('hiddenNote').hidden = !d.hidden;
  $('hiddenText').textContent = d.mine
    ? `Hidden from the team: only you${call ? ' and Phone admins' : ' and workspace admins'} see it`
    : 'Hidden from the team';

  drawSummary(d.summary);
  if (d.lines.length !== lineEls.length) {
    drawLines(d.lines);
    drawNow(Math.max(current, 0));
  }
  const showTabs = d.hasRecording && !d.legacy && (Boolean(d.summary) || d.lines.length > 0 || busy);
  $('tabs').hidden = !showTabs;
  $('tabSummary').hidden = !d.summary;
  if (!d.summary?.actionItems?.length) $('tabActions').hidden = true;
  $('side').hidden = !showTabs;
  $('layout').classList.toggle('solo', !showTabs);
  if (first) tab = d.summary && !d.scorecard ? 'summary' : 'transcript';
  if (tab === 'actions' && $('tabActions').hidden) tab = 'summary';
  showTab(tab);
  if (!showTabs) for (const [, panel] of Object.values(tabs)) $(panel).hidden = true;
  $('trState').textContent = d.lines.length ? '' : (busy ? 'The transcript appears here when it\'s ready.' : 'No transcript.');
  $('nowCard').hidden = !d.lines.length || Boolean(d.scorecard);
  $('crmNote').hidden = !d.contact;

  $('sendOpen').hidden = !(d.mine && d.mail && d.hasRecording && !busy && d.kind !== 'call');
  const sent = (d.sent || []).flatMap((x) => x.to);
  $('sentNote').textContent = [d.recap ? `Recap emailed to you ${when(d.recap.sentAt)}.` : '', sent.length ? `Sent to ${sent.join(', ')}.` : ''].filter(Boolean).join(' ');
  drawShare(d.share);

  clearTimeout(refresh);
  if (busy) refresh = setTimeout(load, 15000);
}

async function load() {
  if (!/^(bot_[A-Za-z0-9]{8,40}|call_[a-z0-9-]{1,31}_[0-9]{14}_[0-9]{1,24})$/.test(id)) { notice('This link is incomplete. Open the meeting from the Meetings page.', 'bad'); return; }
  try {
    draw(await api(`bots/${encodeURIComponent(id)}`));
  } catch (e) {
    notice(e.message, 'bad');
  }
}

// Follow the video: highlight the line being spoken in the transcript and
// in "Now playing", and keep it in view unless the person scrolled.
$('video').addEventListener('timeupdate', () => {
  const t = $('video').currentTime;
  let i = current;
  if (i < 0 || i >= lines.length || lines[i].t > t) i = -1;
  while (i + 1 < lines.length && lines[i + 1].t <= t) i++;
  if (i === current) return;
  lineEls[current]?.classList.remove('now');
  current = i;
  drawNow(i);
  const row = lineEls[i];
  if (!row) return;
  row.classList.add('now');
  scrollToCurrent(false);
});
// Keep the line being spoken in view in the transcript, unless the person
// scrolled it in the last 5 seconds. Measured against the list itself, so it
// works wherever the panel sits.
function scrollToCurrent(force) {
  const row = lineEls[current];
  const box = $('lines');
  if (!row || $('transcriptPanel').hidden || !box.clientHeight) return;
  if (!force && Date.now() - userScrolledAt < 5000) return;
  const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
  if (force || top < box.scrollTop || top > box.scrollTop + box.clientHeight - 60) box.scrollTo({ top: Math.max(0, top - 40), behavior: force ? 'auto' : 'smooth' });
}
$('lines').addEventListener('wheel', () => { userScrolledAt = Date.now(); }, { passive: true });
$('lines').addEventListener('touchmove', () => { userScrolledAt = Date.now(); }, { passive: true });

// Search: show only matching lines (and their speaker).
$('find').addEventListener('input', () => {
  const q = $('find').value.trim().toLowerCase();
  for (const row of lineEls) {
    const txt = row.querySelector('.txt').textContent.toLowerCase();
    const who = (row.querySelector('.who')?.textContent || '').toLowerCase();
    row.hidden = Boolean(q) && !txt.includes(q) && !who.includes(q);
    row.classList.toggle('hit', Boolean(q) && !row.hidden);
  }
});

$('retry').onclick = async () => {
  $('retry').disabled = true;
  try { await api(`bots/${encodeURIComponent(id)}/retry`, { method: 'POST', body: '{}' }); keepNotice = true; notice('Trying again…', 'info'); }
  catch (e) { notice(e.message, 'bad'); }
  $('retry').disabled = false;
  setTimeout(load, 2000);
};

// --- Hide from the team ---------------------------------------------------------------
async function setHidden(body) {
  const r = await api(`bots/${encodeURIComponent(id)}/hide`, { method: 'POST', body: JSON.stringify(body) });
  keepNotice = true;
  const what = data.kind === 'call' ? 'call' : 'meeting';
  notice(r.hidden
    ? `This ${what} is hidden from the team.${r.note === 'removed' ? ' Its CRM note was taken down.' : r.note === 'kept' ? ' Its CRM note is still on the record.' : ''}`
    : `The team can see this ${what} again.${r.note === 'filing' ? ' Its CRM note is being filed again.' : ''}`, 'info');
  load();
}
$('hideOpen').onclick = async () => {
  const what = data.kind === 'call' ? 'call' : 'meeting';
  if (data.hidden) {
    if (!(await ask(`Show this ${what} to the team again? Colleagues with access can open it, find it in searches and ask the AI assistant about it.${data.noteRemoved ? ' Its note is filed on the CRM record again.' : ''}`, { ok: 'Show to team' }))) return;
    try { await setHidden({ hidden: false }); } catch (x) { notice(x.message, 'bad'); }
    return;
  }
  $('hideTitle').textContent = `Hide this ${what} from the team?`;
  $('hideText').textContent = `Only you${data.kind === 'call' ? ' and Phone admins' : ' and workspace admins'} will see it. It leaves the team's lists, their searches, the customer's history before a call, and what colleagues can ask the AI assistant about. Share links you turned on keep working.`;
  $('hideNoteRow').hidden = !data.hasNote;
  $('hideNote').checked = true;
  $('hideErr').hidden = true;
  $('hideGo').disabled = false;
  $('hideDlg').showModal();
};
$('hideCancel').onclick = () => $('hideDlg').close();
$('hideForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('hideGo').disabled = true;
  try {
    await setHidden({ hidden: true, crmNote: $('hideNote').checked });
    $('hideDlg').close();
  } catch (x) {
    $('hideErr').textContent = x.message;
    $('hideErr').hidden = false;
    $('hideGo').disabled = false;
  }
});

// --- Delete --------------------------------------------------------------------------
$('delOpen').onclick = () => {
  $('delNoteRow').hidden = !data?.hasNote;
  $('delText').textContent = data?.hasRecording
    ? 'The recording, transcript and summary are deleted for good, for everyone. This can\'t be undone.'
    : 'Nothing was recorded; this removes the meeting from your list.';
  $('delNote').checked = true;
  $('delErr').hidden = true;
  $('delDlg').showModal();
};
$('delCancel').onclick = () => $('delDlg').close();
$('delForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('delGo').disabled = true;
  try {
    await api(`bots/${encodeURIComponent(id)}/delete`, { method: 'POST', body: JSON.stringify({ crmNote: $('delNote').checked }) });
    location.replace('/notetaker.html#deleted');
  } catch (x) {
    $('delErr').textContent = x.message;
    $('delErr').hidden = false;
    $('delGo').disabled = false;
  }
});

// --- Send to participants -------------------------------------------------------
let rcpts = [];
function drawRcpts() {
  $('rcpts').replaceChildren(...rcpts.map((r, i) => {
    const li = el('li');
    const lab = el('label');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = r.on;
    cb.onchange = () => { r.on = cb.checked; };
    lab.append(cb, ' ', el('span', '', r.name ? `${r.name} <${r.email}>` : r.email));
    li.append(lab);
    if (r.added) {
      const x = el('button', 'link', 'Remove');
      x.type = 'button';
      x.onclick = () => { rcpts.splice(i, 1); drawRcpts(); };
      li.append(' ', x);
    }
    return li;
  }));
  if (!rcpts.length) $('rcpts').append(el('li', 'muted small', 'Nobody yet. The meeting apps don\'t share participants\' email addresses: add them below.'));
}
function addEmail() {
  const v = $('addEmail').value.trim().toLowerCase();
  if (!v) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { $('sendErr').textContent = `"${v}" isn't an email address.`; $('sendErr').hidden = false; return; }
  $('sendErr').hidden = true;
  if (!rcpts.some((r) => r.email === v)) rcpts.push({ email: v, name: '', on: true, added: true });
  $('addEmail').value = '';
  drawRcpts();
}
$('addBtn').onclick = addEmail;
$('addEmail').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addEmail(); } });
$('sendCancel').onclick = () => $('sendDlg').close();
$('sendOpen').onclick = () => {
  rcpts = (data.recipients || []).map((r) => ({ ...r, on: true }));
  drawRcpts();
  $('fromName').textContent = data.fromName || 'you';
  $('subject').value = data.draft?.subject || `Meeting recap: ${data.title}`;
  $('body').value = data.draft?.text || '';
  // The recording's share link, added to the email when it's sent. Ticked
  // unless this person unticked it last time (a convenience in this browser).
  const sh = data.share;
  $('sendLinkBox').hidden = !sh;
  if (sh) {
    let last = null;
    try { last = localStorage.getItem('notetaker.sendLink'); } catch {}
    $('sendLink').checked = last !== 'off';
    const until = (iso) => when(iso, { dateStyle: 'medium' });
    $('sendLinkNote').textContent = !sh.on
      ? `It turns on a link for the people you send this to, until ${until(Date.now() + sh.defaultDays * 86400_000)}. They type their email address and get a code to open it. You can turn it off any time (Share).`
      : sh.verify
        ? `It uses this meeting's link, until ${until(sh.exp)}, and invites the people you send this to: they get a code by email to open it.`
        : `It uses this meeting's link: anyone with it can watch, until ${until(sh.exp)}.`;
  }
  $('sendErr').hidden = true;
  $('sendDlg').showModal();
};
$('sendForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('addEmail').value.trim()) addEmail();
  const to = rcpts.filter((r) => r.on).map((r) => r.email);
  const err = $('sendErr');
  if (!to.length) { err.textContent = 'Tick or add at least one person.'; err.hidden = false; return; }
  if (!(await ask(`Send this recap to ${to.length === 1 ? to[0] : `${to.length} people`}?`, { ok: 'Send' }))) return;
  $('sendGo').disabled = true;
  try {
    const withShareLink = Boolean(data.share && $('sendLink').checked);
    try { localStorage.setItem('notetaker.sendLink', withShareLink || !data.share ? 'on' : 'off'); } catch {}
    const r = await api(`bots/${encodeURIComponent(id)}/send`, { method: 'POST', body: JSON.stringify({ to, subject: $('subject').value, text: $('body').value, withShareLink }) });
    if (r.share) { data.share = r.share; drawShare(r.share); }
    $('sendDlg').close();
    keepNotice = true;
    notice(r.failed?.length ? `Sent to ${r.sent.join(', ')}. Not sent to ${r.failed.join(', ')}: try again later.` : `Sent to ${r.sent.join(', ')}.`, r.failed?.length ? 'bad' : 'ok');
    load();
  } catch (x) {
    err.textContent = x.message; err.hidden = false;
  }
  $('sendGo').disabled = false;
});

// --- Share link -------------------------------------------------------------------------
// Off unless the owner turns it on. The link shows the video, summary and
// transcript to people outside the workspace until it expires or is turned off.
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function drawShare(sh) {
  $('shareOpen').hidden = !(data?.mine && sh);
  $('shareOpen').textContent = sh?.on ? 'Shared' : 'Share';
  $('shareNote').textContent = sh?.on
    ? `Link on until ${when(sh.exp, { dateStyle: 'medium' })} · ${sh.views.length ? `opened ${plural(sh.views.length, 'time')}` : 'not opened yet'}.`
    : '';
  if ($('shareDlg').open) fillShare(sh, false);
}
function fillShare(sh, fresh) {
  const on = Boolean(sh?.on);
  $('shareState').textContent = on
    ? `Sharing is on until ${when(sh.exp)}. ${sh.verify ? 'Only the people below can open it, with a code sent to their email.' : 'Anyone with the link can watch.'}`
    : `Sharing is off: nobody outside the workspace can watch this meeting.${sh?.expiredAt ? ` The last link expired ${when(sh.expiredAt)}.` : ''}`;
  $('shareLinkBox').hidden = !on;
  $('shareLink').value = on ? sh.url : '';
  $('shareOff').hidden = !on;
  $('shareGo').textContent = on ? 'Save' : 'Turn on sharing';
  if (fresh) {
    const invited = on ? sh.verify : false;
    $('shareAnyone').checked = !invited;
    $('shareInvited').checked = invited;
    $('shareEmails').value = (on && sh.emails.length ? sh.emails : (data.recipients || []).map((r) => r.email)).join('\n');
    const days = sh?.days || [7, 30, 90];
    $('shareDays').replaceChildren(
      ...(on ? [Object.assign(el('option', '', `Until ${when(sh.exp, { dateStyle: 'medium' })} (no change)`), { value: '' })] : []),
      ...days.map((n) => Object.assign(el('option', '', `${plural(n, 'day')}${on ? ' from today' : ''}`), { value: String(n) })),
    );
    $('shareDays').value = on ? '' : String(sh?.defaultDays || 30);
    $('shareErr').hidden = true;
  }
  $('shareEmailsBox').hidden = !$('shareInvited').checked;
  const views = sh?.views || [];
  $('viewsBox').hidden = !views.length;
  $('views').replaceChildren(...views.map((v) => {
    const li = el('li');
    li.append(el('span', '', v.email || 'Someone with the link'), el('span', 'muted', when(v.at)));
    return li;
  }));
}
$('shareOpen').onclick = () => { fillShare(data.share, true); $('shareDlg').showModal(); };
$('shareCancel').onclick = () => $('shareDlg').close();
for (const r of [$('shareAnyone'), $('shareInvited')]) r.onchange = () => { $('shareEmailsBox').hidden = !$('shareInvited').checked; };
$('shareCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('shareLink').value); $('shareCopy').textContent = 'Copied'; }
  catch { $('shareLink').select(); document.execCommand('copy'); $('shareCopy').textContent = 'Copied'; }
  setTimeout(() => { $('shareCopy').textContent = 'Copy'; }, 2000);
};
async function saveShare(body) {
  $('shareGo').disabled = true; $('shareOff').disabled = true;
  try {
    data.share = await api(`bots/${encodeURIComponent(id)}/share`, { method: 'POST', body: JSON.stringify(body) });
    fillShare(data.share, true);
    drawShare(data.share);
    load(); // the recap draft gains (or loses) the link
  } catch (x) {
    $('shareErr').textContent = x.message;
    $('shareErr').hidden = false;
  }
  $('shareGo').disabled = false; $('shareOff').disabled = false;
}
$('shareForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const verify = $('shareInvited').checked;
  const body = { on: true, verify, emails: verify ? $('shareEmails').value.split(/[\s,;]+/).filter(Boolean) : [] };
  if ($('shareDays').value) body.days = Number($('shareDays').value);
  saveShare(body);
});
$('shareOff').onclick = async () => {
  if (!(await ask('Turn off sharing? The link stops working right away, also for anyone watching now.', { ok: 'Turn off sharing', danger: true }))) return;
  saveShare({ on: false });
};

load();
