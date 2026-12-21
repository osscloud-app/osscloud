// Each tool against fake apps: what it asks the app, and what it refuses.

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeApps } from '../lib/apps.mjs';
import { access } from '../lib/auth.mjs';
import { TOOLS, visible } from '../tools/index.mjs';
import { campaignTask } from '../tools/crm.mjs';
import { regionName, countryName } from '../tools/regions.mjs';
import { fakeRequest, user } from './helpers.mjs';

const ENV = {
  CRM_HOST: 'crm.acme.test', HELPDESK_HOST: 'support.acme.test', INVOICE_HOST: 'invoice.acme.test', SIGN_HOST: 'sign.acme.test',
  PM_HOST: 'pm.acme.test', CHAT_HOST: 'chat.acme.test', MKT_HOST: 'mkt.acme.test', STATUS_HOST: 'status.acme.test',
  BOOK_HOST: 'book.acme.test', FLOWS_HOST: 'flows.acme.test', AUTH_HOST: 'auth.acme.test',
  TWENTY_API_KEY: 'tw', HELPDESK_API_TOKEN: 'k:s', INVOICENINJA_ADMIN_EMAIL: 'owner@acme.test', INVOICENINJA_ADMIN_PASSWORD: 'pw',
  DOCUMENSO_API_TOKEN: 'doc', PLANE_TOKEN: 'pl', PLANE_WORKSPACE: 'acme', MCP_CHAT_ADMIN_TOKEN: 'mma', MCP_CHAT_BOT_TOKEN: 'mmb',
  MCP_CHAT_TEAM: 'acme', MAUTIC_API_PASSWORD: 'm', KENER_API_KEY: 'ke', MCP_N8N_SECRET: 'sec', BOOKING_OWNER_API_SECRET: 'own', N8N_API_KEY: 'n8', PROVISION_AK_TOKEN: 'ak',
  TABLES_HOST: 'tables.acme.test', TABLES_API_KEY: 'tk', TABLES_SPACE_ID: 'spc1',
  NOTETAKER_HOST: 'notes.example.test', NOTETAKER_KEY: 'nk', WORKSPACE_ID: 'acme', APPS_HOST: 'apps.acme.test',
  MCP_HOST: 'mcp.acme.test', SOCIAL_HOST: 'social.acme.test', COMPOSE_PROFILES: 'social,rooms,links', MCP_SOCIAL_KEY: 'sk', ROOMS_API_KEY: 'roomkey', ROOMS_HOST: 'rooms.acme.test',
  LINKS_HOST: 'links.acme.test', LINKS_SHORT_HOST: 'l.acme.test', LINKS_API_KEY: 'lk', SOCIAL_RENDER_KEY: 'rk', AUDIT_DIR: os.tmpdir(),
};
const ALL = ['app-assistant', 'app-crm', 'app-helpdesk', 'app-booking', 'app-invoice', 'app-sign', 'app-pm', 'app-chat', 'app-marketing', 'app-status'];

function setup(routes, groups = ALL, env = ENV, fetch = undefined) {
  const req = fakeRequest({ 'GET /api/categories': CATEGORIES, ...routes });
  const apps = makeApps(env, req, { fetch });
  const u = user(groups);
  const can = access(groups);
  const tools = visible(can, apps);
  const run = (name, args = {}, extra = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`${name} isn't visible`);
    return t.run(args, { user: u, can, apps, ...extra });
  };
  return { req, run, tools: tools.map((t) => t.name) };
}
const last = (req, key) => [...req.calls].reverse().find((c) => c.key === key);
const SENT_AS = { 'GET /api/emails': () => ({ emails: { 3: { id: 3, fromName: 'Jane Doe', fromAddress: 'jane@mail.acme.example' } } }) };
const omit = (o, ...keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

test('every tool has a name, title, description and an object schema', () => {
  for (const t of TOOLS) {
    assert.ok(t.title && t.description && typeof t.run === 'function', t.name);
    assert.ok(!t.input.type || t.input.type === 'object', t.name);
  }
});

test('an app without a credential shows no tools', () => {
  const { tools } = setup({}, ALL, { ...ENV, TWENTY_API_KEY: '', KENER_API_KEY: '' });
  assert.ok(!tools.some((n) => n.startsWith('crm_')));
  assert.ok(!tools.some((n) => n.startsWith('status_')));
  assert.ok(tools.includes('helpdesk_search'));
});

test('a person sees only the apps People gives them', () => {
  const { tools } = setup({}, ['app-assistant', 'app-crm']);
  assert.ok(tools.includes('crm_search') && tools.includes('lookup_contact'));
  assert.ok(!tools.some((n) => /^(helpdesk|invoice|people|automation)_/.test(n)));
});

test('admin-only tools: status incidents need the status admin group; People and automations need a workspace admin', () => {
  const member = setup({}).tools;
  assert.ok(member.includes('status_current'));
  assert.ok(!member.includes('status_create_incident'));
  assert.ok(!member.includes('people_list') && !member.includes('automation_run'));
  const sAdmin = setup({}, [...ALL, 'app-status-admin']).tools;
  assert.ok(sAdmin.includes('status_create_incident'));
  const ws = setup({}, ['admins']).tools;
  assert.ok(ws.includes('people_get') && ws.includes('automation_list'));
  assert.equal(ws.length, TOOLS.length);
});

test('crm_add_note: a note with the "via Claude" mark, linked to the person', async () => {
  const { req, run } = setup({
    'POST /rest/notes': () => ({ data: { createNote: { id: 'n1' } } }),
    'POST /rest/noteTargets': () => ({ data: { createNoteTarget: { id: 't1' } } }),
  });
  const r = await run('crm_add_note', { target_type: 'person', target_id: 'p1', title: 'Call', body: 'Wants a quote.' });
  assert.equal(r.note_id, 'n1');
  const note = last(req, 'POST /rest/notes');
  assert.equal(note.host, 'crm.acme.test');
  assert.equal(note.headers.Authorization, 'Bearer tw');
  assert.match(note.body.bodyV2.markdown, /Wants a quote\.\n\n_via Claude for Jane Doe \(jane@acme\.example\)_/);
  assert.deepEqual(last(req, 'POST /rest/noteTargets').body, { noteId: 'n1', targetPersonId: 'p1' });
});

test('crm_add_note: the mark names the AI app the person signed in from', async () => {
  const { req, run } = setup({
    'POST /rest/notes': () => ({ data: { createNote: { id: 'n1' } } }),
    'POST /rest/noteTargets': () => ({ data: { createNoteTarget: { id: 't1' } } }),
  });
  await run('crm_add_note', { target_type: 'person', target_id: 'p1', title: 'Call', body: 'Wants a quote.' }, { user: user(ALL, { via: 'ChatGPT' }) });
  assert.match(last(req, 'POST /rest/notes').body.bodyV2.markdown, /_via ChatGPT for Jane Doe \(jane@acme\.example\)_/);
});

const MEMBERS = () => ({ data: { workspaceMembers: [
  { id: 'm1', userEmail: 'Jane@acme.example', name: { firstName: 'Jane', lastName: 'Doe' } },
  { id: 'm2', userEmail: 'sam@acme.example', name: { firstName: 'Sam', lastName: 'Lee' } },
  { id: 'm3', userEmail: 'sam.k@acme.example', name: { firstName: 'Sam', lastName: 'King' } },
] } });

test('crm_create_task goes to the person asking, or to the member named', async () => {
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'POST /rest/tasks': () => ({ data: { createTask: { id: 't1' } } }),
    'POST /rest/taskTargets': () => ({ data: { createTaskTarget: { id: 'tt1' } } }),
  });
  let r = await run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', due: '2026-12-01' });
  assert.deepEqual([r.task_id, r.assigned_to], ['t1', 'Jane Doe']);
  assert.equal(last(req, 'POST /rest/tasks').body.assigneeId, 'm1');
  r = await run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', assignee: 'sam lee' });
  assert.equal(last(req, 'POST /rest/tasks').body.assigneeId, 'm2');
  r = await run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', assignee: 'SAM.K@acme.example' });
  assert.equal(last(req, 'POST /rest/tasks').body.assigneeId, 'm3');
  r = await run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', assignee: 'nobody' });
  assert.equal(last(req, 'POST /rest/tasks').body.assigneeId, undefined);
  assert.equal(r.assigned_to, 'nobody');
  await assert.rejects(run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', assignee: 'Sam' }), /More than one.*Sam Lee, Sam King/);
  await assert.rejects(run('crm_create_task', { target_type: 'person', target_id: 'p1', title: 'Call', assignee: 'Pat' }), /Nobody in the CRM matches "Pat"\. Members: Jane Doe/);
  assert.deepEqual(last(req, 'POST /rest/taskTargets').body, { taskId: 't1', targetPersonId: 'p1' });
});

test('campaign tasks: on the contact\'s person, added if missing, once per open title, to the named member', async () => {
  let people = [];
  let tasks = [];
  const req = fakeRequest({
    'GET /rest/people': ({ query }) => (/marketingId/.test(query.filter) ? { status: 400, body: { error: 'no field' } }
      : { data: { people: people.filter((p) => query.filter.includes(p.emails.primaryEmail)) } }),
    'POST /rest/people': ({ body }) => { const p = { id: 'p9', ...body }; people.push(p); return { data: { createPerson: p } }; },
    'GET /rest/taskTargets': () => ({ data: { taskTargets: tasks.map((t) => ({ task: t })) } }),
    'GET /rest/workspaceMembers': MEMBERS,
    'POST /rest/tasks': ({ body }) => { const t = { id: `t${tasks.length + 1}`, ...body }; tasks.push(t); return { data: { createTask: t } }; },
    'POST /rest/taskTargets': () => ({ data: { createTaskTarget: { id: 'x' } } }),
  });
  const ctx = { apps: makeApps(ENV, req) };
  const now = Date.parse('2026-12-01T09:00:00Z');
  const d = { email: ' Pat@Globex.example', contact_id: '41', firstname: 'Pat', lastname: '', title: 'Call 1', details: 'Script: hi, 50% off', due_days: '2', assignee: 'sam@acme.example', campaign: 'Spring' };
  let r = await campaignTask(ctx, d, now);
  assert.deepEqual([r.created, r.person, r.person_added, r.assigned_to], [true, 'p9', true, 'sam@acme.example']);
  assert.deepEqual(people[0].name, { firstName: 'Pat', lastName: '' });
  assert.equal(people[0].emails.primaryEmail, 'pat@globex.example');
  const t = tasks[0];
  assert.deepEqual([t.title, t.status, t.assigneeId, t.dueAt], ['Call 1', 'TODO', 'm2', '2026-12-03T17:00:00.000Z']);
  assert.equal(t.bodyV2.markdown, 'Script: hi, 50% off\n\n_From the email campaign "Spring"_');
  r = await campaignTask(ctx, d, now);
  assert.deepEqual([r.skipped, tasks.length], ['already has this task', 1]);
  tasks[0].status = 'DONE';
  r = await campaignTask(ctx, { ...d, assignee: 'gone@acme.example' }, now);
  assert.deepEqual([r.created, r.person_added, r.assigned_to, tasks[1].assigneeId], [true, false, null, undefined]);
  assert.deepEqual(await campaignTask(ctx, { title: 'x' }), { skipped: 'the contact has no email address' });
});

test('crm_create_person returns the existing person instead of a duplicate', async () => {
  const { req, run } = setup({
    'GET /rest/people': () => ({ data: { people: [{ id: 'p9', name: { firstName: 'Ann' }, emails: { primaryEmail: 'ann@globex.test' } }] } }),
  });
  const r = await run('crm_create_person', { email: 'Ann@Globex.test', first_name: 'Ann' });
  assert.equal(r.already_there, true);
  assert.equal(r.id, 'p9');
  assert.match(last(req, 'GET /rest/people').query.filter, /emails\.primaryEmail\[eq\]:"ann@globex\.test"/);
  assert.ok(!req.calls.some((c) => c.key === 'POST /rest/people'));
});

test('crm_create_opportunity links the person and their company, and notes who added it', async () => {
  const { req, run } = setup({
    'GET /rest/opportunities': () => ({ data: { opportunities: [] } }),
    'GET /rest/people/p1': () => ({ data: { person: { id: 'p1', name: { firstName: 'Ann', lastName: 'Lee' }, companyId: 'c1' } } }),
    'POST /rest/opportunities': () => ({ data: { createOpportunity: { id: 'o1', name: 'Globex - annual plan', stage: 'MEETING', companyId: 'c1' } } }),
    'POST /rest/notes': () => ({ data: { createNote: { id: 'n1' } } }),
    'POST /rest/noteTargets': () => ({ data: { createNoteTarget: { id: 't1' } } }),
  });
  const r = await run('crm_create_opportunity', { name: 'Globex - annual plan', person_id: 'p1', stage: 'meeting', amount: 4000, currency: 'usd', close_date: '2027-01-31' });
  assert.equal(r.created, true);
  assert.equal(r.point_of_contact, 'Ann Lee');
  assert.deepEqual(last(req, 'POST /rest/opportunities').body, {
    name: 'Globex - annual plan', pointOfContactId: 'p1', companyId: 'c1', stage: 'MEETING',
    amount: { amountMicros: 4000000000, currencyCode: 'USD' }, closeDate: '2027-01-31T17:00:00.000Z',
  });
  assert.deepEqual(last(req, 'POST /rest/noteTargets').body, { noteId: 'n1', targetOpportunityId: 'o1' });
  assert.match(last(req, 'POST /rest/notes').body.bodyV2.markdown, /via Claude for Jane Doe/);
});

test('crm_create_opportunity returns one with the same name, and checks its inputs', async () => {
  const { req, run } = setup({ 'GET /rest/opportunities': () => ({ data: { opportunities: [{ id: 'o9', name: 'Globex - annual plan', stage: 'NEW' }] } }) });
  const r = await run('crm_create_opportunity', { name: 'Globex - annual plan', person_id: 'p1' });
  assert.equal(r.already_there, true);
  assert.equal(r.id, 'o9');
  assert.ok(!req.calls.some((c) => c.key === 'POST /rest/opportunities'));
  await assert.rejects(run('crm_create_opportunity', { name: 'X', person_id: 'p1', amount: 5 }), /currency/);
  await assert.rejects(run('crm_create_opportunity', { name: 'X', person_id: 'p1', close_date: 'Jan 31' }), /YYYY-MM-DD/);
});

test('crm_search keeps quotes and wildcards out of the filter', async () => {
  const { req, run } = setup({ 'GET /rest/people': () => ({ data: { people: [] } }), 'GET /rest/companies': () => ({ data: { companies: [] } }), 'GET /rest/opportunities': () => ({ data: { opportunities: [] } }) });
  await run('crm_search', { query: 'a"b%c', types: ['companies'] });
  assert.equal(last(req, 'GET /rest/companies').query.filter, 'name[ilike]:"%abc%"');
});

test('helpdesk_add_private_note is private, and finds the ticket by its reference', async () => {
  const { req, run } = setup({
    'GET /api/v1/conversations/search': () => ({ data: [{ uuid: '11111111-2222-3333-4444-555555555555', reference_number: 'K7Q2MX' }] }),
    'GET /api/v1/messages/search': () => ({ data: [] }),
    'POST /api/v1/conversations/*/messages': () => ({ data: {} }),
  });
  await run('helpdesk_add_private_note', { ticket: 'k7q2mx', note: 'Checked <their> account' });
  const m = last(req, 'POST /api/v1/conversations/11111111-2222-3333-4444-555555555555/messages');
  assert.equal(m.body.private, true);
  assert.equal(m.body.sender_type, 'agent', 'Libredesk refuses a message without it');
  assert.match(m.body.message, /Checked &lt;their&gt; account/);
  assert.match(m.body.message, /via Claude for Jane Doe/);
  assert.equal(m.headers.Authorization, 'token k:s');
});

test('helpdesk_search finds tickets by words in their messages too', async () => {
  const { run } = setup({
    'GET /api/v1/conversations/search': () => ({ data: [] }),
    'GET /api/v1/messages/search': () => ({ data: [
      { conversation_uuid: 'u1', conversation_reference_number: 'AB12CD', snippet: 'the invoice download', contact: { first_name: 'Ann', email: 'ann@globex.test' } },
      { conversation_uuid: 'u1', conversation_reference_number: 'AB12CD', snippet: 'again' },
    ] }),
  });
  const r = await run('helpdesk_search', { query: 'invoice download' });
  assert.equal(r.tickets.length, 1, 'one ticket, however many messages match');
  assert.equal(r.tickets[0].reference, 'AB12CD');
  assert.match(r.tickets[0].matched_message, /invoice download/);
});

test('helpdesk_assign only to an active agent', async () => {
  const { run } = setup({ 'GET /api/v1/agents': () => ({ data: [{ id: 3, email: 'bob@acme.example', enabled: false }] }) });
  await assert.rejects(run('helpdesk_assign', { ticket: '11111111-2222-3333-4444-555555555555', agent_email: 'bob@acme.example' }), /isn't an active/);
});

test('booking: members see their own bookings; Booking admins everyone\'s', async () => {
  const routes = { 'POST /webhook/assistant-bookings': () => [{ title: 'Intro', startTime: '2026-11-20T17:00:00Z', attendees: [] }] };
  const m = setup(routes);
  const r = await m.run('booking_list', { attendee_email: 'ann@globex.test' });
  assert.equal(r.bookings[0].title, 'Intro');
  const call = last(m.req, 'POST /webhook/assistant-bookings');
  assert.equal(call.body.host_email, 'jane@acme.example');
  assert.equal(call.body.attendee, 'ann@globex.test');
  assert.equal(call.headers['X-Assistant-Secret'], 'sec');
  const a = setup(routes, [...ALL, 'app-booking-admin']);
  await a.run('booking_list', {});
  assert.equal(last(a.req, 'POST /webhook/assistant-bookings').body.host_email, '');
});

// A booking on a page shared by Jane (the signed-in member), Sam and Lee.
const SHARED = (over = {}) => ({
  uid: 'bkShared1', title: 'Demo with Ann', status: 'accepted', location: 'integrations:zoom', team_id: null,
  scheduling_type: 'roundRobin', owner_email: 'sam@acme.example', owner_name: 'Sam',
  people: [{ email: 'jane@acme.example', name: 'Jane' }, { email: 'sam@acme.example', name: 'Sam' }, { email: 'lee@acme.example', name: 'Lee' }], ...over,
});
const bookingRoutes = (page, owner = () => ({ uid: page.uid })) => ({
  'POST /webhook/assistant-bookings': ({ body }) => (body.op === 'booking_page' ? (body.uid === page.uid ? [page] : []) : []),
  'POST /api/bookings/change-owner': owner,
});

test('booking_set_owner: someone on the page hands a booking on through Booking\'s API', async () => {
  const { req, run } = setup(bookingRoutes(SHARED()));
  const r = await run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'Lee@acme.example', reason: 'Lee knows them' });
  assert.deepEqual(r, { handed_on: true, booking: 'Demo with Ann', from: 'Sam', to: 'Lee', guests_emailed: false });
  const call = last(req, 'POST /api/bookings/change-owner');
  assert.equal(call.headers.Authorization, 'Bearer own');
  assert.match(call.url, /^http:\/\/calcom:3000\//);
  assert.deepEqual(call.body, { bookingUid: 'bkShared1', newOwnerEmail: 'lee@acme.example', reason: 'Claude, for jane@acme.example: Lee knows them' });
});

test('booking_set_owner refuses people off the page, pages for one person and the current holder', async () => {
  const off = setup(bookingRoutes(SHARED({ people: [{ email: 'sam@acme.example', name: 'Sam' }, { email: 'lee@acme.example', name: 'Lee' }] })));
  await assert.rejects(off.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'lee@acme.example' }), /Only people on this booking's page/);
  const admin = setup(bookingRoutes(SHARED({ people: [{ email: 'sam@acme.example', name: 'Sam' }, { email: 'lee@acme.example', name: 'Lee' }] })), [...ALL, 'app-booking-admin']);
  assert.equal((await admin.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'lee@acme.example' })).handed_on, true);
  const { run, req } = setup(bookingRoutes(SHARED({ scheduling_type: null })));
  await assert.rejects(run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'lee@acme.example' }), /isn't on a page shared/);
  const same = setup(bookingRoutes(SHARED()));
  await assert.rejects(same.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'sam@acme.example' }), /Sam already holds/);
  await assert.rejects(same.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'ann@globex.test' }), /isn't on this booking's page/);
  const noApp = setup(bookingRoutes(SHARED(), () => ({ status: 400, body: { message: 'change_owner_needs_app' } })));
  await assert.rejects(noApp.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'lee@acme.example' }), /Lee hasn't connected the meeting app/);
  assert.ok(!req.calls.some((c) => c.key === 'POST /api/bookings/change-owner'));
  const unset = setup(bookingRoutes(SHARED()), ALL, { ...ENV, BOOKING_OWNER_API_SECRET: '' });
  await assert.rejects(unset.run('booking_set_owner', { booking_uid: 'bkShared1', new_owner_email: 'lee@acme.example' }), /isn't set up/);
});

test('booking_shared_pages: the pages you are on, with their people and link', async () => {
  const { req, run } = setup({ 'POST /webhook/assistant-bookings': () => [{ title: 'Product demo', slug: 'demo', length: 30, scheduling_type: 'roundRobin', owner_username: 'sam', owner_name: 'Sam', people: [{ email: 'jane@acme.example', name: 'Jane' }, { email: 'sam@acme.example', name: 'Sam' }] }] });
  const r = await run('booking_shared_pages');
  assert.deepEqual(r.pages[0], { title: 'Product demo', minutes: 30, owner: 'Sam', shows_times_when: 'anyone is free', people: ['Jane', 'Sam'], link: 'https://book.acme.test/sam/demo' });
  assert.deepEqual(last(req, 'POST /webhook/assistant-bookings').body, { op: 'shared_pages', host_email: 'jane@acme.example' });
});

test('invoice_create_draft: a draft, never emailed, marked in its private notes', async () => {
  const { req, run } = setup({
    'POST /api/v1/login': () => ({ data: [{ is_owner: true, token: { token: 'tok' } }] }),
    'POST /api/v1/invoices': ({ body }) => ({ data: { id: 'i1', status_id: 1, amount: 300, line_items: body.line_items, client_id: body.client_id } }),
  });
  const r = await run('invoice_create_draft', { client_id: 'c1', items: [{ description: 'Consulting', quantity: 2, cost: 150 }] });
  assert.equal(r.status, 'draft');
  assert.equal(r.sent, false);
  const c = last(req, 'POST /api/v1/invoices');
  assert.equal(c.query.send_email, undefined);
  assert.equal(c.headers['X-API-TOKEN'], 'tok');
  assert.equal(c.headers['X-API-PASSWORD'], 'pw');
  assert.match(c.body.private_notes, /via Claude for Jane Doe/);
  assert.deepEqual(c.body.line_items[0], { notes: 'Consulting', quantity: 2, cost: 150, product_key: '' });
});

test('sign_create_draft fills the template\'s recipients in order and doesn\'t send', async () => {
  const { req, run } = setup({
    'GET /api/v1/templates/7': () => ({ id: 7, title: 'NDA', recipients: [{ id: 70, role: 'SIGNER' }, { id: 71, role: 'SIGNER' }] }),
    'POST /api/v1/templates/7/generate-document': () => ({ documentId: 99 }),
  });
  const r = await run('sign_create_draft', { template_id: 7, recipients: [{ name: 'Ann', email: 'ann@globex.test' }] });
  assert.equal(r.sent, false);
  assert.equal(r.url, 'https://sign.acme.test/documents/99');
  assert.deepEqual(last(req, 'POST /api/v1/templates/7/generate-document').body.recipients, [{ id: 70, name: 'Ann', email: 'ann@globex.test' }]);
  assert.ok(!req.calls.some((c) => /\/send$/.test(c.key)));
  await assert.rejects(run('sign_create_draft', { template_id: 7, recipients: [1, 2, 3].map((i) => ({ name: 'x', email: `x${i}@g.test` })) }), /has 2 recipient/);
});

test('projects_create_issue: in the workspace, with the link back', async () => {
  const { req, run } = setup({
    'POST /api/v1/workspaces/acme/projects/p1/issues/': () => ({ id: 'i1', name: 'Fix login', sequence_id: 12 }),
    'POST /api/v1/workspaces/acme/projects/p1/issues/i1/links/': () => ({}),
  });
  const r = await run('projects_create_issue', { project_id: 'p1', title: 'Fix login', link_url: 'https://support.acme.test/x' });
  assert.equal(r.number, 12);
  assert.equal(last(req, 'POST /api/v1/workspaces/acme/projects/p1/issues/').headers['X-API-Key'], 'pl');
  assert.equal(last(req, 'POST /api/v1/workspaces/acme/projects/p1/issues/i1/links/').body.url, 'https://support.acme.test/x');
  await assert.rejects(run('projects_create_issue', { project_id: 'p1', title: 'x', link_url: 'javascript:alert(1)' }), /https/);
});

test('projects_get_issue shows its links; projects_add_link adds one', async () => {
  const i = '/api/v1/workspaces/acme/projects/p1/issues/i1';
  const { req, run } = setup({
    [`GET ${i}/`]: () => ({ id: 'i1', name: 'Fix login', state: 's1' }),
    [`GET ${i}/comments/`]: () => ({ results: [] }),
    [`GET ${i}/links/`]: () => ({ results: [{ title: 'Ticket K7Q2MX', url: 'https://support.acme.test/x' }] }),
    'GET /api/v1/workspaces/acme/projects/p1/states/': () => ({ results: [{ id: 's1', name: 'Todo' }] }),
    [`POST ${i}/links/`]: () => ({}),
  });
  const g = await run('projects_get_issue', { project_id: 'p1', issue_id: 'i1' });
  assert.deepEqual(g.links, [{ title: 'Ticket K7Q2MX', url: 'https://support.acme.test/x' }]);
  await run('projects_add_link', { project_id: 'p1', issue_id: 'i1', url: 'https://crm.acme.test/y', title: 'Globex' });
  assert.deepEqual(last(req, `POST ${i}/links/`).body, { url: 'https://crm.acme.test/y', title: 'Globex' });
  await assert.rejects(run('projects_add_link', { project_id: 'p1', issue_id: 'i1', url: 'javascript:alert(1)' }), /https/);
});

test('chat_post: only in a channel the person is in, and as the bot', async () => {
  const { req, run } = setup({
    'GET /api/v4/teams/name/acme': () => ({ id: 'team1' }),
    'GET /api/v4/users/me': () => ({ id: 'bot1' }),
    'GET /api/v4/users/email/jane%40acme.example': () => ({ id: 'jane1' }),
    'GET /api/v4/users/jane1/teams/team1/channels': () => [{ id: 'c1', name: 'sales', display_name: 'Sales', type: 'O' }],
    'POST /api/v4/channels/c1/members': () => ({}),
    'POST /api/v4/posts': () => ({ id: 'post1' }),
  });
  await assert.rejects(run('chat_post', { channel: 'finance', message: 'hi' }), /not in a channel/);
  const r = await run('chat_post', { channel: '#sales', message: 'Summary' });
  assert.equal(r.where, '#sales');
  const post = last(req, 'POST /api/v4/posts');
  assert.equal(post.headers.Authorization, 'Bearer mmb');
  assert.match(post.body.message, /_via Claude for Jane Doe/);
  assert.equal(last(req, 'GET /api/v4/users/jane1/teams/team1/channels').headers.Authorization, 'Bearer mma');
});

test('marketing_add_to_segment adds the listed contacts', async () => {
  const { req, run } = setup({ 'POST /api/segments/4/contacts/add': () => ({ success: true }) });
  await run('marketing_add_to_segment', { segment_id: 4, contact_ids: [1, 2] });
  assert.deepEqual(last(req, 'POST /api/segments/4/contacts/add').body, { ids: [1, 2] });
});

test('marketing_create_segment makes a manual segment, or returns one with the same name', async () => {
  const { req, run } = setup({
    'GET /api/segments': ({ query }) => ({ lists: query.search === 'Partners' ? { 3: { id: 3, name: 'partners', isPublished: true } } : {} }),
    'POST /api/segments/new': ({ body }) => ({ list: { id: 9, name: body.name, isPublished: true } }),
  });
  const again = await run('marketing_create_segment', { category: 'Lists', name: 'Partners' });
  assert.deepEqual([again.created, again.id], [false, 3]);
  assert.equal(last(req, 'POST /api/segments/new'), undefined);
  const r = await run('marketing_create_segment', { category: 'Lists', name: 'Resellers', description: 'Spring outreach' });
  assert.deepEqual([r.created, r.id, r.category], [true, 9, 'Lists']);
  const sent = last(req, 'POST /api/segments/new').body;
  assert.deepEqual([sent.filters, sent.category], [[], 8]);
  assert.match(sent.description, /Spring outreach\n\nvia Claude for Jane Doe/);
});

const CONTACT_FIELDS = () => ({ fields: {
  1: { id: 1, alias: 'email', label: 'Email', type: 'email', group: 'core', isFixed: true, isPublished: true },
  2: { id: 2, alias: 'website', label: 'Website', type: 'url', group: 'core', isFixed: false, isPublished: true },
  3: { id: 3, alias: 'company_size', label: 'Company size', type: 'select', group: 'professional', isPublished: true, properties: { list: [{ label: '1-10', value: '1-10' }, { label: 'More', value: '11+' }] } },
  4: { id: 4, alias: 'wants_demo', label: 'Wants a demo', type: 'boolean', group: 'core', isPublished: true, properties: { no: 'No', yes: 'Yes' } },
} });

test('contact fields: anyone in marketing lists them; only marketing admins add them', async () => {
  const member = setup({ 'GET /api/fields/contact': CONTACT_FIELDS });
  assert.ok(member.tools.includes('marketing_list_fields') && !member.tools.includes('marketing_create_field'));
  const r = await member.run('marketing_list_fields', { custom_only: true });
  assert.deepEqual(r.fields.map((f) => f.alias), ['company_size', 'wants_demo']);
  assert.deepEqual(r.fields[0].options, [{ value: '1-10', label: '1-10' }, { value: '11+', label: 'More' }]);
  assert.deepEqual(r.fields[1].options.map((o) => o.label), ['No', 'Yes']);
  assert.deepEqual((await member.run('marketing_list_fields', { query: 'WEB' })).fields.map((f) => f.alias), ['website']);
  assert.ok(setup({}, [...ALL, 'app-marketing-admin']).tools.includes('marketing_create_field'));
});

test('marketing_create_field adds a field, or returns the one with that alias', async () => {
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'POST /api/fields/contact/new': ({ body }) => ({ status: body.type === 'textarea' ? 202 : 201, body: { field: { id: 9, isPublished: true, ...body } } }),
  }, [...ALL, 'app-marketing-admin']);
  const again = await run('marketing_create_field', { label: 'Size', alias: 'company_size', type: 'text' });
  assert.deepEqual([again.created, again.id], [false, 3]);
  assert.match(again.note, /select field with this alias exists/);
  assert.equal(last(req, 'POST /api/fields/contact/new'), undefined);
  const r = await run('marketing_create_field', { label: 'Industry', type: 'select', options: [{ value: 'retail' }, { value: 'other', label: 'Something else' }], group: 'professional' });
  assert.deepEqual([r.created, r.alias, r.custom], [true, 'industry', true]);
  assert.deepEqual(last(req, 'POST /api/fields/contact/new').body, {
    label: 'Industry', alias: 'industry', type: 'select', group: 'professional', object: 'lead', isPublished: true,
    properties: { list: [{ label: 'retail', value: 'retail' }, { label: 'Something else', value: 'other' }] },
  });
  await run('marketing_create_field', { label: 'Newsletter OK?', type: 'boolean' });
  assert.deepEqual(last(req, 'POST /api/fields/contact/new').body.properties, { no: 'No', yes: 'Yes' });
  assert.equal(last(req, 'POST /api/fields/contact/new').body.alias, 'newsletter_ok');
  assert.match((await run('marketing_create_field', { label: 'Notes', alias: 'notes', type: 'textarea' })).queued, /background/);
  await assert.rejects(run('marketing_create_field', { label: 'Colour', type: 'select' }), /needs its options/);
  await assert.rejects(run('marketing_create_field', { label: 'Size', type: 'text', options: [{ value: 'a' }] }), /options go with select/);
  await assert.rejects(run('marketing_create_field', { label: 'X', alias: 'Bad-Alias', type: 'text' }), /alias must start with a letter/);
});

test('marketing_create_form: fields saved to contact fields, a submit button last, the message after a submit', async () => {
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'GET /api/forms': ({ query }) => ({ forms: query.search === 'Contact us' ? { 4: { id: 4, name: 'contact us', isPublished: true, fields: [] } } : {} }),
    'POST /api/forms/new': ({ body }) => ({ form: { id: 7, ...body, alias: 'quote', fields: body.fields.map((f, i) => ({ ...f, id: i + 1, order: i + 1, alias: f.alias === 'order' ? 'f_order' : f.alias })), actions: [] } }),
  });
  const existing = await run('marketing_create_form', { category: 'Website forms', name: 'Contact us', fields: [{ label: 'Email', type: 'email' }] });
  assert.deepEqual([existing.created, existing.id], [false, 4]);
  assert.equal(last(req, 'POST /api/forms/new'), undefined);

  const r = await run('marketing_create_form', { category: 'Website forms',
    name: 'Quote', message: 'Thanks!', submit_label: 'Send',
    fields: [
      { label: 'Your email', type: 'email', required: true },
      { label: 'Company size', type: 'select', contact_field: 'company_size' },
      { label: 'Topics', alias: 'topics', type: 'checkboxes', options: [{ value: 'a', label: 'Alpha' }] },
      { label: 'Order', alias: 'order' },
      { label: 'Source', alias: 'source', type: 'hidden', default_value: 'website' },
    ],
  });
  const sent = last(req, 'POST /api/forms/new').body;
  assert.deepEqual([sent.formType, sent.isPublished, sent.postAction, sent.postActionProperty], ['standalone', true, 'message', 'Thanks!']);
  assert.match(sent.description, /via Claude for Jane Doe/);
  assert.deepEqual(sent.fields.map((f) => [f.alias, f.type, f.mappedField]), [
    ['your_email', 'email', 'email'], ['company_size', 'select', 'company_size'], ['topics', 'checkboxgrp', ''],
    ['order', 'text', ''], ['source', 'hidden', ''], ['submit', 'button', undefined],
  ]);
  assert.deepEqual([sent.fields[0].isRequired, sent.fields[0].mappedObject], [true, 'contact']);
  assert.deepEqual(sent.fields[1].properties, { list: { list: [] }, syncList: 1, multiple: 0 });
  assert.deepEqual(sent.fields[2].properties, { optionlist: { list: [{ label: 'Alpha', value: 'a' }] }, syncList: 0 });
  assert.deepEqual([sent.fields[4].showLabel, sent.fields[4].defaultValue], [false, 'website']);
  assert.equal(sent.fields[5].label, 'Send');
  assert.deepEqual([r.created, r.submit_url], [true, 'https://mkt.acme.test/form/submit?formId=7']);
  assert.equal(r.fields[1].options, 'the contact field\'s (company_size)');
  assert.match(r.alias_notes[0], /saved "order" as "f_order".*mauticform\[f_order\]/);

  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'A', contact_field: 'nope' }] }), /No contact field "nope"/);
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'A', contact_field: 'email' }, { label: 'B', type: 'email' }] }), /both save to email/);
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'Colour', type: 'select' }] }), /give its options/);
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'A', type: 'text', options: [{ value: 'x' }] }] }), /options go with select/);
});

test('marketing_update_form: removes first, sends every kept field in order with new ones before the button, keeps the message', async () => {
  let form = { id: 5, name: 'Quote', isPublished: true, postAction: 'message', postActionProperty: 'Thanks!', actions: [], fields: [
    { id: 11, alias: 'email', label: 'Email', type: 'email', order: 1, mappedObject: 'contact', mappedField: 'email' },
    { id: 13, alias: 'submit', label: 'Submit', type: 'button', order: 4 },
    { id: 12, alias: 'notes', label: 'Notes', type: 'textarea', order: 2, properties: { placeholder: 'Hi' } },
    { id: 14, alias: 'old', label: 'Old', type: 'text', order: 3 },
  ] };
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'GET /api/forms/5': () => ({ form }),
    'DELETE /api/forms/5/fields/delete': () => ({ form }),
    'PATCH /api/forms/5/edit': ({ body }) => ({ form: { ...form, ...body, fields: body.fields ? body.fields.map((f, i) => ({ ...form.fields.find((x) => x.id === f.id), ...f, id: f.id || 20 + i, order: i + 1 })) : form.fields } }),
  });
  const r = await run('marketing_update_form', {
    form_id: 5, submit_label: 'Send',
    add_fields: [{ label: 'Size', alias: 'size', type: 'select', contact_field: 'company_size' }],
    change_fields: [{ alias: 'notes', label: 'Anything else?', required: true }],
    remove_fields: ['old'],
  });
  const del = last(req, 'DELETE /api/forms/5/fields/delete');
  assert.deepEqual(del.query, { 'fields[0]': '14' });
  assert.ok(req.calls.indexOf(del) < req.calls.indexOf(last(req, 'PATCH /api/forms/5/edit')));
  const sent = last(req, 'PATCH /api/forms/5/edit').body;
  assert.deepEqual([sent.postAction, sent.postActionProperty], ['message', 'Thanks!']);
  assert.deepEqual(sent.fields.map((f) => f.id || f.alias), [11, 12, 'size', 13]);
  assert.deepEqual(sent.fields[0], { id: 11 });
  assert.deepEqual(sent.fields[1], { id: 12, label: 'Anything else?', isRequired: true });
  assert.equal(sent.fields[3].label, 'Send');
  assert.deepEqual(r.fields.map((f) => f.alias), ['email', 'notes', 'size', 'submit']);

  await run('marketing_update_form', { form_id: 5, message: 'none', published: false });
  const off = last(req, 'PATCH /api/forms/5/edit').body;
  assert.deepEqual([off.postAction, off.isPublished, off.fields], ['return', false, undefined]);

  await assert.rejects(run('marketing_update_form', { form_id: 5, change_fields: [{ alias: 'zzz', label: 'x' }] }), /No field "zzz".*email, notes, old, submit/);
  await assert.rejects(run('marketing_update_form', { form_id: 5, remove_fields: ['submit'] }), /remove the submit button/);
  await assert.rejects(run('marketing_update_form', { form_id: 5, add_fields: [{ label: 'E', alias: 'email' }] }), /already has a field "email"/);
  await assert.rejects(run('marketing_update_form', { form_id: 5, add_fields: [{ label: 'E2', type: 'email' }] }), /email and e2 would both save to email/);
  await assert.rejects(run('marketing_update_form', { form_id: 5 }), /Say what to change/);
  form = null;
  await assert.rejects(run('marketing_get_form', { form_id: 5 }), /No form with id 5/);
});

test('marketing_create_form: turnstile and honeypot spam checks, label only, one of each', async () => {
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'GET /api/forms': () => ({ forms: {} }),
    'POST /api/forms/new': ({ body }) => ({ form: { id: 7, ...body, fields: body.fields.map((f, i) => ({ ...f, id: i + 1, order: i + 1 })), actions: [] } }),
  });
  const r = await run('marketing_create_form', { category: 'Website forms', name: 'Newsletter',
    fields: [{ label: 'Email', type: 'email' }, { label: 'Spam check', type: 'turnstile' }, { label: 'Homepage', type: 'honeypot' }],
  });
  const sent = last(req, 'POST /api/forms/new').body;
  assert.deepEqual(sent.fields.map((f) => [f.alias, f.type]), [['email', 'email'], ['turnstile', 'plugin.turnstile'], ['homepage', 'captcha'], ['submit', 'button']]);
  assert.deepEqual(omit(sent.fields[1], 'alias'), {
    type: 'plugin.turnstile', label: 'Spam check', isRequired: false, mappedObject: null, mappedField: '', showLabel: false,
    properties: { explicitConsent: 0, size: 'normal', theme: 'auto' },
  });
  assert.deepEqual(omit(sent.fields[2], 'alias'), {
    type: 'captcha', label: 'Homepage', isRequired: false, mappedObject: null, mappedField: '', showLabel: false,
    properties: { captcha: '', placeholder: '', errorMessage: '' },
  });
  assert.deepEqual(r.fields.map((f) => [f.alias, f.type, f.contact_field]), [['email', 'email', 'email'], ['turnstile', 'turnstile', undefined], ['homepage', 'honeypot', undefined], ['submit', 'submit button', undefined]]);

  await run('marketing_create_form', { category: 'Website forms', name: 'Other', fields: [{ label: 'Leave empty', alias: 'website_url', type: 'honeypot' }] });
  assert.equal(last(req, 'POST /api/forms/new').body.fields[0].alias, 'website_url');
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'Check', type: 'turnstile', required: true }] }), /Check: a turnstile field takes only a label, not required/);
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'Trap', type: 'honeypot', contact_field: 'website', placeholder: 'x' }] }), /a honeypot field takes only a label, not contact_field, placeholder/);
  await assert.rejects(run('marketing_create_form', { category: 'Website forms', name: 'B', fields: [{ label: 'A', type: 'honeypot' }, { label: 'B', alias: 'trap', type: 'honeypot' }] }), /one honeypot field at most/);
  const n = req.calls.filter((c) => c.key === 'POST /api/forms/new').length;
  await run('marketing_create_form', { category: 'Website forms', name: 'C', fields: [{ label: 'Trap', type: 'honeypot', contact_field: 'none' }] });
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/forms/new').length, n + 1);
});

test('marketing_update_form: adds spam checks before the button; a Turnstile with no plugin keys gets a clear refusal', async () => {
  let turnstileOn = true;
  const form = { id: 5, name: 'Quote', isPublished: true, postAction: 'return', actions: [], fields: [
    { id: 11, alias: 'email', label: 'Email', type: 'email', order: 1, mappedObject: 'contact', mappedField: 'email' },
    { id: 12, alias: 'math', label: '2 + 2?', type: 'captcha', order: 2, properties: { captcha: '4', placeholder: '', errorMessage: '' } },
    { id: 13, alias: 'submit', label: 'Submit', type: 'button', order: 3 },
  ] };
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'GET /api/forms/5': () => ({ form }),
    'PATCH /api/forms/5/edit': ({ body }) => {
      if (!turnstileOn && body.fields.some((f) => f.type === 'plugin.turnstile')) {
        return { status: 400, body: { errors: [{ code: 400, message: 'Field type "plugin.turnstile" is not registered.' }] } };
      }
      return { form: { ...form, ...body, fields: body.fields.map((f, i) => ({ ...form.fields.find((x) => x.id === f.id), ...f, id: f.id || 20 + i, order: i + 1 })) } };
    },
  });
  const r = await run('marketing_update_form', { form_id: 5, add_fields: [{ label: 'Spam check', type: 'turnstile' }, { label: 'Homepage', type: 'honeypot' }] });
  const sent = last(req, 'PATCH /api/forms/5/edit').body;
  assert.deepEqual(sent.fields.map((f) => f.id || [f.alias, f.type]), [11, 12, ['turnstile', 'plugin.turnstile'], ['homepage', 'captcha'], 13]);
  assert.deepEqual(r.fields.map((f) => f.type), ['email', 'captcha', 'turnstile', 'honeypot', 'submit button']);

  form.fields.splice(2, 0, { id: 14, alias: 'homepage', label: 'Homepage', type: 'captcha', order: 3, properties: { captcha: '' } });
  await run('marketing_update_form', { form_id: 5, change_fields: [{ alias: 'homepage', label: 'Your homepage' }, { alias: 'math', required: true }] });
  const changed = last(req, 'PATCH /api/forms/5/edit').body.fields;
  assert.deepEqual(changed.find((f) => f.id === 14), { id: 14, label: 'Your homepage' });
  assert.deepEqual(changed.find((f) => f.id === 12), { id: 12, isRequired: true });
  await assert.rejects(run('marketing_update_form', { form_id: 5, change_fields: [{ alias: 'homepage', help: 'Leave this empty' }] }), /a honeypot field takes only a label, not help/);
  await assert.rejects(run('marketing_update_form', { form_id: 5, add_fields: [{ label: 'Trap', alias: 'trap', type: 'honeypot' }] }), /one honeypot field at most/);

  turnstileOn = false;
  await assert.rejects(run('marketing_update_form', { form_id: 5, add_fields: [{ label: 'Spam check', type: 'turnstile' }] }), /Cloudflare Turnstile isn't set up there yet.*site key and secret key/);
});

test('marketing categories: listed by kind with the "any item" ones, made once per kind and name', async () => {
  const { req, run } = setup({ 'POST /api/categories/new': ({ body }) => ({ category: { id: 20, ...body } }) });
  const forms = await run('marketing_list_categories', { kind: 'form' });
  assert.deepEqual(forms.categories.map((c) => [c.name, c.kind]), [['Everything', 'any item'], ['Website forms', 'form']]);
  assert.equal((await run('marketing_list_categories')).categories.length, 8);
  const same = await run('marketing_create_category', { name: 'website forms', kind: 'form' });
  assert.deepEqual([same.created, same.id], [false, 10]);
  assert.equal(last(req, 'POST /api/categories/new'), undefined);
  const r = await run('marketing_create_category', { name: 'Spring guides', kind: 'page', color: '#F2B705', description: 'Guide pages' });
  assert.deepEqual(last(req, 'POST /api/categories/new').body, { title: 'Spring guides', bundle: 'page', isPublished: true, description: 'Guide pages', color: 'f2b705' });
  assert.deepEqual([r.created, r.kind, r.color], [true, 'landing page', '#f2b705']);
  await run('marketing_create_category', { name: 'Shared', kind: 'all' });
  assert.equal(last(req, 'POST /api/categories/new').body.bundle, 'global');
  await assert.rejects(run('marketing_create_category', { name: 'X', kind: 'form', color: 'yellow' }), /hex code/);
});

test('marketing_create_asset: downloads the file, uploads it to the media folder, makes the asset with its name and category', async () => {
  const pdf = Buffer.from('%PDF-1.7 test');
  const got = [];
  const fetchPublic = async (url, o) => { got.push([url, o.maxBytes]); return { buffer: pdf, type: 'application/pdf', name: 'guide.pdf' }; };
  let fail = false;
  const { req, run } = setup({
    'POST /api/files/media/new': () => ({ file: { name: 'abc123.pdf' } }),
    'DELETE /api/files/media/abc123.pdf/delete': () => ({ success: true }),
    'POST /api/assets/new': ({ body }) => (fail ? { status: 400, body: { errors: [{ message: 'bad' }] } }
      : { asset: { id: 3, ...body, category: { id: body.category, title: 'Guides' }, extension: 'pdf', size: 2048, downloadUrl: 'https://mkt.acme.test/asset/u-1', downloadCount: 0 } }),
    'GET /api/assets/3': () => ({ asset: { id: 3, title: 'Guide' } }),
    'PATCH /api/assets/3/edit': ({ body }) => ({ asset: { id: 3, title: 'Guide', ...body, downloadUrl: 'https://mkt.acme.test/asset/u-1' } }),
  });
  const r = await run('marketing_create_asset', { title: 'Spring guide', file_url: 'https://files.example.com/g.pdf', file_name: 'spring-guide.pdf', category: 'guides' }, { fetchPublic });
  assert.deepEqual(got[0], ['https://files.example.com/g.pdf', 50 * 1024 * 1024]);
  const up = last(req, 'POST /api/files/media/new');
  assert.match(up.headers['Content-Type'], /^multipart\/form-data; boundary=/);
  assert.match(up.body.toString(), /name="file"; filename="spring-guide.pdf"\r\nContent-Type: application\/pdf\r\n\r\n%PDF-1.7 test/);
  const sent = last(req, 'POST /api/assets/new').body;
  assert.deepEqual(omit(sent, 'description'), { title: 'Spring guide', storageLocation: 'local', file: 'abc123.pdf', originalFileName: 'spring-guide.pdf', category: 11, isPublished: true });
  assert.match(sent.description, /via Claude for Jane Doe/);
  assert.deepEqual([r.created, r.id, r.category, r.file, r.download_url, r.email_token, r.size_kb], [true, 3, 'Guides', 'spring-guide.pdf', 'https://mkt.acme.test/asset/u-1', '{assetlink=3}', 2]);

  fail = true;
  await assert.rejects(run('marketing_create_asset', { title: 'X', file_url: 'https://files.example.com/g.pdf', category: 'Guides' }, { fetchPublic }));
  assert.ok(last(req, 'DELETE /api/files/media/abc123.pdf/delete'), 'the uploaded file is removed when the asset is refused');
  const exe = async () => ({ buffer: pdf, type: 'application/octet-stream', name: 'tool.exe' });
  await assert.rejects(run('marketing_create_asset', { title: 'X', file_url: 'https://files.example.com/tool.exe', category: 'Guides' }, { fetchPublic: exe }), /these file types.*That file is exe/);
  await assert.rejects(run('marketing_create_asset', { title: 'X', file_url: 'https://files.example.com/g.pdf', category: 'Website forms' }, { fetchPublic }), /No asset category called "Website forms"/);
  await assert.rejects(run('marketing_create_asset', { title: 'X', file_url: 'https://files.example.com/g.pdf' }, { fetchPublic }), /Give an asset category/);

  fail = false;
  const u = await run('marketing_update_asset', { asset_id: 3, file_url: 'https://files.example.com/g2.pdf', category: 'Everything' }, { fetchPublic });
  assert.deepEqual(last(req, 'PATCH /api/assets/3/edit').body, { category: 6, storageLocation: 'local', file: 'abc123.pdf', originalFileName: 'guide.pdf' });
  assert.deepEqual([u.updated, u.file], [true, 'guide.pdf']);
  await run('marketing_update_asset', { asset_id: 3, published: false });
  assert.deepEqual(last(req, 'PATCH /api/assets/3/edit').body, { isPublished: false });
  await assert.rejects(run('marketing_update_asset', { asset_id: 3 }), /Say what to change/);
  await assert.rejects(run('marketing_update_asset', { asset_id: 3, file_name: 'a.pdf' }), /file_name goes with file_url/);
});

test('landing pages: a whole HTML document in code mode at its alias, made once per alias, changed without moving it', async () => {
  const doc = '<!doctype html><html><head><title>Thanks</title></head><body><a href="{assetlink=3}">Download</a></body></html>';
  const { req, run } = setup({
    'GET /api/pages': ({ query }) => ({ pages: query.search === 'thanks' ? { 2: { id: 2, title: 'Thanks', alias: 'thanks', isPublished: true } } : {} }),
    'POST /api/pages/new': ({ body }) => ({ page: { id: 5, ...body, category: { id: body.category, title: 'Thank-you pages' } } }),
    'GET /api/pages/5': () => ({ page: { id: 5, title: 'Guide thanks', alias: 'guide-thanks', customHtml: doc } }),
    'PATCH /api/pages/5/edit': ({ body }) => ({ page: { id: 5, alias: 'guide-thanks', title: 'Guide thanks', ...body } }),
  });
  const taken = await run('marketing_create_page', { title: 'Thanks', html: doc, category: 'Thank-you pages' });
  assert.deepEqual([taken.created, taken.id, taken.url], [false, 2, 'https://mkt.acme.test/thanks']);
  const r = await run('marketing_create_page', { title: 'Guide thanks!', html: doc, category: 'thank-you', no_index: true, meta_description: 'Your download' });
  assert.deepEqual(last(req, 'POST /api/pages/new').body, {
    title: 'Guide thanks!', alias: 'guide-thanks', template: 'mautic_code_mode', customHtml: doc, category: 12, isPublished: true, noIndex: true, metaDescription: 'Your download',
  });
  assert.deepEqual([r.created, r.url, r.category], [true, 'https://mkt.acme.test/guide-thanks', 'Thank-you pages']);
  await assert.rejects(run('marketing_create_page', { title: 'X', html: '<p>Hi</p>', category: 'Thank-you pages' }), /whole page as an HTML document/);
  await assert.rejects(run('marketing_create_page', { title: 'X', alias: 'Bad Alias', html: doc, category: 'Thank-you pages' }), /lowercase letters, digits and single dashes/);

  assert.equal((await run('marketing_get_page', { page_id: 5 })).html, doc);
  await run('marketing_update_page', { page_id: 5, html: doc.replace('Download', 'Get it'), published: false });
  assert.deepEqual(last(req, 'PATCH /api/pages/5/edit').body, { customHtml: doc.replace('Download', 'Get it'), template: 'mautic_code_mode', isPublished: false });
  await assert.rejects(run('marketing_update_page', { page_id: 5 }), /Say what to change/);
});

test('form actions and redirects: email, segment and download actions are checked and added, removed by id, and a redirect replaces the message', async () => {
  let form = { id: 5, name: 'Guide', isPublished: true, postAction: 'message', postActionProperty: 'Thanks!', fields: [
    { id: 11, alias: 'email', label: 'Email', type: 'email', order: 1, mappedObject: 'contact', mappedField: 'email' },
    { id: 13, alias: 'submit', label: 'Submit', type: 'button', order: 2 },
  ], actions: [{ id: 30, name: 'Old', type: 'email.send.lead', order: 1, properties: { email: 7 } }] };
  const { req, run } = setup({
    'GET /api/fields/contact': CONTACT_FIELDS,
    'GET /api/forms': () => ({ forms: {} }),
    'POST /api/forms/new': ({ body }) => ({ form: { id: 9, ...body, fields: body.fields.map((f, i) => ({ ...f, id: i + 1, order: i + 1 })), actions: (body.actions || []).map((a, i) => ({ ...a, id: 40 + i })), category: { id: body.category, title: 'Website forms' } } }),
    'GET /api/forms/5': () => ({ form }),
    'DELETE /api/forms/5/actions/delete': () => ({ form }),
    'PATCH /api/forms/5/edit': ({ body }) => { form = { ...form, ...body, actions: [...form.actions, ...(body.actions || []).map((a, i) => ({ ...a, id: 50 + i }))] }; return { form }; },
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Guides: Spring', emailType: 'template' } }),
    'GET /api/emails/8': () => ({ email: { id: 8, name: 'Blast', emailType: 'list' } }),
    'GET /api/segments/4': () => ({ list: { id: 4, name: 'Guide downloads' } }),
    'GET /api/assets/3': () => ({ asset: { id: 3, title: 'Spring guide' } }),
  });
  const r = await run('marketing_create_form', {
    name: 'Guide', category: 'Website forms', redirect_url: 'https://mkt.acme.test/guide-thanks',
    fields: [{ label: 'Email', type: 'email' }],
    actions: [{ type: 'send_email', email_id: 7 }, { type: 'add_to_segment', segment_id: 4 }, { type: 'download_asset', asset_id: 3 }],
  });
  const sent = last(req, 'POST /api/forms/new').body;
  assert.deepEqual([sent.postAction, sent.postActionProperty, sent.category], ['redirect', 'https://mkt.acme.test/guide-thanks', 10]);
  assert.deepEqual(sent.actions, [
    { name: 'Send email: Guides: Spring', type: 'email.send.lead', order: 1, properties: { email: 7 } },
    { name: 'Add to segment: Guide downloads', type: 'lead.changelist', order: 2, properties: { addToLists: [4], removeFromLists: [] } },
    { name: 'Download: Spring guide', type: 'asset.download', order: 3, properties: { asset: 3 } },
  ]);
  assert.deepEqual(r.actions.map((a) => [a.type, a.email_id ?? a.segment_ids ?? a.asset_id]), [['send_email', 7], ['add_to_segment', [4]], ['download_asset', 3]]);
  assert.match(r.after_submit, /goes to https:\/\/mkt.acme.test\/guide-thanks/);
  assert.match(r.action_note, /only while its email is published/);
  await assert.rejects(run('marketing_create_form', { name: 'X', category: 'Website forms', fields: [{ label: 'Email', type: 'email' }], actions: [{ type: 'send_email', email_id: 8 }] }), /segment email/);
  await assert.rejects(run('marketing_create_form', { name: 'X', category: 'Website forms', fields: [{ label: 'Email', type: 'email' }], message: 'Hi', redirect_url: 'https://a.example' }), /not both/);
  await assert.rejects(run('marketing_create_form', { name: 'X', category: 'Website forms', fields: [{ label: 'Email', type: 'email' }], redirect_url: 'http://a.example' }), /https/);
  await assert.rejects(run('marketing_create_form', { name: 'X', fields: [{ label: 'Email', type: 'email' }] }), /Give a form category/);

  await run('marketing_update_form', { form_id: 5, remove_actions: [30], add_actions: [{ type: 'add_to_segment', segment_id: 4, name: 'Into the list' }], redirect_url: 'https://mkt.acme.test/thanks', category: 'everything' });
  assert.deepEqual(last(req, 'DELETE /api/forms/5/actions/delete').query, { 'actions[0]': '30' });
  const patch = last(req, 'PATCH /api/forms/5/edit').body;
  assert.deepEqual([patch.postAction, patch.postActionProperty, patch.category, patch.fields], ['redirect', 'https://mkt.acme.test/thanks', 6, undefined]);
  assert.deepEqual(patch.actions, [{ name: 'Into the list', type: 'lead.changelist', order: 1, properties: { addToLists: [4], removeFromLists: [] } }]);
  await run('marketing_update_form', { form_id: 5, name: 'Guide 2' });
  assert.deepEqual([last(req, 'PATCH /api/forms/5/edit').body.postAction, last(req, 'PATCH /api/forms/5/edit').body.actions], ['redirect', undefined]);
  await assert.rejects(run('marketing_update_form', { form_id: 5, remove_actions: [99] }), /No action 99 on this form/);
});

test('marketing_create_email saves an unpublished template with an unsubscribe link', async () => {
  const { req, run } = setup({ ...SENT_AS, 'POST /api/emails/new': ({ body }) => ({ email: { id: 7, ...body } }) });
  const r = await run('marketing_create_email', { category: 'Newsletters', name: 'Intro', subject: 'Hello', body: 'Hi <there>\n\nBye' });
  assert.deepEqual([r.saved, r.id, r.published], [true, 7, false]);
  const sent = last(req, 'POST /api/emails/new').body;
  assert.deepEqual([sent.emailType, sent.isPublished], ['template', false]);
  assert.match(sent.customHtml, /<p>Hi &lt;there&gt;<\/p><p>Bye<\/p><p>\{unsubscribe_text\}<\/p><\/body>/);
  const own = await run('marketing_create_email', { category: 'Newsletters', name: 'B', subject: 'S', body_html: '<p>x {unsubscribe_url}</p>' });
  assert.equal(own.id, 7);
  assert.equal(last(req, 'POST /api/emails/new').body.customHtml, '<p>x {unsubscribe_url}</p>');
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'C', subject: 'S' }), /text or HTML/);
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'C', subject: 'S', body: 'a', body_html: '<p>b</p>' }), /not both/);
});

test('marketing_create_email sets a plain-text part and a sender', async () => {
  let emails = {
    1: { id: 1, fromName: 'Jane Doe', fromAddress: 'old@mail.acme.example' },
    2: { id: 2, fromName: 'Jane Doe', fromAddress: 'jane@mail.acme.example' },
    4: { id: 4, fromName: 'Sam Roe', fromAddress: 'sam@mail.acme.example' },
  };
  const { req, run } = setup({
    'GET /api/emails': () => ({ emails }),
    'POST /api/emails/new': ({ body }) => ({ email: { id: 7, ...body } }),
  });
  const r = await run('marketing_create_email', { category: 'Newsletters',
    name: 'Intro', subject: 'Hello',
    body_html: '<p>Hi &amp; welcome,</p><ul>\n<li>One</li>\n<li>Two</li>\n</ul><p>See <a href="https://acme.example/tour">the tour</a> or '
      + '<a href="mailto:jane@acme.example">jane@acme.example</a>.</p><p>Jane<br>Acme<br>{unsubscribe_text}</p>',
  });
  const sent = last(req, 'POST /api/emails/new').body;
  assert.equal(sent.plainText, 'Hi & welcome,\n\n- One\n- Two\n\nSee the tour (https://acme.example/tour) or jane@acme.example.\n\nJane\nAcme\nUnsubscribe: {unsubscribe_url}');
  assert.deepEqual([sent.fromName, sent.fromAddress], ['Jane Doe', 'jane@mail.acme.example']);
  assert.equal(r.from, 'Jane Doe <jane@mail.acme.example>');
  assert.equal(r.sender_note, undefined);

  await run('marketing_create_email', { category: 'Newsletters', name: 'B', subject: 'S', body: 'x', from_name: 'Acme Team' });
  assert.deepEqual(omit(last(req, 'POST /api/emails/new').body, 'name', 'subject', 'customHtml', 'plainText', 'emailType', 'isPublished', 'preheaderText', 'category'),
    { fromName: 'Acme Team', fromAddress: 'sam@mail.acme.example' });
  await run('marketing_create_email', { category: 'Newsletters', name: 'B', subject: 'S', body: 'x', from_name: 'Acme', from_address: 'team@mail.acme.example' });
  assert.equal(last(req, 'POST /api/emails/new').body.fromAddress, 'team@mail.acme.example');
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'B', subject: 'S', body: 'x', from_address: 'nope' }), /must be an email address/);

  emails = {};
  const none = await run('marketing_create_email', { category: 'Newsletters', name: 'C', subject: 'S', body: 'x' });
  assert.deepEqual([last(req, 'POST /api/emails/new').body.fromName, last(req, 'POST /api/emails/new').body.fromAddress], ['Jane Doe', undefined]);
  assert.match(none.sender_note, /default sender/);
});

test('marketing_update_email changes a draft and refuses a published email', async () => {
  const { req, run } = setup({
    ...SENT_AS,
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Intro', isPublished: false, customHtml: '<p>Old</p><p>{unsubscribe_text}</p>' } }),
    'GET /api/emails/8': () => ({ email: { id: 8, name: 'Live', isPublished: true } }),
    'GET /api/emails/9': () => ({ email: { id: 9, name: 'Set', isPublished: false, customHtml: '<p>Hi</p>', fromName: 'Sam Roe', fromAddress: 'sam@mail.acme.example' } }),
    'PATCH /api/emails/7/edit': ({ body }) => ({ email: { id: 7, name: 'Intro', ...body } }),
    'PATCH /api/emails/9/edit': ({ body }) => ({ email: { id: 9, name: 'Set', fromName: 'Sam Roe', fromAddress: 'sam@mail.acme.example', ...body } }),
  });
  await assert.rejects(run('marketing_update_email', { email_id: 8, subject: 'New' }), /Unpublish it/);
  assert.equal(last(req, 'PATCH /api/emails/8/edit'), undefined);
  const r = await run('marketing_update_email', { email_id: 7, subject: 'New' });
  assert.equal(r.subject, 'New');
  assert.deepEqual(last(req, 'PATCH /api/emails/7/edit').body,
    { subject: 'New', fromName: 'Jane Doe', fromAddress: 'jane@mail.acme.example', plainText: 'Old\n\nUnsubscribe: {unsubscribe_url}' });
  assert.equal(r.from, 'Jane Doe <jane@mail.acme.example>');
  await run('marketing_update_email', { email_id: 7, body: 'Hi' });
  assert.match(last(req, 'PATCH /api/emails/7/edit').body.customHtml, /\{unsubscribe_text\}/);
  assert.equal(last(req, 'PATCH /api/emails/7/edit').body.plainText, 'Hi\n\nUnsubscribe: {unsubscribe_url}');

  const lookups = req.calls.filter((c) => c.key === 'GET /api/emails').length;
  await run('marketing_update_email', { email_id: 9, subject: 'New' });
  assert.deepEqual(last(req, 'PATCH /api/emails/9/edit').body, { subject: 'New', plainText: 'Hi' });
  await run('marketing_update_email', { email_id: 9, from_name: 'Acme Team' });
  assert.deepEqual(last(req, 'PATCH /api/emails/9/edit').body, { fromName: 'Acme Team', plainText: 'Hi' });
  assert.equal(req.calls.filter((c) => c.key === 'GET /api/emails').length, lookups);
  await assert.rejects(run('marketing_update_email', { email_id: 7 }), /what to change/);
});

test('marketing_get_email lists the campaigns that send it', async () => {
  const { run } = setup({
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Intro', subject: 'Hello', customHtml: '<p>Hi</p>', emailType: 'template', isPublished: true } }),
    'GET /api/campaigns': () => ({ campaigns: {
      1: { id: 1, name: 'Spring', isPublished: false, events: { a: { properties: { email: '7' } } } },
      2: { id: 2, name: 'Other', isPublished: true, events: { b: { properties: { email: 4 } } } },
    } }),
  });
  const r = await run('marketing_get_email', { email_id: 7 });
  assert.equal(r.body.trim(), 'Hi');
  assert.deepEqual(r.campaigns, [{ id: 1, name: 'Spring', published: false }]);
});

test('marketing_deactivate_campaign sends only isPublished, and leaves an inactive one alone', async () => {
  const { req, run } = setup({
    'GET /api/campaigns/3': () => ({ campaign: { id: 3, name: 'Spring', isPublished: true } }),
    'GET /api/campaigns/4': () => ({ campaign: { id: 4, name: 'Old', isPublished: false } }),
    'PATCH /api/campaigns/3/edit': ({ body }) => ({ campaign: { id: 3, name: 'Spring', ...body } }),
  });
  const r = await run('marketing_deactivate_campaign', { campaign_id: 3 });
  assert.deepEqual([r.changed, r.active], [true, false]);
  assert.deepEqual(last(req, 'PATCH /api/campaigns/3/edit').body, { isPublished: false });
  const again = await run('marketing_deactivate_campaign', { campaign_id: 4 });
  assert.deepEqual([again.changed, again.active], [false, false]);
  assert.equal(last(req, 'PATCH /api/campaigns/4/edit'), undefined);
});

test('marketing_create_campaign builds an inactive chain from the segment through each email', async () => {
  const { req, run } = setup({
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template', isPublished: true } }),
    'GET /api/emails/6': () => ({ email: { id: 6, name: 'Follow-up', emailType: 'template', isPublished: false } }),
    'GET /api/emails/9': () => ({ email: { id: 9, name: 'Blast', emailType: 'list', isPublished: false } }),
    'POST /api/campaigns/new': ({ body }) => ({ campaign: { id: 4, name: body.name, isPublished: body.isPublished } }),
  });
  const r = await run('marketing_create_campaign', { name: 'Spring', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [{ email_id: 5 }, { email_id: 6, wait_days: 3 }] });
  assert.deepEqual([r.id, r.active, r.segment], [4, false, 'Spring list']);
  assert.deepEqual(r.steps.map((x) => x.email_active), [true, false]);
  const sent = last(req, 'POST /api/campaigns/new').body;
  assert.equal(sent.isPublished, false);
  assert.deepEqual(sent.lists, [{ id: 2 }]);
  assert.deepEqual(sent.events.map((e) => [e.id, e.type, e.properties.email, e.triggerMode, e.triggerInterval]),
    [['new1', 'email.send', 5, 'immediate', 0], ['new2', 'email.send', 6, 'interval', 3]]);
  assert.deepEqual(sent.canvasSettings.connections.map((c) => [c.sourceId, c.targetId, c.anchors.source]),
    [['lists', 'new1', 'leadsource'], ['new1', 'new2', 'bottom']]);
  assert.match(sent.description, /via Claude for Jane Doe/);
  await assert.rejects(run('marketing_create_campaign', { name: 'X', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [{ email_id: 9 }] }), /template emails/);
});

test('marketing_add_campaign_followup adds a click decision and the follow-up, keeping the existing steps', async () => {
  const camp = (published) => ({ campaign: {
    id: 1, name: 'Spring', isPublished: published,
    events: [{ id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null }],
    canvasSettings: { nodes: [{ id: 'lists', positionX: 650, positionY: 50 }, { id: '1', positionX: 650, positionY: 200 }],
      connections: [{ sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } }] },
  } });
  const { req, run } = setup({
    'GET /api/campaigns/1': () => camp(false),
    'GET /api/campaigns/2': () => ({ campaign: { ...camp(true).campaign, id: 2 } }),
    'GET /api/emails/6': () => ({ email: { id: 6, name: 'Follow-up', emailType: 'template', isPublished: false } }),
    'PATCH /api/campaigns/1/edit': () => ({ campaign: { id: 1, isPublished: false } }),
  });
  const r = await run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 5, when: 'clicked', email_id: 6, wait_days: 2 });
  assert.equal(r.changed, true);
  const sent = last(req, 'PATCH /api/campaigns/1/edit').body;
  assert.deepEqual(sent.events.map((e) => [e.id, e.type, e.eventType]), [['1', 'email.send', 'action'], ['new1', 'email.click', 'decision'], ['new2', 'email.send', 'action']]);
  assert.deepEqual([sent.events[2].properties.email, sent.events[2].triggerMode, sent.events[2].triggerInterval], [6, 'interval', 2]);
  assert.deepEqual(sent.canvasSettings.connections.map((c) => [c.sourceId, c.targetId, c.anchors.source]),
    [['lists', '1', 'leadsource'], ['1', 'new1', 'bottom'], ['new1', 'new2', 'yes']]);
  assert.equal(sent.lists, undefined);
  await assert.rejects(run('marketing_add_campaign_followup', { campaign_id: 2, after_email_id: 5, when: 'clicked', email_id: 6 }), /active/);
  await assert.rejects(run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 9, when: 'clicked', email_id: 6 }), /isn't sent/);
  await assert.rejects(run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 5, when: 'not_clicked', email_id: 6 }), /how many days/);
});

test('marketing_add_campaign_followup after a send: no click decision, and each email once per campaign', async () => {
  const events = [
    { id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null },
    { id: 2, name: 'Send Nudge', type: 'email.send', eventType: 'action', order: 2, properties: { email: 7 }, triggerMode: 'interval', triggerInterval: 4, triggerIntervalUnit: 'd', parent: { id: 1 } },
  ];
  const { req, run } = setup({
    'GET /api/campaigns/1': () => ({ campaign: {
      id: 1, name: 'Spring', isPublished: false, events,
      canvasSettings: { nodes: [{ id: 'lists', positionX: 650, positionY: 50 }, { id: '1', positionX: 650, positionY: 200 }, { id: '2', positionX: 650, positionY: 350 }],
        connections: [{ sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } }, { sourceId: '1', targetId: '2', anchors: { source: 'bottom', target: 'top' } }] },
    } }),
    'GET /api/emails/6': () => ({ email: { id: 6, name: 'Demo', emailType: 'template', isPublished: false } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template', isPublished: false } }),
    'PATCH /api/campaigns/1/edit': () => ({ campaign: { id: 1, isPublished: false } }),
  }, ALL, TZ_ENV);
  const r = await run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 7, when: 'sent', email_id: 6, wait_days: 5, between: '10:00-14:00', days: ['weekdays'] });
  assert.deepEqual([r.changed, r.follow_up.after, r.follow_up.when, r.follow_up.held], [true, 'Nudge', 'sent', undefined]);
  const sent = last(req, 'PATCH /api/campaigns/1/edit').body;
  assert.equal(sent.events.filter((e) => e.type === 'email.click').length, 0);
  const add = sent.events.find((e) => e.id === 'new1');
  assert.deepEqual([add.type, add.properties.email, add.triggerMode, add.triggerInterval, add.decisionPath],
    ['email.send', 6, 'interval', 5, undefined]);
  assert.deepEqual(add.triggerRestrictedDaysOfWeek, [1, 2, 3, 4, 5]);
  assert.deepEqual(sent.canvasSettings.connections.at(-1), { sourceId: '2', targetId: 'new1', anchors: { source: 'bottom', target: 'top' } });

  const before = req.calls.filter((c) => c.key === 'PATCH /api/campaigns/1/edit').length;
  await assert.rejects(run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 7, when: 'sent', email_id: 5, wait_days: 2 }), /already sent elsewhere/);
  assert.equal(req.calls.filter((c) => c.key === 'PATCH /api/campaigns/1/edit').length, before);
});

test('marketing_add_campaign_task adds a CRM task webhook after an email, after a click, or from the start', async () => {
  const camp = (published, extra = []) => ({ campaign: {
    id: 1, name: 'Spring 100% push', isPublished: published,
    events: [{ id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null }, ...extra],
    canvasSettings: { nodes: [{ id: 'lists', positionX: 650, positionY: 50 }, { id: '1', positionX: 650, positionY: 200 }, ...extra.map((e) => ({ id: String(e.id) }))],
      connections: [{ sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } }] },
  } });
  let current = camp(false);
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'GET /api/campaigns/1': () => current,
    'GET /api/campaigns/2': () => ({ campaign: { ...camp(true).campaign, id: 2 } }),
    'PATCH /api/campaigns/1/edit': () => ({ campaign: { id: 1, isPublished: false } }),
  });
  const key = crypto.createHmac('sha256', 'sec').update('crm-task-hook').digest('hex');
  let r = await run('marketing_add_campaign_task', { campaign_id: 1, after_email_id: 5, wait_days: 2, title: 'Call 1', details: 'Leave the voicemail', assignee: 'Sam Lee' });
  assert.deepEqual([r.changed, r.task_step.after, r.task_step.assigned_to], [true, 'Intro', 'Sam Lee']);
  let sent = last(req, 'PATCH /api/campaigns/1/edit').body;
  const ev = sent.events[1];
  assert.deepEqual([ev.id, ev.type, ev.eventType, ev.triggerMode, ev.triggerInterval, ev.decisionPath], ['new1', 'campaign.sendwebhook', 'action', 'interval', 2, undefined]);
  assert.deepEqual([ev.properties.url, ev.properties.method], ['http://mcp:8080/hooks/crm-task', 'post']);
  assert.deepEqual(ev.properties.headers.list, [{ label: 'X-Hook-Key', value: key }, { label: 'Content-Type', value: 'application/json' }]);
  assert.deepEqual(Object.fromEntries(ev.properties.additional_data.list.map((x) => [x.label, x.value])), {
    email: '{contactfield=email}', contact_id: '{contactfield=id}', firstname: '{contactfield=firstname}', lastname: '{contactfield=lastname}',
    title: 'Call 1', details: 'Leave the voicemail', due_days: '0', assignee: 'sam@acme.example', campaign: 'Spring 100%25 push',
  });
  assert.deepEqual(sent.canvasSettings.connections.map((c) => [c.sourceId, c.targetId, c.anchors.source]), [['lists', '1', 'leadsource'], ['1', 'new1', 'bottom']]);

  // The same title in the same place again: nothing changes.
  current = camp(false, [{ ...ev, id: 7, parent: { id: 1 } }]);
  const n = req.calls.length;
  r = await run('marketing_add_campaign_task', { campaign_id: 1, after_email_id: 5, wait_days: 9, title: 'Call 1' });
  assert.deepEqual([r.changed, r.step_id], [false, 7]);
  assert.ok(!req.calls.slice(n).some((c) => c.key.startsWith('PATCH')));

  // Not clicked within 4 days: a click decision, then the task on its "no" path, to the person asking.
  current = camp(false);
  r = await run('marketing_add_campaign_task', { campaign_id: 1, after_email_id: 5, when: 'not_clicked', wait_days: 4, title: 'Call: no click' });
  sent = last(req, 'PATCH /api/campaigns/1/edit').body;
  assert.deepEqual(sent.events.map((e) => [e.id, e.type, e.decisionPath]), [['1', 'email.send', undefined], ['new1', 'email.click', undefined], ['new2', 'campaign.sendwebhook', 'no']]);
  assert.deepEqual(sent.canvasSettings.connections.slice(1).map((c) => [c.sourceId, c.targetId, c.anchors.source]), [['1', 'new1', 'bottom'], ['new1', 'new2', 'no']]);
  assert.equal(r.task_step.assigned_to, 'Jane Doe');

  // From the start, 11 days after joining.
  r = await run('marketing_add_campaign_task', { campaign_id: 1, wait_days: 8, title: 'Call 2' });
  sent = last(req, 'PATCH /api/campaigns/1/edit').body;
  assert.deepEqual(sent.canvasSettings.connections[1], { sourceId: 'lists', targetId: 'new1', anchors: { source: 'leadsource', target: 'top' } });
  assert.equal(r.task_step.when, 'joined');

  await assert.rejects(run('marketing_add_campaign_task', { campaign_id: 2, title: 'x' }), /active/);
  await assert.rejects(run('marketing_add_campaign_task', { campaign_id: 1, after_email_id: 9, title: 'x' }), /isn't sent/);
  await assert.rejects(run('marketing_add_campaign_task', { campaign_id: 1, when: 'clicked', title: 'x' }), /which email/);
  await assert.rejects(run('marketing_add_campaign_task', { campaign_id: 1, title: 'x', assignee: 'nobody' }), /need someone/);
});

test('marketing_add_campaign_task needs the CRM: its key here and the person\'s access', async () => {
  const noHook = setup({}, ALL, { ...ENV, MCP_N8N_SECRET: '' });
  await assert.rejects(noHook.run('marketing_add_campaign_task', { campaign_id: 1, title: 'x' }), /CRM set up for the AI assistant/);
  const noCrm = setup({}, ALL.filter((g) => g !== 'app-crm'));
  await assert.rejects(noCrm.run('marketing_add_campaign_task', { campaign_id: 1, title: 'x' }), /You need the CRM/);
});

const CATEGORIES = () => ({ total: 4, categories: [
  { id: 4, title: 'Partner outreach', bundle: 'campaign' },
  { id: 5, title: 'Newsletters', bundle: 'email' },
  { id: 6, title: 'Everything', bundle: 'global' },
  { id: 7, title: 'Partner follow-ups', bundle: 'campaign' },
  { id: 8, title: 'Lists', bundle: 'segment' },
  { id: 10, title: 'Website forms', bundle: 'form' },
  { id: 11, title: 'Guides', bundle: 'asset' },
  { id: 12, title: 'Thank-you pages', bundle: 'page' },
] });

test('campaign and email categories are set by name, from the right kind, and can\'t be left out', async () => {
  const { req, run } = setup({
    'GET /api/categories': CATEGORIES,
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template', isPublished: false } }),
    'POST /api/campaigns/new': ({ body }) => ({ campaign: { id: 4, name: body.name, isPublished: false, category: { id: body.category, title: 'Partner outreach' } } }),
    'GET /api/campaigns/4': () => ({ campaign: { id: 4, name: 'Spring', isPublished: true } }),
    'PATCH /api/campaigns/4/edit': ({ body }) => ({ campaign: { id: 4, name: body.name || 'Spring', isPublished: true, category: body.category ? { id: body.category, title: 'x' } : null } }),
    ...SENT_AS,
    'POST /api/emails/new': ({ body }) => ({ email: { id: 8, ...body } }),
    'PATCH /api/emails/5/edit': ({ body }) => ({ email: { id: 5, name: 'Intro', ...body } }),
  });
  const r = await run('marketing_create_campaign', { name: 'Spring', daily_limit: false, segment_id: 2, category: 'partner outreach', steps: [{ email_id: 5 }] });
  assert.equal(last(req, 'POST /api/campaigns/new').body.category, 4);
  assert.equal(r.category, 'Partner outreach');
  await assert.rejects(run('marketing_create_campaign', { name: 'X', daily_limit: false, segment_id: 2, category: 'Partner', steps: [{ email_id: 5 }] }), /More than one campaign category.*Partner outreach, Partner follow-ups/);
  await assert.rejects(run('marketing_create_campaign', { name: 'X', daily_limit: false, segment_id: 2, category: 'Newsletters', steps: [{ email_id: 5 }] }), /No campaign category called "Newsletters"\. Campaign categories: Partner outreach, Everything, Partner follow-ups/);

  let u = await run('marketing_update_campaign', { campaign_id: 4, category: 'everything' });
  assert.deepEqual(last(req, 'PATCH /api/campaigns/4/edit').body, { category: 6 });
  await assert.rejects(run('marketing_update_campaign', { campaign_id: 4, category: 'none', name: 'Spring v2' }), /Give a campaign category.*marketing_create_category/);
  u = await run('marketing_update_campaign', { campaign_id: 4, name: 'Spring v2' });
  assert.deepEqual(last(req, 'PATCH /api/campaigns/4/edit').body, { name: 'Spring v2' });
  await run('marketing_update_campaign', { campaign_id: 4, description: 'Q2 push' });
  assert.match(last(req, 'PATCH /api/campaigns/4/edit').body.description, /^Q2 push\n\nvia Claude for Jane Doe/);
  await assert.rejects(run('marketing_update_campaign', { campaign_id: 4 }), /Say what to change/);

  await assert.rejects(run('marketing_create_campaign', { name: 'X', daily_limit: false, segment_id: 2, steps: [{ email_id: 5 }] }), /Give the campaign a category/);
  await assert.rejects(run('marketing_create_email', { name: 'News', subject: 'Hi', body: 'Hello', category: 'Partner outreach' }), /No email category called "Partner outreach"/);
  await run('marketing_create_email', { name: 'News', subject: 'Hi', body: 'Hello', category: 'newsletters' });
  assert.equal(last(req, 'POST /api/emails/new').body.category, 5);
  await run('marketing_update_email', { email_id: 5, category: 'Everything' });
  assert.equal(last(req, 'PATCH /api/emails/5/edit').body.category, 6);
});

test('daily limit: create asks for it, uses or makes the "Daily limit" category, and the switch turns it on and off', async () => {
  let cats = [{ id: 4, title: 'Partner outreach', alias: 'partner-outreach', bundle: 'campaign' }];
  const camp = { id: 4, name: 'Cold', isPublished: true, category: { id: 4, title: 'Partner outreach', alias: 'partner-outreach' } };
  const { req, run } = setup({
    'GET /api/categories': () => ({ total: cats.length, categories: cats }),
    'POST /api/categories/new': ({ body }) => { const c = { id: 9, ...body }; cats = [...cats, c]; return { category: c }; },
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Cold list' } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template', isPublished: true } }),
    'POST /api/campaigns/new': ({ body }) => ({ campaign: { id: 7, name: body.name, isPublished: false, category: cats.find((c) => c.id === body.category) } }),
    'GET /api/campaigns/4': () => ({ campaign: camp }),
    'PATCH /api/campaigns/4/edit': ({ body }) => { camp.category = cats.find((c) => c.id === body.category) || null; return { campaign: camp }; },
    'GET /api/campaigns': () => ({ campaigns: { 4: camp } }),
  });
  await assert.rejects(run('marketing_create_campaign', { name: 'Cold', segment_id: 2, steps: [{ email_id: 5 }] }), /Ask the person whether this campaign is cold outreach/);
  await assert.rejects(run('marketing_create_campaign', { name: 'Cold', daily_limit: true, category: 'Partner outreach', segment_id: 2, steps: [{ email_id: 5 }] }), /can't have another one/);

  const r = await run('marketing_create_campaign', { name: 'Cold', daily_limit: true, segment_id: 2, steps: [{ email_id: 5 }] });
  assert.deepEqual(last(req, 'POST /api/categories/new').body, { title: 'Daily limit', alias: 'daily-limit', bundle: 'campaign', isPublished: true, description: last(req, 'POST /api/categories/new').body.description });
  assert.equal(last(req, 'POST /api/campaigns/new').body.category, 9);
  assert.deepEqual([r.daily_limit, r.category], [true, 'Daily limit']);
  assert.match(r.daily_limit_note, /Configuration > Campaign Settings/);
  const made = req.calls.filter((c) => c.key === 'POST /api/categories/new').length;
  await run('marketing_create_campaign', { name: 'Cold 2', daily_limit: true, segment_id: 2, steps: [{ email_id: 5 }] });
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/categories/new').length, made, 'the category is made once');
  const plain = await run('marketing_create_campaign', { name: 'Welcome', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [{ email_id: 5 }] });
  assert.deepEqual([plain.daily_limit, last(req, 'POST /api/campaigns/new').body.category], [false, 4]);

  let s = await run('marketing_set_campaign_daily_limit', { campaign_id: 4, daily_limit: true });
  assert.deepEqual(last(req, 'PATCH /api/campaigns/4/edit').body, { category: 9 });
  assert.deepEqual([s.changed, s.daily_limit, s.previous_category], [true, true, 'Partner outreach']);
  assert.equal((await run('marketing_list_campaigns')).campaigns[0].daily_limit, true);
  const patches = req.calls.filter((c) => c.key === 'PATCH /api/campaigns/4/edit').length;
  s = await run('marketing_set_campaign_daily_limit', { campaign_id: 4, daily_limit: true });
  assert.equal(s.changed, false);
  assert.equal(req.calls.filter((c) => c.key === 'PATCH /api/campaigns/4/edit').length, patches);
  await assert.rejects(run('marketing_set_campaign_daily_limit', { campaign_id: 4, daily_limit: false }), /Say which campaign category it moves to/);
  s = await run('marketing_set_campaign_daily_limit', { campaign_id: 4, daily_limit: false, category: 'Partner outreach' });
  assert.deepEqual(last(req, 'PATCH /api/campaigns/4/edit').body, { category: 4 });
  assert.deepEqual([s.changed, s.daily_limit, s.category], [true, false, 'Partner outreach']);
  s = await run('marketing_set_campaign_daily_limit', { campaign_id: 4, daily_limit: false });
  assert.equal(s.changed, false);
  assert.equal((await run('marketing_list_campaigns')).campaigns[0].daily_limit, false);
});

test('marketing_add_notes matches each row to one contact by email and adds the notes in one batch', async () => {
  const people = { 'ann@example.com': [{ id: 1, fields: { all: { email: 'ann@example.com' } } }],
    'dup@example.com': [{ id: 2, fields: { all: { email: 'dup@example.com' } } }, { id: 3, fields: { all: { email: 'dup@example.com' } } }],
    'bob@example.com': [{ id: 4, fields: { all: { email: 'bob@example.com' } } }, { id: 5, fields: { all: { email: 'bob@example.com.au' } } }] };
  const { req, run } = setup({
    'GET /api/contacts': ({ query }) => ({ contacts: people[query.search.replace(/^email:/, '')] || [] }),
    'POST /api/notes/batch/new': ({ body }) => ({
      notes: body.map((n, i) => (n.lead === 4 ? null : { id: 100 + i, ...n })),
      statusCodes: body.map((n) => (n.lead === 4 ? 400 : 201)),
      errors: body.map((n) => (n.lead === 4 ? { message: 'bad' } : undefined)),
    }),
  });
  const r = await run('marketing_add_notes', { notes: [
    { email: 'Ann@Example.com', text: 'Called.\nWants a demo.\n\nFollow up Monday', type: 'call', date: '2026-11-20' },
    { email: 'ann@example.com', text: 'Second note' },
    { email: 'dup@example.com', text: 'x' },
    { email: 'nobody@example.com', text: 'x' },
    { email: 'not-an-email', text: 'x' },
    { email: 'ann@example.com', text: '   ' },
    { email: 'ann@example.com', text: 'x', date: '20/11/2026' },
    { email: 'bob@example.com', text: 'x', type: 'meeting' },
  ] });
  const sent = last(req, 'POST /api/notes/batch/new').body;
  assert.equal(sent.length, 3);
  assert.deepEqual([sent[0].lead, sent[0].type, sent[0].dateTime], [1, 'call', '2026-11-20 12:00:00']);
  assert.match(sent[0].text, /^<p>Called\.<br>Wants a demo\.<\/p><p>Follow up Monday<\/p><p>via Claude for Jane Doe/);
  assert.deepEqual([sent[1].type, sent[1].dateTime], ['general', undefined]);
  assert.equal(req.calls.filter((c) => c.key === 'GET /api/contacts').length, 4, 'each email looked up once');
  assert.equal(r.added, 2);
  assert.deepEqual(r.notes.map((n) => [n.row, n.note_id]), [[1, 100], [2, 101]]);
  assert.deepEqual(r.failed, [{ row: 8, email: 'bob@example.com', error: 'bad' }]);
  assert.deepEqual(r.skipped.map((x) => [x.row, x.reason]), [
    [3, '2 contacts have this email; merge them first'], [4, 'no contact with this email'], [5, 'invalid email'],
    [6, 'no note text'], [7, 'date must be YYYY-MM-DD or YYYY-MM-DD HH:MM']]);
});

test('regionName reads regions of any country as ISO codes or spellings, in Mautic\'s names', () => {
  assert.equal(regionName('NSW', 'Australia'), 'New South Wales');
  assert.equal(regionName('b.y.', 'DE'), 'Bayern');
  assert.equal(regionName('Île-de-France', 'France'), 'Île-de-France');
  assert.equal(regionName('ile de france', 'FR'), 'Île-de-France');
  assert.equal(regionName('ny', 'USA'), 'New York');
  assert.equal(regionName('CA', 'United States'), 'California');
  assert.equal(regionName('Queensland'), 'Queensland');
  assert.equal(regionName('CA'), null, 'a code without a country can mean more than one place');
  assert.equal(regionName('Queensland', 'United States'), null);
  assert.equal(regionName('Upstate'), null);
  assert.equal(countryName('u.s.a.'), 'United States');
  assert.equal(countryName('DE'), 'Germany');
  assert.equal(countryName('Atlantis'), undefined);
});

test('contact fields: website, region and the rest are saved in Mautic\'s form, and ones that can\'t be read are reported', async () => {
  const { req, run } = setup({
    'POST /api/contacts/batch/new': ({ body }) => ({
      contacts: body.map((c, i) => (c.state === 'Central' ? null : { id: 10 + i, fields: { all: c } })),
      statusCodes: body.map((c) => (c.state === 'Central' ? 422 : 201)),
      errors: body.map((c) => (c.state === 'Central' ? { message: 'state: The selected choice is invalid.' } : undefined)),
    }),
    'POST /api/contacts/new': ({ body }) => ({ contact: { id: 20, fields: { all: body } } }),
    'GET /api/contacts/20': () => ({ contact: { id: 20, fields: { all: { email: 'a@example.com', country: 'United States' } } } }),
    'PATCH /api/contacts/20/edit': ({ body }) => ({ contact: { id: 20, fields: { all: { email: 'a@example.com', ...body } } } }),
  });
  const r = await run('marketing_import_contacts', { contacts: [
    { email: 'a@example.com', state: 'BY', website: 'acme.example', country: 'DE', zipcode: '12345', mobile: '555 555 0100', linkedin: 'https://www.linkedin.com/in/example' },
    { email: 'b@example.com', state: 'Upstate', website: 'not a site', country: 'USA' },
    { email: 'c@example.com', state: 'Central', country: 'Singapore', website: 'http://globex.example/about' },
  ] });
  const [first, retry] = req.calls.filter((c) => c.key === 'POST /api/contacts/batch/new').map((c) => c.body);
  assert.deepEqual([first[0].state, first[0].website, first[0].zipcode, first[0].mobile], ['Bayern', 'https://acme.example', '12345', '555 555 0100']);
  assert.deepEqual([first[1].state, first[1].website, first[1].country], [undefined, undefined, 'United States']);
  assert.deepEqual([first[0].country, first[2].state, first[2].website], ['Germany', 'Central', 'http://globex.example/about']);
  assert.deepEqual([retry.length, retry[0].email, retry[0].state, retry[0].website], [1, 'c@example.com', undefined, 'http://globex.example/about'], 'sent again without the region Mautic refused');
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/contacts/batch/new').length, 2);
  assert.deepEqual([r.created, r.failed.length], [3, 0]);
  assert.deepEqual(r.fields_not_saved.map((x) => [x.email, x.field, x.value]), [['b@example.com', 'state', 'Upstate'], ['b@example.com', 'website', 'not a site'], ['c@example.com', 'state', 'Central']]);
  assert.match(r.fields_not_saved[2].reason, /isn't a region Mautic knows for Singapore/);
  assert.match(r.fields_not_saved[0].reason, /isn't a region Mautic lists for United States/);

  await assert.rejects(run('marketing_create_contact', { email: 'x@example.com', state: 'Upstate' }), /Not added: state "Upstate" isn't a region Mautic lists in only one country; add the country/);
  const made = await run('marketing_create_contact', { email: 'a@example.com', state: 'queensland', website: 'www.acme.example' });
  assert.deepEqual([made.state, made.website], ['Queensland', 'https://www.acme.example']);
  const u = await run('marketing_update_contact', { contact_id: 20, fields: { state: 'CA' } });
  assert.deepEqual(last(req, 'PATCH /api/contacts/20/edit').body, { state: 'California' }, 'read as a US state from the contact\'s country');
  assert.equal(u.state, 'California');
  await assert.rejects(run('marketing_update_contact', { contact_id: 20, fields: { website: 'nope' } }), /Not changed: website "nope" isn't a web address/);
});

test('marketing_delete_campaign deletes only an inactive campaign nobody has entered', async () => {
  const use = { 1: [0, 0], 2: [0, 0], 3: [3, 7], 5: [0, 2] };
  const { req, run } = setup({
    'GET /api/campaigns/1': () => ({ campaign: { id: 1, name: 'Old draft', isPublished: false } }),
    'GET /api/campaigns/2': () => ({ campaign: { id: 2, name: 'Live one', isPublished: true } }),
    'GET /api/campaigns/3': () => ({ campaign: { id: 3, name: 'Used once', isPublished: false } }),
    'GET /api/campaigns/5': () => ({ campaign: { id: 5, name: 'Emptied', isPublished: false } }),
    'GET /api/campaigns/6': () => ({ status: 404, body: { errors: [] } }),
    'GET /api/stats/campaign_leads': ({ query }) => ({ total: use[query['where[0][val]']][0], campaign_leads: [] }),
    'GET /api/stats/campaign_lead_event_log': ({ query }) => ({ total: use[query['where[0][val]']][1], campaign_lead_event_log: [] }),
    'DELETE /api/campaigns/1/delete': () => ({ campaign: { id: 1 } }),
  });
  const r = await run('marketing_delete_campaign', { campaign_id: 1 });
  assert.deepEqual([r.deleted, r.name], [true, 'Old draft']);
  const q = last(req, 'GET /api/stats/campaign_leads').query;
  assert.deepEqual([q['where[0][col]'], q['where[0][expr]'], q['where[0][val]']], ['campaign_id', 'eq', '1']);
  await assert.rejects(run('marketing_delete_campaign', { campaign_id: 2 }), /is active/);
  await assert.rejects(run('marketing_delete_campaign', { campaign_id: 3 }), /has been used \(3 contacts entered it\)/);
  await assert.rejects(run('marketing_delete_campaign', { campaign_id: 5 }), /has been used/);
  await assert.rejects(run('marketing_delete_campaign', { campaign_id: 6 }), /No campaign with id 6/);
  assert.equal(req.calls.filter((c) => c.key.startsWith('DELETE')).length, 1);
});

const STEPS_CAMP = (published = false) => ({ campaign: {
  id: 3, name: 'Cadence', isPublished: published, description: 'Calls', allowRestart: true, publishUp: null, publishDown: null,
  category: { id: 4, title: 'Partner outreach' }, lists: [{ id: 2, name: 'Spring list' }], forms: [],
  events: [
    { id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null },
    { id: 2, name: 'CRM task: Call 1', type: 'campaign.sendwebhook', eventType: 'action', order: 2, triggerMode: 'interval', triggerInterval: 2, triggerIntervalUnit: 'd', parent: { id: 1 },
      properties: { url: 'http://mcp:8080/hooks/crm-task', method: 'post', headers: { list: [{ label: 'X-Hook-Key', value: 'k' }] },
        additional_data: { list: [{ label: 'email', value: '{contactfield=email}' }, { label: 'title', value: 'Call 1' }, { label: 'details', value: 'Say 10%25 off' }, { label: 'due_days', value: '1' }, { label: 'assignee', value: 'jane@acme.example' }, { label: 'campaign', value: 'Cadence' }] } } },
    { id: 3, name: 'Clicked Intro', type: 'email.click', eventType: 'decision', order: 3, properties: {}, parent: { id: 1 } },
    { id: 4, name: 'Send Nudge', type: 'email.send', eventType: 'action', order: 4, properties: { email: 6 }, triggerMode: 'interval', triggerInterval: 4, triggerIntervalUnit: 'd', parent: { id: 3 }, decisionPath: 'no' },
  ],
  canvasSettings: {
    nodes: [{ id: 'lists' }, { id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }],
    connections: [
      { sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } },
      { sourceId: '1', targetId: '2', anchors: { source: 'bottom', target: 'top' } },
      { sourceId: '1', targetId: '3', anchors: { source: 'bottom', target: 'top' } },
      { sourceId: '3', targetId: '4', anchors: { source: 'no', target: 'top' } },
    ],
  },
} });

test('marketing_get_campaign lists the steps in order with what each does, leaving out removed ones', async () => {
  const removed = STEPS_CAMP();
  removed.campaign.events.push({ id: 9, name: 'Send Old', type: 'email.send', eventType: 'action', order: 9, properties: { email: 5 }, parent: { id: 1 } });
  const { run } = setup({ 'GET /api/campaigns/3': () => removed });
  const r = await run('marketing_get_campaign', { campaign_id: 3 });
  assert.equal(r.category, 'Partner outreach');
  assert.deepEqual(r.steps.map((x) => [x.id, x.kind, x.after, x.path, x.wait]), [
    [1, 'email', 'joining the campaign', undefined, 'none'],
    [2, 'crm task', 'step 1', undefined, '2 days'],
    [3, 'click check', 'step 1', undefined, undefined],
    [4, 'email', 'step 3', 'not clicked', '4 days'],
  ]);
  assert.deepEqual([r.steps[1].title, r.steps[1].details, r.steps[1].due_days, r.steps[1].assignee], ['Call 1', 'Say 10% off', 1, 'jane@acme.example']);
});

test('marketing_update_campaign_step changes a wait, an email, or a task step, and keeps the rest', async () => {
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'GET /api/campaigns/3': () => STEPS_CAMP(),
    'GET /api/campaigns/4': () => ({ campaign: { ...STEPS_CAMP(true).campaign, id: 4 } }),
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Better intro', emailType: 'template' } }),
    'PATCH /api/campaigns/3/edit': ({ body }) => ({ campaign: { ...STEPS_CAMP().campaign, events: body.events.map((e) => ({ ...e, id: Number(e.id) })) } }),
  });
  let r = await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, wait_days: 3, title: 'Call 1: voicemail', assignee: 'Sam Lee' });
  let sent = last(req, 'PATCH /api/campaigns/3/edit').body;
  const task = sent.events.find((e) => e.id === '2');
  assert.deepEqual([task.name, task.triggerInterval, task.properties.headers.list[0].value], ['CRM task: Call 1: voicemail', 3, 'k']);
  assert.deepEqual(Object.fromEntries(task.properties.additional_data.list.map((x) => [x.label, x.value])), {
    email: '{contactfield=email}', contact_id: '{contactfield=id}', firstname: '{contactfield=firstname}', lastname: '{contactfield=lastname}',
    title: 'Call 1: voicemail', details: 'Say 10%25 off', due_days: '1', assignee: 'sam@acme.example', campaign: 'Cadence',
  });
  assert.equal(sent.events.length, 4);
  assert.deepEqual([r.step.title, r.step.wait, r.step.assignee], ['Call 1: voicemail', '3 days', 'sam@acme.example']);

  r = await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1, email_id: 7 });
  sent = last(req, 'PATCH /api/campaigns/3/edit').body;
  assert.deepEqual([sent.events[0].name, sent.events[0].properties.email], ['Send Better intro', 7]);

  await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, details: 'none' });
  sent = last(req, 'PATCH /api/campaigns/3/edit').body;
  assert.ok(!sent.events.find((e) => e.id === '2').properties.additional_data.list.some((x) => x.label === 'details'));

  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 3, wait_days: 2 }), /click check has no wait/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 4, wait_days: 0 }), /at least 1 day/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, email_id: 7 }), /doesn't send an email/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1, title: 'x' }), /isn't a CRM task step/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 9, wait_days: 1 }), /no step 9/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1 }), /Say what to change/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 4, step_id: 1, wait_days: 1 }), /active/);
});

test('marketing_remove_campaign_step removes a step (and what follows only when asked), keeping the campaign\'s settings', async () => {
  const { req, run } = setup({
    'GET /api/campaigns/3': () => STEPS_CAMP(),
    'PUT /api/campaigns/3/edit': ({ body }) => ({ campaign: { id: 3, isPublished: false, events: STEPS_CAMP().campaign.events, canvasSettings: body.canvasSettings } }),
  });
  let r = await run('marketing_remove_campaign_step', { campaign_id: 3, step_id: 2 });
  let sent = last(req, 'PUT /api/campaigns/3/edit').body;
  assert.deepEqual(sent.events.map((e) => e.id), ['1', '3', '4']);
  assert.deepEqual(sent.canvasSettings.connections.map((c) => c.targetId), ['1', '3', '4']);
  assert.deepEqual(sent.canvasSettings.nodes.map((n) => n.id), ['lists', '1', '3', '4']);
  assert.deepEqual([sent.name, sent.description, sent.allowRestart, sent.isPublished, sent.category, sent.lists, sent.forms],
    ['Cadence', 'Calls', true, false, 4, [{ id: 2 }], []]);
  assert.deepEqual([r.removed, r.steps_left], [['step 2 (crm task: Call 1)'], 3]);

  await assert.rejects(run('marketing_remove_campaign_step', { campaign_id: 3, step_id: 3 }), /has 1 step under it: step 4 \(email: Nudge\)/);
  r = await run('marketing_remove_campaign_step', { campaign_id: 3, step_id: 3, with_following: true });
  assert.deepEqual(last(req, 'PUT /api/campaigns/3/edit').body.events.map((e) => e.id), ['1', '2']);
  await assert.rejects(run('marketing_remove_campaign_step', { campaign_id: 3, step_id: 1, with_following: true }), /no steps/);
});

test('marketing_import_contacts sends one batch, skips bad and repeated rows, and adds the saved ones to the segment', async () => {
  const { req, run } = setup({
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'POST /api/contacts/batch/new': ({ body }) => ({
      contacts: body.map((c, i) => (i === 2 ? null : { id: 40 + i })),
      statusCodes: body.map((c, i) => (i === 0 ? 201 : i === 1 ? 200 : 400)),
      errors: { 2: { message: 'bad phone', code: 400 } },
    }),
    'POST /api/segments/2/contacts/add': () => ({ success: true }),
  });
  const r = await run('marketing_import_contacts', {
    segment_id: 2,
    contacts: [
      { email: ' Ann@Acme.example ', firstname: ' Ann ', position: 'Owner', city: 'Springfield' },
      { email: 'bo@globex.example', phone: '555-0100' },
      { email: 'cy@globex.example', phone: 'x' },
      { email: 'ann@acme.example' },
      { email: 'not-an-email' },
    ],
  });
  const sent = last(req, 'POST /api/contacts/batch/new').body;
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], { email: 'ann@acme.example', firstname: 'Ann', position: 'Owner', city: 'Springfield' });
  assert.deepEqual([r.created, r.updated, r.ids], [1, 1, [40, 41]]);
  assert.deepEqual(r.failed, [{ email: 'cy@globex.example', error: 'bad phone' }]);
  assert.deepEqual(r.skipped.map((x) => x.reason), ['repeated in this list', 'invalid email']);
  assert.deepEqual(last(req, 'POST /api/segments/2/contacts/add').body, { ids: [40, 41] });
  assert.deepEqual(r.segment, { id: 2, name: 'Spring list', added: 2 });
});

test('marketing_create_contact takes title, phone, city and country in one call', async () => {
  const { req, run } = setup({ 'POST /api/contacts/new': ({ body }) => ({ contact: { id: 9, fields: { all: body } } }) });
  await run('marketing_create_contact', { email: 'Dee@Acme.example', firstname: 'Dee', position: 'Director', phone: '555-0101', city: 'Springfield', country: 'Germany' });
  assert.deepEqual(last(req, 'POST /api/contacts/new').body, { email: 'dee@acme.example', firstname: 'Dee', position: 'Director', phone: '555-0101', city: 'Springfield', country: 'Germany' });
});

// A fake SES: the part of the address before @ picks the answer.
const SES_ENV = { ...ENV, SES_VALIDATE_ACCESS_KEY_ID: 'AKID', SES_VALIDATE_SECRET_ACCESS_KEY: 'secret', SES_VALIDATE_REGION: 'us-east-1' };
function fakeSes() {
  const asked = [];
  const verdicts = {
    good: ['HIGH', {}], info: ['HIGH', { IsRoleAddress: 'HIGH' }], xkqz: ['HIGH', { IsRandomInput: 'MEDIUM' }], maybe: ['MEDIUM', {}], dead: ['LOW', {}],
    temp: ['MEDIUM', { IsDisposable: 'HIGH' }], qzxv: ['LOW', { IsRandomInput: 'HIGH' }],
  };
  const f = async (_url, opts) => {
    const email = JSON.parse(opts.body).EmailAddress;
    asked.push(email);
    const local = email.split('@')[0];
    if (local === 'down') return { status: 500, text: async () => '{}' };
    const [valid, ev] = verdicts[local];
    const body = { MailboxValidation: { IsValid: { ConfidenceVerdict: valid }, Evaluations: Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, { ConfidenceVerdict: v }])) } };
    return { status: 200, text: async () => JSON.stringify(body) };
  };
  f.asked = asked;
  return f;
}
const mauticCreate = { 'POST /api/contacts/new': ({ body }) => ({ contact: { id: 9, fields: { all: body } } }) };
// Mautic with one contact already blocked by the check, and Do Not Contact.
const blockedSearch = (emails = ['old@acme.example']) => ({
  'GET /api/contacts': ({ query }) => (query.search === 'tag:"email-check-failed"'
    ? { contacts: Object.fromEntries(emails.map((e, i) => [i, { id: 70 + i, fields: { all: { email: e } } }])) } : { contacts: {} }),
  'POST /api/contacts/*/dnc/email/add': () => ({ contact: {} }),
});

test('marketing_create_contact with the email check: bad addresses are saved as Do Not Contact, risky ones flagged', async () => {
  const ses = fakeSes();
  const { req, run } = setup({ ...mauticCreate, ...blockedSearch() }, ALL, SES_ENV, ses);
  const temp = await run('marketing_create_contact', { email: 'temp@acme.example', firstname: 'Tim' });
  assert.deepEqual([temp.saved, temp.do_not_contact, temp.tags, temp.blocked], [true, 'manual: Email check: throwaway address', 'email-check-failed', 'throwaway address']);
  assert.deepEqual(last(req, 'POST /api/contacts/new').body, { email: 'temp@acme.example', firstname: 'Tim', tags: ['email-check-failed'] });
  assert.deepEqual(last(req, 'POST /api/contacts/9/dnc/email/add').body, { reason: 3, comments: 'Email check: throwaway address' });
  assert.equal((await run('marketing_create_contact', { email: 'qzxv@acme.example' })).blocked, 'looks made up');
  assert.equal((await run('marketing_create_contact', { email: 'dead@acme.example' })).blocked, 'AWS says it is unlikely to be delivered');
  const ok = await run('marketing_create_contact', { email: 'Good@Acme.example' });
  assert.deepEqual([ok.risky, ok.blocked], [undefined, undefined]);
  assert.equal(last(req, 'POST /api/contacts/new').body.tags, undefined);
  assert.deepEqual((await run('marketing_create_contact', { email: 'info@acme.example' })).risky, ['role address (like info@)']);
  assert.deepEqual((await run('marketing_create_contact', { email: 'xkqz@acme.example' })).risky, ['might be made up']);
  const creates = req.calls.filter((c) => c.key === 'POST /api/contacts/new').length;
  await assert.rejects(run('marketing_create_contact', { email: 'down@acme.example' }), /couldn't be checked/);
  await assert.rejects(run('marketing_create_contact', { email: 'old@acme.example' }), /already blocked/);
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/contacts/new').length, creates);
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/contacts/9/dnc/email/add').length, 3);
  assert.ok(!ses.asked.includes('old@acme.example'));
});

test('marketing_import_contacts with the email check: blocked rows are saved as Do Not Contact and kept out of the segment', async () => {
  const ses = fakeSes();
  const { req, run } = setup({
    ...blockedSearch(),
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'POST /api/contacts/batch/new': ({ body }) => ({ contacts: body.map((c, i) => ({ id: 50 + i })), statusCodes: body.map(() => 201) }),
    'POST /api/segments/2/contacts/add': () => ({ success: true }),
  }, ALL, SES_ENV, ses);
  const r = await run('marketing_import_contacts', {
    segment_id: 2,
    contacts: ['good', 'info', 'maybe', 'dead', 'temp', 'qzxv', 'down', 'old', 'good', 'nope'].map((l) => ({ email: l === 'nope' ? 'nope' : `${l}@acme.example` })),
  });
  const sent = last(req, 'POST /api/contacts/batch/new').body;
  assert.deepEqual(sent.map((c) => [c.email, c.tags]), [
    ['good@acme.example', undefined], ['info@acme.example', undefined], ['maybe@acme.example', undefined],
    ['dead@acme.example', ['email-check-failed']], ['temp@acme.example', ['email-check-failed']], ['qzxv@acme.example', ['email-check-failed']],
  ]);
  assert.deepEqual([r.created, r.ids], [3, [50, 51, 52]]);
  assert.deepEqual(last(req, 'POST /api/segments/2/contacts/add').body, { ids: [50, 51, 52] });
  assert.deepEqual(r.blocked, [
    { email: 'dead@acme.example', id: 53, reason: 'AWS says it is unlikely to be delivered' },
    { email: 'temp@acme.example', id: 54, reason: 'throwaway address' },
    { email: 'qzxv@acme.example', id: 55, reason: 'looks made up' },
  ]);
  assert.deepEqual(req.calls.filter((c) => /dnc/.test(c.key)).map((c) => c.key), [53, 54, 55].map((id) => `POST /api/contacts/${id}/dnc/email/add`));
  assert.deepEqual(r.risky, [
    { email: 'info@acme.example', why: ['role address (like info@)'] },
    { email: 'maybe@acme.example', why: ['might not be delivered'] },
  ]);
  assert.deepEqual(r.skipped.map((x) => [x.email, x.reason]), [
    ['good@acme.example', 'repeated in this list'],
    ['nope', 'invalid email'],
    ['old@acme.example', 'already blocked by the email check'],
    ['down@acme.example', 'couldn\'t be checked, try again'],
  ]);
  assert.deepEqual(r.failed, []);
  assert.equal(ses.asked.length, 7);
  assert.ok(!ses.asked.includes('old@acme.example'));
});

test('marketing_import_contacts reports a blocked contact that could not be marked Do Not Contact', async () => {
  const { run } = setup({
    ...blockedSearch([]),
    'POST /api/contacts/batch/new': ({ body }) => ({ contacts: body.map((c, i) => ({ id: 60 + i })), statusCodes: body.map(() => 201) }),
    'POST /api/contacts/*/dnc/email/add': () => ({ status: 500, body: { error: 'boom' } }),
  }, ALL, SES_ENV, fakeSes());
  const r = await run('marketing_import_contacts', { contacts: [{ email: 'dead@acme.example' }] });
  assert.deepEqual([r.created, r.ids, r.blocked], [0, [], []]);
  assert.match(r.failed[0].error, /couldn't be marked Do Not Contact/);
});

test('marketing_find_contact shows tags and why a contact gets no email', async () => {
  const { req, run } = setup({
    'GET /api/contacts': () => ({ contacts: { 0: {
      id: 5, fields: { all: { email: 'ann@acme.example', firstname: 'Ann' } }, tags: [{ tag: 'email-check-failed' }, { tag: 'vip' }],
      doNotContact: [{ reason: 2, channel: 'email', comments: 'HARD: mailbox unknown' }, { reason: 3, channel: 'sms', comments: 'x' }],
    }, 1: { id: 6, fields: { all: { email: 'bo@acme.example' } }, tags: [], doNotContact: [] } } }),
    'GET /api/contacts/*/segments': () => ({ lists: {} }),
  });
  const { contacts } = await run('marketing_find_contact', { query: 'acme' });
  assert.deepEqual([contacts[0].do_not_contact, contacts[0].tags], ['bounced: HARD: mailbox unknown', 'email-check-failed, vip']);
  assert.deepEqual([contacts[1].do_not_contact, contacts[1].tags], [undefined, undefined]);
  assert.equal(last(req, 'GET /api/contacts').query.minimal, undefined);
});

test('marketing_find_contact shows the campaigns a contact is in and the ones they were taken out of', async () => {
  const { req, run } = setup({
    'GET /api/contacts': () => ({ contacts: { 0: { id: 7, fields: { all: { email: 'cy@acme.example' } }, tags: [{ tag: 'event:declined' }], doNotContact: [] } } }),
    'GET /api/contacts/*/segments': () => ({ lists: { 3: { name: 'Cold outreach' } } }),
    'GET /api/contacts/*/campaigns': () => ({ total: 1, campaigns: { 4: { id: 4, name: 'Newsletter' } } }),
    'GET /api/stats/campaign_leads': () => ({ stats: [{ campaign_id: '9', manually_removed: '1' }, { campaign_id: '4', manually_removed: '0' }] }),
    'GET /api/campaigns': () => ({ campaigns: { 4: { id: 4, name: 'Newsletter' }, 9: { id: 9, name: 'Outreach v2' } } }),
  });
  const { contacts } = await run('marketing_find_contact', { query: 'cy@acme.example' });
  assert.deepEqual([contacts[0].segments, contacts[0].campaigns, contacts[0].removed_from_campaigns], [['Cold outreach'], ['Newsletter'], ['Outreach v2']]);
  assert.equal(last(req, 'GET /api/stats/campaign_leads').query['where[0][val]'], '7');
});

test('without the SES keys, contacts are added unchecked', async () => {
  const ses = fakeSes();
  const { req, run } = setup(mauticCreate, ALL, ENV, ses);
  await run('marketing_create_contact', { email: 'dead@acme.example' });
  assert.equal(req.calls.length, 1);
  assert.equal(ses.asked.length, 0);
});

test('status_create_incident opens it and posts the first update', async () => {
  const { req, run } = setup({
    'POST /api/v4/incidents': () => ({ incident: { id: 5, title: 'CRM slow' } }),
    'POST /api/v4/incidents/5/comments': () => ({ comment: {} }),
  }, [...ALL, 'app-status-admin']);
  const r = await run('status_create_incident', { title: 'CRM slow', update: 'Looking into it', monitors: [{ tag: 'crm', impact: 'DEGRADED' }] });
  assert.equal(r.id, 5);
  assert.deepEqual(last(req, 'POST /api/v4/incidents').body.monitors, [{ monitor_tag: 'crm', impact: 'DEGRADED' }]);
  assert.deepEqual(last(req, 'POST /api/v4/incidents/5/comments').body, { comment: 'Looking into it', state: 'INVESTIGATING' });
});

test('automation_run runs only workflows tagged for the assistant, through their webhook', async () => {
  const { req, run } = setup({
    'GET /api/v1/workflows': () => ({ data: [
      { id: 'w1', name: 'Onboard client', nodes: [{ type: 'n8n-nodes-base.webhook', notes: 'input: {company}', parameters: { path: 'onboard', httpMethod: 'POST', authentication: 'headerAuth' } }] },
      { id: 'w2', name: 'Open webhook', nodes: [{ type: 'n8n-nodes-base.webhook', parameters: { path: 'open', httpMethod: 'POST', authentication: 'none' } }] },
    ] }),
    'POST /webhook/onboard': () => ({ ok: true }),
  }, ['admins']);
  const list = await run('automation_list');
  assert.deepEqual(list.automations.map((a) => a.id), ['w1'], 'a webhook without the secret is never offered');
  assert.equal(last(req, 'GET /api/v1/workflows').query.tags, 'assistant');
  await assert.rejects(run('automation_run', { id: 'w2' }), /No automation/);
  const r = await run('automation_run', { id: 'w1', input: { company: 'Globex' } });
  assert.deepEqual(r.result, { ok: true });
  const hook = last(req, 'POST /webhook/onboard');
  assert.deepEqual(hook.body.requested_by, { name: 'Jane Doe', email: 'jane@acme.example' });
  assert.equal(hook.headers['X-Assistant-Secret'], 'sec');
});

test('people_get reads groups into apps and roles', async () => {
  const { run } = setup({
    'GET /api/v3/core/users/': () => ({ results: [{ name: 'Bob', email: 'bob@acme.example', is_active: true, groups_obj: [{ name: 'app-crm' }, { name: 'app-pm-admin' }, { name: 'app-pm' }], attributes: { provisioning: { crm: { status: 'active' } } } }] }),
  }, ['admins']);
  const p = await run('people_get', { email: 'BOB@acme.example' });
  assert.deepEqual(p.apps, { CRM: 'member', Projects: 'admin' });
  assert.deepEqual(p.accounts, { CRM: 'active' });
});

test('lookup_contact asks only the apps the person has, and says which failed', async () => {
  const { req, run } = setup({
    'GET /rest/people': () => ({ data: { people: [{ id: 'p1', name: { firstName: 'Ann' }, emails: { primaryEmail: 'ann@globex.test' } }] } }),
    'GET /api/v1/contacts/search': () => ({ status: 500, body: 'boom' }),
  }, ['app-assistant', 'app-crm', 'app-helpdesk']);
  const r = await run('lookup_contact', { query: 'ann@globex.test' });
  assert.equal(r.crm[0].id, 'p1');
  assert.equal(r.could_not_check.length, 1);
  assert.match(r.could_not_check[0], /^helpdesk/);
  assert.ok(!req.calls.some((c) => c.key.includes('/api/v1/clients')), 'no Invoices access, so Invoices isn\'t asked');
});

test('crm_set_company_status takes a label, refuses an unknown status, and shows status and type', async () => {
  const { req, run } = setup({
    'PATCH /rest/companies/c1': () => ({ data: { updateCompany: { id: 'c1', name: 'Globex', relationshipStatus: 'FORMER_CUSTOMER', contactType: 'KEY_ACCOUNT' } } }),
  });
  const r = await run('crm_set_company_status', { id: 'c1', status: 'Former customer' });
  assert.deepEqual(last(req, 'PATCH /rest/companies/c1').body, { relationshipStatus: 'FORMER_CUSTOMER' });
  assert.deepEqual([r.status, r.type], ['Former customer', 'Key account']);
  await assert.rejects(run('crm_set_company_status', { id: 'c1', status: 'VIP' }), /Unknown status/);
});

const TZ_ENV = { ...ENV, TIME_ZONE: 'America/New_York' };

test('campaign steps: a set date in the workspace time zone, or a wait held to hours and weekdays', async () => {
  const { req, run } = setup({
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template' } }),
    'GET /api/emails/6': () => ({ email: { id: 6, name: 'Follow-up', emailType: 'template' } }),
    'POST /api/campaigns/new': ({ body }) => ({ campaign: { id: 4, name: body.name, isPublished: false } }),
  }, ALL, TZ_ENV);
  const r = await run('marketing_create_campaign', { name: 'Spring', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [
    { email_id: 5, send_on: '2027-01-15 09:00' },
    { email_id: 6, wait_days: 2, between: '9:00-09:30', days: ['weekdays'] },
    { email_id: 6, send_on: '2027-07-15 09:00' },
    { email_id: 5, days: ['sat', 'sun'] },
  ] });
  const ev = last(req, 'POST /api/campaigns/new').body.events;
  assert.deepEqual([ev[0].triggerMode, ev[0].triggerDate, ev[2].triggerDate], ['date', '2027-01-15 14:00', '2027-07-15 13:00']);
  assert.deepEqual([ev[1].triggerMode, ev[1].triggerInterval, ev[1].triggerRestrictedStartHour, ev[1].triggerRestrictedStopHour, ev[1].triggerRestrictedDaysOfWeek],
    ['interval', 2, '09:00', '09:30', [1, 2, 3, 4, 5]]);
  assert.deepEqual([ev[3].triggerMode, ev[3].triggerInterval, ev[3].triggerRestrictedDaysOfWeek], ['interval', 0, [0, 6]]);
  assert.deepEqual(r.steps.map((s) => [s.wait, s.between, s.days]), [
    ['on 2027-01-15 09:00 America/New_York', undefined, undefined],
    ['2 days', '09:00-09:30', 'mon, tue, wed, thu, fri'],
    ['on 2027-07-15 09:00 America/New_York', undefined, undefined],
    ['none', undefined, 'sat, sun'],
  ]);
  assert.match(r.times_note, /America\/New_York, or in a contact's own time zone/);

  const bad = (step, re) => assert.rejects(run('marketing_create_campaign', { name: 'X', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [step] }), re);
  await bad({ email_id: 5, send_on: '2020-01-01 09:00' }, /Step 1: send_on 2020-01-01 09:00 \(America\/New_York\) has already passed/);
  await bad({ email_id: 5, send_on: '2027-02-30 09:00' }, /real date and time/);
  await bad({ email_id: 5, send_on: '2027-03-14 02:30' }, /real date and time/);
  await bad({ email_id: 5, send_on: '2027-01-15 09:00', time_zone: 'Mars/Olympus' }, /isn't a time zone name/);
  await bad({ email_id: 5, send_on: '2027-01-15 09:00', wait_days: 2 }, /either a date/);
  await bad({ email_id: 5, between: '10:00-09:00' }, /the first earlier/);
  await bad({ email_id: 5, between: '09:00-09:30', time_zone: 'Europe/London' }, /time_zone goes with send_on/);
  await bad({ email_id: 5, days: ['any', 'mon'] }, /on its own/);
  assert.equal(req.calls.filter((c) => c.key === 'POST /api/campaigns/new').length, 1);

  const { req: r2, run: run2 } = setup({
    'GET /api/segments/2': () => ({ list: { id: 2, name: 'Spring list' } }),
    'GET /api/emails/5': () => ({ email: { id: 5, name: 'Intro', emailType: 'template' } }),
    'POST /api/campaigns/new': ({ body }) => ({ campaign: { id: 4, name: body.name, isPublished: false } }),
  });
  await run2('marketing_create_campaign', { name: 'Y', daily_limit: false, category: 'Partner outreach', segment_id: 2, steps: [{ email_id: 5, send_on: '2027-01-15 09:00', time_zone: 'Europe/London' }] });
  assert.equal(last(r2, 'POST /api/campaigns/new').body.events[0].triggerDate, '2027-01-15 09:00');
});

test('follow-up and task steps take hours and days; a not-clicked path takes no date', async () => {
  const camp = () => ({ campaign: {
    id: 1, name: 'Spring', isPublished: false,
    events: [{ id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null }],
    canvasSettings: { nodes: [{ id: 'lists', positionX: 650, positionY: 50 }, { id: '1', positionX: 650, positionY: 200 }],
      connections: [{ sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } }] },
  } });
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'GET /api/campaigns/1': camp,
    'GET /api/emails/6': () => ({ email: { id: 6, name: 'Follow-up', emailType: 'template' } }),
    'PATCH /api/campaigns/1/edit': () => ({ campaign: { id: 1, isPublished: false } }),
  }, ALL, TZ_ENV);
  const r = await run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 5, when: 'not_clicked', email_id: 6, wait_days: 3, between: '08:00-10:00', days: ['mon', 'wed'] });
  const body = last(req, 'PATCH /api/campaigns/1/edit').body;
  const [hold, f] = body.events.slice(-2);
  assert.deepEqual([hold.type, hold.name, hold.decisionPath, hold.properties, hold.triggerMode, hold.triggerInterval, hold.triggerRestrictedDaysOfWeek],
    ['lead.changetags', 'Wait for a click', 'no', { add_tags: [], remove_tags: [] }, 'interval', 3, []]);
  assert.deepEqual([f.type, f.decisionPath, f.triggerMode, f.triggerInterval, f.triggerRestrictedStartHour, f.triggerRestrictedDaysOfWeek], ['email.send', undefined, 'interval', 0, '08:00', [1, 3]]);
  assert.deepEqual(body.canvasSettings.connections.slice(-3).map((c) => [c.sourceId, c.targetId, c.anchors.source]),
    [['1', 'new1', 'bottom'], ['new1', hold.id, 'no'], [hold.id, f.id, 'bottom']]);
  assert.deepEqual([r.follow_up.wait, r.follow_up.between, r.follow_up.days], ['3 days', '08:00-10:00', 'mon, wed']);
  assert.match(r.follow_up.held, /Wait for a click/);
  await assert.rejects(run('marketing_add_campaign_followup', { campaign_id: 1, after_email_id: 5, when: 'not_clicked', email_id: 6, wait_days: 3, send_on: '2027-01-15 09:00' }), /not-clicked path/);
  const t = await run('marketing_add_campaign_task', { campaign_id: 1, after_email_id: 5, title: 'Call 1', send_on: '2027-01-15 09:00' });
  const task = last(req, 'PATCH /api/campaigns/1/edit').body.events.at(-1);
  assert.deepEqual([task.type, task.triggerMode, task.triggerDate], ['campaign.sendwebhook', 'date', '2027-01-15 14:00']);
  assert.equal(t.task_step.wait, 'on 2027-01-15 09:00 America/New_York');
});

test('marketing_update_campaign_step changes timing and keeps hours set in Email marketing', async () => {
  const camp = () => {
    const c = STEPS_CAMP();
    Object.assign(c.campaign.events[1], { triggerRestrictedStartHour: '2026-11-27T08:00:00+00:00', triggerRestrictedStopHour: '2026-11-27T11:30:00+00:00', triggerRestrictedDaysOfWeek: [1, 2] });
    c.campaign.events[0] = { ...c.campaign.events[0], triggerMode: 'date', triggerDate: '2027-01-15T14:00:00+00:00' };
    return c;
  };
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'GET /api/campaigns/3': camp,
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Better intro', emailType: 'template' } }),
    'PATCH /api/campaigns/3/edit': ({ body }) => ({ campaign: { ...camp().campaign, events: body.events.map((e) => ({ ...e, id: Number(e.id) })) } }),
  }, ALL, TZ_ENV);
  const view = await run('marketing_get_campaign', { campaign_id: 3 });
  assert.deepEqual([view.steps[0].wait, view.steps[1].between, view.steps[1].days], ['on 2027-01-15 09:00 America/New_York', '08:00-11:30', 'mon, tue']);
  assert.match(view.times_note, /America\/New_York/);

  await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1, email_id: 7 });
  let ev = last(req, 'PATCH /api/campaigns/3/edit').body.events;
  assert.deepEqual([ev[0].triggerMode, ev[0].triggerDate], ['date', '2027-01-15T14:00:00+00:00']);
  assert.deepEqual([ev[1].triggerRestrictedStartHour, ev[1].triggerRestrictedStopHour, ev[1].triggerRestrictedDaysOfWeek], ['08:00', '11:30', [1, 2]]);

  let r = await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, wait_days: 5 });
  ev = last(req, 'PATCH /api/campaigns/3/edit').body.events;
  assert.deepEqual([ev[1].triggerInterval, ev[1].triggerRestrictedStartHour, ev[1].triggerRestrictedDaysOfWeek], [5, '08:00', [1, 2]]);
  assert.deepEqual([r.step.wait, r.step.between], ['5 days', '08:00-11:30']);

  await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, between: 'none', days: ['any'] });
  ev = last(req, 'PATCH /api/campaigns/3/edit').body.events;
  assert.deepEqual([ev[1].triggerMode, ev[1].triggerInterval, ev[1].triggerRestrictedStartHour, ev[1].triggerRestrictedDaysOfWeek], ['interval', 2, null, []]);

  r = await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 2, send_on: '2027-02-01 13:15' });
  ev = last(req, 'PATCH /api/campaigns/3/edit').body.events;
  assert.deepEqual([ev[1].triggerMode, ev[1].triggerDate, ev[1].triggerRestrictedStartHour, ev[1].triggerRestrictedDaysOfWeek], ['date', '2027-02-01 18:15', null, []]);
  assert.equal(r.step.wait, 'on 2027-02-01 13:15 America/New_York');

  await run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1, wait_days: 0 });
  ev = last(req, 'PATCH /api/campaigns/3/edit').body.events;
  assert.deepEqual([ev[0].triggerMode, ev[0].triggerDate], ['immediate', null]);

  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 1, between: '09:00-10:00' }), /runs on a set date/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 4, send_on: '2027-01-15 09:00' }), /not-clicked path/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 3, step_id: 3, days: ['mon'] }), /click check has no wait/);
});

test('segment emails: saved unpublished for their segments, with a send time in the workspace time zone', async () => {
  const { req, run } = setup({
    ...SENT_AS,
    'GET /api/segments/3': () => ({ list: { id: 3, name: 'Newsletter' } }),
    'POST /api/emails/new': ({ body }) => ({ email: { id: 7, ...body, lists: (body.lists || []).map((id) => ({ id, name: 'Newsletter' })),
      publishUp: body.publishUp ? `${body.publishUp.replace(' ', 'T')}:00+00:00` : null } }),
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'News', emailType: 'list', isPublished: false, lists: [{ id: 3, name: 'Newsletter' }] } }),
    'GET /api/emails/8': () => ({ email: { id: 8, name: 'Intro', emailType: 'template', isPublished: false } }),
    'PATCH /api/emails/7/edit': ({ body }) => ({ email: { id: 7, name: 'News', emailType: 'list', isPublished: false, ...body } }),
  }, ALL, TZ_ENV);
  const r = await run('marketing_create_email', { category: 'Newsletters', name: 'News', subject: 'December', body: 'Hi', segment_ids: [3], send_at: '2027-01-15 09:00' });
  const sent = last(req, 'POST /api/emails/new').body;
  assert.deepEqual([sent.emailType, sent.isPublished, sent.lists, sent.publishUp], ['list', false, [3], '2027-01-15 14:00']);
  assert.deepEqual([r.type, r.segments, r.send_at, r.published], ['segment', ['Newsletter'], '2027-01-15 09:00 America/New_York', false]);
  assert.match(r.segment_note, /people added to them later/);

  await run('marketing_create_email', { category: 'Newsletters', name: 'Now', subject: 'S', body: 'Hi', segment_ids: [3] });
  assert.equal(last(req, 'POST /api/emails/new').body.publishUp, undefined);
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'T', subject: 'S', body: 'Hi', send_at: '2027-01-15 09:00' }), /for segment emails/);
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'T', subject: 'S', body: 'Hi', segment_ids: [4] }), /No segment with id 4/);
  await assert.rejects(run('marketing_create_email', { category: 'Newsletters', name: 'T', subject: 'S', body: 'Hi', segment_ids: [3], send_at: '2026-01-01 09:00' }), /already passed/);

  await run('marketing_update_email', { email_id: 7, send_at: '2027-03-01 08:30', time_zone: 'Europe/London' });
  assert.equal(last(req, 'PATCH /api/emails/7/edit').body.publishUp, '2027-03-01 08:30');
  await run('marketing_update_email', { email_id: 7, send_at: 'none' });
  assert.equal(last(req, 'PATCH /api/emails/7/edit').body.publishUp, null);
  await assert.rejects(run('marketing_update_email', { email_id: 8, send_at: '2027-03-01 08:30' }), /template email for campaigns/);
});

// Events as Mautic returns them after an edit: each with its parent and path from the canvas.
const withParents = (body) => body.events.map((e) => {
  const c = body.canvasSettings.connections.find((x) => String(x.targetId) === String(e.id));
  const parent = c && c.sourceId !== 'lists' ? { id: Number(c.sourceId) || c.sourceId } : null;
  const path = c && (c.anchors.source === 'yes' || c.anchors.source === 'no') ? c.anchors.source : null;
  return { ...e, id: Number(e.id) || e.id, parent, decisionPath: path };
});

// Campaign 5: Intro -> click check -> not clicked: Nudge after 4 days -> click check -> not clicked: Last.
const HOLD_CAMP = (held = false) => {
  const ev = [
    { id: 1, name: 'Send Intro', type: 'email.send', eventType: 'action', order: 1, properties: { email: 5 }, triggerMode: 'immediate', triggerInterval: 0, triggerIntervalUnit: 'd', parent: null },
    { id: 2, name: 'Clicked Intro', type: 'email.click', eventType: 'decision', order: 2, properties: {}, parent: { id: 1 } },
    { id: 3, name: 'Send Nudge', type: 'email.send', eventType: 'action', order: 3, properties: { email: 6 }, triggerMode: 'interval', triggerInterval: 4, triggerIntervalUnit: 'd', parent: { id: 2 }, decisionPath: 'no' },
    { id: 4, name: 'Clicked Nudge', type: 'email.click', eventType: 'decision', order: 4, properties: {}, parent: { id: 3 } },
    { id: 5, name: 'Send Last', type: 'email.send', eventType: 'action', order: 5, properties: { email: 7 }, triggerMode: 'interval', triggerInterval: 7, triggerIntervalUnit: 'd', parent: { id: 4 }, decisionPath: 'no' },
  ];
  const nodes = [{ id: 'lists', positionX: 650, positionY: 50 }, ...ev.map((e, i) => ({ id: String(e.id), positionX: 650, positionY: 200 + i * 150 }))];
  const connections = [
    { sourceId: 'lists', targetId: '1', anchors: { source: 'leadsource', target: 'top' } },
    { sourceId: '1', targetId: '2', anchors: { source: 'bottom', target: 'top' } },
    { sourceId: '2', targetId: '3', anchors: { source: 'no', target: 'top' } },
    { sourceId: '3', targetId: '4', anchors: { source: 'bottom', target: 'top' } },
    { sourceId: '4', targetId: '5', anchors: { source: 'no', target: 'top' } },
  ];
  if (held) {
    ev.push({ id: 6, name: 'Wait for a click', type: 'lead.changetags', eventType: 'action', order: 6, properties: { add_tags: [], remove_tags: [] }, triggerMode: 'interval', triggerInterval: 4, triggerIntervalUnit: 'd', parent: { id: 2 }, decisionPath: 'no' });
    Object.assign(ev[2], { parent: { id: 6 }, decisionPath: null, triggerInterval: 0, triggerRestrictedStartHour: '2026-11-27T10:00:00+00:00', triggerRestrictedStopHour: '2026-11-27T14:00:00+00:00', triggerRestrictedDaysOfWeek: [1, 2, 3, 4, 5] });
    nodes.push({ id: '6', positionX: 650, positionY: 500 });
    connections.splice(2, 1, { sourceId: '2', targetId: '6', anchors: { source: 'no', target: 'top' } }, { sourceId: '6', targetId: '3', anchors: { source: 'bottom', target: 'top' } });
  }
  return { campaign: { id: 5, name: 'Nudges', isPublished: false, description: '', allowRestart: false, publishUp: null, publishDown: null, category: null, lists: [{ id: 2 }], forms: [], events: ev, canvasSettings: { nodes, connections } } };
};

test('hours on a not-clicked step: a hold step takes the wait, and the step keeps the hours', async () => {
  const { req, run } = setup({
    'GET /api/campaigns/5': () => HOLD_CAMP(),
    'PATCH /api/campaigns/5/edit': ({ body }) => ({ campaign: { ...HOLD_CAMP().campaign, events: withParents(body), canvasSettings: body.canvasSettings } }),
  }, ALL, TZ_ENV);
  const r = await run('marketing_update_campaign_step', { campaign_id: 5, step_id: 3, between: '10:00-14:00', days: ['weekdays'] });
  const body = last(req, 'PATCH /api/campaigns/5/edit').body;
  const hold = body.events.find((e) => e.type === 'lead.changetags');
  const nudge = body.events.find((e) => e.id === '3');
  assert.deepEqual([hold.id, hold.decisionPath, hold.triggerInterval, hold.properties], ['new1', 'no', 4, { add_tags: [], remove_tags: [] }]);
  assert.deepEqual([nudge.decisionPath, nudge.triggerMode, nudge.triggerInterval, nudge.triggerRestrictedStartHour, nudge.triggerRestrictedStopHour, nudge.triggerRestrictedDaysOfWeek],
    [null, 'interval', 0, '10:00', '14:00', [1, 2, 3, 4, 5]]);
  const conns = body.canvasSettings.connections.map((c) => `${c.sourceId}-${c.anchors.source}->${c.targetId}`);
  assert.ok(conns.includes('2-no->new1') && conns.includes('new1-bottom->3') && !conns.includes('2-no->3'), conns.join(' '));
  const y = (id) => body.canvasSettings.nodes.find((n) => String(n.id) === id).positionY;
  assert.deepEqual([y('new1'), y('3'), y('4'), y('5'), y('2')], [500, 650, 800, 950, 350]);
  assert.match(r.held, /Wait for a click/);
  assert.match(r.times_note, /America\/New_York/);
  assert.equal(body.events.find((e) => e.id === '5').decisionPath, 'no');
});

test('a held step: shown as one step, its wait changed on the hold, removed together', async () => {
  const { req, run } = setup({
    'GET /api/campaigns/5': () => HOLD_CAMP(true),
    'PATCH /api/campaigns/5/edit': ({ body }) => ({ campaign: { ...HOLD_CAMP(true).campaign, events: withParents(body), canvasSettings: body.canvasSettings } }),
    'PUT /api/campaigns/5/edit': ({ body }) => ({ campaign: { ...HOLD_CAMP(true).campaign, events: body.events } }),
  }, ALL, TZ_ENV);
  const view = await run('marketing_get_campaign', { campaign_id: 5 });
  assert.deepEqual(view.steps.map((x) => [x.id, x.kind, x.after, x.path, x.wait, x.between, x.days, x.hold_step]), [
    [1, 'email', 'joining the campaign', undefined, 'none', undefined, undefined, undefined],
    [2, 'click check', 'step 1', undefined, undefined, undefined, undefined, undefined],
    [3, 'email', 'step 2', 'not clicked', '4 days', '10:00-14:00', 'mon, tue, wed, thu, fri', 6],
    [4, 'click check', 'step 3', undefined, undefined, undefined, undefined, undefined],
    [5, 'email', 'step 4', 'not clicked', '7 days', undefined, undefined, undefined],
  ]);

  await run('marketing_update_campaign_step', { campaign_id: 5, step_id: 3, wait_days: 6 });
  let ev = last(req, 'PATCH /api/campaigns/5/edit').body.events;
  assert.deepEqual([ev.find((e) => e.id === '6').triggerInterval, ev.find((e) => e.id === '3').triggerInterval, ev.find((e) => e.id === '3').triggerRestrictedStartHour], [6, 0, '10:00']);
  assert.equal(ev.filter((e) => e.type === 'lead.changetags').length, 1);

  await run('marketing_update_campaign_step', { campaign_id: 5, step_id: 3, between: 'none', days: ['any'] });
  ev = last(req, 'PATCH /api/campaigns/5/edit').body.events;
  assert.deepEqual([ev.find((e) => e.id === '6').triggerInterval, ev.find((e) => e.id === '3').triggerRestrictedStartHour, ev.find((e) => e.id === '3').triggerRestrictedDaysOfWeek], [4, null, []]);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 5, step_id: 3, wait_days: 0 }), /at least 1 day/);
  await assert.rejects(run('marketing_update_campaign_step', { campaign_id: 5, step_id: 6, wait_days: 2 }), /is the wait of step 3/);

  const rm = await run('marketing_remove_campaign_step', { campaign_id: 5, step_id: 5 });
  assert.deepEqual(rm.removed, ['step 5 (email: Last)']);
  const r2 = await run('marketing_remove_campaign_step', { campaign_id: 5, step_id: 3, with_following: true });
  const kept = last(req, 'PUT /api/campaigns/5/edit').body.events.map((e) => e.id);
  assert.deepEqual(kept, ['1', '2']);
  assert.deepEqual(r2.removed, ['step 3 (email: Nudge)', 'step 4 (click check: Clicked Nudge)', 'step 5 (email: Last)']);
});

test('email tools give the HTML and flag a postal address that {unsubscribe_text} would repeat', async () => {
  const withAddress = '<p>Hi</p><p>Acme<br />PO Box 12, Springfield, IL 62701<br />{unsubscribe_text}</p>';
  const plain = '<p>Hi</p><p>Acme<br />example.com</p><p>{unsubscribe_text}</p>';
  const { req, run } = setup({
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Intro', emailType: 'template', isPublished: false, customHtml: withAddress, fromName: 'Jane', fromAddress: 'jane@acme.example' } }),
    'GET /api/emails/8': () => ({ email: { id: 8, name: 'Next', emailType: 'template', isPublished: false, customHtml: plain, fromName: 'Jane', fromAddress: 'jane@acme.example' } }),
    'GET /api/campaigns': () => ({ campaigns: {} }),
    'GET /api/emails': () => ({ emails: {} }),
    'POST /api/emails/new': ({ body }) => ({ email: { id: 9, ...body } }),
    'PATCH /api/emails/7/edit': ({ body }) => ({ email: { id: 7, name: 'Intro', fromAddress: 'jane@acme.example', ...body } }),
  });
  const got = await run('marketing_get_email', { email_id: 7 });
  assert.equal(got.body_html, withAddress);
  assert.match(got.address_note, /PO Box 12, Springfield, IL 62701.*show twice/);
  assert.equal((await run('marketing_get_email', { email_id: 8 })).address_note, undefined);

  const made = await run('marketing_create_email', { category: 'Newsletters', name: 'A', subject: 'S', body: 'Hi\n\nAcme, 1 Main St, Springfield, IL 62701', from_address: 'jane@acme.example' });
  assert.match(made.address_note, /Springfield/);
  const own = await run('marketing_create_email', { category: 'Newsletters', name: 'B', subject: 'S', body_html: '<p>Hi</p><p>PO Box 12 · <a href="{unsubscribe_url}">Unsubscribe</a></p>', from_address: 'jane@acme.example' });
  assert.equal(own.address_note, undefined);

  const fixed = await run('marketing_update_email', { email_id: 7, body_html: got.body_html.replace('PO Box 12, Springfield, IL 62701<br />', '') });
  assert.equal(fixed.address_note, undefined);
  assert.equal(last(req, 'PATCH /api/emails/7/edit').body.customHtml, '<p>Hi</p><p>Acme<br />{unsubscribe_text}</p>');
  assert.match((await run('marketing_update_email', { email_id: 7, subject: 'New' })).address_note, /PO Box 12/);
});

test('the postal address check uses the footer text setup-mautic.sh saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footer-'));
  const env = { ...ENV, AUDIT_DIR: dir };
  const save = (text) => fs.writeFileSync(path.join(dir, 'mautic-footer.json'), JSON.stringify({ text, saved: '2026-01-01T00:00:00Z' }));
  const body = '<p>Hi</p><p>Acme<br />PO Box 12, Springfield, IL 62701<br />{unsubscribe_text}</p>';
  const { run } = setup({
    'GET /api/emails/7': () => ({ email: { id: 7, name: 'Intro', emailType: 'template', isPublished: false, customHtml: body } }),
    'GET /api/campaigns': () => ({ campaigns: {} }),
  }, ALL, env);
  assert.match((await run('marketing_get_email', { email_id: 7 })).address_note, /usually has/);
  save('Acme, PO Box 12, Springfield, IL 62701<br /><a href="|URL|">Unsubscribe</a>');
  const twice = (await run('marketing_get_email', { email_id: 7 })).address_note;
  assert.match(twice, /footer, which has it too \("Acme, PO Box 12, Springfield, IL 62701"\).*Take the line out/);
  assert.doesNotMatch(twice, /usually/);
  save('<a href="|URL|">Unsubscribe</a> to no longer receive emails from us.');
  assert.equal((await run('marketing_get_email', { email_id: 7 })).address_note, undefined);
  save('');
  assert.equal((await run('marketing_get_email', { email_id: 7 })).address_note, undefined);
});

// Tables (Teable): one space; the person's role in it decides what they can do.
const TB_ENV = ENV;
const NO_TABLES = { ...ENV, TABLES_API_KEY: '' };
const collab = (email, role) => ({ type: 'user', resourceType: 'space', userId: 'u-' + email, email, role });
function tablesRoutes(role, extra = {}) {
  return {
    'GET /api/space/spc1/collaborators': () => ({ collaborators: role ? [collab('other@acme.example', 'owner'), collab('Jane@acme.example', role)] : [collab('other@acme.example', 'owner')], total: 2 }),
    'GET /api/space/spc1/base': () => [{ id: 'bse1', name: 'Ops' }],
    'GET /api/base/bse1': () => ({ id: 'bse1', name: 'Ops', spaceId: 'spc1' }),
    'GET /api/base/bseX': () => ({ id: 'bseX', name: 'Elsewhere', spaceId: 'spcOther' }),
    'GET /api/base/bse1/table': () => [{ id: 'tbl1', name: 'Tasks' }],
    'GET /api/table/tbl1/field': () => [
      { id: 'f1', name: 'Task', type: 'singleLineText', isPrimary: true },
      { id: 'f2', name: 'Status', type: 'singleSelect', options: { choices: [{ name: 'To do' }, { name: 'Done' }] } },
    ],
    'GET /api/table/tbl1/record': () => ({ records: [{ id: 'rec1', fields: { Task: 'Call venue', Status: 'To do' } }] }),
    'POST /api/table/tbl1/record': ({ body }) => ({ records: [{ id: 'rec9', fields: body.records[0].fields }] }),
    'PATCH /api/table/tbl1/record/rec1': ({ body }) => ({ id: 'rec1', fields: { Task: 'Call venue', ...body.record.fields } }),
    ...extra,
  };
}
const TB_GROUPS = ['app-assistant', 'app-tables'];

test('tables: tools show only with Tables in People and a token', () => {
  assert.ok(setup(tablesRoutes('creator'), TB_GROUPS, TB_ENV).tools.includes('tables_add_record'));
  assert.ok(!setup(tablesRoutes('creator'), ['app-assistant'], TB_ENV).tools.some((t) => t.startsWith('tables_')));
  assert.ok(!setup(tablesRoutes('creator'), TB_GROUPS, NO_TABLES).tools.some((t) => t.startsWith('tables_')));
});

test('tables_list: bases and tables in the space, with links and the person\'s role', async () => {
  const { req, run } = setup(tablesRoutes('viewer'), TB_GROUPS, TB_ENV);
  const r = await run('tables_list');
  assert.equal(r.your_role, 'viewer');
  assert.deepEqual(r.bases, [{ id: 'bse1', name: 'Ops', tables: [{ id: 'tbl1', name: 'Tasks', url: 'https://tables.acme.test/base/bse1/table/tbl1' }] }]);
  const c = last(req, 'GET /api/space/spc1/base');
  assert.equal(c.headers.Authorization, 'Bearer tk');
  assert.equal(c.host, 'tables.acme.test');
});

test('tables: someone not in the space gets nothing', async () => {
  const { req, run } = setup(tablesRoutes(null), TB_GROUPS, TB_ENV);
  await assert.rejects(run('tables_list'), /aren't in Tables yet/);
  assert.ok(!req.calls.some((c) => c.key === 'GET /api/space/spc1/base'));
});

test('tables_describe and tables_find_records: fields, choices, text search', async () => {
  const { req, run } = setup(tablesRoutes('commenter'), TB_GROUPS, TB_ENV);
  const d = await run('tables_describe', { base_id: 'bse1', table_id: 'tbl1' });
  assert.deepEqual(d.fields.map((f) => [f.name, f.type, f.choices]), [['Task', 'singleLineText', undefined], ['Status', 'singleSelect', ['To do', 'Done']]]);
  const f = await run('tables_find_records', { base_id: 'bse1', table_id: 'tbl1', query: 'venue', limit: 5 });
  assert.deepEqual(f.records, [{ id: 'rec1', fields: { Task: 'Call venue', Status: 'To do' }, url: 'https://tables.acme.test/base/bse1/table/tbl1?recordId=rec1' }]);
  const q = new URL(last(req, 'GET /api/table/tbl1/record').url).searchParams;
  assert.deepEqual(q.getAll('search[]'), ['venue', '', 'true']);
  assert.equal(q.get('take'), '5');
  assert.equal(q.get('fieldKeyType'), 'name');
});

test('tables: a base outside the workspace\'s space is refused', async () => {
  const { req, run } = setup(tablesRoutes('owner'), TB_GROUPS, TB_ENV);
  await assert.rejects(run('tables_find_records', { base_id: 'bseX', table_id: 'tbl1' }), /isn't in this workspace's Tables/);
  await assert.rejects(run('tables_find_records', { base_id: 'bse1', table_id: 'tblNope' }), /isn't in that base/);
  assert.ok(!req.calls.some((c) => c.key.startsWith('GET /api/table/')));
});

test('tables_add_record and tables_update_record: by field name, typecast; editors and up only', async () => {
  const { req, run } = setup(tablesRoutes('editor'), TB_GROUPS, TB_ENV);
  const a = await run('tables_add_record', { base_id: 'bse1', table_id: 'tbl1', fields: { Task: 'Book room', Status: 'To do' } });
  assert.equal(a.added.id, 'rec9');
  assert.deepEqual(last(req, 'POST /api/table/tbl1/record').body, { fieldKeyType: 'name', typecast: true, records: [{ fields: { Task: 'Book room', Status: 'To do' } }] });
  const u = await run('tables_update_record', { base_id: 'bse1', table_id: 'tbl1', record_id: 'rec1', fields: { Status: 'Done' } });
  assert.deepEqual(u.updated.fields, { Task: 'Call venue', Status: 'Done' });
  assert.deepEqual(last(req, 'PATCH /api/table/tbl1/record/rec1').body, { fieldKeyType: 'name', typecast: true, record: { fields: { Status: 'Done' } } });

  for (const role of ['viewer', 'commenter']) {
    const v = setup(tablesRoutes(role), TB_GROUPS, TB_ENV);
    await assert.rejects(v.run('tables_add_record', { base_id: 'bse1', table_id: 'tbl1', fields: { Task: 'x' } }), new RegExp(`${role} in Tables`));
    assert.ok(!v.req.calls.some((c) => c.key === 'POST /api/table/tbl1/record'));
  }
  await assert.rejects(run('tables_add_record', { base_id: 'bse1', table_id: 'tbl1', fields: {} }), /at least one field/);
});

// Tables structure: owners and creators only; nothing is deleted.
const BUILD = {
  'POST /api/base/bse1/table/': ({ body }) => ({ id: 'tbl2', name: body.name, fields: body.fields.map((f, i) => ({ id: 'fn' + i, ...f })) }),
  'PUT /api/base/bse1/table/tbl2/description': () => ({}),
  'POST /api/table/tbl1/field': ({ body }) => ({ id: 'f9', ...body }),
  'PATCH /api/table/tbl1/field/f1': () => ({}),
  'PUT /api/table/tbl1/field/f2/convert': ({ body }) => ({ id: 'f2', name: 'Status', ...body }),
};

test('tables_create_table: fields in Teable\'s shape, description set after; creators and owners only', async () => {
  const { req, run } = setup(tablesRoutes('creator', BUILD), TB_GROUPS, TB_ENV);
  const r = await run('tables_create_table', {
    base_id: 'bse1', name: 'Equipment loans', description: 'Who has what',
    fields: [{ name: 'Item', type: 'singleLineText' }, { name: 'Status', type: 'singleSelect', choices: ['Out', 'Back', 'Out'] }, { name: 'Notes', type: 'longText', description: 'AI: one line' }],
  });
  assert.equal(r.table.id, 'tbl2');
  assert.equal(r.table.url, 'https://tables.acme.test/base/bse1/table/tbl2');
  assert.deepEqual(last(req, 'POST /api/base/bse1/table/').body, { name: 'Equipment loans', fields: [
    { name: 'Item', type: 'singleLineText' },
    { name: 'Status', type: 'singleSelect', options: { choices: [{ name: 'Out' }, { name: 'Back' }] } },
    { name: 'Notes', type: 'longText', description: 'AI: one line' },
  ] });
  assert.deepEqual(last(req, 'PUT /api/base/bse1/table/tbl2/description').body, { description: 'Who has what' });

  const editor = setup(tablesRoutes('editor', BUILD), TB_GROUPS, TB_ENV);
  await assert.rejects(editor.run('tables_create_table', { base_id: 'bse1', name: 'X', fields: [{ name: 'A', type: 'singleLineText' }] }), /Only owners and creators/);
  assert.ok(!editor.req.calls.some((c) => c.key.startsWith('POST')));
  await assert.rejects(run('tables_create_table', { base_id: 'bse1', name: 'X', fields: [{ name: 'A', type: 'formula' }] }), /type must be one of/);
  await assert.rejects(run('tables_create_table', { base_id: 'bse1', name: 'X', fields: [{ name: 'A', type: 'singleSelect' }] }), /needs at least one choice/);
  await assert.rejects(run('tables_create_table', { base_id: 'bse1', name: 'X', fields: [{ name: 'A', type: 'number' }, { name: 'a', type: 'date' }] }), /same name/);
  await assert.rejects(run('tables_create_table', { base_id: 'bseX', name: 'X', fields: [{ name: 'A', type: 'number' }] }), /isn't in this workspace's Tables/);
});

test('tables_add_field: one field; a name already in the table is refused', async () => {
  const { req, run } = setup(tablesRoutes('owner', BUILD), TB_GROUPS, TB_ENV);
  const r = await run('tables_add_field', { base_id: 'bse1', table_id: 'tbl1', name: 'Due', type: 'date', description: 'When it comes back' });
  assert.deepEqual(r.added, { id: 'f9', name: 'Due', type: 'date', description: 'When it comes back', choices: undefined });
  assert.deepEqual(last(req, 'POST /api/table/tbl1/field').body, { name: 'Due', type: 'date', description: 'When it comes back' });
  await assert.rejects(run('tables_add_field', { base_id: 'bse1', table_id: 'tbl1', name: 'task', type: 'longText' }), /already has a field called "task"/);
});

test('tables_update_field: rename or describe by name; type and values untouched', async () => {
  const { req, run } = setup(tablesRoutes('creator', BUILD), TB_GROUPS, TB_ENV);
  const r = await run('tables_update_field', { base_id: 'bse1', table_id: 'tbl1', field: 'task', new_name: 'To do', description: 'AI: a short title for {Notes}' });
  assert.equal(r.updated.name, 'To do');
  assert.deepEqual(last(req, 'PATCH /api/table/tbl1/field/f1').body, { name: 'To do', description: 'AI: a short title for {Notes}' });
  await assert.rejects(run('tables_update_field', { base_id: 'bse1', table_id: 'tbl1', field: 'Task' }), /new name, a new description/);
  await assert.rejects(run('tables_update_field', { base_id: 'bse1', table_id: 'tbl1', field: 'Nope', new_name: 'x' }), /No field "Nope"/);
});

test('tables_add_choices: keeps the existing options, adds only new ones', async () => {
  const { req, run } = setup(tablesRoutes('owner', BUILD), TB_GROUPS, TB_ENV);
  const r = await run('tables_add_choices', { base_id: 'bse1', table_id: 'tbl1', field: 'Status', choices: ['Blocked', 'done', 'Blocked'] });
  assert.deepEqual(r.added, ['Blocked']);
  assert.deepEqual(last(req, 'PUT /api/table/tbl1/field/f2/convert').body, { type: 'singleSelect', options: { choices: [{ name: 'To do' }, { name: 'Done' }, { name: 'Blocked' }] } });
  const same = await run('tables_add_choices', { base_id: 'bse1', table_id: 'tbl1', field: 'Status', choices: ['to do'] });
  assert.deepEqual(same.added, []);
  await assert.rejects(run('tables_add_choices', { base_id: 'bse1', table_id: 'tbl1', field: 'Task', choices: ['x'] }), /isn't a select field/);
});

test('tables tools never delete', () => {
  const src = fs.readFileSync(new URL('../tools/tables.mjs', import.meta.url), 'utf8');
  assert.ok(!/'DELETE'/.test(src));
});

test('crm_list_tasks: my open tasks by default, soonest first, with what each is on', async () => {
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'GET /rest/tasks': () => ({ data: { tasks: [
      { id: 't1', title: 'Call Ann', status: 'TODO', dueAt: '2026-12-01T17:00:00.000Z', assigneeId: 'm1' },
      { id: 't2', title: 'Send deck', status: 'IN_PROGRESS', dueAt: null, assigneeId: 'm1' },
    ] } }),
    'GET /rest/taskTargets': () => ({ data: { taskTargets: [
      { taskId: 't1', targetPersonId: 'p1', targetPerson: { id: 'p1', name: { firstName: 'Ann', lastName: 'Lee' } } },
      { taskId: 't2', targetCompanyId: 'c1', targetCompany: { id: 'c1', name: 'Globex' } },
    ] } }),
  });
  const r = await run('crm_list_tasks', {});
  const q = last(req, 'GET /rest/tasks').query;
  assert.equal(q.filter, 'and(assigneeId[eq]:"m1",status[in]:["TODO","IN_PROGRESS"])');
  assert.equal(q.order_by, 'dueAt[AscNullsLast]');
  assert.equal(last(req, 'GET /rest/taskTargets').query.filter, 'taskId[in]:["t1","t2"]');
  assert.equal(r.whose, 'Jane Doe');
  assert.deepEqual(r.tasks[0], { id: 't1', title: 'Call Ann', status: 'to do', due: '2026-12-01', assigned_to: 'Jane Doe', on: { type: 'person', id: 'p1', name: 'Ann Lee', url: 'https://crm.acme.test/object/person/p1' } });
  assert.deepEqual([r.tasks[1].status, r.tasks[1].due, r.tasks[1].on.name], ['in progress', undefined, 'Globex']);
  await run('crm_list_tasks', { whose: 'everyone', due_by: '2026-12-05', include_done: true });
  assert.equal(last(req, 'GET /rest/tasks').query.filter, 'dueAt[lte]:"2026-12-05T23:59:59.999Z"');
  await run('crm_list_tasks', { whose: 'nobody' });
  assert.equal(last(req, 'GET /rest/tasks').query.filter, 'and(assigneeId[is]:NULL,status[in]:["TODO","IN_PROGRESS"])');
  await run('crm_list_tasks', { whose: 'Sam Lee' });
  assert.match(last(req, 'GET /rest/tasks').query.filter, /assigneeId\[eq\]:"m2"/);
  await assert.rejects(run('crm_list_tasks', { due_by: 'Friday' }), /YYYY-MM-DD/);
});

test('crm_update_task: mark done, move the due date, hand it on; nothing to change is refused', async () => {
  const { req, run } = setup({
    'GET /rest/workspaceMembers': MEMBERS,
    'PATCH /rest/tasks/t1': ({ body }) => ({ data: { updateTask: { id: 't1', title: 'Call Ann', status: body.status || 'TODO', dueAt: body.dueAt === undefined ? '2026-12-01T17:00:00.000Z' : body.dueAt, assigneeId: body.assigneeId === undefined ? 'm1' : body.assigneeId } } }),
    'PATCH /rest/tasks/gone': () => ({ status: 404, body: { error: 'not found' } }),
    'GET /rest/taskTargets': () => ({ data: { taskTargets: [] } }),
  });
  let r = await run('crm_update_task', { task_id: 't1', status: 'done' });
  assert.deepEqual(last(req, 'PATCH /rest/tasks/t1').body, { status: 'DONE' });
  assert.deepEqual([r.updated, r.status], [true, 'done']);
  r = await run('crm_update_task', { task_id: 't1', assignee: 'me' });
  assert.deepEqual(last(req, 'PATCH /rest/tasks/t1').body, { assigneeId: 'm1' });
  assert.equal(r.assigned_to, 'Jane Doe');
  r = await run('crm_update_task', { task_id: 't1', due: '2026-12-08', assignee: 'sam lee' });
  assert.deepEqual(last(req, 'PATCH /rest/tasks/t1').body, { dueAt: '2026-12-08T17:00:00.000Z', assigneeId: 'm2' });
  assert.equal(r.assigned_to, 'Sam Lee');
  r = await run('crm_update_task', { task_id: 't1', due: 'none', assignee: 'nobody' });
  assert.deepEqual(last(req, 'PATCH /rest/tasks/t1').body, { dueAt: null, assigneeId: null });
  assert.equal(r.assigned_to, 'nobody');
  await assert.rejects(run('crm_update_task', { task_id: 't1' }), /Say what to change/);
  await assert.rejects(run('crm_update_task', { task_id: 't1', due: 'soon' }), /YYYY-MM-DD/);
  await assert.rejects(run('crm_update_task', { task_id: 'gone', status: 'done' }), /No task with that id/);
});

const EMAIL7 = { 'GET /api/emails/7': () => ({ email: { id: 7, name: 'Welcome', subject: 'Hello', sentCount: 200, readCount: 50 } }) };
const whereOf = (q) => Object.fromEntries(Object.keys(q).filter((k) => /^where\[\d+\]\[col\]$/.test(k)).map((k) => [q[k], q[k.replace('[col]', '[val]')]]));

test('marketing_email_stats: sent, opened, clicks per link, failed, unsubscribed and bounced', async () => {
  const { run } = setup({
    ...EMAIL7,
    'GET /api/stats/email_stats': ({ query }) => ({ total: whereOf(query).is_failed === '1' ? 3 : 200, stats: [] }),
    'GET /api/stats/lead_donotcontact': ({ query }) => ({ total: whereOf(query).reason === '1' ? 4 : 2, stats: [] }),
    'GET /api/stats/channel_url_trackables': ({ query }) => {
      assert.deepEqual(whereOf(query), { channel: 'email', channel_id: '7' });
      return { total: 2, stats: [{ redirect_id: 11, hits: 30, unique_hits: 20 }, { redirect_id: 12, hits: 5, unique_hits: 5 }] };
    },
    'GET /api/stats/page_redirects': ({ query }) => ({ total: 1, stats: [{ id: whereOf(query).id, url: `https://acme.example/${whereOf(query).id}` }] }),
  });
  const r = await run('marketing_email_stats', { email_id: 7 });
  assert.deepEqual(
    [r.sent, r.opened, r.open_rate, r.clicks, r.failed, r.unsubscribed, r.unsubscribe_rate, r.bounced, r.bounce_rate],
    [200, 50, '25%', 35, 3, 4, '2%', 2, '1%'],
  );
  assert.deepEqual(r.links, [{ url: 'https://acme.example/11', clicks: 30, people_clicked: 20 }, { url: 'https://acme.example/12', clicks: 5, people_clicked: 5 }]);
});

test('marketing_campaign_stats: contacts entered, still in, taken out, and each email\'s results', async () => {
  const { run } = setup({
    ...EMAIL7,
    'GET /api/campaigns/3': () => ({ campaign: { id: 3, name: 'Onboarding', isPublished: true, events: { 1: { id: 1, type: 'email.send', properties: { email: 7 } }, 2: { id: 2, type: 'lead.changetags', properties: {} } } } }),
    'GET /api/stats/campaign_leads': ({ query }) => ({ total: whereOf(query).manually_removed === '1' ? 10 : 120, stats: [] }),
    'GET /api/stats/*': () => ({ total: 0, stats: [] }),
  });
  const r = await run('marketing_campaign_stats', { campaign_id: 3 });
  assert.deepEqual([r.name, r.active, r.contacts_entered, r.still_in, r.taken_out], ['Onboarding', true, 120, 110, 10]);
  assert.deepEqual(r.emails.map((e) => [e.email_id, e.sent, e.opened]), [[7, 200, 50]]);
});

test('marketing_email_activity: per-contact sends, opens and clicks for an email or a contact', async () => {
  const SENDS = [
    { email_id: 7, lead_id: 5, email_address: 'ann@acme.example', date_sent: '2026-12-01 17:00:00', is_read: 1, is_failed: 0, date_read: '2026-12-01 18:30:00', last_opened: '2026-12-02 09:05:00', open_count: 3 },
    { email_id: 7, lead_id: 6, email_address: 'bo@acme.example', date_sent: '2026-12-01 17:00:00', is_read: 0, is_failed: 0, date_read: null, last_opened: null, open_count: 0 },
  ];
  const HITS = [
    { email_id: 7, lead_id: 5, date_hit: '2026-12-01 17:00:40', url: 'https://acme.example/a' },
    { email_id: 7, lead_id: 5, date_hit: '2026-12-01 18:31:00', url: 'https://acme.example/b' },
  ];
  const { req, run } = setup({
    ...EMAIL7,
    'GET /api/stats/email_stats': ({ query }) => {
      const w = whereOf(query);
      const rows = SENDS.filter((r) => (!w.is_read || String(r.is_read) === w.is_read) && (!w.lead_id || String(r.lead_id) === w.lead_id));
      return { total: rows.length, stats: rows };
    },
    'GET /api/stats/page_hits': () => ({ total: HITS.length, stats: HITS }),
    'GET /api/contacts': ({ query }) => (query.search.startsWith('ids:')
      ? { contacts: { 5: { id: 5, fields: { all: { firstname: 'Ann', lastname: 'Lee' } } }, 6: { id: 6, fields: { all: { firstname: 'Bo' } } } } }
      : { contacts: { 5: { id: 5, fields: { all: { email: 'ann@acme.example' } } } } }),
    'GET /api/emails': () => ({ emails: { 7: { id: 7, name: 'Welcome' } } }),
  }, ALL, { ...ENV, TIME_ZONE: 'America/New_York' });

  let r = await run('marketing_email_activity', { email_id: 7 });
  assert.deepEqual([r.email_name, r.time_zone, r.total], ['Welcome', 'America/New_York', 2]);
  assert.deepEqual(r.sends[0], {
    contact_id: 5, name: 'Ann Lee', contact_email: 'ann@acme.example', sent_at: '2026-12-01 12:00', opened: true,
    first_opened: '2026-12-01 13:30', last_opened: '2026-12-02 04:05', opens: 3,
    clicks: [{ at: '2026-12-01 12:00', url: 'https://acme.example/a', likely_scanner: true }, { at: '2026-12-01 13:31', url: 'https://acme.example/b' }],
  });
  assert.deepEqual(r.sends[1], { contact_id: 6, name: 'Bo', contact_email: 'bo@acme.example', sent_at: '2026-12-01 12:00', opened: false });
  assert.equal(last(req, 'GET /api/contacts').query.search, 'ids:5,6');

  r = await run('marketing_email_activity', { email_id: 7, only: 'not_opened' });
  assert.deepEqual(r.sends.map((s) => s.contact_id), [6]);
  assert.deepEqual(whereOf(last(req, 'GET /api/stats/email_stats').query), { email_id: '7', is_failed: '0', is_read: '0' });

  r = await run('marketing_email_activity', { email_id: 7, only: 'clicked' });
  assert.deepEqual([r.total, r.sends.map((s) => s.contact_id), r.sends[0].clicks.length], [1, [5], 2]);
  assert.deepEqual(whereOf(last(req, 'GET /api/stats/email_stats').query), { email_id: '7', lead_id: '5', is_failed: '0' });
  assert.ok(!Object.keys(last(req, 'GET /api/stats/email_stats').query).some((k) => /\[val\]\[/.test(k)), 'no list values');

  r = await run('marketing_email_activity', { email: 'ann@acme.example' });
  assert.deepEqual([r.contact_id, r.contact_email], [5, 'ann@acme.example']);
  assert.deepEqual(omit(r.sends[0], 'clicks'), { email_id: 7, email_name: 'Welcome', sent_at: '2026-12-01 12:00', opened: true, first_opened: '2026-12-01 13:30', last_opened: '2026-12-02 04:05', opens: 3 });
  const hq = last(req, 'GET /api/stats/page_hits').query;
  assert.deepEqual([hq['where[0][col]'], hq['where[1][col]'], hq['where[1][expr]']], ['lead_id', 'email_id', 'isNotNull']);

  await assert.rejects(run('marketing_email_activity', {}), /Give an email_id/);
});

test('marketing_set_do_not_contact: on by email, already on, off only for one added by hand', async () => {
  const contacts = {
    5: { id: 5, fields: { all: { email: 'ann@acme.example' } }, doNotContact: [] },
    6: { id: 6, fields: { all: { email: 'bo@acme.example' } }, doNotContact: [{ reason: 1, channel: 'email' }] },
    8: { id: 8, fields: { all: { email: 'cy@acme.example' } }, doNotContact: [{ reason: 3, channel: 'email', comments: 'Asked by phone' }] },
    9: { id: 9, fields: { all: { email: 'di@acme.example' } }, doNotContact: [{ reason: 3, channel: 'email', comments: 'Email check: undeliverable' }] },
  };
  const { req, run } = setup({
    'GET /api/contacts': ({ query }) => ({ contacts: Object.fromEntries(Object.entries(contacts).filter(([, c]) => `email:${c.fields.all.email}` === query.search)) }),
    'GET /api/contacts/*': () => ({ contact: contacts[8] }),
    'POST /api/contacts/5/dnc/email/add': () => ({}),
    'POST /api/contacts/8/dnc/email/remove': () => ({}),
  });
  let r = await run('marketing_set_do_not_contact', { email: 'Ann@acme.example', do_not_contact: true, reason: 'Asked on a call' });
  assert.equal(r.do_not_contact, true);
  const add = last(req, 'POST /api/contacts/5/dnc/email/add').body;
  assert.equal(add.reason, 3);
  assert.match(add.comments, /^Asked on a call — via Claude for Jane Doe/);
  r = await run('marketing_set_do_not_contact', { email: 'bo@acme.example', do_not_contact: true });
  assert.match(r.already, /unsubscribed/);
  await assert.rejects(run('marketing_set_do_not_contact', { email: 'bo@acme.example', do_not_contact: false }), /unsubscribed.*Only a Do Not Contact added by hand/);
  await assert.rejects(run('marketing_set_do_not_contact', { email: 'di@acme.example', do_not_contact: false }), /Only a Do Not Contact added by hand/);
  r = await run('marketing_set_do_not_contact', { contact_id: 8, do_not_contact: false });
  assert.equal(r.do_not_contact, false);
  assert.ok(last(req, 'POST /api/contacts/8/dnc/email/remove'));
  await assert.rejects(run('marketing_set_do_not_contact', { email: 'zed@acme.example', do_not_contact: true }), /No contact with the email/);
  await assert.rejects(run('marketing_set_do_not_contact', { do_not_contact: true }), /either the contact's email or their contact_id/);
});

test('projects_update_issue: fields, assignees by name or email, labels by name', async () => {
  const p = '/api/v1/workspaces/acme/projects/p1';
  const { req, run } = setup({
    [`GET ${p}/members/`]: () => [{ id: 'u1', first_name: 'Jane', last_name: 'Doe', email: 'jane@acme.example' }, { id: 'u2', first_name: 'Sam', last_name: 'Lee', email: 'sam@acme.example' }, { id: 'u9', first_name: 'Plane', email: 'bot_user_1@pm.acme.test', is_bot: true }],
    [`GET ${p}/states/`]: () => ({ results: [{ id: 's1', name: 'Todo' }, { id: 's2', name: 'In Progress' }] }),
    [`GET ${p}/labels/`]: () => ({ results: [{ id: 'l1', name: 'Bug' }, { id: 'l2', name: 'Customer' }] }),
    [`PATCH ${p}/issues/i1/`]: ({ body }) => ({ id: 'i1', name: body.name || 'Fix login', priority: body.priority || 'none', state: 's2', assignees: body.assignees || [], labels: body.labels || [], target_date: body.target_date }),
  });
  let r = await run('projects_update_issue', { project_id: 'p1', issue_id: 'i1', priority: 'high', due: '2026-12-10', assignees: ['sam@acme.example', 'Jane'], labels: ['bug'] });
  assert.deepEqual(last(req, `PATCH ${p}/issues/i1/`).body, { priority: 'high', target_date: '2026-12-10', assignees: ['u2', 'u1'], labels: ['l1'] });
  assert.deepEqual([r.assignees, r.labels, r.due, r.state], [['Sam Lee', 'Jane Doe'], ['Bug'], '2026-12-10', 'In Progress']);
  r = await run('projects_update_issue', { project_id: 'p1', issue_id: 'i1', title: 'Fix sign-in', description: 'New steps', due: 'none', assignees: [] });
  const b = last(req, `PATCH ${p}/issues/i1/`).body;
  assert.deepEqual([b.name, b.target_date, b.assignees], ['Fix sign-in', null, []]);
  assert.match(b.description_html, /New steps.*via Claude for Jane Doe/);
  await assert.rejects(run('projects_update_issue', { project_id: 'p1', issue_id: 'i1', assignees: ['Pat'] }), /Nobody in this project fits "Pat"\. Its members: Jane Doe \(jane@acme\.example\), Sam Lee \(sam@acme\.example\)\.$/);
  await assert.rejects(run('projects_update_issue', { project_id: 'p1', issue_id: 'i1', assignees: ['Plane'] }), /Nobody in this project fits "Plane"/);
  await assert.rejects(run('projects_update_issue', { project_id: 'p1', issue_id: 'i1', labels: ['Urgent'] }), /no label "Urgent"\. Its labels: Bug, Customer/);
  await assert.rejects(run('projects_update_issue', { project_id: 'p1', issue_id: 'i1' }), /Say what to change/);
});

// A notetaker gateway: records each call (url, method, headers, body); routes are 'METHOD /path' -> (call) => [status, body].
function fakeGateway(routes) {
  const calls = [];
  const f = async (url, o) => {
    const u = new URL(url);
    const c = { url: u, method: o.method, headers: o.headers, body: o.body ? JSON.parse(o.body) : undefined };
    calls.push(c);
    const h = routes[`${o.method} ${u.pathname}`];
    const [status, body] = h ? h(c) : [404, { error: 'Not found' }];
    return { status, text: async () => JSON.stringify(body) };
  };
  f.calls = calls;
  return f;
}

test('notetaker: meetings as the person (key, groups), search moments, one meeting with its transcript, sending the notetaker', async () => {
  const bot = 'bot_AbCdEf123456';
  const gw = fakeGateway({
    'GET /gw/meetings': (c) => (c.url.searchParams.get('q')
      ? [200, { scope: 'mine', crm: true, q: 'pricing', results: [{ id: bot, title: 'Globex demo', when: '2026-11-20T15:00:00Z', platformName: 'Zoom', hasRecording: true, stage: 'ready', durationS: 1800, hits: [{ t: 95, s: 'Ann', text: 'What about pricing?' }] }] }]
      : [200, { scope: c.url.searchParams.get('scope'), crm: false, meetings: [{ id: bot, title: 'Globex demo', when: '2026-11-20T15:00:00Z', platformName: 'Zoom', hasRecording: true, stage: 'ready', durationS: 1800, contact: 'Globex', hidden: true }] }]),
    [`GET /gw/bots/${bot}`]: () => [200, {
      id: bot, title: 'Globex demo', when: '2026-11-20T15:00:00Z', platformName: 'Zoom', hasRecording: true, stage: 'ready', durationS: 1800,
      contact: { type: 'company', name: 'Globex' },
      summary: { overview: 'Demo for Globex.', purpose: { text: 'Show the product', t: 0 }, takeaways: [{ label: 'Price', text: 'They want annual', t: 95 }], topics: [{ title: 'Pricing', t: 95, points: [{ text: 'Annual plan', t: 100 }] }], actionItems: [{ task: 'Send quote', owner: 'Jane', t: 3700 }] },
      lines: [{ t: 0, s: 'Jane', text: 'Welcome.' }, { t: 95, s: 'Ann', text: 'What about pricing?' }],
    }],
    'GET /gw/bots/call_acme_20261201213617_17961609764': () => [200, { id: 'call_acme_20261201213617_17961609764', title: 'Pricing call', platformName: 'Phone', hasRecording: true, stage: 'ready', durationS: 120, summary: { overview: 'Asked about pricing.' }, lines: [{ t: 3, s: 'Ann', text: 'What does it cost?' }] }],
    'POST /gw/bots': (c) => (c.body.meetingUrl.includes('zoom') ? [201, { id: 'bot_New12345678', status: 'Joining' }] : [400, { error: 'That doesn\'t look like a Zoom or Google Meet meeting link.' }]),
  });
  const { run, tools } = setup({}, [...ALL, 'app-notetaker'], ENV, gw);
  assert.ok(tools.includes('notetaker_list_meetings'));
  assert.ok(!setup({}, ALL, ENV, gw).tools.includes('notetaker_list_meetings'), 'needs Notetaker in People');
  assert.ok(!setup({}, [...ALL, 'app-notetaker'], { ...ENV, NOTETAKER_KEY: '' }, gw).tools.some((n) => n.startsWith('notetaker_')));

  const list = await run('notetaker_list_meetings', {});
  const c = gw.calls[0];
  assert.equal(c.url.origin, 'https://notes.example.test');
  assert.deepEqual([c.headers['X-Notetaker-Workspace'], c.headers['X-Notetaker-Key'], c.headers['X-Person-Email'], c.headers['X-Person-Name']], ['acme', 'nk', 'jane@acme.example', 'Jane Doe']);
  assert.match(c.headers['X-Person-Groups'], /^app-assistant\|app-crm\|.*app-notetaker$/);
  assert.deepEqual(list.meetings[0], { id: bot, title: 'Globex demo', when: '2026-11-20T15:00:00Z', platform: 'Zoom', by: undefined, contact: 'Globex', type: undefined, minutes: 30, recorded: true, ready: true, not_recorded_because: undefined, hidden_from_team: true, url: `https://apps.acme.test/notetaker-meeting.html?id=${bot}` });
  await assert.rejects(run('notetaker_list_meetings', { whose: 'team' }), /don't have the CRM/);

  const found = await run('notetaker_list_meetings', { query: 'pricing' });
  assert.equal(gw.calls.at(-1).url.searchParams.get('q'), 'pricing');
  assert.deepEqual(found.meetings[0].moments, [{ at: '1:35', speaker: 'Ann', text: 'What about pricing?', url: `https://apps.acme.test/notetaker-meeting.html?id=${bot}&t=95` }]);

  const m = await run('notetaker_get_meeting', { meeting_id: bot });
  assert.equal(m.summary.overview, 'Demo for Globex.');
  assert.deepEqual(m.summary.action_items, [{ task: 'Send quote', owner: 'Jane', at: '1:01:40' }]);
  assert.equal(m.transcript, undefined);
  const full = await run('notetaker_get_meeting', { meeting_id: bot, transcript: true });
  assert.equal(full.transcript, '[0:00] Jane: Welcome.\n[1:35] Ann: What about pricing?');
  await assert.rejects(run('notetaker_get_meeting', { meeting_id: '../etc' }), /isn't a meeting id \(they look like bot_… or call_…\)/);
  const phone = await run('notetaker_get_meeting', { meeting_id: 'call_acme_20261201213617_17961609764', transcript: true });
  assert.deepEqual([phone.title, phone.platform, phone.summary.overview, phone.transcript], ['Pricing call', 'Phone', 'Asked about pricing.', '[0:03] Ann: What does it cost?']);
  await assert.rejects(run('notetaker_get_meeting', { meeting_id: 'bot_Missing12345' }), /Not found/);

  const sent = await run('notetaker_send', { meeting_url: 'https://acme.zoom.us/j/123', crm_type: 'company', crm_id: '11111111-1111-4111-8111-111111111111', crm_name: 'Globex' });
  assert.deepEqual(gw.calls.at(-1).body, { meetingUrl: 'https://acme.zoom.us/j/123', contact: { type: 'company', id: '11111111-1111-4111-8111-111111111111', name: 'Globex' } });
  assert.deepEqual([sent.sent, sent.id, sent.status], [true, 'bot_New12345678', 'Joining']);
  await assert.rejects(run('notetaker_send', { meeting_url: 'https://example.com/x' }), /doesn't look like a Zoom/);
  await assert.rejects(run('notetaker_send', { meeting_url: 'https://acme.zoom.us/j/1', crm_type: 'person' }), /both crm_type and crm_id/);
});
