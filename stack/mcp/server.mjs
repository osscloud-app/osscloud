// Workspace MCP server: lets an AI app (a custom connector in Claude,
// ChatGPT, Copilot Studio or VS Code) read and change data across this
// workspace's apps, as the person who signed in. One per workspace.
// One process, no npm dependencies, on the stock Node image.
//
//   POST /mcp, /chatgpt, /copilot, /vscode    MCP (Streamable HTTP, JSON
//                                             answers), one address per AI app
//   GET  /.well-known/oauth-protected-resource[/<app path>]
//                                             where to sign in (RFC 9728)
//   GET  /.well-known/oauth-authorization-server[/<app path>]
//                                             Authentik's metadata, only when
//                                             MCP_AS_SHIM=1 (if a client can't
//                                             find it at Authentik)
//   GET  /social/callback                     end of a person's TryPost sign-in
//                                             (behind Authentik at Caddy)
//   POST /hooks/crm-task                      a CRM task from an email campaign
//                                             step (Mautic, inside the workspace
//                                             network only; Caddy doesn't serve it)
//   GET|POST /launcher/sales-setup            the Sales tab of the launcher's
//                                             People page (through Caddy on the
//                                             launcher's host, with its key)
//   GET  /healthz
//
// Sign-in: one Authentik OAuth provider per AI app (stack-sso.yaml); a token
// is accepted only at its own app's address. Only people in app-assistant
// (or workspace admins) can connect; each sees only the tools of the apps
// People gives them (tools/index.mjs). Every call is written to the audit
// log, /data/audit-YYYY-MM.jsonl.

import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { makeAuth, access, AuthError } from './lib/auth.mjs';
import { handle } from './lib/rpc.mjs';
import { makeApps, HttpError } from './lib/apps.mjs';
import { TOOLS, visible } from './tools/index.mjs';
import { campaignTask } from './tools/crm.mjs';
import { overview, unanswered, SetupError } from './lib/sales-setup.mjs';

const env = process.env;
const PORT = Number(env.PORT || 8080);
const MCP_HOST = env.MCP_HOST;
const AUTH_HOST = env.AUTH_HOST;
const SHIM = env.MCP_AS_SHIM === '1';
const AUDIT_DIR = env.AUDIT_DIR || '/data';
// Browsers send Origin; the AI apps' servers don't. Allow only listed origins
// (e.g. the MCP Inspector while testing), against DNS-rebinding pages.
const ORIGINS = new Set(String(env.MCP_ALLOWED_ORIGINS || '').split(/[\s,]+/).filter(Boolean));
const PER_MINUTE = Number(env.MCP_CALLS_PER_MINUTE || 60);

const log = (...a) => console.log(new Date().toISOString(), ...a);
// Each AI app: its MCP address, its Authentik client ID (the provider's
// slug) and the name shown in the "via <name> for <person>" mark.
const AI_APPS = [
  { path: 'mcp', clientId: env.MCP_CLIENT_ID || 'mcp', via: 'Claude' },
  { path: 'chatgpt', clientId: 'mcp-chatgpt', via: 'ChatGPT' },
  { path: 'copilot', clientId: 'mcp-copilot', via: 'Copilot' },
  { path: 'vscode', clientId: 'mcp-vscode', via: 'VS Code' },
].map((a) => {
  const issuer = `https://${AUTH_HOST}/application/o/${a.clientId}/`;
  return {
    ...a,
    resource: `https://${MCP_HOST}/${a.path}`,
    metadata: `https://${MCP_HOST}/.well-known/oauth-protected-resource${a.path === 'mcp' ? '' : '/' + a.path}`,
    issuer,
    shimIssuer: a.path === 'mcp' ? `https://${MCP_HOST}` : `https://${MCP_HOST}/${a.path}`,
    auth: makeAuth({ issuer, clientId: a.clientId, authentik: env.AUTHENTIK_URL || 'http://authentik-server:9000', authHost: AUTH_HOST }),
  };
});
const byPath = new Map(AI_APPS.map((a) => [a.path, a]));
const apps = makeApps(env);
log(`apps set up: ${Object.keys(apps).join(', ') || 'none'}; ${TOOLS.length} tools in all${apps.marketing && apps.marketing.emailCheck ? '; email check on' : ''}`);

const company = env.COMPANY_NAME || 'this company';
const INFO = {
  name: 'oss-workspace',
  title: `${company} workspace`,
  version: '1.0.0',
  instructions: [
    `Tools for ${company}'s own apps: CRM, help desk, bookings, invoices, signing, projects, chat, email marketing, social media, tables, short links, meeting recordings (notetaker), status page and automations.`,
    'You act for the signed-in person and only see the apps they have.',
    'Look things up before changing them, and confirm with the person before any change: every tool that changes data takes their yes, word for word, as user_reply.',
    'Invoices, quotes, signing requests and marketing emails are made as drafts: give the person the link to check, then send or publish them in the app.',
    'Use lookup_contact first when asked about a customer.',
    'Tables: tables_list, then tables_describe before adding or changing records or fields, so names and select choices match. A field whose description starts with "AI:" is an AI column that Tables fills on its own.',
    'Social posts: social_draft saves drafts only. Show the exact text, channel and time before any approval, schedule or edit, and approve, schedule or change only what the person names in their reply.',
    'Before writing social posts, call social_brand and write in the company\'s brand voice. AI pictures cost money: make one only after the person agrees to the cost.',
    'Deal rooms: give the preview link after drafting or changing one, and publish only after the person says it is ready.',
    'Short links: for a QR image, make the short link first (links_create), then links_qr.',
    'Sales setup: show each proposed change\'s card, and confirm it only after the person says yes to it.',
  ].join(' '),
};

// --- helpers ------------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const buckets = new Map();
function allowed(key) {
  const t = Date.now();
  const b = buckets.get(key) || { n: 0, since: t };
  if (t - b.since > 60_000) { b.n = 0; b.since = t; }
  b.n += 1;
  buckets.set(key, b);
  if (buckets.size > 2000) for (const [k, v] of buckets) if (t - v.since > 60_000) buckets.delete(k);
  return b.n <= PER_MINUTE;
}

function audit(entry) {
  const file = `${AUDIT_DIR}/audit-${new Date().toISOString().slice(0, 7)}.jsonl`;
  fs.appendFile(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 }, (e) => {
    if (e) log('audit log write failed:', e.message);
  });
}

const challenge = (app, error) => ({
  'WWW-Authenticate': `Bearer resource_metadata="${app.metadata}"${error ? `, error="${error}"` : ''}`,
});

const resourceMetadata = (app) => ({
  resource: app.resource,
  authorization_servers: [SHIM ? app.shimIssuer : app.issuer],
  bearer_methods_supported: ['header'],
  scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
  resource_name: INFO.title,
});

// --- MCP ------------------------------------------------------------------------

async function mcp(req, res, app) {
  if (req.headers.origin && !ORIGINS.has(req.headers.origin)) return send(res, 403, { error: 'origin not allowed' });
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only (no server-sent event stream)' }, { Allow: 'POST' });

  let user;
  try {
    user = { ...(await app.auth.check(req.headers.authorization)), via: app.via };
  } catch (e) {
    if (e instanceof AuthError) {
      if (!allowed('ip:' + (req.headers['x-forwarded-for'] || req.socket.remoteAddress))) return send(res, 429, { error: 'too many requests' });
      return send(res, 401, { error: 'sign in first', detail: e.message }, challenge(app, req.headers.authorization ? 'invalid_token' : ''));
    }
    log('sign-in check failed:', e.message);
    return send(res, 503, { error: 'sign-in service unavailable, try again' });
  }
  const can = access(user.groups);
  if (!can.connect) {
    return send(res, 403, { error: 'The AI assistant isn\'t switched on for you in this workspace. Ask your workspace admin to give you "AI assistant" in People.' });
  }
  if (!allowed('user:' + user.sub)) return send(res, 429, { error: 'too many requests; wait a minute' }, { 'Retry-After': '60' });

  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  if (Array.isArray(msg)) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } });

  const tools = visible(can, apps);
  const ctx = {
    tools,
    info: INFO,
    async run(tool, args, extra = {}) {
      const started = Date.now();
      const logged = extra.user_reply === undefined ? args : { ...args, user_reply: extra.user_reply };
      try {
        const out = await tool.run(args, { user, can, apps });
        audit({ user: user.email, via: app.via, tool: tool.name, write: !!tool.write, args: logged, ok: true, ms: Date.now() - started });
        return out;
      } catch (e) {
        audit({ user: user.email, via: app.via, tool: tool.name, write: !!tool.write, args: logged, ok: false, error: e.message, ms: Date.now() - started });
        if (!e.userMessage) log(`${tool.name} failed for ${user.email}:`, e.message);
        if (e instanceof HttpError && !e.userMessage) {
          e.userMessage = e.status === 404 ? 'Not found in the app.'
            : e.status === 403 || e.status === 401 ? 'The app refused this (its key may need more access; tell your workspace admin).'
            : e.status >= 400 && e.status < 500 ? `The app refused this: ${e.message.split(' -> ')[1] || e.status}`
            : 'The app didn\'t answer. Try again in a moment.';
        }
        throw e;
      }
    },
  };
  const answer = await handle(msg, ctx);
  if (!answer) { res.writeHead(202); return res.end(); }
  if (msg.method === 'initialize') log(`connected: ${user.email} from ${app.via} (${tools.length} tools)`);
  return send(res, 200, answer);
}

// --- CRM tasks from email campaigns -----------------------------------------

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function crmTaskHook(req, res) {
  const hook = apps.crm && apps.crm.taskHook;
  if (!hook || !same(String(req.headers['x-hook-key'] || ''), hook.key)) return send(res, 403, { error: 'forbidden' });
  let d;
  try {
    d = JSON.parse(await readBody(req, 64 * 1024));
  } catch {
    return send(res, 400, { error: 'send JSON' });
  }
  const args = { email: d.email, contact_id: d.contact_id, title: d.title, campaign: d.campaign };
  try {
    const out = await campaignTask({ apps }, d);
    audit({ user: 'email campaign', tool: 'crm_task_hook', write: !!out.created, args, ok: true, out });
    return send(res, 200, out);
  } catch (e) {
    audit({ user: 'email campaign', tool: 'crm_task_hook', write: true, args, ok: false, error: e.message });
    log('campaign task failed:', e.message);
    return send(res, 502, { error: e.message });
  }
}

// --- sales setup page ------------------------------------------------------------
// Caddy adds the launcher key and the signed-in person's Authentik headers;
// only workspace admins get in. Saving here needs no separate confirmation.

const LAUNCHER_KEY = env.LAUNCHER_API_KEY || '';

async function salesSetupPage(req, res) {
  const no = (status, error, message) => send(res, status, { ok: false, error, message });
  if (!LAUNCHER_KEY || !same(String(req.headers['x-launcher-key'] || ''), LAUNCHER_KEY)) return no(403, 'forbidden', 'Forbidden.');
  const email = String(req.headers['x-authentik-email'] || '').toLowerCase();
  if (!email || !access(String(req.headers['x-authentik-groups'] || '').split('|')).wsAdmin) {
    return no(403, 'not_admin', 'Only workspace admins can see the sales setup.');
  }
  const store = apps.sales;
  if (req.method === 'GET') {
    const rec = store.read();
    return send(res, 200, {
      ok: true, version: rec.version, updated_at: rec.updated_at || null, updated_by: rec.updated_by || null,
      topics: overview(rec), unanswered: unanswered(rec), history: store.history(30),
    });
  }
  if (req.method !== 'POST') return no(405, 'method', 'GET or POST only.');
  let d;
  try {
    d = JSON.parse(await readBody(req, 64 * 1024));
  } catch {
    return no(400, 'bad_request', 'Send JSON.');
  }
  try {
    let out;
    if (d.undo !== undefined) {
      if (store.read().version !== d.base_version) throw new SetupError('Someone changed the setup while you were looking. Reload to see their change.');
      const p = store.undo({ version: d.undo, by: email, via: 'page' });
      out = p.change_id ? store.confirm({ change_id: p.change_id, by: email }) : { changes: [] };
    } else {
      out = store.change({ topic: d.topic, values: d.values, by: email, via: 'page', base_version: d.base_version });
    }
    audit({ user: email, tool: 'sales_setup_page', write: true, args: d, ok: true });
    return send(res, 200, { ok: true, version: out.version, changes: out.changes });
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
    audit({ user: email, tool: 'sales_setup_page', write: true, args: d, ok: false, error: e.message });
    return no(400, 'invalid', e.userMessage);
  }
}

// --- social sign-in callback ---------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(res, status, title, message) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>`
    + `<div style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.3rem">${esc(title)}</h1><p>${esc(message)}</p></div>`);
}

async function socialCallback(req, res, url) {
  if (!apps.social) return send(res, 404, 'not found');
  if (url.searchParams.get('error')) return page(res, 400, 'Not connected', 'Social wasn\'t authorized. Ask the assistant for a new link if you want to connect it.');
  try {
    const email = await apps.social.finish({
      state: url.searchParams.get('state'),
      code: url.searchParams.get('code'),
      email: req.headers['x-authentik-email'],
    });
    log(`social connected: ${email}`);
    audit({ user: email, tool: 'social_callback', write: true, ok: true });
    return page(res, 200, 'Social is connected', 'You can close this tab and go back to your AI chat.');
  } catch (e) {
    if (!e.userMessage) log('social sign-in failed:', e.message);
    return page(res, 400, 'Not connected', e.userMessage || 'Something went wrong. Ask the assistant for a new link.');
  }
}

// --- server -------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return send(res, 200, 'ok');
    const prm = /^\/\.well-known\/oauth-protected-resource(?:\/([a-z]+))?\/?$/.exec(url.pathname);
    if (prm && byPath.has(prm[1] || 'mcp')) {
      return send(res, 200, resourceMetadata(byPath.get(prm[1] || 'mcp')), { 'Access-Control-Allow-Origin': '*' });
    }
    const asm = /^\/\.well-known\/oauth-authorization-server(?:\/([a-z]+))?\/?$/.exec(url.pathname);
    if (SHIM && asm && byPath.has(asm[1] || 'mcp')) {
      // Authentik's own document, with its endpoints (sign-in still happens
      // at Authentik); only the issuer is this host, as RFC 8414 requires.
      const app = byPath.get(asm[1] || 'mcp');
      const d = await app.auth.discovery();
      return send(res, 200, { ...d, issuer: app.shimIssuer, code_challenge_methods_supported: ['S256'] }, { 'Access-Control-Allow-Origin': '*' });
    }
    const route = /^\/([a-z]+)\/?$/.exec(url.pathname);
    if (route && byPath.has(route[1])) return await mcp(req, res, byPath.get(route[1]));
    if (url.pathname === '/social/callback' && req.method === 'GET') return await socialCallback(req, res, url);
    if (url.pathname === '/hooks/crm-task' && req.method === 'POST') return await crmTaskHook(req, res);
    if (url.pathname === '/launcher/sales-setup') return await salesSetupPage(req, res);
    return send(res, 404, 'not found');
  } catch (e) {
    log('error:', e.message);
    if (!res.headersSent) send(res, 500, { error: 'internal error' });
  }
});

if (!MCP_HOST || !AUTH_HOST) {
  console.error('MCP_HOST and AUTH_HOST must be set');
  process.exit(1);
}
server.listen(PORT, () => log(`listening on :${PORT} for ${AI_APPS.map((a) => a.resource).join(', ')}`));
