// Links (Shlink): make, find and change short links, read their clicks, and
// draw a QR image for one. For people with Links in People. Calls Shlink's
// REST API (v3) with LINKS_API_KEY.

import { str, limit, fail, clip } from './util.mjs';
import { IMAGES } from '../lib/rpc.mjs';
import { qrPng } from '../lib/qr.mjs';

const enc = encodeURIComponent;
const LINK = str('The short link (https://<short host>/<code>) or just its code', 300);
const tagList = (description) => ({ type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 10, description });
const httpUrl = (u) => /^https?:\/\/[^\s]+$/i.test(String(u || ''));

// "https://host/code", "host/code" or "code" -> { code, domain } (domain only when
// it isn't the default short host).
function parseLink(ctx, link) {
  const s = String(link || '').trim().replace(/^https?:\/\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (!s) throw fail('Name the short link or its code.');
  const cut = s.indexOf('/');
  if (cut < 0) return { code: s, domain: null };
  const host = s.slice(0, cut).toLowerCase();
  const code = s.slice(cut + 1);
  if (!code) throw fail(`${link} has no code after the host.`);
  return { code, domain: host === String(ctx.apps.links.shortHost || '').toLowerCase() ? null : host };
}
const dq = (domain) => (domain ? { domain } : {});

const show = (u) => ({
  short_url: u.shortUrl,
  long_url: u.longUrl,
  title: u.title || null,
  tags: u.tags || [],
  clicks: u.visitsSummary ? u.visitsSummary.nonBots : null,
  bot_clicks: u.visitsSummary ? u.visitsSummary.bots : null,
  created: u.dateCreated,
});

async function getLink(ctx, link) {
  const { code, domain } = parseLink(ctx, link);
  const r = await ctx.apps.links.call('GET', `/rest/v3/short-urls/${enc(code)}`, { query: dq(domain), ok: [404] });
  if (r.status === 404) throw fail(`There's no short link ${link}. links_find lists them.`);
  return { code, domain, url: r.body };
}

// Every visit (not bots) since `since`, newest first, up to 20 pages.
async function visits(ctx, path, since, extra = {}) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await ctx.apps.links.call('GET', path, { query: { ...extra, page, itemsPerPage: 500, excludeBots: 'true', startDate: new Date(since).toISOString() } });
    const v = (r.body && r.body.visits) || {};
    out.push(...(v.data || []));
    const p = v.pagination || {};
    if (!p.pagesCount || page >= p.pagesCount) break;
  }
  return out;
}

const top = (list, key, n = 10) => {
  const counts = new Map();
  for (const x of list) { const k = key(x) || '(none)'; counts.set(k, (counts.get(k) || 0) + 1); }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, clicks]) => ({ name, clicks }));
};
const refHost = (r) => {
  try { return new URL(r).hostname.replace(/^www\./, ''); } catch { return r ? clip(r, 80) : ''; }
};

export default [
  {
    name: 'links_create', app: 'links', write: true, title: 'Make a short link',
    description: 'Make a short link on the company\'s short-link host for a web address. Optional: a custom code (the part after the host, e.g. spring-sale), a title and tags (e.g. a campaign name). '
      + 'Without a custom code, the same address with the same tags gives back the link already made. Returns the short link; links_qr draws its QR image.',
    input: {
      properties: {
        long_url: str('The web address the short link opens (https://...)', 2000),
        code: str('Optional custom code: letters, digits and dashes', 60),
        title: str('Optional title shown in Links', 200),
        tags: tagList('Optional tags, e.g. the campaign or where the link is used (flyer, booth, email)'),
      },
      required: ['long_url'],
    },
    async run({ long_url, code, title, tags }, ctx) {
      if (!httpUrl(long_url)) throw fail('The address must start with https:// (or http://).');
      if (code && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(code)) throw fail('A custom code may have only letters, digits, dashes and underscores.');
      const body = { longUrl: long_url, ...(code ? { customSlug: code } : { findIfExists: true }), ...(title ? { title } : {}), ...(tags && tags.length ? { tags } : {}) };
      const r = await ctx.apps.links.call('POST', '/rest/v3/short-urls', { json: body, ok: [400] });
      if (r.status === 400) {
        const b = r.body || {};
        if (/slug/i.test(`${b.type} ${b.detail}`)) throw fail(`The code ${code} is already used. Pick another, or leave it out for a random one.`);
        throw fail(`Links refused that: ${b.detail || b.title || 'bad request'}`);
      }
      return { link: show(r.body) };
    },
  },
  {
    name: 'links_find', app: 'links', title: 'Find short links',
    description: 'List short links, newest first, with their clicks (people, not bots). Search by words in the address, code or title, or by a tag (e.g. a social campaign or a network: x, facebook, instagram, linkedin).',
    input: {
      properties: {
        search: str('Words in the long address, the code or the title', 200),
        tag: str('Only links with this tag', 60),
        limit: limit(50),
      },
    },
    async run({ search, tag, limit: n = 20 }, ctx) {
      const query = { itemsPerPage: n, orderBy: 'dateCreated-DESC', ...(search ? { searchTerm: search } : {}), ...(tag ? { 'tags[]': tag } : {}) };
      const r = await ctx.apps.links.call('GET', '/rest/v3/short-urls', { query });
      const s = (r.body && r.body.shortUrls) || {};
      return { links: (s.data || []).map(show), total: (s.pagination || {}).totalItems ?? null };
    },
  },
  {
    name: 'links_stats', app: 'links', title: 'Clicks on short links',
    description: 'Clicks (people, not bots) over the last days: for one short link, by day, by the site the click came from (referrer) and by country; '
      + 'or for a tag (e.g. a campaign), the same plus each link with that tag and its clicks, so social posts compare by network.',
    input: {
      properties: {
        link: LINK,
        tag: str('Instead of link: a tag', 60),
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'How many days back (default 30)' },
      },
    },
    async run({ link, tag, days = 30 }, ctx) {
      if (!link === !tag) throw fail('Give either link or tag.');
      const since = Date.now() - days * 864e5;
      let list; let head;
      if (link) {
        const { code, domain, url } = await getLink(ctx, link);
        list = await visits(ctx, `/rest/v3/short-urls/${enc(code)}/visits`, since, dq(domain));
        head = { link: show(url) };
      } else {
        list = await visits(ctx, `/rest/v3/tags/${enc(tag)}/visits`, since);
        const r = await ctx.apps.links.call('GET', '/rest/v3/short-urls', { query: { 'tags[]': tag, itemsPerPage: 100, orderBy: 'visits-DESC' } });
        head = { tag, links: (((r.body && r.body.shortUrls) || {}).data || []).map(show) };
      }
      return {
        ...head,
        days,
        clicks: list.length,
        by_day: top(list, (v) => String(v.date || '').slice(0, 10), days).sort((a, b) => a.name.localeCompare(b.name)),
        by_referrer: top(list, (v) => refHost(v.referer)),
        by_country: top(list, (v) => v.visitLocation && v.visitLocation.countryName),
      };
    },
  },
  {
    name: 'links_update', app: 'links', write: true, title: 'Change a short link',
    description: 'Change where a short link goes, its title or its tags. The short link itself stays the same, so it keeps working wherever it was posted or printed.',
    input: {
      properties: {
        link: LINK,
        long_url: str('The new web address it opens', 2000),
        title: str('New title', 200),
        tags: tagList('The new tags (replace the old ones)'),
      },
      required: ['link'],
    },
    async run({ link, long_url, title, tags }, ctx) {
      if (long_url === undefined && title === undefined && tags === undefined) throw fail('Say what to change: long_url, title or tags.');
      if (long_url !== undefined && !httpUrl(long_url)) throw fail('The address must start with https:// (or http://).');
      const { code, domain } = await getLink(ctx, link);
      const body = { ...(long_url !== undefined ? { longUrl: long_url } : {}), ...(title !== undefined ? { title } : {}), ...(tags !== undefined ? { tags } : {}) };
      const r = await ctx.apps.links.call('PATCH', `/rest/v3/short-urls/${enc(code)}`, { query: dq(domain), json: body });
      return { link: show(r.body) };
    },
  },
  {
    name: 'links_qr', app: 'links', title: 'QR image for a short link',
    description: 'Draw a QR image (PNG, black on white) for a short link, for flyers, signs and slides. Make the short link first (links_create), so its destination can change later without reprinting.',
    input: {
      properties: {
        link: LINK,
        size: { type: 'string', enum: ['small', 'medium', 'large'], description: 'small for screens, large for print (default medium)' },
      },
      required: ['link'],
    },
    async run({ link, size = 'medium' }, ctx) {
      const { url } = await getLink(ctx, link);
      const png = qrPng(url.shortUrl, { level: 'Q', scale: { small: 6, medium: 12, large: 24 }[size] || 12 });
      const out = { short_url: url.shortUrl, long_url: url.longUrl, image: `QR image below (${size}, PNG)` };
      out[IMAGES] = [{ data: png.toString('base64'), mimeType: 'image/png' }];
      return out;
    },
  },
];
