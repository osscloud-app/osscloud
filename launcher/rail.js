// The app rail's order, hidden apps and icon style: merging a person's
// settings over the workspace default, drag-to-reorder, and the editor
// panel. Shared by the launcher (app.js) and the People page (people.js).
'use strict';

const RAIL_STYLES = [
  { id: 'apps', label: 'App colours' },
  { id: 'brand', label: 'Brand' },
  { id: 'accent2', label: 'Accent 2' },
  { id: 'soft', label: 'Soft' },
  { id: 'mono', label: 'Mono' },
  { id: 'aurora', label: 'Aurora' },
  { id: 'neon', label: 'Neon' },
];
const RAIL_STYLE_IDS = RAIL_STYLES.map((s) => s.id);
const RAIL_ID = /^[a-z0-9-]{1,32}$/;
const RAIL_MAX = 64;
const RAIL_CACHE = 'launcher:rail:v1';

// {order, hidden, icons} with anything malformed dropped; null = not set.
function cleanRail(r) {
  const ids = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && RAIL_ID.test(x)))].slice(0, RAIL_MAX) : null);
  return {
    order: ids(r?.order),
    hidden: ids(r?.hidden),
    icons: RAIL_STYLE_IDS.includes(r?.icons) ? r.icons : null,
  };
}

// apps: the apps this person can open, in catalogue order. Each field comes
// from the person, else the workspace default, else the catalogue.
function mergeRail(apps, person, workspace) {
  const p = cleanRail(person);
  const w = cleanRail(workspace);
  const byId = new Map(apps.map((a) => [a.id, a]));
  const order = [];
  const add = (id) => { if (byId.has(id) && !order.includes(id)) order.push(id); };
  (p.order || []).forEach(add);
  (w.order || []).forEach(add);
  apps.forEach((a) => add(a.id));
  const hidden = new Set(p.hidden ?? w.hidden ?? []);
  const all = order.map((id) => byId.get(id));
  return {
    all,
    visible: all.filter((a) => !hidden.has(a.id)),
    hidden: all.filter((a) => hidden.has(a.id)),
    icons: p.icons ?? w.icons ?? 'apps',
  };
}

function readRailCache() {
  try { return JSON.parse(localStorage.getItem(RAIL_CACHE)) || {}; } catch { return {}; }
}
function writeRailCache(patch) {
  try { localStorage.setItem(RAIL_CACHE, JSON.stringify({ ...readRailCache(), ...patch })); } catch { /* no storage */ }
}
function showRailIcons(style) {
  document.documentElement.dataset.ossIcons = RAIL_STYLE_IDS.includes(style) ? style : 'apps';
}

// Pointer drag to reorder the `item` elements of `list` by their `handle`.
// The item follows the pointer, the others slide aside, and a .drag-slot
// marks where it will land. onDrop gets the new order of data-id values.
// active() is true from the drag's start until the item settles.
function railDragSort(list, { item, handle, onDrop, enabled = () => true }) {
  let drag = null;
  let settling = false;
  let swallowClick = false;
  const items = () => [...list.querySelectorAll(item)].filter((x) => x.dataset.id);
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ease = (x) => { x.style.transition = still() ? 'none' : 'transform .16s ease'; };
  // y of the list's content edge in the viewport, so positions survive scrolling.
  const origin = () => list.getBoundingClientRect().top - list.scrollTop;
  const scroller = () => {
    for (let n = list; n && n !== document.body; n = n.parentElement) {
      const o = getComputedStyle(n).overflowY;
      if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) return n;
    }
    return null;
  };

  function start(e) {
    const all = items();
    const from = all.indexOf(drag.li);
    if (from < 0 || !drag.li.isConnected) { drag = null; return; }
    const top0 = origin();
    const lr = list.getBoundingClientRect();
    const tops = all.map((x) => x.getBoundingClientRect().top - top0);
    const r = drag.li.getBoundingClientRect();
    const step = all.length > 1 ? (from + 1 < all.length ? tops[from + 1] - tops[from] : tops[from] - tops[from - 1]) : r.height;
    if (getComputedStyle(list).position === 'static') list.style.position = 'relative';
    const slot = document.createElement('li');
    slot.className = 'drag-slot';
    slot.setAttribute('aria-hidden', 'true');
    Object.assign(slot.style, { position: 'absolute', left: `${r.left - lr.left + list.scrollLeft}px`, width: `${r.width}px`, height: `${r.height}px`, top: `${tops[from]}px`, pointerEvents: 'none' });
    list.append(slot);
    Object.assign(drag, { moved: true, all, from, to: from, tops, step, height: r.height, slot, grab: drag.y - top0 - tops[from] });
    drag.li.classList.add('dragging');
    list.classList.add('drag-on');
    drag.li.style.position = 'relative';
    drag.li.style.zIndex = '5';
    all.forEach((x) => { if (x !== drag.li) ease(x); });
    try { list.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }

  function follow(clientY) {
    const { all, from, tops, step, height, li, slot } = drag;
    const last = tops.length - 1;
    const y = Math.max(tops[0], Math.min(tops[last], clientY - origin() - drag.grab));
    li.style.transition = 'none';
    li.style.transform = `translateY(${y - tops[from]}px)`;
    const mid = y + height / 2;
    let to = 0;
    tops.forEach((t, k) => { if (k !== from && t + height / 2 < mid) to += 1; });
    if (to === drag.to) return;
    drag.to = to;
    all.forEach((x, k) => {
      if (k === from) return;
      const shift = from < k && k <= to ? -step : to <= k && k < from ? step : 0;
      x.style.transform = shift ? `translateY(${shift}px)` : '';
    });
    slot.style.top = `${tops[to]}px`;
  }

  function autoScroll(clientY) {
    const s = scroller();
    if (!s) return;
    const r = s === document.scrollingElement ? { top: 0, bottom: innerHeight } : s.getBoundingClientRect();
    if (clientY < r.top + 40) s.scrollTop -= 12;
    else if (clientY > r.bottom - 40) s.scrollTop += 12;
  }

  function finish() {
    const { all, from, to, tops, li, slot } = drag;
    drag = null;
    settling = true;
    ease(li);
    li.style.transform = `translateY(${tops[to] - tops[from]}px)`;
    const done = () => {
      all.forEach((x) => { x.style.transition = 'none'; x.style.transform = ''; });
      li.style.position = '';
      li.style.zIndex = '';
      li.classList.remove('dragging');
      list.classList.remove('drag-on');
      slot.remove();
      const others = all.filter((x) => x !== li);
      const ids = others.map((x) => x.dataset.id);
      ids.splice(to, 0, li.dataset.id);
      if (to !== from) { if (others[to]) others[to].before(li); else others[others.length - 1].after(li); }
      requestAnimationFrame(() => all.forEach((x) => { x.style.transition = ''; }));
      settling = false;
      if (to !== from) onDrop(ids);
    };
    if (still()) done(); else setTimeout(done, 170);
  }

  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !enabled() || drag || settling) return;
    const h = e.target.closest(handle);
    const li = h?.closest(item);
    if (!li || !list.contains(li)) return;
    drag = { li, pointer: e.pointerId, y: e.clientY, moved: false };
  });
  list.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.moved) {
      if (Math.abs(e.clientY - drag.y) < 5) return;
      start(e);
      if (!drag) return;
    }
    e.preventDefault();
    autoScroll(e.clientY);
    follow(e.clientY);
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    if (!drag.moved) { drag = null; return; }
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 0);
    finish();
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
  list.addEventListener('click', (e) => { if (swallowClick) { e.preventDefault(); e.stopPropagation(); swallowClick = false; } }, true);
  return { active: () => !!drag?.moved || settling };
}

// The editor: every app with a drag handle, move up/down and show/hide, then
// the icon styles. opts: {apps (merged, in order), hidden (Set of ids), icons,
// accent2 (the workspace has Accent 2), glyph(app) -> element,
// onChange({order, hidden, icons}), resetLabel, onReset}.
// Accent 2 is offered only when the workspace has one (or it's already chosen).
function railEditor(box, opts) {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let order = opts.apps.map((a) => a.id);
  const hidden = new Set(opts.hidden);
  let icons = opts.icons;
  const byId = new Map(opts.apps.map((a) => [a.id, a]));
  const emit = () => opts.onChange({ order: [...order], hidden: order.filter((id) => hidden.has(id)), icons });

  box.innerHTML = `
    <ul class="ed-list rail-ed" aria-label="Apps in the rail"></ul>
    <p class="note">Drag, or use the arrows. Hidden apps stay in More apps.</p>
    <div class="rail-styles" role="radiogroup" aria-label="Icon colours"></div>
    ${opts.onReset ? `<button type="button" class="mini rail-reset">${esc(opts.resetLabel || 'Reset')}</button>` : ''}`;
  const list = box.querySelector('.rail-ed');

  function drawList(focus) {
    list.replaceChildren(...order.map((id, i) => {
      const a = byId.get(id);
      const off = hidden.has(id);
      const li = document.createElement('li');
      li.dataset.id = id;
      li.className = off ? 'off' : '';
      li.innerHTML = `
        <span class="grip" aria-hidden="true" title="Drag to move">⋮⋮</span>
        <span class="nm">${esc(a.name)}${off ? '<small>Hidden</small>' : ''}</span>
        <button type="button" class="mini" data-move="-1" aria-label="Move ${esc(a.name)} up"${i === 0 ? ' disabled' : ''}>↑</button>
        <button type="button" class="mini" data-move="1" aria-label="Move ${esc(a.name)} down"${i === order.length - 1 ? ' disabled' : ''}>↓</button>
        <button type="button" class="mini eye" data-eye aria-pressed="${String(!off)}" aria-label="Show ${esc(a.name)} in the rail">${off ? 'Show' : 'Hide'}</button>`;
      li.querySelector('.grip').after(opts.glyph(a));
      return li;
    }));
    if (focus) list.querySelector(`li[data-id="${focus.id}"] [${focus.attr}]`)?.focus();
  }
  list.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    const id = b?.closest('li')?.dataset.id;
    if (!id) return;
    if (b.dataset.move) {
      const i = order.indexOf(id);
      const j = i + Number(b.dataset.move);
      if (j < 0 || j >= order.length) return;
      [order[i], order[j]] = [order[j], order[i]];
      drawList({ id, attr: `data-move="${b.dataset.move}"` });
      if (list.querySelector(`li[data-id="${id}"] [data-move="${b.dataset.move}"]`)?.disabled) list.querySelector(`li[data-id="${id}"] [data-move="${-b.dataset.move}"]`)?.focus();
    } else if ('eye' in b.dataset) {
      if (hidden.has(id)) hidden.delete(id); else hidden.add(id);
      drawList({ id, attr: 'data-eye' });
    }
    emit();
  });
  railDragSort(list, { item: 'li', handle: '.grip', onDrop: (ids) => { order = ids; drawList(); emit(); } });

  const styles = box.querySelector('.rail-styles');
  const offered = () => RAIL_STYLES.filter((s) => s.id !== 'accent2' || opts.accent2 || icons === 'accent2');
  function drawStyles() {
    styles.replaceChildren(...offered().map((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'rail-style';
      b.dataset.style = s.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(s.id === icons));
      b.tabIndex = s.id === icons ? 0 : -1;
      const sample = opts.glyph(opts.apps[0] || { id: 'apps', name: '', color: '#64748b', glyph: '' });
      sample.dataset.icons = s.id;
      const label = document.createElement('span');
      label.textContent = s.label;
      b.append(sample, label);
      return b;
    }));
  }
  const pick = (id, focus) => {
    icons = id;
    drawStyles();
    if (focus) styles.querySelector(`[data-style="${id}"]`)?.focus();
    emit();
  };
  styles.addEventListener('click', (e) => { const b = e.target.closest('[data-style]'); if (b) pick(b.dataset.style, true); });
  styles.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const ids = offered().map((s) => s.id);
    const i = ids.indexOf(icons);
    pick(ids[(i + step + ids.length) % ids.length], true);
  });
  box.querySelector('.rail-reset')?.addEventListener('click', opts.onReset);

  drawList();
  drawStyles();
}

if (typeof module === 'object' && module.exports) module.exports = { cleanRail, mergeRail, RAIL_STYLES };
