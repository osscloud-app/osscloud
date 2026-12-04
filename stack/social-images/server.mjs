// Social images: branded cards and AI pictures in a branded frame, made
// from the workspace's brand (People > Branding), plus the brand voice for
// whoever writes posts. Internal only (social profile); every call but
// /healthz needs X-Render-Key. One process, no npm dependencies.
//
//   GET  /healthz
//   GET  /brand    -> { company, brand, voice, voice_prompt, picture_rules, ai_pictures, ai_left_today, kinds, sizes, styles }
//   POST /render   { kind, fields, sizes: [square|portrait|landscape], style?, ai_prompt?, format?, preview? }
//                  -> { kind, style, images: [{ size, width, height, type, data (base64) }], preview?, alt, ai_picture }
//
// Pages are screenshotted by Gotenberg (social-gotenberg). AI pictures come
// from OpenAI's image API when SOCIAL_OPENAI_API_KEY is set, at most one per
// call and AI_PICTURES_PER_DAY a day.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { SIZES, KINDS, STYLES, DEFAULT_STYLE, SECOND_STYLE, build, clean, altText } from './cards.mjs';
import { readVoice, voicePrompt } from './voice.mjs';
import { screenshot, aiPicture, pictureSize } from './render.mjs';

const IMAGE_TYPES = { png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml' };

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function makeService(env, { fetch: f = fetch, now = () => Date.now() } = {}) {
  const dir = env.BRAND_DIR || '/launcher-data/brand';
  const key = env.RENDER_KEY || '';
  const gotenberg = env.GOTENBERG_URL || 'http://social-gotenberg:3000';
  const openai = env.OPENAI_API_KEY || '';
  const model = env.OPENAI_IMAGE_MODEL || 'gpt-image-2';
  const quality = env.OPENAI_IMAGE_QUALITY || 'medium';
  const perDay = Math.max(0, Number(env.AI_PICTURES_PER_DAY ?? 20) || 0);
  const company = env.COMPANY_NAME || '';
  const rules = String(env.PICTURE_RULES || '').trim();
  const tz = env.TIME_ZONE || 'UTC';
  const used = { day: '', n: 0 };

  const json = (name) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; }
  };
  const today = () => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now())).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
  const left = () => {
    if (used.day !== today()) { used.day = today(); used.n = 0; }
    return openai ? Math.max(0, perDay - used.n) : 0;
  };

  // The logo (or icon) file named in brand.json, if it is there.
  function logoFile(brand) {
    for (const name of [brand && brand.logo, brand && brand.icon]) {
      if (typeof name !== 'string' || !/^(logo|icon)\.(png|webp|svg)$/.test(name)) continue;
      try {
        const data = fs.readFileSync(path.join(dir, name));
        return { name, data, type: IMAGE_TYPES[name.split('.').pop()] };
      } catch { /* missing */ }
    }
    return null;
  }

  function brandInfo() {
    const brand = json('brand.json');
    const voice = readVoice(json('voice.json'));
    return {
      company,
      brand: brand && brand.color ? { color: brand.color, font: brand.font || 'system', radius: brand.radius || 'rounded', logo: !!logoFile(brand) } : null,
      voice,
      voice_prompt: voicePrompt(voice, company),
      picture_rules: rules,
      ai_pictures: !!openai && perDay > 0,
      ai_left_today: left(),
      kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, { use: v.use, fields: v.fields, required: v.required, ai_picture: v.picture || 'no' }])),
      sizes: Object.fromEntries(Object.entries(SIZES).map(([k, [w, h]]) => [k, `${w}x${h}`])),
      styles: Object.fromEntries(Object.entries(STYLES).map(([k, v]) => [k, { use: v.use, usual_for: Object.keys(DEFAULT_STYLE).filter((x) => DEFAULT_STYLE[x] === k), second_for: Object.keys(SECOND_STYLE).filter((x) => SECOND_STYLE[x] === k) }])),
    };
  }

  async function render(req) {
    const kind = String(req.kind || '');
    if (!KINDS[kind]) throw new Refused(400, `kind must be one of: ${Object.keys(KINDS).join(', ')}`);
    const sizes = Array.isArray(req.sizes) && req.sizes.length ? [...new Set(req.sizes.map(String))] : ['square'];
    if (sizes.length > 3 || sizes.some((s) => !SIZES[s])) throw new Refused(400, `sizes must be some of: ${Object.keys(SIZES).join(', ')}`);
    let fields;
    try { fields = clean(kind, req.fields || {}); } catch (e) { throw new Refused(400, e.message); }
    const style = req.style == null || req.style === '' ? DEFAULT_STYLE[kind] : String(req.style);
    if (!STYLES[style]) throw new Refused(400, `style must be one of: ${Object.keys(STYLES).join(', ')}`);
    const format = req.format === 'png' ? 'png' : 'jpeg';
    const prompt = req.ai_prompt == null ? '' : String(req.ai_prompt).trim();
    const can = KINDS[kind].picture;
    if (prompt && !can) throw new Refused(400, `a ${kind} card has no AI picture; use picture or blog_cover`);
    if (can === 'required' && !prompt) throw new Refused(400, 'a picture card needs ai_prompt');
    if (prompt.length > 1000) throw new Refused(400, 'ai_prompt is too long (at most 1000 characters)');
    if (prompt && /\blogos?\b/i.test(prompt)) throw new Refused(400, 'Describe the picture without a logo: the company\'s real logo is added in the frame.');

    const brand = json('brand.json');
    const logo = logoFile(brand);
    // Every size is laid out before anything is paid for or rendered.
    let pages;
    try {
      pages = sizes.map((size) => build({ kind, fields, size, brand, company, logo, picture: prompt ? { name: 'picture.jpg' } : null, style }));
    } catch (e) {
      throw new Refused(400, e.message);
    }
    let picture = null;
    if (prompt) {
      if (!openai) throw new Refused(503, 'AI pictures are off in this workspace (no OpenAI key). Use a card instead.');
      if (left() < 1) throw new Refused(429, `Today's ${perDay} AI pictures are used up. Use a card, or try again tomorrow.`);
      used.n += 1;
      try {
        const p = await aiPicture({ key: openai, model, quality, prompt, size: pictureSize(sizes), color: brand && brand.color, rules, fetch: f });
        picture = { name: 'picture.jpg', ...p };
      } catch (e) {
        used.n -= 1;
        throw new Refused(e.status || 502, e.message);
      }
    }
    const assets = [logo, picture].filter(Boolean);
    const images = [];
    let preview;
    for (const [i, size] of sizes.entries()) {
      const page = pages[i];
      const data = await screenshot({ url: gotenberg, html: page.html, assets, width: page.width, height: page.height, format, fetch: f });
      images.push({ size, width: page.width, height: page.height, type: format === 'png' ? 'image/png' : 'image/jpeg', data: data.toString('base64') });
      if (i === 0 && req.preview) {
        const small = await screenshot({ url: gotenberg, html: page.html, assets, width: page.width, height: page.height, format: 'jpeg', quality: 70, scale: 0.5, fetch: f });
        preview = { type: 'image/jpeg', data: small.toString('base64') };
      }
    }
    return { kind, style, images, preview, alt: altText(kind, fields, prompt), ai_picture: !!picture };
  }

  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (!key || !same(String(req.headers['x-render-key'] || ''), key)) return send(res, 403, { error: 'forbidden' });
    if (url.pathname === '/brand' && req.method === 'GET') return send(res, 200, brandInfo());
    if (url.pathname === '/render' && req.method === 'POST') {
      let body;
      try {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > 64 * 1024) throw new Refused(413, 'request too large');
          chunks.push(c);
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch (e) {
        return send(res, e.status || 400, { error: 'bad_request', message: e.status ? e.message : 'Send JSON.' });
      }
      try {
        return send(res, 200, await render(body || {}));
      } catch (e) {
        if (!(e instanceof Refused)) console.error(new Date().toISOString(), 'render failed:', e.message);
        return send(res, e.status || 502, { error: 'refused', message: e instanceof Refused ? e.message : 'The image couldn\'t be made just now. Try again in a moment.' });
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  return { handle, render, brandInfo };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = makeService(process.env);
  const server = http.createServer((req, res) => {
    service.handle(req, res).catch((e) => {
      console.error(new Date().toISOString(), 'error:', e.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  });
  server.requestTimeout = 200_000;
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => console.log(new Date().toISOString(), `social images on :${port}; AI pictures ${process.env.OPENAI_API_KEY ? 'on' : 'off'}`));
}
