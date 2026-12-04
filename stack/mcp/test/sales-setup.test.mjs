// The sales setup: checks, propose and confirm, history and undo, the tools,
// and the launcher route through a running server.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeSalesSetup, check, overview, unanswered } from '../lib/sales-setup.mjs';
import { makeApps } from '../lib/apps.mjs';
import { access } from '../lib/auth.mjs';
import { visible } from '../tools/index.mjs';
import { fakeRequest, user } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sales-setup-'));
const ANN = { email: 'Ann@Acme.example', name: 'Ann Lee', time_zone: 'America/Chicago', hours: 'booking' };
const BOB = { email: 'bob@acme.example', time_zone: 'Europe/Berlin', hours: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '9:00', end: '17:00' } };

test('a new workspace starts blank, with every field unanswered', () => {
  const s = makeSalesSetup({ dir: tmp() });
  const rec = s.read();
  assert.equal(rec.version, 0);
  assert.deepEqual(rec.topics, {});
  assert.ok(unanswered(rec).includes('team.sellers'));
  assert.equal(overview(rec).stages.fields.helper_wait_days.suggest, 1);
});

test('checks clean values and name the field that is wrong', () => {
  const out = check('team', { sellers: [ANN, BOB] });
  assert.equal(out.sellers[0].email, 'ann@acme.example');
  assert.equal(out.sellers[1].hours.start, '09:00');
  assert.throws(() => check('team', { sellers: [{ ...ANN, time_zone: 'Mars/Base' }] }), /team\.sellers\[1\]\.time_zone: "Mars\/Base" isn't a time zone/);
  assert.throws(() => check('team', { sellers: [ANN, { ...ANN }] }), /listed twice/);
  assert.throws(() => check('team', { sellers: [{ ...BOB, hours: { days: ['mon'], start: '17:00', end: '09:00' } }] }), /start must be before end/);
  assert.throws(() => check('calls', { days: ['funday'] }), /isn't a day/);
  assert.throws(() => check('flows', { stalled_deals: 'maybe' }), /one of off, trial, on/);
  assert.throws(() => check('nope', { a: 1 }), /no "nope" topic/);
  assert.throws(() => check('calls', { lunch: '12:00' }), /no "lunch" field/);
  assert.deepEqual(check('stages', { stages: [{ name: 'New', stall_days: null }] }).stages, [{ name: 'New' }]);
});

test('a proposal saves nothing; the same person confirms it into a new version with history', () => {
  const dir = tmp();
  const s = makeSalesSetup({ dir, random: () => 'c1' });
  const p = s.propose({ topic: 'team', values: { sellers: [ANN] }, by: 'admin@acme.example' });
  assert.equal(p.change_id, 'c1');
  assert.equal(s.read().version, 0);
  assert.throws(() => s.confirm({ change_id: 'c1', by: 'other@acme.example' }), /Only the person who asked/);
  const e = s.confirm({ change_id: 'c1', by: 'admin@acme.example' });
  assert.equal(e.version, 1);
  assert.equal(s.read().topics.team.sellers[0].email, 'ann@acme.example');
  assert.equal(s.history()[0].changes[0].field, 'team.sellers');
  assert.throws(() => s.confirm({ change_id: 'c1', by: 'admin@acme.example' }), /expired or was already saved/);
  assert.equal(fs.statSync(path.join(dir, 'sales-setup.json')).mode & 0o777, 0o600);
});

test('a proposal is refused when the setup changed since, and expires', () => {
  let t = Date.parse('2026-01-05T10:00:00Z');
  let n = 0;
  const s = makeSalesSetup({ dir: tmp(), now: () => new Date(t), random: () => `c${++n}` });
  const a = s.propose({ topic: 'calls', values: { start: '08:00' }, by: 'x@acme.example' });
  s.change({ topic: 'calls', values: { end: '18:00' }, by: 'y@acme.example', base_version: 0 });
  assert.throws(() => s.confirm({ change_id: a.change_id, by: 'x@acme.example' }), /changed since this was proposed/);
  const b = s.propose({ topic: 'calls', values: { start: '08:00' }, by: 'x@acme.example' });
  t += 31 * 60_000;
  assert.throws(() => s.confirm({ change_id: b.change_id, by: 'x@acme.example' }), /expired/);
  assert.equal(s.propose({ topic: 'calls', values: { end: '18:00' }, by: 'x@acme.example' }).change_id, null);
});

test('the page saves only on the version it was showing', () => {
  const s = makeSalesSetup({ dir: tmp() });
  s.change({ topic: 'flows', values: { stalled_deals: 'trial' }, by: 'a@acme.example', base_version: 0 });
  assert.throws(() => s.change({ topic: 'flows', values: { stalled_deals: 'on' }, by: 'a@acme.example', base_version: 0 }), /while you were editing/);
});

test('undo puts the fields back, and is refused once they changed again', () => {
  let n = 0;
  const s = makeSalesSetup({ dir: tmp(), random: () => `u${++n}` });
  s.change({ topic: 'calls', values: { start: '09:00', end: '17:00' }, by: 'a@acme.example', base_version: 0 });
  s.change({ topic: 'calls', values: { start: '08:00' }, by: 'a@acme.example', base_version: 1 });
  const p = s.undo({ version: 2, by: 'a@acme.example' });
  s.confirm({ change_id: p.change_id, by: 'a@acme.example' });
  assert.equal(s.read().topics.calls.start, '09:00');
  assert.equal(s.history()[0].undo_of, 2);
  s.change({ topic: 'calls', values: { end: '16:00' }, by: 'a@acme.example', base_version: 3 });
  assert.throws(() => s.undo({ version: 1, by: 'a@acme.example' }), /calls\.end has changed again/);
  const first = s.undo({ version: 4, by: 'a@acme.example' });
  s.confirm({ change_id: first.change_id, by: 'a@acme.example' });
  const clear = s.undo({ version: 1, by: 'a@acme.example' });
  s.confirm({ change_id: clear.change_id, by: 'a@acme.example' });
  assert.equal(s.read().topics.calls, undefined);
});

function tools(groups, people = []) {
  const dir = tmp();
  const req = fakeRequest({ 'GET /api/v3/core/users/': () => ({ results: people }) });
  const apps = makeApps({ AUDIT_DIR: dir, SALES_SETUP_DIR: dir, PROVISION_AK_TOKEN: 'ak', AUTH_HOST: 'auth.acme.test' }, req);
  const can = access(groups);
  const u = user(groups);
  const list = visible(can, apps);
  const run = (name, args = {}) => list.find((t) => t.name === name).run(args, { user: u, can, apps });
  return { names: list.map((t) => t.name), run, u };
}

test('the setup tools are for workspace admins only', () => {
  assert.ok(!tools(['app-assistant', 'app-crm']).names.some((n) => n.startsWith('sales_')));
  assert.deepEqual(tools(['admins']).names.filter((n) => n.startsWith('sales_')).sort(),
    ['sales_setup_change', 'sales_setup_confirm', 'sales_setup_get', 'sales_setup_history', 'sales_setup_undo']);
});

test('through the tools: propose shows a card, confirm saves it, unknown sellers are flagged', async () => {
  const { run } = tools(['admins'], [{ email: 'ann@acme.example' }]);
  const g = await run('sales_setup_get');
  assert.equal(g.version, 0);
  assert.ok(g.unanswered.includes('stages.stages'));
  const p = await run('sales_setup_change', { topic: 'team', values: { sellers: [ANN, BOB] } });
  assert.match(p.card[0], /^team\.sellers: not set → /);
  assert.match(p.warnings[0], /bob@acme\.example/);
  assert.match(p.next, /only after they say yes/);
  const c = await run('sales_setup_confirm', { change_id: p.change_id });
  assert.equal(c.version, 1);
  const h = await run('sales_setup_history');
  assert.equal(h.changes[0].via, 'claude');
  const u = await run('sales_setup_undo', { version: 1 });
  assert.match(u.card[0], / → not set$/);
});

// --- the launcher route ---------------------------------------------------------

let srv;
let base;
const data = tmp();

test.before(async () => {
  const port = 20000 + Math.floor(Math.random() * 2000);
  srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
    env: { PATH: process.env.PATH, PORT: String(port), MCP_HOST: 'mcp.acme.test', AUTH_HOST: 'auth.acme.test', AUDIT_DIR: data, SALES_SETUP_DIR: data, LAUNCHER_API_KEY: 'lk-test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => srv.kill());

const page = (body, headers = {}) => fetch(base + '/launcher/sales-setup', {
  method: body ? 'POST' : 'GET',
  headers: { 'X-Launcher-Key': 'lk-test', 'X-Authentik-Email': 'admin@acme.example', 'X-Authentik-Groups': 'app-crm|admins', 'Content-Type': 'application/json', ...headers },
  body: body ? JSON.stringify(body) : undefined,
});

test('the launcher route needs the launcher key and a workspace admin', async () => {
  assert.equal((await page(null, { 'X-Launcher-Key': 'wrong' })).status, 403);
  const r = await page(null, { 'X-Authentik-Groups': 'app-crm|app-assistant' });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error, 'not_admin');
});

test('the launcher route reads, saves on the shown version, refuses bad values, and undoes', async () => {
  const g = await (await page()).json();
  assert.equal(g.ok, true);
  assert.equal(g.version, 0);
  assert.equal(g.topics.team.fields.sellers.item.kind, 'record');
  const s = await (await page({ topic: 'flows', values: { stalled_deals: 'trial' }, base_version: 0 })).json();
  assert.deepEqual([s.ok, s.version], [true, 1]);
  const stale = await page({ topic: 'flows', values: { stalled_deals: 'on' }, base_version: 0 });
  assert.equal(stale.status, 400);
  assert.match((await stale.json()).message, /while you were editing/);
  const bad = await (await page({ topic: 'calls', values: { start: '25:00' }, base_version: 1 })).json();
  assert.match(bad.message, /calls\.start/);
  const u = await (await page({ undo: 1, base_version: 1 })).json();
  assert.equal(u.version, 2);
  const after = await (await page()).json();
  assert.equal(after.topics.flows.fields.stalled_deals.value, null);
  assert.equal(after.history[0].via, 'page');
  const log = fs.readFileSync(path.join(data, `audit-${new Date().toISOString().slice(0, 7)}.jsonl`), 'utf8');
  assert.match(log, /"tool":"sales_setup_page"/);
});

test('the MCP host does not serve the launcher route without the key', async () => {
  assert.equal((await fetch(base + '/launcher/sales-setup')).status, 403);
});

test('a record kept in the old folder is copied to the new one once, with its history', () => {
  const oldDir = tmp();
  const dir = path.join(tmp(), 'not-made-yet');
  fs.writeFileSync(path.join(oldDir, 'sales-setup.json'), JSON.stringify({ version: 3, topics: { team: { sellers: [{ email: 'ann@acme.example', time_zone: 'America/Chicago', hours: 'booking' }] } } }));
  fs.writeFileSync(path.join(oldDir, 'sales-setup-history.jsonl'), '{"version":3}\n');
  const s = makeSalesSetup({ dir, oldDir });
  assert.equal(s.read().version, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'sales-setup-history.jsonl'), 'utf8'), '{"version":3}\n');
  // A newer record in the new folder isn't written over.
  fs.writeFileSync(path.join(dir, 'sales-setup.json'), JSON.stringify({ version: 4, topics: {} }));
  makeSalesSetup({ dir, oldDir });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sales-setup.json'), 'utf8')).version, 4);
});
