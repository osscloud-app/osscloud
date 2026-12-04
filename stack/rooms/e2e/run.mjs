// End-to-end run of Deal rooms against a real workspace: staff make and
// publish a room; a customer enters its link with their email, a stranger's
// request is approved, a second browser passes the emailed code; the customer
// chats both ways, sends a file, invites a colleague, gets the proposal email
// and accepts with the code; the deal is won and the tabs are checked; a
// support question goes to the help desk and its answer comes back; the room
// closes, the customer writes, it reopens; /room answers.
//
// For a throwaway test workspace only: it makes real rooms, Chat posts,
// help desk conversations, quotes and agreements. Run it in the rooms
// container, with email going to a test mailbox (Mailpit):
//
//   docker compose exec -w /app rooms node e2e/run.mjs [--sign]
//
// --sign waits (up to E2E_SIGN_WAIT_S, 300) for someone to sign the agreement
// at the printed link; without it the deal is marked won by staff instead.
// Settings: E2E_STAFF (a seller's email), E2E_MAILPIT (http://mailpit:8025),
// E2E_SIGN_TEMPLATE (a Sign template id, if the seller has no default).

import fs from 'node:fs';
import { makeApps } from '../lib/apps.mjs';

const env = process.env;
const BASE = 'http://localhost:8080';
const STAFF = env.E2E_STAFF || 'seller@acme.example';
const MAILPIT = env.E2E_MAILPIT || 'http://mailpit:8025';
const SIGN = process.argv.includes('--sign');
const stamp = Date.now().toString(36);
const apps = makeApps(env);
const results = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  const t = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, note: note || '', ms: Date.now() - t });
    console.log(`  ok    ${name}${note ? ` (${note})` : ''}`);
  } catch (e) {
    results.push({ name, ok: false, note: e.message, ms: Date.now() - t });
    console.log(`  FAIL  ${name}: ${e.message}`);
  }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg); };
async function until(what, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(500);
  }
}

// Staff API, as the reverse proxy would send it.
async function staff(method, path, body) {
  const r = await fetch(`${BASE}/api/rooms${path}`, {
    method, headers: { 'X-Rooms-Key': env.ROOMS_API_KEY, 'X-Rooms-As': STAFF, 'X-Rooms-As-Name': 'E2E staff', 'X-Rooms-Groups': 'app-crm', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, ...d };
}

// A customer's browser: keeps its cookie.
function browser(token) {
  let cookie = '';
  const go = async (method, sub = '', body, type = 'application/json') => {
    const r = await fetch(`${BASE}/r/${token}${sub}`, {
      method, redirect: 'manual',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}) },
      body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body,
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: r.status, text, json };
  };
  return { go };
}

// The mailbox's messages to an address, newest first.
async function mails(to) {
  const d = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=20`)).json();
  return (d.messages || []).sort((a, b) => String(b.Created).localeCompare(String(a.Created)));
}
// The newest code emailed to an address after `since` (ms).
async function codeFor(to, since) {
  const m = await until(`the code for ${to}`, async () => (await mails(to)).find((x) => /is your code/.test(x.Subject) && Date.parse(x.Created) >= since - 2000));
  return /^(\d{6})/.exec(m.Subject)[1];
}
const chatPosts = async (channel, n = 5) => {
  const d = (await apps.chat.call('GET', `/api/v4/channels/${channel}/posts`, { query: { per_page: n } })).body;
  return d.order.map((id) => d.posts[id]);
};
const roomFile = (id) => JSON.parse(fs.readFileSync(`/data/rooms/${id}/room.json`, 'utf8'));

console.log(`Deal rooms end-to-end run ${stamp}, as ${STAFF}${SIGN ? ', with signing' : ''}`);
const customer = { name: 'Erin Test', email: `erin-${stamp}@globex.example` };
let room;
let token;
let cust;

await step('staff make a room with price options and a Sign template', async () => {
  const c = await staff('POST', '', { title: `E2E ${stamp}`, company: 'Globex', template: 'quick-quote' });
  check(c.ok, c.message || `status ${c.status}`);
  room = c.room;
  const page = room.page;
  page.content.push({ type: 'options', props: { id: 'opt', currency: 'USD', options: [{ name: 'Basic', price: 100 }, { name: 'Pro', price: 200, recommended: true }], addons: [], ...(env.E2E_SIGN_TEMPLATE ? { sign_template: env.E2E_SIGN_TEMPLATE } : {}) } });
  const u = await staff('PUT', `/${room.id}`, { page });
  check(u.ok, u.message);
  const s = await staff('PUT', `/${room.id}/settings`, { chat_on: true, onboarding_on: true, support_on: true });
  check(s.ok, s.message);
  return room.id;
});

await step('staff add the customer and publish', async () => {
  const p = await staff('POST', `/${room.id}/people`, customer);
  check(p.ok, p.message);
  token = p.person.link.split('/').pop();
  check(token.length === 32, 'the link token should be 32 characters');
  check(p.person.link === (await staff('GET', `/${room.id}`)).room.link, 'the person\'s link should be the room link');
  const pub = await staff('POST', `/${room.id}/publish`, { note: '' });
  check(pub.ok, pub.message);
  return `version ${pub.version}`;
});

await step('the room link asks for a work email; one on People gets in', async () => {
  cust = browser(token);
  const first = await cust.go('GET');
  check(/Enter your work email/.test(first.text), 'the entry screen should show');
  check(!first.text.includes(`E2E ${stamp}`), 'the entry screen must not show the room');
  check((await cust.go('GET', '/chat')).status === 401, 'the chat should be locked');
  const r = await cust.go('POST', '/enter', { email: customer.email, tz: 'Europe/Lisbon' });
  check(r.status === 200 && r.json.code === false, (r.json && r.json.message) || `status ${r.status}`);
  check((await cust.go('GET')).text.includes(`E2E ${stamp}`), 'the room should open');
});

await step('an email not on People asks the seller; approved, it gets the room link by email', async () => {
  const email = `ari-${stamp}@partner.example`;
  const ari = browser(token);
  const r = await ari.go('POST', '/enter', { email });
  check(r.json && r.json.requested, (r.json && r.json.message) || `status ${r.status}`);
  check(/We've asked .+ to give you access/.test(r.json.message), r.json.message);
  await until('the request email to the seller', async () => (await mails(STAFF)).find((x) => x.Subject === `${email} asks to open E2E ${stamp}`));
  const inv = (await staff('GET', `/${room.id}`)).room.invites.find((i) => i.email === email);
  check(inv && inv.kind === 'request', 'the request should wait under People');
  check((await staff('POST', `/${room.id}/invites/${inv.id}`, { approve: true })).ok, 'approve');
  await until('the room link email', async () => (await mails(email)).find((x) => /You can open/.test(x.Subject)));
  check((await ari.go('POST', '/enter', { email })).json.code === false, 'approved, the email gets in');
});

await step('a second browser for the same email needs the emailed code', async () => {
  const other = browser(token);
  const t = Date.now();
  check((await other.go('POST', '/enter', { email: customer.email })).json.code === true, 'a code should be asked');
  check(/Check it's you/.test((await other.go('GET')).text), 'the code page should show');
  check((await other.go('POST', '/code', {})).status === 200, 'the code should be sent');
  check((await other.go('POST', '/verify', { code: await codeFor(customer.email, t) })).status === 200, 'the code should be accepted');
  check((await other.go('GET')).text.includes(`E2E ${stamp}`), 'the room should open');
  return 'code from the mailbox';
});

let channel;
await step('the customer\'s message reaches the room\'s Chat channel, escaped', async () => {
  const r = await cust.go('POST', '/chat', { text: 'Hello from the test @channel **bold**' });
  check(r.status === 200, r.json && r.json.message);
  channel = roomFile(room.id).chat.channel_id;
  const p = await until('the post in Chat', async () => (await chatPosts(channel)).find((x) => x.message.includes('Hello from the test')));
  check(!p.message.includes('@channel'), 'the mention should be escaped');
});

await step('a team reply in Chat reaches the room', async () => {
  const admin = apps.chat.admin;
  check(admin, 'needs the sections token to post as a person');
  const me = (await admin('GET', '/api/v4/users/me')).body;
  await admin('POST', `/api/v4/channels/${channel}/members`, { json: { user_id: me.id }, ok: [400, 403] });
  await admin('POST', '/api/v4/posts', { json: { channel_id: channel, message: `Team reply ${stamp}` } });
  await until('the reply in the room', async () => ((await cust.go('GET', '/chat')).json.messages || []).some((x) => x.text === `Team reply ${stamp}`));
});

await step('a file from the customer arrives in Chat as an attachment; programs are refused', async () => {
  const blocked = await cust.go('POST', `/upload?name=${encodeURIComponent('setup.exe')}`, Buffer.alloc(100, 1), 'application/octet-stream');
  check(blocked.status === 400, 'an .exe should be refused');
  const r = await cust.go('POST', `/upload?name=${encodeURIComponent('Contacts.xlsx')}`, Buffer.alloc(4096, 7), 'application/octet-stream');
  check(r.status === 200, r.json && r.json.message);
  const p = await until('the file post', async () => (await chatPosts(channel)).find((x) => x.message.includes('Contacts.xlsx')));
  check((p.file_ids || []).length === 1, 'the post should carry the file');
});

await step('a colleague at the same company is invited and emailed the room link', async () => {
  const email = `sam-${stamp}@globex.example`;
  const r = await cust.go('POST', '/invite', { name: 'Sam Test', email });
  check(r.json && r.json.added, (r.json && r.json.message) || `status ${r.status}`);
  await until('the invitation email', async () => (await mails(email)).find((x) => /invited you/.test(x.Subject)));
});

await step('two readers each get their own reading time (the heat map\'s "Whose reading")', async () => {
  const email = `sam-${stamp}@globex.example`;
  const sam = browser(token);
  check((await sam.go('POST', '/enter', { email })).json.code === false, 'the colleague should get in');
  const ids = roomFile(room.id).page.content.map((b) => b.props.id);
  check(ids.length >= 2, 'the page should have two blocks');
  check((await cust.go('POST', '/e', { events: [{ type: 'open' }, { type: 'section', section: ids[0], ms: 40000 }] })).status === 204, 'Erin\'s reading should be kept');
  check((await sam.go('POST', '/e', { events: [{ type: 'open' }, { type: 'section', section: ids[1], ms: 25000 }] })).status === 204, 'Sam\'s reading should be kept');
  const a = (await staff('GET', `/${room.id}/activity`)).activity;
  const readers = a.people.filter((x) => x.sections && x.sections.length);
  const erin = readers.find((x) => x.name === customer.name);
  const samR = readers.find((x) => x.name === 'Sam Test');
  check(readers.length >= 2, `two readers expected, got ${readers.length}`);
  check(erin.sections[0].section === ids[0] && samR.sections[0].section === ids[1], 'each reader has their own blocks');
  return `${readers.length} readers`;
});

await step('Send proposal: logged for the email app; one email from Deal rooms to everyone, the seller in Cc', async () => {
  const draft = (await staff('GET', `/${room.id}/proposal`)).proposal;
  check(draft.body.includes(`/r/${token}`), 'the draft should have the room link');
  check((await staff('POST', `/${room.id}/proposal/send`, { via: 'email app' })).ok, 'the email app send should be logged');
  const sent = await staff('POST', `/${room.id}/proposal/send`, { via: 'deal rooms', subject: `Proposal ${stamp}` });
  check(sent.ok && sent.sent.to.length >= 3, sent.message || 'sent');
  await until('the proposal email', async () => (await mails(customer.email)).find((x) => x.Subject === `Proposal ${stamp}`));
  const a = (await staff('GET', `/${room.id}/activity`)).activity;
  check(a.proposals.length === 2, 'both should be in the room\'s activity');
  return `${sent.sent.to.length} in To`;
});

await step('the customer accepts with the emailed code: a quote and an agreement to sign', async () => {
  const ask = await cust.go('POST', '/accept', { block: 'opt', option: 1, addons: [], name: customer.name, email: customer.email, title: 'Ops lead' });
  check(ask.status === 401 && ask.json.code, 'accepting should ask for the code');
  const t = Date.now();
  check((await cust.go('POST', '/code', {})).status === 200, 'the code should be sent');
  check((await cust.go('POST', '/verify', { code: await codeFor(customer.email, t) })).status === 200, 'the code should be accepted');
  const r = await cust.go('POST', '/accept', { block: 'opt', option: 1, addons: [], name: customer.name, email: customer.email, title: 'Ops lead' });
  check(r.status === 200 && r.json.signing_url, (r.json && r.json.message) || `status ${r.status}`);
  const d = roomFile(room.id).deal;
  check(d.status === 'signing' && d.quote && d.doc_id, 'the deal should be waiting for a signature with a quote');
  if (SIGN) console.log(`\n  Sign here, as ${customer.name}: ${r.json.signing_url}\n`);
  return `quote ${d.quote.number}, agreement ${d.doc_id}`;
});

if (SIGN) {
  await step('the signature comes back: signed, won, emails sent, tabs added', async () => {
    await until('the signature', async () => ((await cust.go('GET', '/deal/status')).json || {}).status === 'signed', Number(env.E2E_SIGN_WAIT_S || 300) * 1000);
    await until('the signed emails', async () => (await mails(customer.email)).some((x) => /signed agreement/.test(x.Subject)));
    const r = await until('the tabs', async () => { const x = roomFile(room.id); return x.phase === 'onboarding' && x; });
    return Object.keys(r.pages).join(' + ');
  });
} else {
  await step('staff mark the deal won: the tabs are added', async () => {
    const r = await staff('POST', `/${room.id}/outcome`, { outcome: 'won' });
    check(r.ok && r.room.phase === 'onboarding', r.message || 'no tabs');
    return Object.keys(r.room.pages).join(' + ');
  });
}

await step('publishing untouched tabs is stopped; edited, kept and published, the welcome email goes', async () => {
  const refused = await staff('POST', `/${room.id}/publish`, { note: '' });
  check(refused.status === 409 && refused.not_ready.length, 'publishing should be stopped');
  const r = (await staff('GET', `/${room.id}`)).room;
  const page = r.pages.onboarding;
  const hero = page.content.find((b) => b.type === 'hero');
  hero.props.intro = `Our kick-off is on Monday (${stamp}).`;
  check((await staff('PUT', `/${room.id}`, { tab: 'onboarding', page })).ok, 'the tab should save');
  let left = (await staff('GET', `/${room.id}`)).room.not_ready;
  check(!left.some((g) => g.block === hero.props.id), 'the edited block should be ready');
  for (const g of left.filter((x) => /example text/.test(x.reason))) await staff('POST', `/${room.id}/ready`, { tab: g.tab, block: g.block });
  left = (await staff('GET', `/${room.id}`)).room.not_ready;
  const pub = await staff('POST', `/${room.id}/publish`, { note: '', force: left.length > 0 });
  check(pub.ok, pub.message);
  await until('the welcome email', async () => (await mails(customer.email)).some((x) => /Your onboarding with/.test(x.Subject)));
  return `${left.length} left after keeping, published ${left.length ? 'anyway' : 'clean'}`;
});

await step('the customer sees the tabs', async () => {
  const page = await cust.go('GET', '?tab=onboarding');
  check(/room-tabs/.test(page.text) && page.text.includes(`kick-off is on Monday (${stamp})`), 'the Onboarding tab should show the edit');
});

if (apps.helpdesk) {
  await step('a support question goes to the help desk and the answer comes back', async () => {
    const r = await cust.go('POST', '/support', { text: `How do we add users? (${stamp})` });
    check(r.status === 200, r.json && r.json.message);
    const uuid = await until('the conversation', async () => { const s = roomFile(room.id).support || {}; return Object.values(s)[0] && Object.values(s)[0].uuid; });
    await apps.helpdesk.call('POST', `/api/v1/conversations/${uuid}/messages`, { json: { message: `<p>Admin, then Users (${stamp}).</p>`, sender_type: 'agent', private: false, to: [customer.email] } });
    await until('the answer on the Support tab', async () => ((await cust.go('GET', '/support')).json.messages || []).some((x) => x.from === 'support' && x.text.includes(stamp)), 30000);
    return `conversation ${uuid.slice(0, 8)}`;
  });
} else {
  results.push({ name: 'support questions to the help desk', ok: true, note: 'skipped: no help desk here', ms: 0 });
  console.log('  skip  support questions (no help desk)');
}

await step('closed: the room opens read only; a message brings the channel back and mentions the lead', async () => {
  check((await staff('POST', `/${room.id}/outcome`, { outcome: 'close' })).ok, 'close');
  const page = await cust.go('GET');
  check(/You can still read it|it(&#39;|')s agreed/.test(page.text), 'the closed banner should show');
  check((await cust.go('POST', '/accept', { block: 'opt', option: 0 })).status === 403, 'accept should be refused');
  check((await cust.go('POST', '/chat', { text: `Back again ${stamp}` })).status === 200, 'the message should send');
  await until('the mention', async () => (await chatPosts(channel)).some((x) => /wrote after the room closed/.test(x.message)));
  check((await staff('POST', `/${room.id}/outcome`, { outcome: 'reopen' })).ok, 'reopen');
});

await step('/room in the channel answers', async () => {
  const admin = apps.chat.admin;
  const team = (await apps.chat.call('GET', `/api/v4/teams/name/${apps.chat.team}`)).body;
  const r = await admin('POST', '/api/v4/commands/execute', { json: { channel_id: channel, team_id: team.id, command: '/room help' }, ok: [400, 403, 500] });
  check(r.status === 200 && /room won/.test(JSON.stringify(r.body)), `status ${r.status}`);
});

await step('removing the customer locks out their browsers', async () => {
  const p = roomFile(room.id).people.find((x) => x.email === customer.email);
  check((await staff('DELETE', `/${room.id}/people/${p.id}`)).ok, 'remove');
  check(/Enter your work email/.test((await cust.go('GET')).text), 'the browser should be back at the entry screen');
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} passed${failed.length ? `; failed: ${failed.map((f) => f.name).join('; ')}` : ''}. Room ${room ? room.id : '-'}.`);
process.exit(failed.length ? 1 : 0);
