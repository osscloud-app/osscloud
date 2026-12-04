// The AI tab's link downloader: own-host links go to the app on the
// workspace network; other private addresses are refused, at each redirect too.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { fetchPublic } from '../lib/fetch-public.mjs';
import { linkedImages, downloadImage } from '../lib/pictures.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function app(handler) {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push({ url: req.url, headers: req.headers }); handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const own = [{ host: 'localhost', base: `http://127.0.0.1:${server.address().port}`, paths: [/^\/media\/images\/(?!\.+$)[\w.-]+$/] }];
  return { seen, own, close: () => new Promise((r) => server.close(r)) };
}

test('the rooms and assistant downloaders are the same code', () => {
  const body = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8').split('\n').slice(1).join('\n');
  assert.equal(body('../lib/fetch-public.mjs'), body('../../mcp/lib/fetch-public.mjs'));
});

test('an own-host image is fetched from the app with its public host', async (t) => {
  const a = await app((req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG); });
  t.after(a.close);
  const img = await downloadImage('https://localhost/media/images/team.png', { maxBytes: 1024, own: a.own });
  assert.equal(img.mime, 'image/png');
  assert.equal(img.name, 'team.png');
  assert.equal(a.seen[0].headers.host, 'localhost');
  assert.equal(a.seen[0].headers['x-forwarded-proto'], 'https');
});

test('an own-host redirect to a private address, other own-host paths and private addresses are refused', async (t) => {
  const a = await app((req, res) => { res.writeHead(302, { Location: 'https://10.1.2.3/x.png' }); res.end(); });
  t.after(a.close);
  await assert.rejects(fetchPublic('https://localhost/media/images/x.png', { own: a.own }), /private network/);
  for (const link of ['https://localhost/s/login', 'https://192.168.0.9/media/images/x.png', 'https://127.0.0.1/media/images/x.png']) {
    await assert.rejects(fetchPublic(link, { own: a.own }), /private network/, link);
  }
  assert.equal(a.seen.length, 1);
});

test('the AI tab passes the own hosts to the downloader', async () => {
  const own = [{ host: 'marketing.acme.example', base: 'http://marketing:80', paths: [] }];
  const got = [];
  const get = async (url, o) => { got.push(o.own); return url.endsWith('.png') ? { buffer: PNG, type: 'image/png' } : { buffer: Buffer.from('<img src="/a.png">'), type: 'text/html' }; };
  await linkedImages(['https://www.example.com/'], { fetch: get, own });
  await downloadImage('https://www.example.com/a.png', { fetch: get, own });
  assert.deepEqual(got, [own, own]);
});
