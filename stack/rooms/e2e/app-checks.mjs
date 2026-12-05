// Checks that each app of a workspace works: a sign-in through Authentik, a
// read, and a throwaway write that is deleted again, plus checks of its own.
// Run by scripts/app-checks.sh in a container on the workspace's network,
// with the workspace's settings in the environment and the repository at /ws:
//
//   node /ws/stack/rooms/e2e/app-checks.mjs [--app <name>]... [--read-only]
//
// Prints one line per scenario: "ok", "FAIL" or "skip", the app, the
// scenario and a note. Exit code 1 if any failed.

import crypto from 'node:crypto';
import { httpCall } from '../lib/apps.mjs';
import { makeApps as mcpApps } from '../../mcp/lib/apps.mjs';
import { access } from '../../mcp/lib/auth.mjs';
import { TOOLS } from '../../mcp/tools/index.mjs';

const env = process.env;
const args = process.argv.slice(2);
const ONLY = args.flatMap((a, i) => (args[i - 1] === '--app' ? [a] : []));
const READ_ONLY = args.includes('--read-only');
const CADDY = env.CHECKS_CADDY_URL || 'http://caddy:80';
const STAMP = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
const CHECK_USER = env.CHECKS_USER || 'oss-checks';
const results = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// One header from a name and a value.
const header = (name, value) => ({ [name]: value });

export class Skip extends Error {}
const skip = (why) => { throw new Skip(why); };
const check = (cond, msg) => { if (!cond) throw new Error(msg); };

async function scenario(app, name, fn) {
  const t = Date.now();
  let line;
  try {
    const note = await fn();
    line = { app, name, result: 'ok', note: note || '' };
  } catch (e) {
    line = e instanceof Skip ? { app, name, result: 'skip', note: e.message } : { app, name, result: 'FAIL', note: e.message };
  }
  line.ms = Date.now() - t;
  results.push(line);
  console.log(`${line.result.padEnd(5)} ${app.padEnd(10)} ${name.padEnd(14)} ${line.note}`);
  return line.result === 'ok';
}

async function until(what, fn, ms = 30000, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(every);
  }
}

// --- A browser through the workspace Caddy --------------------------------------
// Sends every request to Caddy with the host's Host header, keeps cookies per
// host (and parent domain), follows redirects and runs Authentik's flows.
export class Browser {
  constructor({ send = httpCall, caddy = CADDY, authHost = env.AUTH_HOST, user, password } = {}) {
    Object.assign(this, { send, caddy, authHost, user, password });
    this.cookies = [];
  }

  cookieHeader(host) {
    return this.cookies
      .filter((c) => c.host === host || (c.domain && (host === c.domain || host.endsWith('.' + c.domain))))
      .map((c) => `${c.name}=${c.value}`).join('; ');
  }

  keep(host, setCookie) {
    for (const raw of [].concat(setCookie || [])) {
      const [pair, ...attrs] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = null;
      let gone = false;
      for (const a of attrs) {
        const [k, v = ''] = a.split('=');
        const key = k.trim().toLowerCase();
        if (key === 'domain') domain = v.trim().replace(/^\./, '').toLowerCase();
        if (key === 'max-age' && Number(v) <= 0) gone = true;
        if (key === 'expires' && Date.parse(v) < Date.now()) gone = true;
      }
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.host === host && c.domain === domain));
      if (!gone) this.cookies.push({ host, domain, name, value });
    }
  }

  cookie(host, name) {
    const c = this.cookies.find((x) => x.name === name && (x.host === host || (x.domain && host.endsWith(x.domain))));
    return c ? c.value : null;
  }

  async request(method, url, { body, headers = {} } = {}) {
    const u = new URL(url);
    const h = { Host: u.host, 'X-Forwarded-Proto': 'https', 'User-Agent': 'oss-app-checks', ...headers };
    const cookie = this.cookieHeader(u.hostname);
    if (cookie) h.Cookie = cookie;
    const res = await this.send({ method, url: this.caddy + u.pathname + u.search, headers: h, body, timeout: 60000 });
    this.keep(u.hostname, res.headers['set-cookie']);
    return res;
  }

  // go: follows redirects (and Authentik's flows) from url; returns the last
  // answer with its url and the hosts it went through.
  async go(url, { method = 'GET', body, headers = {}, max = 25, stop } = {}) {
    const path = [];
    for (let i = 0; i < max; i++) {
      if (stop && stop(url)) return { status: 0, headers: {}, body: '', url, path };
      const u = new URL(url);
      path.push(u.host);
      if (u.host === this.authHost && u.pathname.startsWith('/if/flow/')) {
        url = await this.flow(u);
        method = 'GET'; body = undefined; headers = {};
        continue;
      }
      const res = await this.request(method, url, { body, headers });
      const loc = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
        url = new URL(loc, url).href;
        if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; headers = {}; }
        continue;
      }
      // A page that posts a form by itself (SAML).
      const auto = typeof res.body === 'string' && /<form[^>]+method="post"/i.test(res.body)
        && /name="(SAMLRequest|SAMLResponse)"|document\.forms\[0\]\.submit|onload="[^"]*submit/i.test(res.body)
        ? parseForm(res.body, url) : null;
      if (auto) { url = auto.action; method = 'POST'; body = auto.body; headers = { 'Content-Type': 'application/x-www-form-urlencoded' }; continue; }
      return { ...res, url, path };
    }
    throw new Error(`more than ${max} redirects from ${path[0]}`);
  }

  // Runs an Authentik flow through its executor API; returns where it sends us.
  async flow(u) {
    const slug = u.pathname.split('/')[3];
    const api = `https://${this.authHost}/api/v3/flows/executor/${slug}/?query=${encodeURIComponent(u.search.slice(1))}`;
    if (!this.cookie(this.authHost, 'authentik_csrf')) await this.request('GET', `https://${this.authHost}/if/flow/${slug}/`);
    const headers = () => ({ 'Content-Type': 'application/json', Accept: 'application/json', 'X-authentik-CSRF': this.cookie(this.authHost, 'authentik_csrf') || '', Referer: `https://${this.authHost}/if/flow/${slug}/`, Origin: `https://${this.authHost}` });
    // The executor answers JSON, or a redirect: to itself (next stage) or, at
    // the end, to where the flow sends the browser.
    const next = async (r) => {
      for (let k = 0; k < 5 && r.status >= 300 && r.status < 400 && r.headers.location; k++) {
        const to = new URL(r.headers.location, api);
        if (!to.pathname.startsWith('/api/v3/flows/executor/')) return { done: to.href };
        r = await this.request('GET', to.href, { headers: headers() });
      }
      return { res: r };
    };
    let step = await next(await this.request('GET', api, { headers: headers() }));
    if (step.done) return step.done;
    let res = step.res;
    for (let i = 0; i < 10; i++) {
      const c = res.body || {};
      if (res.status >= 400 || typeof c !== 'object') throw new Error(`Authentik flow ${slug} answered ${res.status}`);
      if (c.component === 'xak-flow-redirect') return new URL(c.to, `https://${this.authHost}/`).href;
      if (c.component === 'ak-stage-access-denied') throw new Error(`Authentik denied access: ${c.error_message || 'access denied'}`);
      let reply;
      if (c.component === 'ak-stage-identification') {
        if (!this.user) throw new Error('Authentik asks for a sign-in and there is no check user');
        reply = { component: c.component, uid_field: this.user, ...(c.password_fields ? { password: this.password } : {}) };
      } else if (c.component === 'ak-stage-password') {
        reply = { component: c.component, password: this.password };
      } else if (c.component === 'ak-stage-consent') {
        reply = { component: c.component, token: c.token };
      } else if (c.component === 'ak-stage-autosubmit') {
        const body = new URLSearchParams(c.attrs || {}).toString();
        const r = await this.go(c.url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        return r.url;
      } else {
        throw new Error(`Authentik flow ${slug} stopped at ${c.component}${c.response_errors ? ': ' + JSON.stringify(c.response_errors).slice(0, 200) : ''}`);
      }
      step = await next(await this.request('POST', api, { body: JSON.stringify(reply), headers: headers() }));
      if (step.done) return step.done;
      res = step.res;
    }
    throw new Error(`Authentik flow ${slug} didn't finish`);
  }
}

function parseForm(html, base) {
  const form = html.match(/<form[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  const body = new URLSearchParams();
  for (const m of form[2].matchAll(/<input[^>]*>/gi)) {
    const name = (m[0].match(/name="([^"]*)"/i) || [])[1];
    const value = (m[0].match(/value="([^"]*)"/i) || [])[1] || '';
    if (name) body.append(name, value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x2B;/gi, '+').replace(/&#x3D;/gi, '='));
  }
  return { action: new URL(form[1].replace(/&amp;/g, '&'), base).href, body: body.toString() };
}

// --- Clients -------------------------------------------------------------------
const apps = mcpApps(env);
const groups = ['admins', ...TOOLS.map((t) => `app-${t.group || t.app}`), ...TOOLS.map((t) => `app-${t.app}-admin`)];
const user = { email: env.CHECKS_EMAIL || `checks@${env.DOMAIN || 'example.com'}`, name: 'Upgrade checks', groups: [...new Set(groups)], sub: 'oss-checks' };
const can = access(user.groups);
// tool <name> <args>: runs one of the assistant's tools as the check user.
async function tool(name, a = {}) {
  const t = TOOLS.find((x) => x.name === name);
  check(t, `no tool ${name}`);
  if (!apps[t.app] && t.app !== '*') skip(`${t.app} has no key for the assistant here`);
  try {
    return await t.run(a, { user, can, apps });
  } catch (e) {
    if (/isn't connected for you/.test(e.message)) skip(`the check user hasn't connected ${t.app} (social_connect)`);
    throw e;
  }
}
// raw <base> <host> <method> <path> [opts]: one call to an app on its Docker name.
async function raw(base, host, method, path, { json, headers = {}, body, ok = [] } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (host) Object.assign(h, { Host: host, 'X-Forwarded-Proto': 'https' });
  if (json !== undefined) { body = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
  const res = await httpCall({ method, url: base + path, headers: h, body, timeout: 30000 });
  if ((res.status < 200 || res.status >= 300) && !ok.includes(res.status)) {
    throw new Error(`${method} ${path} answered ${res.status}: ${String(typeof res.body === 'object' ? JSON.stringify(res.body) : res.body).slice(0, 160)}`);
  }
  return res;
}
const ak = (method, path, opts = {}) => raw('http://authentik-server:9000', env.AUTH_HOST, method, path,
  { ...opts, headers: { Authorization: `Bearer ${env.PROVISION_AK_TOKEN}`, ...(opts.headers || {}) } });

// The check user: an Authentik account with every app group, whose password
// scripts/app-checks.sh sets anew for each run (CHECKS_PASSWORD).
async function checkUser() {
  if (!env.CHECKS_PASSWORD) skip(`no check user ${CHECK_USER} (scripts/app-checks.sh --setup-user makes one)`);
  return { user: CHECK_USER, password: env.CHECKS_PASSWORD };
}
async function browser() {
  const s = await checkUser();
  const b = new Browser({ user: s.user, password: s.password });
  return b;
}

// signIn <host> <start path> [probe]: follows the app's sign-in from start,
// through Authentik, and passes when it ends on the app's host (and probe
// says it is signed in).
async function signIn(host, start, probe) {
  if (!host) skip('no host');
  const b = await browser();
  const r = await b.go(`https://${host}${start}`);
  const end = new URL(r.url);
  const title = typeof r.body === 'string' ? ((r.body.match(/<title>([^<]*)<\/title>/i) || [])[1] || r.body.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 100) : JSON.stringify(r.body || '').slice(0, 100);
  check(end.host !== env.AUTH_HOST, `ended on the sign-in page (${end.pathname}, ${r.status}: ${title})`);
  check(r.status < 400, `${end.host}${end.pathname} answered ${r.status}: ${title}`);
  if (probe) await probe(b, r);
  return `${r.path.length} hops, ended at ${end.pathname}`;
}

// --- Per-app scenarios -------------------------------------------------------------
const profiles = new Set(String(env.COMPOSE_PROFILES || '').split(',').map((p) => p.trim()).filter(Boolean));
const ACME = (what) => `Acme check ${what} ${STAMP}`;
const enc = encodeURIComponent;

const CHECKS = {
  async authentik() {
    await scenario('authentik', 'sign-in', async () => {
      const b = await browser();
      const r = await b.go(`https://${env.AUTH_HOST}/if/flow/default-authentication-flow/?next=%2Fapi%2Fv3%2Fcore%2Fusers%2Fme%2F`);
      check(r.status === 200 && r.body && r.body.user && r.body.user.username === CHECK_USER, `signed-in check answered ${r.status}`);
      return `signed in as ${CHECK_USER}`;
    });
    await scenario('authentik', 'gate', async () => {
      const gated = ['APPS_HOST', 'LINKS_HOST', 'CRM_HOST', 'PM_HOST'].map((k) => env[k]).filter(Boolean);
      if (!gated.length) skip('no gated hosts here');
      const open = [];
      for (const h of gated) {
        const r = await raw(CADDY, h, 'GET', '/', { ok: [301, 302, 303, 307, 401, 403, 404, 500, 502] });
        const to = String(r.headers.location || '');
        if (!(r.status >= 300 && r.status < 400 && (to.includes(env.AUTH_HOST) || to.includes('/outpost.goauthentik.io/')))) open.push(`${h} (${r.status}${to ? ' to ' + to.slice(0, 60) : ''})`);
      }
      check(!open.length, `don't send a visitor without a session to the sign-in: ${open.join(', ')}`);
      return `${gated.length} hosts send a visitor without a session to the sign-in`;
    });
    await scenario('authentik', 'read', async () => {
      if (!env.PROVISION_AK_TOKEN) skip('no PROVISION_AK_TOKEN');
      const { body } = await ak('GET', '/api/v3/core/groups/?search=app-&page_size=100');
      check((body.results || []).length > 0, 'no app groups');
      return `${body.results.length} app groups`;
    });
    if (!READ_ONLY) await scenario('authentik', 'write+delete', async () => {
      if (!env.PROVISION_AK_TOKEN) skip('no PROVISION_AK_TOKEN');
      const { body } = await ak('GET', `/api/v3/core/users/?username=${enc(CHECK_USER)}`);
      const u = (body.results || [])[0];
      if (!u) skip(`no check user ${CHECK_USER}`);
      const attrs = (x) => ak('PATCH', `/api/v3/core/users/${u.pk}/`, { json: { attributes: x } });
      const { oss_check: _, ...rest } = u.attributes || {};
      await attrs({ ...rest, oss_check: STAMP });
      const { body: back } = await ak('GET', `/api/v3/core/users/${u.pk}/`);
      check(back.attributes && back.attributes.oss_check === STAMP, 'the attribute didn\'t stick');
      await attrs(rest);
      return 'an attribute of the check user set and removed';
    });
  },

  async flows() {
    const n8n = (method, path, opts = {}) => raw('http://n8n:5678', env.FLOWS_HOST, method, path, { ...opts, headers: header('X-N8N-API-KEY', env.N8N_API_KEY) });
    await scenario('flows', 'sign-in', () => signIn(env.FLOWS_HOST, '/'));
    await scenario('flows', 'read', async () => {
      if (!env.N8N_API_KEY) skip('no N8N_API_KEY');
      const { body } = await n8n('GET', '/api/v1/workflows?limit=250');
      const all = body.data || [];
      return `${all.length} workflows, ${all.filter((w) => w.active).length} active`;
    });
    if (!READ_ONLY) await scenario('flows', 'write+delete', async () => {
      if (!env.N8N_API_KEY) skip('no N8N_API_KEY');
      const { body: w } = await n8n('POST', '/api/v1/workflows', { json: { name: ACME('workflow'), nodes: [], connections: {}, settings: {} } });
      await n8n('DELETE', `/api/v1/workflows/${w.id}`);
      return 'an inactive workflow made and deleted';
    });
  },

  async crm() {
    await scenario('crm', 'sign-in', () => signIn(env.CRM_HOST, '/'));
    await scenario('crm', 'read', async () => {
      const r = await tool('crm_search', { query: 'acme', limit: 5 });
      return `search answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('crm', 'write+delete', async () => {
      const email = `check-${STAMP}@acme.example`;
      const p = await tool('crm_create_person', { email, first_name: 'Acme', last_name: `Check ${STAMP}` });
      check(p.id, 'no id for the new person');
      await apps.crm.call('DELETE', `/rest/people/${p.id}`);
      return 'a person made and deleted';
    });
  },

  async chat() {
    await scenario('chat', 'sign-in', () => signIn(env.CHAT_HOST, '/oauth/gitlab/login', async (b) => {
      const me = await b.request('GET', `https://${env.CHAT_HOST}/api/v4/users/me`, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
      check(me.status === 200, `users/me answered ${me.status}`);
    }));
    await scenario('chat', 'read', async () => {
      const r = await tool('chat_list_channels', {});
      return `${(r.channels || r || []).length} channels`;
    });
    if (!READ_ONLY) await scenario('chat', 'write+delete', async () => {
      if (!apps.chat) skip('no Chat tokens for the assistant');
      const { body: me } = await apps.chat.bot('GET', '/api/v4/users/me');
      const { body: dm } = await apps.chat.bot('POST', '/api/v4/channels/direct', { json: [me.id, me.id] });
      const { body: post } = await apps.chat.bot('POST', '/api/v4/posts', { json: { channel_id: dm.id, message: ACME('post') } });
      await apps.chat.bot('DELETE', `/api/v4/posts/${post.id}`);
      return 'a post in the bot\'s own channel made and deleted';
    });
  },

  async booking() {
    await scenario('booking', 'sign-in', () => signIn(env.BOOK_HOST, '/auth/login'));
    await scenario('booking', 'read', async () => {
      const r = await tool('booking_event_types', {});
      return `event types answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('booking', 'book+cancel', async () => {
      if (!env.BOOKING_OWNER_API_SECRET) skip('no BOOKING_OWNER_API_SECRET');
      const cal = (method, path, opts = {}) => raw('http://calcom:3000', env.BOOK_HOST, method, path, opts);
      const types = await tool('booking_event_types', {});
      const list = types.event_types || types.items || types || [];
      const et = list.find((t) => t.slug && (t.length || t.minutes)) || list[0];
      if (!et) skip('no event type to book');
      const owner = et.owner || et.username || (et.link ? String(et.link).split('/').slice(-2, -1)[0] : null);
      const from = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
      const to = new Date(Date.now() + 28 * 864e5).toISOString().slice(0, 10);
      const { body: slots } = await cal('GET', `/api/trpc/public/slots.getSchedule?input=${enc(JSON.stringify({ json: { isTeamEvent: false, usernameList: [owner], eventTypeSlug: et.slug, startTime: `${from}T00:00:00Z`, endTime: `${to}T00:00:00Z`, timeZone: 'UTC' } }))}`);
      const days = ((((slots || {}).result || {}).data || {}).json || {}).slots || {};
      const slot = Object.values(days).flat()[0];
      if (!slot) skip(`no free time for ${et.slug} in the next four weeks`);
      const len = et.length || et.minutes || 30;
      const { body: bk } = await cal('POST', '/api/book/event', { json: {
        eventTypeId: et.id, eventTypeSlug: et.slug, start: slot.time, end: new Date(Date.parse(slot.time) + len * 60000).toISOString(),
        timeZone: 'UTC', language: 'en', metadata: {}, hasHashedBookingLink: false,
        responses: { name: 'Acme Check', email: `check-${STAMP}@acme.example`, notes: ACME('booking'), guests: [], location: { optionValue: '', value: 'integrations:daily' } },
      } });
      check(bk && bk.uid, 'no booking made');
      await cal('POST', '/api/cancel', { json: { uid: bk.uid, cancellationReason: 'Upgrade check' } });
      return `booked ${slot.time} and cancelled`;
    });
  },

  async sign() {
    await scenario('sign', 'sign-in', () => signIn(env.SIGN_HOST, '/signin'));
    await scenario('sign', 'read', async () => {
      const r = await tool('sign_list_documents', {});
      return `documents answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('sign', 'write+delete', async () => {
      if (!apps.sign) skip('no DOCUMENSO_API_TOKEN');
      const { body: d } = await apps.sign.call('POST', '/api/v1/documents', { json: { title: ACME('document'), recipients: [] } });
      const id = d.documentId || d.id;
      check(id, 'no document made');
      await apps.sign.call('DELETE', `/api/v1/documents/${id}`);
      return 'a draft made and deleted';
    });
  },

  async invoice() {
    await scenario('invoice', 'sign-in', () => signIn(env.INVOICE_HOST, '/auth/oidc'));
    await scenario('invoice', 'read', async () => {
      const r = await tool('invoice_list', {});
      return `invoices answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('invoice', 'write+delete', async () => {
      const c = await tool('invoice_create_client', { name: ACME('client'), contact_email: `check-${STAMP}@acme.example`, contact_first_name: 'Acme', contact_last_name: 'Check' });
      const id = c.id || (c.client && c.client.id);
      check(id, 'no client made');
      await apps.invoice.call('POST', '/api/v1/clients/bulk', { json: { action: 'delete', ids: [id] } });
      await apps.invoice.call('POST', `/api/v1/clients/${id}/purge`, { ok: [400, 403, 404, 422] });
      return 'a client made and deleted';
    });
  },

  async pm() {
    await scenario('pm', 'sign-in', () => signIn(env.PM_HOST, '/auth/gitlab/'));
    let project = null;
    await scenario('pm', 'read', async () => {
      const r = await tool('projects_list', {});
      const list = r.projects || r || [];
      project = list[0] || null;
      return `${list.length} projects`;
    });
    if (!READ_ONLY) await scenario('pm', 'worker', async () => {
      if (!apps.pm) skip('no PLANE_TOKEN');
      if (!project) skip('no project to make an issue in');
      const ws = apps.pm.workspace;
      const pid = project.id;
      const { body: issue } = await apps.pm.call('POST', `/api/v1/workspaces/${ws}/projects/${pid}/issues/`, { json: { name: ACME('issue') } });
      try {
        // The issue's activity is written by the worker, from RabbitMQ.
        await until('the issue\'s activity (Plane worker)', async () => {
          const { body } = await apps.pm.call('GET', `/api/v1/workspaces/${ws}/projects/${pid}/issues/${issue.id}/activities/`);
          return (body.results || body || []).length > 0;
        }, 60000, 2000);
      } finally {
        await apps.pm.call('DELETE', `/api/v1/workspaces/${ws}/projects/${pid}/issues/${issue.id}/`);
      }
      return 'an issue made, its activity written by the worker, deleted';
    });
  },

  async marketing() {
    await scenario('marketing', 'sign-in', () => signIn(env.MKT_HOST, '/s/dashboard', async (b, r) => {
      check(!/\/s\/login|\/saml\//.test(new URL(r.url).pathname), `ended at ${new URL(r.url).pathname}, not signed in`);
    }));
    await scenario('marketing', 'read', async () => {
      const r = await tool('marketing_list_segments', {});
      return `segments answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('marketing', 'write+delete', async () => {
      const c = await tool('marketing_create_contact', { email: `check-${STAMP}@acme.example`, firstname: 'Acme', lastname: 'Check' });
      const id = c.id || (c.contact && c.contact.id);
      check(id, 'no contact made');
      await apps.marketing.call('DELETE', `/api/contacts/${id}/delete`);
      return 'a contact made and deleted';
    });
  },

  async vault() {
    // Vaultwarden's own single sign-on, as its web vault does it: authorize
    // (through Authentik), then a token for the "web" client.
    let token = null;
    await scenario('vault', 'sign-in', async () => {
      if (!env.VAULT_HOST) skip('no host');
      const b = await browser();
      const verifier = crypto.randomBytes(32).toString('base64url');
      const redirect = `https://${env.VAULT_HOST}/sso-connector.html`;
      const q = new URLSearchParams({
        client_id: 'web', redirect_uri: redirect, response_type: 'code', scope: 'api offline_access', state: STAMP,
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', response_mode: 'query', domain_hint: 'oss',
      });
      const r = await b.go(`https://${env.VAULT_HOST}/identity/connect/authorize?${q}`, { stop: (u) => u.startsWith(redirect) });
      const code = new URL(r.url).searchParams.get('code');
      check(code, `Vaultwarden gave no sign-in code (ended at ${new URL(r.url).pathname})`);
      const t = await b.request('POST', `https://${env.VAULT_HOST}/identity/connect/token`, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect, client_id: 'web', scope: 'api offline_access', deviceType: '9', deviceIdentifier: crypto.randomUUID(), deviceName: 'oss-checks' }).toString(),
      });
      check(t.status === 200 && t.body && t.body.access_token, `the token request answered ${t.status}: ${JSON.stringify(t.body).slice(0, 120)}`);
      token = t.body.access_token;
      return 'signed in through Authentik and got a vault token';
    });
    const admin = async () => {
      if (!env.VAULTWARDEN_ADMIN_TOKEN) skip('no VAULTWARDEN_ADMIN_TOKEN');
      const r = await raw('http://vaultwarden:80', env.VAULT_HOST, 'POST', '/admin/', { body: `token=${enc(env.VAULTWARDEN_ADMIN_TOKEN)}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, ok: [302, 303] });
      const c = [].concat(r.headers['set-cookie'] || []).map((x) => x.split(';')[0]).find((x) => x.startsWith('VW_ADMIN='));
      check(c, 'the admin page refused the admin token');
      return (method, path, opts = {}) => raw('http://vaultwarden:80', env.VAULT_HOST, method, path, { ...opts, headers: { Cookie: c, ...(opts.headers || {}) } });
    };
    await scenario('vault', 'read', async () => {
      const a = await admin();
      const { body } = await a('GET', '/admin/users');
      return `${body.length} accounts`;
    });
    if (!READ_ONLY) await scenario('vault', 'bw-item', async () => {
      if (!env.CHECKS_VAULT_EMAIL || !env.CHECKS_VAULT_PASSWORD) skip('no CHECKS_VAULT_EMAIL / CHECKS_VAULT_PASSWORD (scripts/seed-canary.sh makes the account)');
      if (!token) skip('no vault token (sign-in failed)');
      // The check account's personal API key, for bw login --apikey.
      const vw = (method, path, opts = {}) => raw('http://vaultwarden:80', env.VAULT_HOST, method, path, opts);
      const { body: pre } = await vw('POST', '/identity/accounts/prelogin', { json: { email: env.CHECKS_VAULT_EMAIL } });
      const iterations = pre.kdfIterations || pre.KdfIterations || 600000;
      const mk = crypto.pbkdf2Sync(env.CHECKS_VAULT_PASSWORD, env.CHECKS_VAULT_EMAIL.toLowerCase(), iterations, 32, 'sha256');
      const masterPasswordHash = crypto.pbkdf2Sync(mk, env.CHECKS_VAULT_PASSWORD, 1, 32, 'sha256').toString('base64');
      const auth = { Authorization: `Bearer ${token}` };
      const { body: profile } = await vw('GET', '/api/accounts/profile', { headers: auth });
      const { body: key } = await vw('POST', '/api/accounts/api-key', { json: { masterPasswordHash }, headers: auth });
      const apiKey = key.apiKey || key.ApiKey;
      check(apiKey, 'no API key for the check account');
      const { bw } = await import('./bw.mjs');
      return bw({ ...env, BW_CLIENTID: `user.${profile.id || profile.Id}`, BW_CLIENTSECRET: apiKey }, ACME('item'));
    });
  },

  async status() {
    await scenario('status', 'sign-in', () => signIn(env.STATUS_HOST, '/account/oidc/login'));
    const kener = (method, path, opts = {}) => raw('http://status:3000', env.STATUS_HOST, method, path, { ...opts, headers: { Authorization: `Bearer ${env.KENER_API_KEY}` } });
    await scenario('status', 'read', async () => {
      const r = await tool('status_current', {});
      return `status answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('status', 'write+delete', async () => {
      if (!env.KENER_API_KEY) skip('no KENER_API_KEY');
      const now = Math.floor(Date.now() / 1000) + 30 * 86400;
      const { body } = await kener('POST', '/api/incident', { json: { title: ACME('incident'), start_date_time: now, end_date_time: now + 60, state: 'RESOLVED', tags: [] } });
      const id = body.id || (body.incident && body.incident.id);
      check(id, 'no incident made');
      await kener('DELETE', `/api/incident/${id}`, { ok: [404] });
      return 'an incident made and deleted';
    });
  },

  async helpdesk() {
    await scenario('helpdesk', 'sign-in', () => signIn(env.HELPDESK_HOST, '/api/v1/oidc/1/login'));
    await scenario('helpdesk', 'read', async () => {
      const r = await tool('helpdesk_search_articles', { query: 'a' });
      return `articles answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('helpdesk', 'write+delete', async () => {
      if (!apps.helpdesk) skip('no HELPDESK_API_TOKEN');
      const { body } = await apps.helpdesk.call('POST', '/api/v1/tags', { json: { name: `acme-check-${STAMP}` } });
      const id = (body.data || body).id;
      check(id, 'no tag made');
      await apps.helpdesk.call('DELETE', `/api/v1/tags/${id}`);
      return 'a tag made and deleted';
    });
  },

  async social() {
    await scenario('social', 'sign-in', () => signIn(env.SOCIAL_HOST, '/login'));
    await scenario('social', 'read', async () => {
      const r = await tool('social_ideas', {});
      return `ideas answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('social', 'write+delete', async () => {
      const r = await tool('social_add_idea', { title: ACME('idea') });
      const id = r.id || (r.idea && r.idea.id);
      check(id, 'no idea made');
      await apps.social.call('DELETE', `/api/automations/ideas/${id}`, { ok: [404] });
      return 'an idea made and deleted';
    });
  },

  async tables() {
    await scenario('tables', 'sign-in', () => signIn(env.TABLES_HOST, '/api/auth/oidc'));
    await scenario('tables', 'read', async () => {
      const r = await tool('tables_list', {});
      return `tables answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('tables', 'write+delete', async () => {
      const bases = await tool('tables_list', {});
      const base = ((bases.bases || [])[0] || {}).id;
      if (!base) skip('no base in the Tables space (scripts/seed-canary.sh makes one)');
      const { body: tables } = await apps.tables.call('GET', `/api/base/${base}/table`);
      const table = (tables || [])[0];
      if (!table) skip('no table in the first base (scripts/seed-canary.sh makes one)');
      const { body: fields } = await apps.tables.call('GET', `/api/table/${table.id}/field`);
      const name = ((fields || []).find((f) => f.isPrimary) || (fields || [])[0] || {}).name;
      const r = await tool('tables_add_record', { base_id: base, table_id: table.id, fields: { [name]: ACME('record') } });
      const rid = r.added && r.added.id;
      check(rid, 'no record made');
      await apps.tables.call('DELETE', `/api/table/${table.id}/record/${rid}`);
      return `a record made and deleted in ${table.name}`;
    });
  },

  async links() {
    await scenario('links', 'sign-in', () => signIn(env.LINKS_HOST, '/'));
    await scenario('links', 'read', async () => {
      const r = await tool('links_find', {});
      return `links answered (${JSON.stringify(r).length} bytes)`;
    });
    if (!READ_ONLY) await scenario('links', 'redirect+click', async () => {
      const long = `https://example.com/acme-check-${STAMP}`;
      const made = await tool('links_create', { long_url: long, title: ACME('link') });
      const code = String(made.link && made.link.short_url).split('/').pop();
      try {
        const r = await raw('http://caddy:80', env.LINKS_SHORT_HOST, 'GET', `/${code}`, { ok: [301, 302] });
        check(r.headers.location === long, `/${code} answered ${r.status}${r.headers.location ? ` to ${r.headers.location}` : ""}`);
        const n = await until('the click to be counted', async () => {
          const { body } = await apps.links.call('GET', `/rest/v3/short-urls/${code}`);
          const v = body.visitsSummary || {};
          return (v.total || 0) + (v.nonBots || 0) > 0 ? (v.total || v.nonBots) : 0;
        }, 30000, 1000);
        return `redirects and counted ${n} click`;
      } finally {
        await apps.links.call('DELETE', `/rest/v3/short-urls/${code}`, { ok: [404] });
      }
    });
  },

  async assistant() {
    await scenario('assistant', 'sign-in', async () => {
      if (!env.MCP_OIDC_SECRET) skip('no MCP_OIDC_SECRET');
      const b = await browser();
      const redirect = 'http://127.0.0.1:8765/callback';
      const verifier = crypto.randomBytes(32).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const q = new URLSearchParams({ client_id: 'mcp', response_type: 'code', scope: 'openid email profile', redirect_uri: redirect, state: STAMP, code_challenge: challenge, code_challenge_method: 'S256' });
      const r = await b.go(`https://${env.AUTH_HOST}/application/o/authorize/?${q}`, { stop: (u) => u.startsWith(redirect) });
      const code = new URL(r.url).searchParams.get('code');
      check(code, 'Authentik gave no code');
      const tok = await raw('http://authentik-server:9000', env.AUTH_HOST, 'POST', '/application/o/token/', {
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: 'mcp', client_secret: env.MCP_OIDC_SECRET, code_verifier: verifier }).toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      const list = await raw('http://mcp:8080', env.MCP_HOST, 'POST', '/mcp', {
        json: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        headers: { Authorization: `Bearer ${tok.body.access_token}`, Accept: 'application/json, text/event-stream' },
      });
      const text = typeof list.body === 'string' ? list.body : JSON.stringify(list.body);
      const n = (text.match(/"name":/g) || []).length;
      check(n > 0, 'tools/list answered no tools');
      return `signed in and listed ${n} tools`;
    });
    await scenario('assistant', 'read', async () => {
      const r = await raw('http://mcp:8080', env.MCP_HOST, 'GET', '/.well-known/oauth-protected-resource', { ok: [404] });
      check(r.status === 200, `answered ${r.status}`);
      return 'its OAuth metadata answers';
    });
  },

  async rooms() {
    await scenario('rooms', 'sign-in', () => signIn(env.ROOMS_HOST, '/'));
    const staff = (method, path, json) => raw('http://rooms:8080', env.ROOMS_HOST, method, `/api${path}`, { json, headers: { 'X-Rooms-Key': env.ROOMS_API_KEY, 'X-Rooms-As': user.email, 'X-Rooms-As-Name': 'Upgrade checks', 'X-Rooms-Groups': 'app-crm' } });
    await scenario('rooms', 'read', async () => {
      if (!env.ROOMS_API_KEY) skip('no ROOMS_API_KEY');
      const { body } = await staff('GET', '/rooms');
      return `${(body.rooms || []).length} rooms`;
    });
    if (!READ_ONLY) await scenario('rooms', 'write+delete', async () => {
      if (!env.ROOMS_API_KEY) skip('no ROOMS_API_KEY');
      const { body } = await staff('POST', '/library', { kind: 'quote', name: ACME('quote'), text: 'Acme check' });
      check(body.item && body.item.id, 'no library item made');
      await staff('DELETE', `/library/${body.item.id}`);
      return 'a library item made and deleted';
    });
  },

  async launcher() {
    await scenario('launcher', 'sign-in', () => signIn(env.APPS_HOST, '/', async (b) => {
      const me = await b.request('GET', `https://${env.APPS_HOST}/me.json`);
      check(me.status === 200, `me.json answered ${me.status}`);
    }));
  },

  async data() {
    await scenario('data', 's3', async () => {
      if (!profiles.has('pm')) skip('no s3 here (it comes with Projects)');
      if (!env.S3_ACCESS_KEY) skip('no S3_ACCESS_KEY');
      if (READ_ONLY) skip('--read-only');
      const s3 = makeS3(env.S3_ACCESS_KEY, env.S3_SECRET_KEY);
      const bucket = `oss-check-${STAMP}`;
      const body = Buffer.from(ACME('object'));
      await s3('PUT', `/${bucket}`);
      try {
        await s3('PUT', `/${bucket}/check.txt`, body);
        const r = await s3('GET', `/${bucket}/check.txt`);
        check(String(r.body) === String(body), 'read back something else');
        await s3('DELETE', `/${bucket}/check.txt`);
      } finally {
        await s3('DELETE', `/${bucket}`).catch(() => {});
      }
      return 'a bucket and an object written, read back and deleted';
    });
  },
};

// A minimal S3 client (AWS Signature v4) for the workspace's s3 service.
export function makeS3(key, secret, { base = 'http://s3:9000', region = 'us-east-1', send = httpCall } = {}) {
  const h = (d) => crypto.createHash('sha256').update(d).digest('hex');
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  return async (method, path, body = Buffer.alloc(0)) => {
    const u = new URL(base + path);
    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = now.slice(0, 8);
    const hash = h(body);
    const headers = { host: u.host, 'x-amz-content-sha256': hash, 'x-amz-date': now };
    const signed = Object.keys(headers).sort().join(';');
    const canon = [method, u.pathname, '', ...Object.keys(headers).sort().map((k) => `${k}:${headers[k]}`), '', signed, hash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', now, scope, h(canon)].join('\n');
    const kSign = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${crypto.createHmac('sha256', kSign).update(toSign).digest('hex')}`;
    const res = await send({ method, url: u.href, headers, body: body.length ? body : undefined, timeout: 30000 });
    if (res.status >= 300) throw new Error(`s3 ${method} ${path} answered ${res.status}`);
    return res;
  };
}

const ORDER = ['data', 'authentik', 'flows', 'crm', 'chat', 'booking', 'sign', 'invoice', 'pm', 'marketing', 'vault', 'status', 'helpdesk', 'social', 'tables', 'links', 'assistant', 'rooms', 'launcher'];
const PROFILE = { flows: 'flows', crm: 'crm', chat: 'chat', booking: 'booking', sign: 'sign', invoice: 'invoice', pm: 'pm', marketing: 'marketing', vault: 'vault', status: 'status', helpdesk: 'helpdesk', social: 'social', tables: 'tables', links: 'links', assistant: 'assistant', rooms: 'rooms' };

async function main() {
  const want = ONLY.length ? ONLY : ORDER;
  for (const a of want) {
    if (!CHECKS[a]) { console.log(`skip  ${a.padEnd(10)} -              no checks of its own here`); continue; }
    if (PROFILE[a] && !profiles.has(PROFILE[a])) { if (ONLY.length) console.log(`skip  ${a.padEnd(10)} -              not in this workspace`); continue; }
    await CHECKS[a]();
  }
  const failed = results.filter((r) => r.result === 'FAIL');
  console.log(`RESULT ${results.length} scenarios: ${results.filter((r) => r.result === 'ok').length} ok, ${failed.length} failed, ${results.filter((r) => r.result === 'skip').length} skipped`);
  process.exit(failed.length ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
