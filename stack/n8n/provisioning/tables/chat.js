// Tables to Chat: posts each new record of a table to a Chat channel
// (workflow "Tables · new records to Chat", every 2 minutes).
//
// A table posts when a line of its description reads "Chat: ~channel",
// optionally with "| Field, Field" for the fields the post shows (otherwise
// the first four filled ones). Records already in the table when the line is
// added aren't posted. The "tables" bot joins a public channel, or makes it
// when there's none; a private channel needs the bot added to it. A channel
// the bot made gets every person in the team, each added once. A post
// waits up to 15 minutes for its AI columns to be filled.
// Off without the bot's token (settings.teable.chatToken).

const { client } = require('../lib/http.js');
const { isTarget } = require('./ai.js');

const enc = encodeURIComponent;
const WINDOW = 200;
const PER_TABLE = 20;
const DEFAULT_FIELDS = 4;
const MAX_VALUE = 300;
const AI_WAIT_MS = 15 * 60 * 1000;
const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SYSTEM_USERS = new Set(['provisioner', 'system-bot', 'calls', 'feedbackbot', 'playbooks', 'boards', 'surveybot', 'appsbot']);
const HIDDEN = new Set(['attachment', 'button', 'autoNumber', 'createdTime', 'lastModifiedTime', 'createdBy', 'lastModifiedBy']);

// "Chat: ~channel | Field, Field" in a table's description (Markdown) -> {channel, fields}, or null.
function marker(description) {
  const text = String(description || '').replace(/\\([!-/:-@[-`{-~])/g, '$1');
  const m = /^[ \t]*chat:([^|\n]*)(?:\|(.*))?$/im.exec(text);
  if (!m) return null;
  const fields = String(m[2] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return { channel: m[1].trim().replace(/^~/, '').toLowerCase(), fields };
}

// Text with Markdown and @mentions made inert, on one line, cut to `max` characters.
function plain(text, max = MAX_VALUE) {
  let s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max - 1).trimEnd() + '…';
  return s.replace(/[\\`*_[\]~]/g, '\\$&').replace(/(^|[^\w.@-])@(?=\w)/g, '$1@\u200b');
}

const titleOf = (v) => (v && typeof v === 'object' ? v.title || v.name || '' : v);

// A cell's value as text: select names, people and links by title, dates in the time zone.
function value(f, v, timeZone) {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return '';
  if (f.type === 'checkbox') return v ? 'Yes' : '';
  if (Array.isArray(v)) return v.map(titleOf).filter((x) => x !== '' && x != null).join(', ');
  if (f.type === 'date' && typeof v === 'string') {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return v;
    const tz = (f.options && f.options.formatting && f.options.formatting.timeZone) || timeZone || 'UTC';
    const p = {};
    for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)) p[x.type] = x.value;
    const day = `${p.year}-${p.month}-${p.day}`;
    const dateOnly = f.options && f.options.formatting && f.options.formatting.time === 'None';
    return dateOnly ? day : `${day} ${p.hour}:${p.minute}`;
  }
  if (typeof v === 'object') return String(titleOf(v) || '');
  return String(v);
}

// The fields a post shows: the ones named after "|", or the first filled ones.
function shown(fields, want, record) {
  if (want.length) {
    return want.map((w) => fields.find((f) => f.id === w || f.name.toLowerCase() === w.toLowerCase())).filter((f) => f && !f.isPrimary);
  }
  return fields.filter((f) => !f.isPrimary && !HIDDEN.has(f.type) && record.fields[f.id] != null && record.fields[f.id] !== '')
    .slice(0, DEFAULT_FIELDS);
}

// The post for one record: the table, the primary value linked to the record, then "Field: value" lines.
function message({ table, record, primary, fields, link, timeZone }) {
  const name = plain((primary && value(primary, record.fields[primary.id], timeZone)) || record.name || 'Untitled record', 150);
  const lines = [`New in ${plain(table, 100)}: **[${name}](${link})**`];
  for (const f of fields) {
    const v = value(f, record.fields[f.id], timeZone);
    if (v) lines.push(`${plain(f.name, 80)}: ${plain(v)}`);
  }
  return lines.join('\n');
}

// True while an AI column the post shows is still empty, for a record younger than AI_WAIT_MS.
function waitingForAi(record, fields, now) {
  const made = Date.parse(record.createdTime);
  if (!Number.isFinite(made) || now - made > AI_WAIT_MS) return false;
  return fields.some((f) => isTarget(f) && (record.fields[f.id] == null || record.fields[f.id] === ''));
}

// What has been done: per table, the highest record number seen; per channel the bot made, the people added.
function memory(fs, settings) {
  const file = settings && settings.cacheDir ? settings.cacheDir + '/tables-chat.json' : null;
  let state = { tables: {} };
  if (fs && file) { try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { state = { tables: {} }; } }
  state.tables = state.tables || {};
  state.added = state.added || {};
  return {
    state,
    save() {
      if (!fs || !file) return;
      fs.writeFileSync(file + '.tmp', JSON.stringify(state));
      fs.renameSync(file + '.tmp', file);
    },
  };
}

async function run({ settings, request, fs, now = Date.now() }) {
  const s = (settings && settings.teable) || {};
  const mm = (settings && settings.mattermost) || {};
  if (!s.token || !s.space) return { status: 'off', note: 'Tables isn\'t set up' };
  if (!s.chatToken || !mm.team) return { status: 'off', note: 'no TABLES_CHAT_TOKEN (scripts/setup-tables.sh with Chat on)' };
  const tables = client(request, { base: s.url, host: s.host, name: 'tables', headers: { Authorization: 'Bearer ' + s.token } });
  const chat = client(request, { base: mm.url, host: mm.host, name: 'Chat', headers: { Authorization: 'Bearer ' + s.chatToken } });

  const out = { status: 'ok', posted: 0, started: [], waiting: 0, problems: [] };
  const mem = memory(fs, settings);
  try {
    await postAll({ tables, chat, s, mm, mem, out, now, settings });
  } finally {
    mem.save();
  }
  return out;
}

// The team's people: active accounts that aren't bots or system accounts.
async function people(chat, ctx) {
  if (ctx.people) return ctx.people;
  ctx.people = [];
  for (let page = 0; page < 50; page += 1) {
    const { body } = await chat('GET', '/api/v4/users', { query: { in_team: ctx.team, active: true, per_page: 200, page } });
    const list = Array.isArray(body) ? body : [];
    for (const u of list) if (!u.is_bot && !SYSTEM_USERS.has(u.username)) ctx.people.push(u.id);
    if (list.length < 200) break;
  }
  return ctx.people;
}

// Adds each of the team's people to a channel the bot made, once: someone who leaves stays out.
async function addEveryone(chat, ctx, mem, channelId) {
  const added = mem.state.added[channelId] || (mem.state.added[channelId] = []);
  for (const id of await people(chat, ctx)) {
    if (added.includes(id)) continue;
    await chat('POST', `/api/v4/channels/${channelId}/members`, { json: { user_id: id }, ok: [400, 403, 404] });
    added.push(id);
  }
}

// The channel's id, joining it (public) or making it (missing); null with a problem noted.
async function channelFor(chat, ctx, mem, name, out, table) {
  if (ctx.channels[name] !== undefined) return ctx.channels[name];
  ctx.channels[name] = null;
  if (!NAME.test(name)) { out.problems.push({ table, problem: `"~${name}" isn't a channel name (lowercase letters, digits, - and _)` }); return null; }
  if (!ctx.me) {
    ctx.me = (await chat('GET', '/api/v4/users/me')).body.id;
    ctx.team = (await chat('GET', `/api/v4/teams/name/${enc(ctx.teamName)}`)).body.id;
  }
  const privateNote = `~${name} is private: add the tables bot to it`;
  let r = await chat('GET', `/api/v4/teams/${ctx.team}/channels/name/${enc(name)}`, { ok: [403, 404] });
  if (r.status === 404) {
    // Makes the channel; "exists" means a private channel the bot isn't in.
    r = await chat('POST', '/api/v4/channels', { json: { team_id: ctx.team, name, display_name: name, type: 'O', purpose: `New records from Tables: ${table}` }, ok: [400, 403] });
    if (r.status !== 201) {
      const exists = /exists/i.test(String(r.body && r.body.id));
      out.problems.push({ table, problem: exists ? privateNote : `couldn't make ~${name}` });
      return null;
    }
    out.started.push(`made ~${name}`);
    ctx.channels[name] = r.body.id;
    await addEveryone(chat, ctx, mem, r.body.id);
    return r.body.id;
  }
  if (r.status === 403 || !r.body || !r.body.id) { out.problems.push({ table, problem: privateNote }); return null; }
  const ch = r.body;
  const m = await chat('GET', `/api/v4/channels/${ch.id}/members/${ctx.me}`, { ok: [403, 404] });
  if (m.status !== 200) {
    if (ch.type !== 'O') { out.problems.push({ table, problem: privateNote }); return null; }
    await chat('POST', `/api/v4/channels/${ch.id}/members`, { json: { user_id: ctx.me } });
  }
  ctx.channels[name] = ch.id;
  if (ch.creator_id === ctx.me) await addEveryone(chat, ctx, mem, ch.id);
  return ch.id;
}

// The newest records (up to WINDOW), oldest first.
async function newest(tables, tableId) {
  const { body: c } = await tables('GET', `/api/table/${enc(tableId)}/aggregation/row-count`);
  const count = Number(c && c.rowCount) || 0;
  const skip = Math.max(0, count - WINDOW);
  const { body } = await tables('GET', `/api/table/${enc(tableId)}/record`, { query: { fieldKeyType: 'id', take: WINDOW, skip } });
  return ((body && body.records) || []).filter((r) => Number.isFinite(r.autoNumber)).sort((a, b) => a.autoNumber - b.autoNumber);
}

async function postAll({ tables, chat, s, mm, mem, out, now, settings }) {
  const ctx = { channels: {}, teamName: mm.team };
  const live = new Set();
  const { body: bases } = await tables('GET', `/api/space/${enc(s.space)}/base`);
  for (const b of Array.isArray(bases) ? bases : []) {
    const { body: tbs } = await tables('GET', `/api/base/${enc(b.id)}/table`);
    for (const t of Array.isArray(tbs) ? tbs : []) {
      const mk = marker(t.description);
      if (!mk) continue;
      live.add(t.id);
      try {
        await postTable({ tables, chat, s, mem, out, now, ctx, base: b, table: t, mk, timeZone: s.timeZone || (settings.mautic && settings.mautic.timezone) });
      } catch (e) {
        out.problems.push({ table: t.name, problem: String(e.message || e).slice(0, 200) });
      }
    }
  }
  for (const id of Object.keys(mem.state.tables)) if (!live.has(id)) delete mem.state.tables[id];
}

async function postTable({ tables, chat, s, mem, out, now, ctx, base, table, mk, timeZone }) {
  const records = await newest(tables, table.id);
  const top = records.length ? records[records.length - 1].autoNumber : 0;
  const known = mem.state.tables[table.id];
  if (!known) {
    mem.state.tables[table.id] = { last: top };
    out.started.push(`${table.name} -> ~${mk.channel}`);
    return;
  }
  const fresh = records.filter((r) => r.autoNumber > known.last);
  if (!fresh.length) return;
  const channelId = await channelFor(chat, ctx, mem, mk.channel, out, table.name);
  if (!channelId) return;
  const { body: fl } = await tables('GET', `/api/table/${enc(table.id)}/field`);
  const fields = Array.isArray(fl) ? fl : [];
  const missing = mk.fields.filter((w) => !fields.some((f) => f.id === w || f.name.toLowerCase() === w.toLowerCase()));
  if (missing.length) out.problems.push({ table: table.name, problem: `no field ${missing.map((x) => `"${x}"`).join(', ')}` });
  let left = PER_TABLE;
  for (const r of fresh) {
    if (left <= 0) break;
    const show = shown(fields, mk.fields, r);
    if (s.aiKey && waitingForAi(r, show, now)) { out.waiting += 1; break; }
    const link = `https://${s.host}/base/${enc(base.id)}/table/${enc(table.id)}?recordId=${enc(r.id)}`;
    const text = message({ table: table.name, record: r, primary: fields.find((f) => f.isPrimary), fields: show, link, timeZone });
    await chat('POST', '/api/v4/posts', { json: { channel_id: channelId, message: text, props: { remove_link_preview: 'true' } } });
    known.last = r.autoNumber;
    out.posted += 1;
    left -= 1;
  }
}

module.exports = { run, marker, message, plain, value, shown, waitingForAi };
