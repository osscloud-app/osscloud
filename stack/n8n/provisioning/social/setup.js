// Run by scripts/setup-social.sh inside the n8n container. Writes
// /home/node/.n8n/social/settings.json, read by the Social workflows. Only
// n8n's user can read it.
//
//   node setup.js write        stdin: KEY=VALUE lines
//   node setup.js status       prints what is set (never secrets)
//   node setup.js links        stdin: LINKS_KEY, LINKS_SHORT_HOST; sets only the Links part
//   node setup.js crm-fields   stdin: CRM_HOST, CRM_KEY; adds the company link fields

const fs = require('fs');

const DIR = '/home/node/.n8n/social';
const FILE = DIR + '/settings.json';

function stdinEnv() {
  const env = {};
  for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

// A whole number from the settings, within [min, max], else the default.
const num = (v, d, min, max) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : d;
};

// Links (Shlink): short links in posts when its key is set.
const links = (e) => ({ url: 'http://links:8080', key: e.LINKS_KEY || '', host: e.LINKS_SHORT_HOST || '' });

function build(e) {
  return {
    timezone: e.TIME_ZONE || 'UTC',
    webhookSecret: e.WEBHOOK_SECRET || '',
    trypost: { url: 'http://social:80', host: e.SOCIAL_HOST, apiKey: e.API_KEY || '' },
    chat: {
      url: 'http://mattermost:8065', host: e.CHAT_HOST || '', token: e.CHAT_TOKEN || '',
      channelId: e.CHAT_CHANNEL_ID || '', celebrationsChannelId: e.CELEBRATIONS_CHANNEL_ID || '', celebrationsBotId: e.CELEBRATIONS_BOT_ID || '',
      approvalsChannelId: e.APPROVALS_CHANNEL_ID || '', team: e.CHAT_TEAM || '',
    },
    claude: { key: e.ANTHROPIC_API_KEY || '', model: e.ANTHROPIC_MODEL || 'claude-opus-5-5' },
    crm: { url: 'http://twenty-server:3000', host: e.CRM_HOST || '', key: e.CRM_KEY || '' },
    quotePages: String(e.QUOTE_PAGES || '').split(/[\s,]+/).filter((u) => /^https:\/\/[^\s]+$/.test(u)).slice(0, 5),
    // Outside sites research may quote facts from: plain host names.
    sources: String(e.SOURCE_SITES || '').split(/[\s,]+/).map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
      .filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)).slice(0, 60),
    images: { url: 'http://social-images:8080', key: e.RENDER_KEY || '' },
    automations: { url: 'http://social:80', key: e.AUTOMATIONS_KEY || '' },
    links: links(e),
    weekly: {
      maxPosts: num(e.WEEKLY_MAX_POSTS, 12, 1, 30),
      aiPictures: num(e.WEEKLY_AI_PICTURES, 2, 0, 5),
      blogUrl: /^https:\/\/[^\s]+$/.test(e.WEEKLY_BLOG_URL || '') ? e.WEEKLY_BLOG_URL.replace(/\/+$/, '') : '',
    },
  };
}

// X, Instagram and Facebook link fields on CRM companies, each added when
// missing, for tagging in posts. -> the names it added
const LINK_FIELDS = { xLink: ['X', 'IconBrandX'], instagramLink: ['Instagram', 'IconBrandInstagram'], facebookLink: ['Facebook', 'IconBrandFacebook'] };
async function ensureCompanyLinks(call) {
  const body = (await call('GET', '/rest/metadata/objects', { query: { limit: 200 } })).body;
  const inner = body && body.data && !Array.isArray(body.data) ? Object.values(body.data)[0] : null;
  const objects = Array.isArray(body && body.data) ? body.data : Array.isArray(inner) ? inner : inner && inner.edges ? inner.edges.map((x) => x.node) : [];
  const company = objects.find((o) => o.nameSingular === 'company');
  if (!company) throw new Error('crm: no company object in the metadata');
  const fields = (company.fields && (company.fields.edges ? company.fields.edges.map((e) => e.node) : company.fields)) || [];
  const added = [];
  for (const [name, [label, icon]] of Object.entries(LINK_FIELDS)) {
    if (fields.some((f) => f.name === name)) continue;
    await call('POST', '/rest/metadata/fields', { json: { objectMetadataId: company.id, name, label, type: 'LINKS', isNullable: true, icon } });
    added.push(name);
  }
  return added;
}

const cmd = require.main === module ? process.argv[2] : null;
if (cmd === null) {
  module.exports = { build, links, ensureCompanyLinks };
} else if (cmd === 'crm-fields') {
  const e = stdinEnv();
  const { client } = require('../lib/http.js');
  const { request } = require('../dev/cli.js');
  const call = client(request, { base: 'http://twenty-server:3000', host: e.CRM_HOST, name: 'CRM', headers: { Authorization: 'Bearer ' + e.CRM_KEY } });
  ensureCompanyLinks(call).then((added) => console.log(added.length ? `added ${added.join(', ')}` : 'already there'), (err) => { console.error(err.message); process.exit(1); });
} else if (cmd === 'write') {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(build(stdinEnv()), null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
  console.log('settings written');
} else if (cmd === 'links') {
  let s;
  try { s = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { console.log('Social isn\'t set up: nothing to change'); process.exit(0); }
  s.links = links(stdinEnv());
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(s, null, 1), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
  console.log(`short links ${s.links.key ? 'on' : 'off'}`);
} else if (cmd === 'status') {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* none */ }
  if (!s) { console.log('not set up'); process.exit(0); }
  console.log(`TryPost key: ${s.trypost.apiKey ? 'set' : 'missing'}; webhook secret: ${s.webhookSecret ? 'set' : 'missing'}`);
  console.log(`chat: ${s.chat.token && s.chat.channelId ? 'on' : 'off'}; wins from celebrations: ${s.chat.celebrationsChannelId ? 'on' : 'off'}; time zone ${s.timezone}`);
  const w = s.weekly || {};
  console.log(`weekly posts: ${s.images && s.images.key && s.automations && s.automations.key ? 'set up' : 'not set up'}; up to ${w.maxPosts} posts and ${w.aiPictures} AI pictures a week; blog: ${w.blogUrl || 'none'}`);
  console.log(`approvals channel: ${s.chat.approvalsChannelId ? 'on' : 'off'}; Claude: ${s.claude && s.claude.key ? 'on' : 'off'}; CRM: ${s.crm && s.crm.key ? 'on' : 'off'}; quote pages: ${(s.quotePages || []).length}; source sites: ${(s.sources || []).length}`);
  console.log(`short links: ${s.links && s.links.key ? `on (${s.links.host})` : 'off'}`);
} else {
  console.error('usage: setup.js write|status|links|crm-fields');
  process.exit(2);
}
