// Notetaker settings: Zoom connection and Booking meetings.
// Helpers in notetaker-common.js.
'use strict';

let platforms = ['zoom', 'google_meet', 'teams'];

function drawPlatforms(crm) {
  const others = platforms.filter((p) => p !== 'zoom');
  document.querySelectorAll('[data-only]').forEach((x) => { x.hidden = !platforms.includes(x.dataset.only); });
  document.querySelectorAll('.onames').forEach((x) => { x.textContent = others.map((p) => platformName[p]).join(' / '); });
  document.querySelectorAll('.others').forEach((x) => { x.hidden = !others.length; });
  document.querySelectorAll('.crmOnly').forEach((x) => { x.hidden = !crm; });
  const bookable = platforms.filter((p) => p === 'google_meet' || p === 'zoom');
  document.querySelectorAll('.bookPlatforms').forEach((x) => { x.textContent = joinNames(bookable) || 'Google Meet'; });
  $('othersNote').textContent = others.length ? `${joinNames(others, 'and')} ${others.length > 1 ? 'need' : 'needs'} no connection.` : '';
}

function drawZoom(me) {
  const st = $('zoomState');
  $('connect').hidden = true;
  $('disconnect').hidden = true;
  if (!me.zoomReady) { st.textContent = 'Zoom isn\'t set up for this workspace yet. Ask your admin.'; return; }
  st.replaceChildren();
  if (me.zoom.connected) {
    st.append(el('span', 'pill ok', 'Connected'), ` since ${when(me.zoom.connectedAt)}. The notetaker can join Zoom meetings you're in.`);
    $('disconnect').hidden = false;
  } else {
    st.append(el('span', 'pill', 'Not connected'), ' Connect once so the notetaker can join your Zoom meetings.');
    $('connect').hidden = false;
  }
}

async function load() {
  try {
    const me = await api('me');
    if (Array.isArray(me.platforms) && me.platforms.length) platforms = me.platforms;
    drawPlatforms(me.crm);
    $('zoomCard').hidden = !platforms.includes('zoom');
    if (platforms.includes('zoom')) drawZoom(me);
    $('bookCard').hidden = !me.bookings;
    $('auto').checked = me.auto !== false;
    const nl = $('notices');
    nl.replaceChildren(...(me.notices || []).map((n) => el('li', '', `${when(n.at)}: ${n.text}`)));
    nl.hidden = !(me.auto !== false && (me.notices || []).length);
  } catch (e) {
    notice(e.message, 'bad');
  }
}

$('connect').onclick = async () => {
  // Open the tab right away (still inside the click), then point it at Zoom.
  const tab = window.open('', '_blank');
  try {
    const { url } = await api('zoom/connect', { method: 'POST', body: '{}' });
    if (tab) { tab.opener = null; tab.location.href = url; } else window.location.href = url;
    notice('Finish in the Zoom tab (click Allow), then come back here.', 'info');
  } catch (e) {
    tab?.close();
    notice(e.message, 'bad');
  }
};

$('disconnect').onclick = async () => {
  if (!(await ask('Disconnect your Zoom account? The notetaker will no longer be able to join your Zoom meetings until you connect again.', { ok: 'Disconnect', danger: true }))) return;
  try { await api('zoom/disconnect', { method: 'POST', body: '{}' }); notice('Zoom disconnected.', 'ok'); }
  catch (e) { notice(e.message, 'bad'); }
  load();
};

$('auto').onchange = async (ev) => {
  const on = ev.target.checked;
  try {
    await api('auto', { method: 'POST', body: JSON.stringify({ on }) });
    notice(on ? 'Your Booking meetings will be recorded automatically.' : 'Booking meetings won\'t be recorded automatically. Meetings already scheduled stay scheduled: skip them on the Meetings page if you like.', 'ok');
  } catch (e) { ev.target.checked = !on; notice(e.message, 'bad'); }
};

// Coming back from the Zoom tab: show the new state.
window.addEventListener('focus', () => load());
load();
