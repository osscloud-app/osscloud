// The gateway with phone calls, end to end: a finished call in the calls
// folder becomes the seller's meeting, is transcribed side by side, summed
// up, scored and filed in the CRM; a voicemail gets a call-back task.
// Whisper, the CRM and Claude are fakes on one local server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'gw-calls-'));
const app = join(root, 'app'), data = join(root, 'data'), calls = join(root, 'calls');
for (const d of [app, data, join(calls, 'acme')]) mkdirSync(d, { recursive: true });

const PERSON = '11111111-2222-4333-8444-555555555555';
const COMPANY = '66666666-7777-4888-9999-000000000000';
const seen = [];
const tasks = [];
const GUIDE = { sections: [
  { kind: 'new', name: 'First calls', goal: 'Book a meeting.', again: ['We spoke last week.'], steps: [{ label: 'Opening', say: ['Hi, it\'s Pat.'], tip: '' }, { label: 'Discovery', say: ['How do you do it today?'], tips: ['Then listen.'] }, { label: 'Close', say: ['Tuesday or Wednesday?'], tip: '' }], branchesTitle: '', branches: [], questions: ['How do you do it today?', 'Who decides?'], objections: [{ label: 'Send info', answer: 'Sure, and let\'s book 30 minutes.' }], close: { title: 'Book it', say: ['Tuesday or Wednesday?'] } },
  { kind: 'customer', name: 'Customers', goal: '', steps: [{ label: 'Check in', say: ['How is it going?'], tip: '' }], branchesTitle: '', branches: [], questions: [], objections: [], close: { title: '', say: [] } },
] };
const PROGRESS = { stage: 'new', outcome: 'call back', callBack: 'after Thursday', reached: 'Discovery', note: 'Sam does it by hand; call back after Thursday.', answers: [{ question: 'How do you do it today?', answer: 'By hand' }] };
const fake = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('latin1');
  const url = new URL(req.url, 'http://x');
  seen.push({ method: req.method, path: url.pathname, query: url.search, body });
  const json = (x) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(x)); };
  if (url.pathname === '/v1/audio/transcriptions') {
    const words = body.includes('SELLER-SIDE')
      ? [[' Hi', 0.5, 0.8], [' it\'s', 0.9, 1.1], [' Pat.', 1.1, 1.5], [' Shall', 6, 6.3], [' we', 6.3, 6.5], [' meet', 6.5, 6.8], [' Tuesday?', 6.8, 7.4]]
      : body.includes('VOICEMAIL') ? [[' Please', 0.4, 0.8], [' call', 0.8, 1.1], [' me', 1.1, 1.3], [' back.', 1.3, 1.8]]
        : [[' Hello', 2.5, 3], [' Pat.', 3, 3.4], [' Tuesday', 8, 8.5], [' works.', 8.5, 9]];
    return json({ text: '', segments: [{ no_speech_prob: 0.01, avg_logprob: -0.2, words: words.map(([word, start, end]) => ({ word, start, end })) }] });
  }
  if (url.pathname === '/v1/messages') {
    const r = JSON.parse(body);
    const out = r.system.includes('quick-reference guide') ? GUIDE
      : r.system.includes('note where it got to') ? PROGRESS
      : r.system.includes('coach')
      ? { overall: 7, summary: 'Friendly and to the point.', areas: [{ area: 'Next step', score: 5, comment: 'Booked Tuesday.', at: '0:06' }], strengths: [{ text: 'Clear ask', at: '0:06' }], tips: [{ text: 'Ask about goals first', instead: 'What would make this worth your time?', at: '0:02' }] }
      : { title: 'Booking a meeting', type: 'Follow-up', overview: 'Pat and Sam agreed to meet on Tuesday.', purpose: { text: 'Set up a meeting.', at: '0:00' }, takeaways: [], topics: [{ title: 'Meeting', at: '0:00', points: [] }], actionItems: [{ task: 'Send an invite for Tuesday', owner: 'Pat', at: '0:06' }] };
    return json({ stop_reason: 'end_turn', model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: JSON.stringify(out) }] });
  }
  if (url.pathname.startsWith('/.notetaker/twenty/rest/')) {
    assert.equal(req.headers['x-notetaker-key'], 'k'.repeat(64));
    const what = url.pathname.slice('/.notetaker/twenty/rest/'.length);
    if (req.method === 'GET' && what === 'people') {
      const f = url.searchParams.get('filter') || '';
      return json({ data: { people: f.includes('2125550100') || f.includes(PERSON) ? [{ id: PERSON, name: { firstName: 'Sam', lastName: 'Lee' }, companyId: COMPANY }] : [] } });
    }
    if (req.method === 'GET' && what === 'workspaceMembers') return json({ data: { workspaceMembers: [{ id: 'member-1', userEmail: 'pat@example.com' }] } });
    if (req.method === 'POST' && what === 'notes') return json({ data: { createNote: { id: 'note-1' } } });
    if (req.method === 'POST' && what === 'tasks') {
      const t = { id: `task-${tasks.length + 1}`, status: 'TODO', ...JSON.parse(body) };
      tasks.push(t);
      return json({ data: { createTask: t } });
    }
    if (req.method === 'GET' && what === 'tasks') {
      const f = url.searchParams.get('filter') || '';
      return json({ data: { tasks: tasks.filter((t) => t.status !== 'DONE' && f.includes(`title[eq]:"${t.title}"`) && f.includes(`assigneeId[eq]:"${t.assigneeId}"`)) } });
    }
    if (req.method === 'PATCH' && what.startsWith('tasks/')) {
      const t = tasks.find((x) => x.id === what.slice(6));
      Object.assign(t, JSON.parse(body));
      return json({ data: { updateTask: t } });
    }
    if (req.method === 'POST' && (what === 'noteTargets' || what === 'taskTargets')) return json({ data: { x: { id: 'target-1' } } });
    if (req.method === 'DELETE' && what.startsWith('notes/')) return json({ data: { deleteNote: { id: what.slice(6) } } });
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${fake.address().port}`;

const KEY = 'k'.repeat(64);
writeFileSync(join(app, 'workspaces.json'), JSON.stringify({ acme: { key: KEY, keySha256: createHash('sha256').update(KEY).digest('hex'), appsUrl: fakeUrl, timeZone: 'UTC', botName: 'Acme Notetaker', platforms: ['zoom'] } }));
writeFileSync(join(app, 'phone.json'), JSON.stringify({ acme: { wsUrl: 'wss://phone.example.com/ws', lines: { 'pat@example.com': { user: 'acme-1-web', password: 'p'.repeat(32), uri: 'sip:acme-1-web@phone.example.com', numbers: ['+12125550199', '+442079460199'], dial: [['44', '+442079460199'], ['1', '+12125550199']] } } } }));

const port = 18000 + Math.floor(Math.random() * 2000);
const gw = spawn(process.execPath, [join(here, '..', 'gateway', 'gateway.mjs')], {
  env: {
    ...process.env, GATEWAY_APP_DIR: app, GATEWAY_DATA_DIR: data, GATEWAY_CALLS_DIR: calls,
    GATEWAY_PORT: String(port), GATEWAY_TRANSCRIBE_PORT: String(port + 1),
    NOTETAKER_HOST: 'notetaker.example.com', STATE_SECRET: 's'.repeat(64),
    WHISPER_URL: fakeUrl, ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: fakeUrl, NOTE_INTERVAL_MS: '200', GATEWAY_CACHED_PER_PERSON: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
gw.stdout.on('data', (d) => { log += d; });
gw.stderr.on('data', (d) => { log += d; });
after(() => { gw.kill(); fake.close(); });

const gwFetch = (path, { email = 'pat@example.com', groups = 'app-phone|app-crm', ...opts } = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
  ...opts,
  headers: { 'X-Notetaker-Workspace': 'acme', 'X-Notetaker-Key': KEY, 'X-Person-Email': email, 'X-Person-Name': email === 'pat@example.com' ? 'Pat Doe' : 'Kim', 'X-Person-Groups': groups, ...(opts.headers || {}) },
});
const state = () => JSON.parse(readFileSync(join(data, 'state.json'), 'utf8'));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = fn(); if (v) return v; } catch { /* not yet */ }
    if (Date.now() > end) throw new Error(`timed out\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const old = new Date(Date.now() - 60_000);
function leaveCall(id, files, details) {
  for (const [suffix, text] of Object.entries(files)) writeFileSync(join(calls, 'acme', `${id}${suffix}.wav`), `RIFF....${text}`);
  const p = join(calls, 'acme', `${id}.json`);
  writeFileSync(p, JSON.stringify({ id, workspace: 'acme', seller: 'pat@example.com', sellerNumber: '+12125550199', personId: '', startedAt: 1796000000, endedAt: 1796000130, recording: true, ...details }));
  utimesSync(p, old, old);
}

await until(() => /notetaker gateway on/.test(log));

test('a seller gets their line login; others do not', async () => {
  // Seen once, so the gateway knows Pat's name.
  const r = await gwFetch('/gw/phone');
  assert.equal(r.status, 200);
  const l = await r.json();
  assert.equal(l.user, 'acme-1-web');
  assert.deepEqual(l.numbers, ['+12125550199', '+442079460199']);
  assert.deepEqual(l.dial[0], ['44', '+442079460199']);
  assert.equal((await gwFetch('/gw/phone', { groups: 'app-crm' })).status, 403);
  assert.equal((await gwFetch('/gw/phone', { email: 'kim@example.com' })).status, 404);
});

const CALL = 'call_acme_20261130201500_17960000001';
test('an answered call is transcribed, summed up, scored and filed', async () => {
  leaveCall(CALL, { '': 'MIX', '-us': 'SELLER-SIDE', '-them': 'CUSTOMER-SIDE' }, { direction: 'out', customer: '+12125550100', status: 'ANSWER', talkS: 150 });
  const b = await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === CALL && x.done));
  assert.equal(b.kind, 'call');
  assert.equal(b.by, 'Pat Doe');
  assert.deepEqual(b.contact, { type: 'person', id: PERSON, name: 'Sam Lee', companyId: COMPANY });
  assert.equal(b.noteId, 'note-1');
  assert.ok(existsSync(join(calls, 'acme', `${CALL}.done.json`)));
  const m = JSON.parse(readFileSync(join(data, 'meetings', `${CALL}.json`), 'utf8'));
  assert.deepEqual(m.lines.map((l) => [l.s, l.text]), [['Pat Doe', 'Hi it\'s Pat.'], ['Sam Lee', 'Hello Pat.'], ['Pat Doe', 'Shall we meet Tuesday?'], ['Sam Lee', 'Tuesday works.']]);
  assert.equal(m.summary.type, 'Follow-up');
  assert.equal(m.scorecard.overall, 7);
  assert.equal(b.progress.reached, 'Discovery');
  assert.equal(b.progress.outcome, 'call back');
  assert.equal(m.scorecard.areas.find((a) => a.area === 'Next step').t, 6);
  assert.ok(m.talk.sellerShare > 0);
  const note = seen.find((x) => x.path.endsWith('/rest/notes'));
  const md = JSON.parse(note.body).bodyV2.markdown;
  assert.match(md, /Pat Doe called Sam Lee at \+1 \(212\) 555-0100 from \+1 \(212\) 555-0199/);
  assert.doesNotMatch(md, /Friendly|score/i, 'the scorecard stays out of the CRM');
  assert.ok(seen.some((x) => x.path.endsWith('/rest/noteTargets') && x.body.includes(COMPANY)));
  // The coaching prompt carries the measured numbers.
  assert.ok(seen.some((x) => x.path === '/v1/messages' && x.body.includes('Measured: salesperson talked')));
});

test('the scorecard is the seller\'s and the phone admins\'', async () => {
  const mine = await (await gwFetch(`/gw/bots/${CALL}`)).json();
  assert.equal(mine.kind, 'call');
  assert.equal(mine.scorecard.overall, 7);
  assert.equal(mine.call.number, '+1 (212) 555-0100');
  assert.equal(mine.talkTarget, 45);
  assert.deepEqual(mine.progress, { outcome: 'call back', callBack: 'after Thursday', reached: 'Discovery' });
  const crmUser = await (await gwFetch(`/gw/bots/${CALL}`, { email: 'kim@example.com', groups: 'app-crm' })).json();
  assert.equal(crmUser.summary.title, 'Booking a meeting', 'filed on a contact: open to CRM users');
  assert.equal(crmUser.scorecard, undefined);
  const admin = await (await gwFetch(`/gw/bots/${CALL}`, { email: 'kim@example.com', groups: 'app-phone-admin' })).json();
  assert.equal(admin.scorecard.overall, 7);
});

test('the recording streams with ranges', async () => {
  const r = await gwFetch(`/gw/bots/${CALL}/video`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-type'), 'audio/wav');
  assert.equal(await r.text(), 'RIFF');
});

test('a voicemail gets a call-back task for the seller', async () => {
  const id = 'call_acme_20261130203000_17960000002';
  leaveCall(id, { '-vm': 'VOICEMAIL' }, { direction: 'in', customer: '+12025550123', status: 'NOANSWER', talkS: 0, voicemail: true, startedAt: 1796000100, endedAt: 1796000130 });
  const b = await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === id && x.done));
  assert.equal(b.call.status, 'Voicemail');
  assert.equal(b.contact, null, 'no CRM person with that number');
  assert.equal(b.taskId, 'task-1');
  const task = JSON.parse(seen.find((x) => x.method === 'POST' && x.path.endsWith('/rest/tasks')).body);
  assert.equal(task.title, 'Call back +1 (202) 555-0123');
  assert.equal(task.assigneeId, 'member-1');
  const m = JSON.parse(readFileSync(join(data, 'meetings', `${id}.json`), 'utf8'));
  assert.equal(m.lines[0].text, 'Please call me back.');
  assert.equal(m.scorecard, undefined, 'no coaching for a voicemail');
});

test('an unanswered call is listed but not transcribed', async () => {
  const id = 'call_acme_20261130204000_17960000003';
  leaveCall(id, {}, { direction: 'out', customer: '+12125550100', status: 'NOANSWER', talkS: 0, recording: false, startedAt: 1796000300, endedAt: 1796000330 });
  const b = await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === id && x.done));
  assert.equal(b.ended.recorded, false);
  assert.equal(b.tx, undefined);
  const list = await (await gwFetch('/gw/meetings')).json();
  const card = list.meetings.find((x) => x.id === id);
  assert.equal(card.call.status, 'No answer');
  assert.equal(card.title, 'No answer with Sam Lee');
});

test('after its transcript, a call keeps only the mixed recording', () => {
  assert.ok(existsSync(join(calls, 'acme', `${CALL}.wav`)));
  assert.ok(!existsSync(join(calls, 'acme', `${CALL}-us.wav`)));
  assert.ok(!existsSync(join(calls, 'acme', `${CALL}-them.wav`)));
});

test('older calls leave state.json but stay in the store and keep working', async () => {
  const cached = state().bots['acme|pat@example.com'].map((b) => b.id);
  assert.ok(!cached.includes(CALL), 'only the newest 2 finished items stay in state.json');
  assert.ok(existsSync(join(data, 'conversations.db')));
  const r = await gwFetch(`/gw/bots/${CALL}`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).scorecard.overall, 7);
});

test('the Calls tab: pages, views, search and who sees scores', async () => {
  const list = async (q, opts) => (await gwFetch(`/gw/conversations?kind=call&${q}`, opts)).json();
  const mine = await list('scope=mine');
  assert.equal(mine.total, 3);
  assert.deepEqual(mine.rows.map((x) => x.id).slice(-1), [CALL], 'newest first');
  const first = mine.rows.find((x) => x.id === CALL);
  assert.equal(first.score, 7);
  assert.equal(first.progress.outcome, 'call back');
  assert.equal((await list('scope=mine&view=answered')).total, 1);
  assert.equal((await list('scope=mine&view=missed')).total, 1);
  assert.equal((await list('scope=mine&view=voicemail')).total, 1);
  const found = await list('scope=mine&q=tuesday');
  assert.equal(found.total, 1, 'transcript search');
  assert.deepEqual(found.rows[0].hits.map((h) => h.text), ['Shall we meet Tuesday?', 'Tuesday works.'], 'the lines that match');
  assert.equal((await list('scope=mine&contact=202')).total, 1, 'number filter');
  const paged = await list('scope=mine&size=5&page=7');
  assert.deepEqual([paged.page, paged.pages, paged.size], [1, 1, 5]);
  const teamCrm = await list('scope=team', { email: 'kim@example.com', groups: 'app-phone|app-crm' });
  assert.ok(teamCrm.rows.length >= 1, 'CRM users see calls filed on a contact');
  assert.ok(teamCrm.rows.every((x) => x.score === null), 'not their calls: no scores');
  const admin = await list('scope=team', { email: 'kim@example.com', groups: 'app-phone-admin' });
  assert.equal(admin.total, 3, 'phone admins see every call');
  assert.equal(admin.canTeam, true);
  assert.equal((await list('scope=mine', { groups: 'app-phone' })).canTeam, false, 'no CRM, not an admin: no Team view');
  assert.equal(admin.rows.find((x) => x.id === CALL).score, 7);
  assert.equal((await gwFetch('/gw/conversations?kind=call', { groups: 'app-crm' })).status, 403);
});

test('the guide: the playbook as sections, for sellers', async () => {
  let g;
  for (let i = 0; i < 80 && !(g = await (await gwFetch('/gw/phone/guide')).json()).ready; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(g.ready);
  assert.deepEqual(g.guide.sections.map((x) => x.kind), ['new', 'customer']);
  assert.equal(g.guide.sections[0].steps[1].label, 'Discovery');
  assert.equal((await gwFetch('/gw/phone/guide', { groups: 'app-crm' })).status, 403);
});

test('before the next call: what earlier calls with the customer got to', async () => {
  for (const q of [`person=${PERSON}`, 'number=2125550100']) {
    const c = await (await gwFetch(`/gw/phone/context?${q}`)).json();
    assert.equal(c.name, 'Sam Lee');
    assert.equal(c.stage, 'new');
    assert.equal(c.last.reached, 'Discovery');
    assert.equal(c.last.callBack, 'after Thursday');
    assert.equal(c.attempts, 1, 'the unanswered call since');
    assert.deepEqual(c.answers, { 'How do you do it today?': 'By hand' });
  }
  const none = await (await gwFetch('/gw/phone/context?number=2025550000')).json();
  assert.equal(none.last, null);
  assert.equal(none.calls, 0);
  assert.equal((await gwFetch('/gw/phone/context')).status, 400);
  assert.equal((await gwFetch(`/gw/phone/context?person=${PERSON}`, { groups: 'app-crm' })).status, 403);
});

test('the next call\'s scorecard knows what earlier calls covered', async () => {
  const id = 'call_acme_20261130210000_17960000004';
  const before = seen.length;
  leaveCall(id, { '': 'MIX', '-us': 'SELLER-SIDE', '-them': 'CUSTOMER-SIDE' }, { direction: 'out', customer: '+12125550100', status: 'ANSWER', talkS: 150, startedAt: 1796000600, endedAt: 1796000750 });
  await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === id && x.done));
  const coach = seen.slice(before).find((x) => x.path === '/v1/messages' && x.body.includes('You coach'));
  assert.match(coach.body, /Earlier contact with this customer/);
  assert.match(coach.body, /after Thursday/);
  assert.match(coach.body, /Already answered: How do you do it today\? .{1,8} By hand/);
});

test('the seller hides a call from the team, then shows it again', async () => {
  const id = 'call_acme_20261130210000_17960000004';
  const post = (body, opts = {}) => gwFetch(`/gw/bots/${id}/hide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...opts });
  const kim = { email: 'kim@example.com', groups: 'app-phone|app-crm' };
  const teamIds = async (opts) => (await (await gwFetch('/gw/conversations?kind=call&scope=team', opts)).json()).rows.map((x) => x.id);
  const callsSeen = async (opts) => (await (await gwFetch(`/gw/phone/context?person=${PERSON}`, opts)).json()).calls;
  assert.ok((await teamIds(kim)).includes(id));
  const kimCallsBefore = await callsSeen(kim);
  assert.equal((await post({ hidden: true }, kim)).status, 404, 'only the seller can hide it');

  const before = seen.length;
  const r = await post({ hidden: true });
  assert.deepEqual(await r.json(), { hidden: true, note: 'removed' });
  assert.ok(seen.slice(before).some((x) => x.method === 'DELETE' && x.path.endsWith('/rest/notes/note-1')), 'its CRM note comes down');
  assert.equal((await gwFetch(`/gw/bots/${id}`, kim)).status, 404, 'a colleague can\'t open it');
  assert.equal((await gwFetch(`/gw/bots/${id}/video`, kim)).status, 404);
  assert.ok(!(await teamIds(kim)).includes(id), 'nor see it in the team list');
  assert.equal(await callsSeen(kim), kimCallsBefore - 1, 'nor in the customer\'s history');
  const admin = { email: 'kim@example.com', groups: 'app-phone-admin' };
  const a = await (await gwFetch(`/gw/bots/${id}`, admin)).json();
  assert.equal(a.hidden, true, 'phone admins still open it');
  assert.ok((await teamIds(admin)).includes(id));
  const own = await (await gwFetch(`/gw/bots/${id}`)).json();
  assert.deepEqual([own.hidden, own.canHide, own.hasNote, own.noteRemoved], [true, true, false, true]);
  assert.equal((await (await gwFetch('/gw/conversations?kind=call&scope=mine')).json()).rows.find((x) => x.id === id).hidden, true);

  const again = seen.length;
  assert.deepEqual(await (await post({ hidden: false })).json(), { hidden: false, note: 'filing' });
  await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === id && x.done && x.noteId));
  assert.ok(seen.slice(again).some((x) => x.method === 'POST' && x.path.endsWith('/rest/notes')), 'the note is filed again');
  assert.equal((await gwFetch(`/gw/bots/${id}`, kim)).status, 200);
  assert.ok((await teamIds(kim)).includes(id));
});

test('hiding can keep the CRM note', async () => {
  const id = 'call_acme_20261130210000_17960000004';
  const before = seen.length;
  const r = await gwFetch(`/gw/bots/${id}/hide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hidden: true, crmNote: false }) });
  assert.deepEqual(await r.json(), { hidden: true, note: 'kept' });
  assert.ok(!seen.slice(before).some((x) => x.method === 'DELETE'));
  assert.deepEqual(await (await gwFetch(`/gw/bots/${id}/hide`, { method: 'POST', body: JSON.stringify({ hidden: false }) })).json(), { hidden: false, note: 'none' });
});

test('the seller deletes a call: files, transcript and note go', async () => {
  const r = await gwFetch(`/gw/bots/${CALL}/delete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 200);
  assert.ok(!readdirSync(join(calls, 'acme')).some((f) => f.startsWith(CALL)));
  assert.ok(!existsSync(join(data, 'meetings', `${CALL}.json`)));
});

test('the playbook: admins change it, sellers read it', async () => {
  assert.equal((await gwFetch('/gw/phone/playbook', { method: 'POST', body: JSON.stringify({ playbook: 'Ask three questions.' }) })).status, 403);
  const r = await gwFetch('/gw/phone/playbook', { method: 'POST', groups: 'app-phone-admin', body: JSON.stringify({ playbook: 'Ask three questions.' }) });
  assert.equal(r.status, 200);
  const g = await (await gwFetch('/gw/phone/playbook')).json();
  assert.equal(g.playbook, 'Ask three questions.');
  assert.equal(g.canEdit, false);
});

test('another voicemail from the same caller is added to the open call-back task', async () => {
  const id = 'call_acme_20261130203500_17960000009';
  leaveCall(id, { '-vm': 'VOICEMAIL' }, { direction: 'in', customer: '+12025550123', status: 'NOANSWER', talkS: 0, voicemail: true, startedAt: 1796000400, endedAt: 1796000430 });
  const b = await until(() => state().bots['acme|pat@example.com']?.find((x) => x.id === id && x.done));
  assert.equal(b.taskId, 'task-1');
  assert.equal(seen.filter((x) => x.method === 'POST' && x.path.endsWith('/rest/tasks')).length, 1, 'no second task');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].bodyV2.markdown.match(/left a voicemail/g).length, 2);
  assert.ok(tasks[0].bodyV2.markdown.includes(id));
});
