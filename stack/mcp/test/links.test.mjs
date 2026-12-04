import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApps } from '../lib/apps.mjs';
import { visible } from '../tools/index.mjs';
import { IMAGES } from '../lib/rpc.mjs';
import { qrMatrix, qrPng, qrSvg } from '../lib/qr.mjs';
import { shortLinks, linkShortener, tagLinks } from '../lib/social.mjs';
import { access } from '../lib/auth.mjs';
import { fakeRequest, user } from './helpers.mjs';

const ENV = { COMPOSE_PROFILES: 'links', LINKS_HOST: 'links.acme.test', LINKS_SHORT_HOST: 'l.acme.test', LINKS_API_KEY: 'lk' };
const GROUPS = ['app-assistant', 'app-links'];

function setup(routes, groups = GROUPS, env = ENV) {
  const req = fakeRequest(routes);
  const apps = makeApps(env, req);
  const can = access(groups);
  const tools = visible(can, apps);
  const run = (name, args = {}) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`${name} isn't visible`);
    return t.run(args, { user: user(groups), can, apps });
  };
  return { req, run, tools: tools.map((t) => t.name) };
}
const url = (over = {}) => ({
  shortCode: 'Ab3xZ', shortUrl: 'https://l.acme.test/Ab3xZ', longUrl: 'https://acme.example/spring', title: 'Spring', tags: ['flyer'],
  dateCreated: '2027-05-01T10:00:00+00:00', visitsSummary: { total: 12, nonBots: 10, bots: 2 }, domain: null, ...over,
});

test('links: tools show only with Links in People, the links profile and a key', () => {
  assert.deepEqual(setup({}).tools.filter((n) => n.startsWith('links_')), ['links_create', 'links_find', 'links_stats', 'links_update', 'links_qr']);
  assert.ok(!setup({}, ['app-assistant']).tools.some((n) => n.startsWith('links_')));
  assert.ok(!setup({}, GROUPS, { ...ENV, COMPOSE_PROFILES: 'crm' }).tools.some((n) => n.startsWith('links_')));
  assert.ok(!setup({}, GROUPS, { ...ENV, LINKS_API_KEY: '' }).tools.some((n) => n.startsWith('links_')));
});

test('links_create: the key, findIfExists without a code, a custom code, a taken code', async () => {
  let n = 0;
  const { req, run } = setup({
    'POST /rest/v3/short-urls': ({ body }) => (body.customSlug === 'taken' ? { status: 400, body: { type: 'https://shlink.io/api/error/non-unique-slug', detail: 'Provided slug "taken" is already in use.' } } : url({ shortCode: `c${++n}` })),
  });
  const r = await run('links_create', { long_url: 'https://acme.example/spring', tags: ['flyer'] });
  assert.equal(r.link.short_url, 'https://l.acme.test/Ab3xZ');
  assert.equal(r.link.clicks, 10);
  const call = req.calls[0];
  assert.equal(call.headers['X-Api-Key'], 'lk');
  assert.equal(call.url, 'http://links:8080/rest/v3/short-urls');
  assert.deepEqual(call.body, { longUrl: 'https://acme.example/spring', findIfExists: true, tags: ['flyer'] });
  await run('links_create', { long_url: 'https://acme.example/spring', code: 'spring-sale', title: 'Spring' });
  assert.deepEqual(req.calls[1].body, { longUrl: 'https://acme.example/spring', customSlug: 'spring-sale', title: 'Spring' });
  await assert.rejects(run('links_create', { long_url: 'https://acme.example', code: 'taken' }), /code taken is already used/);
  await assert.rejects(run('links_create', { long_url: 'acme.example' }), /must start with https/);
  await assert.rejects(run('links_create', { long_url: 'https://acme.example', code: 'a b' }), /only letters/);
});

test('links_find: search and tag go to Shlink; clicks are people, not bots', async () => {
  const { req, run } = setup({ 'GET /rest/v3/short-urls': () => ({ shortUrls: { data: [url()], pagination: { totalItems: 1 } } }) });
  const r = await run('links_find', { search: 'spring', tag: 'flyer', limit: 5 });
  assert.deepEqual(r, { links: [{ short_url: 'https://l.acme.test/Ab3xZ', long_url: 'https://acme.example/spring', title: 'Spring', tags: ['flyer'], clicks: 10, bot_clicks: 2, created: '2027-05-01T10:00:00+00:00' }], total: 1 });
  assert.deepEqual(req.calls[0].query, { itemsPerPage: '5', orderBy: 'dateCreated-DESC', searchTerm: 'spring', 'tags[]': 'flyer' });
});

test('links_stats: one link by day, referrer and country; a tag lists its links; other hosts pass their domain', async () => {
  const visits = [
    { date: '2027-05-02T10:00:00+00:00', referer: 'https://www.facebook.com/', visitLocation: { countryName: 'France' } },
    { date: '2027-05-02T11:00:00+00:00', referer: 'https://t.co/x', visitLocation: { countryName: 'France' } },
    { date: '2027-05-03T09:00:00+00:00', referer: '', visitLocation: null },
  ];
  const { req, run } = setup({
    'GET /rest/v3/short-urls/Ab3xZ': () => url(),
    'GET /rest/v3/short-urls/Ab3xZ/visits': () => ({ visits: { data: visits, pagination: { pagesCount: 1 } } }),
    'GET /rest/v3/tags/spring/visits': () => ({ visits: { data: visits.slice(0, 2), pagination: { pagesCount: 1 } } }),
    'GET /rest/v3/short-urls': () => ({ shortUrls: { data: [url(), url({ shortCode: 'k2', shortUrl: 'https://l.acme.test/k2', tags: ['spring', 'x'] })] } }),
  });
  const r = await run('links_stats', { link: 'https://l.acme.test/Ab3xZ', days: 7 });
  assert.equal(r.clicks, 3);
  assert.deepEqual(r.by_day, [{ name: '2027-05-02', clicks: 2 }, { name: '2027-05-03', clicks: 1 }]);
  assert.deepEqual(r.by_referrer, [{ name: 'facebook.com', clicks: 1 }, { name: 't.co', clicks: 1 }, { name: '(none)', clicks: 1 }]);
  assert.deepEqual(r.by_country, [{ name: 'France', clicks: 2 }, { name: '(none)', clicks: 1 }]);
  const v = req.calls.find((c) => c.key === 'GET /rest/v3/short-urls/Ab3xZ/visits');
  assert.equal(v.query.excludeBots, 'true');
  assert.ok(v.query.startDate);
  assert.ok(!('domain' in v.query));
  const t = await run('links_stats', { tag: 'spring' });
  assert.equal(t.clicks, 2);
  assert.deepEqual(t.links.map((l) => l.short_url), ['https://l.acme.test/Ab3xZ', 'https://l.acme.test/k2']);
  await run('links_stats', { link: 'go.globex.example/Ab3xZ' });
  assert.equal([...req.calls].reverse().find((c) => c.key === 'GET /rest/v3/short-urls/Ab3xZ').query.domain, 'go.globex.example');
  await assert.rejects(run('links_stats', {}), /either link or tag/);
});

test('links_update: changes only what is named; a missing link says so', async () => {
  const { req, run } = setup({
    'GET /rest/v3/short-urls/Ab3xZ': () => url(),
    'GET /rest/v3/short-urls/nope': () => ({ status: 404, body: { title: 'Short URL not found' } }),
    'PATCH /rest/v3/short-urls/Ab3xZ': ({ body }) => url({ longUrl: body.longUrl }),
  });
  const r = await run('links_update', { link: 'Ab3xZ', long_url: 'https://acme.example/summer' });
  assert.equal(r.link.long_url, 'https://acme.example/summer');
  assert.deepEqual(req.calls.at(-1).body, { longUrl: 'https://acme.example/summer' });
  await assert.rejects(run('links_update', { link: 'nope', title: 'x' }), /no short link nope/);
  await assert.rejects(run('links_update', { link: 'Ab3xZ' }), /Say what to change/);
});

test('links_qr: a PNG of the short link', async () => {
  const { run } = setup({ 'GET /rest/v3/short-urls/Ab3xZ': () => url() });
  const r = await run('links_qr', { link: 'l.acme.test/Ab3xZ', size: 'small' });
  assert.equal(r.short_url, 'https://l.acme.test/Ab3xZ');
  const [img] = r[IMAGES];
  assert.equal(img.mimeType, 'image/png');
  const png = Buffer.from(img.data, 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const side = (qrMatrix('https://l.acme.test/Ab3xZ', 'Q').length + 8) * 6;
  assert.equal(png.readUInt32BE(16), side);
});

test('qr: sizes, finder patterns and format bits', () => {
  const m = qrMatrix('https://l.acme.test/Ab3xZ', 'M');
  assert.equal(m.length, 25);
  const finder = (x0, y0) => [0, 1, 2, 3, 4, 5, 6].map((y) => [0, 1, 2, 3, 4, 5, 6].map((x) => (m[y0 + y][x0 + x] ? 1 : 0)).join('')).join('/');
  const want = '1111111/1000001/1011101/1011101/1011101/1000001/1111111';
  assert.equal(finder(0, 0), want);
  assert.equal(finder(18, 0), want);
  assert.equal(finder(0, 18), want);
  assert.equal(m[25 - 8][8], true, 'the dark module');
  // Both copies of the format bits agree, carry level M and a valid BCH code.
  const at = (x, y) => (m[y][x] ? 1 : 0);
  const n = m.length;
  const one = []; const two = [];
  for (let i = 0; i < 15; i++) {
    one.push(i <= 5 ? at(8, i) : i === 6 ? at(8, 7) : i === 7 ? at(8, 8) : i === 8 ? at(7, 8) : at(14 - i, 8));
    two.push(i < 8 ? at(n - 1 - i, 8) : at(8, n - 15 + i));
  }
  assert.deepEqual(one, two);
  const bits = one.reduce((v, b, i) => v | (b << i), 0) ^ 0x5412;
  assert.equal(bits >>> 13, 0, 'level M');
  let rem = bits >>> 10;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  assert.equal(rem & 0x3ff, bits & 0x3ff);
  assert.equal(qrMatrix('https://example.com/' + 'a'.repeat(300), 'L').length % 4, 1);
  assert.match(qrSvg('hi'), /^<svg [^>]*viewBox="0 0 29 29"/);
  assert.throws(() => qrMatrix('x'.repeat(3000), 'H'), /too long/);
  assert.equal(qrPng('hi', { scale: 2 }).readUInt32BE(16), 58);
});

test('social shortLinks: each link a short link to the tagged address; Instagram bare; failures keep the tags', async () => {
  const calls = [];
  const links = { shortHost: 'l.acme.test', call: async (m, p, o) => { calls.push(o.json); return { body: { shortUrl: `https://l.acme.test/k${calls.length}` } }; } };
  const short = linkShortener(links);
  assert.deepEqual(await shortLinks('See https://acme.example/a.', { source: 'x', campaign: 'c1' }, short), { text: 'See https://l.acme.test/k1.', links: ['https://l.acme.test/k1'] });
  assert.deepEqual(calls[0], { longUrl: 'https://acme.example/a?utm_source=x&utm_medium=social&utm_campaign=c1', tags: ['social', 'x', 'c1'], findIfExists: true });
  assert.equal((await shortLinks('See https://acme.example/a', { source: 'instagram', campaign: 'c1' }, short)).text, 'See l.acme.test/k2');
  assert.equal((await shortLinks('Again https://l.acme.test/k1', { source: 'x', campaign: 'c1' }, short)).text, 'Again https://l.acme.test/k1');
  const broken = linkShortener({ shortHost: 'l.acme.test', call: async () => { throw new Error('down'); } });
  assert.equal((await shortLinks('See https://acme.example/a', { source: 'x', campaign: 'c1' }, broken)).text, 'See https://acme.example/a?utm_source=x&utm_medium=social&utm_campaign=c1');
  assert.deepEqual(await shortLinks('See https://acme.example/a', { source: 'x', campaign: 'c1' }, null), tagLinks('See https://acme.example/a', { source: 'x', campaign: 'c1' }));
  assert.equal(linkShortener(undefined), null);
});
