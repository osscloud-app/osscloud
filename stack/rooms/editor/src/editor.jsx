// The room page editor: Puck with the room's blocks, drawn with the same HTML
// and CSS as the customer's page. The page saves itself as you edit; the
// header has Preview and Publish; the left rail has Blocks, Outline, the heading
// check, Templates, People, Activity and Room (settings and versions); the
// clicked block's fields are on the right in Content, Settings and Appearance
// tabs. Files dropped on the page are uploaded into the block under them. Everything goes through /api.
import { Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { Puck, FieldLabel, FieldTab, InlineTextField, createUsePuck, useGetPuck } from '@puckeditor/core';
import headingAnalyzer from '@puckeditor/plugin-heading-analyzer';
import '@puckeditor/plugin-heading-analyzer/dist/index.css';
import '@puckeditor/core/no-external.css';
import './editor.css';
import { useAccessibleEditor, useDialogFocus, DrawerItem, BlockActionBar, FieldsWithMove } from './a11y.jsx';
import { BLOCKS, ROOT, MARK, SLOTS, LOOK_SHOWN, inlineFields, withMarks, renderBlock, renderTop, renderBar, contextFor, lookClass, rowClass, gridClass, flexClass, columnCount, designAttrs, designCss, filesOn, PRIVACY } from '../../lib/blocks.mjs';
import { cleanRich } from '../../lib/richtext.mjs';
import { embedSrc, EMBED_SITES } from '../../lib/embeds.mjs';
import { SendProposal } from './send-proposal.jsx';
import { Confirm } from './confirm.jsx';
import { HeatMap } from './heatmap.jsx';
import { shrinkImage } from './shrink.mjs';

const usePuck = createUsePuck();
const Room = createContext(null);
const useRoom = () => useContext(Room);
const body = document.body;
const ROOM_ID = body.getAttribute('data-room');
const SELLER = body.getAttribute('data-seller') || '';

// --- api -------------------------------------------------------------------------

async function api(method, path, data, headers = {}) {
  const opts = { method, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', headers: { ...headers } };
  if (data !== undefined) {
    if (data instanceof Blob) opts.body = data;
    else { opts.body = JSON.stringify(data); opts.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch('/api' + path, opts);
  if (r.type === 'opaqueredirect' || r.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
  let d;
  try { d = await r.json(); } catch { throw new Error(`Unexpected answer (${r.status}).`); }
  if (!d.ok) throw Object.assign(new Error(d.message || 'Something went wrong.'), { data: d });
  return d;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const mins = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`; };
const kb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function kindOf(file) {
  const n = file.name.toLowerCase();
  if (file.type === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (file.type === 'video/mp4' || n.endsWith('.mp4')) return 'video';
  if (/^image\/(png|jpeg|webp)$/.test(file.type) || /\.(png|jpe?g|webp)$/.test(n)) return 'image';
  return '';
}

// --- blocks in Puck ------------------------------------------------------------------

function Html({ html, className }) {
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

// What blocks render with: the page's contact settings and the room's people and files.
function useBlockContext() {
  const { room, codeKeys, tab } = useRoom();
  const root = usePuck((s) => (s.appState.data.root && s.appState.data.root.props) || {});
  const content = usePuck((s) => s.appState.data.content);
  return useMemo(() => {
    const page = { root: { props: root }, content: content || [] };
    const ctx = contextFor(page, {
      seller: SELLER, company: room.company, title: room.title,
      people: room.people.filter((p) => !p.revoked).map((p) => ({ name: p.name })),
      files: filesOn(room.files, tab), url: (fid) => `/manage/rooms/${room.id}/preview/f/${fid}`, editing: true,
      codeUrl: (bid) => `/manage/rooms/${room.id}/preview/x/${bid}?h=${codeKeys[bid] || '0'}`,
      plan: room.plan_state,
    });
    return { page, ctx };
  }, [root, content, room, codeKeys, tab]);
}

// Replaces each mark in the block's HTML with an empty span; returns the spans
// by field path.
function placeMarks(root) {
  const spots = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (walker.currentNode.nodeValue.includes(MARK[0])) nodes.push(walker.currentNode);
  const re = new RegExp(`${MARK[0]}([^${MARK[1]}]+)${MARK[1]}`, 'g');
  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of node.nodeValue.matchAll(re)) {
      frag.append(node.nodeValue.slice(last, m.index));
      const span = document.createElement('span');
      span.className = 'ed-inline';
      frag.append(span);
      spots.push({ el: span, path: m[1] });
      last = m.index + m[0].length;
    }
    frag.append(node.nodeValue.slice(last));
    node.replaceWith(frag);
  }
  return spots;
}

// A block drawn from the customer page's HTML, with its text fields editable
// in place through Puck's inline text field.
function BlockView({ type, props }) {
  const { ctx } = useBlockContext();
  const { puck, editMode, ...p } = props;
  const editing = !!(puck && puck.isEditing);
  const fields = editing ? inlineFields(type, p, ctx) : [];
  const html = renderBlock({ type, props: fields.length ? withMarks(p, fields) : p }, ctx);
  const ref = useRef(null);
  const [spots, setSpots] = useState([]);
  useLayoutEffect(() => {
    ref.current.innerHTML = html;
    setSpots(placeMarks(ref.current));
  }, [html]);
  const byPath = Object.fromEntries(fields.map((f) => [f.path, f]));
  return (
    <div className="ed-block" ref={ref} data-ed-id={p.id} data-ed-type={type}>
      {spots.map(({ el, path }) => (byPath[path] ? createPortal(
        <InlineTextField componentId={p.id} propPath={path} value={byPath[path].value} opts={{ disableLineBreaks: !byPath[path].multi }} />,
        el, path,
      ) : null))}
    </div>
  );
}

function RootView({ children }) {
  const { page, ctx } = useBlockContext();
  return (
    <div className="ed-room" data-theme={page.root.props.theme === 'light' || page.root.props.theme === 'dark' ? page.root.props.theme : undefined} {...designAttrs(page.root.props)}>
      <Html html={renderTop(page, ctx)} />
      <main>{children}</main>
      <p className="privacy">{PRIVACY}</p>
      <Html html={renderBar(page, ctx)} />
    </div>
  );
}

function DateField({ field, value, onChange, readOnly }) {
  return (
    <FieldLabel label={field.label} readOnly={readOnly}>
      <input className="ed-input" type="date" value={value || ''} disabled={readOnly} onChange={(e) => onChange(e.target.value || undefined)} />
    </FieldLabel>
  );
}

function ColorField({ field, value, onChange, readOnly }) {
  const [text, setText] = useState(value || '');
  useEffect(() => setText(value || ''), [value]);
  const ok = (v) => /^#[0-9a-fA-F]{6}$/.test(v);
  return (
    <FieldLabel label={field.label} readOnly={readOnly}>
      <div className="ed-color">
        <input type="color" aria-label={field.label} value={ok(value || '') ? value : '#2563eb'} disabled={readOnly} onChange={(e) => onChange(e.target.value)} />
        <input className="ed-input" value={text} placeholder="#rrggbb" maxLength={7} disabled={readOnly}
          onChange={(e) => { setText(e.target.value); if (ok(e.target.value)) onChange(e.target.value.toLowerCase()); }}
          onBlur={() => { if (!text) onChange(undefined); else if (!ok(text)) setText(value || ''); }} />
        {value ? <button type="button" className="ed-link" onClick={() => onChange(undefined)}>Clear</button> : null}
      </div>
    </FieldLabel>
  );
}

function EmbedField({ field, value, onChange, readOnly }) {
  const [text, setText] = useState(value || '');
  useEffect(() => setText(value || ''), [value]);
  const found = text ? embedSrc(text) : null;
  return (
    <FieldLabel label={field.label} el="div" readOnly={readOnly}>
      <input className="ed-input" value={text} placeholder="https://www.youtube.com/watch?v=…" disabled={readOnly}
        onChange={(e) => { setText(e.target.value); if (!e.target.value) onChange(undefined); else if (embedSrc(e.target.value)) onChange(e.target.value.trim()); }} />
      <p className={`ed-hint${text && !found ? ' bad' : ''}`}>{text ? (found ? `Shows as ${found.site}.` : `Not a link this takes. Links from ${EMBED_SITES}.`) : `Paste a link from ${EMBED_SITES}.`}</p>
    </FieldLabel>
  );
}

const CODE_HINT = {
  html: '<div class="box">Hello</div>',
  css: '.box {\n  padding: 24px;\n  border-radius: 16px;\n}',
  js: "document.querySelector('.box').addEventListener('click', () => {\n  /* runs inside the box */\n});",
};

function CodeField({ field, value, onChange, readOnly, lang }) {
  const [big, setBig] = useState(false);
  const bigFocus = useDialogFocus(big, () => setBig(false));
  const area = (cls, rows, focus) => (
    <textarea className={`ed-input ed-code ${cls}`} spellCheck={false} autoCapitalize="off" autoCorrect="off" rows={rows} autoFocus={focus} data-tab-indent={focus ? '1' : undefined}
      value={value || ''} disabled={readOnly} placeholder={CODE_HINT[lang] || ''} onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        // Tab indents only in the full-screen editor, where Esc leaves it.
        if (!focus || e.key !== 'Tab' || e.shiftKey) return;
        e.preventDefault();
        const t = e.target;
        const at = t.selectionStart;
        const next = `${t.value.slice(0, at)}  ${t.value.slice(t.selectionEnd)}`;
        onChange(next);
        requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = at + 2; });
      }} />
  );
  return (
    <FieldLabel label={field.label} el="div" readOnly={readOnly}>
      {area('', 12, false)}
      <div className="ed-row ed-code-bar">
        <span className="ed-hint">{(value || '').length.toLocaleString()} characters</span>
        <button type="button" className="ed-btn" ref={bigFocus.trigger} disabled={readOnly} onClick={() => setBig(true)}>Edit full screen</button>
      </div>
      {lang === 'html' ? <p className="ed-hint">HTML, CSS and JavaScript run together in a sealed-off frame: they can't reach the rest of the room, its cookies or the customer's link. Libraries can be loaded from https addresses. The preview updates after each save.</p> : null}
      {big ? createPortal(
        <div className="ed-code-full" role="dialog" aria-modal="true" aria-label="Edit HTML" ref={bigFocus.dialog}>
          <div className="ed-code-head"><strong>{field.label}</strong><span className="ed-hint">Tab indents. Esc or Done closes. Changes save as you type.</span><button type="button" className="ed-btn primary" onClick={() => setBig(false)}>Done</button></div>
          {area('big', 30, true)}
        </div>, document.body) : null}
    </FieldLabel>
  );
}

// Which Sign template the customer signs: the room owner's default, or another.
function SignTemplateField({ field, value, onChange, readOnly }) {
  const { room } = useRoom();
  const [list, setList] = useState(null);
  useEffect(() => { api('GET', '/sign/templates').then((d) => setList(d.templates)).catch(() => setList([])); }, []);
  const known = list && value && !list.some((t) => t.id === value);
  return (
    <div className="ed-field">
      <FieldLabel label={field.label} />
      <select className="ed-input" value={value || ''} disabled={readOnly || !list} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">{room.sign_template_default ? `The owner's default (${((list || []).find((t) => t.id === room.sign_template_default) || {}).title || `template ${room.sign_template_default}`})` : 'The owner\'s default (none set yet)'}</option>
        {(list || []).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        {known ? <option value={value}>Template {value} (not found in Sign)</option> : null}
      </select>
      <p className="ed-muted">The agreement comes from a template made in Sign, in your own wording and length. Text fields labelled Company, Option, Add-ons, Total, Quote, Date, Name, Title or Email are filled in for the customer.{!value && !room.sign_template_default ? ' Pick one here or in Your defaults: until then customers can\'t accept and sign.' : ''}</p>
    </div>
  );
}

function FileField({ field, value, onChange, readOnly, kind }) {
  const { room, upload } = useRoom();
  const [msg, setMsg] = useState('');
  const choices = room.files.filter((f) => f.kind === kind);
  const pick = useRef(null);
  async function chosen(e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    setMsg('Uploading…');
    try { const file = await upload(f, kind); onChange(file.id); setMsg(''); } catch (x) { setMsg(x.message); }
  }
  return (
    <FieldLabel label={field.label} el="div" readOnly={readOnly}>
      <div className="ed-filefield">
        <select className="ed-input" value={value || ''} disabled={readOnly} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">None</option>
          {choices.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
        </select>
        <button type="button" className="ed-btn" disabled={readOnly} onClick={() => pick.current.click()}>Upload</button>
        <input ref={pick} type="file" hidden accept={kind === 'image' ? 'image/png,image/jpeg,image/webp' : 'video/mp4,.mp4'} onChange={chosen} />
      </div>
      {msg ? <p className="ed-hint">{msg}</p> : null}
    </FieldLabel>
  );
}

function puckField(f) {
  const label = f.label;
  switch (f.type) {
    case 'textarea': return { type: 'textarea', label };
    case 'select': return { type: 'select', label, options: f.options.map(([value, text]) => ({ value, label: text })) };
    case 'checkbox': return { type: 'radio', label, options: [{ label: 'Yes', value: true }, { label: 'No', value: false }] };
    case 'date': return { type: 'custom', label, render: DateField };
    case 'file': return { type: 'custom', label, render: (p) => <FileField {...p} kind={f.kind} /> };
    case 'url': return { type: 'text', label, placeholder: 'https://' };
    case 'color': return { type: 'custom', label, render: ColorField };
    case 'embed': return { type: 'custom', label, render: EmbedField };
    case 'code': return { type: 'custom', label, render: (p) => <CodeField {...p} lang={f.lang} /> };
    case 'signtemplate': return { type: 'custom', label, render: SignTemplateField };
    case 'number': return { type: 'number', label, min: f.min, max: f.max };
    case 'email': return { type: 'text', label };
    case 'richtext': return { type: 'richtext', label, contentEditable: true };
    case 'group': return { type: 'object', label, objectFields: fieldsOf(f.fields) };
    case 'slot': return { type: 'slot', label, allow: f.allow };
    case 'list': return {
      type: 'array', label, max: f.max, min: f.min, arrayFields: fieldsOf(f.item), defaultItemProps: {},
      getItemSummary: (item, i) => Object.values(item || {}).find((v) => typeof v === 'string' && v) || `Item ${(i || 0) + 1}`,
    };
    default: return { type: 'text', label, ...(f.placeholder ? { placeholder: f.placeholder } : {}) };
  }
}
const fieldsOf = (fields) => Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, puckField(f)]));
const defaultsOf = (fields) => Object.fromEntries(Object.entries(fields)
  .filter(([, f]) => f.default !== undefined || f.type === 'group' || f.type === 'slot')
  .map(([k, f]) => [k, f.type === 'group' ? defaultsOf(f.fields) : f.type === 'slot' ? [] : f.default]));

// Page settings in three tabs: who the customer contacts, the room's design,
// and the top and bottom bars.
const DESIGN = ['theme', 'accent', 'palette', 'font_head', 'font_body', 'heading_size', 'heading_weight', 'corners', 'buttons', 'button_style', 'density'];
function PageTabs({ fields }) {
  const contact = ['contact_name', 'contact_role', 'contact_email', 'booking_url'];
  const pick = (keys) => keys.filter((k) => fields[k]).map((k) => <Fragment key={k}>{fields[k]}</Fragment>);
  return <>
    <FieldTab label="Contact">{pick(contact)}</FieldTab>
    <FieldTab label="Design">{pick(DESIGN)}</FieldTab>
    <FieldTab label="Bars">{pick(Object.keys(fields).filter((k) => !contact.includes(k) && !DESIGN.includes(k)))}</FieldTab>
  </>;
}

// A page with every block's defaults filled in (nested blocks too), so the
// fields show what the page really uses.
function withDefaults(page) {
  const fill = (fields, props) => {
    const out = { ...props };
    for (const [k, f] of Object.entries(fields)) {
      if (f.type === 'group') out[k] = fill(f.fields, out[k] || {});
      else if (f.type === 'slot') out[k] = (out[k] || []).map(block);
      else if (out[k] === undefined && f.default !== undefined) out[k] = f.default;
    }
    return out;
  };
  const block = (b) => (BLOCKS[b.type] ? { ...b, props: fill(BLOCKS[b.type].fields, b.props || {}) } : b);
  return { ...page, root: { props: fill(ROOT, (page.root && page.root.props) || {}) }, content: (page.content || []).map(block) };
}

// A block's fields in three tabs: Content (words and lists), Settings (where
// buttons go, files, on/off) and Appearance (Look and other style choices).
const APPEARANCE = new Set(['look', 'style', 'size', 'layout', 'side', 'columns', 'gap', 'valign', 'level', 'marker', 'stack', 'grey', 'width']);
const CONTENT = new Set(['text', 'textarea', 'richtext', 'list', 'date']);
const LAYOUT_KEYS = new Set(['layout', 'columns', 'count', 'gap', 'valign', 'stack', 'direction', 'justify', 'items_align', 'wrap']);
const LAYOUT_BLOCKS = new Set(['row', 'grid', 'flex']);
// Price options: how many and in what groups, in Content under Priced per.
const UNIT_KEYS = ['quantity', 'unit_group', 'quantity_editable', 'quantity_min', 'quantity_max'];
const UNIT_HINT = 'Fill in Priced per to price by how many: then set how many, the group size, and whether the customer can change it.';
function tabbed(defs, type) {
  return function Tabs({ fields }) {
    const tabs = LAYOUT_BLOCKS.has(type) ? { Layout: [], Content: [], Settings: [], Appearance: [] } : { Content: [], Settings: [], Appearance: [] };
    const first = [];
    const units = type === 'options' ? UNIT_KEYS.filter((k) => fields[k]).map((k) => <Fragment key={k}>{fields[k]}</Fragment>) : [];
    for (const [k, el] of Object.entries(fields)) {
      if (!el) continue;
      const f = defs[k];
      const item = <Fragment key={k}>{el}</Fragment>;
      if (type === 'options' && UNIT_KEYS.includes(k)) continue;
      if (type === 'options' && k === 'unit_label') { tabs.Content.push(item, <p key="unit-hint" className="ed-hint">{UNIT_HINT}</p>, ...units); continue; }
      if (k === 'nav_text') { tabs.Settings.push(item); continue; }
      if (tabs.Layout && LAYOUT_KEYS.has(k)) tabs.Layout.push(item);
      else if (LAYOUT_KEYS.has(k)) first.push(item);
      else if (APPEARANCE.has(k) || k === 'card') tabs.Appearance.push(item);
      else tabs[f && (CONTENT.has(f.type) || f.type === 'embed' || f.type === 'code') ? 'Content' : 'Settings'].push(item);
    }
    tabs.Content.unshift(...first);
    return Object.entries(tabs).filter(([, v]) => v.length).map(([label, v]) => <FieldTab key={label} label={label}>{v}</FieldTab>);
  };
}

// What a block shows when it's first dragged in.
const SAMPLE = {
  options: { options: [{ name: 'Standard', price: 1200, per: 'year', features: 'What it includes\nAnother thing it includes' }, { name: 'Plus', price: 2400, per: 'year', recommended: true, features: 'Everything in Standard\nWhat else it adds' }], addons: [{ name: 'Onboarding', price: 500 }] },
  plan: { steps: [{ title: 'Sign the order', side: 'you' }, { title: 'Kick-off call', side: 'both' }, { title: 'Set up your account', side: 'us' }, { title: 'Go live', side: 'both' }] },
  hero: { headline: 'A headline in their terms', intro: 'A short note from you.' },
  facts: { items: [{ label: 'Start', value: 'Soon' }, { label: 'People', value: '10' }] },
  next_step: { text: 'What happens next' },
  quote: { quote: 'Something they told you.', by: 'Name, role' },
  steps: { title: 'What we will do', items: [{ text: 'First step' }, { text: 'Second step' }] },
  text: { title: 'A title', body: 'Some text.' },
  columns: { left_title: 'Left', left_body: 'Some text.', right_title: 'Right', right_body: 'Some text.' },
  price: { lines: [{ item: 'Item', amount: '$0' }], total: '$0' },
  faq: { items: [{ q: 'A question?', a: 'The answer.' }] },
  cta: { title: 'Ready to go ahead?', text: 'Tell us and we will send the order.' },
  heading: { text: 'A heading' },
  rich_text: { body: '<p>Write here. Select words to make them <strong>bold</strong>, add a link or a list.</p>' },
  button: { text: 'Book a call' },
  list: { items: [{ text: 'First point' }, { text: 'Second point' }, { text: 'Third point' }] },
  card: { title: 'Card title', text: 'A short description.' },
  feature_split: { label: 'Why it fits', title: 'A feature that matters to them', intro: 'One or two sentences on what changes for them.', features: [{ title: 'Quick to start', text: 'Live in two weeks.' }, { title: 'Easy to run', text: 'No new tools to learn.' }, { title: 'Supported', text: 'A named person to call.' }] },
  bento: { title: 'Everything in one place', tiles: [{ title: 'The plan', text: 'What happens and when.' }, { title: 'The team', text: 'Who you work with.' }, { title: 'The results', text: 'What you can expect.' }, { title: 'Support', text: 'Help when you need it.' }] },
  feature_grid: { title: 'What you get', items: [{ title: 'One', text: 'A short line about it.' }, { title: 'Two', text: 'A short line about it.' }, { title: 'Three', text: 'A short line about it.' }] },
  stats: { items: [{ value: '98%', label: 'say it was worth it' }, { value: '2 weeks', label: 'to get started' }, { value: '24/7', label: 'support' }] },
  logos: { title: 'Trusted by teams like yours', items: [{ name: 'Acme' }, { name: 'Globex' }, { name: 'Initech' }] },
};

// Layout blocks and rich text, drawn in React so their slots and the rich
// text editor work, with the same markup and classes as the customer's page.
function SectionView({ props }) {
  const Content = props.content;
  return <section className={`blk blk-section ${lookClass(props)}`} data-b={props.id}><div className="wrap"><Content className="nest stack" /></div></section>;
}
function RowView({ props }) {
  const cols = Array.from({ length: columnCount(props) }, (_, i) => props[`col${i + 1}`]);
  return <section className={`blk blk-row ${lookClass(props)}`} data-b={props.id}><div className="wrap"><div className={rowClass(props)}>{cols.map((Col, i) => <Col key={i} className="col nest" />)}</div></div></section>;
}
function GridView({ props }) {
  const Items = props.items;
  return <section className={`blk blk-grid ${lookClass(props)}`} data-b={props.id}><div className="wrap"><Items className={`${gridClass(props)} nest`} /></div></section>;
}
function FlexView({ props }) {
  const Items = props.items;
  return <section className={`blk blk-flex ${lookClass(props)}`} data-b={props.id}><div className="wrap"><Items className={`${flexClass(props)} nest`} /></div></section>;
}
function RichTextView({ props }) {
  const body = props.body;
  return (
    <section className={`blk blk-rich_text ${lookClass(props)}`} data-b={props.id}><div className="wrap">
      {typeof body === 'string' || body == null
        ? <div className="prose rich" dangerouslySetInnerHTML={{ __html: cleanRich(body || '') }} />
        : <div className="prose rich">{body}</div>}
    </div></section>
  );
}
const VIEWS = { section: SectionView, row: RowView, grid: GridView, flex: FlexView, rich_text: RichTextView };

// A block's fields with the Look options that don't apply hidden, the top
// bar text only while it's linked there, and on Price options the quantity
// fields only once Priced per has a value (the fewest and most only when the
// customer can change how many).
function lookFields(data, { fields: all }) {
  let fields = all;
  if (fields.nav_text && !(data.props || {}).nav) fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== 'nav_text'));
  if (fields.unit_label && fields.quantity) {
    const p = data.props || {};
    const unit = !!String(p.unit_label || '').trim();
    fields = Object.fromEntries(Object.entries(fields).filter(([k]) => !UNIT_KEYS.includes(k) || (unit && (!['quantity_min', 'quantity_max'].includes(k) || p.quantity_editable))));
  }
  if (!fields.look) return fields;
  const look = (data.props && data.props.look) || {};
  const objectFields = Object.fromEntries(Object.entries(fields.look.objectFields).filter(([k]) => !LOOK_SHOWN[k] || LOOK_SHOWN[k](look)));
  return { ...fields, look: { ...fields.look, objectFields } };
}

const config = {
  root: { fields: fieldsOf(ROOT), defaultProps: defaultsOf(ROOT), renderFields: PageTabs, render: ({ children }) => <RootView>{children}</RootView> },
  categories: {
    layout: { title: 'Layout', components: ['section', 'row', 'grid', 'flex', 'spacer', 'divider'] },
    elements: { title: 'Text and media', components: ['heading', 'rich_text', 'list', 'button', 'card', 'image', 'video', 'embed', 'html'] },
    sections: { title: 'Sections', components: ['hero', 'feature_split', 'bento', 'feature_grid', 'steps', 'stats', 'logos', 'quote', 'faq', 'cta', 'text', 'columns'] },
    deal: { title: 'The deal', components: ['options', 'price', 'plan', 'facts', 'next_step', 'people', 'files'] },
  },
  components: Object.fromEntries(Object.entries(BLOCKS).map(([type, b]) => {
    const View = VIEWS[type];
    const fields = { ...fieldsOf(b.fields), ...(type === 'files' ? { documents: { type: 'custom', label: 'Documents', render: DocumentsField } } : {}) };
    return [type, {
      label: b.label,
      fields,
      renderFields: tabbed(b.fields, type),
      resolveFields: b.fields.look || b.fields.nav ? lookFields : undefined,
      defaultProps: defaultsOf(b.fields),
      // Starting text only for a block just added, never filled into a saved one.
      resolveData: SAMPLE[type] ? (data, { trigger }) => (trigger === 'insert' ? { ...data, props: { ...SAMPLE[type], ...data.props } } : data) : undefined,
      render: View ? (props) => <View props={props} /> : (props) => <BlockView type={type} props={props} />,
    }];
  })),
};

// The room's design stylesheet (picked colours, images, exact spacing) kept
// up to date inside the preview frame.
function useDesignCss(doc) {
  const { room } = useRoom();
  const data = usePuck((s) => s.appState.data);
  const text = useMemo(() => designCss(data, (fid) => `/manage/rooms/${room.id}/preview/f/${fid}`), [data, room.id]);
  useEffect(() => {
    if (!doc) return;
    let el = doc.getElementById('room-design');
    if (!el) { el = doc.createElement('style'); el.id = 'room-design'; doc.head.appendChild(el); }
    if (el.textContent !== text) el.textContent = text;
  }, [doc, text]);
}

// Where a dropped file goes in each block: the field it fills, by kind.
const DROP_INTO = {
  image: { image: 'image' }, card: { image: 'image' }, feature_split: { image: 'image' },
  video: { video: 'video' }, hero: { video: 'video' },
  files: { pdf: null }, button: { pdf: 'file' },
};
const NEW_BLOCK = { image: 'image', video: 'video', pdf: 'files' };

// Files dragged from the computer onto the page: uploaded, then put in the
// block under the pointer (a picture spot, a video, the Files block, a logo
// row, the first bento tile without a picture), or added as a new Image,
// Video or Files block where they're dropped.
function useFileDrop(doc) {
  const getPuck = useGetPuck();
  const { upload, notice, room } = useRoom();
  const locked = room.status === 'archived';
  useEffect(() => {
    if (!doc || locked) return undefined;
    let lit = null;
    const light = (el) => { if (lit !== el) { if (lit) lit.classList.remove('ed-drop-here'); lit = el; if (el) el.classList.add('ed-drop-here'); } };
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    const targetOf = (e) => {
      const block = e.target.closest && e.target.closest('[data-ed-id]');
      return block || (e.target.closest && e.target.closest('[data-puck-dropzone]')) || doc.querySelector('[data-puck-dropzone]');
    };
    const over = (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      light(targetOf(e));
    };
    const leave = (e) => { if (!e.relatedTarget) light(null); };
    const drop = async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      const target = targetOf(e);
      light(null);
      const p = getPuck();
      for (const file of [...e.dataTransfer.files]) {
        const kind = kindOf(file);
        if (!kind) { notice(`${file.name}: rooms take PDFs, MP4 videos and PNG, JPEG or WebP images.`); continue; }
        notice(`Uploading ${file.name}…`);
        let f;
        try { f = await upload(file, kind); } catch (x) { notice(x.message); continue; }
        const id = target && target.getAttribute('data-ed-id');
        const item = id ? p.getItemById(id) : null;
        const sel = id ? p.getSelectorForId(id) : null;
        const props = item ? { ...item.props } : null;
        let placed = false;
        if (item && sel) {
          const into = DROP_INTO[item.type] || {};
          if (kind in into) {
            if (into[kind]) props[into[kind]] = f.id;
            if (item.type === 'hero') props.side = 'video';
            if (item.type === 'button') props.to = 'file';
            placed = true;
          } else if (kind === 'image' && item.type === 'logos') {
            props.items = [...(props.items || []), { image: f.id, name: f.title }];
            placed = true;
          } else if (kind === 'image' && item.type === 'bento') {
            const tiles = [...(props.tiles || [])];
            const at = tiles.findIndex((t) => !t.image);
            if (at >= 0) { tiles[at] = { ...tiles[at], image: f.id }; props.tiles = tiles; placed = true; }
          }
          if (placed) p.dispatch({ type: 'replace', destinationIndex: sel.index, destinationZone: sel.zone, data: { type: item.type, props } });
        }
        if (!placed) {
          const zone = sel ? sel.zone : (target && target.getAttribute('data-puck-dropzone')) || 'root:default-zone';
          const index = sel ? sel.index + 1 : (p.appState.data.content || []).length;
          const type = NEW_BLOCK[kind];
          const newId = `${type}-${Date.now().toString(36)}`;
          p.dispatch({ type: 'insert', componentType: type, destinationIndex: index, destinationZone: zone, id: newId });
          const made = p.getItemById(newId);
          if (made && kind !== 'pdf') {
            const at = p.getSelectorForId(newId);
            p.dispatch({ type: 'replace', destinationIndex: at.index, destinationZone: at.zone, data: { type, props: { ...made.props, [type]: f.id } } });
          }
        }
        notice(`Added ${f.title}.`);
      }
    };
    doc.addEventListener('dragover', over);
    doc.addEventListener('dragleave', leave);
    doc.addEventListener('drop', drop);
    return () => { doc.removeEventListener('dragover', over); doc.removeEventListener('dragleave', leave); doc.removeEventListener('drop', drop); light(null); };
  }, [doc, getPuck, upload, notice, locked]);
}

// The customer page's CSS inside Puck's preview frame, and `ed-typing` on its
// body while a text field on the page has the cursor.
function FrameStyles({ children, document: doc }) {
  useEffect(() => {
    if (!doc) return undefined;
    const on = (e) => { if (e.target.closest && e.target.closest('.ed-inline')) doc.body.classList.add('ed-typing'); };
    const off = (e) => { if (e.target.closest && e.target.closest('.ed-inline')) doc.body.classList.remove('ed-typing'); };
    doc.addEventListener('focusin', on);
    doc.addEventListener('focusout', off);
    return () => { doc.removeEventListener('focusin', on); doc.removeEventListener('focusout', off); };
  }, [doc]);
  useFileDrop(doc);
  useDesignCss(doc);
  useEffect(() => {
    if (!doc || doc.getElementById('room-css')) return;
    for (const [id, href] of [['room-tokens', '/.oss-brand/tokens.css'], ['room-css', '/a/room.css']]) {
      const l = doc.createElement('link');
      l.id = id;
      l.rel = 'stylesheet';
      l.href = href;
      doc.head.appendChild(l);
    }
  }, [doc]);
  return <>{children}</>;
}

// --- header --------------------------------------------------------------------------

// `short`: one small badge, for a narrow header.
function Status({ room, short = false }) {
  if (room.status === 'archived') return <span className="ed-badge off">Closed</span>;
  if (room.status === 'draft') return <span className="ed-badge">Draft</span>;
  if (short) return room.draft_changed
    ? <span className="ed-badge warn" title={`Live · version ${room.version}, with unpublished changes`}>Unpublished</span>
    : <span className="ed-badge live" title={`Live · version ${room.version}`}>Live v{room.version}</span>;
  return <>
    <span className="ed-badge live">Live · version {room.version}</span>
    {room.draft_changed ? <span className="ed-badge warn">Unpublished changes</span> : null}
  </>;
}

// Opens the page's Design settings in the right-hand panel.
function useOpenDesign() {
  const getPuck = useGetPuck();
  return () => getPuck().dispatch({ type: 'setUi', ui: { itemSelector: null, fieldTab: 'Design', rightSideBarVisible: true } });
}
function DesignButton() {
  const openDesign = useOpenDesign();
  return <button type="button" className="ed-btn" onClick={openDesign}>Design</button>;
}

// The window's width, kept current.
function useWidth() {
  const [w, setW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}

// The header's "More" menu: the actions that don't fit, as a list.
function MoreMenu({ items }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(null);
  const wrap = useRef(null);
  // The menu is placed against the window, so the header can't clip it.
  const toggle = () => {
    if (!open) {
      const b = wrap.current.querySelector('.ed-more-btn').getBoundingClientRect();
      setAt({ top: b.bottom + 6, right: Math.max(8, window.innerWidth - b.right) });
    }
    setOpen(!open);
  };
  useEffect(() => {
    if (!open) return undefined;
    const first = wrap.current && wrap.current.querySelector('[role="menuitem"], [role="menuitemradio"]');
    if (first) first.focus();
    const away = (e) => { if (wrap.current && !wrap.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const keys = (e) => {
    if (e.key === 'Escape') { setOpen(false); wrap.current.querySelector('.ed-more-btn').focus(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...wrap.current.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')];
    const at = all.indexOf(document.activeElement);
    const next = all[(at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length];
    if (next) next.focus();
  };
  return (
    <div className="ed-more" ref={wrap} onKeyDown={keys}>
      <button type="button" className="ed-btn ed-more-btn" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>More <span aria-hidden="true">▾</span></button>
      {open ? (
        <div className="ed-more-menu" role="menu" style={at ? { top: at.top, right: at.right } : undefined}>
          {items.map((it, i) => (it.separator ? <div key={i} className="ed-more-sep" role="separator" /> : it.note ? <div key={i} className="ed-more-note">{it.note}</div> : it.href ? (
            <a key={i} role="menuitem" tabIndex={-1} href={it.href} target={it.newTab ? '_blank' : undefined} rel={it.newTab ? 'noopener' : undefined} onClick={() => setOpen(false)}>{it.label}</a>
          ) : (
            <button key={i} type="button" role={it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={it.checked === undefined ? undefined : it.checked} tabIndex={-1} className={it.checked ? 'on' : ''} onClick={() => { setOpen(false); it.onClick(); }}>{it.label}</button>
          )))}
        </div>
      ) : null}
    </div>
  );
}

// The block to select once a tab's editor has opened (set by "Go to it").
let pendingSelect = null;

// Selects the pending block in this editor, once it's there.
function useSelectPending() {
  const getPuck = useGetPuck();
  useEffect(() => {
    let tries = 0;
    const t = setInterval(() => {
      if (!pendingSelect) { tries = 0; return; }
      let at = null;
      try { at = getPuck().getSelectorForId(pendingSelect); } catch { at = null; }
      if (at) getPuck().dispatch({ type: 'setUi', ui: { itemSelector: at, rightSideBarVisible: true } });
      if (at || ++tries > 30) { pendingSelect = null; tries = 0; }
    }, 150);
    return () => clearInterval(t);
  }, [getPuck]);
}

// What isn't ready to share on the room's tabs, each with a way to go to it
// or keep it as it is.
function NotReady({ items, onGo }) {
  const { act, switchTab, tab } = useRoom();
  const names = { onboarding: 'Onboarding', support: 'Support', payment: 'Payment' };
  async function go(it) {
    pendingSelect = it.block || null;
    if (onGo) onGo();
    if (it.tab !== tab) await switchTab(it.tab);
  }
  return (
    <ul className="ed-notready">
      {items.map((it, i) => (
        <li key={i}>
          <span><strong>{names[it.tab]}</strong>{it.label ? ` · ${it.label}` : ''}: {it.reason}</span>
          <span className="ed-row">
            {it.tab === 'payment' ? null : <button type="button" className="ed-link" onClick={() => go(it)}>Go to it</button>}
            {it.block && /example text/.test(it.reason) ? <button type="button" className="ed-link" onClick={() => act('POST', '/ready', { tab: it.tab, block: it.block })}>Keep as is</button> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function HeaderActions() {
  const { room, saved, publish, tab, switchTab, act, save } = useRoom();
  useSelectPending();
  usePanelInAddress();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [gaps, setGaps] = useState(null);
  const [sending, setSending] = useState(false);
  const [asking, setAsking] = useState(null);
  async function go(force = false) {
    setBusy(true); setErr('');
    try { await publish(note, force); setOpen(false); setNote(''); setGaps(null); } catch (x) {
      if (x.data && x.data.not_ready) setGaps(x.data.not_ready); else setErr(x.message);
    }
    setBusy(false);
  }
  const notReady = room.not_ready || [];
  const shownGaps = gaps ? notReady : null;
  const pubFocus = useDialogFocus(open, () => { setOpen(false); setGaps(null); });
  const width = useWidth();
  const openDesign = useOpenDesign();
  // When the actions don't fit on one line, they move into the More menu:
  // first All rooms, Design and Preview (level 1), then the tabs (level 2).
  const bar = useRef(null);
  const [level, setLevel] = useState(0);
  useLayoutEffect(() => { setLevel(0); }, [width, room.phase, room.status, room.draft_changed, saved.error]);
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el || level >= 2) return;
    const edge = Math.min(window.innerWidth, el.parentElement ? el.parentElement.getBoundingClientRect().right : window.innerWidth);
    const tooBig = (level === 0 && el.offsetHeight > 46) || el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > edge + 1;
    if (tooBig) setLevel(level + 1);
  });
  const compact = level >= 1;
  const narrow = level >= 2;
  const live = room.status === 'live';
  const won = room.phase === 'onboarding';
  const layout = room.kind === 'layout';
  // Before the win, the tabs switched on for the room: drafted when first
  // opened, published with the room, shown to customers once the deal is won.
  const before = !won && !layout && room.status !== 'archived';
  const offBefore = (k) => before && k !== 'proposal' && !(k === 'onboarding' ? room.onboarding_on : room.support_on);
  const tabLabel = (k, label) => `${label}${k === 'proposal' && won && !layout ? ' (signed)' : won && (room.tabs_hidden || []).includes(k) ? ' (hidden)' : offBefore(k) ? ' (off)' : ''}`;
  const tabTitle = (k) => (notReady.some((g) => g.tab === k) ? 'Not ready to share yet' : offBefore(k) ? 'Switched off under Room: customers don\'t get this tab when the deal is won' : before && k !== 'proposal' ? 'Customers see this tab once the deal is won' : undefined);
  const roomTabs = TAB_NAMES.filter(([k]) => (k === 'proposal' ? !layout : (room.pages || {})[k] || (before && (k === 'onboarding' ? room.onboarding_on : room.support_on))));
  const hasTabs = roomTabs.length > 1;
  const openTab = async (k) => {
    if (tab === k) return;
    if (k !== 'proposal' && !(room.pages || {})[k] && !(await act('POST', '/tabs', { tab: k }))) return;
    switchTab(k);
  };
  const tabs = hasTabs && !narrow ? (
    <div className="ed-tabs" role="tablist" aria-label="Room tabs">{roomTabs.map(([k, label]) => (
      <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} title={tabTitle(k)} onClick={() => openTab(k)}>{compact && k === 'proposal' ? 'Proposal' : tabLabel(k, label)}{notReady.some((g) => g.tab === k) ? <span className="ed-needs" aria-label=" (not ready)" /> : null}</button>
    ))}</div>
  ) : null;
  const preview = `/manage/rooms/${room.id}/preview?tab=${tab}`;
  const tabName = tab === 'support' ? 'Support' : 'Onboarding';
  const again = (tab !== 'proposal' && room.status !== 'archived' ? [{ label: layout ? 'Revert to built-in page' : 'Revert to template', onClick: () => setAsking({
    title: `Revert the ${tabName} tab?`,
    lines: [
      'Your current changes to this tab will be lost. Undo can\'t bring them back.',
      layout ? `The ${tabName} tab goes back to the built-in page.` : `The ${tabName} tab goes back to its template's tab layout, with ${room.company || 'the customer'}'s name filled in. Only this room changes.`,
    ],
    action: 'Revert',
    run: async () => { await save(); if (!(await act('POST', '/tabs', { tab, again: true }))) return false; location.reload(); return true; },
  }) }] : []);
  const more = [
    ...(narrow && hasTabs ? [{ note: 'Editing' }, ...roomTabs.map(([k, label]) => ({ label: tabLabel(k, label), checked: tab === k, onClick: () => openTab(k) })), { separator: true }] : []),
    ...(room.status === 'live' ? [{ label: 'Send proposal', onClick: () => setSending(true) }] : []),
    ...again,
    ...(!layout && room.version && room.draft_changed && room.status !== 'archived' ? [{ label: 'Discard unpublished changes', onClick: () => setAsking({
      title: 'Discard unpublished changes?',
      lines: [
        `Every change since version ${room.version} was published will be lost. Undo can't bring them back.`,
        'The room goes back to what customers see now.',
      ],
      action: 'Discard changes',
      run: async () => { await save(); if (!(await act('POST', '/discard', {}))) return false; location.reload(); return true; },
    }) }] : []),
    { label: 'Preview', href: preview, newTab: true },
    { label: 'Design', onClick: openDesign },
    { separator: true },
    { label: 'All rooms', href: '/manage' },
  ];
  return (
    <div ref={bar} className={`ed-actions${compact ? ' compact' : ''}`}>
      {narrow && hasTabs ? <span className="ed-badge" title="The tab you're editing">{(roomTabs.find(([k]) => k === tab) || [, ''])[1]}</span> : null}
      {tabs}
      {compact ? null : <a className="ed-link" href="/manage">All rooms</a>}
      {compact ? null : <DesignButton />}
      {layout ? <span className="ed-badge" title={layoutNote(room)}>{room.layout_name ? `Layout: ${room.layout_name}` : 'Team layout'}</span> : <Status room={room} short={compact} />}
      <span className={`ed-saved${saved.error ? ' bad' : ''}`} role="status" title={saved.error || ''}>
        {saved.error ? `Not saved: ${saved.error}` : saved.saving ? 'Saving…' : saved.at ? 'Saved' : ''}
      </span>
      {compact ? null : <a className="ed-btn" href={preview} target="_blank" rel="noopener">Preview</a>}
      {!compact && room.status === 'live' ? <button type="button" className="ed-btn" onClick={() => setSending(true)}>Send proposal</button> : null}
      {sending ? <SendProposal roomId={room.id} api={api} onClose={() => setSending(false)} /> : null}
      {asking ? <Confirm title={asking.title} lines={asking.lines} action={asking.action} danger onConfirm={asking.run} onClose={() => setAsking(null)} /> : null}
      {room.status !== 'archived' && !layout ? (
        <div className="ed-pop-wrap">
          <button type="button" className="ed-btn primary" ref={pubFocus.trigger} disabled={live && !room.draft_changed && !saved.saving} onClick={() => setOpen(!open)}>
            {room.status === 'draft' ? 'Publish' : 'Publish changes'}
          </button>
          {open ? (
            <div className="ed-pop" role="dialog" aria-modal="true" aria-label="Publish" ref={pubFocus.dialog}>
              <h2>{room.status === 'draft' ? 'Publish this room' : 'Publish the changes'}</h2>
              <p className="ed-muted">{live ? 'People in the room see the new version. A short note tells them what changed.' : 'Publishing opens the room link to the people on its People list.'}</p>
              {live ? <input className="ed-input" autoFocus maxLength={300} aria-label="What changed" placeholder='What changed, e.g. "Prices updated"' value={note} onChange={(e) => setNote(e.target.value)} /> : null}
              {shownGaps && shownGaps.length ? (
                <div className="ed-notready-box" role="alert">
                  <p><strong>Not ready to share yet.</strong> {shownGaps.some((g) => g.hard) ? 'Set what\'s listed under Room first:' : 'Customers would see template text or gaps:'}</p>
                  <NotReady items={shownGaps} onGo={() => setOpen(false)} />
                </div>
              ) : null}
              {err ? <p className="ed-error" role="alert">{err}</p> : null}
              <div className="ed-row">
                <button type="button" className="ed-btn" onClick={() => { setOpen(false); setGaps(null); }}>Cancel</button>
                {shownGaps && shownGaps.length && !shownGaps.some((g) => g.hard) ? <button type="button" className="ed-btn" disabled={busy} onClick={() => go(true)}>Publish anyway</button> : null}
                <button type="button" className="ed-btn primary" disabled={busy} onClick={() => go(false)}>{busy ? 'Publishing…' : 'Publish'}</button>
              </div>
            </div>
          ) : null}
          {open ? <div className="ed-backdrop" onClick={() => setOpen(false)} /> : null}
        </div>
      ) : null}
      {compact ? <MoreMenu items={more} /> : again.length ? <MoreMenu items={again} /> : null}
    </div>
  );
}

// --- side panels ---------------------------------------------------------------------

function Panel({ title, children }) {
  return <div className="ed-panel"><h2>{title}</h2>{children}</div>;
}

function Chips({ blocks }) {
  return <span className="ed-chips">{blocks.map((t, i) => <span key={i} className={`ed-chip c-${t}`}>{(BLOCKS[t] || {}).label || t}</span>)}</span>;
}

function TemplatesPanel() {
  const { room, tab } = useRoom();
  const getPuck = useGetPuck();
  const [list, setList] = useState(null);
  const [msg, setMsg] = useState('');
  const [name, setName] = useState('');
  const [about, setAbout] = useState('');
  const load = useCallback(() => api('GET', '/templates').then((d) => setList(d.templates)).catch((x) => setMsg(x.message)), []);
  useEffect(() => { load(); }, [load]);
  async function use(t) {
    if (!confirm(`Replace this page with the ${t.name} template? Undo brings it back.`)) return;
    try {
      const d = await api('GET', `/templates/${t.id}?room=${room.id}`);
      applyPage(getPuck(), d.page);
      // The room's tabs then start from this template's layout.
      if (tab === 'proposal') await api('PUT', `/rooms/${room.id}`, { template: t.id });
      setMsg(`Started from ${t.name}.`);
    } catch (x) { setMsg(x.message); }
  }
  async function save(e) {
    e.preventDefault();
    try {
      await api('POST', '/templates', { name, about, page: getPuck().appState.data, room_id: room.id });
      setName(''); setAbout(''); setMsg('Saved for the team. It shows when anyone makes a new room.');
      load();
    } catch (x) { setMsg(x.message); }
  }
  async function remove(t) {
    if (!confirm(`Delete the ${t.name} template for everyone? Rooms made from it don't change.`)) return;
    try { await api('DELETE', `/templates/${t.id}`); load(); } catch (x) { setMsg(x.message); }
  }
  const locked = room.status === 'archived';
  return (
    <Panel title="Templates">
      {msg ? <p className="ed-notice" role="status">{msg}</p> : null}
      <p className="ed-muted">Start the page again from a template, then change anything.</p>
      {!list ? <p className="ed-muted">Loading…</p> : (
        <ul className="ed-list">
          {list.map((t) => (
            <li key={t.id} className="ed-tpl">
              <strong>{t.name}{t.team ? <span className="ed-badge">Team</span> : null}</strong>
              {t.about ? <span className="ed-muted">{t.about}</span> : null}
              <Chips blocks={t.blocks} />
              <span className="ed-row">
                <button type="button" className="ed-btn" disabled={locked} onClick={() => use(t)}>Use</button>
                {t.team ? <button type="button" className="ed-link" onClick={() => remove(t)}>Delete</button> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      <h3>Save this page as a template</h3>
      <form className="ed-form" onSubmit={save}>
        <input className="ed-input" required maxLength={60} placeholder="Name, e.g. Pilot proposal" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="ed-input" maxLength={200} placeholder="What it's for (optional)" value={about} onChange={(e) => setAbout(e.target.value)} />
        <p className="ed-hint">Files and your contact details aren't saved in it.</p>
        <button className="ed-btn">Save template</button>
      </form>
    </Panel>
  );
}

// The Files block's Documents list: the room's PDFs, to upload, rename, group,
// order and remove.
// Applies a whole new page as one step in Puck's history, so Undo goes back.
function applyPage(p, page) {
  const next = withDefaults(page);
  const past = p.history.histories.slice(0, p.history.index + 1);
  if (!past.length) past.push({ id: `before-${Date.now()}`, state: p.appState });
  past.push({ id: `change-${Date.now()}`, state: { ...p.appState, data: { ...p.appState.data, root: next.root, content: next.content } } });
  p.history.setHistories(past);
}

// The workspace's proof library: reuse customer quotes, numbers, logos and
// stories in this room; what's added becomes blocks at the end of the page.
const LIB_KINDS = [['quote', 'Quotes'], ['stat', 'Numbers'], ['logo', 'Logos'], ['story', 'Stories']];
function LibraryPanel() {
  const { room, act, notice } = useRoom();
  const getPuck = useGetPuck();
  const [items, setItems] = useState(null);
  const [picked, setPicked] = useState([]);
  const [kind, setKind] = useState('quote');
  const [form, setForm] = useState({});
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const load = useCallback(() => { api('GET', '/library').then((d) => setItems(d.items)).catch((x) => notice(x.message)); }, [notice]);
  useEffect(load, [load]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function add(e) {
    e.preventDefault();
    setBusy(true);
    try {
      if (kind === 'logo') {
        const f = fileRef.current && fileRef.current.files[0];
        if (!f) throw new Error('Choose the logo image.');
        await api('POST', `/library/logo?name=${encodeURIComponent(form.name || '')}`, f, { 'Content-Type': f.type || 'application/octet-stream' });
      } else {
        await api('POST', '/library', { kind, ...form });
      }
      setForm({}); if (fileRef.current) fileRef.current.value = '';
      notice('Added to the library.'); load();
    } catch (x) { notice(x.message); }
    setBusy(false);
  }
  async function insert() {
    setBusy(true);
    try {
      const d = await api('POST', `/rooms/${room.id}/library`, { ids: picked });
      await act('GET', '');
      const p = getPuck();
      const data = p.appState.data;
      const blocks = d.blocks.map((b, i) => ({ type: b.type, props: { ...b.props, id: `${b.type}-${Date.now().toString(36)}${i}` } }));
      applyPage(p, { root: data.root, content: [...data.content, ...blocks] });
      setPicked([]);
      notice(`Added ${blocks.length} block${blocks.length === 1 ? '' : 's'} at the end of the page. Drag ${blocks.length === 1 ? 'it' : 'them'} where you want.`);
    } catch (x) { notice(x.message); }
    setBusy(false);
  }
  const toggle = (id) => setPicked((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));
  const show = (it) => ({ quote: `“${it.text}” ${it.by ? `— ${it.by}${it.company ? `, ${it.company}` : ''}` : ''}`, stat: `${it.value} ${it.label}`, logo: it.name, story: it.title })[it.kind];
  return (
    <Panel title="Library">
      <p className="ed-muted">Proof the whole team reuses: customer quotes, numbers, logos and stories. Pick some to add to this room; the AI tab uses them too, word for word.</p>
      {!items ? <p className="ed-muted">Loading…</p> : LIB_KINDS.map(([k, label]) => {
        const list = items.filter((x) => x.kind === k);
        if (!list.length) return null;
        return (
          <div key={k}>
            <h3>{label}</h3>
            <ul className="ed-list">{list.map((it) => (
              <li key={it.id} className="ed-li ed-lib">
                <label className="ed-check"><input type="checkbox" checked={picked.includes(it.id)} onChange={() => toggle(it.id)} disabled={room.status === 'archived'} />
                  {it.kind === 'logo' ? <img src={`/api/library/${it.id}/image`} alt="" className="ed-lib-logo" /> : null}<span>{show(it)}</span></label>
                <button type="button" className="ed-link" onClick={async () => { if (confirm('Remove this from the library? Rooms that use it keep their copy.')) { await api('DELETE', `/library/${it.id}`); load(); } }}>Remove</button>
              </li>
            ))}</ul>
          </div>
        );
      })}
      {items && !items.length ? <p className="ed-muted">The library is empty. Add the first item below.</p> : null}
      {picked.length ? <button type="button" className="ed-btn primary" disabled={busy} onClick={insert}>Add {picked.length} to the page</button> : null}
      <h3>Add to the library</h3>
      <form className="ed-form" onSubmit={add}>
        <select className="ed-input" value={kind} onChange={(e) => { setKind(e.target.value); setForm({}); }} aria-label="Kind">{LIB_KINDS.map(([k, label]) => <option key={k} value={k}>{label.replace(/s$/, '')}</option>)}</select>
        {kind === 'quote' ? <><textarea className="ed-input" rows={3} maxLength={600} placeholder="What they said" value={form.text || ''} onChange={set('text')} /><input className="ed-input" maxLength={100} placeholder="Who said it" value={form.by || ''} onChange={set('by')} /><input className="ed-input" maxLength={100} placeholder="Their company" value={form.company || ''} onChange={set('company')} /></> : null}
        {kind === 'stat' ? <><input className="ed-input" maxLength={20} placeholder="The number, e.g. 98%" value={form.value || ''} onChange={set('value')} /><input className="ed-input" maxLength={80} placeholder="What it counts" value={form.label || ''} onChange={set('label')} /></> : null}
        {kind === 'story' ? <><input className="ed-input" maxLength={120} placeholder="Title" value={form.title || ''} onChange={set('title')} /><textarea className="ed-input" rows={3} maxLength={1000} placeholder="The story in a few lines" value={form.text || ''} onChange={set('text')} /><input className="ed-input" maxLength={300} placeholder="Link (https://…, optional)" value={form.url || ''} onChange={set('url')} /></> : null}
        {kind === 'logo' ? <><input className="ed-input" maxLength={80} placeholder="Company name" value={form.name || ''} onChange={set('name')} /><input ref={fileRef} className="ed-input" type="file" accept="image/png,image/jpeg,image/webp" aria-label="Logo image" /></> : null}
        <button className="ed-btn" disabled={busy}>Add</button>
      </form>
    </Panel>
  );
}

const AI_IDEAS = [
  'Rewrite the whole page for this customer from https://example.com/product: keep the price and files, use [placeholders] for anything the page doesn\'t say',
  'Tighten the wording on the whole page: shorter sentences, no filler',
  'Add an FAQ block with the questions this customer is likely to ask, answers in [brackets] for me to fill in',
  'Make this block warmer and more personal',
  'Turn this into two columns side by side',
  'Restyle the page: warm palette, serif headings, pill buttons',
  'Add a Steps block for the rollout plan with [placeholders]',
];

// The AI tab: ask for a change in words; the changed page comes back as one
// step you can undo.
function AiPanel() {
  const { room, act } = useRoom();
  const getPuck = useGetPuck();
  const selected = usePuck((s) => s.selectedItem);
  const [status, setStatus] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  const [whole, setWhole] = useState(false);
  const selectedId = selected && selected.props.id;
  useEffect(() => { setWhole(false); }, [selectedId]);
  const onBlock = !!selected && !whole;
  useEffect(() => { api('GET', '/ai').then(setStatus).catch(() => setStatus({ enabled: false })); }, []);
  const links = /https?:\/\/\S+/i.test(text);
  const blockName = selected ? `${(BLOCKS[selected.type] || {}).label || selected.type}` : '';
  async function ask(e) {
    if (e) e.preventDefault();
    const instruction = text.trim();
    if (!instruction || busy) return;
    setBusy(true);
    const p = getPuck();
    try {
      const d = await api('POST', `/rooms/${room.id}/ai`, {
        instruction, block_id: onBlock ? selectedId : undefined,
        page: { root: p.appState.data.root, content: p.appState.data.content },
      });
      if ((d.pictures || []).some((x) => x.ok)) await act('GET', '');
      applyPage(getPuck(), d.page);
      setLog((l) => [{ q: instruction, a: d.summary, read: d.read || [], pictures: d.pictures || [], ok: true }, ...l].slice(0, 20));
      setText('');
    } catch (x) {
      setLog((l) => [{ q: instruction, a: x.message, ok: false }, ...l].slice(0, 20));
    }
    setBusy(false);
  }
  if (status && !status.enabled) {
    return <Panel title="AI"><p className="ed-muted">AI is off for Deal rooms. Your workspace admin can turn it on by adding an Anthropic API key (ROOMS_ANTHROPIC_API_KEY). Claude can also build and change rooms from your Claude chat, with the Deal rooms tools.</p></Panel>;
  }
  return (
    <Panel title="AI">
      {selected ? (
        <div className="ed-scope" role="radiogroup" aria-label="What Claude works on">
          <button type="button" role="radio" aria-checked={whole} className={whole ? 'on' : ''} onClick={() => setWhole(true)}>Whole page</button>
          <button type="button" role="radio" aria-checked={!whole} className={whole ? '' : 'on'} onClick={() => setWhole(false)}>{blockName}</button>
        </div>
      ) : null}
      <p className="ed-muted">{onBlock ? <>Claude works on the <strong>{blockName}</strong> block.</> : <>Claude works on <strong>the whole page</strong>: it can rewrite, add, remove and reorder sections.</>} You see the change at once, and Undo takes it back.</p>
      <form className="ed-form" onSubmit={ask}>
        <textarea className="ed-input" rows={4} maxLength={2000} placeholder="e.g. Make the intro shorter and friendlier" value={text} disabled={busy}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) ask(); }} />
        <button className="ed-btn primary" disabled={busy || !text.trim()}>{busy ? (links ? 'Reading the links…' : 'Claude is working…') : 'Ask Claude'}</button>
        <p className="ed-hint">{busy ? (links ? 'Reading pages, adding images and changing the room can take a few minutes.' : 'Bigger changes can take up to a minute.') : `Ctrl or ⌘ + Enter sends. Paste a link and Claude reads the page and can use its images (not pages that need sign-in).${status && status.pictures ? ' It can also make AI pictures.' : ''} It won't invent prices, dates or quotes: it leaves [placeholders].`}</p>
      </form>
      {!log.length ? (
        <>
          <h3>Ideas</h3>
          <div className="ed-ideas">{AI_IDEAS.map((idea) => <button key={idea} type="button" className="ed-idea" onClick={() => setText(idea)}>{idea}</button>)}</div>
        </>
      ) : (
        <>
          <h3>This session</h3>
          <ul className="ed-list">{log.map((x, i) => <li key={i} className={`ed-li${x.ok ? '' : ' bad'}`}><strong>{x.q}</strong><span className="ed-muted">{x.a}</span>
            {(x.read || []).map((r, j) => <span key={j} className={`ed-read${r.ok ? '' : ' bad'}`}>{r.ok ? 'Read' : 'Couldn\'t read'} {r.url.replace(/^https?:\/\//, '')}{r.ok ? '' : `: ${r.why}`}</span>)}
            {(x.pictures || []).map((r, j) => <span key={`p${j}`} className={`ed-read${r.ok ? '' : ' bad'}`}>{r.source === 'ai' ? (r.ok ? 'Made an AI picture' : 'Couldn\'t make an AI picture') : (r.ok ? 'Added image' : 'Couldn\'t add image')}: {r.source === 'ai' ? r.prompt.slice(0, 80) : r.url.replace(/^https?:\/\//, '')}{r.ok ? '' : ` (${r.why})`}</span>)}</li>)}</ul>
        </>
      )}
    </Panel>
  );
}

function DocumentsField() {
  const { room, upload, act, tab } = useRoom();
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  async function chosen(e) {
    const list = [...(e.target.files || [])];
    e.target.value = '';
    for (const f of list) {
      setBusy(true); setMsg(`Uploading ${f.name}…`);
      try { await upload(f, 'pdf'); setMsg(''); } catch (x) { setMsg(x.message); }
      setBusy(false);
    }
  }
  const pdfs = room.files.filter((f) => f.kind === 'pdf' && (!f.tab || f.tab === tab));
  const locked = room.status === 'archived';
  const tabbed = !!room.pages;
  return (
    <FieldLabel label="Documents" el="div">
      <p className="ed-hint">Drop PDFs onto this block on the page, or choose them here. They open inside the room.{tabbed ? ' A PDF added on the Onboarding or Support tab shows only there.' : ''}</p>
      {msg ? <p className="ed-notice" role="status">{msg}</p> : null}
      {pdfs.length ? (
        <ul className="ed-list">
          {pdfs.map((f, i) => (
            <li key={f.id} className="ed-li">
              <input className="ed-input" defaultValue={f.title} aria-label="Title" maxLength={120} disabled={locked}
                onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== f.title) act('PUT', `/files/${f.id}`, { title: v }); }} />
              <span className="ed-row">
                <select className="ed-input small" value={f.purpose} disabled={locked} aria-label="Group" onChange={(e) => act('PUT', `/files/${f.id}`, { purpose: e.target.value })}>
                  <option value="read">To read</option><option value="procurement">For procurement</option>
                </select>
                {tabbed ? (
                  <select className="ed-input small" value={f.tab || ''} disabled={locked} aria-label="Shows on" onChange={(e) => act('PUT', `/files/${f.id}`, { tab: e.target.value })}>
                    <option value="">Every tab</option>
                    {room.pages.onboarding ? <option value="onboarding">Onboarding only</option> : null}
                    {room.pages.support ? <option value="support">Support only</option> : null}
                  </select>
                ) : null}
                <span className="ed-muted">{kb(f.size)}</span>
                <button type="button" className="ed-link" aria-label="Move up" disabled={locked || i === 0} onClick={() => act('PUT', `/files/${f.id}`, { position: room.files.indexOf(pdfs[i - 1]) })}>↑</button>
                <button type="button" className="ed-link" aria-label="Move down" disabled={locked || i === pdfs.length - 1} onClick={() => act('PUT', `/files/${f.id}`, { position: room.files.indexOf(pdfs[i + 1]) })}>↓</button>
                <button type="button" className="ed-link danger" disabled={locked} onClick={() => { if (confirm(`Remove ${f.title} from the room?`)) act('DELETE', `/files/${f.id}`); }}>Remove</button>
              </span>
            </li>
          ))}
        </ul>
      ) : <p className="ed-muted">No PDFs yet.</p>}
      {!locked ? (
        <label className="ed-btn ed-pick">
          <input type="file" multiple accept="application/pdf,.pdf" disabled={busy} onChange={chosen} hidden />
          {busy ? 'Uploading…' : 'Choose PDFs'}
        </label>
      ) : null}
    </FieldLabel>
  );
}

// The room's one link, and how to replace it.
function RoomLink() {
  const { room, act, notice } = useRoom();
  const [copied, setCopied] = useState(false);
  function copy() { navigator.clipboard.writeText(room.link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }
  return (
    <div className="ed-linkbox">
      <label className="ed-field">The room link
        <input className="ed-input" readOnly value={room.link} onFocus={(e) => e.target.select()} />
      </label>
      <span className="ed-row">
        <button type="button" className="ed-btn" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
        {room.status !== 'archived' ? <button type="button" className="ed-link danger" onClick={async () => { if (confirm('Reset the room link? The old link stops working. People who already opened the room in a browser stay in, but need the new link to come back; send it to them.')) { if (await act('POST', '/link/reset', {})) notice('Reset. Send the new link to the room\'s people.'); } }}>Reset room link</button> : null}
      </span>
      <p className="ed-muted">{room.status === 'live' ? 'Send this one link to everyone.' : 'It works once you publish.'} People open it and enter their work email: someone on this list gets in; anyone else asks you first. A second browser for the same person, and Accept and sign, need a code we email them.</p>
    </div>
  );
}

const ago = (iso) => (iso ? when(iso) : '');

function PeoplePanel() {
  const { room, act, notice } = useRoom();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [copied, setCopied] = useState('');
  const [open, setOpen] = useState('');
  const people = room.people.filter((p) => !p.revoked);
  async function add(e) {
    e.preventDefault();
    if (!name.trim() || !email.trim()) return;
    const d = await act('POST', '/people', { name, email });
    if (d) { setName(''); setEmail(''); notice(d.live ? 'Added. Send them the room link, or use Send proposal.' : 'Added. The room link works once you publish.'); }
  }
  function copy(p) {
    navigator.clipboard.writeText(room.link).then(() => { setCopied(p.id); setTimeout(() => setCopied(''), 1500); });
  }
  return (
    <Panel title={`People from ${room.company}`}>
      <RoomLink />
      <p className="ed-muted">Customers can invite colleagues from the room: someone at their own company's email domain is added straight away, anyone else waits here for your OK.</p>
      {(room.invites || []).length ? (
        <>
          <h3>Waiting for your OK</h3>
          <ul className="ed-list">
            {room.invites.map((i) => (
              <li key={i.id} className="ed-li">
                <strong>{i.kind === 'request' ? i.email : i.name}</strong>
                <span className="ed-muted">{i.kind === 'request' ? `opened the room link and isn't on this list, ${when(i.at)}` : `${i.email} · invited by ${i.by}, ${when(i.at)}`}</span>
                <span className="ed-row">
                  <button type="button" className="ed-btn primary" onClick={async () => { if (await act('POST', `/invites/${i.id}`, { approve: true })) notice(`${i.kind === 'request' ? i.email : i.name} is added and gets the room link by email.`); }}>Approve</button>
                  <button type="button" className="ed-link" onClick={async () => { if (await act('POST', `/invites/${i.id}`, { approve: false })) notice('Declined.'); }}>Decline</button>
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {people.length ? (
        <ul className="ed-list">
          {people.map((p) => (
            <li key={p.id} className="ed-li">
              <strong>{p.name}</strong>
              <span className="ed-muted">{p.email ? `${p.email} · ` : 'no email · '}{p.invited_by ? `invited by ${p.invited_by} · ` : ''}{p.last_seen_at ? `last opened ${when(p.last_seen_at)}` : 'not opened yet'}</span>
              {(p.browsers || []).length ? (
                <button type="button" className="ed-link" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? '' : p.id)}>{p.browsers.length} browser{p.browsers.length === 1 ? '' : 's'}</button>
              ) : null}
              {open === p.id ? (
                <ul className="ed-sublist">{p.browsers.map((b, i) => (
                  <li key={i}>{b.browser || 'A browser'}{b.place ? ` · ${b.place}` : ''}{b.ip ? ` · ${b.ip}` : ''} · {b.visits || 0} visit{b.visits === 1 ? '' : 's'}, last {ago(b.last)}{b.checked ? ' · code checked' : ''}</li>
                ))}</ul>
              ) : null}
              <span className="ed-row">
                <button type="button" className="ed-btn" onClick={() => copy(p)}>{copied === p.id ? 'Copied' : 'Copy link'}</button>
                <button type="button" className="ed-link" onClick={() => { if (confirm(`Remove ${p.name}? Their browsers can't open the room any more.`)) act('DELETE', `/people/${p.id}`); }}>Remove</button>
              </span>
            </li>
          ))}
        </ul>
      ) : <p className="ed-muted">Nobody yet.</p>}
      {room.status !== 'archived' ? <DealPeople /> : null}
      {room.status !== 'archived' ? (
        <form className="ed-form" onSubmit={add}>
          <input className="ed-input" placeholder="Name" aria-label="Name" maxLength={100} required value={name} onChange={(e) => setName(e.target.value)} />
          <input className="ed-input" type="email" required placeholder="Work email (they enter it to get in)" aria-label="Work email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="ed-btn">Add</button>
        </form>
      ) : null}
    </Panel>
  );
}

// Reading time on the page itself: a coloured outline and a label on each
// block, from the share of time people spent on it.
function useHeatMap(on, sections) {
  useEffect(() => {
    const frame = document.querySelector('iframe');
    const doc = frame && frame.contentDocument;
    if (!doc) return undefined;
    let style = doc.getElementById('ed-heat');
    if (!on) { if (style) style.remove(); return undefined; }
    const total = sections.reduce((t, x) => t + x.ms, 0) || 1;
    const max = sections.reduce((m, x) => Math.max(m, x.ms), 1);
    const css = sections.map((x) => {
      const share = Math.round((100 * x.ms) / total);
      const heat = x.ms / max;
      const color = `hsl(${Math.round(210 - 210 * heat)} 85% 50%)`;
      const id = String(x.section).replace(/["\\]/g, '');
      return `[data-b="${id}"]{outline:3px solid ${color};outline-offset:-3px;position:relative}[data-b="${id}"]::before{content:"${share}% of reading · ${mins(x.ms)}";position:absolute;top:10px;right:10px;z-index:30;padding:4px 10px;border-radius:999px;background:${color};color:#fff;font:600 12px/1.4 system-ui,sans-serif;pointer-events:none}`;
    }).join('\n');
    if (!style) { style = doc.createElement('style'); style.id = 'ed-heat'; doc.head.appendChild(style); }
    style.textContent = css;
    return () => { const s = doc.getElementById('ed-heat'); if (s) s.remove(); };
  }, [on, sections]);
}

function ActivityPanel() {
  const { room } = useRoom();
  const [a, setA] = useState(null);
  const [err, setErr] = useState('');
  const [heat, setHeat] = useState(false);
  const [open, setOpen] = useState('');
  const [who, setWho] = useState('');
  const [map, setMap] = useState(false);
  useEffect(() => { api('GET', `/rooms/${room.id}/activity`).then((d) => setA(d.activity)).catch((x) => setErr(x.message)); }, [room.id]);
  const readers = a ? a.people.filter((p) => p.sections && p.sections.length) : [];
  const person = readers.find((p) => p.email + p.name === who);
  const sections = useMemo(() => (!a ? [] : person ? person.sections : a.sections), [a, person]);
  useHeatMap(heat, sections);
  if (err) return <Panel title="Activity"><p className="ed-error">{err}</p></Panel>;
  if (!a) return <Panel title="Activity"><p className="ed-muted">Loading…</p></Panel>;
  const max = sections.reduce((m, s) => Math.max(m, s.ms), 1);
  return (
    <Panel title="Activity">
      {room.version ? <button type="button" className="ed-btn primary" onClick={() => setMap(true)}>Open the heat map</button> : <p className="ed-muted">The heat map shows once the room is published.</p>}
      {map && room.version ? <HeatMap roomId={room.id} title={room.title} company={room.company} api={api} onClose={() => setMap(false)} /> : null}
      {a.sections.length ? <label className="ed-check"><input type="checkbox" checked={heat} onChange={(e) => setHeat(e.target.checked)} /> Show reading time on the page</label> : null}
      {readers.length > 1 ? (
        <label className="ed-field">Whose reading
          <select className="ed-input" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {readers.map((p) => <option key={p.email + p.name} value={p.email + p.name}>{p.name}</option>)}
          </select>
        </label>
      ) : null}
      <h3>People</h3>
      {a.people.length ? <ul className="ed-list">{a.people.map((p, i) => (
        <li key={i} className="ed-li">
          <button type="button" className="ed-row-btn" onClick={() => setOpen(open === p.name ? '' : p.name)} aria-expanded={open === p.name}><strong>{p.name}</strong><span className="ed-muted">{p.removed ? 'removed · ' : ''}{p.visits ? `${p.visits} visit${p.visits === 1 ? '' : 's'} · ${mins(p.ms)} in all${p.device ? ` · ${p.device}` : ''} · last ${when(p.last_visit)}` : 'not opened yet'}</span></button>
          {open === p.name && p.sections && p.sections.length ? <span className="ed-muted">Read most: {p.sections.slice(0, 6).map((x) => `${x.label} (${mins(x.ms)})`).join(', ')}</span> : null}
        </li>
      ))}</ul> : <p className="ed-muted">Nobody on People yet.</p>}
      <h3>Time on each block{person ? `: ${person.name}` : ''}</h3>
      {sections.length ? <div className="ed-bars">{sections.map((s) => (
        <div key={s.section} className="ed-barrow"><span>{s.label}</span><span className="ed-bar"><span style={{ width: `${Math.max(4, Math.round(100 * s.ms / max))}%` }} /></span><span>{mins(s.ms)}</span></div>
      ))}</div> : <p className="ed-muted">Nothing read yet.</p>}
      <h3>Recent visits</h3>
      {(a.visits || []).length ? <ul className="ed-list">{a.visits.slice(0, 20).map((x, i) => (
        <li key={i} className="ed-li"><strong>{x.name}</strong><span className="ed-muted">{when(x.at)} · {x.browser || 'A browser'}{x.place ? ` · ${x.place}` : ''}{x.ip ? ` · ${x.ip}` : ''}</span></li>
      ))}</ul> : <p className="ed-muted">None yet.</p>}
      <h3>Proposal emails</h3>
      {(a.proposals || []).length ? <ul className="ed-list">{a.proposals.map((x, i) => (
        <li key={i} className="ed-li"><strong>{x.subject}</strong><span className="ed-muted">{when(x.at)} · {x.via === 'email app' ? 'opened in the email app' : 'sent from Deal rooms'} by {x.by} to {x.to.join(', ')}</span></li>
      ))}</ul> : <p className="ed-muted">None sent yet.</p>}
      <h3>Files opened</h3>
      {a.files.length ? <ul className="ed-list">{a.files.map((f, i) => <li key={i} className="ed-li"><span>{f.file}</span><span className="ed-muted">{f.opens}×</span></li>)}</ul> : <p className="ed-muted">None yet.</p>}
      {a.pages && a.pages.length ? (
        <>
          <h3>Time on each PDF page</h3>
          {a.pages.map((f, i) => {
            const top = f.pages.reduce((m, x) => Math.max(m, x.ms), 1);
            return (
              <div key={i} className="ed-bars"><strong className="ed-sub">{f.file}</strong>{f.pages.map((x) => (
                <div key={x.page} className="ed-barrow"><span>Page {x.page}</span><span className="ed-bar"><span style={{ width: `${Math.max(4, Math.round(100 * x.ms / top))}%` }} /></span><span>{mins(x.ms)}</span></div>
              ))}</div>
            );
          })}
        </>
      ) : null}
    </Panel>
  );
}

function Versions() {
  const { room } = useRoom();
  const [list, setList] = useState(null);
  useEffect(() => { api('GET', `/rooms/${room.id}/versions`).then((d) => setList(d.versions)).catch(() => setList([])); }, [room.id, room.version]);
  return (
    <>
      <h3>Versions</h3>
      <p className="ed-muted">Each time you publish, people see the new version. Earlier ones are kept.</p>
      {!list ? <p className="ed-muted">Loading…</p> : list.length ? <ul className="ed-list">{list.map((v) => (
        <li key={v.version} className="ed-li"><strong>Version {v.version}</strong><span className="ed-muted">{when(v.at)} · {v.by}{v.note ? ` · ${v.note}` : ''}</span></li>
      ))}</ul> : <p className="ed-muted">Not published yet.</p>}
    </>
  );
}

// The CRM deal this room belongs to: search and link, or the linked deal.
function useCrm() {
  const [crm, setCrm] = useState(null);
  useEffect(() => { api('GET', '/crm').then(setCrm).catch(() => setCrm({ enabled: false })); }, []);
  return crm;
}

function DealSearch({ onPick, busy, label = 'Link' }) {
  const [q, setQ] = useState('');
  const [deals, setDeals] = useState(null);
  useEffect(() => {
    const t = setTimeout(() => { api('GET', `/crm/deals?q=${encodeURIComponent(q)}`).then((d) => setDeals(d.deals)).catch(() => setDeals([])); }, 250);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <div className="ed-deals">
      <input className="ed-input" placeholder="Search deals by name" aria-label="Search CRM deals" value={q} onChange={(e) => setQ(e.target.value)} />
      {!deals ? <p className="ed-muted">Loading deals…</p> : deals.length ? (
        <ul className="ed-list">{deals.map((d) => (
          <li key={d.id} className="ed-li">
            <strong>{d.name}</strong>
            <span className="ed-muted">{[d.company && d.company.name, words(d.stage), d.contact && d.contact.name].filter(Boolean).join(' · ')}</span>
            <span className="ed-row"><button type="button" className="ed-btn" disabled={busy} onClick={() => onPick(d)}>{label}</button></span>
          </li>
        ))}</ul>
      ) : <p className="ed-muted">No deals match.</p>}
    </div>
  );
}
const words = (v) => (v ? String(v).charAt(0) + String(v).slice(1).toLowerCase().replace(/_/g, ' ') : '');

function DealLink() {
  const { room, act, notice } = useRoom();
  const crm = useCrm();
  const [busy, setBusy] = useState(false);
  if (!crm || !crm.enabled) return null;
  async function link(d) {
    setBusy(true);
    const out = await act('POST', '/crm', { opportunity_id: d.id, people: true });
    setBusy(false);
    if (out) notice(out.added && out.added.length ? `Linked. Added ${out.added.length} ${out.added.length === 1 ? 'person' : 'people'} from the deal.` : 'Linked to the deal.');
  }
  return (
    <>
      <h3>CRM deal</h3>
      {room.crm ? (
        <div className="ed-deal">
          <a href={room.crm.url} target="_blank" rel="noopener"><strong>{room.crm.name || 'The deal'}</strong></a>
          <span className="ed-muted">{words(room.crm.stage)}. {room.phase === 'onboarding' ? 'Opens and chat show on its timeline.' : 'Publishing moves it to the proposal stage; opens, signing and chat show on its timeline.'}</span>
          {room.status !== 'archived' ? <button type="button" className="ed-link" onClick={() => { if (confirm('Unlink this room from the deal? Nothing is deleted in the CRM.')) act('DELETE', '/crm'); }}>Unlink</button> : null}
        </div>
      ) : room.status !== 'archived' ? (
        <>
          <p className="ed-muted">Link the deal to keep the room on its timeline: the deal gets a link to this room, and the deal's people can be added here.</p>
          <DealSearch onPick={link} busy={busy} />
        </>
      ) : <p className="ed-muted">Not linked to a deal.</p>}
    </>
  );
}

// The linked deal's people who don't have a link yet.
function DealPeople() {
  const { room, act, notice } = useRoom();
  const [list, setList] = useState(null);
  const load = useCallback(() => { api('GET', `/rooms/${room.id}/crm/people`).then((d) => setList(d.people)).catch(() => setList([])); }, [room.id]);
  useEffect(() => { if (room.crm) load(); }, [room.crm, room.people.length, load]);
  if (!room.crm || !list) return null;
  const left = list.filter((p) => !p.added);
  if (!left.length) return null;
  async function add(emails) {
    const d = await act('POST', '/crm/people', { emails });
    if (d) { notice(`Added ${d.added.length}.`); load(); }
  }
  return (
    <>
      <h3>From the deal</h3>
      <ul className="ed-list">{left.map((p) => (
        <li key={p.email} className="ed-li"><strong>{p.name}</strong><span className="ed-muted">{p.email}{p.contact ? ' · point of contact' : ''}</span>
          <span className="ed-row"><button type="button" className="ed-btn" onClick={() => add([p.email])}>Add</button></span></li>
      ))}</ul>
      {left.length > 1 ? <button type="button" className="ed-link" onClick={() => add(left.map((p) => p.email))}>Add all {left.length}</button> : null}
    </>
  );
}

// Accept and sign: where the customer's acceptance stands.
function DealStatus() {
  const { room, act } = useRoom();
  const d = room.deal;
  if (!room.accept_available && !d) return null;
  const money = (n, c) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}${c ? ` ${c}` : ''}`;
  return (
    <>
      <h3>Accept and sign</h3>
      {!d ? <p className="ed-muted">Add a Price options block: customers choose, accept and sign from the room. The quote goes to Invoices and the agreement to Sign.</p> : (
        <div className="ed-deal">
          <strong>{{ signing: 'Waiting for the signature', signed: 'Signed', declined: 'Declined' }[d.status] || d.status}</strong>
          <span className="ed-muted">{d.by}{d.title ? `, ${d.title}` : ''} · {d.option_name}{d.addon_names && d.addon_names.length ? ` + ${d.addon_names.join(', ')}` : ''} · {money(d.grand || d.total, d.currency)}{d.grand ? ' including tax' : ''}</span>
          <span className="ed-muted">{d.status === 'signed' ? `Signed ${when(d.signed_at)}` : `Started ${when(d.started_at)}`}{d.quote ? ` · Quote ${d.quote.number}` : ''}</span>
          <span className="ed-row">
            {d.quote_url ? <a className="ed-btn" href={d.quote_url} target="_blank" rel="noopener">Quote in Invoices</a> : null}
            {d.status === 'signed' ? <a className="ed-btn" href={`/api/rooms/${room.id}/deal/signed.pdf`}>Signed copy</a> : null}
            {d.status === 'signing' ? <button type="button" className="ed-btn" onClick={() => act('POST', '/deal/check')}>Check now</button> : null}
            {d.status !== 'signed' ? <button type="button" className="ed-link" onClick={() => { if (confirm('Clear this acceptance? The customer can accept again. The quote and agreement stay in Invoices and Sign.')) act('POST', '/deal/reset'); }}>Clear</button> : null}
          </span>
        </div>
      )}
    </>
  );
}

// Payment: customers pay from the room once they sign. The customer's client
// in Invoices and its tax (saved on the client), then the invoice and where
// its payment stands.
const PAY_LABEL = { awaiting: 'Awaiting payment', processing: 'Processing (bank payment on its way)', partial: 'Partly paid', paid: 'Paid', failed: 'Payment failed', cancelled: 'Cancelled in Invoices' };
function PaymentSetting() {
  const { room, act } = useRoom();
  const p = room.payment;
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState(null);
  const clientId = p && p.client ? p.client.id : '';
  useEffect(() => { if (p && p.on && clientId) act('GET', '/payment'); }, [clientId]); // eslint-disable-line react-hooks/exhaustive-deps
  const searching = p && p.on && (!clientId || picking);
  useEffect(() => {
    if (!searching) return undefined;
    const t = setTimeout(() => { api('GET', `/rooms/${room.id}/payment/clients?q=${encodeURIComponent(q || room.company || '')}`).then((x) => setHits(x.clients)).catch(() => setHits([])); }, 250);
    return () => clearTimeout(t);
  }, [q, searching, room.id, room.company]);
  if (!p) return null;
  const off = room.status === 'archived' || p.locked;
  const money = (n) => `${Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}${p.currency ? ` ${p.currency}` : ''}`;
  const taxText = (list) => (list.length ? list.map((t) => `${t.name} ${t.rate}%`).join(' + ') : 'No tax');
  async function pick(body) { if (await act('PUT', '/payment', body)) { setPicking(false); setQ(''); } }
  const pay = p.pay || { state: 'awaiting', settled: 0, owing: p.invoice ? p.invoice.amount : 0 };
  return (
    <>
      <h3>Payment</h3>
      <label className="ed-check"><input type="checkbox" checked={p.on} disabled={off} onChange={(e) => act('PUT', '/payment', { on: e.target.checked })} /> Customers pay from the room once they sign</label>
      {p.on ? <p className="ed-muted">Signing makes the invoice in Invoices from the quote, and the room gets a Payment tab with Pay now. The room's prices show the customer's tax.</p> : null}
      {p.on && p.locked && !p.invoice ? <p className="ed-muted">{room.deal && room.deal.status === 'signed' ? 'Signed: the customer and tax stay as they were accepted.' : 'Someone is accepting: the customer and tax stay as they are until it\'s signed or cleared.'}</p> : null}
      {p.on && clientId && !picking ? (
        <p className="ed-muted">Customer in Invoices: <a href={p.client.url} target="_blank" rel="noopener">{p.client.name}</a>{off ? null : <> · <button type="button" className="ed-link" onClick={() => setPicking(true)}>Change</button></>}</p>
      ) : null}
      {searching && !off ? (
        <div className="ed-form">
          <input className="ed-input" placeholder="Search customers in Invoices" aria-label="Search customers in Invoices" value={q} onChange={(e) => setQ(e.target.value)} />
          {hits === null ? <p className="ed-muted">Looking in Invoices…</p> : (
            <ul className="ed-list">
              {hits.map((c) => (
                <li key={c.id} className="ed-li">
                  <button type="button" className="ed-link" onClick={() => pick({ client_id: c.id })}>{c.name}</button>
                  <span className="ed-muted">{c.tax_set ? `Tax: ${taxText(c.taxes)} (${c.group.name})` : 'No tax group yet'}</span>
                </li>
              ))}
              {!hits.length ? <li className="ed-li ed-muted">No customer by that name in Invoices.</li> : null}
            </ul>
          )}
          <span className="ed-row">
            <button type="button" className="ed-btn" onClick={() => pick({ create: true })}>Add {room.company || 'the customer'} to Invoices{p.currency ? ` (${p.currency})` : ''}</button>
            {clientId ? <button type="button" className="ed-link" onClick={() => setPicking(false)}>Cancel</button> : null}
          </span>
        </div>
      ) : null}
      {p.on && clientId && !picking ? (
        <p className="ed-muted">
          {p.tax_set
            ? <>Tax: {taxText(p.taxes)}, from the customer's group {p.group && p.group.url ? <a href={p.group.url} target="_blank" rel="noopener">{p.group.name}</a> : (p.group && p.group.name)} in Invoices. It's added to every line of the quote and invoice.</>
            : <><strong>No tax group.</strong> In Invoices, put <a href={p.client.url} target="_blank" rel="noopener">{p.client.name}</a> in a group with its Default Tax Rate set (on with no rate for no tax).</>}
          {off ? null : <> <button type="button" className="ed-link" onClick={() => act('GET', '/payment')}>Check again</button></>}
        </p>
      ) : null}
      {p.waiting ? <p className="ed-muted">Making the invoice in Invoices{p.error ? ` (it failed ${p.error.tries} time${p.error.tries === 1 ? '' : 's'}; still trying)` : ''}. <button type="button" className="ed-link" onClick={() => act('POST', '/payment/check')}>Try now</button></p> : null}
      {p.invoice ? (
        <div className="ed-deal">
          <strong>{PAY_LABEL[pay.state] || pay.state}</strong>
          <span className="ed-muted">Invoice {p.invoice.number} · {money(p.invoice.amount)}{p.invoice.due_date ? ` · due ${p.invoice.due_date}` : ''}</span>
          {pay.settled > 0 && pay.state !== 'paid' ? <span className="ed-muted">{money(pay.settled)} paid, {money(pay.owing)} owing</span> : null}
          {pay.checked_at ? <span className="ed-muted">Checked {when(pay.checked_at)}</span> : null}
          <span className="ed-row">
            {p.invoice.url ? <a className="ed-btn" href={p.invoice.url} target="_blank" rel="noopener">Invoice in Invoices</a> : null}
            <a className="ed-btn" href={p.invoice.pdf}>PDF</a>
            <button type="button" className="ed-btn" onClick={() => act('POST', '/payment/check')}>Check now</button>
          </span>
          <a className="ed-link" href={`/manage/rooms/${room.id}/preview?tab=payment`} target="_blank" rel="noopener">The Payment tab as the customer sees it</a>
          <span className="ed-muted">A cheque or bank transfer: in Invoices, open this invoice and use Enter Payment (type Check or Bank Transfer). The room shows it within a minute.</span>
        </div>
      ) : null}
    </>
  );
}

// The joint plan's steps: tick them for the team (live without publishing),
// and see who ticked each one.
function PlanTicks() {
  const { room, act } = useRoom();
  const steps = room.plan_steps || [];
  if (!steps.length) return null;
  const done = (room.plan_state && room.plan_state.done) || {};
  return (
    <>
      <h3>Joint plan</h3>
      <p className="ed-muted">Ticks show on the room straight away, with who ticked them.</p>
      <ul className="ed-list">{steps.map((x) => {
        const mark = done[x.key];
        return (
          <li key={x.key} className="ed-li">
            <label className="ed-check"><input type="checkbox" checked={!!mark || x.done} disabled={x.done || room.status === 'archived'} onChange={(e) => act('PUT', '/plan', { step: x.key, done: e.target.checked })} /> <span>{x.title}</span></label>
            <span className="ed-muted">{mark ? `Done by ${mark.by} · ${when(mark.at)}` : x.done ? 'Marked done on the page' : x.added_by ? `Added by ${x.added_by}` : 'Open'}</span>
          </li>
        );
      })}</ul>
    </>
  );
}

// The room's chat box, on or off, and its Chat channels.
function ChatSetting() {
  const { room, act, notice } = useRoom();
  if (!room.chat || !room.chat.available) return null;
  return (
    <>
      <h3>Chat</h3>
      <label className="ed-check"><input type="checkbox" checked={room.chat.on} disabled={room.status === 'archived'} onChange={async (e) => { if (await act('PUT', '/settings', { chat_on: e.target.checked })) notice(e.target.checked ? 'Chat is on: customers see a chat box.' : 'Chat is off for this room.'); }} /> Customers can message the team from the room</label>
      {room.chat.on && room.chat.channel_url ? <p className="ed-muted">Replies go in <a href={room.chat.channel_url} target="_blank" rel="noopener">the room's channel</a>; talk among yourselves in <a href={room.chat.team_channel_url} target="_blank" rel="noopener">its team channel</a>.</p> : null}
    </>
  );
}

// Who leads a room's onboarding: from the workspace's onboarding team.
function OnboardingLead() {
  const { room, act, notice, tab, switchTab } = useRoom();
  const [team, setTeam] = useState(null);
  useEffect(() => { api('GET', '/teams').then((x) => setTeam(x.teams)).catch(() => setTeam({ onboarding: [], support: [] })); }, []);
  const lead = room.onboarding_lead || room.owner;
  const options = [...new Set([lead.email, room.owner.email, ...((team && team.onboarding) || [])])];
  return (
    <label className="ed-field">Onboarding lead
      <select className="ed-input" value={lead.email} disabled={room.status === 'archived'} onChange={async (e) => { const to = e.target.value; await switchTab(tab); if (await act('PUT', '/settings', { onboarding_lead: to })) { await switchTab(tab); notice('Changed. They\'re in the room\'s Chat channels, get its alerts, and are the Onboarding tab\'s contact from the next publish.'); } }}>
        {options.map((e) => <option key={e} value={e}>{e === room.owner.email ? `${e} (seller)` : e}</option>)}
      </select>
      <span className="ed-muted">Gets the room's alerts, and stands in order with the onboarding team when they're not working.</span>
    </label>
  );
}

// After a win: the Onboarding and Support tabs, each switched on or off for
// this room. On a room that has its tabs, a switch shows or hides its tab
// (adding it when it isn't there yet).
function OnboardingSetting() {
  const { room, act, notice, switchTab } = useRoom();
  const has = room.pages || {};
  const tabsRoom = room.phase === 'onboarding';
  const hidden = room.tabs_hidden || [];
  const on = { onboarding: tabsRoom ? !!has.onboarding && !hidden.includes('onboarding') : room.onboarding_on, support: tabsRoom ? !!has.support && !hidden.includes('support') : room.support_on };
  const name = (k) => (k === 'onboarding' ? 'Onboarding' : 'Support');
  async function flip(k, value) {
    const d = await act('PUT', '/settings', { [k === 'onboarding' ? 'onboarding_on' : 'support_on']: value }, { ask: true });
    if (!d) return;
    const r = d.room || room;
    if (r.phase === 'onboarding') {
      const added = value && !has[k] && (r.pages || {})[k];
      notice(added ? `The room now has a ${name(k)} tab to fill in and publish.` : value ? `Customers see the ${name(k)} tab again.` : `The ${name(k)} tab is hidden from customers. Its content is kept.`);
      if (added) switchTab(k);
    } else if (r.status === 'archived' && r.outcome === 'won') notice('The room is closed: the deal was won and it has neither tab.');
    else notice(value ? `When the deal is won, this room gets a ${name(k)} tab.` : `When the deal is won, this room gets no ${name(k)} tab.${has[k] ? ' Its content is kept.' : ''}`);
  }
  const both = !on.onboarding && !on.support;
  return (
    <>
      <h3>{tabsRoom ? 'Customer tabs' : 'After the deal is won'}</h3>
      {tabsRoom ? <p className="ed-muted">The deal is won: switch tabs at the top. The proposal stays as it was signed.</p> : null}
      {tabsRoom && has.onboarding ? <OnboardingLead /> : null}
      {tabsRoom ? ((room.not_ready || []).length ? (
        <div className="ed-notready-box"><p><strong>Not ready to share yet:</strong></p><NotReady items={room.not_ready} /></div>
      ) : <p className="ed-muted">✓ Ready to share: no template text or gaps left on the tabs customers see.</p>) : null}
      {[['onboarding', 'Onboarding tab: the plan, files and who does what'], ['support', 'Support tab: how to get help, and Ask support']].map(([k, label]) => (
        <label key={k} className="ed-check"><input type="checkbox" checked={on[k]} disabled={room.status === 'archived' && !(room.outcome === 'won' && !tabsRoom)} onChange={(e) => flip(k, e.target.checked)} /> {label}</label>
      ))}
      <p className="ed-muted">{tabsRoom
        ? `Changes show to customers at once. A hidden tab keeps its content, and you can still edit it.${both ? ' With both off, customers see only the signed proposal.' : ''}`
        : both ? 'With both off, a won room closes: the customer can still read it, get the signed copy and message the team.' : 'The first time the Onboarding tab is published, the customer gets an email with its welcome message.'}</p>
      {room.won && room.status !== 'archived' && !tabsRoom ? (
        <p><button type="button" className="ed-btn primary" onClick={async () => { const d = await act('POST', '/onboarding', {}); if (d) { const r = d.room || room; notice('The tabs are added. Check them, then publish.'); switchTab((r.pages || {}).onboarding ? 'onboarding' : 'support'); } }}>{room.onboarding_on ? 'Start onboarding' : 'Add the tabs'}</button> <span className="ed-muted">The deal is won: add the tabs now.</span></p>
      ) : null}
    </>
  );
}

function RoomPanel() {
  const { room, act, notice } = useRoom();
  const [title, setTitle] = useState(room.title);
  const [company, setCompany] = useState(room.company);
  async function save(e) {
    e.preventDefault();
    if (await act('PUT', '', { title, company })) notice('Saved.');
  }
  return (
    <Panel title="Room">
      <form className="ed-form" onSubmit={save}>
        <label className="ed-field">Room title (for you)<input className="ed-input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} disabled={room.status === 'archived'} /></label>
        <label className="ed-field">Customer company<input className="ed-input" maxLength={120} value={company} onChange={(e) => setCompany(e.target.value)} disabled={room.status === 'archived'} /></label>
        {room.status !== 'archived' ? <button className="ed-btn">Save</button> : null}
      </form>
      <p className="ed-muted">Owner: {room.owner.name} ({room.owner.email}). <a href="/manage#defaults">Your defaults</a> set what new rooms start with.</p>
      <ChatSetting />
      <DealLink />
      <DealStatus />
      <PaymentSetting />
      <OnboardingSetting />
      <PlanTicks />
      <Versions />
      {room.status === 'archived' ? <p className="ed-muted">Closed: the room link shows a closed page where the customer can still send a message. <button type="button" className="ed-link" onClick={() => { if (confirm('Reopen this room? The room link works again and its Chat channels come back.')) act('POST', '/reopen'); }}>Reopen this room</button></p> : (
        <p><button type="button" className="ed-link danger" onClick={() => { if (confirm('Close this room? The room link shows a closed page instead, where the customer can still send a message. The room and its activity are kept.')) act('POST', '/archive'); }}>Close this room</button></p>
      )}
    </Panel>
  );
}

const icon = (d) => <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" d={d} /></svg>;
const plugins = [
  headingAnalyzer,
  { name: 'ai', label: 'AI', icon: icon('M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z'), render: AiPanel },
  { name: 'library', label: 'Library', icon: icon('M4 19V5a1 1 0 0 1 1-1h3v16H5a1 1 0 0 1-1-1zM8 4h4v16H8zM13.5 5.2l3.4-.9 3.6 13.5-3.4.9z'), render: LibraryPanel },
  { name: 'templates', label: 'Templates', icon: icon('M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z'), render: TemplatesPanel },
  { name: 'people', label: 'People', icon: icon('M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6M22 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8'), render: PeoplePanel },
  { name: 'activity', label: 'Activity', icon: icon('M3 12h4l3-8 4 16 3-8h4'), render: ActivityPanel },
  { name: 'room', label: 'Room', icon: icon('M4 21V4a1 1 0 0 1 1-1h10l5 5v13M9 21v-6h6v6'), render: RoomPanel },
];

// Puck's own side panels.
const BUILT_IN_PANELS = ['blocks', 'outline', 'fields'];

// A tab layout: no people, activity, room settings or sales templates.
const LAYOUT_PLUGINS = plugins.filter((p) => !['people', 'activity', 'room', 'templates'].includes(p.name));
const templateName = (n) => (/\btemplate$/i.test(String(n).trim()) ? n : `${n} template`);
const layoutNote = (r) => `${r.layout_for ? `Rooms made from the ${templateName(r.layout_name)}` : 'Rooms made from a template without its own layout'} start their Onboarding and Support tabs from this layout. Each room gets its own copy: changes here reach tabs drafted from now on, and a room's changes stay in that room. Write {company} where the customer's name goes; the tab's contact is the onboarding lead or support person. PDFs added on a tab here come with it.`;

// A short hash of each HTML block's saved code, so its preview reloads after
// the code is saved.
function codeKeysOf(page) {
  const out = {};
  const hash = (t) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36); };
  const walk = (list) => (list || []).forEach((b) => {
    if (b.type === 'html') out[b.props.id] = hash(`${b.props.code || ''}\u0000${b.props.css || ''}\u0000${b.props.js || ''}`);
    for (const k of SLOTS[b.type] || []) walk(b.props[k]);
  });
  walk(page.content);
  return out;
}

// Kept the same across renders, so Puck doesn't remount the header.
const OVERRIDES = { headerActions: HeaderActions, iframe: FrameStyles };
// While editing: an Add button on each block in the drawer, Move up and
// Move down on the selected block.
const EDIT_OVERRIDES = { ...OVERRIDES, drawerItem: DrawerItem, componentItem: DrawerItem, actionBar: BlockActionBar, fields: FieldsWithMove };
const READ_ONLY = { drag: false, edit: false, insert: false, delete: false, duplicate: false };

// --- the editor ------------------------------------------------------------------------

// The page a tab edits: the proposal (the room's own page), or an
// onboarding room's onboarding or support page, with the room's design.
const EMPTY_PAGE = { root: { props: {} }, content: [] };
const pageOf = (room, tab) => {
  if (tab === 'proposal') return room.page || EMPTY_PAGE;
  const pg = (room.pages || {})[tab] || EMPTY_PAGE;
  const design = ((room.page || EMPTY_PAGE).root || {}).props || {};
  const props = { ...((pg.root || {}).props || {}) };
  for (const k of DESIGN) { if (design[k] === undefined) delete props[k]; else props[k] = design[k]; }
  return { ...pg, root: { props } };
};
const TAB_NAMES = [['onboarding', 'Onboarding'], ['support', 'Support'], ['proposal', 'Proposal']];

// Sets one value in the page address, keeping the others.
function setAddress(key, value) {
  const q = new URLSearchParams(location.search);
  if (value) q.set(key, value); else q.delete(key);
  history.replaceState(null, '', `${location.pathname}?${q}${location.hash}`);
}

// Keeps the open side panel in the address (?panel=activity).
function usePanelInAddress() {
  const current = usePuck((s) => s.appState.ui.plugin && s.appState.ui.plugin.current);
  useEffect(() => { if (current) setAddress('panel', current === 'blocks' ? '' : current); }, [current]);
}

// One editor per tab: switching tabs saves, then opens that tab's page. The
// tab and side panel are in the address (?tab=support&panel=activity), so a
// reload opens them again.
function TabbedEditor({ first }) {
  const has = (r, t) => (t === 'proposal' ? r.kind !== 'layout' : !!(r.pages || {})[t]);
  const asked = new URLSearchParams(location.search).get('tab');
  const [state, setState] = useState({ room: first, tab: asked && has(first, asked) ? asked : first.phase !== 'onboarding' ? 'proposal' : (first.pages || {}).onboarding ? 'onboarding' : (first.pages || {}).support ? 'support' : 'proposal' });
  const go = useCallback((room, tab) => {
    setAddress('tab', tab);
    setState({ room, tab });
  }, []);
  return <Editor key={state.tab} first={state.room} tab={state.tab} onTab={go} />;
}

function Editor({ first, tab = 'proposal', onTab = () => {} }) {
  const [room, setRoom] = useState(first);
  const [saved, setSaved] = useState({ saving: false, at: null, error: '' });
  const [msg, setMsg] = useState('');
  const start = useMemo(() => withDefaults(pageOf(first, tab)), [first, tab]);
  const [codeKeys, setCodeKeys] = useState(() => codeKeysOf(pageOf(first, tab)));
  const sent = useRef(JSON.stringify({ root: start.root, content: start.content }));
  const pending = useRef(null);
  const timer = useRef(null);
  const saving = useRef(Promise.resolve());

  const notice = useCallback((text) => { setMsg(text); clearTimeout(notice.t); notice.t = setTimeout(() => setMsg(''), 6000); }, []);

  const save = useCallback(() => {
    clearTimeout(timer.current);
    const data = pending.current;
    pending.current = null;
    if (!data) return saving.current;
    saving.current = saving.current.then(async () => {
      setSaved((s) => ({ ...s, saving: true }));
      try {
        const d = await api('PUT', `/rooms/${ROOM_ID}`, { page: { root: data.root, content: data.content }, tab });
        sent.current = JSON.stringify({ root: data.root, content: data.content });
        setCodeKeys(codeKeysOf(data));
        setRoom(d.room);
        setSaved({ saving: false, at: new Date(), error: '' });
      } catch (x) {
        setSaved({ saving: false, at: null, error: x.message });
      }
    });
    return saving.current;
  }, []);

  const onChange = useCallback((data) => {
    if (room.status === 'archived' || (tab === 'proposal' && room.phase === 'onboarding')) return;
    if (JSON.stringify({ root: data.root, content: data.content }) === sent.current) return;
    pending.current = data;
    setSaved((s) => ({ ...s, saving: true }));
    clearTimeout(timer.current);
    timer.current = setTimeout(save, 800);
  }, [room.status, room.phase, tab, save]);

  useEffect(() => {
    const warn = (e) => { if (pending.current) { save(); e.preventDefault(); } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [save]);

  // Room changes other than the page (people, files, publishing).
  // A change to the room; with `ask`, a refusal over tabs that aren't ready
  // offers to go ahead anyway.
  const act = useCallback(async (method, sub, data, { ask = false } = {}) => {
    try {
      let d;
      try { d = await api(method, `/rooms/${ROOM_ID}${sub}`, data); } catch (x) {
        const gaps = x.data && x.data.not_ready;
        if (!ask || !gaps || !confirm(`${x.message}\n\n${gaps.map((g) => `• ${g.label ? `${g.label}: ` : ''}${g.reason}`).join('\n')}\n\nShow it to customers anyway?`)) throw x;
        d = await api(method, `/rooms/${ROOM_ID}${sub}`, { ...data, force: true });
      }
      if (d.room) setRoom((r) => ({ ...d.room, page: r.page }));
      else setRoom((await api('GET', `/rooms/${ROOM_ID}`)).room);
      return d;
    } catch (x) { notice(x.message); return null; }
  }, [notice]);

  const upload = useCallback(async (original, kindHint, purpose = 'read') => {
    const kind = kindOf(original);
    if (!kind || (kindHint && kind !== kindHint)) throw new Error(kindHint === 'image' ? 'Choose a PNG, JPEG or WebP image.' : kindHint === 'video' ? 'Choose an MP4 video.' : 'Rooms take PDFs, MP4 videos and PNG, JPEG or WebP images.');
    const file = kind === 'image' ? await shrinkImage(original) : original;
    // A PDF added on the Onboarding or Support tab belongs to that tab.
    const q = `?kind=${kind}&name=${encodeURIComponent(file.name)}&title=${encodeURIComponent(original.name.replace(/\.[^.]+$/, ''))}&purpose=${purpose}${tab !== 'proposal' ? `&tab=${tab}` : ''}`;
    const d = await api('POST', `/rooms/${ROOM_ID}/files${q}`, file, { 'Content-Type': file.type || 'application/octet-stream' });
    setRoom((r) => ({ ...d.room, page: r.page }));
    return d.file;
  }, [tab]);

  const publish = useCallback(async (note, force = false) => {
    await save();
    const d = await api('POST', `/rooms/${ROOM_ID}/publish`, { note, force });
    setRoom((r) => ({ ...d.room, page: r.page }));
    notice(`Published version ${d.version}. People in the room now see it.`);
  }, [save, notice]);

  // Saves what's pending, then opens another tab with the room as it is now.
  const switchTab = useCallback(async (next) => {
    await save();
    const d = await api('GET', `/rooms/${ROOM_ID}`);
    onTab(d.room, next);
  }, [save, onTab]);

  const value = useMemo(() => ({ room, saved, act, upload, publish, notice, codeKeys, tab, switchTab, save }), [room, saved, act, upload, publish, notice, codeKeys, tab, switchTab, save]);
  const locked = room.status === 'archived' || (tab === 'proposal' && room.phase === 'onboarding');
  useAccessibleEditor();
  useEffect(() => {
    if (first.kind === 'layout') notice(layoutNote(first));
    else if (tab !== 'proposal' && first.phase !== 'onboarding' && !(tab === 'onboarding' ? first.onboarding_on : first.support_on)) notice(`This tab is switched off under Room: customers don't get it when the deal is won. Its content is kept, and you can still edit it.`);
    else if (tab !== 'proposal' && first.phase !== 'onboarding') notice(`Customers see this tab once the deal is won. Publish your changes with the room: at the win they show with nothing more to do. It started from a Tab layout; changes here are for this deal only. At the win, its contact becomes the ${tab === 'onboarding' ? 'onboarding lead' : 'support person'}.`);
  }, []);
  const shownPlugins = room.kind === 'layout' ? LAYOUT_PLUGINS : plugins;
  const openPanel = useMemo(() => {
    const asked = new URLSearchParams(location.search).get('panel');
    return asked && [...BUILT_IN_PANELS, ...shownPlugins.map((p) => p.name)].includes(asked) ? { plugin: { current: asked } } : undefined;
  }, []);
  return (
    <Room.Provider value={value}>
      {msg ? <div className="ed-toast" role="status">{msg}</div> : null}
      <Puck
        config={config}
        data={start}
        onChange={onChange}
        headerTitle={room.kind === 'layout' ? (room.layout_name ? `Tab layout: ${room.layout_name}` : 'Team layout: Onboarding and Support tabs') : `${room.title} · ${room.company}`}
        plugins={shownPlugins}
        ui={openPanel}
        iframe={{ enabled: true, waitForStyles: true }}
        height="100dvh"
        permissions={locked ? READ_ONLY : undefined}
        overrides={locked ? OVERRIDES : EDIT_OVERRIDES}
      />
    </Room.Provider>
  );
}

const mount = document.getElementById('editor');
api('GET', `/rooms/${ROOM_ID}`)
  .then((d) => createRoot(mount).render(<TabbedEditor first={d.room} />))
  .catch((x) => { mount.textContent = x.message; });
