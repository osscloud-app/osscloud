// The customer's own light, dark or auto choice for room pages, kept in this
// browser. Runs in the head, before the page draws. "auto" follows the
// device; nothing chosen keeps the room's own setting (data-theme from the
// server). window.roomTheme.get() and .set(choice) for the switch.
(function () {
  var KEY = 'rooms-theme';
  var root = document.documentElement;
  var own = root.getAttribute('data-theme') || 'auto';
  var saved = '';
  try { saved = localStorage.getItem(KEY) || ''; } catch (e) { saved = ''; }
  function apply(v) {
    var mode = v === 'light' || v === 'dark' || v === 'auto' ? v : own;
    if (mode === 'auto') { root.removeAttribute('data-theme'); root.removeAttribute('data-oss-appearance'); } else { root.setAttribute('data-theme', mode); root.setAttribute('data-oss-appearance', mode); }
  }
  apply(saved);
  window.roomTheme = {
    get: function () { return saved || own; },
    set: function (v) { saved = v; try { localStorage.setItem(KEY, v); } catch (e) { /* not kept */ } apply(v); },
  };
})();
