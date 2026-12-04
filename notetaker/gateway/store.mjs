// Every meeting and call the gateway has filed, in SQLite (node:sqlite): one
// row per item with the columns the lists filter and sort on, the item
// itself as JSON, and its transcript in a full-text index for search.
// state.json keeps only recent items; this keeps them all.
import { DatabaseSync } from 'node:sqlite';
import { localDigits } from './calls.mjs';

const SCHEMA = `
create table if not exists items (
  id text primary key,
  ws text not null,
  owner text not null,
  kind text not null,
  at text not null,
  ended integer not null default 0,
  contact_id text,
  contact_name text,
  digits text,
  direction text,
  outcome text,
  call_back text,
  score real,
  talk_s integer,
  duration_s integer,
  type text,
  title text,
  by_name text,
  status text,
  recorded integer not null default 0,
  share_sid text,
  hidden integer not null default 0,
  data text not null
);
create index if not exists items_ws_kind_at on items(ws, kind, at desc);
create index if not exists items_ws_owner_at on items(ws, owner, at desc);
create index if not exists items_ws_contact on items(ws, contact_id);
create index if not exists items_ws_digits on items(ws, digits);
create index if not exists items_share on items(share_sid);
create virtual table if not exists texts using fts5(body, tokenize = 'unicode61 remove_diacritics 2');
`;

// An item's columns. title: the title the lists show (the gateway's meetingTitle).
export function rowOf(ws, owner, b, title) {
  const call = b.kind === 'call';
  const person = b.contact?.type === 'person' ? b.contact.id : (call ? b.personId : null);
  return {
    id: b.id, ws, owner, kind: call ? 'call' : 'meeting',
    at: String(b.joinAt || b.createdAt || ''),
    ended: b.ended ? 1 : 0,
    contact_id: person || b.contact?.id || null,
    contact_name: b.contact?.name || b.guests?.[0]?.name || b.guests?.[0]?.email || null,
    digits: call ? localDigits(b.call?.customer) || null : null,
    direction: call ? b.call?.direction || null : null,
    outcome: b.progress?.outcome || null,
    call_back: b.progress?.callBack || null,
    score: Number.isFinite(b.score) ? b.score : null,
    talk_s: call ? Number(b.call?.talkS) || 0 : null,
    duration_s: Number(b.durationS) || 0,
    type: b.type || null,
    title: title || b.title || null,
    by_name: b.by || null,
    status: (call ? b.call?.status : b.ended?.status) || null,
    recorded: b.ended?.recorded && !b.expired ? 1 : 0,
    share_sid: b.share?.sid || null,
    hidden: b.hidden ? 1 : 0,
    data: JSON.stringify(b),
  };
}

const COLS = ['id', 'ws', 'owner', 'kind', 'at', 'ended', 'contact_id', 'contact_name', 'digits', 'direction', 'outcome', 'call_back', 'score', 'talk_s', 'duration_s', 'type', 'title', 'by_name', 'status', 'recorded', 'share_sid', 'hidden', 'data'];

// The sort columns the table may ask for.
export const SORTS = { when: 'at', contact: 'contact_name', call: 'direction', outcome: 'outcome', score: 'score', length: 'duration_s', seller: 'by_name', title: 'title', type: 'type' };
// Call views (the Calls tab's chips).
const CALL_VIEWS = {
  all: '',
  answered: "direction in ('out','in') and talk_s > 0",
  missed: "direction in ('out','in') and talk_s = 0",
  voicemail: "direction = 'voicemail'",
  scored: 'score is not null',
};

// Words of a search → an FTS5 query: each word as a prefix, all required.
export function ftsQuery(q) {
  const words = String(q || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return words.slice(0, 8).map((w) => `"${w}"*`).join(' ');
}

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal; pragma synchronous = normal; pragma busy_timeout = 2000; pragma temp_store = memory;');
  db.exec(SCHEMA);
  if (!db.prepare('pragma table_info(items)').all().some((c) => c.name === 'hidden')) {
    db.exec('alter table items add column hidden integer not null default 0');
  }
  const put = db.prepare(`insert into items (${COLS.join(', ')}) values (${COLS.map(() => '?').join(', ')})
    on conflict(id) do update set ${COLS.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`);
  const getOne = db.prepare('select ws, owner, data from items where id = ?');
  const del = db.prepare('delete from items where id = ?');
  const rowidOf = db.prepare('select rowid r from items where id = ?');
  const delText = db.prepare('delete from texts where rowid = ?');
  const addText = db.prepare('insert into texts (rowid, body) values (?, ?)');
  const parse = (r) => (r ? { ws: r.ws, owner: r.owner, b: JSON.parse(r.data) } : null);

  const store = {
    db,
    count: () => db.prepare('select count(*) n from items').get().n,
    put(ws, owner, b, title) {
      const r = rowOf(ws, owner, b, title);
      put.run(...COLS.map((c) => r[c]));
    },
    putMany(rows) {
      db.exec('begin');
      try { for (const [ws, owner, b, title] of rows) store.put(ws, owner, b, title); db.exec('commit'); } catch (e) { db.exec('rollback'); throw e; }
    },
    get: (id) => parse(getOne.get(id)),
    bySid: (sid) => parse(db.prepare('select ws, owner, data from items where share_sid = ?').get(sid)),
    remove(id) {
      const r = rowidOf.get(id);
      if (r) delText.run(r.r);
      del.run(id);
    },
    // An item's transcript (its lines' text), replacing any earlier one. The
    // item must be stored first.
    setText(id, lines) {
      const r = rowidOf.get(id);
      if (!r) return false;
      delText.run(r.r);
      const body = (lines || []).map((l) => String(l?.text || '')).filter(Boolean).join('\n');
      if (body) addText.run(r.r, body);
      return true;
    },
    hasText(id) {
      const r = rowidOf.get(id);
      return Boolean(r && db.prepare('select 1 from texts where rowid = ?').get(r.r));
    },

    // Earlier calls and meetings with a customer (by CRM person or number).
    // Hidden items only when they are `viewer`'s own.
    history(ws, { personId, digits, before = '', exclude = '', viewer = '' }) {
      if (!personId && !digits) return [];
      const where = ['ws = ?', '(contact_id = ? or digits = ?)', '(hidden = 0 or owner = ?)'];
      const args = [ws, personId || '\u0000', digits || '\u0000', viewer || '\u0000'];
      if (before) { where.push('at < ?'); args.push(before); }
      if (exclude) { where.push('id != ?'); args.push(exclude); }
      return db.prepare(`select ws, owner, data from items where ${where.join(' and ')} order by at desc limit 200`).all(...args).map(parse);
    },

    // Recorded calls older than `before` whose recordings are still kept.
    callsToExpire(before) {
      return db.prepare("select ws, owner, data from items where kind = 'call' and recorded = 1 and at < ? limit 500").all(before).map(parse);
    },

    // One page of a list.
    //   who: { ws, owner } for "mine"; { ws, team: { crm, calls, me, hiddenCalls,
    //        hiddenMeetings } } for the team: hidden items show only to their
    //        owner (me) and for the kinds the viewer may see hidden.
    //   kind: 'call' | 'meeting' | '' (both)
    //   q: words in the title, contact, number or transcript
    //   view: a call view (CALL_VIEWS); type: a meeting type
    //   f: column filters { contact, call, outcome, score, length, days, seller }
    page({ who, kind = '', q = '', view = 'all', type = '', f = {}, sort = 'when', desc = true, page = 1, size = 25 }) {
      const where = ['ws = ?', 'ended = 1'];
      const args = [who.ws];
      if (who.team) {
        const ors = [];
        if (who.team.crm) ors.push('contact_id is not null');
        if (who.team.calls) ors.push("kind = 'call'");
        if (!ors.length) return { rows: [], total: 0, page: 1, pages: 1 };
        where.push(`(${ors.join(' or ')})`);
        const shown = ['hidden = 0', 'owner = ?'];
        args.push(who.team.me || '\u0000');
        if (who.team.hiddenCalls) shown.push("kind = 'call'");
        if (who.team.hiddenMeetings) shown.push("kind = 'meeting'");
        where.push(`(${shown.join(' or ')})`);
      } else {
        where.push('owner = ?');
        args.push(who.owner);
      }
      if (kind) { where.push('kind = ?'); args.push(kind); }
      if (kind === 'call' && CALL_VIEWS[view]) where.push(CALL_VIEWS[view]);
      if (type) { where.push('type = ?'); args.push(type); }
      const like = (col, v) => { where.push(`${col} like ? escape '\\'`); args.push(`%${String(v).replace(/[\\%_]/g, (m) => `\\${m}`)}%`); };
      if (f.contact) {
        const d = String(f.contact).replace(/[^0-9]/g, '');
        if (d.length >= 3) { where.push("(contact_name like ? escape '\\' or digits like ?)"); args.push(`%${String(f.contact).replace(/[\\%_]/g, (m) => `\\${m}`)}%`, `%${d}%`); } else like('contact_name', f.contact);
      }
      if (f.call) { where.push('direction = ?'); args.push(f.call); }
      if (f.outcome) { where.push('outcome = ?'); args.push(f.outcome); }
      if (Number(f.score) > 0) { where.push('score >= ?'); args.push(Number(f.score)); }
      if (Number(f.length) > 0) { where.push('duration_s >= ?'); args.push(Number(f.length)); }
      if (Number(f.days) > 0) { where.push('at >= ?'); args.push(new Date(Date.now() - Number(f.days) * 86_400_000).toISOString()); }
      if (f.seller) like('by_name', f.seller);
      const fts = ftsQuery(q);
      if (fts) {
        const text = String(q).trim();
        const d = text.replace(/[^0-9]/g, '');
        where.push(`(rowid in (select rowid from texts where texts match ?) or title like ? escape '\\' or contact_name like ? escape '\\'${d.length >= 3 ? ' or digits like ?' : ''})`);
        const pat = `%${text.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        args.push(fts, pat, pat);
        if (d.length >= 3) args.push(`%${d}%`);
      }
      const col = SORTS[sort] || 'at';
      const order = `${col} ${desc ? 'desc' : 'asc'} nulls last, at desc`;
      const sql = where.join(' and ');
      const total = db.prepare(`select count(*) n from items where ${sql}`).get(...args).n;
      size = Math.min(100, Math.max(5, Math.round(Number(size)) || 25));
      const pages = Math.max(1, Math.ceil(total / size));
      page = Math.min(pages, Math.max(1, Math.round(Number(page)) || 1));
      const rows = db.prepare(`select ws, owner, data from items where ${sql} order by ${order} limit ? offset ?`).all(...args, size, (page - 1) * size).map(parse);
      return { rows, total, page, pages, size };
    },

  };
  return store;
}
