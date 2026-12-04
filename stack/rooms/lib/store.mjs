// Rooms on disk, one folder each under <dir>/rooms/<id>/:
//   room.json         the room: draft page (blocks), its link, people, files
//   v<N>.json         each published version, as the customer sees it
//   files/<file id>   uploaded PDFs, videos and images
//   events-YYYY-MM.jsonl  visits, time on each block, files opened
// Team templates are <dir>/templates/<id>.json.
// Writes replace whole files atomically; one process owns the folder.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanPage, fromContent, labels, ContentError, DESIGN_KEYS, SLOTS } from './blocks.mjs';
import { BUILT_IN, pageFrom } from './templates.mjs';
import { writeJson } from './files.mjs';

export { ContentError };

const hex = (n) => crypto.randomBytes(n).toString('hex');
// A page with its file ids replaced by the ones in `ids`.
const withFiles = (page, ids) => (Object.keys(ids).length
  ? JSON.parse(Object.entries(ids).reduce((s, [a, b]) => s.split(JSON.stringify(a)).join(JSON.stringify(b)), JSON.stringify(page)))
  : page);
const token = () => crypto.randomBytes(24).toString('base64url');
const PURPOSES = ['read', 'procurement'];
// The tabs a PDF can belong to; a PDF without one shows on every tab.
export const FILE_TABS = ['onboarding', 'support'];
const EVENT_TYPES = new Set(['open', 'section', 'file', 'leave', 'page', 'click', 'depth']);
const CLICK_KINDS = new Set(['button', 'link', 'file', 'question', 'field']);
// Clicks kept per room for the heat map: the latest ones.
const MAX_CLICKS = 5000;
const KINDS = ['pdf', 'video', 'image'];
export const TABS = ['proposal', 'onboarding', 'support'];
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Names of the fixed parts of rooms saved with `content` fields.
const OLD_SECTIONS = { hero: 'Top of the room', next: 'Next step', fit: 'Why this fits', price: 'Price', people: 'People', files: 'Files', faq: 'Questions' };

// What the room list can be sorted by.
const SORTS = {
  updated: (r) => r.updated_at,
  title: (r) => r.title,
  company: (r) => r.company,
  status: (r) => ({ draft: 0, live: 1, archived: 2 })[r.status],
  owner: (r) => r.owner.name || r.owner.email,
  people: (r) => r.people.filter((p) => !p.revoked_at).length,
};

// A room or version with a `content` object and `video` becomes one with a
// page of blocks and the video among its files.
function upgrade(x) {
  if (!x.page) x.page = fromContent(x.content || {}, x.owner || {}, x.video || null);
  if (x.video) x.files = [...(x.files || []), { ...x.video, kind: 'video' }];
  delete x.content;
  delete x.video;
  return x;
}


const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const cleanName = (v, where, max = 120) => {
  const s = String(v ?? '').trim();
  if (!s) throw new ContentError(`${where} is required`);
  if (s.length > max) throw new ContentError(`${where}: at most ${max} characters`);
  return s;
};

// A file click's label cut to the file's title: drops a repeat of the title
// and the "PDF · size" that follows it.
export function fileLabel(label) {
  const s = String(label || '');
  for (let i = s.indexOf(' '); i > 0; i = s.indexOf(' ', i + 1)) {
    const a = s.slice(0, i);
    const b = s.slice(i + 1);
    if (b.startsWith(a) || (b.length >= 3 && a.startsWith(b))) return a;
  }
  return s;
}

// Adds one event to a room's activity totals.
function add(t, e) {
  if (e.type === 'open' || e.type === 'leave') {
    const p = t.people[e.person] || (t.people[e.person] = { visits: 0, last_visit: null, device: null, ms: 0 });
    if (e.type === 'open') {
      p.visits += 1;
      p.last_visit = e.at;
      if (e.device) p.device = e.device;
    } else {
      p.ms += e.ms || 0;
    }
  }
  if (e.type === 'section') {
    t.sections[e.section] = (t.sections[e.section] || 0) + (e.ms || 0);
    const ps = t.personSections[e.person] || (t.personSections[e.person] = {});
    ps[e.section] = (ps[e.section] || 0) + (e.ms || 0);
  }
  if (e.type === 'page') {
    const f = t.pages[e.file] || (t.pages[e.file] = {});
    f[e.page] = (f[e.page] || 0) + (e.ms || 0);
  }
  if (e.type === 'file') t.files[e.file] = (t.files[e.file] || 0) + 1;
  if (e.type === 'click') {
    const label = e.kind === 'file' ? fileLabel(e.label) : e.label;
    t.clicks.push({ section: e.section, x: e.x, y: e.y, person: e.person, ...(e.kind ? { kind: e.kind } : {}), ...(label ? { label } : {}) });
    if (t.clicks.length > MAX_CLICKS) t.clicks.splice(0, t.clicks.length - MAX_CLICKS);
  }
  if (e.type === 'depth') {
    const had = t.depth[e.view];
    if (!had || e.n > had.n) t.depth[e.view] = { person: e.person, section: e.section, n: e.n };
  }
}

// For each tab customers see in version `v`, the share of visits that got
// to each of its blocks, from each visit's furthest block.
function scrolled(v, views, label) {
  if (!v) return [];
  const tabs = [['proposal', v.page], ...(v.phase === 'onboarding' ? Object.entries(v.pages || {}).filter(([, pg]) => pg) : [])];
  return tabs.map(([tab, pg]) => {
    const ids = (pg.content || []).map((b) => b.props.id);
    const reached = views.map((d) => ids.indexOf(d.section)).filter((i) => i >= 0);
    return { tab, visits: reached.length, blocks: reached.length ? ids.map((sid, i) => ({ section: sid, label: label(sid), reached: Math.round((100 * reached.filter((x) => x >= i).length) / reached.length) })) : [] };
  }).filter((x) => x.visits);
}

// A page's blocks and its tabs' blocks, by id: their names.
const allLabels = (x) => Object.assign({}, ...Object.values((x && x.pages) || {}).filter(Boolean).map(labels), labels(x.page));

// How a room's deal ended: 'won' (signed, or marked won), 'lost', or ''.
export function outcomeOf(r) {
  if (r.outcome) return r.outcome;
  return r.won_at || (r.deal && r.deal.status === 'signed') ? 'won' : '';
}

export function makeStore({ dir, now = () => new Date() }) {
  const root = path.join(dir, 'rooms');
  const tdir = path.join(dir, 'templates');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(tdir, { recursive: true });
  const team = new Map();
  for (const f of fs.readdirSync(tdir).filter((x) => x.endsWith('.json'))) {
    try { const t = readJson(path.join(tdir, f)); team.set(t.id, t); } catch { /* a broken file */ }
  }
  const rooms = new Map();
  const tokens = new Map();
  // Activity totals per room, read from its event files once, then kept up
  // to date as events arrive.
  const totals = new Map();

  for (const id of fs.readdirSync(root)) {
    const f = path.join(root, id, 'room.json');
    if (!fs.existsSync(f)) continue;
    let r;
    try { r = readJson(f); } catch (e) { console.error(`${new Date().toISOString()} room ${id}: room.json can't be read, so the room is left out: ${e.message}`); continue; }
    if (!r || !r.id || !Array.isArray(r.people)) { console.error(`${new Date().toISOString()} room ${id}: room.json isn't a room, so it's left out`); continue; }
    if (!r.page) { upgrade(r); writeJson(f, r); }
    if (!r.token) { r.token = token(); writeJson(f, r); }
    rooms.set(r.id, r);
    tokens.set(r.token, { room: r.id });
    for (const p of r.people) if (p.token) tokens.set(p.token, { room: r.id, person: p.id });
  }

  const at = () => now().toISOString();
  const folder = (id) => path.join(root, id);

  // Copies a team template's images and videos into a room, once per
  // template file; returns the template's file ids mapped to the room's.
  const takeTemplateFiles = (t, r, by) => {
    const ids = {};
    for (const f of (t && t.files) || []) {
      const from = `${t.id}/${f.id}`;
      const had = r.files.find((x) => x.from === from);
      if (had) { ids[f.id] = had.id; continue; }
      const src = path.join(tdir, t.id, f.id);
      if (!fs.existsSync(src)) continue;
      const fid = hex(6);
      fs.mkdirSync(path.join(folder(r.id), 'files'), { recursive: true });
      fs.copyFileSync(src, path.join(folder(r.id), 'files', fid));
      r.files.push({ id: fid, kind: f.kind, title: f.title, name: f.name, size: f.size, ...(f.mime ? { mime: f.mime } : {}), from, uploaded_at: at(), uploaded_by: by });
      ids[f.id] = fid;
    }
    return ids;
  };
  const save = (r) => writeJson(path.join(folder(r.id), 'room.json'), r);

  function must(id) {
    const r = rooms.get(id);
    if (!r) throw new ContentError('There\'s no such room.');
    return r;
  }

  // Copies the room's design (the proposal page's Design settings) onto each
  // tab's page.
  function shareDesign(r) {
    const design = r.page.root.props;
    for (const pg of Object.values(r.pages || {})) {
      const props = { ...pg.root.props };
      for (const k of DESIGN_KEYS) { if (design[k] === undefined) delete props[k]; else props[k] = design[k]; }
      pg.root = { props };
    }
  }

  function touch(r, by) {
    r.updated_at = at();
    r.updated_by = by;
    r.draft_changed = true;
    save(r);
    return r;
  }

  return {
    list() {
      return [...rooms.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    },

    // Changes room data that isn't the page (deal link, chat, plan, signing)
    // without marking the draft as changed.
    edit(id, fn) {
      const r = must(id);
      const out = fn(r);
      save(r);
      return out === undefined ? r : out;
    },

    // The room a Chat channel belongs to.
    byChannel(channelId) {
      for (const r of rooms.values()) if (r.chat && (r.chat.channel_id === channelId || r.chat.team_channel_id === channelId)) return r;
      return null;
    },

    // Appends one line to a room's log file (chat messages, plan changes).
    appendLog(id, name, entry) {
      must(id);
      fs.appendFileSync(path.join(folder(id), `${name}.jsonl`), JSON.stringify({ at: at(), ...entry }) + '\n', { mode: 0o600 });
    },
    readLog(id, name, { after = '', limit = 500 } = {}) {
      const f = path.join(folder(id), `${name}.jsonl`);
      if (!fs.existsSync(f)) return [];
      const out = [];
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue;
        try { const e = JSON.parse(line); if (!after || e.at > after) out.push(e); } catch { /* a torn line */ }
      }
      return out.slice(-limit);
    },
    now: at,

    // One page of rooms matching every word of q in the title, company,
    // owner or the customer's people; status 'open' means draft or live.
    // Column filters: title, company and by (owner name or email) contain
    // the text; people is "0" (nobody) or a minimum; updated is the last N
    // days ("1", "7", "30", "90") or "older" (over 90 days).
    // Sorted by sort (updated, title, company, status, owner, people) in
    // dir (asc or desc); newest change first by default.
    search({ q = '', status = '', owner = '', offset = 0, limit = 25, sort = 'updated', dir = '', title = '', company = '', by = '', people = '', updated = '' } = {}) {
      const words = String(q).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
      const who = String(owner).toLowerCase();
      const has = (v, t) => !t || String(v || '').toLowerCase().includes(String(t).toLowerCase().trim());
      const days = { 1: 1, 7: 7, 30: 30, 90: 90 }[updated];
      const cut = days || updated === 'older' ? new Date(now().getTime() - (days || 90) * 86400_000).toISOString() : '';
      const min = people === '' || people == null ? null : Number(people);
      const hits = this.list().filter((r) => {
        if (r.kind === 'layout') return false;
        if (status === 'won' || status === 'lost' ? outcomeOf(r) !== status : status === 'open' ? r.status === 'archived' : status && r.status !== status) return false;
        if (who && r.owner.email !== who) return false;
        if (!has(r.title, title) || !has(r.company, company) || !(has(r.owner.name, by) || has(r.owner.email, by))) return false;
        if (min !== null && Number.isFinite(min)) {
          const n = r.people.filter((p) => !p.revoked_at).length;
          if (min === 0 ? n !== 0 : n < min) return false;
        }
        if (cut && (days ? r.updated_at < cut : r.updated_at >= cut)) return false;
        if (!words.length) return true;
        const text = [r.title, r.company, r.owner.name, r.owner.email, ...r.people.filter((p) => !p.revoked_at).flatMap((p) => [p.name, p.email])].join(' ').toLowerCase();
        return words.every((w) => text.includes(w));
      });
      const key = SORTS[sort] ? sort : 'updated';
      const down = dir ? dir === 'desc' : key === 'updated';
      if (key !== 'updated' || !down) {
        const v = SORTS[key];
        hits.sort((a, b) => {
          const x = v(a);
          const y = v(b);
          const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'en', { sensitivity: 'base', numeric: true });
          return (down ? -c : c) || b.updated_at.localeCompare(a.updated_at);
        });
      }
      const start = Math.max(0, Math.floor(Number(offset) || 0));
      const n = Math.min(100, Math.max(1, Math.floor(Number(limit) || 25)));
      return { total: hits.length, rooms: hits.slice(start, start + n), next_offset: start + n < hits.length ? start + n : null };
    },

    get(id) { return rooms.get(id) || null; },

    // The team's layouts: rooms that hold the Onboarding and Support pages
    // won rooms start from, one for the team (layout_for null) and one per
    // template that has its own. Never published or listed.
    layouts() {
      return [...rooms.values()].filter((r) => r.kind === 'layout');
    },
    // The layout made for template `tid`, or the team's own with no tid.
    layout(tid = null) {
      return this.layouts().find((r) => (r.layout_for || null) === (tid || null)) || null;
    },
    // The layout a room made from template `tid` starts its tabs from.
    layoutFor(tid) {
      return (tid && this.layout(tid)) || this.layout(null);
    },
    // A new layout; with `fromId` (another layout), that layout's files come
    // with it, under the same ids, for `pages` copied from it.
    makeLayout(pages, owner, by, tid = null, fromId = null) {
      if (this.layout(tid)) throw new ContentError('That layout already exists.');
      const t = tid ? this.template(tid) : null;
      if (tid && !t) throw new ContentError(`There's no template "${tid}".`);
      const r = this.create({ title: t ? `Onboarding and Support layouts: ${t.name}` : 'Onboarding and Support layouts', company: '{company}', owner, page: { content: [] } }, by);
      r.kind = 'layout';
      if (tid) r.layout_for = tid;
      const from = fromId ? must(fromId) : null;
      for (const f of (from && from.files) || []) {
        const src = path.join(folder(from.id), 'files', f.id);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(folder(r.id), 'files', f.id));
        r.files.push({ ...f, uploaded_at: at() });
      }
      return this.startOnboarding(r.id, pages, by);
    },

    // A copy of one of its layout's pages for a room, with the images and
    // videos it shows and the layout's PDFs for that tab copied into the
    // room (once per layout file).
    layoutPage(roomId, tab) {
      const r = must(roomId);
      const l = this.layoutFor(r.template);
      const page = l && l.pages && l.pages[tab];
      if (!page) return null;
      const shown = JSON.stringify(page);
      const ids = {};
      const media = (x) => (x.kind === 'image' || x.kind === 'video') && shown.includes(`"${x.id}"`);
      const pdf = (x) => x.kind === 'pdf' && (x.tab || 'onboarding') === tab;
      for (const f of l.files.filter((x) => media(x) || pdf(x))) {
        const from = `layout/${l.id}/${f.id}`;
        const had = r.files.find((x) => x.from === from || x.from === `layout/${f.id}`);
        if (had) { ids[f.id] = had.id; continue; }
        const src = path.join(folder(l.id), 'files', f.id);
        if (!fs.existsSync(src)) continue;
        const fid = hex(6);
        fs.mkdirSync(path.join(folder(r.id), 'files'), { recursive: true });
        fs.copyFileSync(src, path.join(folder(r.id), 'files', fid));
        r.files.push({ ...f, id: fid, from, ...(f.kind === 'pdf' ? { tab } : {}), uploaded_at: at() });
        ids[f.id] = fid;
      }
      if (Object.keys(ids).length) save(r);
      return withFiles(structuredClone(page), ids);
    },

    // Deletes a template's own layout; rooms keep their copies.
    removeLayout(tid) {
      const l = tid ? this.layout(tid) : null;
      if (!l) return;
      rooms.delete(l.id);
      tokens.delete(l.token);
      fs.rmSync(folder(l.id), { recursive: true, force: true });
    },

    // A new draft room, its page from `page`, or else from a template
    // (built-in or team; the Proposal template when none is named).
    create({ title, company, crm_company_id, crm_opportunity_id, owner, page, template }, by) {
      const tpl = page ? null : this.template(template || 'proposal');
      if (!page && !tpl) throw new ContentError(`There's no template "${template}".`);
      const own = { email: cleanName(owner.email, 'owner email').toLowerCase(), name: cleanName(owner.name || owner.email, 'owner name') };
      const r = {
        id: hex(16),
        title: cleanName(title, 'title'),
        company: cleanName(company, 'company'),
        ...(crm_company_id ? { crm_company_id: String(crm_company_id) } : {}),
        ...(crm_opportunity_id ? { crm_opportunity_id: String(crm_opportunity_id) } : {}),
        owner: own,
        status: 'draft',
        version: 0,
        token: token(),
        draft_changed: true,
        page: null,
        ...(tpl ? { template: tpl.id } : {}),
        files: [],
        people: [],
        created_at: at(),
        created_by: by,
        updated_at: at(),
        updated_by: by,
      };
      fs.mkdirSync(path.join(folder(r.id), 'files'), { recursive: true });
      tokens.set(r.token, { room: r.id });
      const fresh = page || withFiles(pageFrom(tpl, { owner: own, company: r.company }), takeTemplateFiles(tpl, r, by));
      r.page = cleanPage(fresh, r.files);
      rooms.set(r.id, r);
      save(r);
      return r;
    },

    // Title, company and the whole page; the page is checked and cleaned.
    // `tab` picks which page: the proposal (the room's own page), or, once
    // the room is an onboarding room, its onboarding or support page. The
    // proposal is locked then. Design settings changed on any tab are the
    // room's, shared by every page.
    // `template` records the template the proposal page came from, so the
    // room's tabs start from that template's layout.
    update(id, { title, company, page, content, tab = 'proposal', template }, by) {
      const r = must(id);
      if (r.status === 'archived') throw new ContentError('This room is archived.');
      if (content !== undefined && page === undefined) throw new ContentError('Send the room\'s page as `page`: { root: { props }, content: [blocks] }.');
      if (!TABS.includes(tab)) throw new ContentError(`There's no "${tab}" tab.`);
      if (page !== undefined && tab !== 'proposal' && !(r.pages || {})[tab]) throw new ContentError(`This room has no ${tab === 'support' ? 'Support' : 'Onboarding'} tab.`);
      if (page !== undefined && tab === 'proposal' && r.phase === 'onboarding') throw new ContentError('The proposal was signed and doesn\'t change. Edit the Onboarding or Support tab.');
      const next = page !== undefined ? cleanPage(page, r.files) : null;
      if (title !== undefined) r.title = cleanName(title, 'title');
      if (company !== undefined) r.company = cleanName(company, 'company');
      if (next && tab === 'proposal') r.page = next;
      if (template && tab === 'proposal' && r.kind !== 'layout' && this.template(template)) r.template = template;
      if (template !== undefined && !next && title === undefined && company === undefined) { save(r); return r; }
      if (next && tab !== 'proposal') {
        // Design settings changed on a tab become the room's design.
        const before = r.pages[tab].root.props;
        const changed = DESIGN_KEYS.filter((k) => next.root.props[k] !== undefined && next.root.props[k] !== before[k]);
        if (changed.length) r.page = { ...r.page, root: { props: { ...r.page.root.props, ...Object.fromEntries(changed.map((k) => [k, next.root.props[k]])) } } };
        r.pages = { ...r.pages, [tab]: next };
      }
      if (next) shareDesign(r);
      return touch(r, by);
    },

    // An Onboarding or Support page drafted before the win.
    addTab(id, tab, page) {
      const r = must(id);
      r.pages = { ...(r.pages || {}), [tab]: cleanPage(page, r.files) };
      shareDesign(r);
      save(r);
      return r;
    },

    // The room becomes the customer's onboarding room: the proposal stays as
    // it was, and onboarding and support pages are added.
    // `pages` is { onboarding?, support? }; a tab the room already has is kept.
    startOnboarding(id, pages, by) {
      const r = must(id);
      r.phase = 'onboarding';
      r.onboarding_at = r.onboarding_at || at();
      const next = { ...(r.pages || {}) };
      for (const [k, pg] of Object.entries(pages)) if (pg && !next[k]) next[k] = cleanPage(pg, r.files);
      r.pages = next;
      shareDesign(r);
      r.updated_at = at();
      r.updated_by = by;
      save(r);
      return r;
    },

    // The next version is the last published one with `pages` as its tabs,
    // shown to customers; the draft stays as it is. null if never published.
    showTabs(id, pages, by) {
      const r = must(id);
      const last = r.version ? this.version(id, r.version) : null;
      if (!last) return null;
      const text = JSON.stringify(pages);
      const had = new Set(last.files.map((f) => f.id));
      const tabPdf = (f) => f.kind === 'pdf' && String(f.from || '').startsWith('layout/') && pages[f.tab || 'onboarding'];
      const v = {
        ...last, version: r.version + 1, at: at(), by, note: '', phase: 'onboarding', pages,
        files: [...last.files, ...r.files.filter((f) => !had.has(f.id) && (text.includes(`"${f.id}"`) || tabPdf(f)))],
      };
      writeJson(path.join(folder(r.id), `v${v.version}.json`), v);
      r.version = v.version;
      r.published_at = v.at;
      r.published_by = by;
      save(r);
      return v;
    },

    // Opens an archived room again (live if it was ever published).
    reopen(id, by) {
      const r = must(id);
      r.status = r.version ? 'live' : 'draft';
      if (r.outcome === 'lost') { delete r.outcome; delete r.outcome_at; }
      delete r.archived_at;
      delete r.archived_by;
      r.updated_at = at();
      r.updated_by = by;
      save(r);
      return r;
    },

    // Changes the room-wide design and blocks' Look without sending the whole
    // page: design is {key: value} from DESIGN_KEYS, blocks is [{block_id,
    // look}]; a null value clears a setting. Checked like any page.
    style(id, { design = {}, blocks = [] } = {}, by) {
      const r = must(id);
      if (r.status === 'archived') throw new ContentError('This room is archived.');
      const page = structuredClone(r.page);
      const root = page.root.props;
      for (const [k, v] of Object.entries(design || {})) {
        if (!DESIGN_KEYS.includes(k)) throw new ContentError(`"${k}" isn't a design setting (settings: ${DESIGN_KEYS.join(', ')}).`);
        if (v === null) delete root[k]; else root[k] = v;
      }
      const find = (list, bid) => {
        for (const b of list || []) {
          if (b.props.id === bid) return b;
          for (const k of SLOTS[b.type] || []) { const hit = find(b.props[k], bid); if (hit) return hit; }
        }
        return null;
      };
      for (const { block_id: bid, look } of Array.isArray(blocks) ? blocks : []) {
        const b = find(page.content, bid);
        if (!b) throw new ContentError(`There's no block "${bid}" in this room (block ids are in room_get).`);
        if (b.type === 'hero' || b.type === 'spacer') throw new ContentError(`A ${b.type} block has no Look; change its own fields with room_update.`);
        const next = { ...(b.props.look || {}) };
        for (const [k, v] of Object.entries(look || {})) { if (v === null) delete next[k]; else next[k] = v; }
        b.props.look = next;
      }
      r.page = cleanPage(page, r.files);
      shareDesign(r);
      return touch(r, by);
    },

    // --- templates ---------------------------------------------------------

    // Built-in templates, then the team's, newest first.
    templates() {
      return [
        ...BUILT_IN.map((t) => ({ id: t.id, name: t.name, about: t.about, team: false, blocks: t.blocks.map(([type]) => type) })),
        ...[...team.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
          .map((t) => ({ id: t.id, name: t.name, about: t.about, team: true, blocks: t.page.content.map((b) => b.type), created_by: t.created_by, created_at: t.created_at })),
      ];
    },

    template(id) {
      return BUILT_IN.find((t) => t.id === id) || team.get(id) || null;
    },

    // A fresh page from a template for this room's owner and company. A team
    // template's pictures are copied into the room first.
    templatePage(tid, roomId, by) {
      const t = this.template(tid);
      if (!t) throw new ContentError(`There's no template "${tid}".`);
      const r = must(roomId);
      const ids = takeTemplateFiles(t, r, by);
      if (Object.keys(ids).length) save(r);
      return cleanPage(withFiles(pageFrom(t, { owner: r.owner, company: r.company }), ids), r.files);
    },

    // Saves a page as a team template, without its contact person. With
    // `room`, the images and videos the page shows are copied with it.
    saveTemplate({ name, about, page, room }, by) {
      const src = room ? must(room) : null;
      const media = src ? src.files.filter((f) => f.kind === 'image' || f.kind === 'video') : [];
      const clean = cleanPage(page, media);
      for (const k of ['contact_name', 'contact_role', 'contact_email', 'booking_url']) delete clean.root.props[k];
      if (team.size >= 200) throw new ContentError('The team has 200 templates. Delete some first.');
      const shown = JSON.stringify(clean);
      const used = media.filter((f) => shown.includes(`"${f.id}"`));
      const t = {
        id: `t-${hex(4)}`, name: cleanName(name, 'name', 60), about: about ? String(about).trim().slice(0, 200) : '', page: clean,
        ...(used.length ? { files: used.map((f) => ({ id: f.id, kind: f.kind, title: f.title, name: f.name, size: f.size, ...(f.mime ? { mime: f.mime } : {}) })) } : {}),
        created_by: by, created_at: at(),
      };
      if (used.length) {
        fs.mkdirSync(path.join(tdir, t.id), { recursive: true });
        for (const f of used) fs.copyFileSync(path.join(folder(src.id), 'files', f.id), path.join(tdir, t.id, f.id));
      }
      writeJson(path.join(tdir, `${t.id}.json`), t);
      team.set(t.id, t);
      return t;
    },

    removeTemplate(id) {
      if (!team.has(id)) throw new ContentError(BUILT_IN.some((t) => t.id === id) ? 'Built-in templates can\'t be deleted.' : 'There\'s no such template.');
      fs.rmSync(path.join(tdir, `${id}.json`), { force: true });
      fs.rmSync(path.join(tdir, id), { recursive: true, force: true });
      team.delete(id);
      this.removeLayout(id);
    },

    addPerson(id, { name, email, crm_person_id }, by) {
      const r = must(id);
      const mail = email ? String(email).trim().toLowerCase() : undefined;
      if (mail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new ContentError(`"${email}" isn't an email address`);
      if (mail && r.people.some((p) => !p.revoked_at && p.email === mail)) throw new ContentError(`${mail} is already on this room's People list.`);
      const p = {
        id: hex(4), name: cleanName(name, 'name', 100), ...(mail ? { email: mail } : {}),
        ...(crm_person_id ? { crm_person_id: String(crm_person_id) } : {}),
        added_at: at(), added_by: by, seen_version: 0,
      };
      r.people.push(p);
      r.updated_at = at();
      save(r);
      return p;
    },

    revokePerson(id, pid, by) {
      const r = must(id);
      const p = r.people.find((x) => x.id === pid);
      if (!p) throw new ContentError('There\'s no such person in this room.');
      if (!p.revoked_at) {
        p.revoked_at = at();
        p.revoked_by = by;
        if (p.token) tokens.delete(p.token);
        save(r);
      }
      return p;
    },

    // A new room link; the old one stops working.
    resetLink(id) {
      const r = must(id);
      tokens.delete(r.token);
      r.token = token();
      tokens.set(r.token, { room: r.id });
      save(r);
      return r;
    },

    // Files customers send from the room: kept apart from the room's own
    // files, so they never appear on the page for anyone else.
    uploadPath(id, uid) {
      const d = path.join(folder(id), 'uploads');
      fs.mkdirSync(d, { recursive: true });
      return path.join(d, String(uid).replace(/[^A-Za-z0-9]/g, ''));
    },
    addUpload(id, meta) {
      const r = must(id);
      const u = { id: hex(6), at: at(), ...meta };
      r.uploads = [...(r.uploads || []), u];
      save(r);
      return u;
    },

    // A file the room keeps for its deal (quote, signed copy).
    dealPath(id, name) {
      const d = path.join(folder(id), 'deal');
      fs.mkdirSync(d, { recursive: true });
      return path.join(d, String(name).replace(/[^A-Za-z0-9._-]/g, '_'));
    },

    // Where a new upload goes, before addFile records it.
    filePath(id, fid) { return path.join(folder(id), 'files', fid); },
    newFileId: () => hex(6),

    // A PDF with `tab` (onboarding or support) shows only on that tab.
    addFile(id, { fid, kind, title, purpose, name, size, mime, tab }, by) {
      const r = must(id);
      if (!KINDS.includes(kind)) throw new ContentError('Only PDFs, MP4 videos and images can be added.');
      const meta = { id: fid, kind, title: cleanName(title || name, 'title'), name: String(name || '').slice(0, 200), size, uploaded_at: at(), uploaded_by: by };
      if (kind === 'pdf') meta.purpose = PURPOSES.includes(purpose) ? purpose : 'read';
      if (kind === 'pdf' && FILE_TABS.includes(tab)) meta.tab = tab;
      if (kind === 'image') meta.mime = IMAGE_TYPES.includes(mime) ? mime : 'image/png';
      r.files.push(meta);
      return { file: meta, room: touch(r, by) };
    },

    // `tab` null or '' shows the PDF on every tab.
    updateFile(id, fid, { title, purpose, tab }, by) {
      const r = must(id);
      const f = r.files.find((x) => x.id === fid);
      if (!f) throw new ContentError('There\'s no such file in this room.');
      if (title !== undefined) f.title = cleanName(title, 'title');
      if (purpose !== undefined && f.kind === 'pdf') f.purpose = PURPOSES.includes(purpose) ? purpose : 'read';
      if (tab !== undefined && f.kind === 'pdf') {
        if (tab && !FILE_TABS.includes(tab)) throw new ContentError('A file\'s tab is onboarding or support (or none, for every tab).');
        if (tab) f.tab = tab; else delete f.tab;
      }
      return touch(r, by);
    },

    removeFile(id, fid, by) {
      const r = must(id);
      if (!r.files.some((x) => x.id === fid)) throw new ContentError('There\'s no such file in this room.');
      r.files = r.files.filter((x) => x.id !== fid);
      r.page = cleanPage(r.page, r.files);
      return touch(r, by);
    },

    moveFile(id, fid, to) {
      const r = must(id);
      const i = r.files.findIndex((x) => x.id === fid);
      if (i < 0) throw new ContentError('There\'s no such file in this room.');
      const j = Math.max(0, Math.min(r.files.length - 1, to));
      r.files.splice(j, 0, r.files.splice(i, 1)[0]);
      save(r);
      return r;
    },

    // Freezes the draft, tabs included, as the next version: customers see
    // the Onboarding and Support tabs once the room is won.
    publish(id, note, by) {
      const r = must(id);
      if (r.kind === 'layout') throw new ContentError('The team layout isn\'t published: won rooms start from it.');
      if (r.status === 'archived') throw new ContentError('This room is archived.');
      if (!r.page.content.length) throw new ContentError('Add at least one block before publishing.');
      const text = JSON.stringify([r.page, r.pages || {}]);
      const used = new Set(r.files.filter((f) => text.includes(`"${f.id}"`)).map((f) => f.id));
      const v = {
        version: r.version + 1, at: at(), by, note: note ? String(note).trim().slice(0, 300) : '',
        title: r.title, company: r.company, owner: r.owner, page: r.page,
        ...(r.phase === 'onboarding' ? { phase: 'onboarding' } : {}),
        ...(r.pages ? { pages: r.pages } : {}),
        files: r.files.filter((f) => f.kind === 'pdf' || used.has(f.id)),
      };
      writeJson(path.join(folder(r.id), `v${v.version}.json`), v);
      r.version = v.version;
      r.status = 'live';
      r.draft_changed = false;
      r.published_at = v.at;
      r.published_by = by;
      r.updated_at = v.at;
      save(r);
      return v;
    },

    // Puts the draft back to the last published version: the page, the
    // tabs once published, the title, the company and the published PDFs.
    discard(id, by) {
      const r = must(id);
      if (r.kind === 'layout') throw new ContentError('A tab layout isn\'t published, so there\'s no published version to go back to.');
      if (r.status === 'archived') throw new ContentError('This room is archived.');
      if (!r.version) throw new ContentError('This room hasn\'t been published yet, so there\'s no published version to go back to.');
      if (!r.draft_changed) throw new ContentError('There are no unpublished changes.');
      const v = this.version(id, r.version);
      if (!v) throw new ContentError('The published version can\'t be found.');
      if (r.phase === 'onboarding' && !v.pages) throw new ContentError('The Onboarding and Support tabs haven\'t been published yet, so there\'s no published version of them to go back to.');
      const shown = new Set(v.files.map((f) => f.id));
      r.files = [...structuredClone(v.files), ...r.files.filter((f) => !shown.has(f.id) && f.kind !== 'pdf')];
      r.page = cleanPage(structuredClone(v.page), r.files);
      if (v.pages) r.pages = structuredClone(v.pages);
      r.title = v.title;
      r.company = v.company;
      r.draft_changed = false;
      r.updated_at = at();
      r.updated_by = by;
      save(r);
      return r;
    },

    archive(id, by) {
      const r = must(id);
      r.status = 'archived';
      r.archived_at = at();
      r.archived_by = by;
      save(r);
      return r;
    },

    version(id, n) {
      const f = path.join(folder(id), `v${n}.json`);
      return fs.existsSync(f) ? upgrade(readJson(f)) : null;
    },

    versions(id) {
      const r = must(id);
      const out = [];
      for (let n = r.version; n >= 1; n--) {
        const v = this.version(id, n);
        if (v) out.push({ version: v.version, at: v.at, by: v.by, note: v.note });
      }
      return out;
    },

    // A live room by its link: { room, person: null }; by a person's own
    // link, { room, person } while that person isn't removed.
    byToken(tok) {
      const hit = typeof tok === 'string' ? tokens.get(tok) : null;
      if (!hit) return null;
      const r = rooms.get(hit.room);
      if (!r || r.status !== 'live') return null;
      if (!hit.person) return { room: r, person: null };
      const p = r.people.find((x) => x.id === hit.person && !x.revoked_at);
      return p ? { room: r, person: p } : null;
    },

    // The same for a closed room (archived, published before).
    closedByToken(tok) {
      const hit = typeof tok === 'string' ? tokens.get(tok) : null;
      const r = hit && rooms.get(hit.room);
      if (!r || r.status !== 'archived' || !r.version) return null;
      if (!hit.person) return { room: r, person: null };
      const p = r.people.find((x) => x.id === hit.person && !x.revoked_at);
      return p ? { room: r, person: p } : null;
    },

    // Notes of the versions published since this person last looked.
    newSince(r, p) {
      const out = [];
      for (let n = (p.seen_version || 0) + 1; n <= r.version; n++) {
        const v = this.version(r.id, n);
        if (v && v.note && p.seen_version) out.push(v.note);
      }
      return out;
    },

    markSeen(r, p) {
      p.seen_version = r.version;
      p.last_seen_at = at();
      save(r);
    },

    // Appends cleaned events from one person's page.
    record(r, p, events, { device, fileIds = new Set(), sectionIds = null } = {}) {
      const lines = [];
      for (const e of Array.isArray(events) ? events.slice(0, 50) : []) {
        if (!e || !EVENT_TYPES.has(e.type)) continue;
        const ev = { at: at(), person: p.id, version: r.version, type: e.type };
        if (e.type === 'section' || e.type === 'click' || e.type === 'depth') {
          if (typeof e.section !== 'string' || !BLOCK_ID.test(e.section) || (sectionIds && !sectionIds.has(e.section))) continue;
          ev.section = e.section;
        }
        if (e.type === 'click') {
          const x = Number(e.x);
          const y = Number(e.y);
          if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 1000 || y < 0 || y > 1000) continue;
          ev.x = x;
          ev.y = y;
          if (CLICK_KINDS.has(e.kind)) ev.kind = e.kind;
          const label = typeof e.label === 'string' && ev.kind && ev.kind !== 'field' ? e.label.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
          if (label) ev.label = label;
        }
        if (e.type === 'depth') {
          const n = Number(e.n);
          if (typeof e.view !== 'string' || !/^[a-z0-9]{4,16}$/.test(e.view) || !Number.isInteger(n) || n < 0 || n > 500) continue;
          ev.view = e.view;
          ev.n = n;
        }
        if (e.type === 'file' || e.type === 'page') {
          if (!fileIds.has(e.file)) continue;
          ev.file = e.file;
        }
        if (e.type === 'page') {
          const n = Number(e.page);
          if (!Number.isInteger(n) || n < 1 || n > 5000) continue;
          ev.page = n;
        }
        if (e.type === 'section' || e.type === 'leave' || e.type === 'page') ev.ms = Math.max(0, Math.min(Number(e.ms) || 0, 6 * 3600_000));
        if (e.type === 'open' && device) ev.device = device;
        lines.push(JSON.stringify(ev));
      }
      if (!lines.length) return 0;
      fs.appendFileSync(path.join(folder(r.id), `events-${at().slice(0, 7)}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
      const t = totals.get(r.id);
      if (t) for (const l of lines) add(t, JSON.parse(l));
      return lines.length;
    },

    // Visits per person, time on each block, opens per file.
    activity(id) {
      const r = must(id);
      let t = totals.get(id);
      if (!t) {
        t = { people: {}, sections: {}, files: {}, pages: {}, personSections: {}, clicks: [], depth: {} };
        for (const f of fs.readdirSync(folder(id)).filter((x) => /^events-\d{4}-\d{2}\.jsonl$/.test(x)).sort()) {
          for (const line of fs.readFileSync(path.join(folder(id), f), 'utf8').split('\n')) {
            if (!line) continue;
            try { add(t, JSON.parse(line)); } catch { /* a torn line */ }
          }
        }
        totals.set(id, t);
      }
      // Removed people show only if they opened the room.
      const listed = r.people.filter((p) => !p.revoked_at || (t.people[p.id] && t.people[p.id].visits));
      const people = listed.map((p) => ({ name: p.name, email: p.email, visits: 0, last_visit: null, device: null, ms: 0, ...(t.people[p.id] || {}), ...(p.revoked_at ? { removed: true } : {}), id: p.id }));
      const sections = t.sections;
      const files = t.files;
      // File titles from the draft, then from published versions, read again
      // only when a file isn't known yet.
      // Names of blocks from the draft, then from published versions.
      const current = new Map(r.files.map((f) => [f.id, f.title]));
      const parts = allLabels(r);
      if (!t.names || Object.keys(files).some((fid) => !current.has(fid) && !t.names.has(fid)) || Object.keys(sections).some((s) => !parts[s] && !OLD_SECTIONS[s] && !t.blocks[s])) {
        t.names = new Map();
        t.blocks = {};
        for (let n = r.version; n >= 1; n--) {
          const v = this.version(id, n);
          if (!v) continue;
          for (const f of v.files) if (!t.names.has(f.id)) t.names.set(f.id, f.title);
          for (const [k, label] of Object.entries(allLabels(v))) if (!t.blocks[k]) t.blocks[k] = label;
        }
      }
      const fileName = (fid) => current.get(fid) || t.names.get(fid) || 'Removed file';
      const label = (sid) => parts[sid] || t.blocks[sid] || OLD_SECTIONS[sid] || 'Removed block';
      const who = new Map(listed.map((p, i) => [p.id, i]));
      const targets = new Map();
      for (const c of t.clicks) {
        if (!c.label) continue;
        const k = `${c.kind}\u0000${c.label}`;
        const had = targets.get(k) || { label: c.label, kind: c.kind, section: c.section, clicks: 0 };
        had.clicks += 1;
        targets.set(k, had);
      }
      for (const p of people) {
        const ps = (t.personSections || {})[p.id] || {};
        p.sections = Object.entries(ps).sort((x, y) => y[1] - x[1]).map(([section, ms]) => ({ section, label: label(section), ms }));
        delete p.id;
      }
      return {
        people,
        pages: Object.entries(t.pages || {}).map(([fid, pg]) => ({ file: fileName(fid), pages: Object.entries(pg).map(([n, ms]) => ({ page: Number(n), ms })).sort((x, y) => x.page - y.page) })),
        sections: Object.entries(sections).sort((a, b) => b[1] - a[1]).map(([section, ms]) => ({ section, label: parts[section] || t.blocks[section] || OLD_SECTIONS[section] || 'Removed block', ms })),
        files: Object.entries(files).sort((a, b) => b[1] - a[1]).map(([fid, opens]) => ({ file: fileName(fid), opens })),
        // `who` is the person's place in `people`.
        clicks: t.clicks.filter((c) => who.has(c.person)).map((c) => ({ section: c.section, x: c.x, y: c.y, who: who.get(c.person), ...(c.kind ? { kind: c.kind } : {}), ...(c.label ? { label: c.label } : {}) })),
        clicked: [...targets.values()].sort((a, b) => b.clicks - a.clicks).slice(0, 20).map((x) => ({ ...x, block: label(x.section) })),
        // Each visit's furthest block.
        depth: Object.values(t.depth).filter((d) => who.has(d.person)).map((d) => ({ section: d.section, n: d.n, who: who.get(d.person) })),
        scrolled: scrolled(r.version ? this.version(id, r.version) : null, Object.values(t.depth), label),
      };
    },
  };
}
