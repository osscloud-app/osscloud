// The workspace apps Deal rooms works with: the CRM (Twenty), Chat
// (Mattermost), Sign (Documenso) and Invoices (Invoice Ninja). Each is called
// on its internal Docker name with its public Host header, over node:http.
// An app without its key has no client, and what needs it stays off.

import http from 'node:http';

// One HTTP call: { status, headers, body } with JSON parsed when it is JSON.
export function httpCall({ method = 'GET', url, headers = {}, body, timeout = 30000, binary = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      method, host: u.hostname, port: u.port || 80, path: u.pathname + u.search,
      headers: { ...headers, ...(data ? { 'Content-Length': data.length } : {}) }, timeout,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 40 * 1024 * 1024) { req.destroy(new Error('answer too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let out = binary ? buf : buf.toString('utf8');
        if (!binary && /json/i.test(String(res.headers['content-type'] || ''))) {
          try { out = JSON.parse(out); } catch { /* text */ }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: out });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

export class AppError extends Error {
  constructor(message, status = 0, body = null) { super(message); this.status = status; this.body = body; }
}

// A client for one app: call(method, path, { json, body, query, headers, ok, binary }).
// Answers outside 2xx (and `ok`) throw an AppError.
export function client(send, { base, host, name, headers = {} }) {
  return async function call(method, path, opts = {}) {
    const q = opts.query ? '?' + new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
    const h = { Accept: 'application/json', ...headers, ...(opts.headers || {}) };
    if (host) Object.assign(h, { Host: host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': host });
    let body = opts.body;
    if (opts.json !== undefined) { body = JSON.stringify(opts.json); h['Content-Type'] = 'application/json'; }
    let res;
    try {
      res = await send({ method, url: base + path + (q === '?' ? '' : q), headers: h, body, timeout: opts.timeout, binary: opts.binary });
    } catch (e) {
      throw new AppError(`${name}: ${method} ${path} failed: ${e.message}`);
    }
    if ((res.status < 200 || res.status >= 300) && !(opts.ok || []).includes(res.status)) {
      const msg = res.body && typeof res.body === 'object' ? (res.body.message || (res.body.messages && res.body.messages[0]) || JSON.stringify(res.body).slice(0, 200)) : String(res.body || '').slice(0, 200);
      throw new AppError(`${name}: ${method} ${path} answered ${res.status}: ${msg}`, res.status, res.body);
    }
    return res;
  };
}

// The clients this workspace has keys for.
export function makeApps(env, send = httpCall) {
  const apps = {};
  const mk = (base, host, name, headers) => client(send, { base, host, name, headers });
  if (env.TWENTY_API_KEY) {
    apps.crm = { host: env.CRM_HOST, call: mk(env.ROOMS_CRM_URL || 'http://twenty-server:3000', env.CRM_HOST, 'CRM', { Authorization: 'Bearer ' + env.TWENTY_API_KEY }) };
  }
  if (env.ROOMS_CHAT_BOT_TOKEN && env.ROOMS_CHAT_TEAM) {
    apps.chat = {
      host: env.CHAT_HOST,
      team: env.ROOMS_CHAT_TEAM,
      token: env.ROOMS_CHAT_BOT_TOKEN,
      base: env.ROOMS_CHAT_URL || 'http://mattermost:8065',
      call: mk(env.ROOMS_CHAT_URL || 'http://mattermost:8065', env.CHAT_HOST, 'Chat', { Authorization: 'Bearer ' + env.ROOMS_CHAT_BOT_TOKEN }),
      // People's sidebar sections (a system admin's token; optional).
      admin: env.ROOMS_CHAT_SECTIONS_TOKEN ? mk(env.ROOMS_CHAT_URL || 'http://mattermost:8065', env.CHAT_HOST, 'Chat', { Authorization: 'Bearer ' + env.ROOMS_CHAT_SECTIONS_TOKEN }) : null,
    };
  }
  if (env.DOCUMENSO_API_TOKEN) {
    apps.sign = { host: env.SIGN_HOST, call: mk(env.ROOMS_SIGN_URL || 'http://documenso:3000', env.SIGN_HOST, 'Sign', { Authorization: env.DOCUMENSO_API_TOKEN }) };
  }
  if (env.INVOICENINJA_ADMIN_EMAIL && env.INVOICENINJA_ADMIN_PASSWORD) {
    apps.invoice = invoiceNinja(mk(env.ROOMS_INVOICE_URL || 'http://invoiceninja-nginx:80', env.INVOICE_HOST, 'Invoices', { 'X-Requested-With': 'XMLHttpRequest' }), env);
  }
  if (env.ROOMS_HELPDESK_TOKEN && env.ROOMS_HELPDESK_INBOX) {
    apps.helpdesk = { host: env.HELPDESK_HOST, inbox: Number(env.ROOMS_HELPDESK_INBOX), call: mk(env.ROOMS_HELPDESK_URL || 'http://helpdesk:9000', env.HELPDESK_HOST, 'Help desk', { Authorization: 'token ' + env.ROOMS_HELPDESK_TOKEN }) };
  }
  return apps;
}

// Invoice Ninja signs in with the admin account and keeps the API token for
// an hour; writes also send the password, as Invoice Ninja asks.
function invoiceNinja(call, env) {
  let token = null;
  let at = 0;
  async function signIn() {
    const { body } = await call('POST', '/api/v1/login', { json: { email: env.INVOICENINJA_ADMIN_EMAIL, password: env.INVOICENINJA_ADMIN_PASSWORD } });
    const cu = (body.data || []).find((d) => d.is_owner) || (body.data || [])[0];
    if (!cu || !cu.token || !cu.token.token) throw new AppError('Invoices: sign-in gave no API token');
    token = cu.token.token;
    at = Date.now();
  }
  async function api(method, path, opts = {}) {
    if (!token || Date.now() - at > 60 * 60_000) await signIn();
    const headers = () => ({ ...(opts.headers || {}), 'X-API-TOKEN': token, ...(method === 'GET' ? {} : { 'X-API-PASSWORD': env.INVOICENINJA_ADMIN_PASSWORD }) });
    let res = await call(method, path, { ...opts, headers: headers(), ok: [...(opts.ok || []), 401, 403] });
    if (res.status === 401 || res.status === 403) {
      await signIn();
      res = await call(method, path, { ...opts, headers: headers() });
    }
    return res;
  }
  return { host: env.INVOICE_HOST, call: api };
}
