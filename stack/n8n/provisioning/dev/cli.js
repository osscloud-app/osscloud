#!/usr/bin/env node
// Run provisioning steps outside n8n, against a live workspace, to develop
// and debug adapters. Runs in a container on the workspace's network (the
// apps are only reachable there), e.g. with the provisioning folder mounted:
//   docker run --rm -i --network <project>_default -v "$PWD/stack/n8n/provisioning:/p:ro" \
//     node:24-alpine node /p/dev/cli.js - list mattermost < settings.json
//
//   node dev/cli.js <settings.json> list <adapter>
//   node dev/cli.js <settings.json> ensure <adapter> '<person json>' ['<account json>']
//   node dev/cli.js <settings.json> deactivate <adapter> '<account json>'
//   node dev/cli.js <settings.json> plan            (what a full sync would do; changes nothing)
// <settings.json> may be "-" to read it from stdin.
//
// Never prints settings or tokens.

const fs = require('fs');
const http = require('node:http');
const https = require('node:https');
const { runAdapter } = require('../adapters.js');
const sync = require('../sync.js');

// n8n's this.helpers.httpRequest, as far as provisioning uses it. On
// node:http, which sends the Host header lib/http.js sets (fetch replaces it
// with the URL's host).
function send(method, url, headers, data, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error(`unsupported URL ${u.protocol}`));
    const req = (u.protocol === 'https:' ? https : http).request({
      method,
      host: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      headers: { ...headers, ...(data ? { 'Content-Length': data.length } : {}) },
      timeout,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 20 * 1024 * 1024) { req.destroy(new Error('answer too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function request(o) {
  let method = (o.method || 'GET').toUpperCase();
  let url = o.url;
  let headers = { ...(o.headers || {}) };
  const raw = o.body === undefined ? undefined : (o.json ? JSON.stringify(o.body) : o.body);
  let data = raw === undefined ? undefined : Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === 'string' ? raw : String(raw));
  let res;
  for (let hops = 0; ; hops++) {
    res = await send(method, url, headers, data, o.timeout || 30000);
    const location = res.headers.location;
    if (o.disableFollowRedirect || !location || ![301, 302, 303, 307, 308].includes(res.status)) break;
    if (hops >= 10) throw new Error('too many redirects');
    const next = new URL(location, url);
    if (next.origin !== new URL(url).origin) {
      // Another server: drop the Host, forwarded-host, cookie and auth headers.
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(host|x-forwarded-host|cookie|authorization)$/i.test(k)));
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      data = undefined;
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^content-(type|length)$/i.test(k)));
    }
    url = next.href;
  }
  // res.headers is node:http's: lower-case names, set-cookie always an array.
  let body = res.text;
  if (/json/i.test(String(res.headers['content-type'] || ''))) {
    try { body = JSON.parse(res.text); } catch (e) { /* text */ }
  }
  if (!o.ignoreHttpStatusErrors && res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return o.returnFullResponse ? { statusCode: res.status, headers: res.headers, body } : body;
}

async function main() {
  const [settingsPath, cmd, ...args] = process.argv.slice(2);
  if (!settingsPath || !cmd) {
    console.error('usage: cli.js <settings.json> list|ensure|deactivate|plan ...');
    process.exit(2);
  }
  const settings = JSON.parse(fs.readFileSync(settingsPath === '-' ? 0 : settingsPath, 'utf8'));
  const deps = { settings, request };
  const show = (x) => console.log(JSON.stringify(x, null, 2));
  if (cmd === 'plan') {
    const planned = await sync.plan(null, [{ json: {} }], deps);
    const lists = [];
    for (const p of planned) {
      if (['calcom', 'documenso', 'kener', 'plane', 'twenty'].includes(p.json.adapter)) {
        lists.push({ json: { app: p.json.app, status: 'error', note: 'database adapter: only runs inside n8n' } });
        continue;
      }
      const [r] = await runAdapter(null, p.json.adapter, [p], deps);
      lists.push({ json: r });
    }
    const decided = sync.decide(planned, lists, deps).map((i) => i.json);
    show(decided.map((a) => (a.op === 'summary'
      ? { summary: { apps: a.apps, errors: a.errors, breakers: a.breakers } }
      : { app: a.app, op: a.op, reasons: a.reasons, who: (a.person && a.person.email) || (a.account && a.account.email) })));
    return;
  }
  const adapter = args[0];
  const item = { app: adapter, label: adapter, op: cmd };
  if (cmd === 'ensure') {
    item.person = JSON.parse(args[1]);
    item.account = args[2] ? JSON.parse(args[2]) : null;
    item.reasons = [item.account ? 'update' : 'create'];
  } else if (cmd === 'deactivate') {
    item.account = JSON.parse(args[1]);
  }
  const [r] = await runAdapter(null, adapter, [{ json: item }], deps);
  show(r);
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { request };
