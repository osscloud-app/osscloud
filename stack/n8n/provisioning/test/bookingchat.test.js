// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { onBooking, onAction, post, when, tokenFor } = require('../bookingchat/index.js');

const CFG = {
  enabled: true, channelId: 'ch1', token: 'bot', chatUrl: 'http://mattermost:8065', calSecret: 'cal', actionSecret: 'act',
  actionUrl: 'http://n8n:5678/webhook/booking-chat-action', ownerApiSecret: 'own', bookUrl: 'http://calcom:3000',
  flowsUrl: 'http://n8n:5678', bookingsSecret: 'bk', timeZone: 'America/Chicago', bookHost: 'book.example.com',
};
const future = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
const PEOPLE = [{ email: 'alex@example.com', name: 'Alex' }, { email: 'sam@example.com', name: 'Sam' }, { email: 'jo@example.com', name: 'Jo' }];
const page = (extra = {}) => ({
  uid: 'bk1abc', title: 'Demo', status: 'accepted', startTime: future(24), endTime: future(24.5), event_title: 'Product demo',
  team_id: null, scheduling_type: 'roundRobin', owner_email: 'alex@example.com', owner_name: 'Alex', people: PEOPLE,
  guests: [{ name: 'Dana', email: 'dana@acme.example' }], ...extra,
});

// Fake Chat, bookings workflow and Booking behind one request function, and an in-memory file.
function world(pg = page()) {
  const w = { pg, posts: [], puts: [], owner: [], joined: [], users: { u1: { email: 'sam@example.com', username: 'sam' }, u2: { email: 'alex@example.com', username: 'alex' }, u9: { email: 'nobody@example.com', username: 'nobody' } }, files: {} };
  w.request = async (o) => {
    const u = new URL(o.url);
    const ok = (body) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body });
    if (u.pathname === '/webhook/assistant-bookings') return ok(w.pg && o.body.uid === w.pg.uid ? [w.pg] : []);
    if (u.pathname.startsWith('/api/v4/users/email/')) {
      const email = decodeURIComponent(u.pathname.split('/').pop());
      const id = Object.keys(w.users).find((k) => w.users[k].email === email);
      return id ? ok({ id, ...w.users[id] }) : { statusCode: 404, headers: { 'content-type': 'application/json' }, body: { message: 'not found' } };
    }
    if (u.pathname.startsWith('/api/v4/channels/') && u.pathname.endsWith('/members')) { w.joined.push(o.body.user_id); return { ...ok({ user_id: o.body.user_id }), statusCode: 201 }; }
    if (u.pathname === '/api/v4/posts' && o.method === 'POST') { w.posts.push(o.body); return ok({ id: 'p' + w.posts.length }); }
    if (u.pathname.startsWith('/api/v4/posts/') && o.method === 'PUT') { w.puts.push(o.body); return ok({ id: o.body.id }); }
    if (u.pathname.startsWith('/api/v4/users/')) return ok(w.users[u.pathname.split('/').pop()] || {});
    if (u.pathname === '/api/bookings/change-owner') {
      w.owner.push({ auth: o.headers.Authorization, body: o.body });
      if (w.refuse) return { statusCode: 400, headers: { 'content-type': 'application/json' }, body: { message: w.refuse } };
      const who = PEOPLE.find((p) => p.email === o.body.newOwnerEmail);
      w.pg = { ...w.pg, owner_email: who.email, owner_name: who.name };
      return ok({ uid: w.pg.uid });
    }
    throw new Error('unexpected ' + o.method + ' ' + o.url);
  };
  w.fs = {
    readFileSync: (f) => { if (!(f in w.files)) throw new Error('ENOENT'); return w.files[f]; },
    writeFileSync: (f, s) => { w.files[f] = s; },
    renameSync: (a, b) => { w.files[b] = w.files[a]; delete w.files[a]; },
  };
  w.settings = { cacheDir: '/cache', bookingChat: CFG };
  return w;
}

const signedEvent = (ev, payload, secret = 'cal') => {
  const bytes = Buffer.from(JSON.stringify({ triggerEvent: ev, payload }), 'utf8');
  return { bytes, headers: { 'x-cal-signature-256': crypto.createHmac('sha256', secret).update(bytes).digest('hex') } };
};
const click = (w, action, extra = {}) => onAction({
  settings: w.settings, crypto, fs: w.fs, request: w.request,
  body: { user_id: 'u1', post_id: 'p1', context: { uid: 'bk1abc', token: tokenFor(crypto, 'act', 'bk1abc'), action, ...extra } },
});

test('times name the zone and share am/pm when both ends have it', () => {
  assert.equal(when('2026-12-08T20:30:00Z', '2026-12-08T21:00:00Z', 'America/New_York'), 'Tue 8 Dec, 3:30–4:00pm EST');
  assert.equal(when('2026-12-08T14:30:00Z', '2026-12-08T17:30:00Z', 'America/New_York'), 'Tue 8 Dec, 9:30am–12:30pm EST');
  assert.equal(when('2026-12-08T20:30:00Z', null, 'UTC'), 'Tue 8 Dec, 8:30pm UTC');
});

test('a booking post: what, guest, when, host, link, Take it and Give to the others', () => {
  const b = post(CFG, crypto, page(), { note: 'Alex was free and next in line.' });
  const a = b.props.attachments[0];
  const lines = a.text.split('\n');
  assert.equal(lines[0], '**New booking: Product demo**');
  assert.equal(lines[1], 'Guest: Dana (dana@acme.example)');
  assert.match(lines[2], /^When: .* C[SD]T$/);
  assert.equal(lines[3], 'Host: **Alex**');
  assert.equal(lines[4], '_Alex was free and next in line._');
  assert.equal(lines[5], '[Open in Booking](https://book.example.com/booking/bk1abc)');
  assert.match(post(CFG, crypto, page({ status: 'cancelled' })).props.attachments[0].text, /^\*\*Cancelled: Product demo/);
  assert.match(post(CFG, crypto, page({ status: 'cancelled' }), { heading: 'Moved' }).props.attachments[0].text, /^\*\*Moved: Product demo/);
  assert.match(post(CFG, crypto, page({ endTime: future(-1) })).props.attachments[0].text, /^\*\*Done: Product demo/);
  assert.match(post(CFG, crypto, page(), { heading: 'Rescheduled' }).props.attachments[0].text, /^\*\*Rescheduled: Product demo/);
  assert.deepEqual(a.actions.map((x) => x.id), ['take', 'give']);
  assert.equal(a.actions[0].name, 'Take it from Alex');
  assert.deepEqual(a.actions[1].options.map((o) => o.value), ['sam@example.com', 'jo@example.com']);
  assert.equal(a.actions[0].integration.context.token, tokenFor(crypto, 'act', 'bk1abc'));
  assert.deepEqual(post(CFG, crypto, page({ status: 'cancelled' })).props.attachments[0].actions, []);
  assert.deepEqual(post(CFG, crypto, page({ endTime: future(-1) })).props.attachments[0].actions, []);
});

test('Booking webhook: checks the signature, posts shared pages only, updates the post later', async () => {
  const w = world();
  const bad = signedEvent('BOOKING_CREATED', { uid: 'bk1abc' }, 'wrong');
  assert.equal((await onBooking({ settings: w.settings, crypto, fs: w.fs, request: w.request, ...bad })).skipped, 'bad signature');
  assert.equal(w.posts.length, 0);

  const ok = signedEvent('BOOKING_CREATED', { uid: 'bk1abc' });
  assert.equal((await onBooking({ settings: w.settings, crypto, fs: w.fs, request: w.request, ...ok })).result, 'posted');
  assert.equal(w.posts[0].channel_id, 'ch1');
  assert.deepEqual(w.joined, ['u2', 'u1'], 'people on the page with Chat accounts join the channel; Jo has none');

  w.pg = { ...w.pg, owner_email: 'sam@example.com', owner_name: 'Sam' };
  const moved = signedEvent('BOOKING_REASSIGNED', { uid: 'bk1abc', previousOrganizer: { name: 'Alex', email: 'alex@example.com' } });
  assert.equal((await onBooking({ settings: w.settings, crypto, fs: w.fs, request: w.request, ...moved })).result, 'updated');
  assert.match(w.puts[0].props.attachments[0].text, /Host: \*\*Sam\*\*/);
  assert.deepEqual([w.posts[1].root_id, w.posts[1].message], ['p1', 'Handed from Alex to Sam'], 'a handover is replied in the thread');

  const viaChat = signedEvent('BOOKING_REASSIGNED', { uid: 'bk1abc', previousOrganizer: { name: 'Sam', email: 'sam@example.com' }, reason: 'Chat: Jo took it from Sam' });
  await onBooking({ settings: w.settings, crypto, fs: w.fs, request: w.request, ...viaChat });
  assert.equal(w.posts[2].message, 'Jo took it from Sam', 'a Chat handover is told once, in its own words');

  const gone = signedEvent('BOOKING_CANCELLED', { uid: 'bk1abc' });
  await onBooking({ settings: w.settings, crypto, fs: w.fs, request: w.request, ...gone });
  assert.deepEqual([w.posts[3].root_id, w.posts[3].message], ['p1', 'Cancelled']);

  const solo = world(page({ uid: 'solo1x', scheduling_type: null }));
  const one = signedEvent('BOOKING_CREATED', { uid: 'solo1x' });
  assert.equal((await onBooking({ settings: solo.settings, crypto, fs: solo.fs, request: solo.request, ...one })).skipped, 'not a shared page');
  assert.equal(solo.posts.length, 0);
});

test('Take it: hands the booking to whoever clicked, and the post says so', async () => {
  const w = world();
  const r = await click(w, 'take');
  assert.equal(w.owner[0].auth, 'Bearer own');
  assert.equal(w.owner[0].body.newOwnerEmail, 'sam@example.com');
  assert.equal(w.owner[0].body.reason, 'Chat: Sam took it from Alex');
  assert.match(r.update.props.attachments[0].text, /Host: \*\*Sam\*\*/);
});

test('Give to: hands it to the person picked', async () => {
  const w = world();
  const r = await click(w, 'give', { selected_option: 'jo@example.com' });
  assert.equal(w.owner[0].body.newOwnerEmail, 'jo@example.com');
  assert.equal(w.owner[0].body.reason, 'Chat: Sam gave it to Jo');
  assert.match(r.update.props.attachments[0].text, /Host: \*\*Jo\*\*/);
});

test('buttons refuse a bad token, people not on the page, the current holder and Booking errors', async () => {
  const w = world();
  const forged = await onAction({ settings: w.settings, crypto, fs: w.fs, request: w.request, body: { user_id: 'u1', context: { uid: 'bk1abc', token: 'x', action: 'take' } } });
  assert.match(forged.ephemeral_text, /no longer works/);
  const stranger = await onAction({ settings: w.settings, crypto, fs: w.fs, request: w.request, body: { user_id: 'u9', context: { uid: 'bk1abc', token: tokenFor(crypto, 'act', 'bk1abc'), action: 'take' } } });
  assert.match(stranger.ephemeral_text, /Only people on this booking's page/);
  const already = await click(w, 'give', { selected_option: 'alex@example.com' });
  assert.match(already.ephemeral_text, /Alex is already the host/);
  w.refuse = 'change_owner_needs_app';
  const noApp = await click(w, 'take');
  assert.match(noApp.ephemeral_text, /hasn't connected the meeting app/);
  assert.equal(w.posts.length + w.puts.length, 0);
});
