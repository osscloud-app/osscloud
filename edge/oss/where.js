// where.js: tells the launcher which page of an app is open.
//
// The front door adds this script to app pages shown in the launcher's frame
// (scripts/edge-sync.sh, edge/caddy/Caddyfile). It reads only its own address
// and posts it only to the launcher's exact origin (data-launcher, set by the
// front door), and only when it's in a frame. It doesn't touch the page or
// the app's history.
(() => {
  const me = document.currentScript;
  const launcher = me && me.dataset.launcher;
  if (!launcher || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(launcher)) return;
  if (window.parent === window || window.ossWhere) return;
  window.ossWhere = true;

  // Addresses that carry a secret (sign-in codes, reset and invite links)
  // are never reported: the launcher then falls back to the app's start page.
  const SECRET = /[?&#;](code|token|state|secret|password|key|signature|sig|otp|ticket|nonce|access_token|id_token|refresh_token)=/i;
  let last = null;
  const report = () => {
    const where = location.pathname + location.search + location.hash;
    if (where === last) return;
    last = where;
    const path = where.length <= 1000 && !SECRET.test(where) ? where : '';
    window.parent.postMessage({ type: 'oss:where', path }, launcher);
  };

  report();
  addEventListener('popstate', report);
  addEventListener('hashchange', report);
  // In-app navigation (pushState): the Navigation API where the browser has
  // one, and a once-a-second check for the others.
  if (window.navigation) navigation.addEventListener('currententrychange', () => setTimeout(report));
  setInterval(report, 1000);
})();
