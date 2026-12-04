// appearance.js: the person's Appearance (Auto, Light or Dark) on
// the hub's own pages (the welcome page, the corner switcher,
// dialogs). Loaded without defer in <head>, so the first paint has it.
// The choice is made in a workspace's launcher; hub.js keeps the newest one
// in its store (hub:v1 .look) and calls window.ossHubLook when it changes.
// data-oss-appearance on <html> is what tokens.css follows.
'use strict';
(() => {
  const BG = { light: '#f6f7f9', dark: '#0f1420' };
  function show(mode) {
    if (!['auto', 'light', 'dark'].includes(mode)) return;
    document.documentElement.setAttribute('data-oss-appearance', mode);
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
      if (!m.dataset.media) m.dataset.media = m.getAttribute('media') || '';
      if (mode === 'auto') {
        m.setAttribute('media', m.dataset.media);
        m.setAttribute('content', /dark/.test(m.dataset.media) ? BG.dark : BG.light);
      } else {
        m.removeAttribute('media');
        m.setAttribute('content', BG[mode]);
      }
    }
  }
  window.ossHubLook = show;
  try {
    const look = JSON.parse(localStorage.getItem('hub:v1') || '{}').look;
    if (look) show(look.mode);
  } catch { /* no storage: the device decides */ }
})();
