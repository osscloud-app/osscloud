// Booking's shared pages in Chat: each new booking on a page shared by several
// people is posted to one channel with Take it and Give to, and the post
// follows the booking when it's handed on, moved or cancelled.
//
// onBooking: Booking's webhook (signed with bookingChat.calSecret).
// onAction: Chat's button and menu calls (signed context, from Chat only).

const { client } = require('../lib/http.js');
const { inert } = require('../crmsync/chat.js');

const EVENTS = ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_REASSIGNED', 'BOOKING_CANCELLED'];

function utf8(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return decodeURIComponent(escape(s));
}

function sameHex(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0 && a.length > 0;
}

const tokenFor = (crypto, secret, uid) => crypto.createHmac('sha256', secret).update('booking-chat\n' + uid).digest('hex');

// "Tue 8 Dec, 2:00–2:30pm EST" in the workspace's time zone.
function when(start, end, timeZone) {
  const tz = timeZone || 'UTC';
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(start));
  const at = (d) => {
    const p = {};
    for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).formatToParts(new Date(d))) p[x.type] = x.value;
    return { hm: `${p.hour}:${p.minute}`, ap: String(p.dayPeriod || '').toLowerCase(), zone: p.timeZoneName || tz };
  };
  const a = at(start);
  if (!end) return `${day}, ${a.hm}${a.ap} ${a.zone}`;
  const b = at(end);
  return `${day}, ${a.hm}${a.ap === b.ap ? '' : a.ap}–${b.hm}${b.ap} ${b.zone}`;
}

const nameOf = (page, email) => ((page.people || []).find((p) => p.email === email) || {}).name || email;

// The post for a booking: what it is, who hosts it, a link to it, and the buttons while it can still move.
// opts.heading: the first word while it's open ("New booking" by default; "Moved" once cancelled by a move).
function post(cfg, crypto, page, { heading, note } = {}) {
  const list = page.guests || [];
  const guests = list.map((g) => (g.name ? `${g.name} (${g.email})` : g.email)).join(', ');
  const owner = page.owner_name || page.owner_email;
  const cancelled = ['cancelled', 'rejected'].includes(page.status);
  const over = Date.parse(page.endTime) <= Date.now();
  const head = cancelled ? (heading === 'Moved' ? 'Moved' : 'Cancelled') : over ? 'Done' : heading && heading !== 'Moved' ? heading : 'New booking';
  const lines = [
    `**${head}: ${inert(page.event_title)}**`,
    `${list.length > 1 ? 'Guests' : 'Guest'}: ${inert(guests) || 'a guest'}`,
    `When: ${when(page.startTime, page.endTime, cfg.timeZone)}`,
    `Host: **${inert(owner)}**`,
  ];
  if (note) lines.push(`_${inert(note)}_`);
  if (cfg.bookHost) lines.push(`[Open in Booking](https://${cfg.bookHost}/booking/${encodeURIComponent(page.uid)})`);
  const open = !cancelled && page.status === 'accepted' && !over;
  const context = { uid: page.uid, token: tokenFor(crypto, cfg.actionSecret, page.uid) };
  const others = (page.people || []).filter((p) => p.email !== page.owner_email);
  const actions = !open ? [] : [
    { id: 'take', name: `Take it from ${owner}`, type: 'button', style: 'primary', integration: { url: cfg.actionUrl, context: { ...context, action: 'take' } } },
    others.length ? {
      id: 'give', name: 'Give to…', type: 'select',
      options: others.map((p) => ({ text: p.name || p.email, value: p.email })),
      integration: { url: cfg.actionUrl, context: { ...context, action: 'give' } },
    } : null,
  ].filter(Boolean);
  return { message: '', props: { remove_link_preview: 'true', attachments: [{ fallback: lines[0].replace(/\*/g, ''), text: lines.join('\n'), actions }] } };
}

function deps({ settings, request, fs }) {
  const cfg = settings.bookingChat || {};
  const file = (settings.cacheDir || '/tmp') + '/booking-chat.json';
  const state = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { posts: {} }; } })();
  const save = () => {
    const cut = Date.now() - 120 * 24 * 3600 * 1000;
    for (const [k, v] of Object.entries(state.posts)) if (Date.parse(v.at) < cut) delete state.posts[k];
    fs.writeFileSync(file + '.tmp', JSON.stringify(state)); fs.renameSync(file + '.tmp', file);
  };
  const chat = client(request, { base: cfg.chatUrl, host: cfg.chatHost, name: 'Chat', headers: { Authorization: 'Bearer ' + cfg.token } });
  const bookings = client(request, { base: cfg.flowsUrl, name: 'bookings', headers: { 'X-Assistant-Secret': cfg.bookingsSecret } });
  const book = client(request, { base: cfg.bookUrl, host: cfg.bookHost, name: 'Booking', headers: { Authorization: 'Bearer ' + cfg.ownerApiSecret } });
  const page = async (uid) => {
    const r = await bookings('POST', '/webhook/assistant-bookings', { json: { op: 'booking_page', uid } });
    const rows = Array.isArray(r.body) ? r.body : r.body ? [r.body] : [];
    return rows.find((x) => x && x.uid === uid) || null;
  };
  return { cfg, state, save, chat, page, book };
}

const isShared = (p) => p && !p.team_id && !!p.scheduling_type;

// Adds the page's people who have Chat accounts to the channel; skips anyone it can't find or add.
async function join(d, page) {
  const added = [];
  for (const p of page.people || []) {
    const u = await d.chat('GET', `/api/v4/users/email/${encodeURIComponent(p.email)}`, { ok: 'any' });
    if (u.status !== 200 || !u.body || !u.body.id || u.body.delete_at) continue;
    const r = await d.chat('POST', `/api/v4/channels/${d.cfg.channelId}/members`, { json: { user_id: u.body.id }, ok: 'any' });
    if (r.status === 201 || r.status === 200) added.push(p.email);
  }
  return added;
}

// Replies in the thread of a booking's post, when there is one.
async function reply(d, uid, text) {
  const known = d.state.posts[uid];
  if (!known || !text) return;
  await d.chat('POST', '/api/v4/posts', { json: { channel_id: d.cfg.channelId, root_id: known.id, message: inert(text) }, ok: 'any' });
}

// Posts or updates the message for one booking; a heading given once is kept for later updates.
async function show(d, crypto, page, opts = {}) {
  if (page.status === 'accepted') await join(d, page);
  const known = d.state.posts[page.uid];
  const heading = opts.heading || (known && known.heading);
  const body = post(d.cfg, crypto, page, { ...opts, heading });
  if (known) {
    await d.chat('PUT', `/api/v4/posts/${known.id}`, { json: { id: known.id, ...body } });
    known.at = new Date().toISOString();
    if (heading) known.heading = heading;
    return 'updated';
  }
  if (page.status !== 'accepted') return 'nothing to post';
  const r = await d.chat('POST', '/api/v4/posts', { json: { channel_id: d.cfg.channelId, ...body } });
  d.state.posts[page.uid] = { id: r.body.id, at: new Date().toISOString(), ...(heading ? { heading } : {}) };
  return 'posted';
}

async function onBooking({ settings, crypto, fs, bytes, headers, request }) {
  const cfg = settings.bookingChat || {};
  if (!cfg.enabled) return { skipped: 'off' };
  const sig = headers['x-cal-signature-256'] || headers['X-Cal-Signature-256'];
  if (!sameHex(crypto.createHmac('sha256', cfg.calSecret || '').update(bytes).digest('hex'), sig)) return { skipped: 'bad signature' };
  const body = JSON.parse(utf8(bytes));
  const ev = body.triggerEvent, p = body.payload || {};
  if (!EVENTS.includes(ev) || !p.uid) return { skipped: ev || 'no event' };
  const d = deps({ settings, request, fs });
  const out = { event: ev, uid: p.uid };
  if (ev === 'BOOKING_RESCHEDULED' && p.rescheduleUid && d.state.posts[p.rescheduleUid]) {
    const old = await d.page(p.rescheduleUid);
    const moved = `Moved to ${when(p.startTime, p.endTime, cfg.timeZone)}`;
    if (old) { out.old = await show(d, crypto, old, { heading: 'Moved', note: moved }); await reply(d, p.rescheduleUid, moved); }
  }
  const pg = await d.page(p.uid);
  if (!isShared(pg)) { d.save(); return { ...out, skipped: 'not a shared page' }; }
  const host = pg.owner_name || pg.owner_email;
  let opts = {}, thread = '';
  if (ev === 'BOOKING_REASSIGNED') {
    const reason = String(p.reason || '');
    const from = p.previousOrganizer ? p.previousOrganizer.name || p.previousOrganizer.email : 'someone';
    thread = reason.startsWith('Chat: ') ? reason.slice(6) : `Handed from ${from} to ${host}${reason ? ` · ${reason}` : ''}`;
  }
  if (ev === 'BOOKING_CANCELLED') thread = 'Cancelled';
  if (ev === 'BOOKING_CREATED') opts = { note: `${host} was free and next in line.` };
  if (ev === 'BOOKING_RESCHEDULED') opts = { heading: 'Rescheduled' };
  out.result = await show(d, crypto, pg, opts);
  await reply(d, pg.uid, thread);
  d.save();
  return out;
}

// Chat's call for a button or menu: answers Chat with the updated post, or a note only the clicker sees.
async function onAction({ settings, crypto, fs, body, request }) {
  const cfg = settings.bookingChat || {};
  const ctx = (body && body.context) || {};
  const say = (text) => ({ ephemeral_text: text });
  if (!cfg.enabled || !ctx.uid || !sameHex(tokenFor(crypto, cfg.actionSecret || '', String(ctx.uid)), ctx.token)) return say('This button no longer works.');
  const d = deps({ settings, request, fs });
  const who = (await d.chat('GET', `/api/v4/users/${encodeURIComponent(String(body.user_id || ''))}`)).body || {};
  const email = String(who.email || '').toLowerCase();
  const pg = await d.page(String(ctx.uid));
  if (!isShared(pg)) return say('This booking is gone or no longer on a shared page.');
  if (pg.status !== 'accepted' || Date.parse(pg.endTime) <= Date.now()) return { update: post(cfg, crypto, pg), ephemeral_text: 'This booking can no longer change hands.' };
  const heading = (d.state.posts[pg.uid] || {}).heading;
  if (!(pg.people || []).some((p) => p.email === email)) return say("Only people on this booking's page can take it or hand it on.");
  const to = ctx.action === 'give' ? String((body.context && body.context.selected_option) || body.selected_option || '').toLowerCase() : email;
  if (!(pg.people || []).some((p) => p.email === to)) return say("That person isn't on this booking's page.");
  if (to === pg.owner_email) return say(to === email ? "You're already the host. To hand it on, pick someone under Give to…." : `${nameOf(pg, to)} is already the host.`);
  const note = to === email ? `${nameOf(pg, to)} took it from ${pg.owner_name || pg.owner_email}` : `${nameOf(pg, email)} gave it to ${nameOf(pg, to)}`;
  const r = await d.book('POST', '/api/bookings/change-owner', {
    json: { bookingUid: pg.uid, newOwnerEmail: to, reason: `Chat: ${note}` }, ok: 'any',
  });
  if (r.status !== 200) {
    const why = (r.body && r.body.message) || `error ${r.status}`;
    const plain = {
      change_owner_needs_app: `${nameOf(pg, to)} hasn't connected the meeting app this booking uses.`,
      change_owner_not_on_page: "That person isn't on this booking's page.",
      change_owner_past: 'This booking is over.',
    };
    return say(plain[why] || `Couldn't hand it on: ${why}`);
  }
  const after = (await d.page(pg.uid)) || { ...pg, owner_email: to, owner_name: nameOf(pg, to) };
  if (!d.state.posts[pg.uid] && body.post_id) d.state.posts[pg.uid] = { id: body.post_id, at: new Date().toISOString() };
  d.save();
  return { update: post(cfg, crypto, after, { heading }) };
}

module.exports = { onBooking, onAction, post, when, tokenFor };
