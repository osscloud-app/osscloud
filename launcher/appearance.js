// appearance.js: the person's Appearance (Auto, Light or Dark) on
// the launcher's pages: the launcher, People and Notetaker. Loaded without
// defer in <head>, so the first paint already has it.
//
// The choice is the cookie oss_appearance=<mode>.<at>, which /appearance
// (stack/launcher/appearance.cgi) sets on the workspace's domain. Here it
// becomes data-oss-appearance on <html>, which tokens.css and styles.css
// follow; without it (Auto, or no cookie) pages follow the device.
// The launcher's app.js changes it when the person chooses (and sets it on
// People and Notetaker in its frames); one of these pages open in its own
// tab reads the cookie again when it comes back to the front.
'use strict';
(() => {
  const BG = { light: '#f6f7f9', dark: '#0f1420' };
  function show(mode) {
    if (!['auto', 'light', 'dark'].includes(mode)) return;
    document.documentElement.setAttribute('data-oss-appearance', mode);
    // The browser's own bar: one colour when the person chose one.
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
  function fromCookie() {
    const m = /(?:^|;\s*)oss_appearance=(auto|light|dark)\.\d{1,12}(?:;|$)/.exec(document.cookie);
    return m ? m[1] : null;
  }
  window.ossAppearance = { show, fromCookie };
  try { const m = fromCookie(); if (m) show(m); } catch { /* no cookies: the device decides */ }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const m = fromCookie();
    if (m && m !== document.documentElement.getAttribute('data-oss-appearance')) show(m);
  });
})();
