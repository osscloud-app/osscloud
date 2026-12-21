// The whole server as a process, against a fake Authentik: the sign-in
// handshake the AI apps do, the group gate, and the audit log.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keys, jwt, claims } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { privateKey, jwk } = keys();
const ISS = 'https://auth.acme.test/application/o/mcp/';
const GPT_ISS = 'https://auth.acme.test/application/o/mcp-chatgpt/';
let groups = ['app-assistant', 'app-crm'];

const ak = http.createServer((req, res) => {
  const out = (s, b) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (req.headers.host !== 'auth.acme.test') return out(400, { error: 'wrong host' });
  if (req.url === '/application/o/mcp/jwks/' || req.url === '/application/o/mcp-chatgpt/jwks/') return out(200, { keys: [jwk] });
  if (req.url === '/application/o/userinfo/') return out(200, { sub: 'u1', email: 'jane@acme.example', name: 'Jane Doe', groups });
  if (req.url === '/application/o/mcp/.well-known/openid-configuration') return out(200, { issuer: ISS, authorization_endpoint: 'https://auth.acme.test/application/o/authorize/' });
  if (req.url === '/application/o/mcp-chatgpt/.well-known/openid-configuration') return out(200, { issuer: GPT_ISS, authorization_endpoint: 'https://auth.acme.test/application/o/authorize/' });
  return out(404, {});
});

let srv;
let base;
const audit = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-'));
const token = () => jwt(privateKey, claims({ iss: ISS }));

test.before(async () => {
  await new Promise((r) => ak.listen(0, '127.0.0.1', r));
  const port = 18000 + Math.floor(Math.random() * 2000);
  srv = spawn(process.execPath, [path.join(here, '..', 'server.mjs')], {
    env: {
      PATH: process.env.PATH, PORT: String(port), MCP_HOST: 'mcp.acme.test', AUTH_HOST: 'auth.acme.test',
      AUTHENTIK_URL: `http://127.0.0.1:${ak.address().port}`, AUDIT_DIR: audit, COMPANY_NAME: 'Acme',
      TWENTY_API_KEY: 'tw', CRM_HOST: 'crm.acme.test', MCP_N8N_SECRET: 'sec', MCP_ALLOWED_ORIGINS: 'http://localhost:6274', MCP_AS_SHIM: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  base = `http://127.0.0.1:${port}`;
});
test.after(() => { srv.kill(); ak.close(); });

const rpc = (body, headers = {}, at = '/mcp') => fetch(base + at, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
  body: JSON.stringify(body),
});

test('protected resource metadata names the MCP URL and the sign-in server', async () => {
  const r = await (await fetch(base + '/.well-known/oauth-protected-resource')).json();
  assert.equal(r.resource, 'https://mcp.acme.test/mcp');
  assert.deepEqual(r.authorization_servers, ['https://mcp.acme.test']);
  const as = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, 'https://mcp.acme.test');
  assert.equal(as.authorization_endpoint, 'https://auth.acme.test/application/o/authorize/');
});

test('no token: 401 with where to sign in', async () => {
  const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'), 'Bearer resource_metadata="https://mcp.acme.test/.well-known/oauth-protected-resource"');
  const bad = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { Authorization: 'Bearer x.y.z' });
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('signed in: initialize, the initialized notification, tools for their apps only', async () => {
  const auth = { Authorization: 'Bearer ' + token() };
  const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test' } } }, auth)).json();
  assert.equal(init.result.serverInfo.title, 'Acme workspace');
  const note = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, auth);
  assert.equal(note.status, 202);
  const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, auth)).json();
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('crm_search') && names.includes('lookup_contact'));
  assert.ok(!names.some((n) => n.startsWith('helpdesk_')), 'no help desk key here, and no Help desk access');
});

test('a call is written to the audit log, and an app that\'s down is a readable error', async () => {
  const r = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'crm_search', arguments: { query: 'Globex' } } }, { Authorization: 'Bearer ' + token() })).json();
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /didn't answer/);
  // Waits up to 2 s for the call's audit line.
  let line;
  for (let i = 0; i < 40 && !line; i++) {
    const file = fs.readdirSync(audit).find((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f));
    const last = file && fs.readFileSync(path.join(audit, file), 'utf8').trim().split('\n').pop();
    if (last && JSON.parse(last).tool === 'crm_search') line = JSON.parse(last);
    else await new Promise((s) => setTimeout(s, 50));
  }
  assert.ok(line, 'an audit line for the call');
  assert.equal(line.user, 'jane@acme.example');
  assert.equal(line.tool, 'crm_search');
  assert.equal(line.ok, false);
});

test('a write is refused without the person\'s yes; with it, the yes is in the audit log', async () => {
  const args = { target_type: 'company', target_id: '11111111-1111-4111-8111-111111111111', title: 'Call', body: 'Called today' };
  const no = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'crm_add_note', arguments: args } }, { Authorization: 'Bearer ' + token() })).json();
  assert.equal(no.result.isError, true);
  assert.match(no.result.content[0].text, /needs the person's yes/);
  await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'crm_add_note', arguments: { ...args, user_reply: 'Yes, add it' } } }, { Authorization: 'Bearer ' + token() })).json();
  let line;
  for (let i = 0; i < 40 && !line; i++) {
    const file = fs.readdirSync(audit).find((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f));
    const last = file && fs.readFileSync(path.join(audit, file), 'utf8').trim().split('\n').pop();
    if (last && JSON.parse(last).tool === 'crm_add_note') line = JSON.parse(last);
    else await new Promise((s) => setTimeout(s, 50));
  }
  assert.ok(line, 'an audit line for the write');
  assert.equal(line.write, true);
  assert.equal(line.args.user_reply, 'Yes, add it');
  assert.equal(line.args.body, 'Called today');
});

test('each AI app has its own address, sign-in client and metadata', async () => {
  const r = await (await fetch(base + '/.well-known/oauth-protected-resource/chatgpt')).json();
  assert.equal(r.resource, 'https://mcp.acme.test/chatgpt');
  assert.deepEqual(r.authorization_servers, ['https://mcp.acme.test/chatgpt']);
  const as = await (await fetch(base + '/.well-known/oauth-authorization-server/chatgpt')).json();
  assert.equal(as.issuer, 'https://mcp.acme.test/chatgpt');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  for (const p of ['copilot', 'vscode']) {
    assert.equal((await (await fetch(base + '/.well-known/oauth-protected-resource/' + p)).json()).resource, 'https://mcp.acme.test/' + p);
  }
  assert.equal((await fetch(base + '/.well-known/oauth-protected-resource/other')).status, 404);

  const none = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {}, '/chatgpt');
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), 'Bearer resource_metadata="https://mcp.acme.test/.well-known/oauth-protected-resource/chatgpt"');

  const gpt = jwt(privateKey, claims({ iss: GPT_ISS, aud: 'mcp-chatgpt', jti: 'gpt' }));
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer ' + gpt }, '/chatgpt')).status, 200);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer ' + gpt })).status, 401, 'a ChatGPT token at Claude\'s address');
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer ' + token() }, '/chatgpt')).status, 401, 'a Claude token at ChatGPT\'s address');

  await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'crm_search', arguments: { query: 'Initech' } } }, { Authorization: 'Bearer ' + gpt }, '/chatgpt');
  let line;
  for (let i = 0; i < 40 && !line; i++) {
    const file = fs.readdirSync(audit).find((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f));
    const last = file && fs.readFileSync(path.join(audit, file), 'utf8').trim().split('\n').pop();
    if (last && JSON.parse(last).args.query === 'Initech') line = JSON.parse(last);
    else await new Promise((s) => setTimeout(s, 50));
  }
  assert.ok(line, 'an audit line for the call');
  assert.equal(line.via, 'ChatGPT');
});

test('without "AI assistant" in People: 403', async () => {
  groups = ['app-crm'];
  try {
    const r = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer ' + jwt(privateKey, claims({ iss: ISS, sub: 'u1', jti: 'other' })) });
    assert.equal(r.status, 403);
  } finally {
    groups = ['app-assistant', 'app-crm'];
  }
});

test('browser pages from other origins are refused; GET has no stream', async () => {
  assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(base + '/mcp')).status, 405);
  assert.equal((await fetch(base + '/anything')).status, 404);
});

test('the Social sign-in callback is off without the social profile', async () => {
  assert.equal((await fetch(base + '/social/callback?state=x&code=y')).status, 404);
});

test('the campaign task hook needs its key, takes JSON and logs each call', async () => {
  const key = crypto.createHmac('sha256', 'sec').update('crm-task-hook').digest('hex');
  const hook = (body, headers = {}) => fetch(base + '/hooks/crm-task', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
  assert.equal((await hook('{}')).status, 403);
  assert.equal((await hook('{}', { 'X-Hook-Key': key.slice(1) + 'x' })).status, 403);
  assert.equal((await hook('nope', { 'X-Hook-Key': key })).status, 400);
  assert.equal((await fetch(base + '/hooks/crm-task')).status, 404);
  const r = await hook(JSON.stringify({ email: 'pat@globex.example', title: 'Call 1' }), { 'X-Hook-Key': key });
  assert.equal(r.status, 502, 'the CRM is down here, so Email marketing tries again later');
  await new Promise((s) => setTimeout(s, 100));
  const file = fs.readdirSync(audit).find((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f));
  const line = JSON.parse(fs.readFileSync(path.join(audit, file), 'utf8').trim().split('\n').pop());
  assert.deepEqual([line.user, line.tool, line.ok, line.args.title], ['email campaign', 'crm_task_hook', false, 'Call 1']);
});
