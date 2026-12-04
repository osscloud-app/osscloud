// One API client per app, from the container's environment. Apps are called
// on their internal Docker names with their public Host, through the same
// HTTP helper the provisioning code uses (stack/n8n/provisioning/lib/http.js,
// mounted read-only). An app with no credential yet has no client, and its
// tools stay hidden (scripts/setup-mcp.sh says what's missing).

import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import { request as net } from './net.mjs';
import { makeSocial } from './social.mjs';
import { makeEmailCheck } from './ses.mjs';
import { makeSalesSetup } from './sales-setup.mjs';
import { ownHosts } from './fetch-public.mjs';

const require = createRequire(import.meta.url);
const { client, HttpError } = require('../../n8n/provisioning/lib/http.js');
export { HttpError };

// n8n's this.helpers.httpRequest, as far as http.js uses it, over node:http
// so the Host header reaches the app (lib/net.mjs). Redirects aren't
// followed.
export async function request(o) {
  const res = await net({
    method: o.method || 'GET',
    url: o.url,
    headers: o.headers,
    body: o.body === undefined ? undefined : (o.json ? JSON.stringify(o.body) : o.body),
    timeout: o.timeout || 20000,
  });
  let body = res.text;
  if (/json/i.test(String(res.headers['content-type'] || ''))) {
    try { body = JSON.parse(res.text); } catch { /* text */ }
  }
  return o.returnFullResponse ? { statusCode: res.status, headers: res.headers, body } : body;
}

// One header from a name and a value.
const header = (name, value) => ({ [name]: value });

export function makeApps(env, req = request, { fetch } = {}) {
  const apps = {};
  const mk = (base, host, name, headers) => client(req, { base, host, name, headers });

  if (env.TWENTY_API_KEY) {
    apps.crm = { host: env.CRM_HOST, call: mk('http://twenty-server:3000', env.CRM_HOST, 'CRM', { Authorization: 'Bearer ' + env.TWENTY_API_KEY }) };
    // Where email campaign steps send CRM tasks (server.mjs, /hooks/crm-task),
    // and the key they send with them.
    if (env.MCP_N8N_SECRET) {
      apps.crm.taskHook = {
        url: env.MCP_TASK_HOOK_URL || 'http://mcp:8080/hooks/crm-task',
        key: crypto.createHmac('sha256', env.MCP_N8N_SECRET).update('crm-task-hook').digest('hex'),
      };
    }
  }
  if (env.HELPDESK_API_TOKEN) {
    apps.helpdesk = { host: env.HELPDESK_HOST, call: mk('http://helpdesk:9000', env.HELPDESK_HOST, 'Help desk', { Authorization: 'token ' + env.HELPDESK_API_TOKEN }) };
  }
  if (env.INVOICENINJA_ADMIN_EMAIL && env.INVOICENINJA_ADMIN_PASSWORD) {
    apps.invoice = invoiceNinja(mk('http://invoiceninja-nginx:80', env.INVOICE_HOST, 'Invoices', { 'X-Requested-With': 'XMLHttpRequest' }), env);
  }
  if (env.DOCUMENSO_API_TOKEN) {
    apps.sign = { host: env.SIGN_HOST, call: mk('http://documenso:3000', env.SIGN_HOST, 'Sign', { Authorization: env.DOCUMENSO_API_TOKEN }) };
  }
  if (env.TABLES_API_KEY && env.TABLES_SPACE_ID) {
    apps.tables = { host: env.TABLES_HOST, space: env.TABLES_SPACE_ID, call: mk('http://teable:3000', env.TABLES_HOST, 'Tables', { Authorization: 'Bearer ' + env.TABLES_API_KEY }) };
  }
  if (env.PLANE_TOKEN && env.PLANE_WORKSPACE) {
    apps.pm = { host: env.PM_HOST, workspace: env.PLANE_WORKSPACE, call: mk('http://plane-api:8000', env.PM_HOST, 'Projects', { 'X-API-Key': env.PLANE_TOKEN }) };
  }
  if (env.MCP_CHAT_ADMIN_TOKEN && env.MCP_CHAT_BOT_TOKEN && env.MCP_CHAT_TEAM) {
    apps.chat = {
      host: env.CHAT_HOST,
      team: env.MCP_CHAT_TEAM,
      // Reads and membership checks: a token of the provisioner (system
      // admin) of its own. Posts: the Assistant bot, so nothing is posted in
      // a person's name. Both made by scripts/setup-mcp.sh.
      admin: mk('http://mattermost:8065', env.CHAT_HOST, 'Chat', { Authorization: 'Bearer ' + env.MCP_CHAT_ADMIN_TOKEN }),
      bot: mk('http://mattermost:8065', env.CHAT_HOST, 'Chat', { Authorization: 'Bearer ' + env.MCP_CHAT_BOT_TOKEN }),
    };
  }
  if (env.MAUTIC_API_PASSWORD) {
    const basic = Buffer.from('mautic-api:' + env.MAUTIC_API_PASSWORD).toString('base64');
    apps.marketing = {
      host: env.MKT_HOST, call: mk('http://mautic-web:80', env.MKT_HOST, 'Email marketing', { Authorization: 'Basic ' + basic }),
      // The workspace's time zone, also Mautic's default (scripts/setup-mautic.sh).
      timeZone: env.TIME_ZONE || 'UTC',
      // The footer text {unsubscribe_text} adds, saved by scripts/setup-mautic.sh.
      footerFile: `${env.AUDIT_DIR || '/data'}/mautic-footer.json`,
    };
    // New addresses are checked with Amazon SES when its keys are set.
    if (env.SES_VALIDATE_ACCESS_KEY_ID && env.SES_VALIDATE_SECRET_ACCESS_KEY) {
      apps.marketing.emailCheck = makeEmailCheck({
        key: env.SES_VALIDATE_ACCESS_KEY_ID, secret: env.SES_VALIDATE_SECRET_ACCESS_KEY,
        region: env.SES_VALIDATE_REGION || undefined, ...(fetch ? { fetch } : {}),
      });
    }
  }
  if (env.KENER_API_KEY) {
    apps.status = { host: env.STATUS_HOST, call: mk('http://status:3000', env.STATUS_HOST, 'Status page', { Authorization: 'Bearer ' + env.KENER_API_KEY }) };
  }
  if (env.MCP_N8N_SECRET) {
    // Webhooks of the workflows made for the assistant (stack/n8n/assistant/).
    const hook = mk('http://n8n:5678', env.FLOWS_HOST, 'Automations', header('X-Assistant-Secret', env.MCP_N8N_SECRET));
    apps.booking = { host: env.BOOK_HOST, hook };
    // Handing a booking to someone else on its page (Booking's change-owner API).
    if (env.BOOKING_OWNER_API_SECRET) {
      apps.booking.owner = mk('http://calcom:3000', env.BOOK_HOST, 'Booking', header('Authorization', 'Bearer ' + env.BOOKING_OWNER_API_SECRET));
    }
    if (env.N8N_API_KEY) {
      apps.flows = { host: env.FLOWS_HOST, hook, api: mk('http://n8n:5678', env.FLOWS_HOST, 'Automations', header('X-N8N-API-KEY', env.N8N_API_KEY)) };
    }
  }
  // Social media (TryPost): on with the social profile and MCP_SOCIAL_KEY
  // (encrypts the stored sign-ins). Calls use each person's own token
  // (lib/social.mjs).
  // With SOCIAL_RENDER_KEY, the social images service as well (brand voice,
  // branded cards and AI pictures).
  if (env.MCP_SOCIAL_KEY && String(env.COMPOSE_PROFILES || '').split(',').map((p) => p.trim()).includes('social')) {
    apps.social = makeSocial({
      call: mk('http://social:80', env.SOCIAL_HOST, 'Social', {}),
      host: env.SOCIAL_HOST, mcpHost: env.MCP_HOST, dir: env.AUDIT_DIR || '/data', key: env.MCP_SOCIAL_KEY,
      timezone: env.TIME_ZONE || 'UTC',
      images: env.SOCIAL_RENDER_KEY
        ? client(req, { base: env.SOCIAL_IMAGES_URL || 'http://social-images:8080', name: 'Social images', headers: { 'X-Render-Key': env.SOCIAL_RENDER_KEY } })
        : null,
    });
  }
  // Notetaker: its gateway (on the platform's host, over HTTPS), with this
  // workspace's key and the signed-in person, as the launcher's Caddy sends
  // them. The gateway checks each person's access itself.
  if (env.NOTETAKER_HOST && env.NOTETAKER_KEY && env.WORKSPACE_ID) {
    apps.notetaker = makeNotetaker(env, fetch || globalThis.fetch);
  }
  // Deal rooms (rooms profile): each call names the person it's for.
  if (env.ROOMS_API_KEY && env.ROOMS_HOST && String(env.COMPOSE_PROFILES || '').split(',').map((p) => p.trim()).includes('rooms')) {
    apps.rooms = {
      host: env.ROOMS_HOST, call: mk('http://rooms:8080', env.ROOMS_HOST, 'Deal rooms', header('X-Rooms-Key', env.ROOMS_API_KEY)),
      // The workspace's own hosts that files can be added from by link.
      ownHosts: ownHosts(env),
    };
  }
  // Links (links profile): short links, with LINKS_API_KEY.
  if (env.LINKS_API_KEY && String(env.COMPOSE_PROFILES || '').split(',').map((p) => p.trim()).includes('links')) {
    apps.links = { host: env.LINKS_HOST, shortHost: env.LINKS_SHORT_HOST, call: mk('http://links:8080', env.LINKS_SHORT_HOST, 'Links', header('X-Api-Key', env.LINKS_API_KEY)) };
  }
  // The sales setup, kept in its own volume (read by Deal rooms too).
  apps.sales = makeSalesSetup({ dir: env.SALES_SETUP_DIR || '/sales', oldDir: env.AUDIT_DIR || '/data' });
  if (env.PROVISION_AK_TOKEN) {
    apps.people = { host: env.AUTH_HOST, call: mk('http://authentik-server:9000', env.AUTH_HOST, 'People', { Authorization: 'Bearer ' + env.PROVISION_AK_TOKEN }) };
  }
  return apps;
}

// Invoice Ninja signs in as the company owner and gets an API token, kept in
// memory for an hour (the pattern of the provisioning adapter). Changes also
// need the password in X-API-PASSWORD.
function invoiceNinja(call, env) {
  let token = null;
  let at = 0;
  async function signIn() {
    const { body } = await call('POST', '/api/v1/login', { json: { email: env.INVOICENINJA_ADMIN_EMAIL, password: env.INVOICENINJA_ADMIN_PASSWORD } });
    const cu = (body.data || []).find((d) => d.is_owner) || (body.data || [])[0];
    if (!cu || !cu.token || !cu.token.token) throw new Error('Invoices: sign-in gave no API token');
    token = cu.token.token;
    at = Date.now();
    return token;
  }
  async function api(method, path, opts = {}) {
    if (!token || Date.now() - at > 60 * 60_000) await signIn();
    const headers = { 'X-API-TOKEN': token, ...(method === 'GET' ? {} : { 'X-API-PASSWORD': env.INVOICENINJA_ADMIN_PASSWORD }) };
    let res = await call(method, path, { ...opts, headers, ok: [401, 403] });
    if (res.status === 401 || res.status === 403) {
      await signIn();
      res = await call(method, path, { ...opts, headers: { ...headers, 'X-API-TOKEN': token } });
    }
    return res;
  }
  return { host: env.INVOICE_HOST, call: api };
}

// The notetaker gateway's /gw/* calls as one person -> the parsed answer.
// A refusal with a message (4xx) becomes that message.
function makeNotetaker(env, fetchFn) {
  const base = `https://${env.NOTETAKER_HOST}/gw`;
  return {
    appsHost: env.APPS_HOST,
    async call(user, method, path, { query, json } = {}) {
      const u = new URL(base + path);
      for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
      let res;
      try {
        res = await fetchFn(u, {
          method,
          headers: {
            'X-Notetaker-Workspace': env.WORKSPACE_ID,
            'X-Notetaker-Key': env.NOTETAKER_KEY,
            'X-Person-Email': user.email,
            'X-Person-Name': user.name || '',
            'X-Person-Groups': (user.groups || []).join('|'),
            ...(json ? { 'Content-Type': 'application/json' } : {}),
          },
          body: json ? JSON.stringify(json) : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(20000),
        });
      } catch {
        throw new HttpError('Notetaker: no answer', 503);
      }
      const text = await res.text();
      let body = text;
      try { body = JSON.parse(text); } catch { /* text */ }
      if (res.status >= 400) {
        const said = res.status < 500 && body && typeof body.error === 'string' ? body.error : null;
        const e = new HttpError(said || `Notetaker ${method} ${path} -> ${res.status}`, res.status, body);
        if (said) e.userMessage = said;
        throw e;
      }
      return body;
    },
  };
}
