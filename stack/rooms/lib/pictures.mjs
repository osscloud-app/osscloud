// Pictures for the AI tab: the images on pages linked in a request (listed
// for Claude, downloaded only when used) and AI pictures from OpenAI's image
// API. Both are saved as the room's own image files.

import { fetchPublic } from './fetch-public.mjs';

// A PNG, JPEG or WebP image's { w, h } in pixels from its first bytes, or
// null when they don't hold it.
export function imageSize(buf) {
  const type = imageType(buf.subarray(0, 16));
  try {
    if (type === 'image/png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (type === 'image/webp') {
      const chunk = buf.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
      if (chunk === 'VP8X') return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (type === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const m = buf[i + 1];
        if (m === 0xff) { i += 1; continue; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch { /* cut short */ }
  return null;
}

// A JPEG's EXIF orientation (1 when it has none).
export function jpegOrientation(buf) {
  let i = 2;
  while (i + 4 < buf.length && buf[i] === 0xff) {
    const m = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (m === 0xe1 && buf.subarray(i + 4, i + 10).toString('latin1') === 'Exif\0\0') {
      const t = i + 10;
      const le = buf.subarray(t, t + 2).toString('latin1') === 'II';
      const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = t + u32(t + 4);
      for (let k = 0, n = u16(ifd); k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (u16(e) === 0x0112) return u16(e + 8);
      }
      return 1;
    }
    if (m === 0xda) break;
    i += 2 + len;
  }
  return 1;
}

// The image type from a file's first bytes: PNG, JPEG or WebP.
export function imageType(head) {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}

// The https links in a request, at most 5.
export function linksIn(text) {
  const out = [];
  for (const m of String(text).matchAll(/https:\/\/[^\s<>"')\]]+/gi)) {
    const u = m[0].replace(/[.,;:!?]+$/, '');
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, 5);
}

const entities = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').trim();

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1].toLowerCase()] = entities(m[2] ?? m[3] ?? m[4]);
  return out;
}

// The largest candidate in a srcset.
function largest(srcset) {
  let best = '';
  let size = -1;
  for (const part of String(srcset || '').split(',')) {
    const [u, d = '1x'] = part.trim().split(/\s+/);
    const n = parseFloat(d) * (d.endsWith('x') ? 1000 : 1);
    if (u && n > size) { best = u; size = n; }
  }
  return best;
}

// Images on a page: [{ url, alt }], https only, no SVGs, icons or pixels.
export function pageImages(html, base) {
  const found = [];
  const add = (src, alt, a = {}) => {
    if (!src || /^data:/i.test(src)) return;
    let u;
    try { u = new URL(src, base); } catch { return; }
    if (u.protocol !== 'https:') return;
    if (/\.(svg|ico|gif)(\?|$)/i.test(u.pathname) || /(favicon|sprite|pixel|spacer|tracking|1x1)/i.test(u.href)) return;
    const w = Number(a.width || 0);
    const h = Number(a.height || 0);
    if ((w && w < 120) || (h && h < 80)) return;
    found.push({ url: u.href, alt: String(alt || '').slice(0, 200) });
  };
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if (/^(og:image|twitter:image)$/i.test(a.property || a.name || '')) add(a.content, 'Page preview image');
  }
  for (const m of html.matchAll(/<(img|source)\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    add(largest(a.srcset || a['data-srcset']) || a['data-src'] || a['data-lazy-src'] || a.src, a.alt || a.title, a);
  }
  for (const m of html.matchAll(/background(?:-image)?\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) add(entities(m[1]), '');
  const seen = new Set();
  return found.filter((x) => (seen.has(x.url) ? false : seen.add(x.url)));
}

// Images on the linked pages, numbered w1, w2... (at most 30), and the
// pages whose images couldn't be read.
export async function linkedImages(links, { fetch: get = fetchPublic, own = [] } = {}) {
  const images = [];
  const failed = [];
  for (const url of links) {
    try {
      const page = await get(url, { maxBytes: 3 * 1024 * 1024, timeout: 20000, own });
      if (!/html/i.test(page.type)) continue;
      for (const img of pageImages(page.buffer.toString('utf8'), url)) {
        if (images.length < 30 && !images.some((x) => x.url === img.url)) images.push({ id: `w${images.length + 1}`, ...img });
      }
    } catch (e) {
      failed.push({ url, why: e.message });
    }
  }
  return { images, failed };
}

// A downloaded image: { buffer, mime }, or an Error with a plain message.
export async function downloadImage(url, { maxBytes, fetch: get = fetchPublic, own = [] } = {}) {
  const r = await get(url, { maxBytes, timeout: 30000, own });
  const mime = imageType(r.buffer.subarray(0, 16));
  if (!mime) throw new Error('not a PNG, JPEG or WebP image');
  const raw = new URL(url).pathname.split('/').pop() || 'image';
  let name;
  try { name = decodeURIComponent(raw); } catch { name = raw; }
  return { buffer: r.buffer, mime, name };
}

const SHAPES = { wide: '1536x1024', tall: '1024x1536', square: '1024x1024' };

// One AI picture from OpenAI's image API: { buffer, mime }.
export async function aiPicture({ key, model, quality, prompt, shape, color, fetch: f = fetch, timeout = 150_000 }) {
  const text = [
    String(prompt).trim(),
    'A picture for a sales proposal web page.',
    color ? `Where it suits the picture, lean on colours that go with ${color}.` : '',
    'No text, letters, numbers, words, captions, signs, logos, brand marks, watermarks or user-interface elements anywhere in the picture.',
    'People shown look natural and act safely for the setting.',
  ].filter(Boolean).join('\n');
  const res = await f('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt: text, n: 1, size: SHAPES[shape] || SHAPES.wide, quality, output_format: 'jpeg', output_compression: 90 }),
    signal: AbortSignal.timeout(timeout),
  });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`OpenAI refused it: ${String((body && body.error && body.error.message) || `status ${res.status}`).slice(0, 200)}`);
  const b64 = body && body.data && body.data[0] && body.data[0].b64_json;
  if (!b64) throw new Error('OpenAI sent no picture');
  return { buffer: Buffer.from(b64, 'base64'), mime: 'image/jpeg', name: 'ai-picture.jpg' };
}

// The picture refs ("web:w3", "ai:2") used anywhere in a page.
export function refsIn(page) {
  const out = new Set();
  JSON.stringify(page, (_k, v) => { if (typeof v === 'string' && /^(web:w\d{1,2}|ai:[\w-]{1,20}|lib:[a-f0-9]{10})$/.test(v)) out.add(v); return v; });
  return [...out];
}

// The page with each ref swapped for a file id, or removed.
export function swapRefs(page, ids) {
  return JSON.parse(JSON.stringify(page, (_k, v) => (typeof v === 'string' && /^(web:w\d{1,2}|ai:[\w-]{1,20}|lib:[a-f0-9]{10})$/.test(v) ? (ids[v] || undefined) : v)));
}
