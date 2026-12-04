// Launcher bridge: a Mattermost web plugin (plain JS, no build
// step). It runs inside Mattermost's own page, so it can do what the
// launcher around it can't:
//   - attach this browser's push device id to the person's Mattermost
//     session, so Mattermost sends their notifications to the notify service
//   - report the unread mention count (from Mattermost's window title)
//   - report which channel is open, so the hub can close its notifications
//   - open a post when a notification is clicked, without reloading
//   - check that the open channel has every recent post the server has, and
//     reload the page when it doesn't (or tell the launcher, while the person
//     is typing)
//
// It talks only to this workspace's launcher (chat.<domain> -> apps.<domain>),
// by postMessage to and from that exact origin, and only when Mattermost is
// inside the launcher's frame. The post check also runs in Mattermost's own tab.
(function () {
  'use strict';
  var PLUGIN_ID = 'app.osscloud.bridge';
  var LAUNCHER = 'https://apps.' + location.hostname.split('.').slice(1).join('.');
  var framed = window.parent !== window;

  function send(msg) {
    if (!framed) return;
    try { window.parent.postMessage(msg, LAUNCHER); } catch (e) { /* not the launcher */ }
  }

  function csrfToken() {
    var m = /(?:^|;\s*)MMCSRF=([^;]+)/.exec(document.cookie);
    return m ? decodeURIComponent(m[1]) : '';
  }

  // Same-origin call with the person's own session. Plugins also load on the
  // sign-in page, so the device id is kept and attached once someone signs in.
  var theStore = null;
  var wanted = '';
  var attached = '';
  function signedIn() {
    var s = theStore && theStore.getState();
    return Boolean(s && s.entities && s.entities.users && s.entities.users.currentUserId);
  }
  function attachDevice(deviceId) {
    if (!/^android_rn:oss-[0-9a-f]{32}$/.test(deviceId)) return;
    wanted = deviceId;
    if (deviceId === attached || !signedIn()) return;
    fetch('/api/v4/users/sessions/device', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': csrfToken() },
      body: JSON.stringify({ device_id: deviceId }),
    }).then(function (res) {
      if (res.ok) attached = deviceId;
      send({ type: 'oss:chat-device', ok: res.ok });
    }, function () { send({ type: 'oss:chat-device', ok: false }); });
  }

  // Mattermost puts the unread mention count in the title: "(3) * Town Square - Team …".
  var lastCount = -1;
  function reportUnread() {
    var m = /^\((\d+)\)/.exec(document.title || '');
    var n = m ? Number(m[1]) : 0;
    if (n === lastCount) return;
    lastCount = n;
    send({ type: 'oss:chat-unread', count: n });
  }

  var lastChannel = '';
  function reportChannel(store) {
    var s = store.getState();
    var id = s && s.entities && s.entities.channels && s.entities.channels.currentChannelId;
    if (!id || id === lastChannel) return;
    lastChannel = id;
    send({ type: 'oss:chat-seen', channel: id });
  }

  function navigate(path) {
    if (typeof path !== 'string' || !/^\/[A-Za-z0-9_\-/]{1,300}$/.test(path)) return;
    var h = window.WebappUtils && window.WebappUtils.browserHistory;
    if (h && typeof h.push === 'function') h.push(path);
    else location.assign(path);
  }

  // Live connection state, sent to the launcher when it changes.
  var lastConn = null;
  function reportConn(store) {
    var ws = store.getState().websocket || {};
    var up = Boolean(ws.connected);
    if (up === lastConn) return;
    lastConn = up;
    if (up) reconnected();
    send({ type: 'oss:chat-conn', connected: up });
  }

  // Post check: the open channel's latest posts on the server, against the
  // ones this page holds from the oldest post of its newest block onwards.
  var CHECK_MS = 60000;
  var MIN_GAP_MS = 5000;
  var SETTLE_MS = 5000;
  var DOWN_MS = 15000;
  var RELOAD_GAP_MS = 120000;
  var RELOAD_KEY = 'oss-bridge:reloaded';
  var checking = false;
  var lastCheck = 0;

  function posts() {
    return theStore.getState().entities.posts;
  }
  // The create time of the oldest post in the channel's newest block, 0 for
  // an empty channel, or null when that block isn't loaded.
  function heldSince(channel) {
    var p = posts();
    var blocks = (p.postsInChannel || {})[channel] || [];
    for (var i = 0; i < blocks.length; i++) {
      if (!blocks[i].recent) continue;
      var t = Infinity;
      blocks[i].order.forEach(function (id) {
        var post = p.posts[id];
        if (post && post.create_at < t) t = post.create_at;
      });
      return t === Infinity ? 0 : t;
    }
    return null;
  }

  function typing() {
    var boxes = document.querySelectorAll('#post_textbox, #reply_textbox');
    for (var i = 0; i < boxes.length; i++) if (String(boxes[i].value || '').trim()) return true;
    return false;
  }

  // The last automatic reload, as "<time>|<1 once the connection came back>".
  function lastReload() {
    var v = '';
    try { v = sessionStorage.getItem(RELOAD_KEY) || ''; } catch (e) { /* storage blocked */ }
    var parts = v.split('|');
    return { at: Number(parts[0]) || 0, ok: parts[1] === '1' };
  }
  function reconnected() {
    var r = lastReload();
    if (!r.at || r.ok) return;
    try { sessionStorage.setItem(RELOAD_KEY, r.at + '|1'); } catch (e) { /* storage blocked */ }
  }
  // Reloads the page when the message box is empty, the last automatic
  // reload brought the connection back, and it was over RELOAD_GAP_MS ago.
  // Otherwise tells the launcher.
  function recover() {
    var r = lastReload();
    if (!typing() && (!r.at || (r.ok && Date.now() - r.at > RELOAD_GAP_MS))) {
      try { sessionStorage.setItem(RELOAD_KEY, Date.now() + '|0'); } catch (e) { /* storage blocked */ }
      location.reload();
      return;
    }
    send({ type: 'oss:chat-stale' });
  }

  function checkLive() {
    if (!theStore || checking || !signedIn() || Date.now() - lastCheck < MIN_GAP_MS) return;
    var s = theStore.getState();
    var channel = s.entities.channels && s.entities.channels.currentChannelId;
    if (!channel) return;
    var ws = s.websocket || {};
    var down = !ws.connected && ws.lastDisconnectAt > 0 && Date.now() - ws.lastDisconnectAt > DOWN_MS;
    var since = heldSince(channel);
    if (!down && since === null) return;
    checking = true;
    lastCheck = Date.now();
    fetch('/api/v4/channels/' + encodeURIComponent(channel) + '/posts?page=0&per_page=30&collapsedThreads=true', {
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (data) {
      // No answer from the server: Mattermost keeps retrying on its own.
      if (!data) { checking = false; return; }
      if (down) { checking = false; recover(); return; }
      var list = data.posts || {};
      var missing = (data.order || []).filter(function (id) {
        var post = list[id];
        return post && post.create_at >= since && !posts().posts[id];
      });
      if (!missing.length) { checking = false; return; }
      // Posts that are still not on the page after SETTLE_MS were missed.
      setTimeout(function () {
        checking = false;
        if (theStore.getState().entities.channels.currentChannelId !== channel) return;
        if (missing.some(function (id) { return !posts().posts[id]; })) recover();
      }, SETTLE_MS);
    }, function () { checking = false; });
  }

  window.addEventListener('message', function (e) {
    if (!framed || e.source !== window.parent || e.origin !== LAUNCHER) return;
    var d = e.data || {};
    if (d.type === 'oss:device') attachDevice(String(d.deviceId || ''));
    else if (d.type === 'oss:navigate') navigate(d.path);
    else if (d.type === 'oss:chat-check') { lastCheck = 0; checkLive(); }
  });

  var started = false;
  window.registerPlugin(PLUGIN_ID, {
    initialize: function (registry, store) {
      theStore = store;
      // Initialize can run again (plugin updated); report again each time.
      attached = '';
      lastCount = -1;
      lastChannel = '';
      lastConn = null;
      send({ type: 'oss:chat-ready' });
      if (framed) {
        reportUnread();
        reportChannel(store);
      }
      reportConn(store);
      if (started) return;
      started = true;
      var title = document.querySelector('title');
      if (framed && title) new MutationObserver(reportUnread).observe(title, { childList: true, characterData: true, subtree: true });
      var user = '';
      store.subscribe(function () {
        reportConn(store);
        if (!framed) return;
        reportChannel(store);
        // Signed in (or in as someone else): attach the device to this session.
        var s = store.getState();
        var id = (s && s.entities && s.entities.users && s.entities.users.currentUserId) || '';
        if (id === user) return;
        user = id;
        attached = '';
        if (id && wanted) attachDevice(wanted);
      });
      window.addEventListener('focus', function () {
        if (framed) { lastChannel = ''; reportChannel(store); }
        checkLive();
      });
      setInterval(checkLive, CHECK_MS);
      document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkLive(); });
      document.addEventListener('resume', checkLive);
      window.addEventListener('pageshow', function (e) { if (e.persisted) checkLive(); });
      // Mattermost waits 3 s after "online" before it reconnects.
      window.addEventListener('online', function () { setTimeout(checkLive, 8000); });
    },
  });
})();
