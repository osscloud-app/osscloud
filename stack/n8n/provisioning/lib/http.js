// HTTP for provisioning code, on top of n8n's own request helper
// (this.helpers.httpRequest inside a Code node). Apps are called on their
// internal Docker names; `host` is the public name the app expects in the Host
// header (several build URLs or pick a site from it), and X-Forwarded-Proto
// tells them the visitor used HTTPS.
//
// Runs both inside n8n (loaded by stack/n8n/provisioning/load.js) and under
// plain Node for the tests, so it uses no globals beyond plain JavaScript.

class HttpError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Shorten a response body for an error message (never the request).
function snippet(body) {
  let s = typeof body === 'string' ? body : JSON.stringify(body);
  s = (s || '').replace(/\s+/g, ' ').trim();
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

// n8n runs Code nodes in a task runner, which hands each helper call to n8n
// as JSON: a Buffer body would reach the app as the text
// {"type":"Buffer","data":[…]}, and a binary response comes back in that
// same shape. So a binary body (an upload) goes out through Node's own http
// module (allowed in stack/n8n.yaml, NODE_FUNCTION_ALLOW_BUILTIN), to the
// app's internal http:// address only, and so does a binary download (see
// `send` below). A binary response in the runner's JSON shape is still
// turned back into a Buffer.
const INTERNAL = /^http:\/\/([a-z0-9.-]+)(?::(\d+))?(\/[^#]*)?$/i;
function nodeRequest(o) {
  const m = INTERNAL.exec(o.url);
  if (!m) return Promise.reject(new Error('uploads go to an internal http:// address only'));
  const http = require('http');
  return new Promise((resolve, reject) => {
    const req = http.request({
      method: o.method,
      hostname: m[1],
      port: m[2] ? Number(m[2]) : 80,
      path: m[3] || '/',
      headers: o.body ? { ...o.headers, 'Content-Length': o.body.length } : o.headers,
      timeout: o.timeout || 30000,
      agent: false, // a connection of its own, closed afterwards
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ statusCode: res.statusCode, headers: res.headers, body: o.encoding === 'arraybuffer' ? buf : buf.toString('utf8') });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(o.body);
  });
}
const revive = (b) => (b && !Buffer.isBuffer(b) && b.type === 'Buffer' && Array.isArray(b.data) ? Buffer.from(b.data) : b);

function query(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

// client(request, {base, host, headers}) -> call(method, path, opts)
//   request: async (options) => {statusCode, headers, body} (n8n's helper or a test fake)
//   opts: {query, json, form, body, headers, ok: [statuses] | 'any', redirect: false,
//          binary: true (the response body comes back as a Buffer)}
// Returns {status, headers, body}. Throws HttpError unless the status is 2xx
// or listed in opts.ok.
function client(request, { base, host, headers = {}, name = 'app' }) {
  return async function call(method, path, opts = {}) {
    const h = { Accept: 'application/json', ...headers, ...(opts.headers || {}) };
    if (host) {
      h.Host = host;
      h['X-Forwarded-Proto'] = 'https';
      h['X-Forwarded-Host'] = host;
    }
    const options = {
      method,
      url: base + path + query(opts.query),
      headers: h,
      returnFullResponse: true,
      ignoreHttpStatusErrors: true,
      disableFollowRedirect: opts.redirect === false,
      timeout: opts.timeout || 30000,
    };
    if (opts.binary) options.encoding = 'arraybuffer';
    if (opts.json !== undefined) {
      options.body = opts.json;
      options.json = true;
      h['Content-Type'] = 'application/json';
    } else if (opts.form !== undefined) {
      options.body = query(opts.form).slice(1);
      h['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.body !== undefined) {
      options.body = opts.body;
    }
    // Binary bodies and binary answers don't go through n8n's helper (above).
    // Tests pass their fake as request.binary too.
    const send = Buffer.isBuffer(options.body) || opts.binary ? (request.binary || nodeRequest) : request;
    let res;
    try {
      res = await send(options);
    } catch (e) {
      throw new HttpError(`${name}: ${method} ${path} failed: ${e.message}`, 0, null);
    }
    let body = res.body;
    if (opts.binary && body && !Buffer.isBuffer(body)) body = Buffer.from(revive(body));
    if (typeof body === 'string' && body && /json/i.test(String((res.headers || {})['content-type'] || ''))) {
      try { body = JSON.parse(body); } catch (e) { /* leave as text */ }
    }
    const status = res.statusCode;
    const ok = opts.ok === 'any' || (status >= 200 && status < 300) || (opts.ok || []).includes(status);
    if (!ok) throw new HttpError(`${name}: ${method} ${path} -> ${status} ${snippet(body)}`, status, body);
    return { status, headers: res.headers || {}, body };
  };
}

module.exports = { client, query, HttpError, snippet, nodeRequest };
