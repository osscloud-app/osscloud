// Live chat between a room's customers and the sales team, through Chat
// (Mattermost). Each room gets a private channel the customer's messages are
// posted to (by the Deal rooms bot), and a private "-team" channel for
// internal talk that never reaches the customer. Team replies in the room's
// channel come back over Chat's live connection and go to everyone with the
// room open (server-sent events). Customers need no Chat account.

import http from 'node:http';
import https from 'node:https';
import { emojify, nameOf, charOf } from './emoji.mjs';
import { mdEscape } from './crm.mjs';

const clip = (s, n) => String(s || '').replace(/\r/g, '').trim().slice(0, n);

// File names customers can't send to Chat: programs and pages that run code.
const BLOCKED_FILES = /\.(exe|msi|msp|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|jar|apk|app|dmg|pkg|sh|command|html?|xhtml|svg|lnk|reg|dll|sys|iso|img|vhdx?|one|chm|xll|xlam|docm|dotm|xlsm|pptm)$/i;
// Trailing dots and spaces are dropped before checking.
export const blockedFile = (name) => BLOCKED_FILES.test(String(name || '').replace(/[\s.]+$/, ''));

// Text from outside the team, made literal in Chat: Markdown characters are
// escaped and @ can't start a mention.
export const mmEscape = (t) => mdEscape(t || '').replace(/@/g, '@\u200b');
const SECTION = 'Deal Rooms';
const CUSTOMERS = 'Customers';
// Channel names: "<company> · <room title>", and the same with "· team" for
// the team's channel.
export function channelNames(r) {
  const company = clip(r.company, 60);
  const title = clip(r.title, 120);
  const base = company && !title.toLowerCase().includes(company.toLowerCase()) ? `${company} · ${title}` : title || company;
  return { room: base.slice(0, 64), team: `${base.slice(0, 57)} · team` };
}
const sectionOf = (r) => (r.phase === 'onboarding' ? CUSTOMERS : SECTION);
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

// Whether a room's team gets posts in its team channel: the channel is
// there, or chat is on for the room (the channels are made on the first post).
export const teamChat = (r) => !!(r && ((r.chat && r.chat.team_channel_id) || r.chat_on !== false));

export function makeChat(app, { store, log = () => {}, roomUrl = () => '', WebSocketImpl = globalThis.WebSocket } = {}) {
  if (!app) return null;
  const call = app.call;
  // The bot does everything it can itself (it makes the channels and is a
  // team admin, so it can bring archived ones back). Only people's sidebar
  // sections need the optional system admin key.
  const sections = app.admin || null;
  let teamId = null;
  let botId = null;
  const userNames = new Map();
  const listeners = new Map();
  // Posts being relayed now, so a live event and a catch-up don't both add one.
  const relaying = new Set();
  const ensuring = new Map();
  const archiving = new Map();
  const handlers = { customer: [], team: [] };
  let ws = null;
  let stopped = false;

  async function team() {
    if (!teamId) teamId = (await call('GET', `/api/v4/teams/name/${encodeURIComponent(app.team)}`)).body.id;
    return teamId;
  }
  async function bot() {
    if (!botId) botId = (await call('GET', '/api/v4/users/me')).body.id;
    return botId;
  }
  // Chat hides people's emails from non-admins when it's set to; then the
  // sections key (if any) looks them up, else they're not found.
  async function userByEmail(email) {
    const path = `/api/v4/users/email/${encodeURIComponent(String(email).toLowerCase())}`;
    let r = await call('GET', path, { ok: [403, 404] });
    if (r.status === 403 && sections) r = await sections('GET', path, { ok: [403, 404] });
    if (r.status === 403) log(`chat: can't look people up by email (Chat hides emails); set ROOMS_CHAT_SECTIONS on, or show emails to the bot`);
    return r.status === 200 ? r.body : null;
  }
  async function displayName(userId) {
    if (userNames.has(userId)) return userNames.get(userId);
    const u = (await call('GET', `/api/v4/users/${encodeURIComponent(userId)}`)).body;
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.nickname || u.username;
    userNames.set(userId, name);
    return name;
  }
  async function addMember(channelId, userId) {
    await call('POST', `/api/v4/channels/${encodeURIComponent(channelId)}/members`, { json: { user_id: userId }, ok: [400, 403] });
  }

  // Puts channels in one of the person's sidebar sections ("Deal Rooms", or
  // "Customers" once a room is an onboarding room), made when missing, and
  // takes them out of the other one.
  async function toSection(userId, channelIds, name = SECTION) {
    if (!sections) return;
    const admin = sections;
    const base = `/api/v4/users/${encodeURIComponent(userId)}/teams/${await team()}/channels/categories`;
    const got = (await admin('GET', base, { ok: [403, 404] })).body;
    const cats = (got && got.categories) || [];
    for (const other of cats.filter((c) => c.type === 'custom' && [SECTION, CUSTOMERS].includes(c.display_name) && c.display_name !== name)) {
      const left = (other.channel_ids || []).filter((id) => !channelIds.includes(id));
      if (left.length !== (other.channel_ids || []).length) await admin('PUT', `${base}/${encodeURIComponent(other.id)}`, { json: { ...other, channel_ids: left }, ok: [400, 403] });
    }
    const cat = cats.find((c) => c.type === 'custom' && c.display_name === name);
    if (!cat) {
      await admin('POST', base, { json: { user_id: userId, team_id: await team(), display_name: name, type: 'custom', channel_ids: channelIds }, ok: [400, 403] });
      return;
    }
    const ids = [...new Set([...channelIds, ...(cat.channel_ids || [])])];
    if (ids.length === (cat.channel_ids || []).length) return;
    await admin('PUT', `${base}/${encodeURIComponent(cat.id)}`, { json: { ...cat, channel_ids: ids }, ok: [400, 403] });
  }

  async function makeChannel(r, suffix, header) {
    const name = `room-${r.id}${suffix ? `-${suffix}` : ''}`;
    const display = channelNames(r)[suffix ? 'team' : 'room'];
    const res = await call('POST', '/api/v4/channels', { json: { team_id: await team(), name, display_name: display, type: 'P', purpose: header.slice(0, 250), header: header.slice(0, 1024) }, ok: [400] });
    if (res.status === 400) {
      const got = await call('GET', `/api/v4/teams/${await team()}/channels/name/${name}?include_deleted=true`, { ok: [403, 404] });
      if (got.status !== 200) throw new Error(`couldn't make channel ${name}`);
      if (got.body.delete_at) await call('POST', `/api/v4/channels/${got.body.id}/restore`, { ok: [400] });
      return got.body.id;
    }
    return res.body.id;
  }

  // A team-wide private channel kept by name: found (brought back when
  // archived), else made. Its id is kept while the server runs.
  const sharedIds = new Map();
  async function sharedChannel({ name, display, purpose }) {
    if (sharedIds.has(name)) return sharedIds.get(name);
    const got = await call('GET', `/api/v4/teams/${await team()}/channels/name/${encodeURIComponent(name)}?include_deleted=true`, { ok: [403, 404] });
    let id;
    if (got.status === 200) {
      id = got.body.id;
      if (got.body.delete_at) await call('POST', `/api/v4/channels/${encodeURIComponent(id)}/restore`, { ok: [400] });
    } else {
      const res = await call('POST', '/api/v4/channels', { json: { team_id: await team(), name, display_name: display, type: 'P', purpose: purpose.slice(0, 250), header: purpose.slice(0, 1024) }, ok: [400] });
      if (res.status === 400) throw new Error(`channel ${name} exists and the Deal rooms bot isn't in it: add the bot to it in Chat`);
      id = res.body.id;
      log(`chat: channel ${name} made`);
    }
    sharedIds.set(name, id);
    return id;
  }

  const api = {
    // Makes the room's channels (once) and adds these people to both; one
    // room's calls run one after another.
    ensure(r, emails = []) {
      const prev = ensuring.get(r.id) || Promise.resolve();
      const run = prev.catch(() => {}).then(() => api.ensureNow(store.get(r.id) || r, emails));
      const tail = run.catch(() => {});
      ensuring.set(r.id, tail);
      tail.then(() => { if (ensuring.get(r.id) === tail) ensuring.delete(r.id); });
      return run;
    },
    async ensureNow(r, emails = []) {
      let { channel_id: cid, team_channel_id: tid } = r.chat || {};
      if (!cid) {
        cid = await makeChannel(r, '', `Messages with ${r.company || 'the customer'} from the deal room "${r.title}". Everything posted here goes to the customer. ${roomUrl(r)}`);
        tid = await makeChannel(r, 'team', `Team only: talk about ${r.company || 'this deal'} here. Nothing in this channel reaches the customer. ${roomUrl(r)}`);
        store.edit(r.id, (x) => { x.chat = { ...(x.chat || {}), channel_id: cid, team_channel_id: tid, created_at: store.now() }; });
        log(`room ${r.id}: chat channels made`);
      }
      for (const e of new Set([r.owner.email, ...emails].filter(Boolean).map((x) => x.toLowerCase()))) {
        const u = await userByEmail(e);
        if (!u) continue;
        await addMember(cid, u.id);
        await addMember(tid, u.id);
        await toSection(u.id, [cid, tid], sectionOf(r));
      }
      return store.get(r.id).chat;
    },

    // A customer's message: posted to the room's channel, kept, and sent to
    // everyone with the room open.
    // `guest` is someone else writing on this person's link: { name, email, device }.
    async fromCustomer(r0, person, text, context = '', guest = null) {
      const body = emojify(clip(text, 4000));
      if (!body) throw new Error('empty');
      await api.settled(r0.id);
      const r = store.get(r0.id) || r0;
      if (r.chat && r.chat.archived_at) await api.restore(r);
      const ch = (r.chat && r.chat.channel_id) ? store.get(r.id).chat : await api.ensure(r);
      const about = context ? `\n_About: ${mmEscape(clip(context, 200))}_` : '';
      const who = guest ? `**${mmEscape(guest.name)}** (via ${mmEscape(person.name)}'s link${guest.email ? `; email ${mmEscape(guest.email)}, not checked` : ''})` : `**${mmEscape(person.name)}** (customer)`;
      const post = (await call('POST', '/api/v4/posts', { json: { channel_id: ch.channel_id, message: `${who}: ${mmEscape(body)}${about}`, props: { from_room: r.id, room_person: person.id } } })).body;
      const entry = { id: post.id, from: 'customer', person: person.id, name: guest ? guest.name : person.name, text: body, ...(guest ? { via: person.name, device: guest.device } : {}), ...(context ? { context: clip(context, 200) } : {}) };
      store.appendLog(r.id, 'chat', entry);
      const saved = { ...entry, at: store.now() };
      api.broadcast(r.id, saved);
      for (const f of handlers.customer) Promise.resolve().then(() => f(store.get(r.id), person, saved)).catch((e) => log(`after customer message: ${e.message}`));
      return saved;
    },

    // Messages only (reactions are kept in the same log).
    // Edits and deletions from Chat apply to the messages they name.
    history(r, limit = 200) {
      const all = store.readLog(r.id, 'chat', { limit: limit * 3 });
      const edits = new Map();
      const gone = new Set();
      for (const e of all) { if (e.kind === 'edit') edits.set(e.msg, e.text); if (e.kind === 'delete') gone.add(e.msg); }
      return all.filter((e) => !e.kind && !gone.has(e.id)).map((e) => (edits.has(e.id) ? { ...e, text: edits.get(e.id), edited: true } : e)).slice(-limit);
    },

    // A file a customer sends from the room: streamed into the room's channel
    // as the bot's attachment. `file` is { stream, name, size }.
    async sendFile(r0, person, file, guest = null) {
      await api.settled(r0.id);
      const r = store.get(r0.id) || r0;
      if (r.chat && r.chat.archived_at) await api.restore(r);
      const ch = (r.chat && r.chat.channel_id) ? store.get(r.id).chat : await api.ensure(r);
      const u = new URL(`${app.base}/api/v4/files?channel_id=${encodeURIComponent(ch.channel_id)}&filename=${encodeURIComponent(file.name)}`);
      const up = await new Promise((resolve, reject) => {
        const req = (u.protocol === 'https:' ? https : http).request({ method: 'POST', host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, timeout: 300000,
          headers: { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/octet-stream', 'Content-Length': file.size, ...(app.host ? { Host: app.host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': app.host } : {}) } }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let body = null;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
            if (res.statusCode >= 300) reject(new Error(`Chat: file upload answered ${res.statusCode}: ${(body && body.message) || ''}`)); else resolve(body);
          });
          res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('Chat: the file upload timed out')));
        req.on('error', reject);
        file.stream.on('error', reject);
        file.stream.pipe(req);
      });
      const fileId = up && up.file_infos && up.file_infos[0] && up.file_infos[0].id;
      if (!fileId) throw new Error('Chat didn\'t keep the file');
      const kb = Math.max(1, Math.round(file.size / 1024));
      const sizeText = kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
      const who = guest ? `**${mmEscape(guest.name)}** (via ${mmEscape(person.name)}'s link)` : `**${mmEscape(person.name)}** (customer)`;
      const post = (await call('POST', '/api/v4/posts', { json: { channel_id: ch.channel_id, message: `${who} sent a file: ${mmEscape(file.name)} (${sizeText})`, file_ids: [fileId], props: { from_room: r.id, room_person: person.id } } })).body;
      const entry = { id: post.id, from: 'customer', person: person.id, name: guest ? guest.name : person.name, text: `Sent a file: ${file.name} (${sizeText})`, ...(guest ? { via: person.name, device: guest.device } : {}) };
      store.appendLog(r.id, 'chat', entry);
      const saved = { ...entry, at: store.now() };
      api.broadcast(r.id, saved);
      return saved;
    },

    // Ends a person's open chat streams (they were removed from the room).
    kick(roomId, personId) {
      for (const res of [...(listeners.get(roomId) || [])]) if (res.personId === personId) { try { res.end(); } catch { /* closed */ } }
    },

    // A customer saw the room's chat up to message `msgId`: a reply in the
    // thread of the last team message there says who, edited as more see it.
    async seen(r, name, msgId) {
      if (!r.chat || !r.chat.channel_id || r.chat.archived_at) return false;
      const hist = api.history(r, 500);
      const i = hist.findIndex((e) => e.id === msgId);
      const last = i < 0 ? null : hist.slice(0, i + 1).reverse().find((e) => e.from === 'team');
      if (!last) return false;
      const cur = r.chat.seen && r.chat.seen.post === last.id ? r.chat.seen : { post: last.id, names: [] };
      if (cur.names.includes(name)) return false;
      const names = [...cur.names, name].slice(-12);
      const message = `:eyes: Seen by ${names.map(mmEscape).join(', ')}`;
      let reply = cur.reply || '';
      if (reply && (await call('PUT', `/api/v4/posts/${encodeURIComponent(reply)}/patch`, { json: { message }, ok: [403, 404] })).status !== 200) reply = '';
      if (!reply) reply = (await call('POST', '/api/v4/posts', { json: { channel_id: r.chat.channel_id, root_id: last.id, message } })).body.id;
      store.edit(r.id, (x) => { x.chat = { ...x.chat, seen: { post: last.id, reply, names } }; });
      return true;
    },

    // Reactions on each message: { [message id]: [{ emoji, count, names, mine }] },
    // `me` being the customer asking (their person id).
    reactions(r, me = '') {
      const who = new Map();
      for (const e of store.readLog(r.id, 'chat', { limit: 5000 })) {
        if (e.kind !== 'reaction') continue;
        const key = `${e.msg}\u0000${e.emoji}`;
        const set = who.get(key) || new Map();
        if (e.on) set.set(e.actor, e.name); else set.delete(e.actor);
        who.set(key, set);
      }
      const out = {};
      for (const [key, set] of who) {
        if (!set.size) continue;
        const [msg, emoji] = key.split('\u0000');
        (out[msg] = out[msg] || []).push({ emoji, count: set.size, names: [...set.values()], mine: set.has(`p:${me}`) });
      }
      return out;
    },

    // A customer adds or takes back a reaction. On a message that's in Chat,
    // the bot's reaction there follows: on while any customer has it.
    async react(r, person, msgId, emoji, on) {
      const ch = String(emoji || '');
      const name = nameOf(ch);
      if (!name) throw new Error('unknown emoji');
      if (!api.history(r, 500).some((e) => e.id === msgId)) throw new Error('no such message');
      store.appendLog(r.id, 'chat', { kind: 'reaction', msg: msgId, emoji: ch, actor: `p:${person.id}`, name: person.name, on: !!on });
      api.broadcast(r.id, { kind: 'reaction', msg: msgId, emoji: ch, person: person.id, name: person.name, on: !!on });
      if (/^u/.test(msgId)) return;
      const still = (api.reactions(r)[msgId] || []).some((x) => x.emoji === ch && x.names.length);
      const botId = await bot();
      if (on || still) await call('POST', '/api/v4/reactions', { json: { user_id: botId, post_id: msgId, emoji_name: name }, ok: [400, 403, 404] });
      else await call('DELETE', `/api/v4/users/${botId}/posts/${encodeURIComponent(msgId)}/reactions/${encodeURIComponent(name)}`, { ok: [400, 403, 404] });
    },

    // Server-sent events: one stream per open room page, with whose it is.
    subscribe(roomId, res, personId = '') {
      let set = listeners.get(roomId);
      if (!set) listeners.set(roomId, (set = new Set()));
      res.personId = personId;
      set.add(res);
      return () => { set.delete(res); if (!set.size) listeners.delete(roomId); };
    },
    watching(roomId, personId = null) { return [...(listeners.get(roomId) || [])].filter((x) => personId === null || x.personId === personId).length; },
    broadcast(roomId, entry) {
      for (const res of listeners.get(roomId) || []) {
        try { res.write(`event: message\ndata: ${JSON.stringify(entry)}\n\n`); } catch { /* closed */ }
      }
    },

    // Whether anyone in the room's channel (other than the bot) is online.
    async anyoneOn(r) {
      if (!r.chat || !r.chat.channel_id) return false;
      const members = (await call('GET', `/api/v4/channels/${r.chat.channel_id}/members`, { query: { per_page: 200 } })).body || [];
      const ids = members.map((m) => m.user_id).filter((id) => id !== botId);
      if (!ids.length) return false;
      const st = (await call('POST', '/api/v4/users/status/ids', { json: ids })).body || [];
      return st.some((s) => s.status === 'online');
    },

    async post(r, message, { team = false } = {}) {
      const ch = (r.chat && r.chat.channel_id) ? r.chat : await api.ensure(r);
      return (await call('POST', '/api/v4/posts', { json: { channel_id: team ? ch.team_channel_id : ch.channel_id, message: clip(message, 16000) } })).body;
    },

    // A post in a team-wide private channel ({ name, display, purpose }),
    // made when missing; `add`: emails of people to add to it first.
    async toShared(channel, message, { add = [] } = {}) {
      const id = await sharedChannel(channel);
      try {
        for (const e of new Set(add.filter(Boolean).map((x) => String(x).toLowerCase()))) {
          const u = await userByEmail(e);
          if (u) await addMember(id, u.id);
        }
        return (await call('POST', '/api/v4/posts', { json: { channel_id: id, message: clip(message, 16000), props: { remove_link_preview: 'true' } } })).body;
      } catch (e) {
        sharedIds.delete(channel.name);
        throw e;
      }
    },

    // A message from the room itself (say, thanks after signing): posted in
    // the room's channel by the bot, and shown to the customer as from `name`.
    async say(r, text, name) {
      const ch = (r.chat && r.chat.channel_id) ? r.chat : await api.ensure(r);
      const post = (await call('POST', '/api/v4/posts', { json: { channel_id: ch.channel_id, message: mmEscape(clip(text, 4000)), props: { from_room: r.id } } })).body;
      const entry = { id: post.id, from: 'team', name, text: emojify(clip(text, 4000)) };
      store.appendLog(r.id, 'chat', entry);
      api.broadcast(r.id, { ...entry, at: store.now() });
      return entry;
    },

    // "@username" for a team member's email, or '' when Chat doesn't know them.
    async mention(email) {
      const u = email ? await userByEmail(email) : null;
      return u ? `@${u.username}` : '';
    },

    // When the room's team last replied in its channel (ISO), or ''.
    lastTeamReply(r) {
      const t = store.readLog(r.id, 'chat', { limit: 200 }).filter((e) => e.from === 'team').pop();
      return t ? t.at : '';
    },

    // Renames both channels from the room's company and title, and puts them
    // in every member's right sidebar section.
    async sync(r) {
      if (!r.chat || !r.chat.channel_id) return;
      const names = channelNames(r);
      await call('PUT', `/api/v4/channels/${r.chat.channel_id}/patch`, { json: { display_name: names.room }, ok: [400, 403, 404] });
      if (r.chat.team_channel_id) await call('PUT', `/api/v4/channels/${r.chat.team_channel_id}/patch`, { json: { display_name: names.team }, ok: [400, 403, 404] });
      if (r.chat.archived_at) return;
      const members = (await call('GET', `/api/v4/channels/${r.chat.channel_id}/members`, { query: { per_page: 200 } })).body || [];
      for (const m of members) if (m.user_id !== (await bot())) await toSection(m.user_id, [r.chat.channel_id, r.chat.team_channel_id].filter(Boolean), sectionOf(r));
    },

    // Archives both channels (a decision was made, or the room closed): they
    // leave everyone's sidebar, and nothing in them is lost.
    archive(r) {
      if (!r.chat || r.chat.archived_at) return Promise.resolve();
      const run = (async () => {
        for (const id of [r.chat.channel_id, r.chat.team_channel_id].filter(Boolean)) await call('DELETE', `/api/v4/channels/${id}`, { ok: [400, 403, 404] });
        store.edit(r.id, (x) => { x.chat = { ...x.chat, archived_at: store.now() }; });
      })().finally(() => { if (archiving.get(r.id) === run) archiving.delete(r.id); });
      archiving.set(r.id, run);
      return run;
    },
    // Waits for an archive of the room's channels that's under way.
    settled(roomId) { return (archiving.get(roomId) || Promise.resolve()).catch(() => {}); },
    // Brings the room's channel back (both with `team`), when the customer
    // writes after a decision or the room is reopened.
    async restore(r, { team = false } = {}) {
      if (!r.chat || !(r.chat.archived_at || (team && r.chat.team_archived))) return false;
      const ids = [r.chat.archived_at ? r.chat.channel_id : null, team ? r.chat.team_channel_id : null];
      for (const id of ids.filter(Boolean)) await call('POST', `/api/v4/channels/${id}/restore`, { ok: [400, 403, 404] });
      store.edit(r.id, (x) => {
        const { archived_at, team_archived, ...rest } = x.chat;
        x.chat = { ...rest, ...(team ? {} : { team_archived: true }) };
      });
      // Chat's live connection skips restored channels until it reconnects.
      if (ws) { try { ws.close(); } catch { /* reconnects on close */ } }
      log(`room ${r.id}: chat channel restored`);
      return true;
    },

    on(kind, fn) { handlers[kind].push(fn); },

    // A team member's reaction in Chat, on a message in a room's channel.
    async reacted(reaction, on) {
      if (!reaction || reaction.user_id === (await bot())) return;
      const post = (await call('GET', `/api/v4/posts/${encodeURIComponent(reaction.post_id)}`, { ok: [403, 404] })).body;
      const r = post && post.channel_id ? store.byChannel(post.channel_id) : null;
      if (!r || r.chat.channel_id !== post.channel_id) return;
      const emoji = charOf(reaction.emoji_name);
      if (!emoji) return;
      const name = await displayName(reaction.user_id);
      store.appendLog(r.id, 'chat', { kind: 'reaction', msg: reaction.post_id, emoji, actor: `u:${reaction.user_id}`, name, on });
      api.broadcast(r.id, { kind: 'reaction', msg: reaction.post_id, emoji, name, on });
    },

    // A team reply in a room's channel, from Chat's live connection.
    async posted(post) {
      if (!post || post.type || post.user_id === (await bot())) return;
      // Command replies and webhook posts stay in Chat.
      if (post.props && (post.props.from_webhook === 'true' || post.props.from_bot === 'true')) return;
      const r = store.byChannel(post.channel_id);
      if (!r || r.chat.channel_id !== post.channel_id) return;
      if (post.delete_at || relaying.has(post.id)) return;
      if (store.readLog(r.id, 'chat', { limit: 1000 }).some((e) => e.id === post.id)) return;
      relaying.add(post.id);
      setTimeout(() => relaying.delete(post.id), 60_000).unref?.();
      // A name lookup that fails doesn't stop the reply; it's marked
      // relayed only once it's kept.
      const name = await displayName(post.user_id).catch(() => 'The team');
      const entry = { id: post.id, from: 'team', name, user: post.user_id, text: emojify(clip(post.message, 4000)) };
      try { store.appendLog(r.id, 'chat', entry); } catch (e) { relaying.delete(post.id); throw e; }
      store.edit(r.id, (x) => { if (x.chat && (post.create_at || 0) > (x.chat.last_post_at || 0)) x.chat = { ...x.chat, last_post_at: post.create_at }; });
      const saved = { ...entry, at: store.now() };
      api.broadcast(r.id, saved);
      for (const f of handlers.team) Promise.resolve().then(() => f(store.get(r.id), saved)).catch((e) => log(`after team reply: ${e.message}`));
    },

    // A team reply edited or deleted in Chat: the room follows.
    async changed(post, deleted = false) {
      if (!post) return;
      const r = store.byChannel(post.channel_id);
      if (!r || r.chat.channel_id !== post.channel_id) return;
      const had = store.readLog(r.id, 'chat', { limit: 2000 }).find((e) => e.id === post.id && !e.kind);
      if (!had || had.from !== 'team') return;
      const entry = deleted ? { kind: 'delete', msg: post.id } : { kind: 'edit', msg: post.id, text: emojify(clip(post.message, 4000)) };
      const log0 = store.readLog(r.id, 'chat', { limit: 2000 });
      if (log0.some((e) => e.kind === entry.kind && e.msg === post.id && (deleted || e.text === entry.text))) return;
      store.appendLog(r.id, 'chat', entry);
      const at = Math.max(post.update_at || 0, post.delete_at || 0);
      if (at) store.edit(r.id, (x) => { if (x.chat && at > (x.chat.last_post_at || 0)) x.chat = { ...x.chat, last_post_at: at }; });
      api.broadcast(r.id, entry);
    },

    // After (re)connecting: replies, edits and deletions in each open room's
    // channel since the last one relayed.
    async catchUp() {
      for (const r of store.list()) {
        if (!r.chat || !r.chat.channel_id || r.chat.archived_at) continue;
        // Since the last reply relayed, or since the channel was made.
        const since = r.chat.last_post_at || Date.parse(r.chat.created_at || '') || 0;
        if (!since) continue;
        try {
          const d = (await call('GET', `/api/v4/channels/${encodeURIComponent(r.chat.channel_id)}/posts`, { query: { since } })).body;
          const posts = Object.values((d && d.posts) || {}).sort((a, b) => a.create_at - b.create_at);
          for (const p of posts) {
            if (p.delete_at) await api.changed(p, true);
            else if (p.create_at > (r.chat.last_post_at || 0)) await api.posted(p);
            else if (p.update_at > p.create_at) await api.changed(p);
          }
        } catch (e) { log(`chat catch-up ${r.id}: ${e.message}`); }
      }
    },

    // Listens to Chat's live connection as the bot, reconnecting when it drops.
    listen() {
      if (!WebSocketImpl) { log('chat: no WebSocket in this Node'); return; }
      let wait = 1000;
      const connect = async () => {
        if (stopped) return;
        try { await bot(); } catch (e) { log(`chat: ${e.message}`); setTimeout(connect, Math.min(wait *= 2, 60_000)).unref?.(); return; }
        const url = app.base.replace(/^http/, 'ws') + '/api/v4/websocket';
        ws = new WebSocketImpl(url);
        ws.onopen = () => {
          wait = 1000;
          ws.send(JSON.stringify({ seq: 1, action: 'authentication_challenge', data: { token: app.token } }));
          api.catchUp().catch((e) => log(`chat catch-up: ${e.message}`));
        };
        ws.onmessage = (m) => {
          let ev;
          try { ev = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data)); } catch { return; }
          if ((ev.event === 'reaction_added' || ev.event === 'reaction_removed') && ev.data && ev.data.reaction) {
            let re;
            try { re = JSON.parse(ev.data.reaction); } catch { return; }
            api.reacted(re, ev.event === 'reaction_added').catch((e) => log(`chat reaction: ${e.message}`));
          }
          if ((ev.event === 'post_edited' || ev.event === 'post_deleted') && ev.data && ev.data.post) {
            let post;
            try { post = JSON.parse(ev.data.post); } catch { return; }
            api.changed(post, ev.event === 'post_deleted').catch((e) => log(`chat change: ${e.message}`));
          }
          if (ev.event === 'posted' && ev.data && ev.data.post) {
            let post;
            try { post = JSON.parse(ev.data.post); } catch { return; }
            api.posted(post).catch((e) => log(`chat relay: ${e.message}`));
          }
        };
        ws.onclose = () => { if (!stopped) setTimeout(connect, Math.min(wait *= 2, 60_000)); };
        ws.onerror = () => { try { ws.close(); } catch { /* closing */ } };
      };
      connect();
    },
    stop() { stopped = true; if (ws) try { ws.close(); } catch { /* closing */ } },
    slug,
  };
  return api;
}
