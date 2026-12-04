// Conversations: the Meetings tab (Send notetaker, now and coming up, the
// meetings table), the Calls tab (the calls table) and the Playbook tab.
// The tables are conversations-table.js (window.ossConversations); the tab
// is ?tab= in the address, and /phone.html opens Calls. Helpers in
// notetaker-common.js.
'use strict';

let me = null;
let platforms = ['zoom', 'google_meet', 'teams'];
let contact = null; // { type, id, name, companyId } picked from the CRM
let justSent = null; // the bot just sent: its notice goes once it records or fails
let refresh = 0;
let live = new Set(); // bots live or still being filed at the last check
const examples = { zoom: 'https://zoom.us/j/123…', google_meet: 'https://meet.google.com/abc-defg-hij', teams: 'https://teams.microsoft.com/l/meetup-join/…' };

// --- tabs --------------------------------------------------------------------------
const TABS = { meetings: ['tabMeetings', 'meetingsPanel'], calls: ['tabCalls', 'callsPanel'], playbook: ['tabPlaybook', 'playbookPanel'] };
const has = { meetings: false, calls: false, playbook: false };
let tab = '';
function showTab(which, keepAddress = false) {
  const order = ['meetings', 'calls', 'playbook'];
  if (!has[which]) which = order.find((t) => has[t]) || '';
  if (!which) return;
  const changed = which !== tab;
  tab = which;
  for (const [k, [b, panel]] of Object.entries(TABS)) {
    $(b).setAttribute('aria-selected', String(k === which));
    $(b).tabIndex = k === which ? 0 : -1;
    $(panel).hidden = k !== which;
  }
  $('sendToggle').hidden = which !== 'meetings';
  $('settingsLink').hidden = which !== 'meetings';
  document.title = `${which === 'calls' ? 'Calls' : which === 'playbook' ? 'Playbook' : 'Meetings'} · Conversations`;
  if (!changed) return;
  // A new tab starts from its own defaults: only the tab stays in the address.
  if (!keepAddress) history.replaceState(null, '', `${location.pathname}?tab=${which}`);
  window.ossConversations?.unmount($('meetingsTable'));
  window.ossConversations?.unmount($('callsTable'));
  if (which === 'meetings') window.ossConversations?.mount($('meetingsTable'), { kind: 'meeting' });
  if (which === 'calls') window.ossConversations?.mount($('callsTable'), { kind: 'call' });
  tellWhere();
}
for (const [k, [b]] of Object.entries(TABS)) {
  $(b).onclick = () => showTab(k);
  $(b).onkeydown = (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const shown = Object.keys(TABS).filter((t) => has[t]);
    const next = shown[(shown.indexOf(k) + (e.key === 'ArrowRight' ? 1 : shown.length - 1)) % shown.length];
    showTab(next);
    $(TABS[next][0]).focus();
  };
}
// Reloads the open table (a meeting was filed, a summary is ready).
function refreshTables() {
  if (tab === 'meetings') window.ossConversations?.mount($('meetingsTable'), { kind: 'meeting' });
}

// --- the playbook (Phone admins edit it; sellers read it) ---------------------------
async function loadPlaybook() {
  try {
    const p = await api('phone/playbook');
    $('playbook').value = p.playbook;
    $('playbook').readOnly = !p.canEdit;
    $('pbActions').hidden = !p.canEdit;
    $('pbNote').textContent = `The Guide in the phone panel shows this playbook during calls, and answered calls of ${Math.round(p.minS / 60)} minutes or more are scored against it.${p.canEdit ? ' Write it the way you coach: what a good call does, in order.' : ' Your Phone admins set it.'}`;
    $('pbReset').onclick = () => { $('playbook').value = p.defaultPlaybook; };
    return true;
  } catch { return false; }
}
$('pbSave').onclick = async () => {
  $('pbSave').disabled = true;
  try {
    await api('phone/playbook', { method: 'POST', body: JSON.stringify({ playbook: $('playbook').value }) });
    notice('Playbook saved. New calls are scored against it; the Guide updates in a minute or two.', 'ok');
  } catch (e) { notice(e.message, 'bad'); }
  $('pbSave').disabled = false;
};

// --- now and coming up (from /gw/me: live state) ---------------------------------
// Live, coming up, or just finished and being saved (until it's in the list).
const inNow = (b) => b.active || b.scheduled || b.settling;
function drawNow() {
  const ul = $('nowList');
  ul.replaceChildren();
  const list = (me?.bots || []).filter(inNow)
    .sort((a, b) => String(a.joinAt || a.createdAt).localeCompare(String(b.joinAt || b.createdAt)));
  for (const b of list) {
    const li = el('li', 'nowitem');
    if (b.active || b.settling) li.append(el('span', /^joined_recording$/.test(b.state) ? 'dot live' : 'dot', ''));
    else li.append(el('span', 'pill info', when(b.joinAt, { weekday: 'short', hour: 'numeric', minute: '2-digit' })));
    const info = el('div', 'rinfo');
    const name = b.booking ? `${b.booking.title} · Booking` : `${platformName[b.platform] || 'Meeting'} · ${b.active || b.settling ? 'now' : when(b.joinAt || b.createdAt)}`;
    info.append(el('b', '', name));
    const who = b.contact?.name || b.guest;
    const status = b.settling ? (b.hasRecording ? 'Saving the recording…' : 'Finishing up…') : b.active ? b.status : 'The notetaker joins a minute before it starts';
    info.append(el('span', 'mmeta', [status, who ? `with ${who}` : ''].filter(Boolean).join(' · ')));
    li.append(info);
    if (b.settling) { ul.append(li); continue; }
    const btn = el('button', '', b.scheduled ? 'Skip' : 'Stop');
    btn.type = 'button';
    btn.onclick = async () => {
      if (b.scheduled && !(await ask('Skip this meeting? The notetaker won\'t join it.', { ok: 'Skip it' }))) return;
      btn.disabled = true;
      try {
        await api(`bots/${encodeURIComponent(b.id)}/leave`, { method: 'POST', body: '{}' });
        notice(b.scheduled ? 'Skipped. The notetaker won\'t join that meeting.' : 'The notetaker is leaving. The meeting appears below shortly.', 'ok');
      } catch (e) { notice(e.message, 'bad'); }
      loadMe();
    };
    li.append(btn);
    ul.append(li);
  }
  $('now').hidden = !list.length;
}

async function loadMe() {
  clearTimeout(refresh);
  try {
    me = await api('me');
    if (Array.isArray(me.platforms) && me.platforms.length) platforms = me.platforms;
    $('meetingUrl').placeholder = `Paste the meeting link, e.g. ${examples[platforms[0]] || ''}`;
    const tips = [platforms.includes('zoom') ? 'on Zoom, click Allow when it asks to record' : '',
      platforms.some((p) => p !== 'zoom') ? `on ${joinNames(platforms.filter((p) => p !== 'zoom'))}, click Admit` : ''].filter(Boolean).join('; ');
    $('tips').firstChild.textContent = `Join the meeting first, then: ${tips}. Tell the others it's recorded. `;
    $('picker').hidden = !me.crm;
    drawNow();
    // The "on its way" notice: replaced by the reason if it couldn't record,
    // gone once it is recording.
    const sent = justSent && (me.bots || []).find((b) => b.id === justSent);
    if (sent && !sent.active && !sent.scheduled && !sent.settling) {
      justSent = null;
      if (sent.hasRecording) notice('');
      else notice(`The notetaker couldn't record: ${sent.reason || `${String(sent.status).toLowerCase()}.`}`, 'bad');
    } else if (sent && /^joined_recording/.test(sent.state)) {
      justSent = null;
      notice('');
    }
    // A meeting joins the list once the gateway has filed it (not as soon as
    // the bot leaves: that can be a minute earlier), so reload the list when
    // a bot drops out of the live set, and keep checking until then.
    const nowLive = new Set((me.bots || []).filter((b) => b.active || b.settling).map((b) => b.id));
    const filed = [...live].some((id) => !nowLive.has(id));
    live = nowLive;
    if (filed) refreshTables();
    const busy = nowLive.size > 0;
    const working = (me.bots || []).some((b) => b.stage === 'transcribing' || b.stage === 'summarizing');
    if (busy || working) refresh = setTimeout(() => { loadMe(); if (working) refreshTables(); }, busy ? 8000 : 30000);
  } catch (e) {
    notice(e.message, 'bad');
  }
}

// --- send the notetaker ------------------------------------------------------------
$('sendToggle').onclick = () => {
  const open = $('send').hidden;
  $('send').hidden = !open;
  $('sendToggle').setAttribute('aria-expanded', String(open));
  if (open) $('meetingUrl').focus();
};
$('send').onsubmit = async (ev) => {
  ev.preventDefault();
  const btn = $('sendBtn');
  btn.disabled = true;
  try {
    const r = await api('bots', { method: 'POST', body: JSON.stringify({ meetingUrl: $('meetingUrl').value, contact }) });
    justSent = r?.id || null;
    $('meetingUrl').value = '';
    choose(null);
    $('send').hidden = true;
    $('sendToggle').setAttribute('aria-expanded', 'false');
    notice('The notetaker is on its way. It appears under “Now and coming up”.', 'ok');
  } catch (e) {
    notice(e.message, 'bad');
  }
  btn.disabled = false;
  loadMe();
};

// --- CRM contact picker ------------------------------------------------------------
let pickTimer = 0, pickSeq = 0, results = [], active = -1;
const list = $('contactList'), cq = $('contactQ');
function choose(c) {
  contact = c;
  $('chosen').hidden = !c;
  $('combo').hidden = Boolean(c);
  if (c) $('chosenName').textContent = c.type === 'company' ? `${c.name} (company)` : c.name;
  cq.value = '';
  closeList();
}
function closeList() {
  list.hidden = true; list.replaceChildren(); results = []; active = -1;
  cq.setAttribute('aria-expanded', 'false'); cq.removeAttribute('aria-activedescendant');
}
function drawPicks(items, msg) {
  list.replaceChildren();
  results = items; active = -1;
  if (!items.length) list.append(el('li', 'empty', msg || 'No match in the CRM. Add them there first, or send without a contact.'));
  items.forEach((r, i) => {
    const li = el('li');
    li.id = `opt${i}`; li.setAttribute('role', 'option'); li.setAttribute('aria-selected', 'false');
    li.append(el('span', '', r.type === 'company' ? `${r.name} (company)` : r.name), el('small', '', r.detail || (r.type === 'company' ? 'Company' : 'Person')));
    li.onmousedown = (ev) => { ev.preventDefault(); choose(r); };
    list.append(li);
  });
  list.hidden = false; cq.setAttribute('aria-expanded', 'true');
}
function pickHighlight(i) {
  const opts = list.querySelectorAll('[role=option]');
  if (!opts.length) return;
  active = (i + opts.length) % opts.length;
  opts.forEach((o, j) => o.setAttribute('aria-selected', String(j === active)));
  cq.setAttribute('aria-activedescendant', opts[active].id);
  opts[active].scrollIntoView({ block: 'nearest' });
}
cq.addEventListener('input', () => {
  clearTimeout(pickTimer);
  const term = cq.value.trim();
  if (term.length < 2) return closeList();
  pickTimer = setTimeout(async () => {
    const seq = ++pickSeq;
    try {
      const r = await api(`crm/search?q=${encodeURIComponent(term)}`);
      if (seq === pickSeq) drawPicks(r.results || []);
    } catch (e) {
      if (seq === pickSeq) drawPicks([], e.message);
    }
  }, 250);
});
cq.addEventListener('keydown', (ev) => {
  if (list.hidden) return;
  if (ev.key === 'ArrowDown') { ev.preventDefault(); pickHighlight(active + 1); }
  else if (ev.key === 'ArrowUp') { ev.preventDefault(); pickHighlight(active - 1); }
  else if (ev.key === 'Enter' && active >= 0) { ev.preventDefault(); choose(results[active]); }
  else if (ev.key === 'Escape') closeList();
});
cq.addEventListener('blur', () => setTimeout(closeList, 150));
$('clearContact').onclick = () => { choose(null); cq.focus(); };

document.addEventListener('visibilitychange', () => { if (!document.hidden && has.meetings) loadMe(); });

// Which tabs this person has: Meetings with the Notetaker, Calls and
// Playbook with the Phone.
(async () => {
  const params = new URLSearchParams(location.search);
  const hash = location.hash.replace('#', '');
  let want = params.get('tab') || (['meetings', 'calls', 'playbook'].includes(hash) ? hash : '') || (location.pathname === '/phone.html' ? 'calls' : 'meetings');
  if (hash === 'deleted') {
    notice('Deleted.', 'ok');
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  const [meOk, callsOk, pbOk] = await Promise.all([
    api('me').then((d) => { me = d; return true; }).catch(() => false),
    fetch('/notetaker/conversations?kind=call&size=5', { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.ok).catch(() => false),
    loadPlaybook(),
  ]);
  has.meetings = meOk;
  has.calls = callsOk;
  has.playbook = callsOk && pbOk;
  for (const [k, [b]] of Object.entries(TABS)) $(b).hidden = !has[k];
  if (!meOk && !callsOk) { notice('You don\'t have the Notetaker or the Phone yet. Ask your workspace admin to add them for you on the People page.', 'info'); return; }
  if (!has[want]) want = '';
  showTab(want || 'meetings', Boolean(want && params.get('tab')));
  if (has.meetings) loadMe();
})();
