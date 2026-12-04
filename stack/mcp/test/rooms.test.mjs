// The deal room tools: who sees them, who each call is made for, and the
// rooms service's own refusals passed on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApps } from '../lib/apps.mjs';
import { access } from '../lib/auth.mjs';
import { visible } from '../tools/index.mjs';
import { fakeRequest, user } from './helpers.mjs';

const ENV = { ROOMS_API_KEY: 'roomkey', ROOMS_HOST: 'rooms.acme.test', COMPOSE_PROFILES: 'rooms' };
const ROOM = {
  id: 'r1', title: 'Rollout', company: 'Globex', status: 'draft', version: 0, draft_changed: true, owner: { email: 'jane@acme.example' },
  page: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h1', headline: 'H' } }] },
  files: [{ id: 'f1', kind: 'pdf', title: 'Outline', purpose: 'read' }, { id: 'f2', kind: 'image', title: 'Map' }],
  people: [{ id: 'p1', name: 'Sam', link: 'https://rooms.acme.test/r/x', revoked: false }, { id: 'p2', name: 'Gone', revoked: true }],
  preview_url: 'https://rooms.acme.test/manage/rooms/r1/preview', manage_url: 'https://rooms.acme.test/manage/rooms/r1',
};

function setup(routes, groups, env = ENV) {
  const req = fakeRequest(routes);
  const apps = makeApps(env, req);
  const can = access(groups);
  const tools = visible(can, apps);
  const run = (name, args = {}, extra = {}) => tools.find((t) => t.name === name).run(args, { user: user(groups), can, apps, ...extra });
  return { req, run, names: tools.map((t) => t.name) };
}

test('room tools show for people with the CRM, only when rooms is switched on', () => {
  assert.ok(setup({}, ['app-assistant', 'app-crm']).names.includes('room_create'));
  assert.ok(!setup({}, ['app-assistant', 'app-chat']).names.some((n) => n.startsWith('room')));
  assert.ok(!setup({}, ['app-crm'], { ...ENV, COMPOSE_PROFILES: 'crm' }).names.some((n) => n.startsWith('room')));
});

test('each call carries the key and the person it is for', async () => {
  const { req, run } = setup({ 'POST /api/rooms': () => ({ ok: true, room: ROOM }) }, ['app-assistant', 'app-crm']);
  const out = await run('room_create', { title: 'Rollout', company: 'Globex', template: 'quick-quote' });
  const c = req.calls.find((x) => x.key === 'POST /api/rooms');
  assert.equal(c.headers['X-Rooms-Key'], 'roomkey');
  assert.equal(c.headers['X-Rooms-As'], 'jane@acme.example');
  assert.equal(c.headers['X-Rooms-Groups'], 'app-assistant|app-crm');
  assert.equal(c.host, 'rooms.acme.test');
  assert.equal(c.body.owner.email, 'jane@acme.example');
  assert.equal(c.body.template, 'quick-quote');
  assert.deepEqual(out.files, [{ id: 'f1', kind: 'pdf', title: 'Outline', group: 'read' }, { id: 'f2', kind: 'image', title: 'Map' }]);
  assert.equal(out.page.content[0].props.headline, 'H');
  assert.equal(out.people.length, 1);
  assert.match(out.next, /only after they say/);
});

test('the rooms service\'s own message comes back to Claude', async () => {
  const { run } = setup({ 'POST /api/rooms/r1/publish': () => ({ status: 400, body: { ok: false, message: 'Add at least one block before publishing.' } }) }, ['app-crm', 'app-assistant']);
  await assert.rejects(run('room_publish', { room_id: 'r1' }), (e) => e.userMessage === 'Add at least one block before publishing.');
});

test('rooms_list asks the rooms service for one page, with the search and filters', async () => {
  const { req, run } = setup({ 'GET /api/rooms': () => ({ ok: true, total: 40, next_offset: 20, rooms: [ROOM] }) }, ['app-crm', 'app-assistant']);
  const out = await run('rooms_list', { query: 'globex', mine: true, limit: 20 });
  const c = req.calls.find((x) => x.key === 'GET /api/rooms');
  assert.deepEqual(c.query, { status: 'open', offset: '0', limit: '20', q: 'globex', owner: 'me' });
  assert.equal(out.total, 40);
  assert.equal(out.next_offset, 20);
});

test('templates, blocks and saving a template go to their own routes', async () => {
  const { req, run } = setup({
    'GET /api/templates': () => ({ ok: true, templates: [{ id: 'proposal', name: 'Proposal', team: false, blocks: ['hero'] }, { id: 't-a', name: 'Pilot', team: true, blocks: ['hero'] }, { id: 't-b', name: 'Renewal', team: true, blocks: ['hero'] }] }),
    'GET /api/layouts': () => ({ ok: true, layouts: [{ template: null, room_id: 'lay0' }, { template: 't-a', room_id: 'lay1' }, { template: 't-b', room_id: null }] }),
    'GET /api/blocks': () => ({ ok: true, root: { bar: { type: 'checkbox' } }, blocks: { hero: { label: 'Hero', fields: {} } } }),
    'POST /api/templates': () => ({ ok: true, template: { id: 't-1', name: 'Pilot', team: true } }),
  }, ['app-crm', 'app-assistant']);
  const tpls = (await run('room_templates')).templates;
  assert.equal(tpls[0].id, 'proposal');
  assert.equal('own_tab_layout' in tpls[0], false, 'built-in templates have no layout flag');
  assert.deepEqual(tpls.slice(1).map((t) => t.own_tab_layout), [true, false]);
  assert.deepEqual(req.calls.find((x) => x.key === 'GET /api/layouts').query, { list: '1' });
  assert.ok((await run('room_blocks')).blocks.hero);
  assert.equal((await run('room_save_template', { room_id: 'r1', name: 'Pilot' })).id, 't-1');
  const body = req.calls.find((x) => x.key === 'POST /api/templates').body;
  assert.equal(body.room_id, 'r1');
  assert.equal(body.name, 'Pilot');
});

test('room_style sends the design and block looks to the room\'s style route', async () => {
  const { req, run } = setup({ 'PUT /api/rooms/r1/style': () => ({ ok: true, room: ROOM }) }, ['app-crm', 'app-assistant']);
  await run('room_style', { room_id: 'r1', design: { palette: 'warm', accent: '#ff6600' }, blocks: [{ block_id: 'h1', look: { bg: 'dark' } }] });
  const body = req.calls.find((x) => x.key === 'PUT /api/rooms/r1/style').body;
  assert.deepEqual(body.design, { palette: 'warm', accent: '#ff6600' });
  assert.deepEqual(body.blocks, [{ block_id: 'h1', look: { bg: 'dark' } }]);
});

test('rooms_list passes column filters and sorting to the server', async () => {
  const { req, run } = setup({ 'GET /api/rooms': () => ({ ok: true, total: 1, next_offset: null, rooms: [ROOM] }) }, ['app-crm', 'app-assistant']);
  await run('rooms_list', { company: 'glob', owner: 'dana', people: '1', updated: '30', sort: 'company', dir: 'asc' });
  const c = req.calls.find((x) => x.key === 'GET /api/rooms');
  assert.deepEqual(c.query, { status: 'open', offset: '0', limit: '20', company: 'glob', by: 'dana', people: '1', updated: '30', sort: 'company', dir: 'asc' });
});

test('room_apply_template fetches the template page for the room and saves it', async () => {
  const page = { root: { props: {} }, content: [{ type: 'hero', props: { id: 'x' } }] };
  const { req, run } = setup({ 'GET /api/templates/modern': () => ({ ok: true, page }), 'PUT /api/rooms/r1': () => ({ ok: true, room: ROOM }) }, ['app-crm', 'app-assistant']);
  await run('room_apply_template', { room_id: 'r1', template: 'modern' });
  assert.deepEqual(req.calls.find((x) => x.key === 'GET /api/templates/modern').query, { room: 'r1' });
  assert.deepEqual(req.calls.find((x) => x.key === 'PUT /api/rooms/r1').body, { page, template: 'modern' });
});

test('room_add_file downloads a public file and uploads it as the right kind; other kinds are refused', async () => {
  const { req, run } = setup({ 'POST /api/rooms/r1/files': () => ({ ok: true, file: { id: 'f9', kind: 'pdf' }, room: ROOM }) }, ['app-crm', 'app-assistant']);
  const pdf = Buffer.from('%PDF-1.4');
  const out = await run('room_add_file', { room_id: 'r1', url: 'https://files.example.com/Product%20overview.pdf', group: 'procurement' },
    { fetchPublic: async () => ({ buffer: pdf, type: 'application/pdf', name: 'Product overview.pdf' }) });
  const c = req.calls.find((x) => x.key === 'POST /api/rooms/r1/files');
  assert.deepEqual(c.query, { kind: 'pdf', name: 'Product overview.pdf', title: 'Product overview', purpose: 'procurement' });
  assert.ok(Buffer.isBuffer(c.body) && c.body.equals(pdf));
  assert.equal(c.headers['X-Rooms-As'], 'jane@acme.example');
  assert.equal(out.file.id, 'f9');
  await run('room_add_file', { room_id: 'r1', url: 'https://files.example.com/guide.pdf', tab: 'onboarding' },
    { fetchPublic: async () => ({ buffer: pdf, type: 'application/pdf', name: 'guide.pdf' }) });
  assert.equal(req.calls.filter((x) => x.key === 'POST /api/rooms/r1/files').pop().query.tab, 'onboarding');
  await assert.rejects(run('room_add_file', { room_id: 'r1', url: 'https://files.example.com/x.zip' }, { fetchPublic: async () => ({ buffer: Buffer.from('PK'), type: 'application/zip', name: 'x.zip' }) }), /isn't a PDF/);
  await assert.rejects(run('room_add_file', { room_id: 'r1', url: 'https://10.0.0.1/a.pdf' }), /private network/);
});

test('room_add_file downloads with the workspace\'s own hosts', async () => {
  const { run } = setup({ 'POST /api/rooms/r1/files': () => ({ ok: true, file: { id: 'f9', kind: 'pdf' }, room: ROOM }) },
    ['app-crm', 'app-assistant'], { ...ENV, MKT_HOST: 'marketing.acme.example' });
  let opts;
  await run('room_add_file', { room_id: 'r1', url: 'https://marketing.acme.example/asset/1:overview' },
    { fetchPublic: async (_u, o) => { opts = o; return { buffer: Buffer.from('%PDF'), type: 'application/pdf', name: 'overview.pdf' }; } });
  assert.deepEqual(opts.own.map((o) => [o.host, o.base]), [['marketing.acme.example', 'http://mautic-web:80']]);
});

test('room_add_file names a marketing asset after its title in the marketing app', async () => {
  const env = { ...ENV, MKT_HOST: 'marketing.acme.example', MAUTIC_API_PASSWORD: 'pw' };
  const uuid = '0f3c2a1e-1111-4222-8333-944445555666';
  const routes = {
    'POST /api/rooms/r1/files': () => ({ ok: true, file: { id: 'f9', kind: 'pdf' }, room: ROOM }),
    'GET /api/assets': ({ query }) => (query.start === '0' ? { total: 2, assets: [
      { id: 12, title: 'Other guide', extension: 'pdf', downloadUrl: 'https://marketing.acme.example/asset/aaaa-bbbb' },
      { id: 13, title: 'Audit checklist: 2026', extension: 'pdf', downloadUrl: `https://marketing.acme.example/asset/${uuid}` },
    ] } : { total: 2, assets: [] }),
    'GET /api/assets/7': () => ({ asset: { id: 7, title: 'Price list', extension: 'pdf' } }),
  };
  const { req, run } = setup(routes, ['app-crm', 'app-assistant'], env);
  const pdf = (name) => ({ fetchPublic: async () => ({ buffer: Buffer.from('%PDF'), type: 'application/pdf', name }) });
  const posted = () => req.calls.filter((x) => x.key === 'POST /api/rooms/r1/files').pop().query;

  await run('room_add_file', { room_id: 'r1', url: `https://marketing.acme.example/asset/${uuid}` }, pdf(uuid));
  assert.equal(posted().title, 'Audit checklist: 2026');
  assert.equal(posted().name, 'Audit checklist 2026.pdf');

  await run('room_add_file', { room_id: 'r1', url: 'https://marketing.acme.example/asset/7:price-list' }, pdf('7:price-list'));
  assert.equal(posted().title, 'Price list');

  await run('room_add_file', { room_id: 'r1', url: `https://marketing.acme.example/asset/${uuid}`, title: 'Checklist' }, pdf(uuid));
  assert.equal(posted().title, 'Checklist');

  await run('room_add_file', { room_id: 'r1', url: 'https://marketing.acme.example/asset/not-there' }, pdf('not-there'));
  assert.equal(posted().title, 'not-there');

  const before = req.calls.filter((x) => x.key.startsWith('GET /api/assets')).length;
  await run('room_add_file', { room_id: 'r1', url: 'https://files.example.com/asset/x' }, pdf('x'));
  await run('room_add_file', { room_id: 'r1', url: `https://marketing.acme.example/asset/${uuid}` }, pdf('Named.pdf'));
  assert.equal(posted().title, 'Named');
  assert.equal(req.calls.filter((x) => x.key.startsWith('GET /api/assets')).length, before);
});

test('linking a deal, reading the chat and the acceptance go to the room\'s own routes', async () => {
  const linked = { ...ROOM, crm: { opportunity_id: 'o1', name: 'Globex rollout', stage: 'PROPOSAL', url: 'https://crm.acme.test/object/opportunity/o1' }, chat: { on: true, channel_url: 'c', team_channel_url: 't' },
    deal: { status: 'signed', by: 'Sam', option_name: 'Pro', addon_names: ['Setup'], total: 2900, currency: 'USD', quote: { number: '0007' }, signed_at: '2026-11-29T10:00:00Z' } };
  const { req, run } = setup({
    'POST /api/rooms/r1/crm': () => ({ ok: true, room: linked, added: ['sam@globex.example'] }),
    'PUT /api/rooms/r1/settings': () => ({ ok: true, room: linked }),
    'GET /api/rooms/r1/chat': () => ({ ok: true, messages: [{ from: 'customer', name: 'Sam', text: 'Hi', at: 't', context: 'Price' }] }),
    'GET /api/rooms/r1': () => ({ ok: true, room: linked }),
  }, ['app-crm', 'app-assistant']);
  const out = await run('room_link_deal', { room_id: 'r1', opportunity_id: 'o1', add_people: true });
  assert.deepEqual(req.calls.find((x) => x.key === 'POST /api/rooms/r1/crm').body, { opportunity_id: 'o1', people: true });
  assert.equal(out.linked.stage, 'PROPOSAL');
  assert.deepEqual(out.people_added, ['sam@globex.example']);
  const c = await run('room_chat', { room_id: 'r1', on: true });
  assert.deepEqual(req.calls.find((x) => x.key === 'PUT /api/rooms/r1/settings').body, { chat_on: true });
  assert.deepEqual(c.messages, [{ from: 'customer', name: 'Sam', text: 'Hi', about: 'Price', at: 't' }]);
  const a = await run('room_acceptance', { room_id: 'r1' });
  assert.equal(a.status, 'signed');
  assert.equal(a.quote, '0007');
});

test('adding from the library appends its blocks to the page with new ids', async () => {
  const { req, run } = setup({
    'POST /api/rooms/r1/library': () => ({ ok: true, blocks: [{ type: 'quote', props: { quote: 'Fast', by: 'Kim, Initech' } }, { type: 'stats', props: { items: [{ value: '98%', label: 'on time' }] } }] }),
    'GET /api/rooms/r1': () => ({ ok: true, room: ROOM }),
    'PUT /api/rooms/r1': () => ({ ok: true, room: ROOM }),
  }, ['app-crm', 'app-assistant']);
  const out = await run('room_add_from_library', { room_id: 'r1', item_ids: ['a1', 'b2'] });
  assert.deepEqual(req.calls.find((x) => x.key === 'POST /api/rooms/r1/library').body, { ids: ['a1', 'b2'] });
  const page = req.calls.find((x) => x.key === 'PUT /api/rooms/r1').body.page;
  assert.deepEqual(page.content.map((b) => b.type), ['hero', 'quote', 'stats']);
  assert.ok(page.content.slice(1).every((b) => /^(quote|stats)-/.test(b.props.id)));
  assert.deepEqual(out.added, ['quote', 'stats']);
});

test('onboarding tabs, outcomes, settings and invitations go to the room\'s own routes', async () => {
  const won = { ...ROOM, status: 'live', phase: 'onboarding', won: true, outcome: 'won', tabs_hidden: ['support'], pages: { onboarding: { content: [] }, support: { content: [] } }, invites: [{ id: 'i1', name: 'Ari', email: 'ari@partner.example', by: 'Sam', at: 't' }] };
  const { req, run } = setup({
    'PUT /api/rooms/r1': () => ({ ok: true, room: won }),
    'POST /api/rooms/r1/outcome': () => ({ ok: true, room: won }),
    'POST /api/rooms/r1/onboarding': () => ({ ok: true, room: won }),
    'GET /api/rooms/r1': () => ({ ok: true, room: won }),
    'PUT /api/rooms/r1/settings': () => ({ ok: true, room: won }),
    'POST /api/rooms/r1/invites/i1': () => ({ ok: true, room: won }),
  }, ['app-crm', 'app-assistant']);
  await run('room_update', { room_id: 'r1', tab: 'support', page: { root: { props: {} }, content: [] } });
  assert.equal(req.calls.find((x) => x.key === 'PUT /api/rooms/r1').body.tab, 'support');
  const out = await run('room_outcome', { room_id: 'r1', outcome: 'won' });
  assert.equal(req.calls.find((x) => x.key === 'POST /api/rooms/r1/outcome').body.outcome, 'won');
  assert.equal(out.stage, 'onboarding');
  assert.equal(out.tabs.support.shown, false);
  assert.deepEqual(out.invitations_waiting.map((i) => i.email), ['ari@partner.example']);
  await run('room_onboarding', { room_id: 'r1', action: 'show', tab: 'support' });
  assert.deepEqual(req.calls.filter((x) => x.key === 'PUT /api/rooms/r1/settings').pop().body, { tabs_hidden: [], force: false });
  await run('room_onboarding', { room_id: 'r1', action: 'start' });
  assert.ok(req.calls.some((x) => x.key === 'POST /api/rooms/r1/onboarding'));
  await run('room_settings', { room_id: 'r1', support_after_win: false });
  assert.deepEqual(req.calls.filter((x) => x.key === 'PUT /api/rooms/r1/settings').pop().body, { support_on: false });
  await run('room_invitation', { room_id: 'r1', invitation_id: 'i1', approve: true });
  assert.equal(req.calls.find((x) => x.key === 'POST /api/rooms/r1/invites/i1').body.approve, true);
  await assert.rejects(run('room_onboarding', { room_id: 'r1', action: 'hide' }));
});

test('the room link, People and the proposal email: drafted first, sent only with send true', async () => {
  const room = { ...ROOM, status: 'live', link: 'https://rooms.acme.test/r/roomlink', people: [{ id: 'p1', name: 'Sam', email: 'sam@globex.example', link: 'https://rooms.acme.test/r/roomlink', revoked: false, browsers: [{ browser: 'Chrome on macOS', place: 'Lisbon', visits: 2, last: '2026-11-30T10:00:00Z', checked: null }] }],
    invites: [{ id: 'i2', name: 'Ari', email: 'ari@partner.example', kind: 'request', at: '2026-11-30T09:00:00Z' }] };
  const draft = { to: [{ name: 'Sam', email: 'sam@globex.example' }], me: { name: 'Jane', email: 'jane@acme.example' }, subject: 'Your proposal from Jane', body: 'Hi Sam, https://rooms.acme.test/r/roomlink', live: true, email_on: true };
  const { req, run } = setup({
    'GET /api/rooms/r1': () => ({ ok: true, room }),
    'GET /api/rooms/r1/proposal': () => ({ ok: true, proposal: draft }),
    'POST /api/rooms/r1/proposal/send': ({ body }) => ({ ok: true, sent: { via: body.via, to: ['sam@globex.example'], cc: ['jane@acme.example'], subject: 'Your proposal from Jane' } }),
    'POST /api/rooms/r1/link/reset': () => ({ ok: true, room: { ...room, link: 'https://rooms.acme.test/r/newlink' } }),
    'POST /api/rooms/r1/people': () => ({ ok: true, person: { id: 'p3', name: 'Kai', email: 'kai@globex.example', link: 'https://rooms.acme.test/r/roomlink' }, live: true }),
  }, ['app-crm', 'app-assistant']);
  const got = await run('room_get', { room_id: 'r1' });
  assert.equal(got.link, 'https://rooms.acme.test/r/roomlink');
  assert.equal(got.people[0].link, undefined, 'no personal links');
  assert.deepEqual(got.people[0].browsers, [{ browser: 'Chrome on macOS', place: 'Lisbon', visits: 2, last: '2026-11-30T10:00:00Z', code_checked: false }]);
  assert.deepEqual(got.invitations_waiting, [{ id: 'i2', email: 'ari@partner.example', asked_to_join: true, at: '2026-11-30T09:00:00Z' }]);
  assert.equal('code_on_new_browser' in got, false);
  const shown = await run('room_send_proposal', { room_id: 'r1' });
  assert.equal(shown.subject, 'Your proposal from Jane');
  assert.ok(!req.calls.some((x) => x.key === 'POST /api/rooms/r1/proposal/send'), 'nothing sent without send true');
  const sent = await run('room_send_proposal', { room_id: 'r1', send: true });
  assert.equal(req.calls.find((x) => x.key === 'POST /api/rooms/r1/proposal/send').body.via, 'deal rooms');
  assert.deepEqual(sent.sent.to, ['sam@globex.example']);
  assert.deepEqual(await run('room_reset_link', { room_id: 'r1' }), { link: 'https://rooms.acme.test/r/newlink' });
  const added = await run('room_add_person', { room_id: 'r1', name: 'Kai', email: 'kai@globex.example' });
  assert.equal(added.link, 'https://rooms.acme.test/r/roomlink');
});

test('room_onboarding drafts a tab before the win, starts one again, and opens the team layout or a template\'s', async () => {
  const sales = { ...ROOM, pages: { support: { root: { props: {} }, content: [] } } };
  const { req, run } = setup({
    'POST /api/rooms/r1/tabs': ({ body }) => ({ ok: true, room: { ...sales, again: body.again } }),
    'GET /api/layouts': ({ query }) => ({ ok: true, room: { ...ROOM, id: query.template ? 'lay2' : 'lay1', kind: 'layout', layout_for: query.template || null, layout_name: { 't-a': 'Pilot', 't-b': 'Renewal Template' }[query.template] || null, phase: 'onboarding', pages: { onboarding: { content: [] }, support: { content: [] } } } }),
  }, ['app-crm', 'app-assistant']);
  const d = await run('room_onboarding', { room_id: 'r1', action: 'draft', tab: 'support' });
  assert.deepEqual(req.calls.find((x) => x.key === 'POST /api/rooms/r1/tabs').body, { tab: 'support', again: false });
  assert.equal(d.tabs.support.shown, 'after the win');
  await run('room_onboarding', { room_id: 'r1', action: 'again', tab: 'support' });
  assert.equal(req.calls.filter((x) => x.key === 'POST /api/rooms/r1/tabs').pop().body.again, true);
  const l = await run('room_onboarding', { action: 'layout' });
  assert.equal(l.id, 'lay1');
  assert.match(l.tab_layout, /team's layout, for rooms made from a template without its own/);
  const t = await run('room_onboarding', { action: 'layout', template: 't-a' });
  assert.equal(t.id, 'lay2');
  assert.deepEqual(req.calls.filter((x) => x.key === 'GET /api/layouts').pop().query, { template: 't-a' });
  assert.match(t.tab_layout, /made from the "Pilot" template \(t-a\)/);
  const r = await run('room_onboarding', { action: 'layout', template: 't-b' });
  assert.match(r.tab_layout, /made from the "Renewal Template" \(t-b\)/);
});

test('room_discard_changes puts the draft back to the published version', async () => {
  const { req, run } = setup({
    'POST /api/rooms/r1/discard': () => ({ ok: true, room: { ...ROOM, draft_changed: false } }),
  }, ['app-crm', 'app-assistant']);
  const d = await run('room_discard_changes', { room_id: 'r1' });
  assert.equal(req.calls.pop().key, 'POST /api/rooms/r1/discard');
  assert.equal(d.unpublished_changes, false);
});
