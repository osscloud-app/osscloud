// HTTP with node:http, which sends a given Host header as is (fetch replaces
// it with the URL's host): the apps and Authentik see their public names.
// Plain http only, on the workspace network.

import http from 'node:http';

// request({ method, url, headers, body, timeout }) -> { status, headers, text }
export function request({ method = 'GET', url, headers = {}, body, timeout = 20000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.protocol !== 'http:') return reject(new Error('only http:// inside the workspace'));
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const req = http.request({
      method,
      host: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      headers: { ...headers, ...(data ? { 'Content-Length': data.length } : {}) },
      timeout,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 12 * 1024 * 1024) { req.destroy(new Error('answer too large')); return; }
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
