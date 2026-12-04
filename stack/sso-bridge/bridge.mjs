// sso-bridge: one sign-in (Authentik) for apps whose free editions have no
// SSO. One file, no npm dependencies, on the stock Node image.
//
// 1. GitLab facade, for Mattermost Team Edition (Chat) and Plane CE
//    (Projects). Both ship a free "GitLab" login that talks to any GitLab URL.
//    This serves GitLab's three paths and passes each step to Authentik:
//      GET  /sso-bridge/oauth/authorize  -> redirect to Authentik's authorize,
//                                       always asking for "openid email profile"
//      POST /sso-bridge/oauth/token      -> Authentik's token endpoint, plus the
//                                       GitLab-only `created_at` Plane needs
//      GET  /sso-bridge/api/v4/user      -> Authentik's userinfo, reshaped as a
//                                       GitLab user (numeric id, confirmed_at)
//    The apps never see the openid scope, and Authentik decides everything: who is
//    signed in, which app they may open (application bindings), redirect URIs
//    and client secrets. The facade holds no secrets.
//
// 2. Twenty (CRM) sign-in: GET /crm/sso, reachable only through Caddy on the
//    CRM host, behind the forward-auth gate. Caddy has replaced any
//    X-Authentik-* header the browser sent with the ones Authentik returned,
//    and adds X-Bridge-Key. The bridge mints the one-time login token Twenty's
//    own SSO callback makes for that email and sends the browser to Twenty's
//    /verify page, which trades it for a session as usual.
//    First join: n8n's invitation link points here with ?join=<invitation
//    token>&sig=<HMAC for that person's email>. The bridge then signs them up
//    through Twenty's own public sign-up (signUpInWorkspace) with that
//    invitation and a random password nobody needs, and goes on to /verify
//    with the login token Twenty returns.
//
// 3. Cal.com (Booking) sign-in: GET /booking/sso, only through Caddy on the
//    Booking host, behind its staff gate (same headers and key as above).
//    The bridge signs the person in through Cal.com's own email + password
//    login, server-side, with a password only it can work out
//    (bookingPassword: HMAC of SSO_BRIDGE_KEY and their email), and passes
//    Cal.com's session cookie to the browser. Nothing of Cal.com's is
//    forged: its login still checks `locked` (n8n's deactivation), its rate
//    limit and two-factor. No account yet: it signs them up first with
//    Cal.com's own sign-up (internal address, so behind no gate) and that
//    password. Existing accounts get that password once from
//    scripts/setup-provisioning.sh.
//
// 4. Chat's client config: GET /api/v4/config/client on the Chat host, passed
//    to Mattermost with the caller's headers. The answer gets
//    EnableSignUpWithGitLab = "true", so the Mattermost apps show their
//    GitLab sign-in.
import http from 'node:http';
import crypto from 'node:crypto';

const env = (k, d) => process.env[k] ?? d;
const PORT = Number(env('PORT', '8080'));
const AUTHENTIK = new URL(env('AUTHENTIK_URL', 'http://authentik-server:9000'));
const AUTH_HOST = env('AUTH_HOST');
const CRM_HOST = env('CRM_HOST');
const BRIDGE_KEY = env('BRIDGE_KEY', '');
const TWENTY_URL = new URL(env('TWENTY_URL', 'http://twenty-server:3000'));
const TWENTY_APP_SECRET = env('TWENTY_APP_SECRET', '');
const LOGIN_TOKEN_SECONDS = 60;
const BOOK_HOST = env('BOOK_HOST');
const CALCOM_URL = new URL(env('CALCOM_URL', 'http://calcom:3000'));
const CHAT_HOST = env('CHAT_HOST');
const MATTERMOST_URL = new URL(env('MATTERMOST_URL', 'http://mattermost:8065'));
// The workspace's Caddy (<id>-caddy): its brand file for new Booking accounts.
const CADDY_URL = env('WORKSPACE_ID') ? new URL(`http://${env('WORKSPACE_ID')}-caddy:80`) : null;

const log = (...a) => console.log(new Date().toISOString(), ...a);

// --- small helpers ------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const json = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(json ? JSON.stringify(body) : body);
}

function readBody(req, limit = 16 * 1024) {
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

// Call a service on the Docker network, presenting the public host (Authentik
// builds issuer URLs from Host and X-Forwarded-Proto).
function call(base, { method = 'GET', path, host, headers = {}, body, timeout = 10000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: base.hostname, port: base.port || 80, method, path,
      headers: { Host: host, 'X-Forwarded-Proto': 'https', Accept: 'application/json', ...headers },
      timeout,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const b64url = (b) => Buffer.from(b).toString('base64url');

// --- 1. GitLab facade ------------------------------------------------------------

function authorize(url, res) {
  const q = url.searchParams;
  const out = new URLSearchParams({ response_type: 'code', scope: 'openid email profile' });
  for (const k of ['client_id', 'redirect_uri', 'state']) {
    if (q.has(k)) out.set(k, q.get(k));
  }
  // Authentik checks client_id and redirect_uri against the provider, and the
  // person against the application's bindings.
  send(res, 302, '', { Location: `https://${AUTH_HOST}/application/o/authorize/?${out}` });
}

async function token(req, res) {
  const form = new URLSearchParams(await readBody(req));
  if (!['authorization_code', 'refresh_token'].includes(form.get('grant_type'))) {
    return send(res, 400, { error: 'unsupported_grant_type' });
  }
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  const r = await call(AUTHENTIK, { method: 'POST', path: '/application/o/token/', host: AUTH_HOST, headers, body: form.toString() });
  let data;
  try { data = JSON.parse(r.text); } catch { return send(res, 502, { error: 'bad_upstream_response' }); }
  // GitLab returns created_at; Plane computes created_at + expires_in.
  if (r.status === 200) data.created_at = Math.floor(Date.now() / 1000);
  send(res, r.status, data);
}

async function user(req, res) {
  const auth = req.headers.authorization || '';
  if (!/^Bearer [\w.~+/=-]+$/.test(auth)) return send(res, 401, { message: '401 Unauthorized' });
  const r = await call(AUTHENTIK, { path: '/application/o/userinfo/', host: AUTH_HOST, headers: { Authorization: auth } });
  if (r.status !== 200) return send(res, r.status === 401 || r.status === 403 ? 401 : 502, { message: '401 Unauthorized' });
  const u = JSON.parse(r.text);
  // The provider's subject mode is "user ID" (Authentik's numeric pk), which
  // is what GitLab's `id` is. Mattermost keys accounts on it.
  const id = Number(u.sub);
  if (!Number.isSafeInteger(id) || id <= 0 || !u.email) {
    log('userinfo without a numeric sub or an email: check the provider\'s subject mode and scopes');
    return send(res, 502, { message: 'identity provider misconfigured' });
  }
  send(res, 200, {
    id,
    username: u.preferred_username || u.email.split('@')[0],
    name: u.name || u.preferred_username || '',
    email: u.email,
    state: 'active',
    // GitLab sets confirmed_at for verified emails; Plane refuses users
    // without it. Authentik vouches for the email through the stack's
    // "verified" email mapping (admin-created accounts only).
    confirmed_at: u.email_verified ? new Date(0).toISOString() : null,
  });
}

// --- 2. Twenty sign-in ------------------------------------------------------------

let workspaceId = null;
async function twentyWorkspaceId() {
  if (workspaceId) return workspaceId;
  const body = JSON.stringify({
    query: 'query($origin: String!) { getPublicWorkspaceDataByDomain(origin: $origin) { id } }',
    variables: { origin: `https://${CRM_HOST}` },
  });
  const r = await call(TWENTY_URL, {
    method: 'POST', path: '/metadata', host: CRM_HOST,
    headers: { 'Content-Type': 'application/json' }, body,
  });
  const id = JSON.parse(r.text)?.data?.getPublicWorkspaceDataByDomain?.id;
  if (!/^[0-9a-f-]{36}$/.test(id || '')) {
    const e = new Error(`no Twenty workspace for ${CRM_HOST} (${r.status})`);
    // Twenty answered but has no workspace: its first-run sign-up wasn't done.
    e.noWorkspace = r.status === 200;
    throw e;
  }
  workspaceId = id;
  return id;
}

// Twenty's login token (LoginTokenService.generateLoginToken): a JWT of type
// LOGIN for an email and workspace, single use (jti), verified by
// JwtWrapperService. This signs it the legacy way Twenty still verifies:
// HS256 with sha256(APP_SECRET + workspaceId + "LOGIN").
function twentyLoginToken(email, wsId) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    type: 'LOGIN', sub: email, workspaceId: wsId, authProvider: 'sso',
    jti: crypto.randomUUID(), iat: now, exp: now + LOGIN_TOKEN_SECONDS,
  };
  const key = crypto.createHash('sha256').update(`${TWENTY_APP_SECRET}${wsId}LOGIN`).digest('hex');
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${unsigned}.${crypto.createHmac('sha256', key).update(unsigned).digest('base64url')}`;
}

// n8n signs each join link for one email (adapters/twenty.js, joinSignature):
// someone else's link, even with CRM access, doesn't let them join with its
// invitation (and its role).
function joinSignature(key, email, token) {
  return crypto.createHmac('sha256', key).update(`crm-join\n${String(email).toLowerCase()}\n${token}`).digest('hex');
}

// Twenty's own sign-up with a personal invitation. Returns its login token,
// or null if Twenty says no (already joined, invitation gone...).
async function twentyJoin(email, wsId, inviteToken) {
  const body = JSON.stringify({
    query: `mutation($email: String!, $password: String!, $workspaceId: UUID, $token: String) {
      signUpInWorkspace(email: $email, password: $password, workspaceId: $workspaceId, workspacePersonalInviteToken: $token) { loginToken { token } } }`,
    variables: { email, password: crypto.randomBytes(24).toString('base64url') + 'aA1!', workspaceId: wsId, token: inviteToken },
  });
  const r = await call(TWENTY_URL, {
    method: 'POST', path: '/metadata', host: CRM_HOST,
    headers: { 'Content-Type': 'application/json', Origin: `https://${CRM_HOST}` }, body,
  });
  let data;
  try { data = JSON.parse(r.text); } catch { data = null; }
  const token = data?.data?.signUpInWorkspace?.loginToken?.token;
  if (token) return token;
  log(`crm join for ${email} refused by Twenty: ${data?.errors?.[0]?.message || r.status}`);
  return null;
}

function sameKey(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

async function crmSignIn(url, req, res) {
  // Only Caddy knows the key, and Caddy only routes here on the CRM host,
  // after forward-auth and the app-crm check.
  if (!BRIDGE_KEY || !TWENTY_APP_SECRET || !sameKey(req.headers['x-bridge-key'], BRIDGE_KEY)) {
    return send(res, 403, 'Forbidden');
  }
  if (req.headers.host !== CRM_HOST) return send(res, 403, 'Forbidden');
  const email = String(req.headers['x-authentik-email'] || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 403, 'No verified email from sign-in.');
  let ws;
  try {
    ws = await twentyWorkspaceId();
  } catch (e) {
    if (!e.noWorkspace) throw e;
    log('crm:', e.message);
    return send(res, 503, `The CRM isn't set up yet.\n\n`
      + `An admin of this workspace needs to create its CRM workspace once: open https://${CRM_HOST}/?local=1, `
      + `choose to sign up with an email and password, and name the workspace after the company.\n\n`
      + `After that, everyone opens the CRM from the launcher as usual.`);
  }
  const to = url.searchParams.get('to') || '';
  let loginToken = null;
  const join = url.searchParams.get('join') || '';
  if (join) {
    if (/^[0-9a-f]{64}$/.test(join) && sameKey(url.searchParams.get('sig'), joinSignature(BRIDGE_KEY, email, join))) {
      loginToken = await twentyJoin(email, ws, join);
      if (loginToken) log(`crm joined: ${email}`);
    } else {
      log(`crm join link not for ${email}: ignored`);
    }
  }
  // Already a member (or the join didn't happen): the usual sign-in.
  const q = new URLSearchParams({ loginToken: loginToken || twentyLoginToken(email, ws) });
  // Same-origin paths only (Twenty also checks returnToPath).
  if (/^\/(?!\/)[\w\-./?=&%]*$/.test(to) && to.length < 500) q.set('returnToPath', to);
  if (!loginToken) log(`crm sign-in for ${email}`);
  send(res, 302, '', { Location: `https://${CRM_HOST}/verify?${q}`, 'Referrer-Policy': 'no-referrer' });
}

// --- 3. Cal.com sign-in --------------------------------------------------------------

// The person's Cal.com password: nobody knows it, only the bridge (and the
// one-time SQL in scripts/setup-provisioning.sh, which computes the same
// thing with pgcrypto) can work it out. Meets Cal.com's rules, admins' too.
function bookingPassword(email) {
  const mac = crypto.createHmac('sha256', BRIDGE_KEY).update(`calcom-pw\n${String(email).toLowerCase()}`).digest('hex');
  return mac.slice(0, 40) + 'Aa1!';
}

const setCookies = (r) => [].concat(r.headers['set-cookie'] || []);
const cookiePair = (c) => String(c).split(';')[0];

// Cal.com's own credentials sign-in (NextAuth): CSRF token, then the
// credentials callback. Returns its session cookie(s) or null.
async function calcomSignIn(email) {
  const csrf = await call(CALCOM_URL, { path: '/api/auth/csrf', host: BOOK_HOST });
  const csrfToken = JSON.parse(csrf.text).csrfToken;
  const form = new URLSearchParams({ csrfToken, email, password: bookingPassword(email), callbackUrl: `https://${BOOK_HOST}/`, json: 'true' });
  const r = await call(CALCOM_URL, {
    method: 'POST', path: '/api/auth/callback/credentials', host: BOOK_HOST, timeout: 30000,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: setCookies(csrf).map(cookiePair).join('; ') },
    body: form.toString(),
  });
  const session = setCookies(r).filter((c) => /next-auth\.session-token/.test(c) && !/=;|Max-Age=0/i.test(c));
  if (session.length) return session;
  let error = '';
  try { error = new URL(JSON.parse(r.text).url).searchParams.get('error') || ''; } catch { /* not JSON */ }
  log(`booking sign-in for ${email} refused by Cal.com: ${error || r.status}`);
  return null;
}

// Cal.com's own sign-up (internal address: Caddy gates the public one).
async function calcomSignUp(email, username) {
  const base = String(username || email.split('@')[0]).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'user';
  for (let n = 0; n < 5; n++) {
    const r = await call(CALCOM_URL, {
      method: 'POST', path: '/api/auth/signup', host: BOOK_HOST, timeout: 30000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, username: n ? `${base}-${n + 1}` : base, password: bookingPassword(email), language: 'en' }),
    });
    if (r.status === 201) return 'created';
    const msg = (() => { try { return JSON.parse(r.text).message || ''; } catch { return r.text.slice(0, 100); } })();
    if (r.status === 409 && /username/i.test(msg) && !/email/i.test(msg)) continue; // try name-2...
    log(`booking sign-up for ${email}: ${r.status} ${msg}`);
    return r.status === 409 ? 'exists' : 'failed';
  }
  return 'failed';
}

// A new account's brand colour: the workspace's (People > Branding), not
// Cal.com's default, from the brand file the workspace's Caddy serves, set
// through Cal.com's own profile update with the new session. Saving the
// brand later sets everyone's again (n8n, "Brand · apply").
const HEX = /^#[0-9a-f]{6}$/i;
async function calcomBrandColour(email, session) {
  if (!CADDY_URL) return;
  const r = await call(CADDY_URL, { path: '/.oss-brand/brand.json', host: BOOK_HOST });
  if (r.status !== 200) return; // no brand saved
  const t = JSON.parse(r.text)?.tokens || {};
  const light = t.light?.primary;
  const dark = t.dark?.primary;
  if (!HEX.test(light || '') || !HEX.test(dark || '')) return;
  const u = await call(CALCOM_URL, {
    method: 'POST', path: '/api/trpc/me/updateProfile?batch=1', host: BOOK_HOST,
    headers: { 'Content-Type': 'application/json', Cookie: session.map((c) => c.split(';')[0]).join('; ') },
    body: JSON.stringify({ 0: { json: { brandColor: light, darkBrandColor: dark } } }),
  });
  log(`booking colour for ${email}: ${u.status === 200 ? light : `not set (${u.status})`}`);
}

async function bookingSignIn(url, req, res) {
  if (!BRIDGE_KEY || !sameKey(req.headers['x-bridge-key'], BRIDGE_KEY)) return send(res, 403, 'Forbidden');
  if (req.headers.host !== BOOK_HOST) return send(res, 403, 'Forbidden');
  const email = String(req.headers['x-authentik-email'] || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 403, 'No verified email from sign-in.');
  const to = url.searchParams.get('to') || '';
  const back = /^\/(?!\/)[\w\-./?=&%]*$/.test(to) && to.length < 500 ? to : '/';
  let session = await calcomSignIn(email);
  if (!session) {
    // No account yet (or one with a password of its own): try to make it.
    const made = await calcomSignUp(email, req.headers['x-authentik-username']);
    if (made === 'created') {
      log(`booking account made for ${email}`);
      session = await calcomSignIn(email);
      if (session) await calcomBrandColour(email, session).catch((e) => log(`booking colour for ${email}: ${e.message}`));
    }
  }
  if (!session) {
    // Cal.com's own sign-in page (Caddy's loop stop keeps it there).
    return send(res, 302, '', { Location: `https://${BOOK_HOST}/auth/login`, 'Referrer-Policy': 'no-referrer' });
  }
  log(`booking sign-in for ${email}`);
  res.writeHead(302, { Location: `https://${BOOK_HOST}${back}`, 'Set-Cookie': session, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
}

// --- 4. Chat client config -----------------------------------------------------------

const CONFIG_HEADERS = ['authorization', 'cookie', 'x-requested-with', 'user-agent', 'x-forwarded-for', 'x-real-ip', 'accept-language'];

async function chatConfig(url, req, res) {
  if (!CHAT_HOST || req.headers.host !== CHAT_HOST) return send(res, 404, 'Not found');
  const headers = {};
  for (const h of CONFIG_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  const r = await call(MATTERMOST_URL, { path: url.pathname + url.search, host: CHAT_HOST, headers });
  let body = r.text;
  if (r.status === 200) {
    try {
      const c = JSON.parse(r.text);
      if (c && typeof c === 'object' && !Array.isArray(c)) {
        c.EnableSignUpWithGitLab = 'true';
        body = JSON.stringify(c);
      }
    } catch { /* sent on as it came */ }
  }
  const out = { 'Content-Type': r.headers['content-type'] || 'application/json' };
  for (const h of ['cache-control', 'etag', 'x-version-id', 'x-request-id']) if (r.headers[h]) out[h] = r.headers[h];
  res.writeHead(r.status, out);
  res.end(body);
}

// --- server -----------------------------------------------------------------------

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://bridge');
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /healthz') return send(res, 200, 'ok');
    if (route === 'GET /sso-bridge/oauth/authorize') return authorize(url, res);
    if (route === 'POST /sso-bridge/oauth/token') return await token(req, res);
    if (route === 'GET /sso-bridge/api/v4/user') return await user(req, res);
    if (route === 'GET /crm/sso') return await crmSignIn(url, req, res);
    if (route === 'GET /booking/sso') return await bookingSignIn(url, req, res);
    if (route === 'GET /api/v4/config/client') return await chatConfig(url, req, res);
    send(res, 404, 'Not found');
  } catch (e) {
    log('error', e.message);
    if (!res.headersSent) send(res, 502, 'Sign-in bridge error');
  }
}).listen(PORT, () => log(`sso-bridge on :${PORT}`));
