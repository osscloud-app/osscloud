import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { apiUser } from '../setup/mautic-api.mjs';

// A Mautic that answers the roles and users calls and records each request;
// like Mautic behind the front door, it redirects a request not marked https.
function fakeMautic(users) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, host: req.headers.host, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
      const send = (s, b) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (req.headers['x-forwarded-proto'] !== 'https') { res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` }); return res.end(); }
      if (req.headers.authorization !== 'Basic ' + Buffer.from('admin:adminpw').toString('base64')) return send(401, { errors: [] });
      if (req.url.startsWith('/api/roles')) return send(200, { roles: { 1: { id: 1, name: 'Member', isAdmin: false }, 2: { id: 2, name: 'Administrator', isAdmin: true } } });
      if (req.url.startsWith('/api/users?')) return send(200, { users: Object.fromEntries(users.map((u) => [u.id, u])) });
      if (req.url === '/api/users/new' || /^\/api\/users\/\d+\/edit$/.test(req.url)) return send(200, { user: { id: 9 } });
      send(404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls, base: `http://127.0.0.1:${server.address().port}` })));
}

test('mautic-api is made as an Administrator when missing, with the public host and the admin login', async () => {
  const m = await fakeMautic([{ id: 3, username: 'someone' }]);
  try {
    const r = await apiUser({ base: m.base, host: 'mkt.acme.test', domain: 'acme.test', adminPassword: 'adminpw', apiPassword: 'apipw' });
    assert.equal(r, 'created');
    const made = m.calls.find((c) => c.url === '/api/users/new');
    assert.deepEqual(made.body, { username: 'mautic-api', firstName: 'Provisioning', lastName: 'n8n', email: 'mautic-api@acme.test', plainPassword: { password: 'apipw', confirm: 'apipw' }, role: 2, isPublished: true });
    assert.ok(m.calls.every((c) => c.host === 'mkt.acme.test'));
  } finally { m.server.close(); }
});

test('an existing mautic-api gets its password, role and published state set again', async () => {
  const m = await fakeMautic([{ id: 7, username: 'mautic-api' }]);
  try {
    assert.equal(await apiUser({ base: m.base, host: 'mkt.acme.test', domain: 'acme.test', adminPassword: 'adminpw', apiPassword: 'apipw' }), 'updated');
    assert.deepEqual(m.calls.at(-1), { method: 'PATCH', url: '/api/users/7/edit', host: 'mkt.acme.test', auth: m.calls.at(-1).auth, body: { plainPassword: { password: 'apipw', confirm: 'apipw' }, isPublished: true, role: 2 } });
  } finally { m.server.close(); }
});

test('a wrong admin password or a missing one is an error', async () => {
  const m = await fakeMautic([]);
  try {
    await assert.rejects(apiUser({ base: m.base, host: 'mkt.acme.test', domain: 'acme.test', adminPassword: 'nope', apiPassword: 'apipw' }), /-> 401/);
    await assert.rejects(apiUser({ base: m.base, host: 'mkt.acme.test', domain: 'acme.test', adminPassword: '', apiPassword: 'apipw' }), /are needed/);
  } finally { m.server.close(); }
});
