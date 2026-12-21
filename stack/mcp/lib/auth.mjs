// Sign-in for the workspace MCP server. Authentik is the
// OAuth server: each AI app gets an access token from its own provider and
// sends it with every call. Checked here:
//   1. the JWT's signature (RS256, Authentik's JWKS), issuer, audience and
//      expiry, locally;
//   2. Authentik's userinfo with that token, which also refuses a token whose
//      person was deactivated or signed out. It gives their groups (profile
//      scope). Cached per token for at most a minute.
// No npm dependencies: node:crypto only.

import crypto from 'node:crypto';
import { request as net } from './net.mjs';

const b64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export class AuthError extends Error {}

// opts: issuer (https://<auth host>/application/o/mcp/), clientId,
// authentik (internal base URL), authHost (public name for the Host header),
// request (lib/net.mjs; a fake in tests), now (ms, for tests).
export function makeAuth({ issuer, clientId, authentik, authHost, request = net, now = () => Date.now() }) {
  const slug = new URL(issuer).pathname; // /application/o/mcp/
  let keys = null;
  let keysAt = 0;
  const seen = new Map(); // sha(token) -> { user, until }

  async function get(path, headers = {}) {
    const res = await request({
      url: authentik + path,
      headers: { Host: authHost, 'X-Forwarded-Proto': 'https', Accept: 'application/json', ...headers },
      timeout: 8000,
    });
    let body = null;
    try { body = JSON.parse(res.text); } catch { /* not JSON */ }
    return { status: res.status, body };
  }

  async function jwks(force) {
    // Refetch at most once a minute (a new kid after a key rotation).
    if (keys && !force && now() - keysAt < 10 * 60_000) return keys;
    if (keys && force && now() - keysAt < 60_000) return keys;
    const r = await get(slug + 'jwks/');
    if (r.status !== 200 || !r.body || !Array.isArray(r.body.keys)) throw new Error(`Authentik JWKS: ${r.status}`);
    keys = r.body.keys;
    keysAt = now();
    return keys;
  }

  async function verifyJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3) throw new AuthError('not a JWT');
    let header, claims;
    try {
      header = JSON.parse(b64url(parts[0]).toString('utf8'));
      claims = JSON.parse(b64url(parts[1]).toString('utf8'));
    } catch { throw new AuthError('unreadable token'); }
    if (header.alg !== 'RS256') throw new AuthError('unexpected token algorithm');
    let jwk = (await jwks(false)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await jwks(true)).find((k) => k.kid === header.kid);
    if (!jwk) throw new AuthError('unknown signing key');
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, b64url(parts[2]));
    if (!ok) throw new AuthError('bad signature');
    const t = Math.floor(now() / 1000);
    if (claims.iss !== issuer) throw new AuthError('token from another issuer');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(clientId)) throw new AuthError('token for another app');
    if (typeof claims.exp !== 'number' || claims.exp <= t) throw new AuthError('token expired');
    if (typeof claims.nbf === 'number' && claims.nbf > t + 60) throw new AuthError('token not valid yet');
    return claims;
  }

  return {
    // -> { sub, email, name, username, groups } or throws AuthError
    async check(authorization) {
      const m = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/.exec(String(authorization || ''));
      if (!m) throw new AuthError('no token');
      const token = m[1];
      const id = sha(token);
      const hit = seen.get(id);
      if (hit && hit.until > now()) return hit.user;
      const claims = await verifyJwt(token);
      const r = await get('/application/o/userinfo/', { Authorization: 'Bearer ' + token });
      if (r.status === 401 || r.status === 403) throw new AuthError('signed out');
      if (r.status !== 200 || !r.body) throw new Error(`Authentik userinfo: ${r.status}`);
      const u = r.body;
      if (u.sub !== claims.sub) throw new AuthError('token and userinfo disagree');
      const user = {
        sub: u.sub,
        email: String(u.email || '').toLowerCase(),
        name: u.name || u.preferred_username || u.email || 'someone',
        username: u.preferred_username || '',
        groups: Array.isArray(u.groups) ? u.groups.map(String) : [],
      };
      if (!user.email) throw new AuthError('no email on this account');
      seen.set(id, { user, until: Math.min(claims.exp * 1000, now() + 60_000) });
      if (seen.size > 500) for (const [k, v] of seen) if (v.until <= now()) seen.delete(k);
      return user;
    },
    // Authentik's discovery document, for the optional metadata shim.
    async discovery() {
      const r = await get(slug + '.well-known/openid-configuration');
      if (r.status !== 200 || !r.body) throw new Error(`Authentik discovery: ${r.status}`);
      return r.body;
    },
  };
}

// What a person may use, from their Authentik groups (the app registry in
// stack/authentik/blueprints/stack-provisioning.yaml). Workspace admins
// (admins, authentik Admins) count as members and admins of every app, as
// they do at the Caddy gates. Automations (n8n), People and the sales setup
// are admin-only.
export const ADMIN_ONLY = new Set(['flows', 'people', 'sales']);

export function access(groups) {
  const g = new Set(groups || []);
  const wsAdmin = g.has('admins') || g.has('authentik Admins');
  return {
    wsAdmin,
    connect: wsAdmin || g.has('app-assistant') || g.has('app-assistant-admin'),
    member: (app) => (ADMIN_ONLY.has(app) ? wsAdmin : wsAdmin || g.has(`app-${app}`) || g.has(`app-${app}-admin`)),
    admin: (app) => wsAdmin || (!ADMIN_ONLY.has(app) && g.has(`app-${app}-admin`)),
  };
}
