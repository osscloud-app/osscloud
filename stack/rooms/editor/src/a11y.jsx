// Keyboard and screen-reader access for parts of the editor that Puck draws:
// the side rail, the zoom picker, loading spinners, list "add" buttons and
// the outline rows; and adding or moving blocks without dragging.

import { useEffect, useRef } from 'react';
import { ActionBar, createUsePuck, useGetPuck } from '@puckeditor/core';
import { insertTarget, ROOT_ZONE } from './insert-target.mjs';

const usePuck = createUsePuck();

// Says `text` to screen readers through one polite live region.
export function announce(text) {
  let el = document.getElementById('ed-announce');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ed-announce';
    el.className = 'ed-sr';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 50);
}

function fix(root) {
  // Rail items: buttons that the keyboard reaches, saying which panel is open.
  root.querySelectorAll('[class*="_NavItem-link_"]:not([data-a11y])').forEach((el) => {
    el.dataset.a11y = '1';
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
    });
  });
  root.querySelectorAll('[class*="_NavItem-link_"]').forEach((el) => {
    const on = String(/NavItem--active/.test((el.parentElement && el.parentElement.className) || ''));
    if (el.getAttribute('aria-pressed') !== on) el.setAttribute('aria-pressed', on);
  });
  root.querySelectorAll('select[class*="zoomSelect"]:not([aria-label])').forEach((el) => el.setAttribute('aria-label', 'Zoom'));
  root.querySelectorAll('span[class*="Loader"][aria-label]:not([role])').forEach((el) => el.setAttribute('role', 'status'));
  root.querySelectorAll('button[class*="ArrayField-addButton"]:not([aria-label])').forEach((el) => el.setAttribute('aria-label', 'Add item'));
  // Outline rows and drawer blocks stay draggable with a mouse but aren't
  // keyboard stops: their own buttons (expand, select, Add) and Move up and
  // Move down do the same from the keyboard.
  root.querySelectorAll('[class*="Layer-inner"][role="button"], [class*="_DrawerItem_"][role="button"]').forEach((el) => {
    for (const a of ['role', 'aria-roledescription', 'aria-describedby', 'aria-pressed', 'aria-grabbed', 'aria-disabled']) el.removeAttribute(a);
    el.tabIndex = -1;
  });
}

// Applies fix() now and whenever the editor's page changes.
export function useAccessibleEditor() {
  useEffect(() => {
    fix(document);
    let queued = false;
    const mo = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; fix(document); });
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'role'] });
    return () => mo.disconnect();
  }, []);
}

// A block in the Blocks drawer, with a button that adds it where
// insertTarget says.
export function DrawerItem({ children, name }) {
  const getPuck = useGetPuck();
  const label = usePuck((s) => (s.config.components[name] && s.config.components[name].label) || name);
  const add = () => {
    const { appState, config, dispatch } = getPuck();
    const { zone, index } = insertTarget(appState, config, name);
    dispatch({ type: 'insert', componentType: name, destinationIndex: index, destinationZone: zone });
    dispatch({ type: 'setUi', ui: { itemSelector: { index, zone } } });
    announce(`${label} added`);
  };
  return (
    <div className="ed-drawer-item">
      <div className="ed-drawer-drag">{children}</div>
      <button type="button" className="ed-drawer-add" aria-label={`Add ${label}`} title={`Add ${label}`} onClick={add}>+</button>
    </div>
  );
}

const Arrow = ({ up }) => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d={up ? 'M12 19V5M5 12l7-7 7 7' : 'M12 5v14M5 12l7 7 7-7'} /></svg>
);

// Moves the selected block one place up (-1) or down (1) within its area.
function useMove() {
  const getPuck = useGetPuck();
  return (step) => () => {
    const { appState, dispatch, config } = getPuck();
    const sel = appState.ui.itemSelector;
    if (!sel) return;
    const zone = sel.zone || ROOT_ZONE;
    const ids = ((appState.indexes && appState.indexes.zones[zone]) || {}).contentIds;
    const count = ids ? ids.length : appState.data.content.length;
    const to = sel.index + step;
    if (to < 0 || to >= count) { announce(step < 0 ? 'Already at the top' : 'Already at the bottom'); return; }
    const node = ids && appState.indexes.nodes[ids[sel.index]];
    const item = zone === ROOT_ZONE ? appState.data.content[sel.index] : node && (node.flatData || node.data);
    const type = item && item.type;
    const label = (type && config.components[type] && config.components[type].label) || 'Block';
    dispatch({ type: 'reorder', sourceIndex: sel.index, destinationIndex: to, destinationZone: zone });
    dispatch({ type: 'setUi', ui: { itemSelector: { index: to, zone } } });
    announce(`${label} moved ${step < 0 ? 'up' : 'down'}, now ${to + 1} of ${count}`);
  };
}

// The selected block's toolbar, with Move up and Move down besides Puck's
// own actions.
export function BlockActionBar({ label, children, parentAction, dragHandle }) {
  const move = useMove();
  return (
    <ActionBar>
      <ActionBar.Group>
        {parentAction}
        {label && <ActionBar.Label label={label} />}
      </ActionBar.Group>
      <ActionBar.Group>
        <ActionBar.Action label="Move up" onClick={move(-1)}><Arrow up /></ActionBar.Action>
        <ActionBar.Action label="Move down" onClick={move(1)}><Arrow /></ActionBar.Action>
        {children}
      </ActionBar.Group>
      {dragHandle && <ActionBar.Group>{dragHandle}</ActionBar.Group>}
    </ActionBar>
  );
}

// The settings panel, with Move up and Move down for the selected block, so
// the keyboard reaches them without going through the page.
export function FieldsWithMove({ children, itemSelector }) {
  const move = useMove();
  return (
    <>
      {itemSelector ? (
        <div className="ed-move" role="group" aria-label="Move this block">
          <button type="button" className="ed-btn" onClick={move(-1)}><Arrow up /> Move up</button>
          <button type="button" className="ed-btn" onClick={move(1)}><Arrow /> Move down</button>
        </div>
      ) : null}
      {children}
    </>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const focusables = (root) => [...root.querySelectorAll(FOCUSABLE)].filter((e) => e.getClientRects().length);

// A dialog's focus: moved into it when it opens, kept inside it with Tab,
// Escape closes it, and focus goes back to the button that opened it.
// Put `dialog` on the dialog and `trigger` on that button.
export function useDialogFocus(open, onClose) {
  const dialog = useRef(null);
  const trigger = useRef(null);
  const close = useRef(onClose);
  const wasOpen = useRef(false);
  close.current = onClose;
  useEffect(() => {
    if (!open) {
      if (wasOpen.current && trigger.current) trigger.current.focus();
      wasOpen.current = false;
      return undefined;
    }
    wasOpen.current = true;
    const d = dialog.current;
    if (!d) return undefined;
    if (!d.contains(document.activeElement)) { const first = focusables(d)[0]; if (first) first.focus(); }
    const keys = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close.current(); return; }
      // A field that takes Tab itself (data-tab-indent) keeps it.
      if (e.key !== 'Tab' || e.defaultPrevented || (e.target.dataset && e.target.dataset.tabIndent)) return;
      const list = focusables(d);
      if (!list.length) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    d.addEventListener('keydown', keys);
    return () => d.removeEventListener('keydown', keys);
  }, [open]);
  return { dialog, trigger };
}
