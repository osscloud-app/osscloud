// The link downloader: own-host links go to the app on the workspace
// network; every other private address is refused, at each redirect too.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchPublic, ownHosts, ownRoute } from '../lib/fetch-public.mjs';

const PATHS = [/^\/asset\/(?!\.+$)[\w:.-]+$/];

async function app(handler) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const own = [{ host: 'localhost', base: `http://127.0.0.1:${server.address().port}`, paths: PATHS }];
  return { seen, own, close: () => new Promise((r) => server.close(r)) };
}

test('an own-host link on an allowed path is fetched from the app with its public host', async (t) => {
  const a = await app((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="Overview.pdf"' });
    res.end('%PDF-1.4');
  });
  t.after(a.close);
  const got = await fetchPublic('https://localhost/asset/0f3c2a1e-acme?stream=0', { own: a.own });
  assert.equal(got.buffer.toString(), '%PDF-1.4');
  assert.equal(got.type, 'application/pdf');
  assert.equal(got.name, 'Overview.pdf');
  assert.equal(a.seen[0].url, '/asset/0f3c2a1e-acme?stream=0');
  assert.equal(a.seen[0].headers.host, 'localhost');
  assert.equal(a.seen[0].headers['x-forwarded-proto'], 'https');
});

test('a redirect from an own host to a private address is refused', async (t) => {
  const a = await app((req, res) => { res.writeHead(302, { Location: 'https://127.0.0.1/secret.pdf' }); res.end(); });
  t.after(a.close);
  await assert.rejects(fetchPublic('https://localhost/asset/1', { own: a.own }), /private network/);
  assert.equal(a.seen.length, 1);
});

test('a redirect from an own host to one of its paths that isn\'t listed is refused', async (t) => {
  const a = await app((req, res) => { res.writeHead(302, { Location: '/s/dashboard' }); res.end(); });
  t.after(a.close);
  await assert.rejects(fetchPublic('https://localhost/asset/1', { own: a.own }), /private network/);
  assert.equal(a.seen.length, 1);
});

test('a redirect between allowed own-host paths is followed', async (t) => {
  const a = await app((req, res) => {
    if (req.url === '/asset/old') { res.writeHead(301, { Location: 'https://localhost/asset/new' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    res.end('%PDF');
  });
  t.after(a.close);
  const got = await fetchPublic('https://localhost/asset/old', { own: a.own });
  assert.equal(got.name, 'new');
  assert.deepEqual(a.seen.map((s) => s.url), ['/asset/old', '/asset/new']);
});

test('other private addresses and own hosts off their listed paths are still refused', async (t) => {
  const a = await app((req, res) => { res.writeHead(200); res.end('x'); });
  t.after(a.close);
  for (const link of [
    'https://10.0.0.1/a.pdf', 'https://192.168.1.5/asset/1', 'https://127.0.0.1/asset/1',
    'https://localhost/s/login', 'https://localhost/asset/1/../../s/login', 'https://localhost/asset/%2e%2e/s',
    'https://localhost:8443/asset/1', 'https://localhost/asset/a/b',
  ]) {
    await assert.rejects(fetchPublic(link, { own: a.own }), /private network/, link);
  }
  await assert.rejects(fetchPublic('http://localhost/asset/1', { own: a.own }), /https/);
  assert.equal(a.seen.length, 0);
});

test('the own hosts come from the marketing host when it is set', () => {
  assert.deepEqual(ownHosts({}), []);
  const own = ownHosts({ MKT_HOST: 'marketing.acme.example' });
  assert.equal(own[0].host, 'marketing.acme.example');
  assert.equal(own[0].base, 'http://mautic-web:80');
  const at = (u) => !!ownRoute(new URL(u), own);
  assert.ok(at('https://marketing.acme.example/asset/3:product-overview'));
  assert.ok(at('https://Marketing.Acme.Example/media/files/overview.pdf'));
  assert.ok(!at('https://marketing.acme.example/s/assets'));
  assert.ok(!at('https://marketing.acme.example/api/assets/1'));
  assert.ok(!at('https://marketing.acme.example/media/files/a/../../s'));
  assert.ok(!at('https://other.acme.example/asset/1'));
});
