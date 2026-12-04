// The Meetings and Calls tables on the Conversations page: one page of
// /notetaker/conversations at a time, searched, filtered, sorted and paged by
// the server. Search, view, filters, sort, page and page size are kept in the
// address, so Reload and Back return to the same place.
//   window.ossConversations.mount(element, { kind: 'meeting' | 'call' })
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { columnFilteringFeature, createColumnHelper, rowPaginationFeature, rowSortingFeature, tableFeatures, useTable } from '@tanstack/react-table';

const SIZES = [10, 25, 50, 100];
const features = tableFeatures({ rowPaginationFeature, rowSortingFeature, columnFilteringFeature });
const none = [];

const DIRS = { out: ['↗', 'Outgoing'], in: ['↙', 'Incoming'], voicemail: ['⌁', 'Voicemail'] };
const OUTCOMES = { talked: 'Talked', 'call back': 'Call back', 'meeting booked': 'Meeting booked', 'not interested': 'Not interested', 'wrong person': 'Wrong person', 'left a voicemail': 'Left a voicemail' };
const TONES = { 'meeting booked': 'ok', 'call back': 'warn', 'not interested': 'bad', 'left a voicemail': 'warn' };
const CALL_VIEWS = [['all', 'All'], ['answered', 'Answered'], ['missed', 'Missed'], ['voicemail', 'Voicemail'], ['scored', 'Scored']];
const DAYS = [['', 'Any time'], ['1', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last year']];
const LENGTHS = [['', 'Any'], ['60', '1 min or more'], ['300', '5 min or more'], ['900', '15 min or more']];
const SCORES = [['', 'Any'], ['5', '5 or more'], ['7', '7 or more'], ['9', '9 or more']];
// Each column's filter: its address/API name and its choices (none: text).
const FILTERS = {
  contact: { param: 'contact', placeholder: 'Name or number' },
  call: { param: 'call', choices: [['', 'Any'], ['out', 'Outgoing'], ['in', 'Incoming'], ['voicemail', 'Voicemail']] },
  outcome: { param: 'outcome', choices: [['', 'Any'], ...Object.entries(OUTCOMES)] },
  score: { param: 'score', choices: SCORES },
  length: { param: 'length', choices: LENGTHS },
  when: { param: 'days', choices: DAYS },
  seller: { param: 'seller', placeholder: 'Anyone' },
};
const TEXT = new Set(['contact', 'seller']);

const fmt = (s) => { s = Math.round(Number(s) || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(+d)) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((today - day) / 86_400_000);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Yesterday ${time}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}
const pageHref = (id, t) => `/notetaker-meeting.html?id=${encodeURIComponent(id)}${t ? `&t=${Math.floor(t)}` : ''}`;

// --- the address -------------------------------------------------------------------------

const KEEP = ['tab'];
function fromAddress(kind) {
  const q = new URLSearchParams(location.search);
  const size = Number(q.get('size'));
  const filters = [];
  for (const [id, f] of Object.entries(FILTERS)) {
    const v = q.get(f.param);
    if (v && (f.choices ? f.choices.some(([c]) => c === v) : v.trim())) filters.push({ id, value: v });
  }
  const sort = q.get('sort') || 'when';
  return {
    q: q.get('q') || '',
    view: q.get('view') || 'all',
    type: kind === 'meeting' ? q.get('type') || '' : '',
    team: q.get('scope') === 'team',
    grid: kind === 'meeting' && q.get('layout') === 'grid',
    filters,
    sorting: [{ id: sort, desc: q.has('dir') ? q.get('dir') === 'desc' : true }],
    pagination: { pageIndex: Math.max(0, (Number(q.get('page')) || 1) - 1), pageSize: SIZES.includes(size) ? size : 25 },
  };
}
function toAddress(s) {
  const now = new URLSearchParams(location.search);
  const p = new URLSearchParams();
  for (const k of KEEP) if (now.get(k)) p.set(k, now.get(k));
  if (s.q) p.set('q', s.q);
  if (s.view && s.view !== 'all') p.set('view', s.view);
  if (s.type) p.set('type', s.type);
  if (s.team) p.set('scope', 'team');
  if (s.grid) p.set('layout', 'grid');
  for (const f of s.filters) p.set(FILTERS[f.id].param, f.value);
  const so = s.sorting[0];
  if (so && !(so.id === 'when' && so.desc)) { p.set('sort', so.id); p.set('dir', so.desc ? 'desc' : 'asc'); }
  if (s.pagination.pageIndex) p.set('page', String(s.pagination.pageIndex + 1));
  if (s.pagination.pageSize !== 25) p.set('size', String(s.pagination.pageSize));
  const next = `${location.pathname}${p.toString() ? `?${p}` : ''}`;
  if (next !== `${location.pathname}${location.search}`) history.replaceState(null, '', next);
}

// --- cells -------------------------------------------------------------------------------

function Hits({ r }) {
  if (!r.hits?.length) return null;
  return <ul className="cv-hits">{r.hits.map((h, i) => (
    <li key={i}><a href={pageHref(r.id, h.t)} onClick={(e) => e.stopPropagation()}><span className="cv-time">{fmt(h.t)}</span> <b>{h.s}:</b> {h.text}</a></li>
  ))}</ul>;
}
function ContactCell({ r }) {
  const name = r.contact || r.call?.number || 'Unknown number';
  const sub = [r.contact ? r.call?.number : r.call ? 'Not in the CRM' : '', r.hidden ? 'Hidden from the team' : ''].filter(Boolean).join(' · ');
  return <span className="cv-main"><a className="cv-link" href={pageHref(r.id)}>{name}</a>{sub ? <span className="cv-sub">{sub}</span> : null}<Hits r={r} /></span>;
}
function TitleCell({ r }) {
  return <span className="cv-title">
    <span className={`cv-thumb${r.thumb ? '' : ' none'}`} aria-hidden="true">{r.thumb ? <img src={`/notetaker/bots/${encodeURIComponent(r.id)}/thumb`} alt="" loading="lazy" /> : '▶'}</span>
    <span className="cv-main"><a className="cv-link" href={pageHref(r.id)}>{r.title}</a>
      <span className="cv-sub">{[r.platformName, r.contact ? `with ${r.contact}` : '', r.hasRecording ? '' : r.reason || 'Not recorded', r.hidden ? 'Hidden from the team' : ''].filter(Boolean).join(' · ')}</span><Hits r={r} /></span>
  </span>;
}
function DirCell({ r }) {
  const missed = r.call.direction !== 'voicemail' && !r.call.talkS;
  const [icon, label] = missed ? ['✕', r.call.direction === 'in' ? 'Missed' : 'No answer'] : DIRS[r.call.direction] || ['', r.call.status];
  return <span className={`cv-dir d-${missed ? 'missed' : r.call.direction}`}><span aria-hidden="true">{icon}</span> {label}</span>;
}
function OutcomeCell({ r }) {
  const o = r.progress?.outcome;
  if (o && o !== 'talked') return <span className={`cv-chip t-${TONES[o] || 'mute'}`}>{OUTCOMES[o]}{o === 'call back' && r.progress.callBack ? ` ${r.progress.callBack}` : ''}</span>;
  if (r.stage === 'transcribing' || r.stage === 'summarizing') return <span className="cv-chip t-info">Writing it up…</span>;
  return o ? <span className="cv-chip t-mute">Talked</span> : null;
}
const ScoreCell = ({ r }) => (Number.isFinite(r.score) ? <span className="cv-score">{r.score}</span> : null);

const helper = createColumnHelper();
function columnsFor(kind, team, scores) {
  const len = helper.accessor((r) => r.durationS, { id: 'length', header: 'Length', meta: { num: true }, cell: (c) => (c.getValue() ? fmt(c.getValue()) : '—') });
  const at = helper.accessor('when', { id: 'when', header: 'When', cell: (c) => <time dateTime={c.getValue()}>{when(c.getValue())}</time> });
  const by = helper.accessor('by', { id: 'seller', header: kind === 'call' ? 'Seller' : 'By' });
  if (kind === 'call') {
    return helper.columns([
      helper.accessor('contact', { id: 'contact', header: 'Contact', cell: (c) => <ContactCell r={c.row.original} /> }),
      helper.accessor((r) => r.call?.direction, { id: 'call', header: 'Call', cell: (c) => <DirCell r={c.row.original} /> }),
      helper.accessor((r) => r.progress?.outcome, { id: 'outcome', header: 'Outcome', cell: (c) => <OutcomeCell r={c.row.original} /> }),
      ...(scores ? [helper.accessor('score', { id: 'score', header: 'Score', meta: { num: true }, cell: (c) => <ScoreCell r={c.row.original} /> })] : []),
      len, at, ...(team ? [by] : []),
    ]);
  }
  return helper.columns([
    helper.accessor('title', { id: 'title', header: 'Meeting', cell: (c) => <TitleCell r={c.row.original} /> }),
    helper.accessor('type', { id: 'type', header: 'Type', cell: (c) => (c.getValue() ? <span className="cv-chip t-mute">{c.getValue()}</span> : null) }),
    helper.accessor('contact', { id: 'contact', header: 'With', cell: (c) => c.getValue() || '' }),
    len, at, ...(team ? [by] : []),
  ]);
}

// --- the pager ---------------------------------------------------------------------------

function PageBox({ table }) {
  const { pageIndex } = table.state.pagination;
  const count = Math.max(1, table.getPageCount());
  const [text, setText] = useState(String(pageIndex + 1));
  useEffect(() => setText(String(pageIndex + 1)), [pageIndex]);
  function go() {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n) || n < 1) { setText(String(pageIndex + 1)); return; }
    const to = Math.min(count, n) - 1;
    setText(String(to + 1));
    if (to !== pageIndex) table.setPageIndex(to);
  }
  return (
    <label className="cv-pagebox">Page
      <input type="number" inputMode="numeric" min="1" max={count} value={text} aria-label={`Page, 1 to ${count}`}
        onChange={(e) => setText(e.target.value)} onBlur={go} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } }} />
      of {count}
    </label>
  );
}
// Page numbers: the first, the last and the two either side of the current one.
function numbers(page, pages) {
  const shown = [...new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages))].sort((a, b) => a - b);
  const out = [];
  shown.forEach((n, i) => { if (i && n - shown[i - 1] > 1) out.push(`gap${n}`); out.push(n); });
  return out;
}
function Pager({ table, total, noun }) {
  const { pageIndex, pageSize } = table.state.pagination;
  const pages = Math.max(1, table.getPageCount());
  const from = total ? pageIndex * pageSize + 1 : 0;
  const to = Math.min(total, (pageIndex + 1) * pageSize);
  return (
    <div className="cv-pager">
      <span className="cv-count" role="status">{total ? `${from}–${to} of ${total} ${noun}` : `No ${noun}`}</span>
      <label className="cv-size">Rows
        <select value={pageSize} onChange={(e) => table.setPagination({ pageIndex: 0, pageSize: Number(e.target.value) })}>
          {SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <nav className="cv-pages" aria-label="Pages">
        <button type="button" className="cv-icon cv-edge" aria-label="First page" disabled={!table.getCanPreviousPage()} onClick={() => table.firstPage()}>«</button>
        <button type="button" className="cv-icon" aria-label="Previous page" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>‹</button>
        <span className="cv-nums">{numbers(pageIndex + 1, pages).map((n) => (typeof n === 'string'
          ? <span key={n} className="cv-gap" aria-hidden="true">…</span>
          : <button key={n} type="button" className="cv-num" aria-label={`Page ${n}`} aria-current={n === pageIndex + 1 ? 'page' : undefined} onClick={() => table.setPageIndex(n - 1)}>{n}</button>))}</span>
        <button type="button" className="cv-icon" aria-label="Next page" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>›</button>
        <button type="button" className="cv-icon cv-edge" aria-label="Last page" disabled={!table.getCanNextPage()} onClick={() => table.lastPage()}>»</button>
        <PageBox table={table} />
      </nav>
    </div>
  );
}

function ColumnFilter({ column, kind }) {
  const f = FILTERS[column.id];
  if (!f) return null;
  const label = `Filter ${typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id}`;
  const value = column.getFilterValue() ?? '';
  if (f.choices) {
    return <select aria-label={label} value={value} onChange={(e) => column.setFilterValue(e.target.value || undefined)}>
      {f.choices.map(([v, text]) => <option key={v || 'any'} value={v}>{text}</option>)}
    </select>;
  }
  return <input type="search" aria-label={label} placeholder={kind === 'meeting' && column.id === 'contact' ? 'Any name' : f.placeholder} maxLength={80} value={value} onChange={(e) => column.setFilterValue(e.target.value || undefined)} />;
}

// --- the list ----------------------------------------------------------------------------

function Conversations({ kind }) {
  const start = useMemo(() => fromAddress(kind), [kind]);
  const [q, setQ] = useState(start.q);
  const [query, setQuery] = useState(start.q);
  const [view, setView] = useState(start.view);
  const [type, setType] = useState(start.type);
  const [team, setTeam] = useState(start.team);
  const [grid, setGrid] = useState(start.grid);
  const [typed, setTyped] = useState(start.filters);
  const [filters, setFilters] = useState(start.filters);
  const [sorting, setSorting] = useState(start.sorting);
  const [pagination, setPagination] = useState(start.pagination);
  const [page, setPage] = useState({ rows: none, total: 0, types: none, seesScores: true, canTeam: false });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const first = useRef(true);
  const toFirst = () => setPagination((p) => ({ ...p, pageIndex: 0 }));

  // Search and text filters wait for a pause in typing.
  useEffect(() => {
    const t = setTimeout(() => {
      const next = typed.filter((f) => !TEXT.has(f.id) || String(f.value).trim());
      if (q.trim() === query && JSON.stringify(next) === JSON.stringify(filters)) return;
      setQuery(q.trim());
      setFilters(next);
      toFirst();
    }, 300);
    return () => clearTimeout(t);
  }, [q, typed]);

  useEffect(() => {
    toAddress({ q: query, view, type, team, grid, filters, sorting, pagination });
    const ctl = new AbortController();
    const s = sorting[0] || { id: 'when', desc: true };
    const p = new URLSearchParams({ kind, scope: team ? 'team' : 'mine', sort: s.id, dir: s.desc ? 'desc' : 'asc', page: String(pagination.pageIndex + 1), size: String(pagination.pageSize) });
    if (query) p.set('q', query);
    if (kind === 'call') p.set('view', view);
    if (type) p.set('type', type);
    for (const f of filters) p.set(FILTERS[f.id].param, f.value);
    setLoading(true);
    fetch(`/notetaker/conversations?${p}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: ctl.signal })
      .then(async (r) => {
        if (r.type === 'opaqueredirect' || r.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `Not available (${r.status}).`);
        if (pagination.pageIndex > d.pages - 1) { setPagination((x) => ({ ...x, pageIndex: Math.max(0, d.pages - 1) })); return; }
        setPage({ rows: d.rows, total: d.total, types: d.types || none, seesScores: d.seesScores, canTeam: d.canTeam });
        setErr('');
        setLoading(false);
        first.current = false;
      })
      .catch((x) => { if (x.name !== 'AbortError') { setErr(x.message); setLoading(false); } });
    return () => ctl.abort();
  }, [kind, query, view, type, team, grid, filters, sorting, pagination]);

  const columns = useMemo(() => columnsFor(kind, team, page.seesScores), [kind, team, page.seesScores]);
  const table = useTable({
    features, columns, data: page.rows, rowCount: page.total, getRowId: (r) => r.id,
    manualPagination: true, manualSorting: true, manualFiltering: true, enableSortingRemoval: false, sortDescFirst: true,
    state: { pagination, sorting, columnFilters: typed },
    onPaginationChange: setPagination,
    onSortingChange: (u) => { setSorting(u); toFirst(); },
    onColumnFiltersChange: setTyped,
  });
  const noun = kind === 'call' ? 'calls' : 'meetings';
  const filtering = Boolean(query || filters.length || (view && view !== 'all') || type);
  const views = kind === 'call'
    ? CALL_VIEWS.filter(([v]) => v !== 'scored' || page.seesScores)
    : [['', 'All'], ...page.types.map((t) => [t, t])];
  const current = kind === 'call' ? view : type;
  const pick = (v) => { if (kind === 'call') setView(v); else setType(v); toFirst(); };
  const clear = () => { setQ(''); setTyped([]); setView('all'); setType(''); };

  return (
    <div className="cv">
      <div className="cv-toolbar">
        <label className="cv-search"><span className="sr">Search {noun}</span>
          <input type="search" placeholder={kind === 'call' ? 'Search names, numbers and what was said' : 'Search meetings and what was said'} maxLength={100} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <div className="cv-views" role="group" aria-label="Show">
          {views.map(([v, label]) => <button key={v || 'all'} type="button" aria-pressed={current === v || (!current && !v)} onClick={() => pick(v)}>{label}</button>)}
        </div>
        <span className="cv-grow" />
        {kind === 'meeting' ? (
          <div className="cv-seg" role="group" aria-label="Layout">
            <button type="button" aria-pressed={!grid} onClick={() => setGrid(false)}>List</button>
            <button type="button" aria-pressed={grid} onClick={() => setGrid(true)}>Grid</button>
          </div>
        ) : null}
        {page.canTeam || team ? (
          <div className="cv-seg" role="group" aria-label={`Whose ${noun}`}>
            <button type="button" aria-pressed={!team} onClick={() => { setTeam(false); toFirst(); }}>Mine</button>
            <button type="button" aria-pressed={team} onClick={() => { setTeam(true); toFirst(); }}>Team</button>
          </div>
        ) : null}
        {filtering ? <button type="button" className="cv-clear" onClick={clear}>Clear</button> : null}
      </div>

      {err ? <p className="notice bad" role="alert">{err}</p> : null}

      {grid ? (
        <ul className={`cv-grid${loading ? ' loading' : ''}`} aria-busy={loading}>
          {page.rows.map((r) => (
            <li key={r.id}><a className="cv-card" href={pageHref(r.id)}>
              <span className={`cv-cardthumb${r.thumb ? '' : ' none'}`}>{r.thumb ? <img src={`/notetaker/bots/${encodeURIComponent(r.id)}/thumb`} alt="" loading="lazy" /> : null}{r.durationS ? <span className="cv-len">{fmt(r.durationS)}</span> : null}</span>
              <b>{r.title}</b>
              <span className="cv-sub">{[when(r.when), r.platformName, r.contact ? `with ${r.contact}` : '', r.hidden ? 'Hidden from the team' : ''].filter(Boolean).join(' · ')}</span>
            </a></li>
          ))}
          {!loading && !page.rows.length ? <li className="cv-empty">{filtering ? `No ${noun} match.` : `No ${noun} yet.`}</li> : null}
        </ul>
      ) : (
        <div className={`cv-wrap${loading ? ' loading' : ''}`} aria-busy={loading}>
          <table className={`cv-table k-${kind}`}>
            <colgroup>{table.getAllLeafColumns().map((c) => <col key={c.id} className={`c-${c.id}`} />)}</colgroup>
            <thead>
              {table.getHeaderGroups().map((g) => (
                <tr key={g.id}>
                  {g.headers.map((h) => {
                    const dir = h.column.getIsSorted();
                    const num = h.column.columnDef.meta?.num;
                    return (
                      <th key={h.id} className={num ? 'num' : ''} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
                        <button type="button" className="cv-sort" onClick={h.column.getToggleSortingHandler()}>
                          <table.FlexRender header={h} /><span className={`cv-mark${dir ? ' on' : ''}`} aria-hidden="true">{dir === 'asc' ? '↑' : dir === 'desc' ? '↓' : '↕'}</span>
                        </button>
                      </th>
                    );
                  })}
                </tr>
              ))}
              <tr className="cv-filters">
                {table.getAllLeafColumns().map((c) => <th key={c.id}><ColumnFilter column={c} kind={kind} /></th>)}
              </tr>
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr key={row.id} onClick={(e) => { if (!e.target.closest('a, button, input, select')) location.href = pageHref(row.id); }}>
                  {row.getAllCells().map((cell) => (
                    <td key={cell.id} className={`${cell.column.columnDef.meta?.num ? 'num ' : ''}c-${cell.column.id}`} data-label={typeof cell.column.columnDef.header === 'string' ? cell.column.columnDef.header : ''}>
                      <table.FlexRender cell={cell} />
                    </td>
                  ))}
                </tr>
              ))}
              {!loading && !page.rows.length ? (
                <tr><td className="cv-empty" colSpan={columns.length}>{filtering ? `No ${noun} match.` : `No ${noun} yet.`}</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}
      <Pager table={table} total={page.total} noun={noun} />
    </div>
  );
}

const roots = new WeakMap();
window.ossConversations = {
  mount(el, { kind }) {
    if (roots.has(el)) roots.get(el).unmount();
    const root = createRoot(el);
    roots.set(el, root);
    root.render(<Conversations kind={kind === 'call' ? 'call' : 'meeting'} />);
  },
  unmount(el) { if (roots.has(el)) { roots.get(el).unmount(); roots.delete(el); } },
};
