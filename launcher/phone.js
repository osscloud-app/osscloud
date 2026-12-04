// Phone: a seller's line in the launcher shell. When /notetaker/phone gives
// this person a line, signs it in to the call server (JsSIP over a
// websocket, audio over WebRTC) and shows a phone button with a panel to
// dial, answer and control a call.
//
// The Guide (a button in the panel's head) shows the team's playbook as
// sections from /notetaker/phone/guide, picking up from earlier calls with
// the same customer (/notetaker/phone/context).
//
// Dials on postMessage({ type: 'oss:phone-dial', number, personId }) from
// the CRM frame (edge/oss/phone.js), the Phone and Notetaker frames, and
// the launcher's own origin.
// Uses $, el, announce and frameFor from app.js.
'use strict';

(() => {
  const ICON = {
    phone: '<path d="M5 4h3l2 5-2.5 1.5a11 11 0 0 0 6 6L15 14l5 2v3a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
    hang: '<path d="M3 15.5c5-5 13-5 18 0l-2.5 2.5-3.5-2v-2.5a10 10 0 0 0-6 0V16l-3.5 2z"/>',
    mic: '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5 11a7 7 0 0 0 14 0M12 18v3"/>',
    micOff: '<path d="M3 3l18 18M9 9v3a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.7-1.3M5 11a7 7 0 0 0 11.6 5.3M19 11a7 7 0 0 1-.6 2.7M12 18v3"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    keypad: '<path d="M6 5h.01M12 5h.01M18 5h.01M6 11h.01M12 11h.01M18 11h.01M6 17h.01M12 17h.01M18 17h.01" stroke-width="3.2"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    guide: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11M9 8h6"/>',
  };
  const svg = (k, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
  // Two-digit country codes; the others are 1 and 7 (one digit) or three digits.
  const TWO_DIGIT = new Set('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(' '));
  const countryCode = (d) => (/^[17]/.test(d) ? d[0] : TWO_DIGIT.has(d.slice(0, 2)) ? d.slice(0, 2) : d.slice(0, 3));
  const KEYS = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']];

  const ph = { line: null, ua: null, session: null, status: 'off', muted: false, held: false, started: 0, tick: 0, ring: null, keypad: false, who: '', personId: '' };

  // "+<country code><number>" from what people type or copy: with + or 00
  // first, or else a number in the country of the line's first number
  // (a leading 0 dropped, except in Italy; for country code 1, 10 digits).
  function normalize(raw) {
    const s = String(raw || '').trim();
    if (/^\*43$/.test(s)) return s;
    let d = s.replace(/[^0-9]/g, '');
    const home = countryCode(String(ph.line?.numbers?.[0] || '').slice(1));
    if (s.startsWith('+')) { /* already international */ }
    else if (d.startsWith('00')) d = d.slice(2);
    else if (home === '1') d = d.length === 10 ? `1${d}` : d.startsWith('011') ? d.slice(3) : d.length === 11 && d.startsWith('1') ? d : '';
    else if (home) d = home + (d.startsWith('0') && home !== '39' ? d.slice(1) : d);
    else return '';
    if (!/^[1-9]\d{6,14}$/.test(d)) return '';
    if (d.startsWith('1') && !/^1[2-9]\d{2}[2-9]\d{6}$/.test(d)) return '';
    return `+${d}`;
  }
  const pretty = (n) => {
    const s = String(n || '');
    const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(s);
    if (m) return `+1 (${m[1]}) ${m[2]}-${m[3]}`;
    if (!/^\+\d{7,15}$/.test(s)) return s;
    const cc = countryCode(s.slice(1));
    return `+${cc} ${s.slice(1 + cc.length)}`;
  };
  // The line's rule for a number (longest prefix first): [prefix, caller ID or null], or undefined.
  const ruleFor = (n) => (ph.line?.dial || []).find(([p]) => n.slice(1).startsWith(p));
  const fromFor = (n) => {
    const r = /^\+\d+$/.test(n) ? ruleFor(n) : null;
    return r?.[1] && ph.line.numbers.length > 1 ? `From your number ${pretty(r[1])}` : '';
  };

  // --- markup --------------------------------------------------------------------
  // Two buttons open the panel: in an app's header (before Reload) and on the
  // home page (beside the status chip).
  const mkBtn = (cls) => el('button', { type: 'button', class: cls, 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'phone-panel', 'aria-label': 'Phone', title: 'Phone', hidden: true, html: `${svg('phone', 18)}<span class="phone-btn-label"></span>` });
  const btns = [mkBtn('icon-btn phone-btn'), mkBtn('chip glass phone-btn phone-home')];
  let lastBtn = btns[0];
  const panel = el('section', { class: 'phone-panel', id: 'phone-panel', role: 'dialog', 'aria-labelledby': 'phone-title', hidden: true });
  panel.innerHTML = `
    <div class="panel-head" title="Drag to move; double-click to put it back">
      <h2 id="phone-title" tabindex="-1">Phone</h2>
      <span class="phone-line" id="phone-line"></span>
      <button type="button" class="phone-guide-btn" id="phone-guide-btn" aria-pressed="false" aria-controls="phone-guide" hidden>${svg('guide', 16)}<span>Guide</span></button>
      <button type="button" class="x-close" id="phone-x" aria-label="Close the phone panel">${svg('close', 16)}</button>
    </div>
    <p class="phone-status" id="phone-status" role="status"></p>
    <form class="phone-dial" id="phone-dial" autocomplete="off">
      <label class="sr-only" for="phone-num">Number to call</label>
      <input type="tel" id="phone-num" inputmode="tel" placeholder="Number to call" maxlength="24" aria-describedby="phone-from">
      <p class="phone-from" id="phone-from"></p>
      <div class="phone-keys" id="phone-keys" role="group" aria-label="Keypad"></div>
      <button type="submit" class="phone-go" id="phone-go">${svg('phone')}<span>Call</span></button>
    </form>
    <div class="phone-call" id="phone-call" hidden>
      <p class="phone-who" id="phone-who"></p>
      <p class="phone-time" id="phone-time" aria-live="off"></p>
      <div class="phone-keys" id="phone-dtmf" role="group" aria-label="Keypad" hidden></div>
      <div class="phone-ctl">
        <button type="button" id="phone-answer" class="phone-go" hidden>${svg('phone')}<span>Answer</span></button>
        <button type="button" id="phone-mute" aria-pressed="false">${svg('mic')}<span>Mute</span></button>
        <button type="button" id="phone-hold" aria-pressed="false">${svg('pause')}<span>Hold</span></button>
        <button type="button" id="phone-pad" aria-pressed="false">${svg('keypad')}<span>Keypad</span></button>
        <button type="button" id="phone-end" class="phone-end">${svg('hang')}<span>End</span></button>
      </div>
    </div>
    <section class="phone-guide" id="phone-guide" aria-label="Call guide" hidden></section>
    <details class="phone-sound" id="phone-sound">
      <summary>Microphone and speaker</summary>
      <label for="phone-mic">Microphone</label>
      <select id="phone-mic"></select>
      <label for="phone-spk">Speaker</label>
      <select id="phone-spk"></select>
      <p class="phone-from" id="phone-sound-note"></p>
      <button type="button" class="phone-allow" id="phone-allow" hidden>Allow the microphone to list devices</button>
    </details>
    <audio id="phone-audio" autoplay></audio>`;
  document.body.append(panel);
  if ($('reload')) $('reload').before(btns[0]); else document.body.append(btns[0]);
  if ($('chip')) $('chip').after(btns[1]); else document.body.append(btns[1]);
  for (const [k, sub] of KEYS) {
    for (const box of ['phone-keys', 'phone-dtmf']) {
      $(box).append(el('button', { type: 'button', 'data-key': k, 'aria-label': k, html: `<b>${k}</b><small>${sub}</small>` }));
    }
  }

  // --- panel -----------------------------------------------------------------------
  function open(focus = true) {
    panel.hidden = false;
    place(savedPos());
    for (const b of btns) b.setAttribute('aria-expanded', 'true');
    if (focus) (ph.session ? $('phone-end') : $('phone-num')).focus();
  }
  function close() {
    panel.hidden = true;
    for (const b of btns) b.setAttribute('aria-expanded', 'false');
    if (lastBtn.offsetParent) lastBtn.focus();
  }
  for (const b of btns) b.addEventListener('click', () => { lastBtn = b; if (panel.hidden) open(); else close(); });
  $('phone-x').addEventListener('click', close);
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });

  // --- moving the panel by its title bar, kept in this browser ----------------------
  const POS_KEY = 'launcher:phone:pos';
  const head = panel.querySelector('.panel-head');
  const savedPos = () => { try { return JSON.parse(localStorage.getItem(POS_KEY)); } catch { return null; } };
  // Puts the panel at pos ({ left, top }), kept inside the window; null: back under the header.
  function place(pos) {
    if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) {
      panel.style.left = panel.style.top = panel.style.right = panel.style.maxHeight = '';
      return;
    }
    const w = panel.offsetWidth || 320;
    const left = Math.min(Math.max(8, pos.left), Math.max(8, innerWidth - w - 8));
    const top = Math.min(Math.max(8, pos.top), Math.max(8, innerHeight - 120));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = 'auto';
    panel.style.maxHeight = `${innerHeight - top - 8}px`;
  }
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const r = panel.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    panel.classList.add('moving');
    const move = (ev) => place({ left: ev.clientX - dx, top: ev.clientY - dy });
    const up = () => {
      for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) head.removeEventListener(t, f);
      panel.classList.remove('moving');
      try { localStorage.setItem(POS_KEY, JSON.stringify({ left: panel.offsetLeft, top: panel.offsetTop })); } catch { /* private window */ }
    };
    for (const [t, f] of [['pointermove', move], ['pointerup', up], ['pointercancel', up]]) head.addEventListener(t, f);
    e.preventDefault();
  });
  head.addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    try { localStorage.removeItem(POS_KEY); } catch { /* private window */ }
    place(null);
  });
  addEventListener('resize', () => { if (!panel.hidden && savedPos()) place(savedPos()); });

  function setStatus(text) { $('phone-status').textContent = text; }
  // The buttons' text: the call's state or time; "Phone" on the home button.
  function setLabels(text) {
    btns[0].querySelector('.phone-btn-label').textContent = text;
    btns[1].querySelector('.phone-btn-label').textContent = text || 'Phone';
  }
  function render() {
    const s = ph.session;
    $('phone-dial').hidden = Boolean(s);
    $('phone-call').hidden = !s;
    const ready = ph.status === 'ready';
    $('phone-go').disabled = !ready;
    for (const b of btns) {
      b.classList.toggle('on-call', Boolean(s));
      b.classList.toggle('offline', !ready && !s);
    }
    const live = Boolean(s?.isEstablished?.());
    setLabels(s ? ($('phone-time').textContent || (s.direction === 'incoming' ? 'Incoming…' : 'Calling…')) : '');
    for (const b of ['phone-mute', 'phone-hold', 'phone-pad']) $(b).disabled = !live;
    if (!s) setStatus(ready ? '' : ph.status === 'connecting' ? 'Connecting your line…' : 'Your line is offline. It reconnects by itself; check your connection.');
    $('phone-from').textContent = fromFor(normalize($('phone-num').value));
    $('phone-mute').setAttribute('aria-pressed', String(ph.muted));
    $('phone-mute').innerHTML = `${svg(ph.muted ? 'micOff' : 'mic')}<span>${ph.muted ? 'Unmute' : 'Mute'}</span>`;
    $('phone-hold').setAttribute('aria-pressed', String(ph.held));
    $('phone-hold').querySelector('span').textContent = ph.held ? 'Resume' : 'Hold';
    $('phone-pad').setAttribute('aria-pressed', String(ph.keypad));
    $('phone-dtmf').hidden = !ph.keypad;
  }
  $('phone-num').addEventListener('input', render);
  $('phone-keys').addEventListener('click', (e) => {
    const k = e.target.closest('[data-key]')?.dataset.key;
    if (!k) return;
    const n = $('phone-num');
    n.value = (n.value + k).slice(0, 24);
    n.focus();
    render();
  });
  $('phone-dial').addEventListener('submit', (e) => { e.preventDefault(); dial($('phone-num').value); });
  $('phone-dtmf').addEventListener('click', (e) => {
    const k = e.target.closest('[data-key]')?.dataset.key;
    if (k && ph.session?.isEstablished()) { try { ph.session.sendDTMF(k); } catch { /* ended */ } }
  });
  $('phone-mute').addEventListener('click', () => {
    if (!ph.session) return;
    if (ph.muted) ph.session.unmute({ audio: true }); else ph.session.mute({ audio: true });
    ph.muted = !ph.muted;
    render();
  });
  $('phone-hold').addEventListener('click', () => {
    if (!ph.session?.isEstablished()) return;
    if (ph.held) ph.session.unhold(); else ph.session.hold();
    ph.held = !ph.held;
    render();
  });
  $('phone-pad').addEventListener('click', () => { ph.keypad = !ph.keypad; render(); });
  $('phone-end').addEventListener('click', () => { try { ph.session?.terminate(); } catch { /* ended */ } });
  $('phone-answer').addEventListener('click', answer);

  // --- the guide ---------------------------------------------------------------------
  // Shown or hidden with the Guide button (kept in this browser). On each
  // call it loads the customer's history (/notetaker/phone/context), opens
  // the section for where they are, resumes after the step the last
  // conversation reached and ticks the questions they already answered.
  const GUIDE_KEY = 'launcher:phone:guide';
  const gd = { data: null, off: false, wait: 0, call: 0, ctx: null, applied: false, kind: '', step: 0, branch: -1, obj: -1, asked: new Set() };
  const guideWanted = () => { try { return localStorage.getItem(GUIDE_KEY) !== 'off'; } catch { return true; } };
  async function loadGuide() {
    clearTimeout(gd.wait);
    try {
      const r = await fetch('/notetaker/phone/guide', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
      if (!r.ok) return;
      const d = await r.json();
      gd.off = Boolean(d.off);
      if (d.ready) gd.data = d.guide;
      else if (!gd.off) gd.wait = setTimeout(loadGuide, 20_000);
    } catch { gd.wait = setTimeout(loadGuide, 60_000); }
    showGuide();
  }
  // A new call: start over, then load what the team knows about this customer.
  async function guideForCall(number, personId) {
    const call = ++gd.call;
    gd.ctx = null; gd.applied = false; gd.kind = ''; gd.step = 0; gd.branch = -1; gd.obj = -1; gd.asked = new Set();
    showGuide();
    const q = new URLSearchParams();
    if (personId) q.set('person', personId);
    if (/^\+\d{7,15}$/.test(String(number || ''))) q.set('number', number);
    if (![...q.keys()].length) return;
    try {
      const r = await fetch(`/notetaker/phone/context?${q}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
      if (!r.ok || call !== gd.call) return;
      gd.ctx = await r.json();
    } catch { return; }
    if (gd.ctx.name && ph.session && call === gd.call) {
      ph.who = `${gd.ctx.name} · ${ph.who}`;
      $('phone-who').textContent = ph.who;
    }
    showGuide();
  }
  const sections = () => gd.data?.sections || [];
  const sectionOf = (kind) => sections().find((s) => s.kind === kind) || sections()[0] || null;
  // With both the guide and the history: the section, the step and the ticks to start from.
  function applyContext() {
    if (gd.applied || !gd.data || !gd.ctx) return;
    gd.applied = true;
    const c = gd.ctx;
    const sec = sectionOf(c.stage);
    if (!sec) return;
    gd.kind = sec.kind;
    if (c.last?.reached && c.last.stage === sec.kind && c.last.outcome !== 'meeting booked') {
      const i = sec.steps.findIndex((x) => x.label === c.last.reached);
      if (i >= 0) gd.step = Math.min(i + 1, sec.steps.length - 1);
    }
    sec.questions.forEach((q, i) => { if (c.answers?.[q]) gd.asked.add(i); });
  }
  function showGuide() {
    const btn = $('phone-guide-btn');
    btn.hidden = gd.off || !ph.line;
    const on = !btn.hidden && guideWanted();
    btn.setAttribute('aria-pressed', String(on));
    $('phone-guide').hidden = !on;
    panel.classList.toggle('has-guide', on);
    if (!panel.hidden && savedPos()) place(savedPos());
    if (on) renderGuide();
  }
  $('phone-guide-btn').addEventListener('click', () => {
    try { localStorage.setItem(GUIDE_KEY, guideWanted() ? 'off' : 'on'); } catch { /* private window */ }
    showGuide();
  });
  // A row of buttons; the pressed one is `cur`. With `toggle`, pressing it again unpicks it.
  function chips(label, items, cur, pick, toggle = false) {
    return el('div', { class: 'pg-chips', role: 'group', 'aria-label': label }, items.map((t, i) => el('button', {
      type: 'button', 'aria-pressed': String(cur === i), 'data-k': `${label}|${i}`, text: t,
      onclick: () => { pick(toggle && cur === i ? -1 : i); renderGuide(); },
    })));
  }
  const block = (title, ...kids) => el('div', { class: 'pg-block' }, [el('h3', { text: title }), ...kids]);
  const says = (lines) => lines.map((t) => el('p', { text: t }));
  const day = (at) => { const d = new Date(at); return Number.isNaN(+d) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
  const mins = (s) => (s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
  // What the team knows from earlier calls and meetings with this customer,
  // and the section's lines to open with when calling them again.
  function lastTime(c, sec) {
    if (!c) return null;
    const rows = [];
    const again = () => { if ((c.last || c.attempts) && sec?.again?.length) rows.push(el('div', { class: 'pg-again' }, [el('p', { class: 'pg-meta', text: 'Open with' }), ...says(sec.again)])); };
    if (c.last) {
      rows.push(el('p', { class: 'pg-meta', text: ['Last time', day(c.last.at), c.last.by, mins(c.last.talkS)].filter(Boolean).join(' · ') }));
      if (c.last.note) rows.push(el('p', { text: c.last.note }));
      if (c.last.callBack) rows.push(el('p', { class: 'pg-tip', text: `Asked to be called back ${c.last.callBack}.` }));
      if (c.attempts) rows.push(el('p', { class: 'pg-tip', text: `Since then: ${c.attempts} ${c.attempts === 1 ? 'call' : 'calls'} without a conversation.` }));
    } else if (c.attempts) {
      rows.push(el('p', { class: 'pg-meta', text: `Tried ${c.attempts} ${c.attempts === 1 ? 'time' : 'times'} before, no conversation yet` }));
      const r = c.recent?.[0];
      if (r) rows.push(el('p', { class: 'pg-tip', text: `Last: ${day(r.at)}, ${r.what.toLowerCase()}${r.by ? ` (${r.by})` : ''}.` }));
    } else if (c.recent?.length) {
      const r = c.recent[0];
      rows.push(el('p', { class: 'pg-meta', text: ['Last time', day(r.at), r.by].filter(Boolean).join(' · ') }), el('p', { text: r.what }));
    } else {
      rows.push(el('p', { class: 'pg-meta', text: 'First call with them' }));
    }
    again();
    return el('div', { class: 'pg-last', role: 'note', 'aria-label': 'Earlier contact' }, rows);
  }
  function renderGuide() {
    const box = $('phone-guide');
    if (!gd.data) {
      box.replaceChildren(el('p', { class: 'pg-wait', text: 'Your guide is being made from the team\'s playbook. It shows here in a minute or two.' }));
      return;
    }
    applyContext();
    const keep = box.scrollTop;
    const focused = box.contains(document.activeElement) ? (document.activeElement.dataset.k || document.activeElement.id) : '';
    const all = sections();
    const g = sectionOf(gd.kind);
    const parts = [];
    if (ph.session) parts.push(lastTime(gd.ctx, sectionOf(gd.kind)));
    if (all.length > 1) {
      parts.push(chips('Kind of call', all.map((s) => s.name), all.indexOf(g), (i) => {
        gd.kind = all[i].kind; gd.step = 0; gd.branch = -1; gd.obj = -1;
        gd.asked = new Set(all[i].questions.map((q, j) => (gd.ctx?.answers?.[q] ? j : -1)).filter((j) => j >= 0));
      }));
    }
    if (!g) { box.replaceChildren(...parts.filter(Boolean)); return; }
    if (g.goal) parts.push(el('p', { class: 'pg-goal', text: g.goal }));
    if (g.steps.length) {
      const st = g.steps[Math.min(gd.step, g.steps.length - 1)];
      parts.push(block('Call flow',
        chips('Call flow', g.steps.map((x, i) => `${i + 1}. ${x.label}`), gd.step, (i) => { gd.step = i; }),
        el('div', { class: 'pg-say' }, [...says(st.say), ...(st.tips || []).map((t) => el('p', { class: 'pg-tip', text: t }))])));
    }
    if (g.branches.length) {
      const b = g.branches[gd.branch];
      const title = g.branchesTitle || 'Paths';
      parts.push(block(title,
        chips(title, g.branches.map((x) => x.label), gd.branch, (i) => { gd.branch = i; }, true),
        b ? el('dl', { class: 'pg-card' }, [
          ...(b.ask ? [el('dt', { text: 'Ask' }), el('dd', { text: b.ask })] : []),
          ...(b.match ? [el('dt', { text: 'Offer' }), el('dd', { text: b.match })] : []),
          ...(b.next ? [el('dt', { text: 'Then' }), el('dd', { text: b.next })] : []),
        ]) : null));
    }
    if (g.questions.length) {
      parts.push(block(`Questions · ${gd.asked.size} of ${g.questions.length} asked`,
        el('ul', { class: 'pg-qs' }, g.questions.map((q, i) => {
          const id = `pg-q${i}`;
          const cb = el('input', { type: 'checkbox', id, onchange: () => { if (cb.checked) gd.asked.add(i); else gd.asked.delete(i); renderGuide(); } });
          cb.checked = gd.asked.has(i);
          const said = gd.ctx?.answers?.[q];
          return el('li', {}, [cb, el('label', { for: id }, [el('span', { class: 'pg-q', text: q }), said ? el('small', { class: 'pg-ans', text: `Earlier: ${said}` }) : null])]);
        }))));
    }
    if (g.objections.length) {
      const o = g.objections[gd.obj];
      parts.push(block('If they say',
        chips('If they say', g.objections.map((x) => x.label), gd.obj, (i) => { gd.obj = i; }, true),
        o ? el('p', { class: 'pg-card', text: o.answer }) : null));
    }
    if (g.close.say.length) parts.push(el('div', { class: 'pg-block pg-close' }, [el('h3', { text: g.close.title || 'Close' }), ...says(g.close.say)]));
    box.replaceChildren(...parts.filter(Boolean));
    box.scrollTop = keep;
    if (focused) [...box.querySelectorAll('button, input')].find((n) => (n.dataset.k || n.id) === focused)?.focus();
  }

  // --- microphone and speaker (kept in this browser) --------------------------------
  const DEV_KEY = 'launcher:phone:devices';
  const devPref = () => { try { return JSON.parse(localStorage.getItem(DEV_KEY)) || {}; } catch { return {}; } };
  const saveDev = (patch) => { try { localStorage.setItem(DEV_KEY, JSON.stringify({ ...devPref(), ...patch })); } catch { /* private window */ } };
  const canPickSpeaker = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
  async function fillDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) { $('phone-sound').hidden = true; return; }
    const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const pref = devPref();
    const fill = (sel, kind, chosen) => {
      const ds = list.filter((d) => d.kind === kind);
      sel.replaceChildren(el('option', { value: '', text: 'System default' }), ...ds.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => el('option', { value: d.deviceId, text: d.label || `${kind === 'audioinput' ? 'Microphone' : 'Speaker'} ${i + 1}` })));
      sel.value = ds.some((d) => d.deviceId === chosen) ? chosen : '';
    };
    fill($('phone-mic'), 'audioinput', pref.mic);
    fill($('phone-spk'), 'audiooutput', pref.spk);
    $('phone-spk').disabled = !canPickSpeaker;
    const named = list.some((d) => d.label);
    $('phone-allow').hidden = named;
    $('phone-sound-note').textContent = !named ? 'Your devices are listed once the browser has allowed the microphone.'
      : !canPickSpeaker ? 'This browser plays calls on the system\'s speaker; change it in the system\'s sound settings.' : '';
  }
  // The chosen microphone for the next call; the default one when it is not connected.
  const micConstraint = () => { const id = devPref().mic; return id ? { deviceId: { ideal: id } } : true; };
  async function applySpeaker() {
    const id = devPref().spk || '';
    if (canPickSpeaker) { try { await $('phone-audio').setSinkId(id); } catch { /* device gone */ } }
  }
  $('phone-mic').addEventListener('change', () => { saveDev({ mic: $('phone-mic').value }); setStatus(ph.session ? 'The new microphone is used from your next call.' : ''); });
  $('phone-spk').addEventListener('change', () => { saveDev({ spk: $('phone-spk').value }); applySpeaker(); });
  // Asks for the microphone once, so the browser names the devices.
  $('phone-allow').addEventListener('click', async () => {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const t of st.getTracks()) t.stop();
    } catch { $('phone-sound-note').textContent = 'The browser didn\'t allow the microphone. Allow it for this site in the browser\'s settings.'; return; }
    fillDevices();
  });
  $('phone-sound').addEventListener('toggle', () => { if ($('phone-sound').open) fillDevices(); });
  navigator.mediaDevices?.addEventListener?.('devicechange', () => { if ($('phone-sound').open) fillDevices(); });
  applySpeaker();

  // --- the line --------------------------------------------------------------------
  function loadLib() {
    if (window.JsSIP) return Promise.resolve();
    return new Promise((ok, fail) => {
      const s = el('script', { src: '/jssip.js' });
      s.onload = ok;
      s.onerror = () => fail(new Error('jssip.js'));
      document.head.append(s);
    });
  }

  async function start() {
    let line;
    try {
      const r = await fetch('/notetaker/phone', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
      if (!r.ok) return; // no line for this person
      line = await r.json();
    } catch { return; }
    if (!line?.wsUrl || !line.uri || !line.password) return;
    ph.line = line;
    $('phone-line').textContent = (line.numbers || []).map(pretty).join(' · ');
    for (const b of btns) b.hidden = false;
    loadGuide();
    try { await loadLib(); } catch { ph.status = 'off'; render(); return; }
    ph.status = 'connecting';
    render();
    const ua = new window.JsSIP.UA({
      sockets: [new window.JsSIP.WebSocketInterface(line.wsUrl)],
      uri: line.uri, authorization_user: line.user, password: line.password,
      register: true, register_expires: 300, session_timers: false, user_agent: 'Launcher phone',
      connection_recovery_min_interval: 2, connection_recovery_max_interval: 30,
    });
    ua.on('registered', () => { ph.status = 'ready'; render(); });
    ua.on('unregistered', () => { ph.status = 'off'; render(); });
    ua.on('registrationFailed', () => { ph.status = 'off'; render(); });
    ua.on('disconnected', () => { if (ph.status === 'ready') { ph.status = 'connecting'; render(); } });
    ua.on('newRTCSession', (e) => (e.originator === 'remote' ? incoming(e.session, e.request) : null));
    ua.start();
    ph.ua = ua;
    window.addEventListener('beforeunload', () => { try { ua.stop(); } catch { /* gone */ } });
  }

  // Audio from the other side.
  function wire(s) {
    const attach = () => {
      const pc = s.connection;
      if (!pc) return;
      pc.addEventListener('track', (ev) => { $('phone-audio').srcObject = ev.streams[0] || new MediaStream([ev.track]); });
    };
    if (s.connection) attach(); else s.on('peerconnection', attach);
    s.on('confirmed', () => {
      stopRing();
      ph.started = Date.now();
      clearInterval(ph.tick);
      ph.tick = setInterval(timer, 1000);
      timer();
      setStatus('');
      $('phone-answer').hidden = true;
      render();
      announce(`Connected with ${ph.who}`);
    });
    s.on('progress', () => { if (s.direction === 'outgoing') setStatus('Ringing…'); });
    const done = (e) => {
      stopRing();
      clearInterval(ph.tick);
      const why = e?.cause && e.cause !== 'Terminated' && e.cause !== 'Canceled' ? reason(e.cause) : '';
      ph.session = null;
      ph.muted = ph.held = ph.keypad = false;
      showGuide();
      $('phone-audio').srcObject = null;
      $('phone-time').textContent = '';
      render();
      setStatus(why || (ph.started ? 'Call ended. It will be under Phone and in the CRM in a few minutes.' : 'Call ended.'));
      announce(why || 'Call ended');
      ph.started = 0;
    };
    s.on('ended', done);
    s.on('failed', done);
  }
  const reason = (c) => ({ Busy: 'The line is busy.', 'Rejected': 'The call was declined.', 'Unavailable': 'They couldn\'t be reached.', 'Not Found': 'That number can\'t be called from here.', 'User Denied Media Access': 'The browser didn\'t allow the microphone. Allow it for this site, then try again.', 'No Answer': 'No answer.', 'Address Incomplete': 'That number isn\'t complete.', 'Connection Error': 'Your line lost its connection.' })[c] || `The call ended (${c}).`;
  function timer() {
    const s = Math.floor((Date.now() - ph.started) / 1000);
    $('phone-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    setLabels($('phone-time').textContent);
  }

  function dial(raw, personId = '') {
    if (!ph.line) return false;
    open(false);
    if (ph.session) { setStatus('Finish this call first.'); return false; }
    const n = normalize(raw);
    if (!n) { setStatus('Enter a phone number: a local one, or + and the country code.'); $('phone-num').focus(); return false; }
    if (n !== '*43' && ph.line.dial?.length && !ruleFor(n)?.[1]) { setStatus(`Your line can't call ${pretty(n)}.`); $('phone-num').focus(); return false; }
    if (ph.status !== 'ready') { setStatus('Your line isn\'t connected yet. Try again in a moment.'); return false; }
    $('phone-num').value = n === '*43' ? n : pretty(n);
    ph.who = n === '*43' ? 'Echo test' : pretty(n);
    ph.personId = /^[0-9a-f-]{36}$/.test(personId) ? personId : '';
    const host = new URL(ph.line.uri.replace(/^sip:/, 'sip://')).hostname;
    let s;
    try {
      s = ph.ua.call(`sip:${n}@${host}`, {
        mediaConstraints: { audio: micConstraint(), video: false },
        pcConfig: { iceServers: [] },
        extraHeaders: ph.personId ? [`X-Oss-Person: ${ph.personId}`] : [],
      });
    } catch (e) { setStatus(`The call couldn't start (${e.message}).`); return false; }
    ph.session = s;
    wire(s);
    guideForCall(n, ph.personId);
    $('phone-who').textContent = ph.who;
    $('phone-answer').hidden = true;
    render();
    setStatus(`Calling… ${fromFor(n)}`);
    $('phone-end').focus();
    return true;
  }

  function incoming(s, req) {
    if (ph.session) { s.terminate({ status_code: 486, reason_phrase: 'Busy Here' }); return; }
    const num = normalize(req?.from?.uri?.user || s.remote_identity?.uri?.user || '');
    ph.session = s;
    ph.who = num ? pretty(num) : 'Unknown number';
    wire(s);
    guideForCall(num, '');
    $('phone-who').textContent = ph.who;
    $('phone-answer').hidden = false;
    render();
    open(false);
    $('phone-answer').focus();
    setStatus('Incoming call');
    announce(`Incoming call from ${ph.who}`);
    startRing();
    if (document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
      try {
        const nt = new Notification('Incoming call', { body: ph.who, tag: 'phone-call', requireInteraction: true });
        nt.onclick = () => { window.focus(); nt.close(); };
        s.on('ended', () => nt.close());
        s.on('failed', () => nt.close());
        s.on('confirmed', () => nt.close());
      } catch { /* not allowed */ }
    }
  }
  function answer() {
    if (!ph.session || ph.session.direction !== 'incoming') return;
    stopRing();
    ph.session.answer({ mediaConstraints: { audio: micConstraint(), video: false }, pcConfig: { iceServers: [] } });
    $('phone-answer').hidden = true;
  }

  // A soft North American ring (440 + 480 Hz, 2 s on, 4 s off) until answered.
  function startRing() {
    stopRing();
    try {
      const ac = new AudioContext();
      if (devPref().spk && typeof ac.setSinkId === 'function') ac.setSinkId(devPref().spk).catch(() => {});
      const g = ac.createGain();
      g.gain.value = 0;
      g.connect(ac.destination);
      for (const f of [440, 480]) { const o = ac.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); }
      const t0 = ac.currentTime;
      for (let i = 0; i < 10; i++) {
        g.gain.setValueAtTime(0.08, t0 + i * 6);
        g.gain.setValueAtTime(0, t0 + i * 6 + 2);
      }
      ph.ring = ac;
    } catch { /* no audio */ }
  }
  function stopRing() { try { ph.ring?.close(); } catch { /* closed */ } ph.ring = null; }

  // Dial requests from the CRM's frame and the launcher's own pages.
  window.addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked in frameFor
    if (e.data?.type !== 'oss:phone-dial') return;
    const f = typeof frameFor === 'function' ? frameFor(e) : null;
    const own = e.origin === location.origin;
    if (!f && !own) return;
    if (f && !['crm', 'phone', 'notetaker'].includes(f.app.id)) return;
    dial(String(e.data.number || '').slice(0, 40), String(e.data.personId || ''));
  });
  // A dial link opened in the launcher (/#phone-dial=+12125550100).
  const fromHash = () => {
    const m = /[#&]phone-dial=([+0-9]{7,16})(?:&person=([0-9a-f-]{36}))?/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    const go = () => (ph.status === 'ready' ? dial(m[1], m[2] || '') : setTimeout(go, 500));
    setTimeout(go, 300);
  };

  window.ossPhone = { dial: (n, personId) => dial(n, personId) };
  start().then(fromHash);
})();
