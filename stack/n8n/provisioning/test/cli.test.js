// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { request } = require('../dev/cli.js');
const { client } = require('../lib/http.js');

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('dev cli: the Host header reaches the app', async () => {
  const seen = [];
  const s = await serve((req, res) => {
    seen.push({ host: req.headers.host, url: req.url });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const res = await request({ url: s.base + '/x', headers: { Host: 'x.example' }, returnFullResponse: true });
    assert.equal(seen[0].host, 'x.example');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });

    // Through lib/http.js, as the adapters call it.
    const call = client(request, { base: s.base, host: 'chat.example.com' });
    await call('GET', '/api/v4/users', { query: { page: 0 } });
    assert.deepEqual(seen[1], { host: 'chat.example.com', url: '/api/v4/users?page=0' });
  } finally {
    await s.close();
  }
});

test('dev cli: JSON bodies, set-cookie as an array, redirects, status errors', async () => {
  const s = await serve((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/echo') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ method: req.method, type: req.headers['content-type'], got: JSON.parse(body), host: req.headers.host }));
      } else if (req.url === '/login') {
        res.statusCode = 303;
        res.setHeader('Location', '/home');
        res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/']);
        res.end();
      } else if (req.url === '/home') {
        res.end(`home ${req.method} ${req.headers.host}`);
      } else {
        res.statusCode = 404;
        res.end('nope');
      }
    });
  });
  try {
    const echo = await request({ method: 'POST', url: s.base + '/echo', headers: { Host: 'h.example', 'Content-Type': 'application/json' }, body: { n: 1 }, json: true, returnFullResponse: true });
    assert.deepEqual(echo.body, { method: 'POST', type: 'application/json', got: { n: 1 }, host: 'h.example' });

    const noFollow = await request({ method: 'POST', url: s.base + '/login', body: 'token=t', disableFollowRedirect: true, returnFullResponse: true, ignoreHttpStatusErrors: true });
    assert.equal(noFollow.statusCode, 303);
    assert.deepEqual(noFollow.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/']);

    const followed = await request({ method: 'POST', url: s.base + '/login', headers: { Host: 'h.example' }, body: 'token=t', returnFullResponse: true });
    assert.equal(followed.statusCode, 200);
    assert.equal(followed.body, 'home GET h.example');

    assert.equal(await request({ url: s.base + '/home' }), `home GET ${s.base.slice(7)}`);
    await assert.rejects(request({ url: s.base + '/missing' }), /HTTP 404/);
    const missing = await request({ url: s.base + '/missing', ignoreHttpStatusErrors: true, returnFullResponse: true });
    assert.equal(missing.statusCode, 404);
  } finally {
    await s.close();
  }
});
