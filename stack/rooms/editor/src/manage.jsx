// The room list at /manage: a TanStack table of rooms with search, filters,
// sorting and pages, all done by the server (/api/rooms), and the New room
// dialog with its template picker. Search, filters, sort and page are kept in
// the address, so reload and Back return to the same place.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { columnFilteringFeature, createColumnHelper, rowPaginationFeature, rowSortingFeature, tableFeatures, useTable } from '@tanstack/react-table';
import './manage.css';
import { SendProposal } from './send-proposal.jsx';
import { HeatMap } from './heatmap.jsx';
import { FILL_INS } from '../../lib/proposal.mjs';

const SIZES = [10, 25, 50, 100];
const STATUSES = [['open', 'Open'], ['draft', 'Drafts'], ['live', 'Live'], ['won', 'Won'], ['lost', 'Lost'], ['archived', 'Closed'], ['all', 'All']];
const SORTS = ['updated', 'title', 'company', 'status', 'owner', 'people'];
// Each column's filter: its address and API name, and the choices for the
// columns filtered by a list.
const FILTERS = {
  title: { param: 'title', placeholder: 'Any room' },
  company: { param: 'company', placeholder: 'Any customer' },
  status: { param: 'status', choices: STATUSES, fallback: 'open' },
  owner: { param: 'by', placeholder: 'Anyone' },
  people: { param: 'people', choices: [['', 'Any'], ['0', 'None yet'], ['1', '1 or more'], ['2', '2 or more'], ['5', '5 or more']] },
  updated: { param: 'updated', choices: [['', 'Any time'], ['1', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['older', 'Over 90 days ago']] },
};
const features = tableFeatures({ rowPaginationFeature, rowSortingFeature, columnFilteringFeature });
const noRows = [];

async function api(method, path, data) {
  const opts = { method, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', headers: {} };
  if (data !== undefined) { opts.body = JSON.stringify(data); opts.headers['Content-Type'] = 'application/json'; }
  const r = await fetch('/api' + path, opts);
  if (r.type === 'opaqueredirect' || r.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
  let d;
  try { d = await r.json(); } catch { throw new Error(`Unexpected answer (${r.status}).`); }
  if (!d.ok) throw new Error(d.message || 'Something went wrong.');
  return d;
}

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');

// --- the address ---------------------------------------------------------------------

function fromAddress() {
  const q = new URLSearchParams(location.search);
  const size = Number(q.get('size'));
  const sort = SORTS.includes(q.get('sort')) ? q.get('sort') : 'updated';
  const filters = [];
  for (const [id, f] of Object.entries(FILTERS)) {
    const v = q.get(f.param);
    if (v === null) continue;
    if (f.choices ? f.choices.some(([c]) => c === v) && v !== (f.fallback || '') : v.trim()) filters.push({ id, value: v });
  }
  return {
    q: q.get('q') || '',
    filters,
    mine: q.get('mine') === '1',
    sorting: [{ id: sort, desc: q.has('dir') ? q.get('dir') === 'desc' : sort === 'updated' }],
    pagination: { pageIndex: Math.max(0, (Number(q.get('page')) || 1) - 1), pageSize: SIZES.includes(size) ? size : 25 },
  };
}

function toAddress({ q, filters, mine, sorting, pagination }) {
  const p = new URLSearchParams();
  if (q) p.set('q', q);
  for (const f of filters) p.set(FILTERS[f.id].param, f.value);
  if (mine) p.set('mine', '1');
  const s = sorting[0];
  if (s && !(s.id === 'updated' && s.desc)) { p.set('sort', s.id); p.set('dir', s.desc ? 'desc' : 'asc'); }
  if (pagination.pageIndex) p.set('page', String(pagination.pageIndex + 1));
  if (pagination.pageSize !== 25) p.set('size', String(pagination.pageSize));
  const next = `${location.pathname}${p.toString() ? `?${p}` : ''}`;
  if (next !== `${location.pathname}${location.search}`) history.replaceState(null, '', next);
}

// --- cells -----------------------------------------------------------------------------

function Outcome({ r }) {
  if (r.outcome === 'won') return <span className="st st-won">{r.phase === 'onboarding' ? 'Won · onboarding' : 'Won'}</span>;
  if (r.outcome === 'lost') return <span className="st st-lost">Lost</span>;
  return null;
}

function Status({ r }) {
  if (r.status === 'archived') return <span className="st-group"><span className="st st-off">Closed</span><Outcome r={r} /></span>;
  if (r.status === 'draft') return <span className="st st-info">Draft</span>;
  return <span className="st-group">
    <span className="st st-ok">Live · v{r.version}</span>
    <Outcome r={r} />
    {r.draft_changed ? <span className="st st-warn">Unpublished changes</span> : null}
  </span>;
}

// Opens Send proposal or the heat map for a room from its row.
const SendFor = createContext(() => {});
const MapFor = createContext(() => {});
function RoomCell({ r }) {
  const send = useContext(SendFor);
  const map = useContext(MapFor);
  return <span className="room-cell"><a className="room-link" href={`/manage/rooms/${r.id}`}>{r.title}</a>{r.status === 'live' ? <button type="button" className="link small" onClick={() => send(r)} aria-label={`Send proposal: ${r.title}`}>Send proposal</button> : null}{r.version ? <button type="button" className="link small" onClick={() => map(r)} aria-label={`Heat map: ${r.title}`}>Heat map</button> : null}</span>;
}

const helper = createColumnHelper();
const columns = helper.columns([
  helper.accessor('title', { header: 'Room', cell: (c) => <RoomCell r={c.row.original} /> }),
  helper.accessor('company', { header: 'Customer' }),
  helper.accessor('status', { header: 'Status', cell: (c) => <Status r={c.row.original} /> }),
  helper.accessor((r) => r.owner.name || r.owner.email, { id: 'owner', header: 'Owner' }),
  helper.accessor('people', { header: 'People', meta: { num: true } }),
  helper.accessor('updated_at', { id: 'updated', header: 'Updated', cell: (c) => <time dateTime={c.getValue()}>{when(c.getValue())}</time> }),
]);

// --- the table ---------------------------------------------------------------------------

function SortMark({ dir }) {
  return <svg className={`sort-mark${dir ? ' on' : ''}`} viewBox="0 0 12 12" aria-hidden="true">
    <path d="M6 2 9 5H3z" className={dir === 'asc' ? 'lit' : ''} /><path d="M6 10 3 7h6z" className={dir === 'desc' ? 'lit' : ''} />
  </svg>;
}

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
    <label className="page-box">
      Page
      <input type="number" inputMode="numeric" min="1" max={count} value={text} aria-label={`Page, 1 to ${count}`}
        onChange={(e) => setText(e.target.value)} onBlur={go} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } }} />
      of {count}
    </label>
  );
}

function Pager({ table, total }) {
  const { pageIndex, pageSize } = table.state.pagination;
  const from = total ? pageIndex * pageSize + 1 : 0;
  const to = Math.min(total, (pageIndex + 1) * pageSize);
  return (
    <div className="pager">
      <span className="count" role="status">{total ? `${from}–${to} of ${total} rooms` : 'No rooms'}</span>
      <label className="size">Rows per page
        <select value={pageSize} onChange={(e) => table.setPagination({ pageIndex: 0, pageSize: Number(e.target.value) })}>
          {SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <nav className="pages" aria-label="Pages">
        <button type="button" className="icon" aria-label="First page" disabled={!table.getCanPreviousPage()} onClick={() => table.firstPage()}>«</button>
        <button type="button" className="icon" aria-label="Previous page" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>‹</button>
        <PageBox table={table} />
        <button type="button" className="icon" aria-label="Next page" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>›</button>
        <button type="button" className="icon" aria-label="Last page" disabled={!table.getCanNextPage()} onClick={() => table.lastPage()}>»</button>
      </nav>
    </div>
  );
}

// The filter under a column's header: a list of choices, or text to find.
function ColumnFilter({ column }) {
  const f = FILTERS[column.id];
  if (!f) return null;
  const label = `Filter ${typeof column.columnDef.header === 'string' ? column.columnDef.header : column.id}`;
  const value = column.getFilterValue() ?? (f.fallback || '');
  if (f.choices) {
    return (
      <select aria-label={label} value={value} onChange={(e) => column.setFilterValue(e.target.value === (f.fallback || '') ? undefined : e.target.value)}>
        {f.choices.map(([v, text]) => <option key={v || 'any'} value={v}>{text}</option>)}
      </select>
    );
  }
  return <input type="search" aria-label={label} placeholder={f.placeholder} maxLength={120} value={value} onChange={(e) => column.setFilterValue(e.target.value || undefined)} />;
}

function Rooms({ onNew, onDefaults, onTeams, onLayouts }) {
  const start = useMemo(fromAddress, []);
  const [q, setQ] = useState(start.q);
  const [query, setQuery] = useState(start.q);
  const [filters, setFilters] = useState(start.filters);
  const [typed, setTyped] = useState(start.filters);
  const [mine, setMine] = useState(start.mine);
  const [sorting, setSorting] = useState(start.sorting);
  const [pagination, setPagination] = useState(start.pagination);
  const [page, setPage] = useState({ rooms: noRows, total: 0 });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  // Search and text filters wait for a pause in typing; any new search or
  // filter starts at page 1.
  useEffect(() => {
    const t = setTimeout(() => {
      const next = typed.filter((f) => FILTERS[f.id].choices || String(f.value).trim());
      if (q.trim() === query && JSON.stringify(next) === JSON.stringify(filters)) return;
      setQuery(q.trim());
      setFilters(next);
      setPagination((p) => ({ ...p, pageIndex: 0 }));
    }, 300);
    return () => clearTimeout(t);
  }, [q, typed]);

  useEffect(() => {
    toAddress({ q: query, filters, mine, sorting, pagination });
    const ctl = new AbortController();
    const s = sorting[0] || { id: 'updated', desc: true };
    const p = new URLSearchParams({ status: 'open', sort: s.id, dir: s.desc ? 'desc' : 'asc', offset: String(pagination.pageIndex * pagination.pageSize), limit: String(pagination.pageSize) });
    for (const f of filters) p.set(FILTERS[f.id].param, f.value === 'all' ? '' : f.value);
    if (query) p.set('q', query);
    if (mine) p.set('owner', 'me');
    setLoading(true);
    fetch(`/api/rooms?${p}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: ctl.signal })
      .then(async (r) => {
        if (r.type === 'opaqueredirect' || r.status === 401) throw new Error('Your sign-in has expired. Reload the page.');
        const d = await r.json();
        if (!d.ok) throw new Error(d.message || 'Something went wrong.');
        // A page past the end (rooms removed since) moves to the last page.
        const last = Math.max(0, Math.ceil(d.total / pagination.pageSize) - 1);
        if (pagination.pageIndex > last) { setPagination((x) => ({ ...x, pageIndex: last })); return; }
        setPage({ rooms: d.rooms, total: d.total });
        setErr('');
        setLoading(false);
      })
      .catch((x) => { if (x.name !== 'AbortError') { setErr(x.message); setLoading(false); } });
    return () => ctl.abort();
  }, [query, filters, mine, sorting, pagination]);

  const onSortingChange = useCallback((u) => {
    setSorting(u);
    setPagination((p) => ({ ...p, pageIndex: 0 }));
  }, []);

  const table = useTable({
    features, columns, data: page.rooms, rowCount: page.total, getRowId: (r) => r.id,
    manualPagination: true, manualSorting: true, manualFiltering: true, enableSortingRemoval: false, sortDescFirst: false,
    state: { pagination, sorting, columnFilters: typed }, onPaginationChange: setPagination, onSortingChange, onColumnFiltersChange: setTyped,
  });
  const filtering = filters.length > 0 || query || mine;
  const clear = () => { setQ(''); setTyped([]); setMine(false); };

  const filter = (fn) => (v) => { fn(v); setPagination((p) => ({ ...p, pageIndex: 0 })); };

  return (
    <>
      <header className="head">
        <div>
          <h1>Deal rooms</h1>
          <p className="sub">A small website for each deal. Make one here, or ask Claude to draft it from the deal.</p>
        </div>
        <div className="head-actions">
          <OnNow />
          <button type="button" onClick={onTeams}>Teams</button>
          <button type="button" title="The Onboarding and Support tabs won rooms start from" onClick={onLayouts}>Tab layouts</button>
          <button type="button" onClick={onDefaults}>Your defaults</button>
          <button type="button" className="primary" onClick={onNew}>New room</button>
        </div>
      </header>

      <div className="toolbar">
        <label className="search">
          <span className="sr">Find rooms</span>
          <input type="search" placeholder="Find by room, customer, owner or person" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <label className="check"><input type="checkbox" checked={mine} onChange={(e) => filter(setMine)(e.target.checked)} /> Mine only</label>
        {filtering ? <button type="button" className="link" onClick={clear}>Clear filters</button> : null}
      </div>

      {err ? <p className="notice bad" role="alert">{err}</p> : null}

      <div className={`table-wrap${loading ? ' loading' : ''}`} aria-busy={loading}>
        <table>
          <colgroup>{table.getAllLeafColumns().map((c) => <col key={c.id} className={`c-${c.id}`} />)}</colgroup>
          <thead>
            {table.getHeaderGroups().map((g) => (
              <tr key={g.id}>
                {g.headers.map((h) => {
                  const dir = h.column.getIsSorted();
                  const num = h.column.columnDef.meta && h.column.columnDef.meta.num;
                  return (
                    <th key={h.id} className={num ? 'num' : ''} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
                      <button type="button" className="sort" onClick={h.column.getToggleSortingHandler()}>
                        <table.FlexRender header={h} /><SortMark dir={dir} />
                      </button>
                    </th>
                  );
                })}
              </tr>
            ))}
            <tr className="filters">
              {table.getAllLeafColumns().map((c) => <th key={c.id}><ColumnFilter column={c} /></th>)}
            </tr>
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr key={row.id}>
                {row.getAllCells().map((cell) => (
                  <td key={cell.id} className={cell.column.columnDef.meta && cell.column.columnDef.meta.num ? 'num' : ''}>
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
            {!loading && !page.rooms.length ? (
              <tr><td className="empty" colSpan={columns.length}>{filtering ? 'No rooms match.' : 'No rooms yet. Make the first one with New room.'}</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <Pager table={table} total={page.total} />
    </>
  );
}

// --- new room ---------------------------------------------------------------------------

function NewRoom({ onClose }) {
  const [title, setTitle] = useState('');
  const [company, setCompany] = useState('');
  const [templates, setTemplates] = useState(null);
  const [chosen, setChosen] = useState('proposal');
  const [crm, setCrm] = useState(false);
  const [deal, setDeal] = useState(null);
  const [q, setQ] = useState('');
  const [deals, setDeals] = useState([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const first = useRef(null);
  useEffect(() => {
    first.current && first.current.focus();
    api('GET', '/templates').then((d) => setTemplates(d.templates)).catch((x) => setErr(x.message));
    api('GET', '/crm').then((d) => setCrm(!!d.enabled)).catch(() => {});
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  useEffect(() => {
    if (!crm || deal) return undefined;
    const t = setTimeout(() => { api('GET', `/crm/deals?q=${encodeURIComponent(q)}`).then((d) => setDeals(d.deals.slice(0, 5))).catch(() => setDeals([])); }, 250);
    return () => clearTimeout(t);
  }, [crm, q, deal]);
  function pick(d) {
    setDeal(d);
    if (!title) setTitle(d.name);
    if (!company && d.company) setCompany(d.company.name || '');
  }
  async function make(e) {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      const d = await api('POST', '/rooms', { title, company, template: chosen, ...(deal ? { crm_opportunity_id: deal.id } : {}) });
      location.href = `/manage/rooms/${d.room.id}`;
    } catch (x) { setErr(x.message); setBusy(false); }
  }
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="dialog" role="dialog" aria-modal="true" aria-labelledby="new-title" onSubmit={make}>
        <div className="dialog-head">
          <h2 id="new-title">New room</h2>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        {crm ? (
          <div className="field deal-pick">
            <span>CRM deal (optional)</span>
            {deal ? (
              <p className="picked"><strong>{deal.name}</strong>{deal.company ? ` · ${deal.company.name}` : ''} <button type="button" className="linkish" onClick={() => setDeal(null)}>Change</button><span className="sub">The room links to this deal, and its people get links.</span></p>
            ) : (
              <>
                <input placeholder="Search deals by name" aria-label="Search CRM deals" value={q} onChange={(e) => setQ(e.target.value)} />
                {deals.length ? <ul className="deal-list">{deals.map((d) => (
                  <li key={d.id}><button type="button" onClick={() => pick(d)}><strong>{d.name}</strong><span>{[d.company && d.company.name, d.contact && d.contact.name].filter(Boolean).join(' · ')}</span></button></li>
                ))}</ul> : null}
              </>
            )}
          </div>
        ) : null}
        <div className="two">
          <label className="field">Room title (for you)<input ref={first} required maxLength={120} placeholder="e.g. Rollout proposal" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <label className="field">Customer company<input required maxLength={120} placeholder="e.g. Globex" value={company} onChange={(e) => setCompany(e.target.value)} /></label>
        </div>
        <fieldset className="tpls">
          <legend>Start from a template</legend>
          {!templates ? <p className="sub">Loading templates…</p> : templates.map((t) => (
            <label key={t.id} className={`tpl${chosen === t.id ? ' on' : ''}`}>
              <input type="radio" name="template" value={t.id} checked={chosen === t.id} onChange={() => setChosen(t.id)} />
              <span className="sketch" aria-hidden="true">{t.blocks.slice(0, 9).map((b, i) => <span key={i} className={`k-${b}`} />)}</span>
              <strong>{t.name}{t.team ? <span className="st st-info">Team</span> : null}</strong>
              <span className="about">{t.about}</span>
            </label>
          ))}
        </fieldset>
        {err ? <p className="notice bad" role="alert">{err}</p> : null}
        <div className="dialog-foot">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy}>{busy ? 'Making…' : 'Make the room'}</button>
        </div>
      </form>
    </div>
  );
}

// Who customers' "Book a call" and hot-signal tasks go to right now.
function OnNow() {
  const [on, setOn] = useState(null);
  useEffect(() => { api('GET', '/team').then((d) => setOn(d.on_now)).catch(() => {}); }, []);
  if (!on) return null;
  return <span className="on-now" title="Hot-signal tasks and Book a call go to whoever is working now, from each seller's hours.">{on.reason === 'nobody on' ? 'Nobody is on now' : `On now: ${on.name || on.email}`}</span>;
}

const DAY_NAMES = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];

// The workspace's onboarding and support teams (admins change them).
function Teams({ onClose }) {
  const [t, setT] = useState(null);
  const [canEdit, setCanEdit] = useState(false);
  const [helpDesk, setHelpDesk] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('GET', '/teams').then((x) => { setT({ onboarding: x.teams.onboarding.join(', '), support: x.teams.support.join(', '), pay_other: x.teams.pay_other || '' }); setCanEdit(x.can_edit); setHelpDesk(x.help_desk); }).catch((x) => setErr(x.message));
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  async function save(e) {
    e.preventDefault();
    setBusy(true); setErr(''); setSaved(false);
    try {
      const out = await api('PUT', '/teams', t);
      setT({ onboarding: out.teams.onboarding.join(', '), support: out.teams.support.join(', '), pay_other: out.teams.pay_other || '' });
      setSaved(true);
    } catch (x) { setErr(x.message); }
    setBusy(false);
  }
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="dialog" role="dialog" aria-modal="true" aria-labelledby="teams-title" onSubmit={save}>
        <div className="dialog-head">
          <h2 id="teams-title">Teams</h2>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        {!t ? <p className="sub">Loading…</p> : (
          <>
            <p className="sub">Who looks after customers once a deal is won. {canEdit ? '' : 'Only workspace admins change these.'}</p>
            <label className="field">Onboarding team (emails)
              <textarea rows={2} disabled={!canEdit} value={t.onboarding} onChange={(e) => setT({ ...t, onboarding: e.target.value })} placeholder="e.g. kim@example.com, lee@example.com" />
            </label>
            <p className="sub">Each won room gets an onboarding lead from this team (whoever is working, in turn), shown as the Onboarding tab's contact. The lead and the team join the room's Chat channels and get its alerts; the seller stays in. Empty: the seller leads onboarding.</p>
            <label className="field">Support team (emails)
              <textarea rows={2} disabled={!canEdit} value={t.support} onChange={(e) => setT({ ...t, support: e.target.value })} placeholder="e.g. help@example.com" />
            </label>
            <p className="sub">{helpDesk ? 'The first is the Support tab\'s contact. Customers\' support questions go to the help desk, where this team answers them.' : 'The first is the Support tab\'s contact, and the team joins won rooms\' Chat channels.'}</p>
            <label className="field">Other ways to pay
              <textarea rows={4} maxLength={1500} disabled={!canEdit} value={t.pay_other} onChange={(e) => setT({ ...t, pay_other: e.target.value })} placeholder={'e.g. Cheque: payable to Acme Inc., 100 Main St, Springfield\nBank transfer: send to payments@acme.example'} />
            </label>
            <p className="sub">Shown under Pay now on a room's Payment tab while something is owing, with the invoice number to put with the payment. Payments that come in this way are recorded in Invoices on the invoice.</p>
          </>
        )}
        {err ? <p className="notice bad" role="alert">{err}</p> : null}
        {saved ? <p className="notice good" role="status">Saved. Rooms won from now on use these.</p> : null}
        <div className="dialog-foot">
          <button type="button" onClick={onClose}>Close</button>
          {canEdit ? <button className="primary" disabled={busy || !t}>{busy ? 'Saving…' : 'Save'}</button> : null}
        </div>
      </form>
    </div>
  );
}

// The Onboarding and Support layouts: the team's, and one per team template
// for rooms made from it. Opening one makes it the first time.
function Layouts({ onClose }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    api('GET', '/layouts?list=1').then((x) => setList(x.layouts)).catch((x) => setErr(x.message));
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  async function open(l) {
    setBusy(l.template || 'team'); setErr('');
    try {
      const d = await api('GET', `/layouts${l.template ? `?template=${encodeURIComponent(l.template)}` : ''}`);
      location.href = `/manage/rooms/${d.room.id}?tab=onboarding`;
    } catch (x) { setErr(x.message); setBusy(''); }
  }
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="layouts-title">
        <div className="dialog-head">
          <h2 id="layouts-title">Tab layouts</h2>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <p className="sub">The Onboarding and Support tabs a room starts from: its template's own layout, else the team layout. Each room gets its own copy, so changing a room's tabs never changes a layout, and changing a layout only changes tabs drafted after it.</p>
        {!list ? <p className="sub">Loading…</p> : (
          <ul className="layouts">
            {list.map((l) => (
              <li key={l.template || 'team'}>
                <span><strong>{l.name}</strong><span className="sub">{l.about}{l.template && !l.room_id ? ' Not made yet: until then these rooms use the team layout. Opening it starts it as a copy of the team layout.' : ''}</span></span>
                <button type="button" disabled={!!busy} onClick={() => open(l)}>{busy === (l.template || 'team') ? 'Opening…' : l.room_id || !l.template ? 'Edit' : 'Make'}</button>
              </li>
            ))}
          </ul>
        )}
        {err ? <p className="notice bad" role="alert">{err}</p> : null}
        <div className="dialog-foot">
          <button type="button" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

// The seller's intro video: new rooms show it in their hero.
function IntroVideo({ video, onChange }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [v, setV] = useState(0);
  async function pick(e) {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    setBusy(true); setErr('');
    try {
      const r = await fetch(`/api/me/video?name=${encodeURIComponent(f.name)}`, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'video/mp4' }, body: f });
      const d = await r.json().catch(() => ({ ok: false, message: `Unexpected answer (${r.status}).` }));
      if (!d.ok) throw new Error(d.message || 'The video wasn\'t saved.');
      onChange(d.defaults.intro_video);
      setV((x) => x + 1);
    } catch (x) { setErr(x.message); }
    setBusy(false);
  }
  async function remove() {
    setBusy(true); setErr('');
    try { onChange((await api('DELETE', '/me/video')).defaults.intro_video); } catch (x) { setErr(x.message); }
    setBusy(false);
  }
  return (
    <fieldset className="hours">
      <legend>Intro video</legend>
      <p className="sub">New rooms show it beside the hero's text, instead of your contact card. An MP4 of a minute or two works well.</p>
      {video ? <video className="intro-video" controls preload="metadata" src={`/api/me/video?v=${v}`} /> : null}
      <div className="row">
        <label className={`btn${busy ? ' disabled' : ''}`}>{busy ? 'Uploading…' : video ? 'Replace video' : 'Add a video'}<input type="file" accept="video/mp4" hidden disabled={busy} onChange={pick} /></label>
        {video ? <button type="button" disabled={busy} onClick={remove}>Remove</button> : null}
        {video ? <span className="sub">{video.name}</span> : null}
      </div>
      {err ? <p className="notice bad" role="alert">{err}</p> : null}
    </fieldset>
  );
}

// The seller's own defaults: what every new room of theirs starts with.
function Defaults({ onClose }) {
  const [d, setD] = useState(null);
  const [zones, setZones] = useState([]);
  const [chat, setChat] = useState(false);
  const [hasBooking, setHasBooking] = useState(false);
  const [hasMail, setHasMail] = useState(false);
  const [signTemplates, setSignTemplates] = useState(null);
  useEffect(() => { api('GET', '/sign/templates').then((x) => setSignTemplates(x.templates || [])).catch(() => setSignTemplates([])); }, []);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('GET', '/me').then((x) => { setD({ ...x.defaults, chat_invitees: (x.defaults.chat_invitees || []).join(', ') }); setZones(x.zones); setChat(x.chat); setHasBooking(!!x.booking); setHasMail(!!x.mail); }).catch((x) => setErr(x.message));
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  const set = (k) => (e) => setD((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const fromSetup = !!(d && String(d.hours_from || '').startsWith('setup'));
  const fromBooking = !!(d && (d.hours_from === 'booking' || d.hours_from === 'setup-booking'));
  const locked = fromSetup || fromBooking;
  const day = (k) => (e) => setD((x) => ({ ...x, days: e.target.checked ? [...x.days, k] : x.days.filter((y) => y !== k) }));
  async function save(e) {
    e.preventDefault();
    setBusy(true); setErr(''); setSaved(false);
    try {
      const out = await api('PUT', '/me', { ...d, chat_invitees: d.chat_invitees });
      setD({ ...out.defaults, chat_invitees: (out.defaults.chat_invitees || []).join(', ') });
      setSaved(true);
    } catch (x) { setErr(x.message); }
    setBusy(false);
  }
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="dialog" role="dialog" aria-modal="true" aria-labelledby="def-title" onSubmit={save}>
        <div className="dialog-head">
          <h2 id="def-title">Your defaults</h2>
          <button type="button" className="x" aria-label="Close" onClick={onClose}>×</button>
        </div>
        {!d ? <p className="sub">Loading…</p> : (
          <>
            <p className="sub">Every new room of yours starts with these. Each room can still change them.</p>
            <div className="two">
              <label className="field">Your name, as customers see it<input maxLength={80} value={d.name} onChange={set('name')} /></label>
              <label className="field">Your role<input maxLength={80} placeholder="e.g. Account manager" value={d.role} onChange={set('role')} /></label>
            </div>
            <div className="two">
              <label className="field">Booking page<input type="url" placeholder="https://…" value={d.booking_url} onChange={set('booking_url')} /></label>
              <label className="field">Phone (optional)<input maxLength={40} value={d.phone} onChange={set('phone')} /></label>
            </div>
            <label className="field">Welcome note (the hero's note to the customer)<textarea rows={3} maxLength={600} value={d.welcome} onChange={set('welcome')} placeholder="e.g. Thanks for your time. Everything we talked about is here." /></label>
            <IntroVideo video={d.intro_video} onChange={(x) => setD((y) => ({ ...y, intro_video: x }))} />
            <fieldset className="hours">
              <legend>Agreement</legend>
              <label className="field">The Sign template customers sign when they accept
                <select value={d.sign_template || ''} onChange={set('sign_template')}>
                  <option value="">{signTemplates === null ? 'Loading…' : 'None yet'}</option>
                  {(signTemplates || []).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
                </select>
              </label>
              <p className="sub">{signTemplates && !signTemplates.length ? 'Make a template in Sign first (Templates → New), with the customer as its first signer.' : 'A room can use another one on its Price options block.'}{!d.sign_template ? ' Until you pick one, customers can\'t accept and sign your rooms.' : ''}</p>
            </fieldset>
            <fieldset className="hours">
              <legend>Working hours</legend>
              <p className="sub">Hot-signal tasks and customers' "Book a call" go to whoever is working, so the customer reaches someone who can answer.</p>
              {fromSetup ? <p className="notice">The Sales setup says where your hours come from{d.hours_from === 'setup-booking' ? ': your schedule in Booking' : ''}. Change it there.</p> : hasBooking ? (
                <div className="days">
                  <label className="chk"><input type="radio" name="hours_source" checked={d.hours_source === 'booking'} onChange={() => setD((x) => ({ ...x, hours_source: 'booking' }))} />My schedule in Booking</label>
                  <label className="chk"><input type="radio" name="hours_source" checked={d.hours_source !== 'booking'} onChange={() => setD((x) => ({ ...x, hours_source: 'own' }))} />These hours</label>
                </div>
              ) : null}
              {d.booking_missing ? <p className="notice bad">Booking has no schedule for {d.email} yet, so the hours below are used. Set your availability in Booking.</p> : null}
              {fromBooking ? <p className="sub"><strong>{d.hours_text}</strong> ({d.time_zone.replace(/_/g, ' ')}), from your default schedule in Booking, with its date overrides. Change them in Booking → Availability.</p> : (
                <>
                  <div className="days">{DAY_NAMES.map(([k, label]) => (
                    <label key={k} className="chk"><input type="checkbox" disabled={locked || d.hours_source === 'booking'} checked={d.days.includes(k)} onChange={day(k)} />{label}</label>
                  ))}</div>
                  <div className="three">
                    <label className="field">From<input type="time" disabled={locked || d.hours_source === 'booking'} value={d.start} onChange={set('start')} /></label>
                    <label className="field">To<input type="time" disabled={locked || d.hours_source === 'booking'} value={d.end} onChange={set('end')} /></label>
                    <label className="field">Time zone<select disabled={locked || d.hours_source === 'booking'} value={d.time_zone} onChange={set('time_zone')}>{zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}</select></label>
                  </div>
                </>
              )}
            </fieldset>
            <fieldset className="hours">
              <legend>Proposal email</legend>
              <p className="sub" id="fill-ins">What Send proposal starts with. Fill-ins: {FILL_INS.map((k) => `{${k}}`).join(', ')}. {'{offer}'} is the room's live discount, like "Free set-up if you accept by December 15"; a line with only an empty fill-in is left out.</p>
              <label className="field">Subject<input maxLength={200} value={d.proposal_subject} onChange={set('proposal_subject')} aria-describedby="fill-ins" /></label>
              <label className="field">Message<textarea rows={10} maxLength={4000} value={d.proposal_body} onChange={set('proposal_body')} aria-describedby="fill-ins" /></label>
              <p className="sub">{hasMail ? 'Send it from your email app, or from Deal rooms with replies coming to you.' : 'Deal rooms has no email set up here, so it opens in your email app.'} Leave both empty to go back to the standard text.</p>
            </fieldset>
            <fieldset className="hours">
              <legend>After a win</legend>
              <label className="chk"><input type="checkbox" checked={d.onboarding !== false} onChange={set('onboarding')} />Onboarding tab: the plan, files and who does what</label>
              <label className="chk"><input type="checkbox" checked={d.support_tab !== false} onChange={set('support_tab')} />Support tab: how to get help, and Ask support</label>
              <p className="sub">A won room gets the tabs that are on, next to the signed proposal. With both off it closes: the customer can still read it, get the signed copy and message the team. Each room can change this.</p>
            </fieldset>
            {chat ? (
              <fieldset className="hours">
                <legend>Chat</legend>
                <label className="chk"><input type="checkbox" checked={d.chat_on} onChange={set('chat_on')} />New rooms have a chat box</label>
                <label className="field">Also invite to each room's channels (emails)<input placeholder="e.g. alex@example.com, kim@example.com" value={d.chat_invitees} onChange={set('chat_invitees')} /></label>
              </fieldset>
            ) : null}
          </>
        )}
        {err ? <p className="notice bad" role="alert">{err}</p> : null}
        {saved ? <p className="notice good" role="status">Saved. New rooms start with these.</p> : null}
        <div className="dialog-foot">
          <button type="button" onClick={onClose}>Close</button>
          <button className="primary" disabled={busy || !d}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </div>
  );
}

function App() {
  const [adding, setAdding] = useState(false);
  const [sending, setSending] = useState(null);
  const closeSend = useCallback(() => setSending(null), []);
  const [mapping, setMapping] = useState(null);
  const closeMap = useCallback(() => setMapping(null), []);
  const [defaults, setDefaults] = useState(() => location.hash === '#defaults');
  const [teams, setTeams] = useState(false);
  const closeTeams = useCallback(() => setTeams(false), []);
  const [layouts, setLayouts] = useState(false);
  const closeLayouts = useCallback(() => setLayouts(false), []);
  const close = useCallback(() => setAdding(false), []);
  const closeDefaults = useCallback(() => { setDefaults(false); if (location.hash === '#defaults') history.replaceState(null, '', location.pathname + location.search); }, []);
  return (
    <>
      <SendFor.Provider value={setSending}><MapFor.Provider value={setMapping}>
        <Rooms onNew={() => setAdding(true)} onDefaults={() => setDefaults(true)} onTeams={() => setTeams(true)} onLayouts={() => setLayouts(true)} />
      </MapFor.Provider></SendFor.Provider>
      {sending ? <SendProposal roomId={sending.id} title={sending.title} api={api} onClose={closeSend} /> : null}
      {mapping ? <HeatMap roomId={mapping.id} title={mapping.title} company={mapping.company} api={api} onClose={closeMap} /> : null}
      {adding ? <NewRoom onClose={close} /> : null}
      {defaults ? <Defaults onClose={closeDefaults} /> : null}
      {teams ? <Teams onClose={closeTeams} /> : null}
      {layouts ? <Layouts onClose={closeLayouts} /> : null}
    </>
  );
}

createRoot(document.getElementById('app')).render(<App />);
