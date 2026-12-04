// The parts of a room that talk to the server while it's open: the chat box.
// In the seller's preview only the live price total runs.
(function () {
  var m = /^\/r\/([A-Za-z0-9_-]+)/.exec(location.pathname);
  var base = m ? '/r/' + m[1] : '';

  // The colours switch: auto, light or dark, kept in this browser (theme.js).
  var picks = document.querySelectorAll('[data-theme-pick]');
  function showPick() { var now = window.roomTheme ? window.roomTheme.get() : 'auto'; picks.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-theme-pick') === now ? 'true' : 'false'); }); }
  picks.forEach(function (b) { b.addEventListener('click', function () { if (window.roomTheme) window.roomTheme.set(b.getAttribute('data-theme-pick')); showPick(); }); });
  showPick();

  // The bottom bar's and the sticky top's heights, so the chat button sits
  // above the bar and focused items aren't scrolled under either.
  function track(sel, name) {
    var e = document.querySelector(sel);
    if (!e) return;
    var set = function () { document.documentElement.style.setProperty(name, e.offsetHeight + 'px'); };
    set();
    if (window.ResizeObserver) new ResizeObserver(set).observe(e);
  }
  track('.bar-bottom', '--bar-h');
  track('.head', '--head-h');

  // A link to a part of the page (#files) lands there once the page has its
  // sizes; coming back through history keeps the browser's own scroll spot.
  var nav = window.performance && performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  if (location.hash.length > 1 && !(nav && nav.type === 'back_forward')) {
    window.addEventListener('load', function () {
      var t = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (t) t.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
  }

  // Opening a file's viewer notes this page, so the viewer's Back can return
  // to it, scrolled where it was.
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href*="/f/"][href*="/view"]');
    if (a) try { sessionStorage.setItem('room-back', location.pathname); } catch (x) { /* storage off */ }
  });

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function when(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function money(n, cur) {
    var s = Number(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
    return cur ? s + ' ' + cur : s;
  }
  function post(path, body) {
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { var x = new Error(d.message || 'Something went wrong. Try again.'); x.data = d; throw x; } return d; }); });
  }

  // --- price options: the live total, and Accept and sign ------------------------
  var accept = document.getElementById('accept');
  document.querySelectorAll('form.deal-form').forEach(function (form) {
    var curEl = form.querySelector('[data-cur]');
    var cur = curEl ? curEl.textContent.trim() : '';
    var totalEl = form.querySelector('[data-total]');
    var thenEl = form.querySelector('[data-then]');
    var qtyIn = form.querySelector('input[name=qty]');
    var size = Number(form.getAttribute('data-unit-group') || 0);
    var discounts = [];
    try { discounts = JSON.parse(form.getAttribute('data-discounts') || '[]'); } catch (e) { discounts = []; }
    var taxes = [];
    try { taxes = JSON.parse(form.getAttribute('data-taxes') || '[]'); } catch (e) { taxes = []; }
    var cents = function (n) { return Math.round(n * 100) / 100; };
    // The quantity priced (kept within the block's fewest and most), and the groups it makes.
    function quantity() {
      if (!size) return { qty: 1, groups: 1 };
      var min = Number(form.getAttribute('data-qty-min') || 1);
      var max = Number(form.getAttribute('data-qty-max') || 1000000);
      var q = Math.round(Number(qtyIn ? qtyIn.value : form.getAttribute('data-qty')));
      if (!isFinite(q) || q < min) q = min;
      if (q > max) q = max;
      return { qty: q, groups: Math.ceil(q / size) };
    }
    function choice() {
      var n = quantity();
      var opt = form.querySelector('input[type=radio]:checked');
      var adds = [].slice.call(form.querySelectorAll('.addon input:checked'));
      var main = opt ? cents(Number(opt.getAttribute('data-price')) * n.groups) : 0;
      var once = opt ? Number(opt.getAttribute('data-once') || 0) : 0;
      var addAmounts = adds.map(function (a) { return cents(Number(a.getAttribute('data-price')) * (a.hasAttribute('data-per-unit') ? n.groups : 1)); });
      var extra = addAmounts.reduce(function (t, x) { return t + x; }, 0);
      var base = { all: cents(main + once + extra), once: once, recurring: cents(main + extra) };
      var off = discounts.map(function (d) {
        var from = base[d.on] === undefined ? base.all : base[d.on];
        return { i: d.i, amount: d.kind === 'percent' ? cents(from * Math.min(100, d.value) / 100) : Math.min(d.value, from) };
      });
      var saved = cents(off.reduce(function (t, d) { return t + d.amount; }, 0));
      var total = Math.max(0, cents(base.all - saved));
      // Each tax on each line, rounded per line as Invoices does.
      var lines = [main, once].concat(addAmounts, off.map(function (d) { return -d.amount; }));
      var taxed = taxes.map(function (t) { return cents(lines.reduce(function (s, x) { return s + cents(x * t.rate / 100); }, 0)); });
      var grand = Math.max(0, cents(total + taxed.reduce(function (s, x) { return s + x; }, 0)));
      var unitLabel = form.getAttribute('data-unit') || '';
      var name = opt ? opt.closest('.opt').querySelector('.opt-name').textContent : '';
      return { option: opt ? Number(opt.value) : 0, addons: adds.map(function (a) { return Number(a.value); }), quantity: size ? n.qty : undefined, total: taxes.length ? grand : total, subtotal: total, taxed: taxed, once: once,
        off: off, saved: saved, then: base.recurring, per: opt && opt.closest('.opt').querySelector('[data-per]') ? opt.closest('.opt').querySelector('[data-per]').textContent : '',
        label: name + (size && unitLabel ? ', ' + n.qty.toLocaleString('en-US') + ' ' + unitLabel : '') + (adds.length ? ' + ' + adds.map(function (a) { return a.closest('.addon').querySelector('strong').textContent; }).join(', ') : '') };
    }
    function update() {
      var n = quantity();
      var c = choice();
      if (size) {
        form.querySelectorAll('.opt input').forEach(function (o) { var el = o.closest('.opt').querySelector('[data-amount]'); if (el) el.textContent = money(cents(Number(o.getAttribute('data-price')) * n.groups), cur); });
        form.querySelectorAll('.addon input[data-per-unit]').forEach(function (a) { var el = a.closest('.addon').querySelector('[data-amount]'); if (el) el.textContent = money(cents(Number(a.getAttribute('data-price')) * n.groups), cur); });
      }
      c.off.forEach(function (d) {
        var row = form.querySelector('[data-discount="' + d.i + '"] [data-off]');
        if (row) row.textContent = '\u2212' + money(d.amount, cur);
      });
      if (totalEl) totalEl.textContent = money(c.total, cur);
      var sub = form.querySelector('[data-subtotal]');
      if (sub) sub.textContent = money(c.subtotal, cur);
      c.taxed.forEach(function (x, i) { var t = form.querySelector('[data-tax="' + i + '"]'); if (t) t.textContent = money(x, cur); });
      if (thenEl) {
        thenEl.hidden = !c.once && !c.saved;
        thenEl.textContent = (c.once ? 'Includes ' + money(c.once, cur) + ' one-time' + (c.saved ? ', before the discount' : '') + '. ' : '') + 'Then ' + money(c.then, cur) + (c.per ? ' / ' + c.per : '') + '.';
      }
      var bar = document.querySelector('.bar-total');
      if (bar) bar.textContent = money(c.total, cur);
      form.querySelectorAll('.opt').forEach(function (o) { o.classList.toggle('on', o.querySelector('input').checked); });
    }
    form.addEventListener('change', update);
    if (qtyIn) qtyIn.addEventListener('input', update);
    update();
    var btn = form.querySelector('[data-accept]');
    if (!btn || !accept || !base) return;
    btn.addEventListener('click', function () {
      var c = choice();
      accept.querySelector('.accept-choice').textContent = c.label + ': ' + money(c.total, cur);
      accept.querySelector('.accept-error').hidden = true;
      accept.dataset.block = btn.getAttribute('data-accept');
      accept.dataset.choice = JSON.stringify(c);
      accept.showModal();
    });
  });
  // Payment tab: while payment is due, asks where it stands and reloads
  // when that changes (also on coming back to the page).
  var payBox = base && document.querySelector('[data-pay-poll]');
  if (payBox) {
    var payState = payBox.getAttribute('data-pay-state');
    var payTick = function () {
      fetch(payBox.getAttribute('data-pay-poll'), { headers: { Accept: 'application/json' } }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.state && d.state !== payState) location.reload();
      }).catch(function () {});
    };
    setInterval(payTick, 20000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) payTick(); });
  }
  // The seller's preview: the chat box opens and closes, and sends nothing.
  var previewChat = !base && document.querySelector('#chat[data-preview]');
  if (previewChat) {
    var pOpen = previewChat.querySelector('.chat-open');
    var pPanel = previewChat.querySelector('.chat-panel');
    var pShow = function (on) { pPanel.hidden = !on; pOpen.setAttribute('aria-expanded', on ? 'true' : 'false'); previewChat.classList.toggle('is-open', on); };
    pOpen.addEventListener('click', function () { pShow(pPanel.hidden); });
    previewChat.querySelector('.chat-close').addEventListener('click', function () { pShow(false); pOpen.focus(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !pPanel.hidden) { pShow(false); pOpen.focus(); } });
  }
  if (!base) return;
  // The bottom bar's Accept and sign: the block's own button, with the choice made there.
  document.querySelectorAll('[data-accept-bar]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-accept-bar');
      var own = document.querySelector('[data-accept="' + id + '"]');
      if (own && !own.disabled && accept) own.click();
      else { var blk = document.getElementById('b-' + id); if (blk) blk.scrollIntoView({ behavior: 'smooth' }); }
    });
  });
  if (accept) {
    accept.querySelector('[data-close]').addEventListener('click', function () { accept.close(); });
    // Accepting asks for a code emailed to this person, unless this browser
    // passed one lately.
    var codeBox = accept.querySelector('.accept-code');
    var codeSent = accept.querySelector('.accept-code-sent');
    var aErr = accept.querySelector('.accept-error');
    var askAcceptCode = function () {
      aErr.hidden = true;
      return post('/code', {}).then(function (d) {
        codeBox.hidden = false;
        codeSent.textContent = 'To check it\u2019s you, we emailed a code to ' + d.to + '. It can take a minute; check spam too.';
        accept.querySelector('input[name=code]').focus();
      }).catch(function (x) { aErr.textContent = x.message; aErr.hidden = false; });
    };
    accept.querySelector('[data-code-again]').addEventListener('click', askAcceptCode);
    accept.querySelector('form').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = e.target;
      var c = JSON.parse(accept.dataset.choice || '{}');
      var go = f.querySelector('button[type=submit]');
      var again = function () { go.disabled = false; go.textContent = 'Continue to sign'; };
      go.disabled = true; go.textContent = 'Preparing the agreement…'; aErr.hidden = true;
      var code = f.code.value.replace(/\D/g, '');
      var checked = !codeBox.hidden && code ? post('/verify', { code: code }) : Promise.resolve();
      checked.then(function () {
        return post('/accept', { block: accept.dataset.block, option: c.option, addons: c.addons, quantity: c.quantity, name: f.name.value, email: f.email.value, title: f.title.value })
          .then(function (d) { location.href = d.signing_url; });
      }).catch(function (x) {
        again();
        if (x.data && x.data.code) { if (codeBox.hidden) askAcceptCode(); else { aErr.textContent = 'Enter the 6-digit code from the email.'; aErr.hidden = false; } return; }
        aErr.textContent = x.message; aErr.hidden = false;
      });
    });
  }
  // Back from signing, or signed with the signed copy still being made:
  // check until the signature is in (or the customer's is and a
  // countersignature is to come), then show it. Not on the code page, which
  // says so itself.
  var finishing = document.querySelector('[data-finishing]');
  if ((/[?&]signed=1/.test(location.search) || finishing) && !document.getElementById('verify') && !document.getElementById('enter')) {
    var tries = 0;
    var note = el('div', 'toast', finishing ? 'Signed. Getting the signed copy ready…' : 'Thanks! Confirming your signature…');
    note.setAttribute('role', 'status');
    document.body.appendChild(note);
    (function check() {
      fetch(base + '/deal/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.status === 'signed' || d.countersigning) { var o = document.querySelector('.options-blk'); location.replace(base + (o ? '#' + o.id : '')); return; }
        if (d.finishing) note.textContent = 'Signed. Getting the signed copy ready…';
        if (++tries < 60) setTimeout(check, 3000); else note.textContent = d.finishing ? 'Signed. The signed copy will be here shortly: refresh in a minute.' : 'We’ll confirm your signature shortly.';
      }).catch(function () { if (++tries < 60) setTimeout(check, 3000); });
    })();
  }

  // --- joint plan: tick steps off, add your own --------------------------------------
  // Next goes on the first step that isn't done.
  function markNext(list) {
    var first = null;
    list.querySelectorAll('.step').forEach(function (li) {
      var pill = li.querySelector('.pill');
      if (!first && !li.classList.contains('done')) first = li;
      li.classList.toggle('next', li === first);
      if (li === first && !pill) { pill = el('span', 'pill', 'Next'); li.appendChild(pill); }
      if (li !== first && pill) pill.remove();
    });
  }
  document.querySelectorAll('[data-plan-step]').forEach(function (box) {
    if (box.disabled) return;
    box.addEventListener('change', function () {
      var li = box.closest('.step');
      var list = li.closest('.plan');
      li.classList.toggle('done', box.checked);
      markNext(list);
      post('/plan', { step: box.getAttribute('data-plan-step'), done: box.checked }).catch(function () { box.checked = !box.checked; li.classList.toggle('done', box.checked); markNext(list); });
    });
  });
  document.querySelectorAll('[data-plan-add]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var inputs = form.querySelectorAll('input');
      var title = inputs[0].value.trim();
      if (!title) return;
      post('/plan', { add: { title: title, due: inputs[1].value } }).then(function () { location.reload(); }).catch(function (x) { alert(x.message); });
    });
  });

  // --- a closed room: a message for the team ---------------------------------------
  var late = document.getElementById('late');
  if (late) late.addEventListener('submit', function (e) {
    e.preventDefault();
    var t = late.querySelector('textarea');
    var b = late.querySelector('button');
    var bad = late.querySelector('.msg-error');
    b.disabled = true; bad.hidden = true;
    post('/late', { text: t.value }).then(function () {
      t.hidden = true; b.hidden = true; late.querySelector('label').hidden = true;
      late.querySelector('.late-done').hidden = false;
    }).catch(function (x) { bad.textContent = x.message; bad.hidden = false; b.disabled = false; });
  });

  // --- the Support tab: questions to the help desk -------------------------------------
  var sForm = document.getElementById('support-form');
  if (sForm) {
    var sLog = document.querySelector('.support-log');
    var sBad = sForm.querySelector('.msg-error');
    var sText = sForm.querySelector('textarea');
    var sSeen = {};
    var sAdd = function (m) {
      if (sSeen[m.id]) return;
      sSeen[m.id] = true;
      var row = el('div', 'support-msg ' + (m.from === 'support' ? 'team' : 'mine'));
      var head = el('div', 'msg-head');
      head.appendChild(el('strong', '', m.from === 'support' ? m.name : 'You'));
      head.appendChild(el('span', '', m.at ? new Date(m.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''));
      row.appendChild(head);
      row.appendChild(el('div', 'msg-text', m.text));
      sLog.appendChild(row);
    };
    var sLoad = function () {
      fetch(base + '/support', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) { (d.messages || []).forEach(sAdd); }).catch(function () {});
    };
    sLoad();
    setInterval(function () { if (!document.hidden) sLoad(); }, 20000);
    sForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var b = sForm.querySelector('button');
      b.disabled = true; sBad.hidden = true;
      post('/support', { text: sText.value }).then(function (d) { sAdd(d.message); sText.value = ''; b.disabled = false; })
        .catch(function (x) { sBad.textContent = x.message; sBad.hidden = false; b.disabled = false; });
    });
  }

  // --- invite a colleague ---------------------------------------------------------------
  var invite = document.getElementById('invite');
  var inviteOpen = document.getElementById('invite-open');
  if (invite && inviteOpen) {
    var iForm = invite.querySelector('form');
    var iBad = invite.querySelector('.accept-error');
    var iDone = invite.querySelector('.invite-done');
    var iGo = iForm.querySelector('button[type=submit]');
    inviteOpen.addEventListener('click', function () {
      iForm.reset(); iBad.hidden = true; iDone.hidden = true; iGo.disabled = false;
      invite.showModal();
      iForm.querySelector('input').focus();
    });
    invite.querySelector('[data-close]').addEventListener('click', function () { invite.close(); });
    iForm.addEventListener('submit', function (e) {
      e.preventDefault();
      iBad.hidden = true; iDone.hidden = true; iGo.disabled = true;
      post('/invite', { name: iForm.elements.name.value, email: iForm.elements.email.value }).then(function (d) {
        iDone.textContent = d.message; iDone.hidden = false;
        iForm.elements.name.value = ''; iForm.elements.email.value = '';
        iGo.disabled = false;
      }).catch(function (x) { iBad.textContent = x.message; iBad.hidden = false; iGo.disabled = false; });
    });
  }

  // --- a person's own link: on into the room -----------------------------------------
  var opening = document.getElementById('open-room');
  if (opening) opening.submit();

  // --- the room link in a new browser: a work email ----------------------------------
  var enter = document.getElementById('enter');
  if (enter) {
    var eIn = enter.querySelector('input');
    var eGo = enter.querySelector('button');
    var eDone = enter.querySelector('.late-done');
    var eBad = enter.querySelector('.msg-error');
    var bad = function (text) { eBad.textContent = text; eBad.hidden = false; eIn.setAttribute('aria-invalid', 'true'); eIn.focus(); };
    enter.addEventListener('submit', function (e) {
      e.preventDefault();
      eBad.hidden = true; eIn.removeAttribute('aria-invalid');
      if (!eIn.value.trim() || !eIn.checkValidity()) { bad('That isn\'t an email address. Check it and try again.'); return; }
      eGo.disabled = true;
      var tz = '';
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (x) { tz = ''; }
      post('/enter', { email: eIn.value, tz: tz }).then(function (d) {
        if (!d.message) { location.reload(); return; }
        enter.querySelector('label').hidden = true; eIn.hidden = true; eGo.hidden = true;
        eDone.textContent = d.message; eDone.hidden = false;
      }).catch(function (x) { eGo.disabled = false; bad(x.message); });
    });
  }

  // --- a second browser: the emailed code ----------------------------------------------
  var other = document.getElementById('verify-other');
  if (other) other.addEventListener('click', function () { post('/forget', {}).then(function () { location.reload(); }).catch(function () { location.reload(); }); });
  var verify = document.getElementById('verify');
  if (verify) {
    var vSend = document.getElementById('verify-send');
    var vBox = verify.querySelector('.verify-code');
    var vCode = document.getElementById('verify-code');
    var vDone = verify.querySelector('.late-done');
    var vBad = verify.querySelector('.msg-error');
    var askCode = function () {
      vSend.disabled = true; vBad.hidden = true;
      post('/code', {}).then(function (d) {
        vSend.hidden = true; vBox.hidden = false;
        vDone.textContent = 'Sent to ' + d.to + '. It can take a minute; check spam too.'; vDone.hidden = false;
        vCode.focus();
      }).catch(function (x) { vBad.textContent = x.message; vBad.hidden = false; vSend.disabled = false; });
    };
    vSend.addEventListener('click', askCode);
    document.getElementById('verify-again').addEventListener('click', askCode);
    verify.addEventListener('submit', function (e) {
      e.preventDefault();
      vBad.hidden = true;
      post('/verify', { code: vCode.value }).then(function () { location.reload(); })
        .catch(function (x) { vBad.textContent = x.message; vBad.hidden = false; });
    });
  }

  // --- chat ---------------------------------------------------------------------
  var box = document.getElementById('chat');
  if (box) {
    var open = box.querySelector('.chat-open');
    var panel = box.querySelector('.chat-panel');
    var log = box.querySelector('.chat-log');
    var form = box.querySelector('.chat-form');
    var text = form.querySelector('textarea');
    var count = box.querySelector('.chat-count');
    var ctxRow = box.querySelector('.chat-context');
    var context = '';
    var seen = {};
    var reacts = {};       // message id -> emoji -> { actor: name }
    var rows = {};         // message id -> its row
    var reactFor = null;   // the message the picker is choosing a reaction for
    var me = box.getAttribute('data-me');
    var myDevice = '';
    var QUICK = ['👍', '❤️', '😂', '🎉', '😮', '🙏'];

    function drawReacts(id) {
      var row = rows[id];
      if (!row) return;
      var wrap = row.querySelector('.msg-reacts');
      wrap.textContent = '';
      Object.keys(reacts[id] || {}).forEach(function (emoji) {
        var by = reacts[id][emoji];
        var names = Object.keys(by).map(function (k) { return by[k]; });
        if (!names.length) return;
        var mine = Object.prototype.hasOwnProperty.call(by, 'p:' + me);
        var pill = el('button', 'react-pill' + (mine ? ' mine' : ''), emoji + ' ' + names.length);
        pill.type = 'button';
        pill.title = names.join(', ');
        pill.setAttribute('aria-pressed', mine ? 'true' : 'false');
        pill.setAttribute('aria-label', emoji + ' from ' + names.join(', ') + (mine ? '. Click to take yours back' : '. Click to add yours'));
        pill.addEventListener('click', function () { react(id, emoji, !mine); });
        wrap.appendChild(pill);
      });
    }
    function setReact(id, emoji, actor, name, on) {
      var m = reacts[id] = reacts[id] || {};
      var by = m[emoji] = m[emoji] || {};
      if (on) by[actor] = name; else delete by[actor];
      drawReacts(id);
    }
    function react(id, emoji, on) {
      setReact(id, emoji, 'p:' + me, 'You', on);
      fetch(base + '/chat/react', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: id, emoji: emoji, on: on }) })
        .then(function (r) { if (!r.ok) throw new Error(); })
        .catch(function () { setReact(id, emoji, 'p:' + me, 'You', !on); });
    }
    function quickBar(id, anchor) {
      var old = log.querySelector('.react-bar');
      if (old) { var same = old.dataset.msg === id; old.remove(); if (same) return; }
      var bar = el('div', 'react-bar');
      bar.dataset.msg = id;
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', 'React');
      QUICK.forEach(function (q) {
        var b = el('button', 'react-quick', q);
        b.type = 'button';
        b.addEventListener('click', function () { bar.remove(); react(id, q, true); });
        bar.appendChild(b);
      });
      var more = el('button', 'react-quick more', '+');
      more.type = 'button';
      more.setAttribute('aria-label', 'More emoji');
      more.addEventListener('click', function () { bar.remove(); reactFor = id; openPop(true); });
      bar.appendChild(more);
      anchor.parentNode.insertBefore(bar, anchor.nextSibling);
      bar.querySelector('button').focus();
    }
    var unread = 0;
    var loaded = false;
    var lastTeam = '';
    var seenSent = '';
    var ready = false;
    // Tells the team which of their messages this person has seen, while the
    // chat is open on a visible page.
    function markSeen() {
      if (panel.hidden || document.hidden || !lastTeam || lastTeam === seenSent) return;
      seenSent = lastTeam;
      fetch(base + '/chat/seen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ msg: lastTeam }) }).catch(function () {});
    }
    document.addEventListener('visibilitychange', markSeen);

    function add(msg) {
      if (seen[msg.id]) return;
      seen[msg.id] = true;
      var empty = log.querySelector('.chat-empty');
      if (empty) empty.remove();
      var row = el('div', 'msg ' + (msg.mine ? 'mine' : msg.from === 'team' ? 'team' : 'them'));
      var head = el('div', 'msg-head');
      head.appendChild(el('strong', '', msg.mine ? 'You' : msg.name));
      head.appendChild(el('span', '', when(msg.at)));
      row.appendChild(head);
      if (msg.context) row.appendChild(el('div', 'msg-about', 'About: ' + msg.context));
      row.appendChild(el('div', 'msg-text', msg.text));
      if (msg.mine) row.appendChild(el('div', 'msg-state', 'Sent'));
      row.appendChild(el('div', 'msg-reacts'));
      var add2 = el('button', 'msg-react');
      add2.type = 'button';
      add2.setAttribute('aria-label', 'React to this message');
      add2.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/></svg>';
      add2.addEventListener('click', function () { quickBar(msg.id, row); });
      row.appendChild(add2);
      rows[msg.id] = row;
      log.appendChild(row);
      // Reactions already there: mine under my own key, others by name.
      (msg.reactions || []).forEach(function (x) {
        var names = x.names.slice();
        var by = {};
        if (x.mine) {
          var at = names.indexOf(box.getAttribute('data-you'));
          names.splice(at >= 0 ? at : 0, 1);
          by['p:' + me] = 'You';
        }
        names.forEach(function (n) { by['n:' + n] = n; });
        (reacts[msg.id] = reacts[msg.id] || {})[x.emoji] = by;
      });
      drawReacts(msg.id);
      log.scrollTop = log.scrollHeight;
      if (msg.from === 'team') { lastTeam = msg.id; if (ready) markSeen(); }
      if (panel.hidden && !msg.mine && msg.from === 'team') {
        unread += 1;
        count.textContent = String(unread);
        count.hidden = false;
      }
    }
    function load() {
      if (loaded) return;
      loaded = true;
      fetch(base + '/chat', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
        myDevice = d.device || '';
        (d.messages || []).forEach(add);
        ready = true;
        markSeen();
        if (d.ask_name) askName();
      }).catch(function () {});
    }
    function show(on) {
      panel.hidden = !on;
      open.setAttribute('aria-expanded', on ? 'true' : 'false');
      box.classList.toggle('is-open', on);
      if (on) { load(); markSeen(); unread = 0; count.hidden = true; text.focus(); }
    }
    open.addEventListener('click', function () { show(panel.hidden); });
    box.querySelector('.chat-close').addEventListener('click', function () { show(false); open.focus(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) { show(false); open.focus(); } });
    ctxRow.querySelector('.chat-context-x').addEventListener('click', function () { context = ''; ctxRow.hidden = true; });

    // Someone else on this person's link (it was forwarded, or it's another
    // browser): who's writing, before the first message.
    function askName() {
      if (panel.querySelector('.chat-who')) return;
      var you = box.getAttribute('data-you');
      var f = el('form', 'chat-who');
      f.appendChild(el('p', '', 'This link was sent to ' + you + '. Who\u2019s writing?'));
      var self = el('button', 'btn', 'I\u2019m ' + you);
      self.type = 'button';
      f.appendChild(self);
      f.appendChild(el('p', 'muted', 'Or someone else:'));
      var n = el('input'); n.placeholder = 'Your name'; n.maxLength = 80; n.setAttribute('aria-label', 'Your name');
      var m = el('input'); m.type = 'email'; m.placeholder = 'Your email (optional)'; m.maxLength = 200; m.setAttribute('aria-label', 'Your email');
      var go = el('button', 'btn primary', 'Continue'); go.type = 'submit';
      var err = el('p', 'msg-error'); err.hidden = true;
      [n, m, go, err].forEach(function (x) { f.appendChild(x); });
      function done(d) { f.remove(); form.hidden = false; text.focus(); }
      function send(body) {
        fetch(base + '/chat/whoami', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
          .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || 'Try again.'); return d; }); })
          .then(done).catch(function (x) { err.textContent = x.message; err.hidden = false; });
      }
      self.addEventListener('click', function () { send({ self: true }); });
      f.addEventListener('submit', function (e) { e.preventDefault(); send({ name: n.value, email: m.value }); });
      form.hidden = true;
      panel.insertBefore(f, form);
    }

    // Other parts of the page open the chat about something ("Ask about this").
    window.roomChat = function (about) {
      context = about || '';
      ctxRow.hidden = !context;
      ctxRow.querySelector('span').textContent = context ? 'About: ' + context : '';
      show(true);
    };
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('[data-ask]');
      if (a) { e.preventDefault(); window.roomChat(a.getAttribute('data-ask')); }
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var body = text.value.trim();
      if (!body) return;
      var button = form.querySelector('button');
      button.disabled = true;
      fetch(base + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: body, context: context }) })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (x) {
          if (!x.ok && x.d.ask_name) { askName(); throw new Error(x.d.message); }
          if (!x.ok) throw new Error(x.d.message || 'Not sent');
          add(x.d.message);
          text.value = '';
          fit();
          context = ''; ctxRow.hidden = true;
        })
        .catch(function (err) {
          var row = el('div', 'msg-error', err.message || 'Your message couldn’t be sent. Try again.');
          log.appendChild(row);
        })
        .then(function () { button.disabled = !text.value.trim(); text.focus(); });
    });
    text.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (text.value.trim()) form.requestSubmit(); } });
    // The box grows with what's typed (up to a few lines); Send is on only with text.
    var send = form.querySelector('.chat-send');
    function fit() {
      text.style.height = 'auto';
      text.style.height = Math.min(text.scrollHeight, 140) + 'px';
      send.disabled = !text.value.trim();
    }
    text.addEventListener('input', fit);

    // The emoji picker: the list loads the first time it opens; the chosen
    // emoji goes in where the cursor is.
    var emojiBtn = form.querySelector('.chat-emoji');
    var pop = form.querySelector('.emoji-pop');
    var grid = pop.querySelector('.emoji-grid');
    var tabs = pop.querySelector('.emoji-tabs');
    var find = pop.querySelector('.emoji-find');
    var groups = null;
    var ICONS = ['😀', '👋', '🐶', '🍎', '✈️', '⚽', '💡', '❤️', '🏳️'];
    function insert(ch) {
      var a = text.selectionStart || text.value.length, b = text.selectionEnd || a;
      text.value = text.value.slice(0, a) + ch + text.value.slice(b);
      text.selectionStart = text.selectionEnd = a + ch.length;
      fit();
      text.focus();
    }
    function showEmoji(list) {
      grid.textContent = '';
      list.slice(0, 400).forEach(function (e) {
        var b = el('button', 'emoji-item', e[0]);
        b.type = 'button';
        b.title = ':' + e[1].split(' ')[0] + ':';
        b.setAttribute('aria-label', e[1].split(' ')[0].replace(/_/g, ' '));
        b.addEventListener('click', function () {
          if (reactFor) { var id = reactFor; reactFor = null; openPop(false); react(id, e[0], true); } else insert(e[0]);
        });
        grid.appendChild(b);
      });
      grid.scrollTop = 0;
    }
    function pick(i) {
      [].forEach.call(tabs.children, function (t, j) { t.setAttribute('aria-selected', j === i ? 'true' : 'false'); });
      showEmoji(groups[i][1]);
    }
    function openPop(on) {
      if (!on) reactFor = null;
      pop.hidden = !on;
      emojiBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
      if (!on) return;
      if (groups) { find.focus(); return; }
      fetch('/a/emoji.json').then(function (r) { return r.json(); }).then(function (g) {
        groups = g;
        g.forEach(function (grp, i) {
          var t = el('button', 'emoji-tab', ICONS[i] || grp[1][0][0]);
          t.type = 'button';
          t.setAttribute('role', 'tab');
          t.title = grp[0];
          t.setAttribute('aria-label', grp[0]);
          t.addEventListener('click', function () { find.value = ''; pick(i); });
          tabs.appendChild(t);
        });
        pick(0);
        find.focus();
      }).catch(function () { openPop(false); });
    }
    emojiBtn.addEventListener('click', function () { openPop(pop.hidden); });
    find.addEventListener('input', function () {
      var q = find.value.trim().toLowerCase().replace(/\s+/g, '_');
      if (!groups) return;
      if (!q) { pick(0); return; }
      var hits = [];
      groups.forEach(function (g) { g[1].forEach(function (e) { if (e[1].indexOf(q) >= 0) hits.push(e); }); });
      showEmoji(hits);
    });
    find.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); openPop(false); emojiBtn.focus(); } });
    document.addEventListener('click', function (e) { if (!pop.hidden && !pop.contains(e.target) && e.target !== emojiBtn && !emojiBtn.contains(e.target)) openPop(false); });
    form.addEventListener('submit', function () { openPop(false); });

    // Sending a file: kept with the room, and the team is told in the chat.
    var picker = form.querySelector('.chat-attach input');
    if (picker) picker.addEventListener('change', function () {
      var f = picker.files && picker.files[0];
      if (!f) return;
      if (f.size > 100 * 1024 * 1024) { log.appendChild(el('div', 'msg-error', 'That file is over 100 MB.')); picker.value = ''; return; }
      var sending = el('div', 'msg-state', 'Sending ' + f.name + '…');
      log.appendChild(sending);
      fetch(base + '/upload?name=' + encodeURIComponent(f.name), { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || 'Not sent'); return d; }); })
        .then(function (d) { sending.remove(); add(d.message); })
        .catch(function (x) { sending.remove(); log.appendChild(el('div', 'msg-error', x.message)); })
        .then(function () { picker.value = ''; });
    });

    // A link ending in #chat (from a reply email) opens the chat; so do
    // replies that came while the customer was away (on a phone, the button
    // shows how many instead).
    var waiting = Number(box.getAttribute('data-unread')) || 0;
    if (location.hash === '#chat' || (waiting && window.matchMedia('(min-width: 700px)').matches)) show(true);
    else if (waiting) { unread = waiting; count.textContent = String(waiting); count.hidden = false; }

    // Replies as they come.
    if (window.EventSource) {
      var es = new EventSource(base + '/chat/stream');
      es.addEventListener('message', function (e) {
        try {
          var msg = JSON.parse(e.data);
          if (msg.kind === 'edit' || msg.kind === 'delete') {
            var row = rows[msg.msg];
            if (row && msg.kind === 'delete') { row.remove(); delete rows[msg.msg]; }
            if (row && msg.kind === 'edit') row.querySelector('.msg-text').textContent = msg.text;
            return;
          }
          if (msg.kind === 'reaction') {
            if (msg.person === me) return;
            setReact(msg.msg, msg.emoji, msg.person ? 'p:' + msg.person : 'n:' + msg.name, msg.name, msg.on);
            return;
          }
          msg.mine = msg.from === 'customer' && msg.person === me && (msg.device ? msg.device === myDevice : !myDevice);
          add(msg);
        } catch (err) { /* ignore */ }
      });
    }
  }
})();
