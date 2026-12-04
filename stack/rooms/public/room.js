// The room's own script: the workspace logo, and what the room records for
// the seller: the visit, time on each block while it's on screen, clicks
// (the block, where in it, and the button or link), the furthest block
// reached, files opened, and the time on the page. Sent to /r/<token>/e;
// nothing typed is ever read.
(function () {
  var m = /^\/r\/([A-Za-z0-9_-]+)/.exec(location.pathname);
  if (!m) return;
  var endpoint = '/r/' + m[1] + '/e';
  var queue = [];
  var shown = {};      // section -> when it came on screen (ms), while visible
  var spent = {};      // section -> ms on screen, not sent yet
  var pageSince = Date.now();
  var pageMs = 0;
  var view = Math.random().toString(36).slice(2, 12);
  var blocks = Array.prototype.slice.call(document.querySelectorAll('[data-section]'));
  var furthest = -1;   // index of the furthest block reached
  var sentDepth = -1;

  function send(force) {
    if (!queue.length) return;
    var body = JSON.stringify({ events: queue.splice(0, 50) });
    if (force && navigator.sendBeacon) {
      navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
    } else {
      fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    }
  }

  function flushSections() {
    if (furthest > sentDepth) {
      queue.push({ type: 'depth', view: view, section: blocks[furthest].getAttribute('data-section'), n: furthest });
      sentDepth = furthest;
    }
    var now = Date.now();
    Object.keys(shown).forEach(function (s) { spent[s] = (spent[s] || 0) + (now - shown[s]); shown[s] = now; });
    Object.keys(spent).forEach(function (s) {
      if (spent[s] >= 1000) queue.push({ type: 'section', section: s, ms: Math.round(spent[s]) });
      delete spent[s];
    });
  }

  var tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { tz = ''; }
  queue.push({ type: 'open', tz: tz });
  send(false);

  var inView = {};     // sections on screen now, visible tab or not
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (entries) {
      var now = Date.now();
      entries.forEach(function (e) {
        var s = e.target.getAttribute('data-section');
        if (e.isIntersecting) inView[s] = true; else delete inView[s];
        if (e.isIntersecting && document.visibilityState === 'visible') furthest = Math.max(furthest, blocks.indexOf(e.target));
        if (e.isIntersecting && document.visibilityState === 'visible') {
          if (!shown[s]) shown[s] = now;
        } else if (shown[s]) {
          spent[s] = (spent[s] || 0) + (now - shown[s]);
          delete shown[s];
        }
      });
    }, { threshold: 0.4 });
    blocks.forEach(function (el) { io.observe(el); });
  }

  // An element's text without its decorative parts, with a space between parts.
  function shownText(el) {
    var out = [];
    (function walk(n) {
      if (n.nodeType === 3) { out.push(n.nodeValue); return; }
      if (n.nodeType !== 1 || n.getAttribute('aria-hidden') === 'true') return;
      for (var c = n.firstChild; c; c = c.nextSibling) walk(c);
      out.push(' ');
    })(el);
    return out.join('');
  }

  // A click: its block, where in the block (thousandths of its width and
  // height), and the button, link, file or question it was on. Clicks in a
  // text box record no label.
  document.addEventListener('click', function (e) {
    var block = e.target.closest && e.target.closest('[data-section]');
    if (!block) return;
    var box = block.getBoundingClientRect();
    if (!box.width || !box.height) return;
    var ev = { type: 'click', section: block.getAttribute('data-section'),
      x: Math.max(0, Math.min(1000, Math.round(1000 * (e.clientX - box.left) / box.width))),
      y: Math.max(0, Math.min(1000, Math.round(1000 * (e.clientY - box.top) / box.height))) };
    var t = e.target.closest('a, button, summary, input, textarea, select, [contenteditable]');
    if (t && block.contains(t)) {
      var tag = t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) ev.kind = 'field';
      else {
        ev.kind = t.hasAttribute('data-file') ? 'file' : tag === 'SUMMARY' ? 'question' : tag === 'BUTTON' ? 'button' : 'link';
        ev.label = (t.getAttribute('data-title') || t.getAttribute('aria-label') || shownText(t)).replace(/\s+/g, ' ').trim().slice(0, 60);
      }
    }
    queue.push(ev);
    if (queue.length >= 20) send(false);
  }, true);

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('[data-file]');
    if (a && a.tagName === 'A') { queue.push({ type: 'file', file: a.getAttribute('data-file') }); flushSections(); send(true); }
  });
  document.querySelectorAll('video[data-file]').forEach(function (video) {
    video.addEventListener('play', function once() { video.removeEventListener('play', once); queue.push({ type: 'file', file: video.getAttribute('data-file') }); send(false); });
  });

  document.addEventListener('visibilitychange', function () {
    var now = Date.now();
    if (document.visibilityState === 'hidden') {
      pageMs += now - pageSince;
      flushSections();
      Object.keys(shown).forEach(function (s) { delete shown[s]; });
      if (pageMs >= 1000) queue.push({ type: 'leave', ms: Math.round(pageMs) });
      pageMs = 0;
      send(true);
    } else {
      pageSince = now;
      Object.keys(inView).forEach(function (s) { shown[s] = now; });
    }
  });

  setInterval(function () { flushSections(); send(false); }, 30000);

  var img = document.getElementById('brand-logo');
  if (img) {
    fetch('/.oss-brand/brand.json', { cache: 'no-cache' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (b) {
        if (!b || !b.logo || !/^logo\.(png|webp|svg)$/.test(b.logo)) return;
        img.src = '/.oss-brand/' + b.logo;
        img.hidden = false;
        if (img.parentNode) img.parentNode.classList.add('has-logo');
      })
      .catch(function () {});
  }
})();
