// look.js: the person's Appearance (Auto, Light or Dark) in an
// app's pages, in the launcher's frame and in the app's own tab.
//
// Served by the workspace at /.oss-brand/look.js on each app's host
// (caddy/Caddyfile `(look)`, through Caddy's templates, which fill in APP
// below), and added to the app's pages by the front door before </head>,
// without async, so it runs before the app's own scripts start it
// (edge/caddy/Caddyfile). Sign's hashed loader adds it there.
//
// The choice comes from the cookie oss_appearance=<mode>.<at>, which the
// launcher's /appearance sets on the workspace's domain. In the launcher's
// frame the launcher also sends it (oss:look, from its exact origin and its
// window only), for apps on another domain and for a change made while the
// app is open. On a host with no such cookie that offers it (ASK, caddy/
// Caddyfile `(look_ask)`), it asks GET /.oss-brand/appearance for the choice
// of whoever is signed in to the app, at load and when the tab comes back,
// and keeps the last answer (oss:look-here) for the next page's first paint.
//
// What it does, and nothing else:
//   - data-oss-appearance="auto|light|dark" on <html>, which the brand's
//     tokens.css follows (the --oss-* colours); in Chat also
//     data-oss-app-scheme, whether its own theme is light or dark (below);
//   - when the choice is newer than the one this app last took (kept here as
//     oss:look-applied), it writes the app's own setting once, the way the
//     app stores it (the table below). So the last change wins: someone who
//     then changes the app's own setting keeps it until they choose again.
// When the app is already running (a change made in the launcher while it's
// open), it tells the app the way the app tells its own other tabs: a
// storage event for the setting it just wrote, or Sign's theme channel. So
// the app switches at once, through its own code. n8n, Passwords and Links
// read their setting only when they start, and Social reads it from its
// server, so for those it does what their own theme switch does to the page
// (LIVE below).
// It never reloads the page and never touches the app's layout. The only
// things it sends are Sign's own theme request (below), the question above
// and, in the frame, a hello to the launcher (oss:look-ready) so it sends the
// choice. Apps that keep their theme on their server (Chat, Invoices, Email
// marketing, Deal rooms, Social) are set by n8n instead
// (stack/n8n/provisioning/appearance.js).
(() => {
  if (window.ossLook) return;
  window.ossLook = true;
  const APP = '{{placeholder "http.vars.oss_app"}}';
  const me = document.currentScript;
  const launcher = me && me.dataset.launcher;
  const framed = window.parent !== window;
  const MODES = ['auto', 'light', 'dark'];
  // The newest choice written into this app's setting; Links and Tables keep
  // their own key.
  const APPLIED = APP === 'links' || APP === 'tables' ? `oss:look-applied:${APP}` : 'oss:look-applied';
  const ASK = '{{placeholder "http.vars.oss_look_ask"}}' === '1';
  const HERE = 'oss:look-here';
  const ASK_EVERY = 10000;

  // Writes the app's setting and, if it changed, tells the app: apps that
  // keep their theme in sync across tabs listen for the browser's storage
  // event (Twenty, next-themes in Plane, Cal.com and Teable, vueuse in Help
  // desk and n8n), which the browser sends only to other tabs. Before the app starts,
  // nobody listens and it's harmless.
  const store = (k, v) => {
    const old = localStorage.getItem(k);
    localStorage.setItem(k, v);
    if (old === v || typeof StorageEvent !== 'function') return;
    try {
      dispatchEvent(new StorageEvent('storage', { key: k, oldValue: old, newValue: v, storageArea: localStorage, url: location.href }));
    } catch { /* an app that can't take it switches on its next load */ }
  };
  // Sign (remix-themes) keeps its open tabs in step over a BroadcastChannel;
  // the same message switches this one. Auto is its "system" theme, which
  // then follows the device by itself.
  const tellSign = (m) => {
    if (typeof BroadcastChannel !== 'function') return;
    const theme = m === 'auto' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : m;
    const bc = new BroadcastChannel('remix-themes-channel');
    bc.postMessage({ theme, definedBy: m === 'auto' ? 'SYSTEM' : 'USER' });
    bc.close();
  };
  const as = (auto, light, dark) => (mode) => ({ auto, light, dark })[mode];

  // Each app's own setting (read from its source). sync ones
  // are written before the app reads them; Sign's is a request to its own
  // theme endpoint and is counted as applied only once it succeeds.
  const WRITERS = {
    // Authentik's sign-in pages read localStorage "theme" while the brand's
    // theme is automatic (it is, stack/n8n/provisioning/brand.js); its user
    // and admin pages follow the person's own setting, set by n8n.
    auth: (m) => {
      store('theme', as('auto', 'light', 'dark')(m));
      document.documentElement.dataset.themeChoice = as('auto', 'light', 'dark')(m);
    },
    // Twenty: its first paint uses this copy, then the CRM member's own
    // colour scheme (set by n8n).
    crm: (m) => store('persistedColorSchemeState', JSON.stringify(as('System', 'Light', 'Dark')(m))),
    // Cal.com: the staff app's theme. Its database value (set by n8n) wins
    // when it's Light or Dark; for System it falls back to this one.
    booking: (m) => store('app-theme', as('system', 'light', 'dark')(m)),
    // Plane: next-themes' copy; its profile (set by n8n) wins at load.
    pm: (m) => store('theme', as('system', 'light', 'dark')(m)),
    // Tables (Teable): next-themes' "theme", its only copy.
    tables: (m) => store('theme', as('system', 'light', 'dark')(m)),
    helpdesk: (m) => store('vueuse-color-scheme', as('auto', 'light', 'dark')(m)),
    flows: (m) => store('N8N_THEME', as('system', 'light', 'dark')(m)),
    // Vaultwarden's web vault keeps it as JSON.
    vault: (m) => store('global_theming_selection', JSON.stringify(as('system', 'light', 'dark')(m))),
    status: (m) => store('mode-watcher-mode', as('system', 'light', 'dark')(m)),
    // Links (Shlink's web client): ui.theme in its saved settings; Auto
    // removes it, so it follows the device. Its other settings are kept.
    links: (m) => {
      let s = null;
      try { s = JSON.parse(localStorage.getItem('shlink.settings')); } catch { s = null; }
      if (!s || typeof s !== 'object' || Array.isArray(s)) s = {};
      const ui = s.ui && typeof s.ui === 'object' && !Array.isArray(s.ui) ? { ...s.ui } : {};
      if (m === 'auto') delete ui.theme; else ui.theme = m;
      localStorage.setItem('shlink.settings', JSON.stringify({ ...s, ui }));
    },
    // Documenso keeps it in its own signed cookie; System clears it. Once
    // that's saved, the open page is told (tellSign).
    sign: (m) => fetch('/api/theme', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: m === 'auto' ? null : m }),
    }).then((r) => {
      if (r.ok) { try { tellSign(m); } catch { /* next page */ } }
      return r.ok;
    }),
  };

  // n8n, Passwords (Vaultwarden's web vault) and Links don't listen for a
  // change to their setting. When one comes while the page is running, this does what
  // their own switch does, and only that: n8n's data-theme on <body> (none
  // for System), the vault's theme_light / theme_dark class on <html>. Their
  // next load reads the setting written above, so it agrees.
  const darkDevice = () => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  let vaultAuto = false;
  const vaultClass = (s) => {
    const cl = document.documentElement.classList;
    if (cl.contains(`theme_${s}`)) return;
    cl.remove('theme_light', 'theme_dark');
    cl.add(`theme_${s}`);
  };
  const LIVE = {
    // Links doesn't listen either: its switch sets data-theme on <html>.
    links: (m) => {
      document.documentElement.setAttribute('data-theme', m === 'auto' ? (darkDevice() ? 'dark' : 'light') : m);
    },
    flows: (m) => {
      if (!document.body) return;
      if (m === 'auto') document.body.removeAttribute('data-theme');
      else document.body.setAttribute('data-theme', m);
    },
    // With Auto its class follows the device, as the vault's own System
    // does, while the vault's setting is still the "system" written here.
    vault: (m) => {
      vaultClass(m === 'auto' ? (darkDevice() ? 'dark' : 'light') : m);
      if (m === 'auto' && !vaultAuto && typeof matchMedia === 'function') {
        vaultAuto = true;
        matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
          let own = null;
          try { own = localStorage.getItem('global_theming_selection'); } catch { /* no storage */ }
          if (own === '"system"') vaultClass(e.matches ? 'dark' : 'light');
        });
      }
    },
    // Social keeps its theme on its server (set by n8n) and has no writer
    // here. Its own switch sets data-theme on <html> and the dark class; with
    // System its page follows the device by itself.
    social: (m) => {
      const t = as('system', 'light', 'dark')(m);
      const html = document.documentElement;
      html.setAttribute('data-theme', t);
      html.classList[t === 'dark' || (t === 'system' && darkDevice()) ? 'add' : 'remove']('dark');
    },
  };

  function fromCookie() {
    const m = /(?:^|;\s*)oss_appearance=(auto|light|dark)\.(\d{1,12})(?:;|$)/.exec(document.cookie);
    return m ? { mode: m[1], at: Number(m[2]) } : null;
  }

  let shown = null;
  let newest = -1;
  let busy = false;
  let running = false; // after the first take(), the app's own code has the page
  function take(c) {
    if (!c || !MODES.includes(c.mode) || !Number.isSafeInteger(c.at) || c.at < 0) return;
    if (c.at < newest) return; // older than one already taken on this page
    newest = c.at;
    if (c.mode !== shown) {
      document.documentElement.setAttribute('data-oss-appearance', c.mode);
      shown = c.mode;
    }
    let last = 0;
    try { last = Number(localStorage.getItem(APPLIED)) || 0; } catch { return; }
    const write = Object.prototype.hasOwnProperty.call(WRITERS, APP) ? WRITERS[APP] : null;
    if (c.at <= last || busy) return;
    const done = () => { try { localStorage.setItem(APPLIED, String(c.at)); } catch { /* no storage */ } };
    const live = () => {
      if (!running || !Object.prototype.hasOwnProperty.call(LIVE, APP)) return;
      try { LIVE[APP](c.mode); } catch { /* its next load shows it */ }
    };
    // No writer: only an app with a live switch (Social) keeps the record,
    // so its open page switches once per choice.
    if (!write) {
      if (!Object.prototype.hasOwnProperty.call(LIVE, APP)) return;
      live();
      return done();
    }
    let r;
    try { r = write(c.mode); } catch { return; }
    live();
    if (r && typeof r.then === 'function') {
      busy = true;
      r.then((ok) => { if (ok) done(); }, () => {}).finally(() => { busy = false; });
    } else done();
  }

  // Chat has no light or dark class: its theme is colours, written onto
  // <html> as inline variables. So chat.css is told which it is, from the
  // lightness of its page background (data-oss-app-scheme), whichever theme
  // the person has, the brand's or their own.
  if (APP === 'chat' && typeof MutationObserver === 'function') {
    const html = document.documentElement;
    const mark = () => {
      const m = /^\s*(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\s*$/.exec(getComputedStyle(html).getPropertyValue('--center-channel-bg-rgb'));
      if (!m) return;
      const scheme = 0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3] < 128 ? 'dark' : 'light';
      if (html.getAttribute('data-oss-app-scheme') !== scheme) html.setAttribute('data-oss-app-scheme', scheme);
    };
    new MutationObserver(mark).observe(html, { attributes: true, attributeFilter: ['style'] });
    mark();
  }

  // The last answer from this host, "<mode>.<at>".
  function fromHere() {
    let v = null;
    try { v = localStorage.getItem(HERE); } catch { return null; }
    const m = /^(auto|light|dark)\.(\d{1,12})$/.exec(v || '');
    return m ? { mode: m[1], at: Number(m[2]) } : null;
  }
  let asked = 0;
  let asking = false;
  function ask() {
    if (asking || Date.now() - asked < ASK_EVERY || typeof fetch !== 'function') return;
    asking = true;
    asked = Date.now();
    fetch('/.oss-brand/appearance', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || d.ok !== true || !MODES.includes(d.mode) || !Number.isSafeInteger(d.at) || d.at < 0) return;
        try { localStorage.setItem(HERE, `${d.mode}.${d.at}`); } catch { /* no storage */ }
        take({ mode: d.mode, at: d.at });
      }, () => {})
      .finally(() => { asking = false; });
  }
  // The cookie, or on a host without it, this host's answer.
  function check() {
    const c = fromCookie();
    if (c || !ASK) return take(c);
    take(fromHere());
    ask();
  }

  check();
  running = true;
  // A change made elsewhere (the launcher, another device) while this tab
  // was in the background.
  addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  addEventListener('focus', () => check());

  if (framed && launcher && /^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(launcher)) {
    addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked below
      if (e.source !== window.parent || e.origin !== launcher) return;
      const d = e.data || {};
      if (d.type === 'oss:look') take({ mode: d.mode, at: d.at });
    });
    try { window.parent.postMessage({ type: 'oss:look-ready' }, launcher); } catch { /* launcher gone */ }
  }
})();
