// Test helpers: a signing key and JWTs like Authentik's, and a fake for the
// apps' HTTP (the `request` that stack/n8n/provisioning/lib/http.js calls).

import crypto from 'node:crypto';

export const ISSUER = 'https://auth.example.test/application/o/mcp/';

export function keys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  return { privateKey, jwk };
}

const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
export function jwt(privateKey, claims, header = {}) {
  const h = b64({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...header });
  const p = b64(claims);
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}
export const claims = (over = {}) => ({
  iss: ISSUER, aud: 'mcp', sub: 'u1', exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...over,
});

// fakeApps(routes): routes = { 'GET /rest/people': (opts) => body | {status, body} }
// Matches on method + path (no query). Records every call in .calls.
export function fakeRequest(routes) {
  const calls = [];
  async function request(o) {
    const u = new URL(o.url);
    const key = `${o.method} ${u.pathname}`;
    calls.push({ key, url: o.url, host: o.headers.Host, headers: o.headers, body: o.body, query: Object.fromEntries(u.searchParams) });
    const h = routes[key] || Object.entries(routes).find(([k]) => k.includes('*') && new RegExp('^' + k.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+') + '$').test(key))?.[1];
    if (!h) return { statusCode: 404, headers: {}, body: { error: 'no route ' + key } };
    const r = await h({ body: o.body, query: Object.fromEntries(u.searchParams), headers: o.headers });
    return r && r.status ? { statusCode: r.status, headers: {}, body: r.body } : { statusCode: 200, headers: {}, body: r };
  }
  request.calls = calls;
  request.binary = request;
  return request;
}

export const user = (groups, over = {}) => ({ sub: 'u1', email: 'jane@acme.example', name: 'Jane Doe', username: 'jane', via: 'Claude', groups, ...over });
