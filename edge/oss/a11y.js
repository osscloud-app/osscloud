// a11y.js: skip links, landmarks and focus in an app.
//
// The front door adds this script to app pages (edge/caddy/Caddyfile); the
// launcher's own pages (People, Notetaker) load it themselves, with
// data-launcher="self": their parent is the launcher, on the same origin. It
// finds the app's landmarks (main content, navigation, search, and per-app
// ones such as Chat's message box), names the ones the app leaves unnamed,
// and puts focus back on the main content when the app removes the element
// that had it.
//
// There is one skip menu on screen at a time:
//   - In the launcher's frame (inside the hub), the hub's skip links are the
//     menu. This script tells the launcher which landmarks are on the page
//     now, so those links follow the app and the page you're on, and moves
//     focus to one when the launcher asks for it by id. The selectors live
//     only here: a message carries an id, never a selector. It also passes
//     Alt+0…9 and Alt+K to the launcher (outside text fields), so its app shortcuts
//     work while focus is inside an app, and Alt+/ (from anywhere, text
//     fields included), which opens the hub's skip menu. Messages go to and
//     come from the launcher's exact origin (data-launcher, set by the front
//     door) and its window only.
//   - In the app's own tab (Open in new tab), the page gets a skip menu of
//     its own, the first Tab stop, which Alt+/ also opens (Escape puts focus
//     back). Nothing is sent or received there; the app is recognised from
//     its own landmarks.
// No inline styles: the menu is styled through the CSSOM.
(() => {
  if (window.ossA11y) return;
  const me = document.currentScript;
  const own = window.parent === window; // the app's own tab
  const launcher = me && me.dataset.launcher === 'self' ? location.origin : me && me.dataset.launcher;
  if (!own && (!launcher || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(launcher))) return;
  window.ossA11y = true;

  // The element holding `from` that sits beside the one holding `other`:
  // for apps whose layout has no landmarks and only generated class names
  // (the CRM), "the page next to the sidebar" is found from stable ids
  // inside each part.
  function beside(from, other) {
    const a = document.querySelector(from);
    const b = document.querySelector(other);
    if (!a || !b || a.contains(b) || b.contains(a)) return null;
    let n = a;
    while (n.parentElement && n.parentElement !== document.body && !n.parentElement.contains(b)) n = n.parentElement;
    return n.parentElement?.contains(b) ? n : null;
  }

  // Landmarks per app (the launcher's app ids, launcher/apps.json). Each
  // entry: id (sent to the launcher), label (shown in skip links), sel
  // (selectors, or functions returning an element, tried in order; the
  // first one shown on the page wins), optionally role + name, set on that
  // element when the app gave it no role or name of its own, and arrows (a
  // menu-like region: Up and Down move through its links, below; 'first'
  // when the app would otherwise take those keys from the whole page). The
  // generic entries below fill in whatever the app's list didn't find. Read
  // from each app's pages.
  // Twenty's menu (the main one, or Settings') and a stable id inside each
  // kind of page: the page header's side-panel button, Settings' page
  // container, a record table.
  const CRM_NAV = '[id^="scroll-wrapper-"][id$="navigation-drawer"]';
  const CRM_PAGE = ['#toggle-side-panel-button', '[id^="scroll-wrapper-"][id*="page-container"]', '[id^="record-table-"]'];
  const PROFILES = {
    // Mattermost labels its own regions; the message list is role=main.
    chat: [
      { id: 'channels', label: 'Channel list', sel: ['#sidebar-left', '#SidebarContainer'], arrows: true },
      { id: 'main', label: 'Messages', sel: ['#post-list', '#channel_view'], role: 'main', name: 'Messages' },
      { id: 'composer', label: 'Message box', sel: ['#post_textbox'] },
      { id: 'header', label: 'Channel header', sel: ['#channel-header'] },
      { id: 'search', label: 'Search', sel: ['#searchFormContainer'] },
    ],
    // Twenty: no landmarks, generated class names. Its <aside> is the right
    // side panel, not the menu.
    crm: [
      { id: 'main', label: 'Main content', sel: CRM_PAGE.map((p) => () => beside(p, CRM_NAV)), role: 'main', name: 'Page' },
      // arrows 'first': the menu's keys are handled before Twenty's record
      // table, which takes Up/Down/Home from anywhere on the page.
      { id: 'nav', label: 'Navigation', sel: [...CRM_PAGE.map((p) => () => beside(CRM_NAV, p)), CRM_NAV], role: 'navigation', name: 'Main menu', arrows: 'first' },
    ],
    // Invoice Ninja's React UI: a second, unnamed nav holds the bottom links.
    invoice: [
      { id: 'nav', label: 'Navigation', sel: ['nav[data-cy="navigationBar"]'], name: 'Main menu', arrows: true },
    ],
    // Documenso: no ids or roles in its top bar (logo, Documents, Templates,
    // Search, the team switcher); the <header> holds them. Its content is a
    // <main> (the generic entry).
    sign: [
      { id: 'header', label: 'Top bar', sel: ['header'], arrows: true },
    ],
    // Mautic: the content is an unnamed <section>.
    marketing: [
      { id: 'main', label: 'Main content', sel: ['#app-content'], role: 'main', name: 'Page' },
      { id: 'nav', label: 'Navigation', sel: ['aside.app-sidebar nav', 'nav.nav-sidebar'], name: 'Main menu', arrows: true },
      { id: 'search', label: 'Search', sel: ['#core-search-everything'] },
    ],
  };
  // nav-2 only when it has a name of its own.
  const GENERIC = [
    { id: 'main', label: 'Main content', sel: ['main', '[role="main"]'] },
    { id: 'nav', label: 'Navigation', sel: ['nav', '[role="navigation"]'], named: true, arrows: true },
    { id: 'nav-2', label: 'Navigation', sel: ['nav', '[role="navigation"]'], named: true, needsName: true, arrows: true },
    { id: 'search', label: 'Search', sel: ['search', '[role="search"]'] },
  ].map((g) => ({ ...g, generic: true }));
  // Elements that are landmarks without a role (section and form are only
  // when named, so they may get one).
  const LANDMARK_TAGS = new Set(['main', 'nav', 'aside', 'header', 'footer', 'search']);
  const MAX_ITEMS = 8;

  const post = (msg) => {
    if (own) return;
    try { window.parent.postMessage(msg, launcher); } catch { /* launcher gone */ }
  };

  let entries = GENERIC;
  let told = false; // the launcher said which app this is
  let found = new Map(); // id -> element
  let menus = []; // the found regions marked `arrows`: { el, first }
  let lastSent = null;
  let menu = null; // { host, list }
  let menuReturn = null; // where focus was when Alt+/ opened the menu
  const TIP = `Tip: press ${/Mac|iPhone|iPad/.test(navigator.platform) ? 'Option' : 'Alt'}+/ to open this menu`;
  const isSkipKey = (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'Slash';

  // The app's own entries first; a generic one is used only for an id they
  // didn't find (scan skips ids already found).
  const profileFor = (app) => [...(PROFILES[app] || []), ...GENERIC];

  // In the app's own tab nobody says which app this is: take the app whose
  // own entries find the most on the page (none: the generic list).
  function detect() {
    let best = GENERIC;
    let most = 0;
    for (const app of Object.keys(PROFILES)) {
      const hits = PROFILES[app].filter((entry) => locate(entry, new Set(), new Set())).length;
      if (hits > most) { most = hits; best = profileFor(app); }
    }
    return best;
  }

  // On screen (the app may keep hidden copies of a panel around).
  function shown(n) {
    if (!n.getClientRects().length) return false;
    if (n.closest('[aria-hidden="true"], [inert]')) return false;
    return getComputedStyle(n).visibility !== 'hidden';
  }

  function nameOf(n) {
    let s = n.getAttribute('aria-label') || '';
    const by = n.getAttribute('aria-labelledby');
    if (!s && by) s = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ');
    s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    return s.length > 40 ? `${s.slice(0, 39)}…` : s;
  }

  // `own` holds the elements found by the app's own entries: a generic entry
  // never picks up an element inside one of them (a nav inside Chat's
  // channel list is part of that list).
  function locate(entry, taken, own) {
    for (const sel of entry.sel) {
      let list;
      try { list = typeof sel === 'function' ? [sel()].filter(Boolean) : document.querySelectorAll(sel); } catch { continue; }
      for (const n of list) {
        if (taken.has(n) || (menu && menu.host.contains(n)) || !shown(n)) continue;
        if (entry.generic && [...own].some((t) => t.contains(n))) continue;
        return n;
      }
    }
    return null;
  }

  // Give a landmark the role and name the app left out. Only adds, never
  // changes what the app set.
  function patch(n, entry) {
    if (entry.role && !n.hasAttribute('role') && !LANDMARK_TAGS.has(n.localName)) n.setAttribute('role', entry.role);
    if (entry.name && !n.hasAttribute('aria-label') && !n.hasAttribute('aria-labelledby')) n.setAttribute('aria-label', entry.name);
  }

  function scan() {
    // A frame the launcher keeps in the background isn't laid out; keep the
    // last list until it's shown again.
    if (!document.documentElement.getClientRects().length) return;
    if (!told) entries = detect();
    const next = new Map();
    const taken = new Set();
    const own = new Set();
    const arrowed = [];
    const items = [];
    for (const entry of entries) {
      if (items.length >= MAX_ITEMS || next.has(entry.id)) continue;
      const n = locate(entry, taken, own);
      if (!n) continue;
      const name = entry.named ? nameOf(n) : '';
      if (entry.needsName && !name) continue;
      patch(n, entry);
      next.set(entry.id, n);
      if (entry.arrows) arrowed.push({ el: n, first: entry.arrows === 'first' });
      taken.add(n);
      if (!entry.generic) own.add(n);
      items.push({ id: entry.id, label: name && name.toLowerCase() !== entry.label.toLowerCase() ? `${entry.label}: ${name}` : entry.label });
    }
    found = next;
    menus = arrowed;
    const key = JSON.stringify(items);
    if (key !== lastSent) {
      lastSent = key;
      post({ type: 'oss:landmarks', items });
      renderMenu(items);
    }
  }

  let pending = 0;
  const soon = () => { if (!pending) pending = setTimeout(() => { pending = 0; scan(); }, 250); };

  function focusEl(n) {
    if (!n || !n.isConnected) return false;
    if (n.tabIndex < 0 && !n.hasAttribute('tabindex')) n.setAttribute('tabindex', '-1');
    n.focus();
    return document.activeElement === n;
  }
  function focusLandmark(id) {
    if (!found.get(id)?.isConnected) scan();
    return focusEl(found.get(id));
  }
  const mainLandmark = () => found.get('main') || found.values().next().value;

  // --- the page's own skip menu (the app's own tab only) ----------------------
  // One element at the top of <body> with a closed shadow root, so the app's
  // CSS can't reach it. Added after the page has settled, and put back if
  // the app's rendering removes it.
  const hide = { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' };
  const showStyle = { top: '8px', left: '8px', width: 'auto', height: 'auto', overflow: 'visible', clipPath: 'none' };
  const assign = (n, s) => { for (const [k, v] of Object.entries(s)) n.style[k] = v; };

  function buildMenu() {
    const host = document.createElement('div');
    host.setAttribute('data-oss-skip', '');
    assign(host, { ...hide, zIndex: '2147483647' });
    const root = host.attachShadow({ mode: 'closed' });
    const nav = document.createElement('nav');
    nav.setAttribute('aria-label', 'Skip links');
    const list = document.createElement('ul');
    assign(list, {
      listStyle: 'none', margin: '0', padding: '6px', display: 'flex', flexDirection: 'column', gap: '2px',
      background: '#111827', color: '#fff', border: '1px solid rgb(255 255 255 / .2)', borderRadius: '12px',
      boxShadow: '0 12px 30px rgb(0 0 0 / .45)', font: '600 14px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    });
    nav.append(list);
    root.append(nav);
    // Up and Down move between the links (round from the last to the first),
    // Home and End to the first and last. Tab leaves the menu as usual.
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        const back = menuReturn;
        menuReturn = null;
        if (back?.isConnected) back.focus(); else root.activeElement?.blur();
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const links = [...list.querySelectorAll('a')];
      const at = links.indexOf(root.activeElement);
      if (at < 0) return;
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: links.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      links[(to + links.length) % links.length].focus();
    });
    root.addEventListener('focusin', () => assign(host, showStyle));
    root.addEventListener('focusout', (e) => {
      if (root.contains(e.relatedTarget)) return;
      assign(host, hide);
      menuReturn = null;
    });
    menu = { host, list };
  }

  function link(text, go) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = text;
    assign(a, { display: 'block', padding: '8px 12px', borderRadius: '8px', color: '#fff', textDecoration: 'none', outlineOffset: '-2px' });
    // The menu's focus ring (as the launcher's): light blue, 6:1 against the
    // focused link's background.
    a.addEventListener('focus', () => { a.style.background = 'rgb(255 255 255 / .16)'; a.style.outline = '2px solid #93c5fd'; });
    a.addEventListener('blur', () => { a.style.background = ''; a.style.outline = ''; });
    a.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); go(); });
    li.append(a);
    return li;
  }

  function renderMenu(items) {
    if (!menu) return;
    const tip = document.createElement('li');
    tip.textContent = TIP;
    assign(tip, { marginTop: '2px', padding: '6px 12px 4px', borderTop: '1px solid rgb(255 255 255 / .12)', color: 'rgb(255 255 255 / .75)', font: '400 12px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', whiteSpace: 'nowrap' });
    menu.list.replaceChildren(
      ...items.map((it) => link(`Skip to ${it.label.charAt(0).toLowerCase()}${it.label.slice(1)}`, () => focusLandmark(it.id))),
      ...(items.length ? [tip] : []),
    );
  }

  // The element that has focus, inside any open shadow roots.
  function deepActive() {
    let n = document.activeElement;
    while (n?.shadowRoot?.activeElement) n = n.shadowRoot.activeElement;
    return n;
  }
  function openMenu() {
    scan();
    placeMenu();
    const first = menu.host.isConnected && menu.list.querySelector('a');
    if (!first) return;
    const from = deepActive();
    menuReturn = from && from !== document.body && from !== document.documentElement ? from : null;
    first.focus();
  }

  function placeMenu() {
    if (!menu || menu.host.isConnected || !document.body || !menu.list.querySelector('a')) return;
    document.body.prepend(menu.host);
  }

  // Tab with nothing focused (a fresh page, or after a page change) starts at
  // the menu, even before it's placed. Not after a click in the page: Tab
  // then goes on from there.
  let pointed = false;
  addEventListener('pointerdown', () => { pointed = true; }, true);
  addEventListener('focus', () => { pointed = false; });
  addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || !menu || pointed) return;
    if (document.activeElement !== document.body && document.activeElement !== document.documentElement) return;
    placeMenu();
    const first = menu.host.isConnected && menu.list.querySelector('a');
    if (first) { e.preventDefault(); first.focus(); }
  }, true);

  // Alt+/ opens the skip menu: this page's own in its own tab, else the hub's
  // (through the launcher). Text fields included, so it gets you out of one.
  addEventListener('keydown', (e) => {
    if (!isSkipKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (own) return openMenu();
    // The hub's menu: Escape there comes back as oss:skip-back.
    const from = deepActive();
    menuReturn = from && from !== document.body && from !== document.documentElement ? from : null;
    post({ type: 'oss:skip-open' });
  }, true);

  // --- arrow keys inside an app's menus ----------------------------------------
  // In a region marked `arrows` (a menu, Chat's channel list), Up and Down move
  // to the next or previous link or button and Home and End to the first and
  // last, as the optional keys in W3C's disclosure navigation example. Every
  // link stays in the Tab order. Left alone: a text field, anything inside a
  // widget with arrow keys of its own, keys with a modifier (Alt+Up is Chat's),
  // and a key the app has already used (a drag in progress). A region marked
  // 'first' is handled before the app sees the key instead (capture), and the
  // app doesn't get it. Screen readers in reading mode keep the arrow keys.
  const WIDGETS = '[role="listbox"], [role="grid"], [role="treegrid"], [role="tree"], [role="menu"], [role="menubar"], [role="tablist"], [role="toolbar"], [role="radiogroup"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="separator"][tabindex], select';
  const ITEMS = 'a[href], button, summary, [role="link"], [role="button"], [tabindex]';
  const STEP = { ArrowDown: 1, ArrowUp: -1, Home: 0, End: 0 };
  function arrowKey(e, first) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !(e.key in STEP)) return;
    const path = e.composedPath();
    const t = path[0];
    if (!(t instanceof Element) || editable(t) || t.closest(WIDGETS)) return;
    const region = menus.find((r) => r.first === first && r.el.isConnected && path.includes(r.el))?.el;
    if (!region) return;
    const list = [...region.querySelectorAll(ITEMS)]
      .filter((n) => n.tabIndex >= 0 && !n.disabled && !n.closest(WIDGETS) && shown(n));
    if (!list.length) return;
    const at = list.findIndex((n) => path.includes(n));
    let to;
    if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = list.length - 1;
    else if (at < 0) to = STEP[e.key] > 0 ? 0 : list.length - 1; // from the region itself (just skipped to)
    else to = Math.max(0, Math.min(list.length - 1, at + STEP[e.key]));
    e.preventDefault();
    if (first) e.stopPropagation();
    list[to].focus();
  }
  addEventListener('keydown', (e) => arrowKey(e, true), true);
  addEventListener('keydown', (e) => arrowKey(e, false));

  // --- launcher shortcuts ----------------------------------------------------
  const editable = (n) => n && (n.isContentEditable || n.localName === 'textarea' || n.localName === 'select' ||
    (n.localName === 'input' && !/^(button|checkbox|radio|submit|reset|image|range|color|file)$/i.test(n.type)));
  if (!own) addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const m = /^Digit(\d)$/.exec(e.code);
    if ((!m && e.code !== 'KeyK') || editable(e.composedPath()[0])) return;
    e.preventDefault();
    e.stopPropagation();
    post(m ? { type: 'oss:key', n: Number(m[1]) } : { type: 'oss:key', k: 'k' });
  }, true);

  // --- focus rescue ----------------------------------------------------------
  // Only when the element that had focus is gone from the page and focus fell
  // to <body>; an app that moves focus itself is left alone.
  let lastFocused = null;
  addEventListener('focusin', (e) => { lastFocused = e.composedPath()[0]; }, true);
  function rescue() {
    if (!lastFocused || lastFocused.isConnected || !document.hasFocus()) return;
    if (document.activeElement !== document.body) return;
    lastFocused = null;
    scan();
    focusEl(mainLandmark());
  }
  addEventListener('focusout', () => setTimeout(rescue, 150), true);

  // --- messages from the launcher --------------------------------------------
  if (!own) addEventListener('message', (e) => {  // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation -- origin and source window are checked below
    if (e.source !== window.parent || e.origin !== launcher) return;
    const d = e.data || {};
    if (d.type === 'oss:app' && typeof d.app === 'string' && /^[a-z]{2,20}$/.test(d.app)) {
      entries = profileFor(d.app);
      told = true;
      lastSent = null;
      scan();
    } else if (d.type === 'oss:skip-back') {
      // Focus back on what had it when Alt+/ was pressed.
      const back = menuReturn;
      menuReturn = null;
      if (back?.isConnected) back.focus();
    } else if (d.type === 'oss:focus' && typeof d.id === 'string') {
      pointed = false;
      if (!focusLandmark(d.id)) focusEl(mainLandmark());
    }
  });

  // --- start -------------------------------------------------------------------
  if (own) buildMenu();
  post({ type: 'oss:a11y-ready' });
  addEventListener('pagehide', () => post({ type: 'oss:a11y-bye' }));
  const start = () => {
    scan();
    new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true });
    let due = false;
    setTimeout(() => { due = true; placeMenu(); }, 1500);
    setInterval(() => {
      scan();
      rescue();
      if (due) placeMenu();
    }, 1000);
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  addEventListener('popstate', soon);
  addEventListener('hashchange', soon);
  if (window.navigation) navigation.addEventListener('currententrychange', soon);
})();
