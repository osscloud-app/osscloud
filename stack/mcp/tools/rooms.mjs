// Deal rooms (stack/rooms): everything the room list and editor do. Find and
// sort rooms; draft one from a template or start its page again from one;
// change its page of blocks and design; add files from a web address and
// rename, group, order or remove them; add people (they open the room's one
// link with their email) and reset that link; send the proposal email;
// publish, see versions; mark a deal won, lost or closed and reopen a room;
// edit and show or hide an onboarding room's tabs; answer customers'
// invitations and access requests; save and delete team templates; read who looked at
// what; link a CRM deal and add its people; turn the room's chat on or off
// and read it; see or clear the customer's acceptance; use the proof
// library; set the person's own defaults; see who is working now. For
// people with the CRM in People. Each call goes to the rooms service as the
// signed-in person.

import { str, limit, fail } from './util.mjs';
import { HttpError } from '../lib/apps.mjs';
import { fetchPublic } from '../lib/fetch-public.mjs';

const ROOM = { room_id: str('The room id (from rooms_list or room_create)', 40) };
const PAGE = {
  type: 'object',
  description: 'The whole page: { root: { props: { contact_name, contact_role, contact_email, booking_url, bar, bar_total } }, '
    + 'content: [ { type, props: { id, ...fields } } ] }, top to bottom. Block types and their fields come from room_blocks. '
    + 'Start from the page room_get returns and send it all back changed; keep each block\'s id so its activity carries on. '
    + 'Layout blocks (section, row for 1–4 columns, grid, flex) hold other blocks in their slot fields, each a list of blocks; most blocks have a look (see room_style). '
    + 'The page settings (root) also hold the room-wide design: theme, accent, palette, fonts, heading size and weight, corners, buttons, density. '
    + 'Rich text is simple HTML (p, strong, em, a, ul, ol, li, h2–h4). '
    + 'An embed block takes a link from YouTube, Vimeo, Loom, Google Docs/Sheets/Slides/Forms/Maps, Figma, Calendly, Miro, Typeform, Airtable or Canva; '
    + 'an html block takes code, css and js, run in a sealed-off frame of the height given. '
    + 'Amounts are text, e.g. "4,800"; dates YYYY-MM-DD; images and videos are file ids from room_get. '
    + 'A Price options block (options) has options [{ name, price (a number), per, one_time (a fee added to the first payment), one_time_label, about, features (one per line), recommended }] and addons [{ name, price, per, per_unit, about }]; '
    + 'with unit_label (e.g. "seats") its prices are per group of unit_group (1: per unit) for quantity units, rounded up, per_unit add-ons too, and quantity_editable lets the customer change the quantity within quantity_min and quantity_max; '
    + 'discounts [{ label (shown to the customer), kind: amount | percent, value, on: all | once | recurring, until (YYYY-MM-DD, through the end of that day) }] come off the first payment while they last; '
    + 'with terms the customer accepts when signing: the customer chooses, accepts and signs from the room. '
    + 'A Joint plan block (plan) has steps [{ title, side: us | you | both, owner, due, done }]; the customer can tick steps and add their own.',
  properties: { root: { type: 'object' }, content: { type: 'array', items: { type: 'object' } } },
};

// A marketing asset link's title and extension, from the marketing app's
// API; null when the link isn't one of its /asset/ links or isn't found.
async function marketingAsset(ctx, link) {
  const m = ctx.apps.marketing;
  if (!m || !m.host) return null;
  let u;
  try { u = new URL(link); } catch { return null; }
  if (u.port || u.hostname !== String(m.host).toLowerCase()) return null;
  const slug = (/^\/asset\/([\w:.-]+)$/.exec(u.pathname) || [])[1];
  if (!slug) return null;
  const pick = (a) => (a && a.title ? { title: String(a.title), extension: String(a.extension || '') } : null);
  try {
    const id = (/^(\d+):/.exec(slug) || [])[1];
    if (id) return pick((await m.call('GET', `/api/assets/${id}`)).body.asset);
    for (let start = 0; start < 1000; start += 100) {
      const { body } = await m.call('GET', '/api/assets', { query: { start, limit: 100, orderBy: 'id' } });
      const list = Object.values((body && body.assets) || {});
      const hit = list.find((a) => String(a.downloadUrl || '').split('?')[0].endsWith(`/asset/${slug}`));
      if (hit) return pick(hit);
      if (list.length < 100) return null;
    }
  } catch { /* no title: the file name stays */ }
  return null;
}

const who = (ctx) => ({ 'X-Rooms-As': ctx.user.email, 'X-Rooms-As-Name': encodeURIComponent(ctx.user.name || ''), 'X-Rooms-Groups': (ctx.user.groups || []).join('|') });

async function call(ctx, method, path, json, base = '/api/rooms') {
  const u = ctx.user;
  try {
    const { body } = await ctx.apps.rooms.call(method, `${base}${path}`, {
      json, headers: { 'X-Rooms-As': u.email, 'X-Rooms-As-Name': encodeURIComponent(u.name || ''), 'X-Rooms-Groups': (u.groups || []).join('|') },
    });
    return body;
  } catch (e) {
    if (e instanceof HttpError && e.body && e.body.message) throw fail(e.body.message);
    throw e;
  }
}

const brief = (r) => ({
  id: r.id, title: r.title, company: r.company, status: r.status, version: r.version,
  unpublished_changes: r.draft_changed, owner: r.owner && r.owner.email,
});

const full = (r) => ({
  ...brief(r),
  crm_company_id: r.crm_company_id, crm_opportunity_id: r.crm_opportunity_id,
  template: r.template,
  page: r.page,
  files: r.files.map((f) => ({ id: f.id, kind: f.kind, title: f.title, ...(f.kind === 'pdf' ? { group: f.purpose, ...(f.tab ? { tab: f.tab } : {}) } : {}) })),
  link: r.link,
  people: r.people.filter((p) => !p.revoked).map((p) => ({ id: p.id, name: p.name, email: p.email, last_opened: p.last_seen_at, ...(p.invited_by ? { invited_by: p.invited_by } : {}), ...((p.browsers || []).length ? { browsers: p.browsers.map((b) => ({ browser: b.browser, place: b.place, visits: b.visits, last: b.last, code_checked: !!b.checked })) } : {}) })),
  preview_url: r.preview_url,
  manage_url: r.manage_url,
  crm_deal: r.crm ? { opportunity_id: r.crm.opportunity_id, name: r.crm.name, stage: r.crm.stage, url: r.crm.url } : null,
  payment: r.payment && (r.payment.on || r.payment.invoice) ? {
    on: r.payment.on, customer_in_invoices: r.payment.client ? r.payment.client.name : null, tax: r.payment.tax_set ? r.payment.taxes : null,
    invoice: r.payment.invoice ? { number: r.payment.invoice.number, amount: r.payment.invoice.amount, due: r.payment.invoice.due_date, status: (r.payment.pay || {}).state || 'awaiting', paid: (r.payment.pay || {}).settled || 0, owing: (r.payment.pay || {}).owing ?? r.payment.invoice.amount, url: r.payment.invoice.url } : null,
  } : null,
  chat: r.chat ? { on: r.chat.on, channel: r.chat.channel_url, team_channel: r.chat.team_channel_url } : null,
  acceptance: r.deal ? { status: r.deal.status, by: r.deal.by, option: r.deal.option_name, add_ons: r.deal.addon_names, total: r.deal.total, currency: r.deal.currency, quote: r.deal.quote && r.deal.quote.number, quote_url: r.deal.quote_url, started: r.deal.started_at, signed: r.deal.signed_at } : null,
  stage: r.phase === 'onboarding' ? 'onboarding' : 'sales',
  outcome: r.outcome || null,
  won: !!r.won,
  tabs: r.pages && (r.pages.onboarding || r.pages.support) ? {
    proposal: r.phase === 'onboarding' ? 'the signed proposal (page above); locked' : 'the page above',
    onboarding: r.pages.onboarding ? { page: r.pages.onboarding, shown: r.phase === 'onboarding' ? !(r.tabs_hidden || []).includes('onboarding') : 'after the win' } : null,
    support: r.pages.support ? { page: r.pages.support, shown: r.phase === 'onboarding' ? !(r.tabs_hidden || []).includes('support') : 'after the win' } : null,
  } : null,
  ...(r.kind === 'layout' ? { tab_layout: `${r.layout_for ? `The layout for rooms made from the ${/\btemplate$/i.test(String(r.layout_name).trim()) ? `"${r.layout_name}"` : `"${r.layout_name}" template`} (${r.layout_for})` : 'The team\'s layout, for rooms made from a template without its own layout'}: their Onboarding and Support tabs start from it, each room with its own copy. {company} becomes the customer\'s name. Edit with room_update and tab; PDFs added with room_add_file and tab come with that tab. It isn\'t published.` } : {}),
  not_ready_to_share: (r.not_ready || []).map((g) => ({ tab: g.tab, block_id: g.block, block: g.label, why: g.reason })),
  onboarding_after_win: r.onboarding_on,
  support_after_win: r.support_on,
  invitations_waiting: (r.invites || []).map((i) => (i.kind === 'request' ? { id: i.id, email: i.email, asked_to_join: true, at: i.at } : { id: i.id, name: i.name, email: i.email, invited_by: i.by, at: i.at })),
  plan_from_customer: r.plan_state,
});

const NEXT = 'Give the person preview_url to check, and manage_url to change the page themselves in the editor. Publish with room_publish only after they say it\'s ready. '
  + 'Files: room_add_file from a public https address, or dropped onto the page in the editor.';

export default [
  {
    name: 'rooms_list', app: 'rooms', group: 'crm', title: 'List deal rooms',
    description: 'Deal rooms: a small website per deal. Each room has one link; customers open it and enter their work email, and only emails on the room\'s People list get in. '
      + 'The rooms service searches, filters, sorts and pages (newest change first by default); ask for the next page with offset.',
    input: {
      properties: {
        query: str('Words in the title, company, owner or a customer person\'s name or email', 200),
        status: { type: 'string', enum: ['open', 'draft', 'live', 'archived', 'all'], description: 'Default: open (drafts and live rooms)' },
        mine: { type: 'boolean', description: 'Only rooms the signed-in person owns' },
        title: str('Only rooms whose title has this text', 120),
        company: str('Only rooms whose customer company has this text', 120),
        owner: str('Only rooms whose owner\'s name or email has this text', 120),
        people: { type: 'string', enum: ['0', '1', '2', '5'], description: '"0": nobody on People yet; otherwise at least that many people' },
        updated: { type: 'string', enum: ['1', '7', '30', '90', 'older'], description: 'Changed in the last N days, or "older" than 90 days' },
        sort: { type: 'string', enum: ['updated', 'title', 'company', 'status', 'owner', 'people'], description: 'Default: updated' },
        dir: { type: 'string', enum: ['asc', 'desc'], description: 'Default: desc for updated, asc otherwise' },
        offset: { type: 'integer', minimum: 0, maximum: 100000, description: 'next_offset from the previous page' },
        limit: limit(50),
      },
    },
    async run({ query, status = 'open', mine, title, company, owner, people, updated, sort, dir, offset = 0, limit: n = 20 }, ctx) {
      const q = new URLSearchParams({ status: status === 'all' ? '' : status, offset: String(offset), limit: String(n) });
      if (query) q.set('q', query);
      if (mine) q.set('owner', 'me');
      for (const [k, v] of [['title', title], ['company', company], ['by', owner], ['people', people], ['updated', updated], ['sort', sort], ['dir', dir]]) if (v) q.set(k, v);
      const d = await call(ctx, 'GET', `?${q}`);
      return { total: d.total, next_offset: d.next_offset, rooms: d.rooms.map(brief) };
    },
  },
  {
    name: 'room_get', app: 'rooms', group: 'crm', title: 'Open a deal room',
    description: 'One deal room: its page (blocks), files, its link, the customer\'s people (with the browsers they opened it in), requests waiting, the preview and edit links, and payment (when on: the customer in Invoices, their tax, and the invoice with where its payment stands).',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      return full((await call(ctx, 'GET', `/${encodeURIComponent(room_id)}`)).room);
    },
  },
  {
    name: 'room_create', app: 'rooms', group: 'crm', write: true, title: 'Draft a deal room',
    description: 'Drafts a deal room from a template (room_templates; default proposal). Nobody outside sees it until it\'s published. '
      + 'Templates come with example text: after creating, look the deal up in the CRM and replace it with room_update, from the deal and the call notes. '
      + 'Never invent prices, dates or quotes: ask, or remove the block. ' + NEXT,
    input: {
      properties: {
        title: str('A short name for the team, e.g. "Globex rollout"', 120),
        company: str('The customer\'s company name, as shown in the room', 120),
        template: str('Template id from room_templates (default proposal)', 40),
        crm_company_id: str('The CRM company id, if known', 60),
        crm_opportunity_id: str('The CRM opportunity id, if known', 60),
      },
      required: ['title', 'company'],
    },
    async run(a, ctx) {
      const d = await call(ctx, 'POST', '', { ...a, owner: { email: ctx.user.email, name: ctx.user.name } });
      return { ...full(d.room), next: NEXT };
    },
  },
  {
    name: 'room_update', app: 'rooms', group: 'crm', write: true, title: 'Change a deal room',
    description: 'Changes a room\'s draft: title, company, or the whole page of blocks (add, change, reorder or remove blocks). '
      + 'tab picks which page: "onboarding" or "support" once the room has it (drafted before the win with room_onboarding "draft", or added at the win); the proposal is locked once won. '
      + 'A live room keeps showing the last published version until room_publish. ' + NEXT,
    input: {
      properties: { ...ROOM, title: str('New title', 120), company: str('New company name', 120), page: PAGE, tab: { type: 'string', enum: ['proposal', 'onboarding', 'support'], description: 'Which page to change (default proposal)' } },
      required: ['room_id'],
    },
    async run({ room_id, ...a }, ctx) {
      const d = await call(ctx, 'PUT', `/${encodeURIComponent(room_id)}`, a);
      return { ...full(d.room), next: NEXT };
    },
  },
  {
    name: 'room_templates', app: 'rooms', group: 'crm', title: 'Deal room templates',
    description: 'The templates a new room can start from: built-in ones and the team\'s own, each with its blocks in order. A team template with own_tab_layout gives its rooms their Onboarding and Support tabs from its own layout (room_onboarding "layout" with template).',
    input: { properties: {} },
    async run(_, ctx) {
      const [t, l] = await Promise.all([call(ctx, 'GET', '', undefined, '/api/templates'), call(ctx, 'GET', '?list=1', undefined, '/api/layouts')]);
      const own = new Set((l.layouts || []).filter((x) => x.template && x.room_id).map((x) => x.template));
      return { templates: t.templates.map((x) => (x.team ? { ...x, own_tab_layout: own.has(x.id) } : x)) };
    },
  },
  {
    name: 'room_blocks', app: 'rooms', group: 'crm', title: 'Deal room blocks',
    description: 'Every block a room page can have, what it is for and its fields (type, label, options, limits), and the page settings (root). Read before writing a page.',
    input: { properties: {} },
    async run(_, ctx) {
      const d = await call(ctx, 'GET', '', undefined, '/api/blocks');
      return { root: d.root, blocks: d.blocks };
    },
  },
  {
    name: 'room_save_template', app: 'rooms', group: 'crm', write: true, title: 'Save a deal room as a template',
    description: 'Saves a room\'s page as a template for the whole team, with the images and videos it shows but without its PDFs or contact details. It shows when anyone makes a new room.',
    input: {
      properties: { ...ROOM, name: str('Template name, e.g. "Pilot proposal"', 60), about: str('What it\'s for, in one line', 200) },
      required: ['room_id', 'name'],
    },
    async run({ room_id, name, about }, ctx) {
      return (await call(ctx, 'POST', '', { room_id, name, about }, '/api/templates')).template;
    },
  },
  {
    name: 'room_style', app: 'rooms', group: 'crm', write: true, title: 'Change a deal room\'s design',
    description: 'Changes how a room looks without rewriting its page. design (room-wide): theme auto|light|dark; accent #rrggbb (null: the workspace brand); '
      + 'palette neutral|warm|cool|contrast; font_head and font_body brand|sans|serif|rounded|geometric|humanist|mono; heading_size s|m|l|xl; '
      + 'heading_weight 500|600|700|800; corners sharp|soft|round; buttons square|rounded|pill; button_style filled|outline; density compact|comfortable|airy. '
      + 'blocks: [{block_id (from room_get), look}], where look takes bg none|soft|white|dark|brand|custom|image, bg_color #rrggbb (with custom), '
      + 'bg_image (an image file id, with image), overlay none|light|dark, text auto|dark|light|custom, text_color #rrggbb, space none|s|m|l|xl|custom, '
      + 'space_top and space_bottom 0–320 (with custom), width narrow|normal|wide|full, align left|center, size s|m|l, border, shadow (true/false). '
      + 'Only the settings given change; null clears one. Hero and Space blocks have their own fields instead (room_update). ' + NEXT,
    input: {
      properties: {
        ...ROOM,
        design: { type: 'object', description: 'Room-wide design settings to change' },
        blocks: {
          type: 'array', maxItems: 100, description: 'Blocks whose look changes',
          items: { type: 'object', properties: { block_id: str('The block\'s id from room_get', 64), look: { type: 'object' } }, required: ['block_id', 'look'] },
        },
      },
      required: ['room_id'],
    },
    async run({ room_id, design, blocks }, ctx) {
      const d = await call(ctx, 'PUT', `/${encodeURIComponent(room_id)}/style`, { design, blocks });
      return { ...full(d.room), next: NEXT };
    },
  },
  {
    name: 'room_apply_template', app: 'rooms', group: 'crm', write: true, title: 'Start a deal room\'s page again from a template',
    description: 'Replaces a room\'s whole draft page with a template (room_templates), filled in for this room\'s company and owner; tabs drafted from then on start from that template\'s layout. '
      + 'The current draft page is lost (published versions stay); say so and get a yes first. ' + NEXT,
    input: { properties: { ...ROOM, template: str('Template id from room_templates', 40) }, required: ['room_id', 'template'] },
    async run({ room_id, template }, ctx) {
      const t = await call(ctx, 'GET', `/${encodeURIComponent(template)}?room=${encodeURIComponent(room_id)}`, undefined, '/api/templates');
      const d = await call(ctx, 'PUT', `/${encodeURIComponent(room_id)}`, { page: t.page, template });
      return { ...full(d.room), next: NEXT };
    },
  },
  {
    name: 'room_delete_template', app: 'rooms', group: 'crm', write: true, title: 'Delete a team template',
    description: 'Deletes one of the team\'s own templates (built-in ones can\'t be), and its tab layout if it has one. Rooms made from it don\'t change.',
    input: { properties: { template: str('Team template id from room_templates', 40) }, required: ['template'] },
    async run({ template }, ctx) {
      await call(ctx, 'DELETE', `/${encodeURIComponent(template)}`, undefined, '/api/templates');
      return { deleted: true };
    },
  },
  {
    name: 'room_add_file', app: 'rooms', group: 'crm', write: true, title: 'Add a file to a deal room',
    description: 'Downloads a PDF, an MP4 video (up to 100 MB here) or a PNG/JPEG/WebP image from a public https address and adds it to the room. '
      + 'PDFs show in Files blocks: on every tab, or with tab only on the Onboarding or Support tab (never on the proposal); to show an image or video, put its file id in a block (room_update), or as a background (room_style). '
      + 'Only public addresses (asset links from the workspace\'s Email marketing app work too); files from the person\'s computer are dropped onto the page in the editor instead.',
    input: {
      properties: {
        ...ROOM, url: str('The file\'s https address', 1000), title: str('Title shown in the room (default: the file name)', 120),
        group: { type: 'string', enum: ['read', 'procurement'], description: 'PDFs only: "read" (default) or "procurement"' },
        tab: { type: 'string', enum: ['onboarding', 'support'], description: 'PDFs only: show it only on this tab (default: every tab)' },
      },
      required: ['room_id', 'url'],
    },
    async run({ room_id, url, title, group, tab }, ctx) {
      let got;
      try { got = await (ctx.fetchPublic || fetchPublic)(url, { maxBytes: 100 * 1024 * 1024, own: ctx.apps.rooms.ownHosts }); } catch (e) { throw fail(`Couldn't download it: ${e.message}`); }
      let name = got.name.slice(0, 200);
      let named = title;
      const asset = /\.\w+$/.test(name) ? null : await marketingAsset(ctx, url);
      if (asset) {
        name = `${asset.title.replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 180) || name}${asset.extension ? `.${asset.extension}` : ''}`;
        named = title || asset.title.slice(0, 120);
      }
      const kind = got.type === 'application/pdf' || /\.pdf$/i.test(name) ? 'pdf'
        : got.type === 'video/mp4' || /\.mp4$/i.test(name) ? 'video'
          : /^image\/(png|jpeg|webp)$/.test(got.type) || /\.(png|jpe?g|webp)$/i.test(name) ? 'image' : '';
      if (!kind) throw fail('That isn\'t a PDF, an MP4 video or a PNG, JPEG or WebP image.');
      const q = new URLSearchParams({ kind, name, title: named || name.replace(/\.[^.]+$/, ''), ...(kind === 'pdf' ? { purpose: group || 'read', ...(tab ? { tab } : {}) } : {}) });
      try {
        const { body } = await ctx.apps.rooms.call('POST', `/api/rooms/${encodeURIComponent(room_id)}/files?${q}`, {
          body: got.buffer, headers: { ...who(ctx), 'Content-Type': got.type || 'application/octet-stream' }, timeout: 120000,
        });
        return { file: body.file, files: full(body.room).files, next: NEXT };
      } catch (e) {
        if (e instanceof HttpError && e.body && e.body.message) throw fail(e.body.message);
        throw e;
      }
    },
  },
  {
    name: 'room_update_file', app: 'rooms', group: 'crm', write: true, title: 'Rename, group or move a deal room file',
    description: 'Changes a file\'s title, its group (PDFs: read or procurement), the tab it shows on (PDFs: onboarding, support, or "every" for all tabs) or its place in the list (position, 0 first). File ids are in room_get.',
    input: {
      properties: {
        ...ROOM, file_id: str('The file\'s id from room_get', 20), title: str('New title', 120),
        group: { type: 'string', enum: ['read', 'procurement'] }, tab: { type: 'string', enum: ['onboarding', 'support', 'every'] }, position: { type: 'integer', minimum: 0, maximum: 500 },
      },
      required: ['room_id', 'file_id'],
    },
    async run({ room_id, file_id, title, group, tab, position }, ctx) {
      const d = await call(ctx, 'PUT', `/${encodeURIComponent(room_id)}/files/${encodeURIComponent(file_id)}`, { title, purpose: group, position, ...(tab ? { tab: tab === 'every' ? '' : tab } : {}) });
      return { files: full(d.room).files };
    },
  },
  {
    name: 'room_remove_file', app: 'rooms', group: 'crm', write: true, title: 'Remove a file from a deal room',
    description: 'Removes a file from the room\'s draft; blocks that showed it are left empty. Published versions keep it until the next publish.',
    input: { properties: { ...ROOM, file_id: str('The file\'s id from room_get', 20) }, required: ['room_id', 'file_id'] },
    async run({ room_id, file_id }, ctx) {
      const d = await call(ctx, 'DELETE', `/${encodeURIComponent(room_id)}/files/${encodeURIComponent(file_id)}`);
      return { files: full(d.room).files };
    },
  },
  {
    name: 'room_versions', app: 'rooms', group: 'crm', title: 'A deal room\'s published versions',
    description: 'Every published version of a room, newest first, with when, who and the note people saw.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      return { versions: (await call(ctx, 'GET', `/${encodeURIComponent(room_id)}/versions`)).versions };
    },
  },
  {
    name: 'room_outcome', app: 'rooms', group: 'crm', write: true, title: 'Mark a deal room won, lost or closed, or reopen it',
    description: 'outcome "won": moves the linked CRM deal to its won stage and gives the room the tabs that are on for it (onboarding_after_win, support_after_win) to fill in (room_update with tab) and publish; with neither on, the room closes read only. '
      + '"lost": moves the deal to its lost stage and closes the room. "close": closes it without changing the deal. "reopen": opens a closed room again. '
      + 'A closed room opens read only for its people, who can still message the team; its Chat channels are archived until they do. Get a yes first.',
    input: { properties: { ...ROOM, outcome: { type: 'string', enum: ['won', 'lost', 'close', 'reopen'] } }, required: ['room_id', 'outcome'] },
    async run({ room_id, outcome }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/outcome`, { outcome });
      return { ...full(d.room), ...(d.note ? { note: d.note } : {}) };
    },
  },
  {
    name: 'room_onboarding', app: 'rooms', group: 'crm', write: true, title: 'A deal room\'s Onboarding and Support tabs',
    description: 'action "draft" with tab: drafts that tab before the win from its layout (the one for the room\'s template, else the team\'s, else the built-in page), as this room\'s own copy to change for this deal; changes to it are published with the room, and customers see it once the deal is won, when its contact becomes the onboarding lead or support person. '
      + '"again" with tab: starts the tab over from its layout (in a layout itself: from the built-in page); what\'s on it is replaced, so get a yes first. '
      + '"layout": a layout room to edit with room_update and tab: with template (a team template id), that template\'s own layout (made the first time as a copy of the team\'s); without, the team\'s layout. Changing a layout only changes tabs drafted after it. '
      + '"start": gives a won room the tabs that are on for it (both, when neither is), keeping tabs drafted before (the proposal stays as signed). '
      + '"show" or "hide" with tab: shows or hides that tab for customers at once; a hidden tab keeps its content. Showing a tab whose published page isn\'t ready to share is refused unless force (only when the person says so). '
      + 'The first publish with the Onboarding tab showing emails each customer its welcome. Edit the tabs with room_update and tab.',
    input: { properties: { room_id: str('The room id (from rooms_list or room_create); not needed for "layout"', 40), action: { type: 'string', enum: ['draft', 'again', 'layout', 'start', 'show', 'hide'] }, template: str('For "layout": a team template id (room_templates); leave out for the team\'s layout', 40), tab: { type: 'string', enum: ['onboarding', 'support'], description: 'For draft, again, show and hide' }, force: { type: 'boolean', description: 'Show a tab that isn\'t ready to share (only when the person says so)' } }, required: ['action'] },
    async run({ room_id, action, tab, force, template }, ctx) {
      if (action === 'layout') return full((await call(ctx, 'GET', template ? `?template=${encodeURIComponent(template)}` : '', undefined, '/api/layouts')).room);
      if (!room_id) throw fail('Say which room.');
      const id = encodeURIComponent(room_id);
      if (action === 'start') return full((await call(ctx, 'POST', `/${id}/onboarding`, {})).room);
      if (!tab) throw fail('Say which tab: onboarding or support.');
      if (action === 'draft' || action === 'again') return full((await call(ctx, 'POST', `/${id}/tabs`, { tab, again: action === 'again' })).room);
      const r = (await call(ctx, 'GET', `/${id}`)).room;
      const hidden = new Set(r.tabs_hidden || []);
      if (action === 'hide') hidden.add(tab); else hidden.delete(tab);
      return full((await call(ctx, 'PUT', `/${id}/settings`, { tabs_hidden: [...hidden], force: force === true })).room);
    },
  },
  {
    name: 'room_settings', app: 'rooms', group: 'crm', write: true, title: 'A deal room\'s settings',
    description: 'onboarding_after_win and support_after_win: whether a won room gets an Onboarding tab and a Support tab (neither: it closes read only); on a room that has its tabs they show or hide the tab, adding it if missing. Leave a setting out to keep it.',
    input: { properties: { ...ROOM, onboarding_after_win: { type: 'boolean' }, support_after_win: { type: 'boolean' } }, required: ['room_id'] },
    async run({ room_id, onboarding_after_win, support_after_win }, ctx) {
      const body = {};
      if (typeof onboarding_after_win === 'boolean') body.onboarding_on = onboarding_after_win;
      if (typeof support_after_win === 'boolean') body.support_on = support_after_win;
      return full((await call(ctx, 'PUT', `/${encodeURIComponent(room_id)}/settings`, body)).room);
    },
  },
  {
    name: 'room_invitation', app: 'rooms', group: 'crm', write: true, title: 'Approve or decline a customer\'s invitation or access request',
    description: 'Customers invite colleagues from the room: someone at their own company\'s email domain joins at once; anyone else waits. Someone who opens the room link with an email not on People asks to join (asked_to_join). '
      + 'Both wait in invitations_waiting (room_get) until approved, which adds them to People and emails them the room link, or declined. Get a yes first.',
    input: { properties: { ...ROOM, invitation_id: str('From invitations_waiting in room_get', 20), approve: { type: 'boolean' } }, required: ['room_id', 'invitation_id', 'approve'] },
    async run({ room_id, invitation_id, approve }, ctx) {
      return full((await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/invites/${encodeURIComponent(invitation_id)}`, { approve })).room);
    },
  },
  {
    name: 'room_archive', app: 'rooms', group: 'crm', write: true, title: 'Close a deal room',
    description: 'Closes a room without changing the deal (room_outcome marks it won or lost). Its link opens it read only for its people, who can still message the team; the room, its versions and activity are kept. Get a yes first.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/archive`, {});
      return brief(d.room);
    },
  },
  {
    name: 'room_add_person', app: 'rooms', group: 'crm', write: true, title: 'Add someone to a deal room\'s People',
    description: 'Adds someone from the customer to People, so the room link lets them in with their work email. Returns the room link (the same for everyone; it works once the room is published). Nothing is sent: room_send_proposal emails it, or the seller sends it.',
    input: {
      properties: { ...ROOM, name: str('Their name', 100), email: str('Their work email', 200), crm_person_id: str('Their CRM person id, if known', 60) },
      required: ['room_id', 'name', 'email'],
    },
    async run({ room_id, ...a }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/people`, a);
      return { ...d.person, works_now: d.live };
    },
  },
  {
    name: 'room_remove_person', app: 'rooms', group: 'crm', write: true, title: 'Remove someone from a deal room',
    description: 'Takes someone off People (person id from room_get): the browsers they opened the room in can\'t open it any more.',
    input: { properties: { ...ROOM, person_id: str('Their id from room_get', 20) }, required: ['room_id', 'person_id'] },
    async run({ room_id, person_id }, ctx) {
      await call(ctx, 'DELETE', `/${encodeURIComponent(room_id)}/people/${encodeURIComponent(person_id)}`);
      return { removed: true };
    },
  },
  {
    name: 'room_send_proposal', app: 'rooms', group: 'crm', write: true, writeWhen: (a) => a.send === true, title: 'Send the proposal email for a deal room',
    description: 'The proposal email with the room link, from the person\'s template (room_my_defaults). Without send: the draft (to, subject, body) to show the person. '
      + 'With send true: one email from Deal rooms to those People (all with an email by default), every recipient in To, the person in Cc (or sent a copy with cc_me false), replies to them; logged in the room and on the CRM deal. '
      + 'The room must be published. Show the draft and get a yes first.',
    input: {
      properties: {
        ...ROOM,
        to: { type: 'array', items: { type: 'string' }, description: 'Emails of people on the room\'s People (default: all with an email)' },
        subject: str('This email\'s subject (default: from the template)', 200),
        body: str('This email\'s text (default: from the template)', 10000),
        cc_me: { type: 'boolean', description: 'The person in Cc (default true)' },
        send: { type: 'boolean', description: 'true sends it; otherwise only the draft comes back' },
      },
      required: ['room_id'],
    },
    async run({ room_id, to, subject, body, cc_me, send }, ctx) {
      const id = encodeURIComponent(room_id);
      if (send !== true) {
        const p = (await call(ctx, 'GET', `/${id}/proposal`)).proposal;
        const only = Array.isArray(to) ? p.to.filter((t) => to.map((e) => String(e).toLowerCase()).includes(t.email)) : p.to;
        return { to: only, cc: p.me.email, subject: p.subject, body: p.body, published: p.live, can_send_from_deal_rooms: p.email_on, ...(Array.isArray(to) && only.length !== p.to.length ? { note: 'first_names in the body is filled for everyone; it is filled for the chosen people when sent without a body' } : {}) };
      }
      const d = await call(ctx, 'POST', `/${id}/proposal/send`, { via: 'deal rooms', to, subject, body, cc_me });
      return { sent: d.sent };
    },
  },
  {
    name: 'room_reset_link', app: 'rooms', group: 'crm', write: true, title: 'Reset a deal room\'s link',
    description: 'Replaces the room link with a new one; the old link stops working. Browsers already in the room stay in but need the new link to come back. Get a yes first.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      return { link: (await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/link/reset`, {})).room.link };
    },
  },
  {
    name: 'room_publish', app: 'rooms', group: 'crm', write: true, title: 'Publish a deal room',
    description: 'Makes the draft what the customer sees, as a new version. Call it only after the person has seen the preview and said to publish. '
      + 'The note shows the room\'s people what\'s new on their next visit. An onboarding room\'s tabs must be ready to share first (not_ready_to_share in room_get: '
      + 'template example text, [placeholders], empty Files blocks, no contact): fix them with room_update, or publish anyway with force true only when the person says so.',
    input: { properties: { ...ROOM, note: str('What changed, in a few words (optional)', 300), force: { type: 'boolean', description: 'Publish even though tabs aren\'t ready (only when the person says so)' } }, required: ['room_id'] },
    async run({ room_id, note, force }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/publish`, { note, force: force === true });
      return { published_version: d.version, people: full(d.room).people };
    },
  },
  {
    name: 'room_discard_changes', app: 'rooms', group: 'crm', write: true, title: 'Discard a deal room\'s unpublished changes',
    description: 'Puts the draft back to the last published version (what customers see now): the page, the tabs once published, the title, the company and the published PDFs. '
      + 'Changes since that publish are lost, so call it only when the person says to discard them. unpublished_changes in room_get shows whether there are any.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/discard`, {});
      return { ...full(d.room), next: NEXT };
    },
  },
  {
    name: 'room_activity', app: 'rooms', group: 'crm', title: 'Who looked at a deal room',
    description: 'Visits per person (with time and device), recent visits with the browser and rough place, time on each block of the room, the buttons, links, files and questions clicked most (clicked), how far visits got down each tab (scrolled: the percent of visits that reached each block), files opened, and proposal emails sent. clicks is how many clicks were recorded.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      const { clicks, depth, ...a } = (await call(ctx, 'GET', `/${encodeURIComponent(room_id)}/activity`)).activity;
      return { ...a, clicks: (clicks || []).length };
    },
  },
  {
    name: 'room_link_deal', app: 'rooms', group: 'crm', write: true, title: 'Link a deal room to a CRM deal',
    description: 'Link the room to a CRM opportunity (crm_search finds it). The deal gets a "Deal room" link and a note; publishing then moves it to the proposal stage, and opens, acceptance, signing and chat show on its timeline. With add_people, everyone on the deal with an email gets a link (nothing is sent).',
    input: { properties: { ...ROOM, opportunity_id: str('The CRM opportunity id', 64), add_people: { type: 'boolean', description: 'Also add the deal\'s people to People' } }, required: ['room_id', 'opportunity_id'] },
    async run({ room_id, opportunity_id, add_people }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/crm`, { opportunity_id, people: !!add_people });
      return { linked: full(d.room).crm_deal, people_added: d.added };
    },
  },
  {
    name: 'room_unlink_deal', app: 'rooms', group: 'crm', write: true, title: 'Unlink a deal room from its CRM deal',
    description: 'Stop linking the room to its CRM deal. Nothing is deleted in the CRM.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      await call(ctx, 'DELETE', `/${encodeURIComponent(room_id)}/crm`);
      return { unlinked: true };
    },
  },
  {
    name: 'room_deal_people', app: 'rooms', group: 'crm', title: 'People on a deal room\'s CRM deal',
    description: 'The linked deal\'s point of contact and its company\'s people with an email, and whether each is already on the room\'s People.',
    input: { properties: ROOM, required: ['room_id'] },
    async run({ room_id }, ctx) {
      return (await call(ctx, 'GET', `/${encodeURIComponent(room_id)}/crm/people`)).people;
    },
  },
  {
    name: 'room_add_deal_people', app: 'rooms', group: 'crm', write: true, title: 'Add the deal\'s people to a room',
    description: 'Add people on the linked CRM deal to People: those emails, or everyone not added yet. Nothing is sent; room_send_proposal emails them the room link.',
    input: { properties: { ...ROOM, emails: { type: 'array', items: { type: 'string' }, description: 'Only these people (optional)' } }, required: ['room_id'] },
    async run({ room_id, emails }, ctx) {
      const d = await call(ctx, 'POST', `/${encodeURIComponent(room_id)}/crm/people`, { emails });
      return { added: d.added, people: full(d.room).people };
    },
  },
  {
    name: 'room_chat', app: 'rooms', group: 'crm', write: true, writeWhen: (a) => typeof a.on === 'boolean', title: 'A deal room\'s chat',
    description: 'Read the conversation between the room\'s customers and the team. With on true or false, turn the room\'s chat box on or off; on makes the room\'s Chat channels (one shared with the customer, one team-only) and adds the person. Replies are written in the room\'s Chat channel.',
    input: { properties: { ...ROOM, on: { type: 'boolean', description: 'Turn the chat box on (true) or off (false); leave out to only read' }, messages: limit(50) }, required: ['room_id'] },
    async run({ room_id, on, messages }, ctx) {
      const id = encodeURIComponent(room_id);
      let room = null;
      if (typeof on === 'boolean') room = (await call(ctx, 'PUT', `/${id}/settings`, { chat_on: on })).room;
      const list = (await call(ctx, 'GET', `/${id}/chat`)).messages || [];
      if (!room) room = (await call(ctx, 'GET', `/${id}`)).room;
      return { chat: full(room).chat, messages: list.slice(-(messages || 20)).map((m) => ({ from: m.from, name: m.name, text: m.text, about: m.context, at: m.at })) };
    },
  },
  {
    name: 'room_acceptance', app: 'rooms', group: 'crm', write: true, writeWhen: (a) => a.action === 'clear', title: 'A deal room\'s acceptance and signing',
    description: 'Where the customer\'s Accept and sign stands: what they chose, the quote in Invoices, waiting for the signature or signed. action "check" asks Sign now; "clear" removes an unsigned acceptance so they can accept again (a signed one stays).',
    input: { properties: { ...ROOM, action: { type: 'string', enum: ['check', 'clear'], description: 'Optional' } }, required: ['room_id'] },
    async run({ room_id, action }, ctx) {
      const id = encodeURIComponent(room_id);
      const room = action === 'check' ? (await call(ctx, 'POST', `/${id}/deal/check`)).room : action === 'clear' ? (await call(ctx, 'POST', `/${id}/deal/reset`)).room : (await call(ctx, 'GET', `/${id}`)).room;
      return full(room).acceptance || { status: 'not started' };
    },
  },
  {
    name: 'room_library', app: 'rooms', group: 'crm', title: 'The proof library',
    description: 'The team\'s reusable proof: customer quotes, numbers, logos and stories, with their ids.',
    input: { properties: {} },
    async run(_a, ctx) {
      return (await call(ctx, 'GET', '', undefined, '/api/library')).items.map((x) => ({ ...x, added_by: undefined }));
    },
  },
  {
    name: 'room_library_add', app: 'rooms', group: 'crm', write: true, title: 'Add to the proof library',
    description: 'Add a customer quote (text, by, company), a number (value, label), a story (title, text, url) or a logo (name and a public https image_url, PNG/JPEG/WebP up to 2 MB). Only add proof the person gives you or confirms; never make up quotes or numbers.',
    input: {
      properties: {
        kind: { type: 'string', enum: ['quote', 'stat', 'story', 'logo'] },
        text: str('Quote or story text', 1000), by: str('Who said it', 100), company: str('Their company', 100),
        value: str('The number, e.g. 98%', 20), label: str('What it counts', 80),
        title: str('Story title', 120), url: str('Story link (https://)', 300),
        name: str('Logo company name', 80), image_url: str('Logo image address (https://)', 500),
      },
      required: ['kind'],
    },
    async run(a, ctx) {
      if (a.kind !== 'logo') return (await call(ctx, 'POST', '', a, '/api/library')).item;
      if (!a.image_url) throw fail('A logo needs image_url.');
      let got;
      try { got = await (ctx.fetchPublic || fetchPublic)(a.image_url, { maxBytes: 2 * 1024 * 1024, own: ctx.apps.rooms.ownHosts }); } catch (e) { throw fail(`Couldn't get that image: ${e.message}`); }
      try {
        const { body } = await ctx.apps.rooms.call('POST', `/api/library/logo?name=${encodeURIComponent(a.name || '')}`, { body: got.buffer, headers: { ...who(ctx), 'Content-Type': got.type || 'application/octet-stream' } });
        return body.item;
      } catch (e) {
        if (e instanceof HttpError && e.body && e.body.message) throw fail(e.body.message);
        throw e;
      }
    },
  },
  {
    name: 'room_library_remove', app: 'rooms', group: 'crm', write: true, title: 'Remove from the proof library',
    description: 'Remove an item from the library. Rooms that used it keep their copy.',
    input: { properties: { item_id: str('Library item id', 20) }, required: ['item_id'] },
    async run({ item_id }, ctx) {
      await call(ctx, 'DELETE', `/${encodeURIComponent(item_id)}`, undefined, '/api/library');
      return { removed: true };
    },
  },
  {
    name: 'room_add_from_library', app: 'rooms', group: 'crm', write: true, title: 'Add proof from the library to a room',
    description: 'Add library items to the end of the room\'s page: a Quote block per quote, one Stats block, one Logos block (logos are copied into the room), a Card per story. Drafted only; publish when the person says.',
    input: { properties: { ...ROOM, item_ids: { type: 'array', items: { type: 'string' }, description: 'Library item ids (room_library)' } }, required: ['room_id', 'item_ids'] },
    async run({ room_id, item_ids }, ctx) {
      const id = encodeURIComponent(room_id);
      const { blocks } = await call(ctx, 'POST', `/${id}/library`, { ids: item_ids });
      const { room } = await call(ctx, 'GET', `/${id}`);
      const stamp = Date.now().toString(36);
      const page = { ...room.page, content: [...room.page.content, ...blocks.map((b, i) => ({ type: b.type, props: { ...b.props, id: `${b.type}-${stamp}${i}` } }))] };
      const d = await call(ctx, 'PUT', `/${id}`, { page });
      return { added: blocks.map((b) => b.type), preview_url: d.room.preview_url, next: NEXT };
    },
  },
  {
    name: 'room_my_defaults', app: 'rooms', group: 'crm', write: true, writeWhen: (a) => !!a.set, title: 'Your deal room defaults',
    description: 'What every new room of this person starts with: name and role as customers see them, booking page, welcome note, working hours (days, start, end, time_zone; hot-signal tasks and customers\' Book a call go to whoever is working), chat (on by default, and emails always invited), '
      + 'and their proposal email (proposal_subject, proposal_body: templates with {first_names}, {company}, {link}, {offer}, {my_name}, {my_title}; empty goes back to the standard text). Leave set out to read them.',
    input: { properties: { set: { type: 'object', description: 'Fields to change: name, role, phone, booking_url, welcome, days (mon…sun), start, end (HH:MM), time_zone, chat_on, chat_invitees, proposal_subject, proposal_body' } } },
    async run({ set }, ctx) {
      if (!set) return (await call(ctx, 'GET', '', undefined, '/api/me')).defaults;
      const now = (await call(ctx, 'GET', '', undefined, '/api/me')).defaults;
      return (await call(ctx, 'PUT', '', { ...now, ...set }, '/api/me')).defaults;
    },
  },
  {
    name: 'room_on_now', app: 'rooms', group: 'crm', title: 'Who is working now',
    description: 'Who hot-signal tasks and customers\' Book a call go to right now, from each seller\'s working hours, and every seller\'s hours.',
    input: { properties: {} },
    async run(_a, ctx) {
      return call(ctx, 'GET', '', undefined, '/api/team');
    },
  },
];
