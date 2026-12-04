// tables-check: a Cloudflare Turnstile check in front of Tables' shared forms.
// One file, no npm dependencies, on the stock Node image.
//
// Caddy asks it (forward_auth) before:
//   GET  /share/<id>/view                  -> GET /check/page
//   POST /api/share/<id>/view/form-submit  -> GET /check/submit
//   POST /api/attachments/signature, /api/attachments/notify/<token>
//        with a Tea-Share-Id header        -> GET /check/upload
// and passes it /.oss-check/* (the check page and its calls).
//
//   GET  /check/page      200: no keys, a valid pass, or the view isn't a form;
//                         otherwise 302 to /.oss-check/?to=<page>
//   GET  /check/submit    200: no keys, or a valid pass with submits left; else 403
//   GET  /check/upload    200: no keys, or a valid pass with uploads left (each
//                         signature counts one); else 403
//   GET  /.oss-check/     the Turnstile page
//   POST /.oss-check/verify   {token}: checks it with Cloudflare, sets the pass cookie
//   GET  /.oss-check/status   {pass: true|false} for the cookie the browser sent
//   GET  /healthz
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const COOKIE = 'oss_form_pass';
export const PASS_SECONDS = 2 * 60 * 60;
export const PASS_SUBMITS = 10;
export const PASS_UPLOADS = 30;
const VIEW_CACHE_MS = 60 * 1000;
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const SHARE_PAGE = /^\/share\/([A-Za-z0-9_-]{1,64})\/view\/?(\?.*)?$/;

function cookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(json ? JSON.stringify(body) : body);
}

// A page to send the browser back to: only a shared view on this host.
export function safeTarget(to) {
  return typeof to === 'string' && SHARE_PAGE.test(to) ? to : null;
}

export function makeService({
  siteKey = '',
  secretKey = '',
  teableUrl = 'http://teable:3000',
  fetchImpl = fetch,
  now = () => Date.now(),
  signingKey = crypto.randomBytes(32),
  log = () => {},
} = {}) {
  const on = Boolean(siteKey && secretKey);
  // Pass id -> submits used. Entries go once their pass has expired.
  const used = new Map();
  const viewTypes = new Map();

  const sign = (data) => crypto.createHmac('sha256', signingKey).update(data).digest('base64url');

  function newPass() {
    const id = crypto.randomBytes(12).toString('base64url');
    const exp = Math.floor(now() / 1000) + PASS_SECONDS;
    return `${id}.${exp}.${sign(`${id}.${exp}`)}`;
  }

  // The pass in the request's cookie, if it's ours and unexpired: {id, exp}.
  function readPass(req) {
    const v = cookies(req.headers.cookie)[COOKIE];
    if (!v) return null;
    const [id, exp, mac] = v.split('.');
    if (!id || !exp || !mac) return null;
    const want = Buffer.from(sign(`${id}.${exp}`));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
    if (Number(exp) * 1000 <= now()) return null;
    return { id, exp: Number(exp) };
  }

  function prune() {
    const t = now() / 1000;
    for (const [id, u] of used) if (u.exp <= t) used.delete(id);
    for (const [id, v] of viewTypes) if (v.until <= now()) viewTypes.delete(id);
  }

  // 'form', 'other', or 'unknown' (password-protected, or Tables didn't answer).
  async function viewType(shareId) {
    const hit = viewTypes.get(shareId);
    if (hit && hit.until > now()) return hit.type;
    let type = 'unknown';
    try {
      const r = await fetchImpl(`${teableUrl}/api/share/${shareId}/view`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) type = (await r.json())?.view?.type === 'form' ? 'form' : 'other';
      else if (r.status === 404) type = 'other';
    } catch (e) {
      log(`view ${shareId}: ${e.message}`);
    }
    if (type !== 'unknown') viewTypes.set(shareId, { type, until: now() + VIEW_CACHE_MS });
    return type;
  }

  async function checkPage(req, res) {
    if (!on || readPass(req)) return send(res, 200, 'ok');
    const uri = req.headers['x-forwarded-uri'] || '';
    const m = SHARE_PAGE.exec(uri);
    if (!m) return send(res, 200, 'ok');
    if ((await viewType(m[1])) === 'other') return send(res, 200, 'ok');
    send(res, 302, 'check first', { Location: `/.oss-check/?to=${encodeURIComponent(uri)}` });
  }

  function checkSubmit(req, res) {
    if (!on) return send(res, 200, 'ok');
    const pass = readPass(req);
    const u = pass && (used.get(pass.id) || { n: 0, exp: pass.exp });
    if (!pass || u.n >= PASS_SUBMITS) {
      return send(res, 403, { status: 403, code: 'validation_error', message: 'Please reload this page to confirm you are a person, then send the form again.' });
    }
    u.n += 1;
    used.set(pass.id, u);
    send(res, 200, 'ok');
  }

  function checkUpload(req, res) {
    if (!on) return send(res, 200, 'ok');
    const pass = readPass(req);
    const u = pass && (used.get(pass.id) || { n: 0, exp: pass.exp });
    const signing = /^\/api\/attachments\/signature\/?(\?|$)/.test(req.headers['x-forwarded-uri'] || '');
    if (!pass || (signing && (u.up || 0) >= PASS_UPLOADS)) {
      return send(res, 403, { status: 403, code: 'validation_error', message: 'Please reload this page to confirm you are a person, then add the file again.' });
    }
    if (signing) {
      u.up = (u.up || 0) + 1;
      used.set(pass.id, u);
    }
    send(res, 200, 'ok');
  }

  async function verify(req, res) {
    if (!on) return send(res, 404, { ok: false });
    let token;
    try { token = JSON.parse(await readBody(req)).token; } catch { return send(res, 400, { ok: false }); }
    if (typeof token !== 'string' || !token || token.length > 2048) return send(res, 400, { ok: false });
    let result = {};
    try {
      const body = { secret: secretKey, response: token, idempotency_key: crypto.randomUUID() };
      const ip = req.headers['x-oss-client-ip'];
      if (ip) body.remoteip = ip;
      const r = await fetchImpl(SITEVERIFY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      result = await r.json();
    } catch (e) {
      log(`siteverify: ${e.message}`);
      return send(res, 502, { ok: false });
    }
    if (result.success !== true) {
      log(`check failed: ${(result['error-codes'] || []).join(',') || 'no reason'}`);
      return send(res, 403, { ok: false });
    }
    send(res, 200, { ok: true }, {
      'Set-Cookie': `${COOKIE}=${newPass()}; Path=/; Max-Age=${PASS_SECONDS}; HttpOnly; Secure; SameSite=None; Partitioned`,
    });
  }

  function page(req, res, url) {
    const to = safeTarget(url.searchParams.get('to'));
    if (!on || !to) return send(res, 404, 'Not found');
    const nonce = crypto.randomBytes(16).toString('base64');
    send(res, 200, pageHtml({ siteKey, to, nonce }), {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'`,
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p === '/healthz') return send(res, 200, { ok: true, check: on });
      if (req.method === 'GET' && p === '/check/page') return await checkPage(req, res);
      if (req.method === 'GET' && p === '/check/submit') return checkSubmit(req, res);
      if (req.method === 'GET' && p === '/check/upload') return checkUpload(req, res);
      if (req.method === 'GET' && p === '/.oss-check/') return page(req, res, url);
      if (req.method === 'POST' && p === '/.oss-check/verify') return await verify(req, res);
      if (req.method === 'GET' && p === '/.oss-check/status') return send(res, 200, { pass: Boolean(readPass(req)) });
      send(res, 404, 'Not found');
    } catch (e) {
      log(`${req.method} ${p}: ${e.message}`);
      if (!res.headersSent) send(res, 500, 'error');
    }
  }

  return { handle, prune, on };
}

// The check page: runs Turnstile, then returns to the form. Inside a frame
// whose browser keeps no cookie, it offers the form in its own tab.
function pageHtml({ siteKey, to, nonce }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>One moment</title>
<link rel="stylesheet" href="/.oss-brand/tokens.css">
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--oss-bg, Canvas); color: var(--oss-ink, CanvasText);
    font: 16px/1.5 var(--oss-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); }
  main { max-width: 26rem; padding: 2rem 1rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { margin: 0 0 1.25rem; color: var(--oss-ink-2, inherit); }
  #widget { display: flex; justify-content: center; min-height: 65px; }
  #msg:empty, #again[hidden] { display: none; }
  a { color: var(--oss-link, LinkText); }
  button { font: inherit; padding: .5rem 1rem; border: 0; border-radius: var(--oss-radius, 6px); cursor: pointer;
    background: var(--oss-primary, ButtonFace); color: var(--oss-on-primary, ButtonText); }
</style>
</head>
<body>
<main>
  <h1>Checking you're a person</h1>
  <p>This takes a moment, then the form opens.</p>
  <div id="widget"></div>
  <p id="msg" role="status" aria-live="polite"></p>
  <button id="again" type="button" hidden>Try again</button>
</main>
<script nonce="${nonce}">
  const to = ${JSON.stringify(to).replace(/</g, '\\u003c')};
  const msg = document.getElementById('msg');
  const again = document.getElementById('again');
  function say(html) { msg.innerHTML = html; }
  again.onclick = () => { again.hidden = true; say(''); if (window.turnstile) window.turnstile.reset(); };
  window.onPassed = async (token) => {
    say('');
    try {
      const r = await fetch('/.oss-check/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      if (!r.ok) throw new Error('check');
      const s = await (await fetch('/.oss-check/status')).json();
      if (s.pass) { location.replace(to); return; }
      say('Your browser blocked this check inside the page. <a target="_blank" rel="noopener" href="' + to.replace(/"/g, '&quot;') + '">Open the form in a new tab</a>.');
    } catch {
      say('That didn\\'t work.');
      again.hidden = false;
    }
  };
  window.onCheckError = () => { say('The check couldn\\'t run.'); again.hidden = false; };
</script>
<script nonce="${nonce}">
  window.onloadTurnstile = () => {
    window.turnstile.render('#widget', { sitekey: ${JSON.stringify(siteKey).replace(/</g, '\\u003c')}, callback: window.onPassed, 'error-callback': window.onCheckError });
  };
</script>
<script nonce="${nonce}" src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstile&amp;render=explicit" async defer></script>
</body>
</html>
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const service = makeService({
    siteKey: process.env.TURNSTILE_SITE_KEY || '',
    secretKey: process.env.TURNSTILE_SECRET_KEY || '',
    teableUrl: process.env.TEABLE_URL || 'http://teable:3000',
    log,
  });
  setInterval(service.prune, 10 * 60 * 1000).unref();
  const port = Number(process.env.PORT || 8080);
  http.createServer((req, res) => service.handle(req, res))
    .listen(port, () => log(`tables-check on :${port}; check ${service.on ? 'on' : 'off (no Turnstile keys)'}`));
}
