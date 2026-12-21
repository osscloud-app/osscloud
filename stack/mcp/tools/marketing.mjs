// Email marketing (Mautic), REST API as the "mautic-api" user (basic auth).
// Contacts, manual segments, unpublished template and segment emails (with a
// send time), inactive campaigns, their steps (follow-up emails and CRM task
// steps: add, change, remove, with waits, fixed dates, hours and weekdays),
// campaign names and categories, deactivating a campaign, deleting one
// nobody has entered, email and campaign results, per-contact sends, opens and
// clicks, Do Not Contact set or taken off by hand, custom contact fields,
// standalone forms with fields saved to contact fields and actions, assets
// (files uploaded from an https address), landing pages, and categories.
// Every new email, campaign, form, segment, asset and page has a category.
// No tool sends an email, publishes one or starts a campaign; people added to
// a segment get what its active campaigns send. Forms, assets and landing
// pages are published unless asked otherwise.

import fs from 'node:fs';
import { fail, stamp, text, html, plainText, str, int, limit, isEmail, clip } from './util.mjs';
import { assigneeFor } from './crm.mjs';
import { regionName, knowsRegions, countryName } from './regions.mjs';
import { fetchPublic } from '../lib/fetch-public.mjs';
import { multipart } from '../lib/social.mjs';

const vals = (o) => (o && typeof o === 'object' ? Object.values(o) : []);
const DNC_REASON = { 1: 'unsubscribed', 2: 'bounced', 3: 'manual' };
// A contact's email Do Not Contact entries as "reason: comment" text, or undefined.
const dncText = (c) => {
  const list = (c.doNotContact || []).filter((d) => !d.channel || d.channel === 'email');
  return list.length ? list.map((d) => [DNC_REASON[d.reason] || 'do not contact', d.comments && clip(d.comments, 160)].filter(Boolean).join(': ')).join('; ') : undefined;
};
const contact = (c, ctx) => {
  const f = (c.fields && c.fields.all) || {};
  return {
    id: c.id, email: f.email || undefined,
    name: [f.firstname, f.lastname].filter(Boolean).join(' ') || undefined,
    company: f.company || undefined, position: f.position || undefined, phone: f.phone || undefined, mobile: f.mobile || undefined,
    city: f.city || undefined, state: f.state || undefined, country: f.country || undefined, website: f.website || undefined,
    points: c.points, last_active: c.lastActive || undefined,
    do_not_contact: dncText(c),
    tags: (c.tags || []).map((t) => t.tag).filter(Boolean).join(', ') || undefined,
    url: `https://${ctx.apps.marketing.host}/s/contacts/view/${c.id}`,
  };
};

export async function findContacts(ctx, q, n = 5) {
  const search = isEmail(q) ? `email:${q}` : q;
  const { body } = await ctx.apps.marketing.call('GET', '/api/contacts', { query: { search, limit: n } });
  return vals(body.contacts).map((c) => contact(c, ctx));
}

const UNSUB = /\{unsubscribe_(text|url)\}/;
const withUnsub = (h) => (UNSUB.test(h) ? h
  : /<\/body>/i.test(h) ? h.replace(/<\/body>/i, '<p>{unsubscribe_text}</p></body>') : `${h}<p>{unsubscribe_text}</p>`);

// Email body from plain text or HTML, always with an unsubscribe token.
function body(a) {
  if (a.body && a.body_html) throw fail('Give the body as text or as HTML, not both.');
  if (a.body_html) return withUnsub(a.body_html);
  if (a.body) return withUnsub(`<!DOCTYPE html><html><body>${html(a.body)}</body></html>`);
  return undefined;
}

// The plain-text part Mautic stores for an email, from its HTML.
const emailText = (h) => plainText(h).replace(/\{unsubscribe_text\}/g, 'Unsubscribe: {unsubscribe_url}');

// The first line of some HTML that looks like a postal address (a PO box or a
// postal code), leaving out {unsubscribe_text}; else undefined.
const POSTAL = [/\bP\.?\s?O\.?\s+Box\s+\d+/i, /\b[A-Z]\d[A-Z][ -]?\d[A-Z]\d\b/, /\b[A-Z]{2},?\s+\d{5}(?:-\d{4})?\b/, /\b[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2}\b/];
const addressIn = (h) => plainText(String(h || '').replace(/\{unsubscribe_text\}/g, ''))
  .split('\n').map((l) => l.trim()).find((l) => POSTAL.some((r) => r.test(l)));

// The footer {unsubscribe_text} adds, as scripts/setup-mautic.sh last saved
// it ({text, saved}); null when there is no saved copy.
function footer(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(ctx.apps.marketing.footerFile, 'utf8'));
    return j && typeof j.text === 'string' ? j : null;
  } catch { return null; }
}

// A note when a body with {unsubscribe_text} has a postal address that the
// footer would show again; undefined otherwise.
function addressNote(h, ctx) {
  if (!/\{unsubscribe_text\}/.test(String(h || ''))) return undefined;
  const line = addressIn(h);
  if (!line) return undefined;
  const f = footer(ctx);
  if (!f) {
    return `The body has a postal address ("${clip(line, 160)}"). {unsubscribe_text} adds Email marketing's footer, which usually has `
      + 'the postal address too, so it would show twice. Tell the person, and take the line out of the body unless their footer has no address.';
  }
  const own = addressIn(f.text);
  if (!own) return undefined;
  return `The body has a postal address ("${clip(line, 160)}"), and {unsubscribe_text} adds Email marketing's footer, which has it too `
    + `("${clip(own, 160)}"), so it would show twice. Take the line out of the body.`;
}
const ADDRESS_RULE = ' Leave the postal address out of the body when {unsubscribe_text} is used: it brings Email marketing\'s footer, '
  + 'and the result says (address_note) when that footer already has the address.';

// The sender for an email that has none: from_name/from_address when given,
// else the newest email sent as the signed-in person, else the newest with any sender.
async function senderFor(ctx, a, e = {}) {
  if (a.from_address != null && !isEmail(a.from_address)) throw fail('from_address must be an email address.');
  let name = a.from_name || e.fromName || undefined;
  let address = a.from_address || e.fromAddress || undefined;
  if (!name || !address) {
    const { body: b } = await ctx.apps.marketing.call('GET', '/api/emails', { query: { orderBy: 'id', orderByDir: 'DESC', limit: 50 } });
    const sent = vals(b && b.emails).filter((x) => x.fromAddress && Number(x.id) !== Number(e.id)).sort((x, y) => Number(y.id) - Number(x.id));
    const like = sent.find((x) => x.fromName === (name || ctx.user.name)) || sent[0];
    if (like) {
      name = name || like.fromName || ctx.user.name;
      address = address || like.fromAddress;
    }
  }
  return { fromName: name || ctx.user.name, ...(address ? { fromAddress: address } : {}) };
}

const SENDER_NOTE = 'No other email has a from address, so this one goes out from the workspace\'s default sender. Give from_address to set one.';

const emailOut = (e, ctx) => {
  const tz = ctx.apps.marketing.timeZone;
  const segment = e.emailType === 'list';
  return {
    id: e.id, name: e.name, subject: e.subject, preheader: e.preheaderText || undefined, category: categoryName(e),
    from: e.fromAddress ? `${e.fromName || ''} <${e.fromAddress}>`.trim() : e.fromName || undefined,
    type: segment ? 'segment' : e.emailType || undefined,
    segments: segment && e.lists ? vals(e.lists).map((l) => l.name) : undefined,
    send_at: segment && e.publishUp ? `${wallTime(msOf(e.publishUp), tz)} ${tz}` : undefined,
    published: !!e.isPublished, sent: e.sentCount || 0,
    url: `https://${ctx.apps.marketing.host}/s/emails/view/${e.id}`,
  };
};

async function getEmail(ctx, id) {
  const { body: b } = await ctx.apps.marketing.call('GET', `/api/emails/${id}`);
  if (!b || !b.email) throw fail(`No email with id ${id}.`);
  return b.email;
}

const parentOf = (e) => (e.parent && typeof e.parent === 'object' ? e.parent.id : e.parent);

// A campaign's steps that are on its canvas: the API also returns removed
// ones, which are on no canvas. A campaign with no canvas keeps them all.
function liveEvents(camp) {
  const canvas = camp && camp.canvasSettings && typeof camp.canvasSettings === 'object' ? camp.canvasSettings : {};
  const onCanvas = new Set(vals(canvas.nodes).map((n) => String(n.id)).filter((id) => id !== 'lists' && id !== 'forms'));
  const all = vals(camp && camp.events);
  return onCanvas.size ? all.filter((e) => onCanvas.has(String(e.id))) : all;
}

async function inactiveCampaign(ctx, id) {
  const { body: b } = await ctx.apps.marketing.call('GET', `/api/campaigns/${id}`);
  const camp = b && b.campaign;
  if (!camp) throw fail(`No campaign with id ${id}.`);
  if (camp.isPublished) throw fail('That campaign is active. Deactivate it first.');
  return camp;
}

// A campaign's events in the shape the edit API takes, its canvas, and new
// steps added with step().
function campaignParts(camp) {
  const events = liveEvents(camp);
  const keep = (e) => ({
    id: String(e.id), name: e.name, type: e.type, eventType: e.eventType, order: e.order, properties: e.properties,
    triggerMode: e.triggerMode, triggerInterval: e.triggerInterval, triggerIntervalUnit: e.triggerIntervalUnit, decisionPath: e.decisionPath,
    triggerDate: e.triggerDate || null, triggerHour: hhmm(e.triggerHour), triggerWindow: e.triggerWindow ?? null,
    triggerRestrictedStartHour: hhmm(e.triggerRestrictedStartHour), triggerRestrictedStopHour: hhmm(e.triggerRestrictedStopHour),
    triggerRestrictedDaysOfWeek: vals(e.triggerRestrictedDaysOfWeek).map(Number),
  });
  const canvas = camp.canvasSettings && typeof camp.canvasSettings === 'object' ? camp.canvasSettings : {};
  const parts = {
    events, out: events.map(keep), nodes: [...vals(canvas.nodes)], connections: [...vals(canvas.connections)],
    order: Math.max(0, ...events.map((e) => Number(e.order) || 0)), n: 0,
    at: (id) => parts.nodes.find((n) => String(n.id) === String(id)) || { positionX: 650, positionY: 200 },
    // Adds event `ev` under `parentId` at its `anchor`, at (x, y); returns its id.
    step(ev, parentId, anchor, x, y) {
      const id = `new${++parts.n}`;
      parts.out.push({ ...ev, id, order: ++parts.order });
      parts.nodes.push({ id, positionX: x, positionY: y });
      parts.connections.push({ sourceId: String(parentId), targetId: id, anchors: { source: anchor, target: 'top' } });
      return id;
    },
  };
  return parts;
}

// Where a new step goes: after the send of email `emailId`, right after it
// (when 'sent') or on its click decision ('clicked' / 'not_clicked'; the
// decision is added if missing); with no emailId, when people join. New
// steps sit beside the ones already there. Returns {parent, anchor, path, x, y, after}.
const GAP = 300;
function placeAfter(parts, emailId, when = 'sent') {
  const { events, at } = parts;
  const kids = (id, anchor) => parts.connections.filter((c) => String(c.sourceId) === String(id) && c.anchors && c.anchors.source === anchor).length;
  if (emailId == null) {
    const top = parts.connections.filter((c) => String(c.sourceId) === 'lists').map((c) => at(c.targetId));
    const x = top.length ? Math.max(...top.map((n) => Number(n.positionX) || 0)) + GAP : Number(at('lists').positionX);
    return { parent: 'lists', anchor: 'leadsource', x, y: Number(at('lists').positionY) + 150, after: 'joining the campaign' };
  }
  const sends = events.filter((e) => e.type === 'email.send' && Number(e.properties && e.properties.email) === Number(emailId));
  if (sends.length !== 1) throw fail(sends.length ? `Email ${emailId} is sent more than once in this campaign.` : `Email ${emailId} isn't sent in this campaign.`);
  const send = sends[0];
  const base = at(send.id);
  const below = { x: Number(base.positionX) + GAP * kids(send.id, 'bottom'), y: Number(base.positionY) + 150 };
  const after = send.name.replace(/^Send /, '');
  if (when === 'sent') return { parent: String(send.id), anchor: 'bottom', ...below, after };
  const path = when === 'clicked' ? 'yes' : 'no';
  const decision = events.find((e) => e.type === 'email.click' && String(parentOf(e)) === String(send.id));
  const decisionId = decision ? String(decision.id) : parts.step(
    { name: `Clicked ${after}`, type: 'email.click', eventType: 'decision', properties: { urls: { list: [] } } },
    send.id, 'bottom', below.x, below.y,
  );
  const dpos = at(decisionId);
  const side = path === 'yes' ? -1 : 1;
  return { parent: decisionId, anchor: path, path, x: Number(dpos.positionX) + side * (200 + GAP * kids(decisionId, path)), y: Number(dpos.positionY) + 150, after };
}

// Events already under a placement, looking through hold steps.
const under = (parts, p) => parts.events.filter((e) => (p.parent === 'lists' ? !parentOf(e) : String(parentOf(e)) === p.parent)
  && (p.path ? e.decisionPath === p.path : !e.decisionPath))
  .flatMap((e) => (isHold(e) ? parts.events.filter((c) => String(parentOf(c)) === String(e.id)) : [e]));

// A hold step: on a not-clicked path, a tag change that adds and removes no
// tags runs after the wait, so the step under it can keep hours and days
// (Mautic applies none on a not-clicked path itself).
const HOLD_NAME = 'Wait for a click';
const noTags = (p) => !!p && !vals(p.add_tags).length && !vals(p.remove_tags).length;
const isHold = (e) => !!e && e.type === 'lead.changetags' && e.decisionPath === 'no'
  && noTags(e.properties) && String(e.name || '').startsWith(HOLD_NAME);
const holdEvent = (wait) => ({
  name: HOLD_NAME, type: 'lead.changetags', eventType: 'action', decisionPath: 'no', properties: { add_tags: [], remove_tags: [] },
  triggerMode: 'interval', triggerInterval: wait, triggerIntervalUnit: 'd', triggerDate: null, triggerHour: null,
  triggerRestrictedStartHour: null, triggerRestrictedStopHour: null, triggerRestrictedDaysOfWeek: [],
});
const HELD_NOTE = `A "${HOLD_NAME}" step (it changes nothing) has the wait; the step under it keeps the hours and days.`;
// Whether trigger fields hold a step to hours or days.
const hasHours = (t) => !!(t.triggerHour || t.triggerRestrictedStartHour || (t.triggerRestrictedDaysOfWeek || []).length);
// The fields of a step under a hold: no wait of its own, the hours and days.
const heldTiming = (t) => ({ ...t, triggerMode: 'interval', triggerInterval: 0, triggerIntervalUnit: 'd', triggerDate: null });

// Puts a hold step between a click check and existing step `ev` on its
// not-clicked path, with the wait of `t`; `ev` keeps the hours and days.
// `ev` and the steps under it move down on the canvas.
function insertHold(parts, ev, t) {
  const conn = parts.connections.find((c) => String(c.targetId) === String(ev.id));
  if (!conn) throw fail(`Step ${ev.id} isn't joined to a click check on the canvas. Fix it in Email marketing first.`);
  const pos = parts.at(ev.id);
  const hold = parts.step(holdEvent(t.triggerInterval), conn.sourceId, 'no', Number(pos.positionX), Number(pos.positionY));
  parts.connections = parts.connections.filter((c) => c !== conn);
  parts.connections.push({ sourceId: hold, targetId: String(ev.id), anchors: { source: 'bottom', target: 'top' } });
  Object.assign(ev, heldTiming(t), { decisionPath: null });
  const moved = new Set([String(ev.id)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const e of parts.events) if (!moved.has(String(e.id)) && moved.has(String(parentOf(e)))) { moved.add(String(e.id)); grew = true; }
  }
  parts.nodes = parts.nodes.map((n) => (moved.has(String(n.id)) ? { ...n, positionY: Number(n.positionY) + 150 } : n));
  return hold;
}

// Adds step `ev` with trigger fields `time` at placement `place`; on a
// not-clicked path with hours or days, under a new hold step that has the wait.
function addTimed(parts, ev, time, place) {
  if (place.path === 'no' && hasHours(time)) {
    const hold = parts.step(holdEvent(time.triggerInterval), place.parent, 'no', place.x, place.y);
    return parts.step({ ...ev, ...heldTiming(time), decisionPath: undefined }, hold, 'bottom', place.x, place.y + 150);
  }
  return parts.step({ ...ev, ...time, decisionPath: place.path }, place.parent, place.anchor, place.x, place.y);
}

// Text for a Mautic webhook value (% as %25), and back.
const literal = (s) => String(s).replace(/%/g, '%25');
const unliteral = (s) => String(s || '').replace(/%25/g, '%');

// A CRM task step's webhook data: label -> value, without empty or repeated
// values; Mautic fills in the contact tokens.
function taskData({ title, details, due_days = 0, assignee, campaign }) {
  const data = [
    ['email', '{contactfield=email}'], ['contact_id', '{contactfield=id}'],
    ['firstname', '{contactfield=firstname}'], ['lastname', '{contactfield=lastname}'],
    ['title', literal(title)], ['details', details ? literal(details) : ''],
    ['due_days', `${due_days}`], ['assignee', assignee], ['campaign', literal(campaign)],
  ];
  const seen = new Set();
  return data.filter(([, v]) => v !== '' && !seen.has(v) && seen.add(v)).map(([label, value]) => ({ label, value }));
}
const isTaskStep = (e) => e.type === 'campaign.sendwebhook' && e.properties && /\/hooks\/crm-task$/.test(String(e.properties.url || ''));
// A task step's data as {title, details, due_days, assignee, campaign}.
const taskValues = (e) => Object.fromEntries(((e.properties.additional_data && vals(e.properties.additional_data.list)) || [])
  .filter((x) => x && x.label).map((x) => [x.label, unliteral(x.value)]));
// 'HH:MM' from a Mautic time ('09:00', '09:00:00' or '2026-11-27T09:00:00+00:00'), or null.
const hhmm = (v) => {
  const m = typeof v === 'string' && v.match(/(?:^|T)(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
};

// A moment (ms) as 'YYYY-MM-DD HH:MM' on the clock in time zone `tz`.
function wallTime(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
const WALL = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/;
const naive = (s) => { const m = s.match(WALL); return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]); };
// The moment (ms) that reads 'YYYY-MM-DD HH:MM' in `tz`; null when no moment does.
function fromWallTime(s, tz) {
  const want = String(s).trim().replace('T', ' ');
  if (!WALL.test(want)) return null;
  let t = naive(want);
  for (let i = 0; i < 3; i++) t += naive(want) - naive(wallTime(t, tz));
  return wallTime(t, tz) === want ? t : null;
}
// A Mautic date as ms: 'YYYY-MM-DD HH:MM' is UTC; ISO dates carry their offset.
const msOf = (v) => { const s = String(v).trim().replace('T', ' '); return WALL.test(s) ? naive(s) : Date.parse(v); };
const isZone = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };

// A date and time in a time zone, as Mautic's UTC 'YYYY-MM-DD HH:MM'; refuses past times.
function utcFor(when, tz, what) {
  if (!isZone(tz)) throw fail(`"${tz}" isn't a time zone name. Use one like America/New_York or Europe/London.`);
  const t = fromWallTime(when, tz);
  if (t == null) throw fail(`${what} must be a real date and time, as YYYY-MM-DD HH:MM (in ${tz}).`);
  if (t <= Date.now()) throw fail(`${what} ${String(when).trim()} (${tz}) has already passed.`);
  return wallTime(t, 'UTC');
}

// Day names and Mautic's numbers for them (0 is Sunday), Monday first.
const DAYS = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
const dayNames = (list) => Object.keys(DAYS).filter((k) => list.map(Number).includes(DAYS[k]));

// Schema of the timing a campaign step takes, besides wait_days.
const TIMING = {
  send_on: str('Instead of a wait: the date and time the step runs, as YYYY-MM-DD HH:MM in time_zone. Contacts who reach it later get it right away', 16),
  time_zone: str('Time zone of send_on, such as America/New_York. Default: the workspace\'s, which the result names', 64),
  between: str('Only between these hours, as HH:MM-HH:MM, e.g. 09:00-09:30 for about 9 am. A wait that ends outside them runs at the next start. '
    + 'Hours are in the workspace\'s time zone, or the contact\'s own when Email marketing has one. On a not-clicked path a "Wait for a click" step, which changes nothing, takes the wait. "none" removes it', 13),
  days: {
    type: 'array', maxItems: 7, uniqueItems: true, items: { type: 'string', enum: [...Object.keys(DAYS), 'weekdays', 'any'] },
    description: 'Only on these days (weekdays: Monday to Friday); a wait that ends on another day runs on the next one listed. ["any"] removes it',
  },
};
const TIMES_NOTE = (tz) => `Hours and days are in ${tz}, or in a contact's own time zone when Email marketing has one.`;

// A step's trigger fields from wait_days, send_on, between and days, on top of
// its fields now (`cur`). `negative`: the step is on a not-clicked path.
function timing(a, ctx, cur = {}, negative = false) {
  const tz = ctx.apps.marketing.timeZone;
  const { wait_days, send_on, time_zone, between, days } = a;
  if (time_zone != null && send_on == null) throw fail(`time_zone goes with send_on only. Hours in between are in ${tz}, or a contact's own time zone.`);
  if (send_on != null) {
    if (negative) throw fail('A step on a not-clicked path waits for a click, so it takes a wait in days, not a date.');
    if (wait_days || between != null || days != null) throw fail('Give either a date (send_on) or a wait with hours and days, not both.');
    return {
      triggerMode: 'date', triggerDate: utcFor(send_on, time_zone || tz, 'send_on'), triggerInterval: 0, triggerIntervalUnit: 'd',
      triggerHour: null, triggerRestrictedStartHour: null, triggerRestrictedStopHour: null, triggerRestrictedDaysOfWeek: [],
    };
  }
  const t = {
    triggerInterval: cur.triggerMode === 'interval' ? Number(cur.triggerInterval) || 0 : 0,
    triggerIntervalUnit: cur.triggerMode === 'interval' ? cur.triggerIntervalUnit || 'd' : 'd',
    triggerHour: cur.triggerHour ?? null,
    triggerRestrictedStartHour: cur.triggerRestrictedStartHour ?? null, triggerRestrictedStopHour: cur.triggerRestrictedStopHour ?? null,
    triggerRestrictedDaysOfWeek: cur.triggerRestrictedDaysOfWeek || [],
  };
  if (cur.triggerMode === 'date' && wait_days == null) throw fail('That step runs on a set date. Give wait_days (or a new send_on) to change it.');
  if (wait_days != null) Object.assign(t, { triggerInterval: wait_days, triggerIntervalUnit: 'd' });
  if (between != null) {
    if (/^none$/i.test(between.trim())) Object.assign(t, { triggerRestrictedStartHour: null, triggerRestrictedStopHour: null });
    else {
      const m = between.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
      const ok = m && +m[1] < 24 && +m[2] < 60 && +m[3] < 24 && +m[4] < 60 && (+m[1] * 60 + +m[2]) < (+m[3] * 60 + +m[4]);
      if (!ok) throw fail('between must be two times on one day, the first earlier, as HH:MM-HH:MM (e.g. 09:00-09:30).');
      const two = (h, mm) => `${h.padStart(2, '0')}:${mm}`;
      Object.assign(t, { triggerHour: null, triggerRestrictedStartHour: two(m[1], m[2]), triggerRestrictedStopHour: two(m[3], m[4]) });
    }
  }
  if (days != null) {
    if (days.includes('any')) {
      if (days.length > 1) throw fail('days ["any"] removes the day limit, so it goes on its own.');
      t.triggerRestrictedDaysOfWeek = [];
    } else {
      const set = new Set(days.flatMap((d) => (d === 'weekdays' ? [1, 2, 3, 4, 5] : [DAYS[d]])));
      t.triggerRestrictedDaysOfWeek = [...set].sort();
    }
  }
  const limited = t.triggerHour || t.triggerRestrictedStartHour || t.triggerRestrictedDaysOfWeek.length;
  if (negative && !t.triggerInterval) throw fail('A step on a not-clicked path needs at least 1 day to wait for a click.');
  return { ...t, triggerMode: t.triggerInterval || limited ? 'interval' : 'immediate', triggerDate: null };
}

const UNITS = { d: 'day', h: 'hour', i: 'minute', m: 'month', y: 'year' };
const waitOf = (e, tz = 'UTC') => {
  if (e.triggerMode === 'date') return e.triggerDate ? `on ${wallTime(msOf(e.triggerDate), tz)} ${tz}` : 'on a date';
  if (e.triggerMode !== 'interval') return 'none';
  const n = Number(e.triggerInterval);
  if (!n) return 'none';
  const unit = UNITS[e.triggerIntervalUnit] || e.triggerIntervalUnit;
  return `${n} ${unit}${n === 1 || !UNITS[e.triggerIntervalUnit] ? '' : 's'}`;
};
// A step's hour and day limits, for showing.
const limitsOf = (e) => {
  if (e.triggerMode !== 'interval') return {};
  const start = hhmm(e.triggerRestrictedStartHour);
  const stop = hhmm(e.triggerRestrictedStopHour);
  const days = vals(e.triggerRestrictedDaysOfWeek);
  return {
    between: start && stop ? `${start}-${stop}` : undefined,
    at_hour: hhmm(e.triggerHour) || undefined,
    days: days.length ? dayNames(days).join(', ') : undefined,
  };
};
const isLimitedStep = (e) => Object.values(limitsOf(e)).some(Boolean);

// A campaign's steps in order, each with what it does and where it sits.
function stepsOf(camp, tz = 'UTC') {
  const events = liveEvents(camp);
  const kids = (id) => events.filter((e) => (id == null ? !parentOf(e) : String(parentOf(e)) === String(id))).sort((a, b) => (a.order || 0) - (b.order || 0));
  const out = [];
  // `via`: the hold step `e` sits under, shown as part of `e`.
  const walk = (id, via) => kids(id).forEach((e) => {
    if (isHold(e)) { walk(e.id, e); return; }
    const at = via || e;
    const step = {
      id: e.id, after: parentOf(at) ? `step ${parentOf(at)}` : 'joining the campaign',
      path: at.decisionPath === 'yes' ? 'clicked' : at.decisionPath === 'no' ? 'not clicked' : undefined, wait: waitOf(at, tz), ...limitsOf(e),
      ...(via ? { hold_step: via.id } : {}),
    };
    if (e.type === 'email.send') Object.assign(step, { kind: 'email', email_id: Number(e.properties && e.properties.email), email: e.name.replace(/^Send /, '') });
    else if (e.type === 'email.click') Object.assign(step, { kind: 'click check', name: e.name, wait: undefined, between: undefined, at_hour: undefined, days: undefined });
    else if (isTaskStep(e)) {
      const v = taskValues(e);
      Object.assign(step, { kind: 'crm task', title: v.title, details: v.details ? clip(v.details, 300) : undefined, due_days: Number(v.due_days) || 0, assignee: v.assignee });
    } else Object.assign(step, { kind: e.type, name: e.name });
    out.push(step);
    walk(e.id);
  });
  walk(null);
  return out;
}

// Mautic's category bundles, by the name the tools use.
const BUNDLES = { email: 'email', campaign: 'campaign', form: 'form', segment: 'segment', asset: 'asset', page: 'page' };
const BUNDLE_NAME = { email: 'email', campaign: 'campaign', form: 'form', segment: 'segment', asset: 'asset', page: 'landing page', global: 'any item' };
const CATEGORY_RULE = ' Every new item goes in a category: one from marketing_list_categories, or a new one made with marketing_create_category.';
const aOr = (w) => (/^[aeiou]/i.test(w) ? `an ${w}` : `a ${w}`);
const categoryArg = (kind) => str(`Category, by name (an existing ${BUNDLE_NAME[kind]} category, from marketing_list_categories)`, 190);

// Every category, oldest first.
async function allCategories(ctx) {
  const { body: b } = await ctx.apps.marketing.call('GET', '/api/categories', { query: { limit: 500, orderBy: 'id', orderByDir: 'ASC' } });
  return vals(b && b.categories);
}

// The category named `name` for one kind of item (`bundle`), or one for
// everything ('global'). null for "none" when `none` is allowed.
async function categoryFor(ctx, bundle, name, none = true) {
  if (name == null || !String(name).trim()) throw fail(`Give ${aOr(BUNDLE_NAME[bundle])} category.` + CATEGORY_RULE);
  const w = String(name).trim().toLowerCase();
  if (/^(none|no category|uncategorized)$/.test(w)) {
    if (none) return null;
    throw fail(`Give ${aOr(BUNDLE_NAME[bundle])} category.` + CATEGORY_RULE);
  }
  const all = (await allCategories(ctx)).filter((c) => c.bundle === bundle || c.bundle === 'global');
  let hit = all.filter((c) => String(c.title).toLowerCase() === w);
  if (!hit.length) hit = all.filter((c) => String(c.title).toLowerCase().includes(w));
  if (hit.length === 1) return hit[0];
  const names = all.map((c) => c.title).join(', ') || 'none yet';
  throw fail(hit.length
    ? `More than one ${BUNDLE_NAME[bundle]} category matches "${name}": ${hit.map((c) => c.title).join(', ')}.`
    : `No ${BUNDLE_NAME[bundle]} category called "${name}". ${BUNDLE_NAME[bundle][0].toUpperCase() + BUNDLE_NAME[bundle].slice(1)} categories: ${names}. Make one with marketing_create_category.`);
}
const categoryOut = (c) => ({ id: c.id, name: c.title, kind: BUNDLE_NAME[c.bundle] || c.bundle, description: c.description || undefined, color: c.color ? `#${String(c.color).replace(/^#/, '')}` : undefined });
// The kinds of note Mautic's contact notes take.
const NOTE_TYPES = ['general', 'email', 'call', 'meeting'];

const categoryName = (x) => (x && x.category && typeof x.category === 'object' ? x.category.title : undefined);

// Campaigns in the campaign category with alias "daily-limit" take at most the
// daily number of new contacts set in Email marketing's Configuration.
const LIMIT_ALIAS = 'daily-limit';
const isLimited = (c) => !!(c && c.category && typeof c.category === 'object' && c.category.alias === LIMIT_ALIAS);
const LIMIT_NOTE = 'The number per day is set in Email marketing, under Configuration > Campaign Settings > Daily Limit for New Contacts.';

// The "Daily limit" campaign category, made when it doesn't exist yet.
async function limitCategory(ctx) {
  const mkt = ctx.apps.marketing;
  const { body: b } = await mkt.call('GET', '/api/categories', { query: { limit: 500 } });
  const hit = vals(b && b.categories).find((c) => c.bundle === 'campaign' && c.alias === LIMIT_ALIAS);
  if (hit) return hit;
  const { body: n } = await mkt.call('POST', '/api/categories/new', {
    json: { title: 'Daily limit', alias: LIMIT_ALIAS, bundle: 'campaign', isPublished: true,
      description: 'Campaigns that take at most the daily number of new contacts set in Configuration > Campaign Settings.' },
  });
  return n.category;
}

// How many contacts have ever entered a campaign (including removed ones),
// and how many of its steps have run or are scheduled.
async function campaignUse(ctx, id) {
  const count = async (table) => {
    const { body: b } = await ctx.apps.marketing.call('GET', `/api/stats/${table}`, {
      query: { 'where[0][col]': 'campaign_id', 'where[0][expr]': 'eq', 'where[0][val]': id, limit: 1 },
    });
    const n = Number(b && b.total);
    if (!Number.isFinite(n)) throw fail('Email marketing didn\'t say whether the campaign has been used, so it isn\'t deleted.');
    return n;
  };
  return { contacts: await count('campaign_leads'), steps: await count('campaign_lead_event_log') };
}

const EMAIL_INPUT = {
  name: str('Internal name shown in Email marketing', 190),
  subject: str('Subject line', 190),
  preheader: str('Preview text shown after the subject', 190),
  body: str('Body as plain text; blank lines start new paragraphs', 20000),
  body_html: str('Body as HTML, instead of body', 50000),
  category: str('Category, by name (an existing email category, from marketing_list_categories)', 190),
  from_name: str('Sender name. Default: the sender of the newest email sent as the signed-in person, or their name', 190),
  from_address: str('Sender address. Default: the address of the newest email sent as the signed-in person, or of the newest email with one', 190),
  segment_ids: {
    type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: { type: 'integer' },
    description: 'Segment emails only: the segments it goes to (from marketing_list_segments). Leave out for a template email for campaigns',
  },
  send_at: str('Segment emails only: when sending starts, as YYYY-MM-DD HH:MM in time_zone; "none" removes it. '
    + 'Nothing goes out until someone publishes the email in Email marketing; published after this time, it starts at once', 16),
  time_zone: str('Time zone of send_at, such as America/New_York. Default: the workspace\'s, which the result names', 64),
};

// Checks segment ids and returns them as Mautic's list of ids.
async function segmentIds(ctx, ids) {
  for (const id of ids) {
    const { body: b } = await ctx.apps.marketing.call('GET', `/api/segments/${id}`, { ok: [404] });
    if (!b || !b.list) throw fail(`No segment with id ${id}.`);
  }
  return ids;
}
// publishUp for send_at ("none": null), or undefined when not given.
function sendAt(a, ctx) {
  if (a.time_zone != null && a.send_at == null) throw fail('time_zone goes with send_at.');
  if (a.send_at == null) return undefined;
  if (/^none$/i.test(a.send_at.trim())) return null;
  return utcFor(a.send_at, a.time_zone || ctx.apps.marketing.timeZone, 'send_at');
}
const SEGMENT_NOTE = 'A segment email goes to everyone in its segments (except Do Not Contact) once it is published and its send time has come, '
  + 'and to people added to them later, until it is unpublished.';

const CONTACT_FIELDS = {
  email: str('Email', 200), firstname: str('First name', 100), lastname: str('Last name', 100), company: str('Company', 150),
  position: str('Job title', 150), phone: str('Phone', 50), mobile: str('Mobile phone', 50), website: str('Website', 200),
  linkedin: str('LinkedIn profile', 200), address1: str('Address line 1', 150), address2: str('Address line 2', 150),
  city: str('City', 100), state: str('State, province or region, as a name or an ISO code like NY or NSW', 100),
  zipcode: str('Postal or ZIP code', 20), country: str('Country', 100),
};
// Trims every field, lowercases the email and drops empty values.
const cleanContact = (c) => Object.fromEntries(Object.entries(c)
  .map(([k, v]) => [k, typeof v === 'string' ? (k === 'email' ? v.trim().toLowerCase() : v.trim()) : v])
  .filter(([, v]) => v !== '' && v !== undefined && v !== null));

const FIELDS = Object.keys(CONTACT_FIELDS).filter((f) => f !== 'email');

// Puts country, state and website in the form Mautic takes. Fields it can't
// put right are removed from the contact and returned as problems.
function fixFields(c) {
  const out = { ...c };
  const problems = [];
  if (out.country) out.country = countryName(out.country) || out.country;
  if (out.state) {
    const name = regionName(out.state, out.country);
    if (name) out.state = name;
    else if (knowsRegions(out.country)) {
      problems.push({ field: 'state', value: out.state, reason: out.country
        ? `isn't a region Mautic lists for ${out.country}`
        : 'isn\'t a region Mautic lists in only one country; add the country' });
      delete out.state;
    }
  }
  if (out.website) {
    const w = /^[a-z][a-z0-9+.-]*:\/\//i.test(out.website) ? out.website : `https://${out.website}`;
    let ok = false;
    try { const u = new URL(w); ok = /^https?:$/.test(u.protocol) && u.hostname.includes('.'); } catch { ok = false; }
    if (ok) out.website = w;
    else { problems.push({ field: 'website', value: out.website, reason: 'isn\'t a web address' }); delete out.website; }
  }
  return { contact: out, problems };
}
// Turns Mautic's refusal of a region it doesn't know into a message saying which.
const regionRefused = (c, verb) => (e) => {
  if (c.state && /state/i.test(String(e && e.message)) && /invalid|choice/i.test(String(e && e.message))) {
    throw fail(`Not ${verb}: state "${c.state}" isn't a region Mautic knows${c.country ? ` for ${c.country}` : ''}. Use Mautic's spelling or leave it out.`);
  }
  throw e;
};
const problemText = (ps) => ps.map((p) => `${p.field} "${p.value}" ${p.reason}`).join('; ');

const CHECK_TAG = 'email-check-failed';
const CHECK_NOTE = ` When the email check is on, each new address is checked with Amazon SES first. Undeliverable, throwaway and made-up addresses are still saved, but marked Do Not Contact (so nothing is ever sent to them), tagged ${CHECK_TAG}, kept out of the segment and listed under blocked. Risky ones (might not be delivered, might be made up, role addresses like info@) are added normally and listed under risky. Tell the person which.`;
const logCheck = (msg) => console.log(new Date().toISOString(), 'email check failed:', msg);

// Emails of the contacts the check has already blocked (tagged CHECK_TAG).
async function blockedEmails(ctx) {
  const found = new Set();
  for (let start = 0, page = 0; page < 25; page++, start += 200) {
    const { body } = await ctx.apps.marketing.call('GET', '/api/contacts', { query: { search: `tag:"${CHECK_TAG}"`, limit: 200, start, minimal: true } });
    const list = vals(body.contacts);
    for (const c of list) { const e = c.fields && c.fields.all && c.fields.all.email; if (e) found.add(String(e).toLowerCase()); }
    if (list.length < 200) break;
  }
  return found;
}

// Campaigns a contact is in now and campaigns they were taken out of, by name.
export async function campaignsOf(ctx, id) {
  const out = {};
  try {
    const { body } = await ctx.apps.marketing.call('GET', `/api/contacts/${id}/campaigns`);
    out.campaigns = vals(body.campaigns).map((c) => c.name);
  } catch { /* left out when the call fails */ }
  try {
    const { body } = await ctx.apps.marketing.call('GET', '/api/stats/campaign_leads', {
      query: { limit: 100, 'where[0][col]': 'lead_id', 'where[0][expr]': 'eq', 'where[0][val]': id },
    });
    const gone = vals(body.stats).filter((r) => String(r.manually_removed) === '1').map((r) => Number(r.campaign_id));
    if (gone.length) {
      const { body: cb } = await ctx.apps.marketing.call('GET', '/api/campaigns', { query: { limit: 200 } });
      const names = new Map(vals(cb.campaigns).map((c) => [Number(c.id), c.name]));
      out.removed_from_campaigns = [...new Set(gone)].map((g) => names.get(g) || `campaign ${g}`);
    }
  } catch { /* left out when the call fails */ }
  return out;
}

// Marks a saved contact Do Not Contact for email (reason: manual).
const doNotContact = (ctx, id, why) => ctx.apps.marketing.call('POST', `/api/contacts/${id}/dnc/email/add`, { json: { reason: 3, comments: `Email check: ${why}` } });

// /api/stats/<table> rows matching every [col, value] (equal) or [col, expr, value],
// with the total. Values are single values: Mautic fails on a list.
async function stats(ctx, table, where, n = 1, extra = {}) {
  const query = { limit: n, ...extra };
  where.forEach((w, i) => {
    const [col, expr, val] = w.length === 3 ? w : [w[0], 'eq', w[1]];
    Object.assign(query, { [`where[${i}][col]`]: col, [`where[${i}][expr]`]: expr, [`where[${i}][val]`]: val });
  });
  const { body } = await ctx.apps.marketing.call('GET', `/api/stats/${table}`, { query });
  return { total: Number(body && body.total) || 0, rows: vals(body && body.stats) };
}

// A stats-table time (UTC 'YYYY-MM-DD HH:MM:SS') as ms; NaN when empty.
const statMs = (v) => {
  const s = String(v || '').trim().replace(' ', 'T');
  return s ? Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`) : NaN;
};
// A stats-table time as 'YYYY-MM-DD HH:MM' in time zone `tz`, or undefined.
const statTime = (v, tz) => { const t = statMs(v); return Number.isNaN(t) ? undefined : wallTime(t, tz); };
// Clicks this soon after the send are marked likely_scanner.
const SCANNER_MS = 2 * 60 * 1000;

// Names by id for contacts or emails, via the ids: search; {} when the call fails.
async function namesById(ctx, kind, ids) {
  if (!ids.length) return {};
  try {
    const { body } = await ctx.apps.marketing.call('GET', `/api/${kind}`, { query: { search: `ids:${ids.join(',')}`, limit: ids.length } });
    return Object.fromEntries(vals(body && body[kind]).map((x) => [Number(x.id), kind === 'contacts'
      ? [x.fields?.all?.firstname, x.fields?.all?.lastname].filter(Boolean).join(' ') || undefined
      : x.name]));
  } catch { return {}; }
}
const rate = (part, whole) => (whole ? `${Math.round((part / whole) * 1000) / 10}%` : undefined);

// One email's results: sent, opened, failed, clicks per link, unsubscribed and bounced.
async function emailStats(ctx, e) {
  const id = e.id;
  const [failed, unsub, bounced, links] = await Promise.all([
    stats(ctx, 'email_stats', [['email_id', id], ['is_failed', 1]]),
    stats(ctx, 'lead_donotcontact', [['channel', 'email'], ['channel_id', id], ['reason', 1]]),
    stats(ctx, 'lead_donotcontact', [['channel', 'email'], ['channel_id', id], ['reason', 2]]),
    stats(ctx, 'channel_url_trackables', [['channel', 'email'], ['channel_id', id]], 50, { 'order[0][col]': 'hits', 'order[0][dir]': 'DESC' }),
  ]);
  const top = links.rows.slice(0, 10);
  const urls = await Promise.all(top.map((l) => stats(ctx, 'page_redirects', [['id', l.redirect_id]]).then((r) => r.rows[0] && r.rows[0].url).catch(() => undefined)));
  const sent = Number(e.sentCount) || 0;
  const opened = Number(e.readCount) || 0;
  const clicks = links.rows.reduce((a, l) => a + (Number(l.hits) || 0), 0);
  return {
    email_id: id, name: e.name, subject: e.subject,
    sent, opened, open_rate: rate(opened, sent),
    clicks, failed: failed.total,
    unsubscribed: unsub.total, unsubscribe_rate: rate(unsub.total, sent),
    bounced: bounced.total, bounce_rate: rate(bounced.total, sent),
    links: top.map((l, i) => ({ url: urls[i] || undefined, clicks: Number(l.hits) || 0, people_clicked: Number(l.unique_hits) || 0 })),
    url: `https://${ctx.apps.marketing.host}/s/emails/view/${id}`,
  };
}

// The one contact an email or id names, with Mautic's raw record.
async function oneContact(ctx, { email, contact_id }) {
  if (!!email === !!contact_id) throw fail('Give either the contact\'s email or their contact_id.');
  if (contact_id) {
    const { body } = await ctx.apps.marketing.call('GET', `/api/contacts/${contact_id}`, { ok: [404] });
    if (!body || !body.contact) throw fail(`No contact with id ${contact_id}.`);
    return body.contact;
  }
  if (!isEmail(email)) throw fail('That email address doesn\'t look right.');
  const want = String(email).trim().toLowerCase();
  const { body } = await ctx.apps.marketing.call('GET', '/api/contacts', { query: { search: `email:${want}`, limit: 5 } });
  const hits = vals(body.contacts).filter((c) => String((c.fields && c.fields.all && c.fields.all.email) || '').toLowerCase() === want);
  if (!hits.length) throw fail(`No contact with the email ${want}.`);
  if (hits.length > 1) throw fail(`More than one contact has ${want} (ids ${hits.map((c) => c.id).join(', ')}). Give the contact_id.`);
  return hits[0];
}

// Contact fields: the types and groups the tools take.
const FIELD_TYPES = ['text', 'textarea', 'number', 'select', 'multiselect', 'boolean'];
const FIELD_GROUPS = ['core', 'personal', 'professional', 'social'];
const ALIAS = /^[a-z][a-z0-9_]*$/;
// An alias from a label: lowercase letters, digits and _.
const aliasFrom = (s, max) => String(s).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '_').replace(/^[_0-9]+|_+$/g, '').slice(0, max).replace(/_+$/, '');

const OPTIONS = {
  type: 'array', minItems: 1, maxItems: 100,
  items: {
    type: 'object', additionalProperties: false, required: ['value'],
    properties: { value: str('The value saved and sent', 190), label: str('What people see. Default: the value', 190) },
  },
};
const optionList = (opts) => opts.map((o) => ({ label: String(o.label ?? o.value).trim(), value: String(o.value).trim() }));
// Options from a Mautic list property: an array, {list: [...]}, or a "a|b" string.
function optionsOf(l) {
  if (l && !Array.isArray(l) && typeof l === 'object' && 'list' in l) l = l.list;
  if (typeof l === 'string') l = l.split('|').map((v) => ({ value: v, label: v }));
  return vals(l).map((o) => (o && typeof o === 'object' ? { value: o.value, label: o.label } : { value: o, label: o }))
    .filter((o) => o.value !== undefined && o.value !== '');
}

// The contact fields a new Mautic has.
const DEFAULT_FIELDS = new Set(['title', 'firstname', 'lastname', 'company', 'position', 'email', 'mobile', 'phone', 'points', 'fax',
  'address1', 'address2', 'city', 'state', 'zipcode', 'country', 'preferred_locale', 'timezone', 'last_active', 'attribution_date',
  'attribution', 'website', 'facebook', 'foursquare', 'instagram', 'linkedin', 'skype', 'twitter']);
const fieldOut = (f) => {
  const p = f.properties && typeof f.properties === 'object' ? f.properties : {};
  return {
    id: f.id, alias: f.alias, label: f.label, type: f.type, group: f.group || undefined,
    custom: !f.isFixed && !DEFAULT_FIELDS.has(f.alias), published: !!f.isPublished,
    options: ['select', 'multiselect', 'lookup'].includes(f.type) ? optionsOf(p.list) : f.type === 'boolean' ? [{ value: '0', label: p.no }, { value: '1', label: p.yes }] : undefined,
  };
};

// Every contact field, in pages.
async function contactFields(ctx) {
  const out = [];
  for (let start = 0, page = 0; page < 10; page++, start += 200) {
    const { body: b } = await ctx.apps.marketing.call('GET', '/api/fields/contact', { query: { limit: 200, start, orderBy: 'id', orderByDir: 'ASC' } });
    const list = vals(b && b.fields);
    out.push(...list);
    if (list.length < 200) break;
  }
  return out;
}

// Form field types the tools take, as Mautic names them.
const FORM_TYPES = {
  text: 'text', textarea: 'textarea', email: 'email', tel: 'tel', number: 'number', url: 'url', date: 'date',
  select: 'select', checkboxes: 'checkboxgrp', radio: 'radiogrp', hidden: 'hidden',
  turnstile: 'plugin.turnstile', honeypot: 'captcha',
};
const TYPE_NAME = { ...Object.fromEntries(Object.entries(FORM_TYPES).map(([k, v]) => [v, k])), button: 'submit button', freetext: 'text block', freehtml: 'html block' };
// Spam-check fields, with their default alias and settings: the Cloudflare
// Turnstile widget, and a captcha with no answer (a hidden honeypot).
const SPAM_FIELDS = {
  'plugin.turnstile': { alias: 'turnstile', properties: { explicitConsent: 0, size: 'normal', theme: 'auto' } },
  captcha: { alias: 'homepage', properties: { captcha: '', placeholder: '', errorMessage: '' } },
};
const isSpamField = (f) => f.type === 'plugin.turnstile' || (f.type === 'captcha' && !(f.properties && f.properties.captcha));
const showLabel = (type) => type !== 'hidden' && !SPAM_FIELDS[type];
const newAlias = (s) => (s.alias ? s.alias.trim() : (s.type && SPAM_FIELDS[FORM_TYPES[s.type]] || {}).alias || aliasFrom(s.label, 25));
const SPAM_NOTE = 'A form posted from a public page (a landing page or a website) gets both spam checks, before the submit button: '
  + 'a turnstile field (label "Spam check") and a honeypot field (label "Homepage", alias homepage). The honeypot is hidden and refuses submissions that fill it in. '
  + 'The turnstile field works only once Cloudflare Turnstile is set up in email marketing (Settings > Plugins > Cloudflare Turnstile, with its site key and secret key, published); until then email marketing refuses it. '
  + 'From then on a submission without a valid Turnstile token is refused: a landing page shows the widget itself, but a website that posts its own HTML must render Turnstile in the form (it posts cf-turnstile-response) first.';
const TURNSTILE_OFF = 'Email marketing refused the Turnstile field: Cloudflare Turnstile isn\'t set up there yet. '
  + 'In email marketing, Settings > Plugins > Cloudflare Turnstile needs its site key and secret key, and to be published; then try again.';
// The property that holds a list type's options.
const OPTION_KEY = { select: 'list', checkboxgrp: 'optionlist', radiogrp: 'optionlist' };
const LIST_FIELD_TYPES = ['select', 'multiselect', 'boolean', 'country', 'region', 'timezone', 'locale', 'lookup'];

const FORM_FIELD_PROPS = {
  label: str('Label shown on the form', 190),
  type: { type: 'string', enum: Object.keys(FORM_TYPES), description: 'Field type. Default: text. checkboxes and radio take options; hidden has no label on the page; turnstile and honeypot are spam checks and take only a label (one of each per form)' },
  required: { type: 'boolean', description: 'Must be filled in' },
  contact_field: str('Alias of the contact field it saves to (from marketing_list_fields); "none" for none. An email field saves to email unless this says none', 100),
  options: { ...OPTIONS, description: 'Choices for select, checkboxes and radio. Leave out on a select saved to a contact field with choices to use that field\'s' },
  multiple: { type: 'boolean', description: 'select only: more than one can be picked' },
  default_value: str('Value it starts with (for a hidden field, the value it sends)', 500),
  help: str('Help text under the field', 500),
  placeholder: str('Placeholder text inside an empty field', 190),
};
const CHANGE_FIELD_PROPS = Object.fromEntries(Object.entries(FORM_FIELD_PROPS).filter(([k]) => k !== 'type'));
const NEW_FORM_FIELD = {
  type: 'object', additionalProperties: false, required: ['label'],
  properties: {
    ...FORM_FIELD_PROPS,
    alias: str('Name the website posts it under (mauticform[<alias>]): lowercase letters, digits and _. Default: from the label', 25),
  },
};

const formFieldOut = (f) => {
  const p = f.properties && typeof f.properties === 'object' ? f.properties : {};
  const key = OPTION_KEY[f.type];
  const mapped = (f.mappedObject === 'contact' || !f.mappedObject) && f.mappedField ? f.mappedField : f.leadField;
  return {
    id: f.id, alias: f.alias, label: f.label, type: f.type === 'captcha' && p.captcha ? 'captcha' : TYPE_NAME[f.type] || f.type,
    required: f.isRequired ? true : undefined,
    contact_field: mapped || undefined,
    options: key ? (Number(p.syncList) && mapped ? `the contact field's (${mapped})` : optionsOf(p[key])) : undefined,
    multiple: f.type === 'select' && Number(p.multiple) ? true : undefined,
    default_value: f.defaultValue || undefined, help: f.helpMessage || undefined, placeholder: p.placeholder || undefined,
  };
};
const ACTION_TYPES = { send_email: 'email.send.lead', add_to_segment: 'lead.changelist', download_asset: 'asset.download' };
const ACTION_NAME = Object.fromEntries(Object.entries(ACTION_TYPES).map(([k, v]) => [v, k]));
const actionOut = (a) => {
  const p = a.properties && typeof a.properties === 'object' ? a.properties : {};
  const known = ACTION_NAME[a.type];
  return {
    id: a.id, name: a.name, type: known || a.type,
    ...(known === 'send_email' ? { email_id: Number(p.email) || undefined } : {}),
    ...(known === 'add_to_segment' ? { segment_ids: vals(p.addToLists).map(Number) } : {}),
    ...(known === 'download_asset' ? { asset_id: Number(p.asset) || undefined } : {}),
    settings: !known && Object.keys(p).length ? clip(JSON.stringify(p), 300) : undefined,
  };
};
const NEW_ACTION = {
  type: 'object', additionalProperties: false, required: ['type'],
  properties: {
    type: { type: 'string', enum: Object.keys(ACTION_TYPES), description: 'send_email: email the person who sent the form (email_id); add_to_segment: add them to a segment (segment_id); download_asset: start a file download after the form is sent (asset_id)' },
    email_id: { type: 'integer', description: 'send_email: a template email (from marketing_list_emails). It goes out only while the email is published' },
    segment_id: { type: 'integer', description: 'add_to_segment: the segment (from marketing_list_segments)' },
    asset_id: { type: 'integer', description: 'download_asset: the asset (from marketing_list_assets)' },
    name: str('Name shown on the form\'s actions. Default: from the type and item', 190),
  },
};
const ACTION_NOTE = 'Actions run on every submission, in order. A send_email action sends only while its email is published, and sends even to people marked Do Not Contact (they asked for it).';

// Mautic's settings for new actions, after checking the email, segment or asset each names.
async function formActions(ctx, list, start = 0) {
  const mkt = ctx.apps.marketing;
  const out = [];
  for (const [i, a] of list.entries()) {
    let name = a.name;
    let properties;
    if (a.type === 'send_email') {
      if (!a.email_id) throw fail('send_email needs email_id.');
      const e = await getEmail(ctx, a.email_id);
      if (e.emailType === 'list') throw fail(`Email ${a.email_id} is a segment email; a form sends a template email.`);
      properties = { email: a.email_id };
      name = name || `Send email: ${e.name}`;
    } else if (a.type === 'add_to_segment') {
      if (!a.segment_id) throw fail('add_to_segment needs segment_id.');
      const { body: b } = await mkt.call('GET', `/api/segments/${a.segment_id}`, { ok: [404] });
      if (!b || !b.list) throw fail(`No segment with id ${a.segment_id}.`);
      properties = { addToLists: [a.segment_id], removeFromLists: [] };
      name = name || `Add to segment: ${b.list.name}`;
    } else {
      if (!a.asset_id) throw fail('download_asset needs asset_id.');
      const asset = await getAsset(ctx, a.asset_id);
      properties = { asset: a.asset_id };
      name = name || `Download: ${asset.title}`;
    }
    out.push({ name: name.slice(0, 190), type: ACTION_TYPES[a.type], order: start + i + 1, properties });
  }
  return out;
}

// postAction for a message, a redirect address or neither; undefined when neither is given.
function afterSubmit(message, redirect_url) {
  if (message != null && redirect_url != null) throw fail('Give message or redirect_url, not both.');
  if (redirect_url != null) {
    if (/^none$/i.test(redirect_url.trim())) return { postAction: 'return', postActionProperty: '' };
    let u;
    try { u = new URL(redirect_url.trim()); } catch { throw fail('redirect_url must be a full https:// address.'); }
    if (u.protocol !== 'https:') throw fail('redirect_url must be a full https:// address.');
    return { postAction: 'redirect', postActionProperty: u.href };
  }
  if (message != null) return /^none$/i.test(message.trim()) ? { postAction: 'return', postActionProperty: '' } : { postAction: 'message', postActionProperty: message };
  return undefined;
}
const byOrder = (list) => vals(list).sort((x, y) => (Number(x.order) || 0) - (Number(y.order) || 0));
const formOut = (f, ctx, full = false) => {
  const fields = byOrder(f.fields);
  const host = ctx.apps.marketing.host;
  return {
    id: f.id, name: f.name, alias: f.alias, published: !!f.isPublished, kind: f.formType || undefined, category: categoryName(f),
    after_submit: f.postAction === 'message' ? `shows: ${text(f.postActionProperty)}`
      : f.postAction === 'redirect' ? `goes to ${f.postActionProperty}` : 'back to the page',
    ...(full ? { description: f.description || undefined, fields: fields.map(formFieldOut), actions: vals(f.actions).map(actionOut) }
      : { fields: fields.filter((x) => x.type !== 'button').length }),
    submit_url: `https://${host}/form/submit?formId=${f.id}`,
    url: `https://${host}/s/forms/view/${f.id}`,
  };
};
const POST_NOTE = 'A website posts to submit_url with each field as mauticform[<alias>] and mauticform[formId] set to the form id.';

// Saves a form; Mautic refusing the plugin.turnstile field type becomes the TURNSTILE_OFF message.
async function sendForm(ctx, method, path, json) {
  try {
    return (await ctx.apps.marketing.call(method, path, { json })).body;
  } catch (e) {
    if (e.status === 400 && /plugin\.turnstile/.test(JSON.stringify(e.body ?? ''))) throw fail(TURNSTILE_OFF);
    throw e;
  }
}

// At most one Turnstile and one honeypot among the form's fields.
function oneSpamCheckEach(fields) {
  for (const t of Object.keys(SPAM_FIELDS)) {
    if (fields.filter((f) => f.type === t && isSpamField(f)).length > 1) throw fail(`A form has one ${TYPE_NAME[t]} field at most.`);
  }
}

async function getForm(ctx, id) {
  const { body: b } = await ctx.apps.marketing.call('GET', `/api/forms/${id}`, { ok: [404] });
  if (!b || !b.form) throw fail(`No form with id ${id}.`);
  return b.form;
}

// Mautic's settings for one form field from the tool's field `s`; with `cur`
// (an existing field), only what `s` changes.
function formField(s, cur, known) {
  const type = s.type ? FORM_TYPES[s.type] : cur ? cur.type : 'text';
  const spam = SPAM_FIELDS[type];
  if (spam && (!cur || s.type || isSpamField(cur))) {
    const extra = ['required', 'contact_field', 'options', 'multiple', 'default_value', 'help', 'placeholder']
      .filter((k) => s[k] != null && !(k === 'contact_field' && /^none$/i.test(s[k].trim())));
    if (extra.length) throw fail(`${s.label || cur.label}: a ${TYPE_NAME[type]} field takes only a label, not ${extra.join(', ')}.`);
    const out = !cur || s.type ? { type, isRequired: false, mappedObject: null, mappedField: '', properties: { ...spam.properties } } : {};
    if (s.label != null) out.label = s.label.trim();
    return { out, mapped: '' };
  }
  const out = {};
  if (!cur || s.type) out.type = type;
  if (s.label != null) out.label = s.label.trim();
  if (s.required != null) out.isRequired = s.required;
  if (s.default_value != null) out.defaultValue = s.default_value;
  if (s.help != null) out.helpMessage = s.help;
  let mapped = cur ? (cur.mappedObject === 'contact' || !cur.mappedObject ? cur.mappedField || cur.leadField || '' : '') : '';
  if (s.contact_field != null) {
    const want = s.contact_field.trim();
    if (/^none$/i.test(want)) mapped = '';
    else {
      const f = known.find((k) => k.alias === want) || known.find((k) => k.alias === want.toLowerCase());
      if (!f) throw fail(`No contact field "${want}". See marketing_list_fields, or add it with marketing_create_field.`);
      mapped = f.alias;
    }
  } else if (!cur && type === 'email') mapped = 'email';
  if (s.contact_field != null || !cur) Object.assign(out, mapped ? { mappedObject: 'contact', mappedField: mapped } : { mappedObject: null, mappedField: '' });

  const same = cur && type === cur.type;
  const props = { ...(same && cur.properties && typeof cur.properties === 'object' ? cur.properties : {}) };
  const key = OPTION_KEY[type];
  if (s.options && !key) throw fail(`${s.label || cur.label}: options go with select, checkboxes or radio.`);
  if (s.multiple != null && type !== 'select') throw fail(`${s.label || cur.label}: multiple goes with select.`);
  if (key) {
    const target = known.find((k) => k.alias === mapped);
    if (s.options) Object.assign(props, { [key]: { list: optionList(s.options) }, syncList: 0 });
    else if (!cur || s.type || s.contact_field != null) {
      const has = same && optionsOf(props[key]).length;
      if (!has && !(target && LIST_FIELD_TYPES.includes(target.type))) {
        throw fail(`${s.label || cur.label}: give its options, or save it to a contact field that has choices.`);
      }
      if (!has) Object.assign(props, { [key]: { list: [] }, syncList: 1 });
    }
    if (type === 'select') props.multiple = s.multiple != null ? (s.multiple ? 1 : 0) : Number(props.multiple) ? 1 : 0;
  }
  if (s.placeholder != null) props.placeholder = s.placeholder;
  if (!cur || s.options || s.multiple != null || s.placeholder != null || ((s.type || s.contact_field != null) && key)) out.properties = props;
  return { out, mapped };
}

const SUBMIT = (label) => ({ label: label || 'Submit', alias: 'submit', type: 'button', properties: {} });

// Notes for fields saved under another alias than asked: `asked` is the
// aliases asked for, from position `from` in the saved form's fields.
const aliasNotes = (saved, asked, from = 0) => {
  const fields = byOrder(saved.fields);
  return asked.map((a, i) => [a, fields[from + i] && fields[from + i].alias]).filter(([a, got]) => got !== a)
    .map(([a, got]) => `Email marketing saved "${a}" as "${got || 'another name'}" (a reserved word or taken): the website must post mauticform[${got || '?'}].`);
};

// File types Mautic takes as assets (its allowed_extensions).
const ASSET_TYPES = ['csv', 'doc', 'docx', 'epub', 'gif', 'jpg', 'jpeg', 'mpg', 'mpeg', 'mp3', 'odt', 'odp', 'ods', 'pdf', 'png', 'ppt', 'pptx', 'tif', 'tiff', 'txt', 'xls', 'xlsx', 'wav'];
const MIME_TYPE = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'text/csv': 'csv', 'text/plain': 'txt' };
const ASSET_MAX_MB = 50;
const assetOut = (a) => ({
  id: a.id, title: a.title, category: categoryName(a), published: !!a.isPublished, description: a.description || undefined,
  file: a.originalFileName || undefined, type: a.extension || undefined, size_kb: a.size ? Math.round(Number(a.size) / 1024) : undefined,
  downloads: a.downloadCount ?? undefined, unique_downloads: a.uniqueDownloadCount ?? undefined,
  download_url: a.downloadUrl || undefined, email_token: `{assetlink=${a.id}}`,
});
const ASSET_NOTE = 'Link download_url (or put email_token in an email\'s body) so each download counts in Email marketing, and against the contact when they come from an email or are known to it. '
  + 'Add ?stream=1 to download_url to open the file in the browser instead of saving it.';

async function getAsset(ctx, id) {
  const { body: b } = await ctx.apps.marketing.call('GET', `/api/assets/${id}`, { ok: [404] });
  if (!b || !b.asset) throw fail(`No asset with id ${id}.`);
  return b.asset;
}

// Downloads `url` and saves it in Mautic's asset folder -> { file, name } (its
// stored name and its original name).
async function uploadAsset(ctx, url, fileName) {
  let got;
  try {
    got = await (ctx.fetchPublic || fetchPublic)(url, { maxBytes: ASSET_MAX_MB * 1024 * 1024, timeout: 120000, own: (ctx.apps.rooms && ctx.apps.rooms.ownHosts) || [] });
  } catch (e) { throw fail(`Couldn't download it: ${e.message}`); }
  const name = String(fileName || got.name || 'file').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 180);
  const ext = (/\.([a-z0-9]+)$/i.exec(name) || [])[1]?.toLowerCase() || MIME_TYPE[got.type];
  if (!ext || !ASSET_TYPES.includes(ext)) throw fail(`Email marketing takes these file types as assets: ${ASSET_TYPES.join(', ')}. That file is ${ext || got.type || 'of an unknown type'}.`);
  const full = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.${ext}`;
  const mp = multipart('file', { data: got.buffer, type: got.type || 'application/octet-stream', name: full });
  const { body: b } = await ctx.apps.marketing.call('POST', '/api/files/media/new', { body: mp.body, headers: { 'Content-Type': mp.type }, timeout: 180000 });
  const file = b && b.file && b.file.name;
  if (!file) throw fail('Email marketing didn\'t save the file.');
  return { file, name: full, bytes: got.buffer.length };
}
const dropUpload = (ctx, file) => ctx.apps.marketing.call('DELETE', `/api/files/media/${encodeURIComponent(file)}/delete`, { ok: 'any' }).catch(() => {});

const pageUrl = (ctx, p) => `https://${ctx.apps.marketing.host}/${p.alias}`;
const pageOut = (p, ctx, full = false) => ({
  id: p.id, title: p.title, alias: p.alias, category: categoryName(p), published: !!p.isPublished,
  meta_description: p.metaDescription || undefined, hits: p.hits ?? undefined, unique_hits: p.uniqueHits ?? undefined,
  url: pageUrl(ctx, p), edit_url: `https://${ctx.apps.marketing.host}/s/pages/edit/${p.id}`,
  ...(full ? { html: String(p.customHtml || '') } : {}),
});
const PAGE_NOTE = 'A landing page is a full HTML page at url. Asset links in it (an asset\'s download_url) count downloads; {assetlink=ID} works in pages too.';
const HTML_DOC = /<html[\s>]/i;
async function getPage(ctx, id) {
  const { body: b } = await ctx.apps.marketing.call('GET', `/api/pages/${id}`, { ok: [404] });
  if (!b || !b.page) throw fail(`No landing page with id ${id}.`);
  return b.page;
}

export default [
  {
    name: 'marketing_find_contact', app: 'marketing', title: 'Find a marketing contact',
    description: 'Find contacts in email marketing by email or name, with their segments, the active campaigns they are in, campaigns they were taken out of, tags and any Do Not Contact (unsubscribed, bounced or manual, with why): such contacts get no email. '
      + 'A contact taken out of a campaign gets none of its emails, even while still in the segment that feeds it. A reply, booked meeting or enquiry form can take a contact out on its own (tags event:replied, event:declined, event:meeting, event:responded).',
    input: { properties: { query: str('Email or name', 100), limit: limit(20) }, required: ['query'] },
    async run({ query, limit: n = 5 }, ctx) {
      const found = await findContacts(ctx, query, n);
      for (const c of found.slice(0, 5)) {
        const { body } = await ctx.apps.marketing.call('GET', `/api/contacts/${c.id}/segments`);
        c.segments = vals(body.lists).map((s) => s.name);
        Object.assign(c, await campaignsOf(ctx, c.id));
      }
      return { contacts: found };
    },
  },
  {
    name: 'marketing_list_segments', app: 'marketing', title: 'List marketing segments',
    description: 'The contact segments (lists) in email marketing, with their ids.',
    input: { properties: {} },
    async run(_a, ctx) {
      const { body } = await ctx.apps.marketing.call('GET', '/api/segments', { query: { limit: 200 } });
      return { segments: vals(body.lists).map((s) => ({ id: s.id, name: s.name, published: s.isPublished, category: categoryName(s), description: s.description || undefined })) };
    },
  },
  {
    name: 'marketing_list_campaigns', app: 'marketing', title: 'List marketing campaigns',
    description: 'Email marketing campaigns and the segments that feed them. daily_limit is true for campaigns in the "Daily limit" category, which take at most a set number of new contacts a day.',
    input: { properties: {} },
    async run(_a, ctx) {
      const { body } = await ctx.apps.marketing.call('GET', '/api/campaigns', { query: { limit: 100 } });
      return {
        campaigns: vals(body.campaigns).map((c) => ({ id: c.id, name: c.name, published: c.isPublished, category: categoryName(c), daily_limit: isLimited(c), segments: vals(c.lists).map((l) => l.name) })),
      };
    },
  },
  {
    name: 'marketing_create_contact', app: 'marketing', write: true, title: 'Add a marketing contact',
    description: 'Add a contact to email marketing (Mautic merges it with an existing contact that has the same email). For many contacts use marketing_import_contacts.' + CHECK_NOTE,
    input: { properties: CONTACT_FIELDS, required: ['email'] },
    async run(a, ctx) {
      const { contact: c, problems } = fixFields(cleanContact(a));
      if (!isEmail(c.email)) throw fail('That email address doesn\'t look right.');
      if (problems.length) throw fail(`Not added: ${problemText(problems)}. Correct it or leave it out.`);
      const ec = ctx.apps.marketing.emailCheck;
      let r = { refuse: null, risky: [] };
      if (ec) {
        if ((await blockedEmails(ctx)).has(c.email)) throw fail('Not added again: the email check already blocked this address.');
        try { r = await ec.check(c.email); } catch (e) {
          logCheck(e.message);
          throw fail('Not added: the address couldn\'t be checked with Amazon SES just now. Try again later.');
        }
      }
      if (r.refuse) c.tags = [CHECK_TAG];
      const { body } = await ctx.apps.marketing.call('POST', '/api/contacts/new', { json: c }).catch(regionRefused(c, 'added'));
      const saved = contact(body.contact, ctx);
      if (r.refuse) {
        await doNotContact(ctx, body.contact.id, r.refuse);
        return { saved: true, ...saved, do_not_contact: `manual: Email check: ${r.refuse}`, tags: CHECK_TAG, blocked: r.refuse };
      }
      return { saved: true, ...saved, ...(r.risky.length ? { risky: r.risky } : {}) };
    },
  },
  {
    name: 'marketing_update_contact', app: 'marketing', write: true, title: 'Update a marketing contact',
    description: `Change a contact's details (${FIELDS.join(', ')}).`,
    input: {
      properties: {
        contact_id: { type: 'integer', description: 'Contact id (from marketing_find_contact)' },
        fields: { type: 'object', description: 'Fields to change', properties: Object.fromEntries(FIELDS.map((f) => [f, CONTACT_FIELDS[f]])), additionalProperties: false },
      },
      required: ['contact_id', 'fields'],
    },
    async run({ contact_id, fields }, ctx) {
      if (!Object.keys(fields).length) throw fail('Say which fields to change.');
      // Country is read from the contact when only the state changes, so a code like CA is read for the right country.
      let country = fields.country;
      if (fields.state && !country) {
        const { body: cur } = await ctx.apps.marketing.call('GET', `/api/contacts/${contact_id}`);
        country = cur && cur.contact && cur.contact.fields && cur.contact.fields.all && cur.contact.fields.all.country;
      }
      const { contact: fixed, problems } = fixFields({ ...fields, ...(country ? { country } : {}) });
      if (problems.length) throw fail(`Not changed: ${problemText(problems)}. Correct it or leave it out.`);
      const json = Object.fromEntries(Object.keys(fields).map((k) => [k, fixed[k]]));
      if (fields.country === undefined) delete json.country;
      const { body } = await ctx.apps.marketing.call('PATCH', `/api/contacts/${contact_id}/edit`, { json }).catch(regionRefused({ ...json, country }, 'changed'));
      return { updated: true, ...contact(body.contact, ctx) };
    },
  },
  {
    name: 'marketing_add_to_segment', app: 'marketing', write: true, title: 'Add contacts to a segment',
    description: 'Add contacts to a segment. They then get what that segment\'s campaigns send, so check the segment first.',
    input: {
      properties: {
        segment_id: { type: 'integer', description: 'Segment id (from marketing_list_segments)' },
        contact_ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 100, description: 'Contact ids' },
      },
      required: ['segment_id', 'contact_ids'],
    },
    async run({ segment_id, contact_ids }, ctx) {
      await ctx.apps.marketing.call('POST', `/api/segments/${segment_id}/contacts/add`, { json: { ids: contact_ids } });
      return { added: contact_ids.length, segment_id };
    },
  },
  {
    name: 'marketing_create_campaign', app: 'marketing', write: true, title: 'Create a campaign (inactive)',
    description: 'Create a campaign that sends a segment\'s contacts a series of emails, one after another, with waits in days between them. '
      + 'A step can instead run on a set date and time (send_on), and can be held to certain hours (between) and days (days). It is saved inactive: someone checks it and activates it in Email marketing. '
      + 'Before creating it, ask the person whether the campaign writes to people who haven\'t asked to hear from them (cold outreach), and pass their answer as daily_limit; don\'t decide it yourself. '
      + 'With daily_limit true the campaign goes in the "Daily limit" category and takes at most a set number of new contacts from its segment a day, so a big segment goes out over several days. '
      + 'Otherwise it needs a category.' + CATEGORY_RULE,
    input: {
      properties: {
        name: str('Campaign name', 190),
        description: str('What the campaign is for', 1000),
        daily_limit: { type: 'boolean', description: 'The person\'s answer: true for cold outreach, which takes at most a set number of new contacts a day; false for people who asked to hear from them' },
        category: str('Category, by name (an existing campaign category, from marketing_list_categories). Needed unless daily_limit is true, which uses "Daily limit"', 190),
        segment_id: { type: 'integer', description: 'Segment whose contacts enter the campaign (from marketing_list_segments)' },
        steps: {
          type: 'array', minItems: 1, maxItems: 10, description: 'The emails in the order they are sent',
          items: {
            type: 'object', additionalProperties: false, required: ['email_id'],
            properties: {
              email_id: { type: 'integer', description: 'Email id (from marketing_list_emails)' },
              wait_days: int('Days after the previous email (for the first: after joining the campaign); 0 sends right away', 0, 90),
              ...TIMING,
            },
          },
        },
      },
      required: ['name', 'daily_limit', 'segment_id', 'steps'],
    },
    async run({ name, description, daily_limit, category, segment_id, steps }, ctx) {
      const mkt = ctx.apps.marketing;
      if (typeof daily_limit !== 'boolean') throw fail('Ask the person whether this campaign is cold outreach (people who haven\'t asked to hear from them), then pass daily_limit: true or false.');
      if (daily_limit && category) throw fail('A campaign with a daily limit is in the "Daily limit" category, so it can\'t have another one. Leave category out.');
      if (!daily_limit && !category) throw fail('Give the campaign a category.' + CATEGORY_RULE);
      const { body: seg } = await mkt.call('GET', `/api/segments/${segment_id}`);
      if (!seg || !seg.list) throw fail(`No segment with id ${segment_id}.`);
      const cat = daily_limit ? await limitCategory(ctx) : await categoryFor(ctx, 'campaign', category, false);
      const emails = [];
      for (const st of steps) {
        const e = await getEmail(ctx, st.email_id);
        if (e.emailType && e.emailType !== 'template') throw fail(`Email ${e.id} is a segment email; campaigns need template emails.`);
        emails.push(e);
      }
      const events = [];
      const nodes = [{ id: 'lists', positionX: 650, positionY: 50 }];
      const connections = [];
      const times = steps.map((st, i) => {
        try { return timing({ ...st, wait_days: st.wait_days || 0 }, ctx); } catch (e) { throw fail(`Step ${i + 1}: ${e.message}`); }
      });
      steps.forEach((st, i) => {
        const id = `new${i + 1}`;
        events.push({
          id, name: `Send ${emails[i].name}`, type: 'email.send', eventType: 'action', order: i + 1,
          properties: { email: st.email_id, email_type: 'marketing', priority: 2, attempts: 3 },
          ...times[i],
        });
        nodes.push({ id, positionX: 650, positionY: 200 + i * 150 });
        connections.push(i === 0
          ? { sourceId: 'lists', targetId: id, anchors: { source: 'leadsource', target: 'top' } }
          : { sourceId: `new${i}`, targetId: id, anchors: { source: 'bottom', target: 'top' } });
      });
      const { body: b } = await mkt.call('POST', '/api/campaigns/new', {
        json: {
          name, description: [description, stamp(ctx)].filter(Boolean).join('\n\n'), isPublished: false,
          lists: [{ id: segment_id }], events, canvasSettings: { nodes, connections },
          ...(cat ? { category: cat.id } : {}),
        },
      });
      const c = b.campaign;
      return {
        created: true, id: c.id, name: c.name, active: !!c.isPublished, category: categoryName(c), segment: seg.list.name,
        daily_limit, ...(daily_limit ? { daily_limit_note: LIMIT_NOTE } : {}),
        steps: steps.map((st, i) => ({ email: emails[i].name, wait: waitOf(times[i], mkt.timeZone), ...limitsOf(times[i]), email_active: !!emails[i].isPublished })),
        ...(times.some(isLimitedStep) ? { times_note: TIMES_NOTE(mkt.timeZone) } : {}),
        url: `https://${mkt.host}/s/campaigns/view/${c.id}`,
      };
    },
  },
  {
    name: 'marketing_add_campaign_followup', app: 'marketing', write: true, title: 'Add a follow-up email to a campaign',
    description: 'In an inactive campaign, after one of its emails: send another email to everyone a number of days after it was sent, to the people who clicked a link in it, '
      + 'or to those who did not click within the wait. Each email can be in a campaign once. '
      + 'It can be held to certain hours and days; after a send or a click it can instead go on a set date. Active campaigns are refused.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' },
        after_email_id: { type: 'integer', description: 'The email in the campaign this follows' },
        when: { type: 'string', enum: ['sent', 'clicked', 'not_clicked'], description: 'sent: after it is sent, whether or not they click; clicked: after they click a link in it; not_clicked: when they have not clicked by the end of the wait' },
        email_id: { type: 'integer', description: 'The follow-up email (from marketing_list_emails)' },
        wait_days: int('sent: days after the send; clicked: days after the click (0 sends right away); not_clicked: days to wait for a click', 0, 90),
        ...TIMING,
      },
      required: ['campaign_id', 'after_email_id', 'when', 'email_id'],
    },
    async run({ campaign_id, after_email_id, when, email_id, wait_days = 0, ...a }, ctx) {
      const mkt = ctx.apps.marketing;
      if (when === 'not_clicked' && !wait_days) throw fail('Say how many days to wait for a click.');
      const time = timing({ ...a, wait_days }, ctx, {}, when === 'not_clicked');
      const camp = await inactiveCampaign(ctx, campaign_id);
      const followup = await getEmail(ctx, email_id);
      if (followup.emailType && followup.emailType !== 'template') throw fail(`Email ${email_id} is a segment email; campaigns need template emails.`);
      const parts = campaignParts(camp);
      const place = placeAfter(parts, after_email_id, when);
      const dupe = under(parts, place).find((e) => e.type === 'email.send' && Number(e.properties && e.properties.email) === Number(email_id));
      if (dupe) return { changed: false, campaign_id, step_id: dupe.id };
      if (parts.events.some((e) => e.type === 'email.send' && Number(e.properties && e.properties.email) === Number(email_id))) {
        throw fail(`Email ${email_id} is already sent elsewhere in this campaign. Each email can be in a campaign once; remove that step first.`);
      }
      addTimed(parts, {
        name: `Send ${followup.name}`, type: 'email.send', eventType: 'action',
        properties: { email: email_id, email_type: 'marketing', priority: 2, attempts: 3 },
      }, time, place);
      const { body: r } = await mkt.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json: { events: parts.out, canvasSettings: { nodes: parts.nodes, connections: parts.connections } } });
      const c = r.campaign;
      return {
        changed: true, campaign_id: c.id, active: !!c.isPublished,
        follow_up: {
          after: place.after, when, email: followup.name, wait: waitOf(time, mkt.timeZone), ...limitsOf(time),
          ...(place.path === 'no' && hasHours(time) ? { held: HELD_NOTE } : {}), email_active: !!followup.isPublished,
        },
        ...(isLimitedStep(time) ? { times_note: TIMES_NOTE(mkt.timeZone) } : {}),
        url: `https://${mkt.host}/s/campaigns/view/${c.id}`,
      };
    },
  },
  {
    name: 'marketing_add_campaign_task', app: 'marketing', write: true, title: 'Add a CRM task step to a campaign',
    description: 'In an inactive campaign, add a step that makes a CRM task (a call, say) for each contact who reaches it, assigned to a CRM member '
      + '(by default the person asking). It runs a number of days after people join the campaign, after one of its emails is sent, '
      + 'or after they click (or don\'t click) a link in one. The task goes on the contact\'s CRM person, who is added to the CRM if missing; '
      + 'a contact who already has an open task with that title doesn\'t get a second one. It can be held to certain hours and days, '
      + 'or run on a set date and time instead of a wait (not on a not-clicked path). Active campaigns are refused.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' },
        after_email_id: { type: 'integer', description: 'The email in the campaign this step follows; leave out to count from when people join the campaign' },
        when: { type: 'string', enum: ['sent', 'clicked', 'not_clicked'], description: 'With after_email_id: sent (default): after the email is sent; clicked: after they click a link in it; not_clicked: when they have not clicked by the end of the wait' },
        wait_days: int('Days after joining, the send or the click (0 = right away); for not_clicked, days to wait for a click', 0, 90),
        title: str('Task title, e.g. "Follow-up call"', 150),
        details: str('Task details, e.g. the call script (Markdown)', 3000),
        due_days: int('Days after the step runs that the task is due (default 0: the same day)', 0, 30),
        assignee: str('Who gets the tasks: a CRM member\'s email or name. Default: the person asking.', 200),
        ...TIMING,
      },
      required: ['campaign_id', 'title'],
    },
    async run({ campaign_id, after_email_id, when = 'sent', wait_days = 0, title, details, due_days = 0, assignee, ...a }, ctx) {
      const mkt = ctx.apps.marketing;
      const hook = ctx.apps.crm && ctx.apps.crm.taskHook;
      if (!hook) throw fail('CRM task steps need the CRM set up for the AI assistant in this workspace. Ask your workspace admin.');
      if (!ctx.can.member('crm')) throw fail('You need the CRM to add CRM task steps. Ask your workspace admin.');
      if (after_email_id == null && when !== 'sent') throw fail('Say which email the click is in (after_email_id).');
      if (when === 'not_clicked' && !wait_days) throw fail('Say how many days to wait for a click.');
      const time = timing({ ...a, wait_days }, ctx, {}, when === 'not_clicked');
      const who = await assigneeFor(ctx, assignee);
      if (!who) throw fail(assignee ? 'Campaign tasks need someone to go to. Name a CRM member.' : 'You aren\'t a CRM member, so name who should get these tasks.');
      const camp = await inactiveCampaign(ctx, campaign_id);
      const parts = campaignParts(camp);
      const place = placeAfter(parts, after_email_id, when);
      const dupe = under(parts, place).find((e) => isTaskStep(e) && taskValues(e).title === title);
      if (dupe) return { changed: false, campaign_id, step_id: dupe.id };
      const list = taskData({ title, details, due_days, assignee: who.email, campaign: camp.name });
      addTimed(parts, {
        name: clip(`CRM task: ${title}`, 190), type: 'campaign.sendwebhook', eventType: 'action',
        properties: {
          url: hook.url, method: 'post', timeout: 10,
          headers: { list: [{ label: 'X-Hook-Key', value: hook.key }, { label: 'Content-Type', value: 'application/json' }] },
          additional_data: { list },
        },
      }, time, place);
      const { body: r } = await mkt.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json: { events: parts.out, canvasSettings: { nodes: parts.nodes, connections: parts.connections } } });
      const c = r.campaign;
      return {
        changed: true, campaign_id: c.id, active: !!c.isPublished,
        task_step: {
          title, after: place.after, when: after_email_id == null ? 'joined' : when, wait: waitOf(time, mkt.timeZone), ...limitsOf(time),
          ...(place.path === 'no' && hasHours(time) ? { held: HELD_NOTE } : {}), due_days, assigned_to: who.name || who.email,
        },
        ...(isLimitedStep(time) ? { times_note: TIMES_NOTE(mkt.timeZone) } : {}),
        url: `https://${mkt.host}/s/campaigns/view/${c.id}`,
      };
    },
  },
  {
    name: 'marketing_get_campaign', app: 'marketing', title: 'Read a campaign and its steps',
    description: 'A campaign with its segments, category and steps in order: each step\'s id, what it does (email, click check, CRM task), what it follows, its wait or date, and any hours (between, at_hour) and days it is held to. Use the step ids with marketing_update_campaign_step and marketing_remove_campaign_step.',
    input: { properties: { campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' } }, required: ['campaign_id'] },
    async run({ campaign_id }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', `/api/campaigns/${campaign_id}`, { ok: [404] });
      const c = b && b.campaign;
      if (!c) throw fail(`No campaign with id ${campaign_id}.`);
      const tz = ctx.apps.marketing.timeZone;
      return {
        id: c.id, name: c.name, active: !!c.isPublished, category: categoryName(c), description: c.description || undefined,
        segments: vals(c.lists).map((l) => l.name), steps: stepsOf(c, tz),
        ...(liveEvents(c).some(isLimitedStep) ? { times_note: TIMES_NOTE(tz) } : {}),
        url: `https://${ctx.apps.marketing.host}/s/campaigns/view/${c.id}`,
      };
    },
  },
  {
    name: 'marketing_update_campaign_step', app: 'marketing', write: true, title: 'Change a campaign step',
    description: 'In an inactive campaign, change one step (ids from marketing_get_campaign): its wait in days, or a set date and time instead (send_on); '
      + 'the hours (between) and days it is held to; for an email step, which email it sends; '
      + 'for a CRM task step, its title, details, due days or who gets the tasks. What isn\'t given stays as it is. Active campaigns are refused.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id' },
        step_id: { type: 'integer', description: 'Step id (from marketing_get_campaign)' },
        wait_days: int('New wait in days (0 = right away); on a not-clicked path, the days to wait for a click', 0, 90),
        email_id: { type: 'integer', description: 'Email steps: the email to send instead (from marketing_list_emails)' },
        title: str('CRM task steps: new task title', 150),
        details: str('CRM task steps: new details (Markdown); "none" removes them', 3000),
        due_days: int('CRM task steps: days after the step runs that the task is due', 0, 30),
        assignee: str('CRM task steps: who gets the tasks, a CRM member\'s email or name', 200),
        ...TIMING,
      },
      required: ['campaign_id', 'step_id'],
    },
    async run({ campaign_id, step_id, wait_days, email_id, title, details, due_days, assignee, ...a }, ctx) {
      const mkt = ctx.apps.marketing;
      const camp = await inactiveCampaign(ctx, campaign_id);
      const parts = campaignParts(camp);
      const ev = parts.out.find((e) => String(e.id) === String(step_id));
      if (!ev) throw fail(`Campaign ${campaign_id} has no step ${step_id}. Read its steps with marketing_get_campaign.`);
      if (isHold(ev)) {
        const child = parts.events.find((e) => String(parentOf(e)) === String(ev.id));
        throw fail(`Step ${step_id} is the wait of step ${child ? child.id : 'under it'}: change that step instead.`);
      }
      const changed = [];
      if ([wait_days, a.send_on, a.time_zone, a.between, a.days].some((x) => x != null)) {
        if (ev.eventType === 'decision') throw fail('A click check has no wait of its own: change the step under it.');
        const src = parts.events.find((e) => String(e.id) === String(step_id));
        const hold = parts.out.find((e) => String(e.id) === String(parentOf(src)) && isHold(e));
        const negative = ev.decisionPath === 'no' || !!hold;
        const cur = hold ? { ...ev, triggerMode: hold.triggerMode, triggerInterval: hold.triggerInterval, triggerIntervalUnit: hold.triggerIntervalUnit } : ev;
        const t = timing({ wait_days, ...a }, ctx, cur, negative);
        if (hold) {
          Object.assign(hold, { triggerMode: 'interval', triggerInterval: t.triggerInterval, triggerIntervalUnit: 'd' });
          Object.assign(ev, heldTiming(t));
        } else if (negative && hasHours(t)) insertHold(parts, ev, t);
        else Object.assign(ev, t);
        changed.push('timing');
      }
      if (email_id != null) {
        if (ev.type !== 'email.send') throw fail(`Step ${step_id} doesn't send an email.`);
        const e = await getEmail(ctx, email_id);
        if (e.emailType && e.emailType !== 'template') throw fail(`Email ${email_id} is a segment email; campaigns need template emails.`);
        Object.assign(ev, { name: `Send ${e.name}`, properties: { ...ev.properties, email: email_id } });
        changed.push('email');
      }
      if ([title, details, due_days, assignee].some((x) => x != null)) {
        if (!isTaskStep(ev)) throw fail(`Step ${step_id} isn't a CRM task step.`);
        if (!ctx.apps.crm) throw fail('CRM task steps need the CRM set up for the AI assistant in this workspace. Ask your workspace admin.');
        const v = taskValues(ev);
        let who = { email: v.assignee };
        if (assignee != null) {
          who = await assigneeFor(ctx, assignee);
          if (!who) throw fail('Campaign tasks need someone to go to. Name a CRM member.');
        }
        const next = {
          title: title || v.title,
          details: details == null ? v.details : /^none$/i.test(details.trim()) ? '' : details,
          due_days: due_days == null ? Number(v.due_days) || 0 : due_days,
          assignee: who.email, campaign: camp.name,
        };
        ev.name = clip(`CRM task: ${next.title}`, 190);
        ev.properties = { ...ev.properties, additional_data: { list: taskData(next) } };
        changed.push('task');
      }
      if (!changed.length) throw fail('Say what to change.');
      const { body: r } = await mkt.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json: { events: parts.out, canvasSettings: { nodes: parts.nodes, connections: parts.connections } } });
      const step = stepsOf(r.campaign, mkt.timeZone).find((x) => String(x.id) === String(step_id));
      const limited = step && (step.between || step.at_hour || step.days);
      return {
        changed: true, campaign_id, step, ...(step && step.hold_step && limited ? { held: HELD_NOTE } : {}),
        ...(limited ? { times_note: TIMES_NOTE(mkt.timeZone) } : {}), url: `https://${mkt.host}/s/campaigns/view/${campaign_id}` };
    },
  },
  {
    name: 'marketing_remove_campaign_step', app: 'marketing', write: true, title: 'Remove a campaign step',
    description: 'In an inactive campaign, remove one step (id from marketing_get_campaign). A step with steps under it is refused unless with_following is true, '
      + 'which removes those too; list them to the person first. The campaign\'s name, category, segments and other steps stay. Active campaigns are refused.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id' },
        step_id: { type: 'integer', description: 'Step id (from marketing_get_campaign)' },
        with_following: { type: 'boolean', description: 'Also remove every step under it' },
      },
      required: ['campaign_id', 'step_id'],
    },
    async run({ campaign_id, step_id, with_following = false }, ctx) {
      const mkt = ctx.apps.marketing;
      const camp = await inactiveCampaign(ctx, campaign_id);
      const parts = campaignParts(camp);
      const steps = stepsOf(camp);
      const target = steps.find((x) => String(x.id) === String(step_id));
      if (!target) throw fail(`Campaign ${campaign_id} has no step ${step_id}. Read its steps with marketing_get_campaign.`);
      const gone = new Set([String(step_id)]);
      // A hold step goes with the one step under it.
      const src = parts.events.find((e) => String(e.id) === String(step_id));
      const par = parts.events.find((e) => String(e.id) === String(parentOf(src)));
      if (isHold(par) && parts.events.filter((e) => String(parentOf(e)) === String(par.id)).length === 1) gone.add(String(par.id));
      for (let grew = true; grew;) {
        grew = false;
        for (const e of parts.events) {
          if (!gone.has(String(e.id)) && gone.has(String(parentOf(e)))) { gone.add(String(e.id)); grew = true; }
        }
      }
      const below = steps.filter((x) => gone.has(String(x.id)) && String(x.id) !== String(step_id));
      const label = (x) => `step ${x.id} (${x.kind}: ${x.email || x.title || x.name})`;
      if (below.length && !with_following) {
        throw fail(`Step ${step_id} has ${below.length} step${below.length === 1 ? '' : 's'} under it: ${below.map(label).join(', ')}. Remove them too (with_following), or remove those first.`);
      }
      if (gone.size >= parts.events.length) throw fail('That would leave the campaign with no steps. Delete the campaign instead, if nobody has entered it.');
      const keep = (id) => !gone.has(String(id));
      const ids = (list) => vals(list).map((x) => ({ id: x.id }));
      // The whole campaign (PUT): its settings as they are, without the removed steps.
      const json = {
        name: camp.name, description: camp.description || '', allowRestart: !!camp.allowRestart, isPublished: false,
        publishUp: camp.publishUp || null, publishDown: camp.publishDown || null,
        category: camp.category && typeof camp.category === 'object' ? camp.category.id : camp.category || null,
        lists: ids(camp.lists), forms: ids(camp.forms),
        events: parts.out.filter((e) => keep(e.id)),
        canvasSettings: {
          nodes: parts.nodes.filter((n) => keep(n.id)),
          connections: parts.connections.filter((c) => keep(c.sourceId) && keep(c.targetId)),
        },
      };
      if (Array.isArray(camp.projects)) json.projects = camp.projects.map((x) => (x && typeof x === 'object' ? x.id : x));
      const { body: r } = await mkt.call('PUT', `/api/campaigns/${campaign_id}/edit`, { json });
      const left = liveEvents(r.campaign).length;
      return {
        removed: [target, ...below].map(label), steps_left: left, active: !!(r.campaign && r.campaign.isPublished),
        url: `https://${mkt.host}/s/campaigns/view/${campaign_id}`,
      };
    },
  },
  {
    name: 'marketing_deactivate_campaign', app: 'marketing', write: true, title: 'Deactivate a campaign',
    description: 'Stop a campaign: it sends nothing more until someone activates it again in Email marketing. Its steps, segments and contacts stay as they are.',
    input: { properties: { campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' } }, required: ['campaign_id'] },
    async run({ campaign_id }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', `/api/campaigns/${campaign_id}`);
      if (!b || !b.campaign) throw fail(`No campaign with id ${campaign_id}.`);
      const out = (c) => ({ id: c.id, name: c.name, active: !!c.isPublished, url: `https://${ctx.apps.marketing.host}/s/campaigns/view/${c.id}` });
      if (!b.campaign.isPublished) return { changed: false, ...out(b.campaign) };
      // Sends only isPublished, so the steps and sources stay as they are.
      const { body: r } = await ctx.apps.marketing.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json: { isPublished: false } });
      return { changed: true, ...out(r.campaign) };
    },
  },
  {
    name: 'marketing_update_campaign', app: 'marketing', write: true, title: 'Rename a campaign or set its category',
    description: 'Change a campaign\'s name, description or category. Works on active campaigns too; its steps, segments and contacts stay as they are. '
      + 'Moving a campaign out of the "Daily limit" category ends its daily limit: use marketing_set_campaign_daily_limit for that, after asking the person.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' },
        name: str('New name', 190),
        description: str('New description', 1000),
        category: categoryArg('campaign'),
      },
      required: ['campaign_id'],
    },
    async run({ campaign_id, name, description, category }, ctx) {
      const mkt = ctx.apps.marketing;
      const { body: b } = await mkt.call('GET', `/api/campaigns/${campaign_id}`);
      if (!b || !b.campaign) throw fail(`No campaign with id ${campaign_id}.`);
      const json = {};
      if (name) json.name = name;
      if (description !== undefined) json.description = [description, stamp(ctx)].filter(Boolean).join('\n\n');
      if (category) json.category = (await categoryFor(ctx, 'campaign', category, false)).id;
      if (!Object.keys(json).length) throw fail('Say what to change.');
      // Sends only these fields, so the steps and sources stay as they are.
      const { body: r } = await mkt.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json });
      const c = r.campaign;
      return { updated: true, id: c.id, name: c.name, active: !!c.isPublished, category: categoryName(c) || 'none', url: `https://${mkt.host}/s/campaigns/view/${c.id}` };
    },
  },
  {
    name: 'marketing_set_campaign_daily_limit', app: 'marketing', write: true, title: 'Turn a campaign\'s daily limit on or off',
    description: 'Put a campaign in the "Daily limit" category, so it takes at most a set number of new contacts from its segments a day (for cold outreach), or take it out. '
      + 'Contacts already in the campaign carry on as scheduled. Turning it on replaces the campaign\'s category; turning it off moves it to the category given. Confirm with the person first.',
    input: {
      properties: {
        campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' },
        daily_limit: { type: 'boolean', description: 'true to limit new contacts a day, false to stop limiting' },
        category: str('With daily_limit false: the campaign category it moves to (from marketing_list_categories)', 190),
      },
      required: ['campaign_id', 'daily_limit'],
    },
    async run({ campaign_id, daily_limit, category: to }, ctx) {
      const mkt = ctx.apps.marketing;
      const { body: b } = await mkt.call('GET', `/api/campaigns/${campaign_id}`);
      if (!b || !b.campaign) throw fail(`No campaign with id ${campaign_id}.`);
      const camp = b.campaign;
      const out = (c, changed, extra = {}) => ({
        changed, id: c.id, name: c.name, active: !!c.isPublished, daily_limit: isLimited(c), category: categoryName(c) || 'none', ...extra,
        ...(isLimited(c) ? { daily_limit_note: LIMIT_NOTE } : {}), url: `https://${mkt.host}/s/campaigns/view/${c.id}`,
      });
      if (isLimited(camp) === daily_limit) {
        return out(camp, false);
      }
      if (!daily_limit && !to) throw fail('Say which campaign category it moves to.' + CATEGORY_RULE);
      const before = categoryName(camp);
      const category = daily_limit ? (await limitCategory(ctx)).id : (await categoryFor(ctx, 'campaign', to, false)).id;
      // Sends only the category, so the steps and sources stay as they are.
      const { body: r } = await mkt.call('PATCH', `/api/campaigns/${campaign_id}/edit`, { json: { category } });
      return out(r.campaign, true, daily_limit && before ? { previous_category: before } : {});
    },
  },
  {
    name: 'marketing_delete_campaign', app: 'marketing', write: true, title: 'Delete an unused campaign',
    description: 'Delete a campaign that is inactive and that no contact has ever entered (none of its steps has ever run). Its emails and segments are kept. '
      + 'A campaign that has been used is refused: deactivate it instead. Deleting can\'t be undone, so name the campaign and confirm with the person first.',
    input: { properties: { campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' } }, required: ['campaign_id'] },
    async run({ campaign_id }, ctx) {
      const mkt = ctx.apps.marketing;
      const { body: b } = await mkt.call('GET', `/api/campaigns/${campaign_id}`, { ok: [404] });
      const camp = b && b.campaign;
      if (!camp) throw fail(`No campaign with id ${campaign_id}.`);
      if (camp.isPublished) throw fail(`"${camp.name}" is active. Only inactive campaigns that nobody has entered can be deleted.`);
      const use = await campaignUse(ctx, campaign_id);
      if (use.contacts || use.steps) {
        throw fail(`"${camp.name}" has been used (${use.contacts} contact${use.contacts === 1 ? '' : 's'} entered it), so it isn't deleted. It stays inactive; rename it or set its category if it's in the way.`);
      }
      await mkt.call('DELETE', `/api/campaigns/${campaign_id}/delete`);
      return { deleted: true, id: camp.id, name: camp.name, kept: 'its emails and segments' };
    },
  },
  {
    name: 'marketing_import_contacts', app: 'marketing', write: true, title: 'Import contacts',
    description: 'Add or update up to 100 contacts in one go, with all their details, and optionally add them to a segment. Contacts are matched by email, so existing ones are updated, not duplicated. Rows with a missing or invalid email are skipped and listed. States, provinces and other regions can be names or ISO codes (NY, NSW, BY); one that isn\'t a region Mautic lists for the contact\'s country, or a website that isn\'t a web address, is left out and listed under fields_not_saved.' + CHECK_NOTE,
    input: {
      properties: {
        contacts: { type: 'array', minItems: 1, maxItems: 100, description: 'The contacts', items: { type: 'object', additionalProperties: false, required: ['email'], properties: CONTACT_FIELDS } },
        segment_id: { type: 'integer', description: 'Segment to add them to (from marketing_list_segments). Its active campaigns then reach them.' },
      },
      required: ['contacts'],
    },
    async run({ contacts, segment_id }, ctx) {
      const mkt = ctx.apps.marketing;
      let segment;
      if (segment_id !== undefined) {
        const { body: sb } = await mkt.call('GET', `/api/segments/${segment_id}`);
        if (!sb || !sb.list) throw fail(`No segment with id ${segment_id}.`);
        segment = sb.list;
      }
      const skipped = [];
      const rows = [];
      const seen = new Set();
      const notSaved = [];
      for (const raw of contacts) {
        const { contact: c, problems } = fixFields(cleanContact(raw));
        if (!isEmail(c.email)) { skipped.push({ email: raw.email || '', reason: 'invalid email' }); continue; }
        if (seen.has(c.email)) { skipped.push({ email: c.email, reason: 'repeated in this list' }); continue; }
        seen.add(c.email);
        for (const p of problems) notSaved.push({ email: c.email, ...p });
        rows.push(c);
      }
      const risky = [];
      const refused = new Map();
      if (mkt.emailCheck && rows.length) {
        const known = await blockedEmails(ctx);
        const fresh = rows.filter((r) => {
          if (!known.has(r.email)) return true;
          skipped.push({ email: r.email, reason: 'already blocked by the email check' });
          return false;
        });
        const checks = await mkt.emailCheck.checkMany(fresh.map((r) => r.email));
        const kept = [];
        const errors = [];
        fresh.forEach((r, i) => {
          const k = checks[i];
          if (k.error) { errors.push(k.error); skipped.push({ email: r.email, reason: 'couldn\'t be checked, try again' }); return; }
          if (k.refuse) { refused.set(r.email, k.refuse); kept.push({ ...r, tags: [CHECK_TAG] }); return; }
          kept.push(r);
          if (k.risky.length) risky.push({ email: r.email, why: k.risky });
        });
        if (errors.length) logCheck(`${errors.length} of ${fresh.length}, first: ${errors[0]}`);
        rows.splice(0, rows.length, ...kept);
      }
      const out = { created: 0, updated: 0, skipped, failed: [], ids: [], ...(refused.size ? { blocked: [] } : {}), ...(risky.length ? { risky } : {}) };
      if (rows.length) {
        const send = async (list) => {
          const { body: b } = await mkt.call('POST', '/api/contacts/batch/new', { json: list });
          const saved = b.contacts || {};
          const codes = b.statusCodes || {};
          const errors = b.errors || {};
          return list.map((_, i) => ({ c: saved[i] || saved[String(i)], code: Number(codes[i] ?? codes[String(i)]), e: errors[i] || errors[String(i)] }));
        };
        const res = await send(rows);
        // Mautic refuses a whole contact over a region it doesn't know: those are sent again without it.
        const again = rows.map((r, i) => [r, i])
          .filter(([r, i]) => r.state && !(res[i].c && res[i].c.id) && /^state:/i.test((res[i].e && res[i].e.message) || ''));
        if (again.length) {
          const res2 = await send(again.map(([r]) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'state'))));
          again.forEach(([r, i], j) => {
            res[i] = res2[j];
            notSaved.push({ email: r.email, field: 'state', value: r.state, reason: `isn't a region Mautic knows${r.country ? ` for ${r.country}` : ''}` });
          });
        }
        for (const [i, r] of rows.entries()) {
          const { c, code, e } = res[i];
          if (!(c && c.id && (code === 200 || code === 201))) {
            out.failed.push({ email: r.email, error: (e && e.message) || `Mautic answered ${code || 'nothing'}` });
            continue;
          }
          const why = refused.get(r.email);
          if (why) {
            try {
              await doNotContact(ctx, c.id, why);
              out.blocked.push({ email: r.email, id: c.id, reason: why });
            } catch (e) {
              out.failed.push({ email: r.email, error: `saved, but couldn't be marked Do Not Contact (${e.message}): mark it by hand` });
            }
            continue;
          }
          out.ids.push(c.id);
          if (code === 201) out.created++; else out.updated++;
        }
      }
      if (segment && out.ids.length) {
        await mkt.call('POST', `/api/segments/${segment_id}/contacts/add`, { json: { ids: out.ids } });
        out.segment = { id: segment.id, name: segment.name, added: out.ids.length };
      }
      if (notSaved.length) out.fields_not_saved = notSaved;
      return out;
    },
  },
  {
    name: 'marketing_add_notes', app: 'marketing', write: true, title: 'Add notes to marketing contacts',
    description: 'Add a note to each of up to 100 contacts in Email marketing, for example from a spreadsheet\'s rows. Each row names the contact by email; '
      + 'rows whose email matches no contact, or more than one, are skipped and listed rather than guessed. A contact can get several notes. '
      + 'Each note says which AI app added it, and for whom. Show the person the rows and the note text before adding them.',
    input: {
      properties: {
        notes: {
          type: 'array', minItems: 1, maxItems: 100, description: 'One note per row',
          items: {
            type: 'object', additionalProperties: false, required: ['email', 'text'],
            properties: {
              email: str('The contact\'s email', 190),
              text: str('Note text (plain text; blank lines start a new paragraph)', 5000),
              type: { type: 'string', enum: NOTE_TYPES, description: 'Kind of note: general (default), email, call or meeting' },
              date: str('When it happened, as YYYY-MM-DD or YYYY-MM-DD HH:MM (UTC); default now', 16),
            },
          },
        },
      },
      required: ['notes'],
    },
    async run({ notes }, ctx) {
      const mkt = ctx.apps.marketing;
      const skipped = [];
      const rows = [];
      for (const [i, n] of notes.entries()) {
        const email = String(n.email || '').trim().toLowerCase();
        const row = i + 1;
        if (!isEmail(email)) { skipped.push({ row, email: n.email || '', reason: 'invalid email' }); continue; }
        if (!String(n.text || '').trim()) { skipped.push({ row, email, reason: 'no note text' }); continue; }
        const type = n.type || 'general';
        if (!NOTE_TYPES.includes(type)) { skipped.push({ row, email, reason: `type must be one of ${NOTE_TYPES.join(', ')}` }); continue; }
        let dateTime;
        if (n.date) {
          const m = String(n.date).trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/);
          const d = m && new Date(`${m[1]}T${m[2] || '12:00'}:00Z`);
          if (!d || Number.isNaN(d.getTime())) { skipped.push({ row, email, reason: 'date must be YYYY-MM-DD or YYYY-MM-DD HH:MM' }); continue; }
          dateTime = d.toISOString().slice(0, 19).replace('T', ' ');
        }
        rows.push({ row, email, text: String(n.text).trim(), type, dateTime });
      }
      // Each distinct email is looked up once, five at a time.
      const ids = new Map();
      const emails = [...new Set(rows.map((r) => r.email))];
      for (let i = 0; i < emails.length; i += 5) {
        await Promise.all(emails.slice(i, i + 5).map(async (email) => {
          const { body: b } = await mkt.call('GET', '/api/contacts', { query: { search: `email:${email}`, limit: 3, minimal: true } });
          ids.set(email, vals(b && b.contacts).filter((c) => String((c.fields && c.fields.all && c.fields.all.email) || c.email || '').toLowerCase() === email).map((c) => c.id));
        }));
      }
      const send = [];
      for (const r of rows) {
        const hit = ids.get(r.email) || [];
        if (hit.length !== 1) { skipped.push({ row: r.row, email: r.email, reason: hit.length ? `${hit.length} contacts have this email; merge them first` : 'no contact with this email' }); continue; }
        send.push({ ...r, contact_id: hit[0] });
      }
      const out = { added: 0, notes: [], skipped, failed: [] };
      if (send.length) {
        const by = html(stamp(ctx));
        const { body: b } = await mkt.call('POST', '/api/notes/batch/new', {
          json: send.map((r) => ({ lead: r.contact_id, text: `${html(r.text)}${by}`, type: r.type, ...(r.dateTime ? { dateTime: r.dateTime } : {}) })),
        });
        const saved = (b && b.notes) || {};
        const codes = (b && b.statusCodes) || {};
        const errors = (b && b.errors) || {};
        for (const [i, r] of send.entries()) {
          const n = saved[i] || saved[String(i)];
          const code = Number(codes[i] ?? codes[String(i)]);
          if (!(n && n.id && (code === 200 || code === 201))) {
            const e = errors[i] || errors[String(i)];
            out.failed.push({ row: r.row, email: r.email, error: (e && e.message) || `Mautic answered ${code || 'nothing'}` });
            continue;
          }
          out.added++;
          out.notes.push({ row: r.row, email: r.email, note_id: n.id, url: `https://${mkt.host}/s/contacts/view/${r.contact_id}` });
        }
      }
      skipped.sort((a, b) => a.row - b.row);
      return out;
    },
  },
  {
    name: 'marketing_create_segment', app: 'marketing', write: true, title: 'Create a segment',
    description: 'Create a segment with no filters: it holds only the contacts added to it. Returns the existing one if the name is taken.' + CATEGORY_RULE,
    input: { properties: { name: str('Segment name', 190), description: str('What the segment is for', 1000), category: categoryArg('segment') }, required: ['name', 'category'] },
    async run({ name, description, category }, ctx) {
      const { body: found } = await ctx.apps.marketing.call('GET', '/api/segments', { query: { search: name, limit: 50 } });
      const same = vals(found.lists).find((s) => String(s.name).trim().toLowerCase() === name.trim().toLowerCase());
      if (same) return { created: false, id: same.id, name: same.name, published: same.isPublished, category: categoryName(same) };
      const cat = await categoryFor(ctx, 'segment', category, false);
      const { body: b } = await ctx.apps.marketing.call('POST', '/api/segments/new', {
        json: { name: name.trim(), description: [description, stamp(ctx)].filter(Boolean).join('\n\n'), isPublished: true, filters: [], category: cat.id },
      });
      return { created: true, id: b.list.id, name: b.list.name, published: b.list.isPublished, category: categoryName(b.list) || cat.title };
    },
  },
  {
    name: 'marketing_list_fields', app: 'marketing', title: 'List contact fields',
    description: 'The contact fields in email marketing (built-in and custom), with alias, label, type, group and the choices of select and yes/no fields. Forms save to fields by alias.',
    input: {
      properties: {
        query: str('Only fields whose alias or label contains this', 100),
        custom_only: { type: 'boolean', description: 'Only custom fields' },
      },
    },
    async run({ query, custom_only }, ctx) {
      const q = String(query || '').trim().toLowerCase();
      const fields = (await contactFields(ctx)).map(fieldOut)
        .filter((f) => (!custom_only || f.custom) && (!q || `${f.alias} ${f.label}`.toLowerCase().includes(q)));
      return { fields };
    },
  },
  {
    name: 'marketing_create_field', app: 'marketing', write: true, admin: true, title: 'Add a contact field',
    description: 'Add a custom contact field: text, textarea, number, select, multiselect or boolean (yes/no), with choices for select and multiselect. '
      + 'If a field with the alias exists already, it is returned unchanged. Fields can\'t be deleted from chat.',
    input: {
      properties: {
        label: str('Label shown in Email marketing', 190),
        alias: str('Alias forms and imports use: lowercase letters, digits and _. Default: from the label', 40),
        type: { type: 'string', enum: FIELD_TYPES, description: 'Field type' },
        options: { ...OPTIONS, description: 'Choices, for select and multiselect' },
        group: { type: 'string', enum: FIELD_GROUPS, description: 'Group it shows under on a contact. Default: core' },
      },
      required: ['label', 'type'],
    },
    async run({ label, alias, type, options, group = 'core' }, ctx) {
      const key = alias ? alias.trim() : aliasFrom(label, 40);
      if (!key || !ALIAS.test(key)) throw fail('alias must start with a letter and have only lowercase letters, digits and _.');
      const found = (await contactFields(ctx)).find((f) => f.alias === key);
      if (found) {
        const out = fieldOut(found);
        return { created: false, ...out, ...(found.type !== type ? { note: `A ${found.type} field with this alias exists already; it wasn't changed.` } : {}) };
      }
      const list = ['select', 'multiselect'].includes(type);
      if (list && !options) throw fail(`A ${type} field needs its options.`);
      if (!list && options) throw fail('options go with select and multiselect fields.');
      const properties = list ? { list: optionList(options) } : type === 'boolean' ? { no: 'No', yes: 'Yes' } : {};
      const { status, body: b } = await ctx.apps.marketing.call('POST', '/api/fields/contact/new', {
        json: { label: label.trim(), alias: key, type, group, object: 'lead', isPublished: true, properties },
      });
      const f = b && b.field;
      if (!f) throw fail('Email marketing didn\'t return the new field.');
      return {
        created: true, ...fieldOut(f),
        ...(f.alias !== key ? { note: `Email marketing saved it as "${f.alias}".` } : {}),
        ...(status === 202 ? { queued: 'Email marketing adds it in the background: it can be used once its scheduled jobs have run.' } : {}),
      };
    },
  },
  {
    name: 'marketing_list_forms', app: 'marketing', title: 'List marketing forms',
    description: 'Forms in email marketing, with id, alias, whether published, what happens after a submit, how many fields, and the address a website posts to.',
    input: { properties: { query: str('Name to search for', 100), limit: limit(200) } },
    async run({ query, limit: n = 100 }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', '/api/forms', { query: { search: query || undefined, limit: n, orderBy: 'id', orderByDir: 'ASC' } });
      return { forms: vals(b && b.forms).map((f) => formOut(f, ctx)) };
    },
  },
  {
    name: 'marketing_get_form', app: 'marketing', title: 'Read a marketing form',
    description: 'One form: its fields in order (alias, type, label, required, the contact field each saves to, choices), its actions, what happens after a submit, and the address a website posts to. ' + POST_NOTE,
    input: { properties: { form_id: { type: 'integer', description: 'Form id (from marketing_list_forms)' } }, required: ['form_id'] },
    async run({ form_id }, ctx) {
      return { ...formOut(await getForm(ctx, form_id), ctx, true), post_note: POST_NOTE };
    },
  },
  {
    name: 'marketing_create_form', app: 'marketing', write: true, title: 'Create a marketing form',
    description: 'Create a standalone form whose fields save to contact fields, with a submit button last. After a submit it shows message, goes to redirect_url (such as a landing page), or else goes back to the page. '
      + 'It can have actions: email the person, add them to a segment, or start a file download. '
      + 'Published unless published is false, so it takes submissions at once. Contact fields it needs must exist first (marketing_list_fields, marketing_create_field). '
      + 'Returns the existing form if the name is taken. ' + POST_NOTE + ' ' + SPAM_NOTE + ' ' + ACTION_NOTE + CATEGORY_RULE,
    input: {
      properties: {
        name: str('Form name', 190),
        alias: str('Short form alias, up to 10 lowercase letters and digits. Default: from the name', 10),
        description: str('What the form is for', 1000),
        fields: { type: 'array', minItems: 1, maxItems: 50, items: NEW_FORM_FIELD, description: 'The fields in order (the submit button is added)' },
        message: str('Text shown after a submit', 2000),
        redirect_url: str('https address the person goes to after a submit (such as a landing page\'s url), instead of a message', 1000),
        submit_label: str('Submit button text. Default: Submit', 100),
        published: { type: 'boolean', description: 'Default true' },
        category: categoryArg('form'),
        actions: { type: 'array', maxItems: 20, items: NEW_ACTION, description: 'What happens on each submission, in order' },
      },
      required: ['name', 'fields', 'category'],
    },
    async run({ name, alias, description, fields, message, redirect_url, submit_label, published = true, category, actions = [] }, ctx) {
      const { body: found } = await ctx.apps.marketing.call('GET', '/api/forms', { query: { search: name, limit: 50 } });
      const same = vals(found && found.forms).find((f) => String(f.name).trim().toLowerCase() === name.trim().toLowerCase());
      if (same) return { created: false, ...formOut(same, ctx, true), note: 'A form with this name exists; use marketing_update_form to change it.' };
      if (alias != null && !/^[a-z][a-z0-9]{0,9}$/.test(alias)) throw fail('alias is up to 10 lowercase letters and digits, starting with a letter.');
      const after = afterSubmit(message, redirect_url) || { postAction: 'return' };
      const cat = await categoryFor(ctx, 'form', category, false);
      const acts = await formActions(ctx, actions);
      const known = await contactFields(ctx);
      const used = new Set();
      const mappedTo = new Map();
      const out = fields.map((s) => {
        const a = newAlias(s);
        if (!a || !ALIAS.test(a)) throw fail(`${s.label}: alias must start with a letter and have only lowercase letters, digits and _.`);
        if (a === 'submit' || used.has(a)) throw fail(`Two fields are named "${a}".`);
        used.add(a);
        const { out: f, mapped } = formField(s, null, known);
        if (mapped && mappedTo.has(mapped)) throw fail(`${mappedTo.get(mapped)} and ${s.label} both save to ${mapped}; a form saves to each contact field once.`);
        if (mapped) mappedTo.set(mapped, s.label);
        return { ...f, alias: a, showLabel: showLabel(f.type) };
      });
      oneSpamCheckEach(out);
      const b = await sendForm(ctx, 'POST', '/api/forms/new', {
        name: name.trim(), ...(alias ? { alias } : {}), description: [description, stamp(ctx)].filter(Boolean).join('\n\n'),
        formType: 'standalone', isPublished: !!published, category: cat.id, ...after,
        fields: [...out, SUBMIT(submit_label)], ...(acts.length ? { actions: acts } : {}),
      });
      const form = b && b.form;
      if (!form) throw fail('Email marketing didn\'t return the new form.');
      const notes = aliasNotes(form, out.map((f) => f.alias));
      return {
        created: true, ...formOut(form, ctx, true), post_note: POST_NOTE, ...(acts.length ? { action_note: ACTION_NOTE } : {}),
        ...(notes.length ? { alias_notes: notes } : {}),
      };
    },
  },
  {
    name: 'marketing_update_form', app: 'marketing', write: true, title: 'Change a marketing form',
    description: 'Change a form: its name, description, message after a submit, submit button text or whether it is published; add fields (before the submit button), '
      + 'change fields (by alias: label, required, contact field, options, default value, help, placeholder) or remove fields. A field\'s alias and type aren\'t changed: '
      + 'websites post by the alias, and a new type means removing the field (its past answers go with it) and adding it again. '
      + 'Also its category, what happens after a submit (a message, a redirect_url such as a landing page, or back to the page), and its actions: add them (email the person, add them to a segment, start a file download) or remove them by id. '
      + SPAM_NOTE + ' ' + ACTION_NOTE,
    input: {
      properties: {
        form_id: { type: 'integer', description: 'Form id (from marketing_list_forms)' },
        name: str('New name', 190),
        description: str('New description', 1000),
        message: str('Text shown after a submit; "none" to go back to the page instead', 2000),
        redirect_url: str('https address the person goes to after a submit (such as a landing page\'s url); "none" to go back to the page instead', 1000),
        submit_label: str('Submit button text', 100),
        published: { type: 'boolean', description: 'true takes submissions; false stops them' },
        category: categoryArg('form'),
        add_actions: { type: 'array', maxItems: 20, items: NEW_ACTION, description: 'Actions to add, after the ones it has' },
        remove_actions: { type: 'array', maxItems: 20, items: { type: 'integer' }, description: 'Ids of actions to remove (from marketing_get_form)' },
        add_fields: { type: 'array', maxItems: 50, items: NEW_FORM_FIELD, description: 'New fields, added in order before the submit button' },
        change_fields: {
          type: 'array', maxItems: 50, description: 'Fields to change, each by its alias',
          items: { type: 'object', additionalProperties: false, required: ['alias'], properties: { alias: str('The field\'s alias', 25), ...CHANGE_FIELD_PROPS } },
        },
        remove_fields: { type: 'array', maxItems: 50, items: str('Alias of a field to remove', 25), description: 'Fields to remove, by alias' },
      },
      required: ['form_id'],
    },
    async run({ form_id, name, description, message, redirect_url, submit_label, published, category, add_fields = [], change_fields = [], remove_fields = [], add_actions = [], remove_actions = [] }, ctx) {
      const form = await getForm(ctx, form_id);
      const actionIds = vals(form.actions).map((a) => Number(a.id));
      for (const id of remove_actions) if (!actionIds.includes(Number(id))) throw fail(`No action ${id} on this form. Its actions: ${actionIds.join(', ') || 'none'}.`);
      const fields = byOrder(form.fields);
      const byAlias = (a) => fields.find((f) => f.alias === a);
      for (const a of [...remove_fields, ...change_fields.map((c) => c.alias)]) {
        if (!byAlias(a)) throw fail(`No field "${a}" on this form. Its fields: ${fields.map((f) => f.alias).join(', ')}.`);
      }
      const buttons = fields.filter((f) => f.type === 'button');
      if (remove_fields.some((a) => byAlias(a).type === 'button') && buttons.every((f) => remove_fields.includes(f.alias))) {
        throw fail('That would remove the submit button. Change submit_label instead.');
      }
      const json = {};
      if (name) json.name = name.trim();
      if (description != null) json.description = [description, stamp(ctx)].filter(Boolean).join('\n\n');
      if (published != null) json.isPublished = published;
      if (category) json.category = (await categoryFor(ctx, 'form', category, false)).id;
      // The after-submit action goes with every edit: as given, or as it is now.
      Object.assign(json, afterSubmit(message, redirect_url) || { postAction: form.postAction || 'return', postActionProperty: form.postActionProperty ?? '' });
      const keptActions = vals(form.actions).filter((a) => !remove_actions.map(Number).includes(Number(a.id)));
      const newActions = await formActions(ctx, add_actions, keptActions.reduce((n, a) => Math.max(n, Number(a.order) || 0), 0));

      const known = add_fields.length || change_fields.length ? await contactFields(ctx) : [];
      const kept = fields.filter((f) => !remove_fields.includes(f.alias));
      const changes = new Map(change_fields.map((c) => [c.alias, c]));
      const send = new Map(kept.map((f) => [f.id, { id: f.id }]));
      for (const f of kept) {
        if (changes.has(f.alias)) Object.assign(send.get(f.id), formField(changes.get(f.alias), f, known).out);
      }
      if (submit_label) buttons.filter((f) => send.has(f.id)).forEach((f) => { send.get(f.id).label = submit_label; });
      const aliases = new Set(kept.map((f) => f.alias));
      const added = add_fields.map((s) => {
        const a = newAlias(s);
        if (!a || !ALIAS.test(a)) throw fail(`${s.label}: alias must start with a letter and have only lowercase letters, digits and _.`);
        if (aliases.has(a)) throw fail(`The form already has a field "${a}".`);
        aliases.add(a);
        const { out } = formField(s, null, known);
        return { ...out, alias: a, showLabel: showLabel(out.type) };
      });
      oneSpamCheckEach([...kept, ...added]);
      // Each contact field once per form.
      const mappedTo = new Map();
      for (const f of [...kept.map((k) => ({ alias: k.alias, cur: k, s: send.get(k.id) })), ...added.map((x) => ({ alias: x.alias, s: x }))]) {
        const m = f.s.mappedField !== undefined ? f.s.mappedField : f.cur && (f.cur.mappedField || f.cur.leadField);
        if (!m) continue;
        if (mappedTo.has(m)) throw fail(`${mappedTo.get(m)} and ${f.alias} would both save to ${m}; a form saves to each contact field once.`);
        mappedTo.set(m, f.alias);
      }
      const fieldsChanged = added.length || change_fields.length || submit_label;
      const formChanged = name || description != null || published != null || message != null || redirect_url != null || category || newActions.length;
      if (!fieldsChanged && !remove_fields.length && !formChanged && !remove_actions.length) throw fail('Say what to change.');

      const mkt = ctx.apps.marketing;
      if (remove_fields.length) {
        const ids = remove_fields.map((a) => byAlias(a).id);
        await mkt.call('DELETE', `/api/forms/${form_id}/fields/delete`, { query: Object.fromEntries(ids.map((id, i) => [`fields[${i}]`, id])) });
      }
      if (remove_actions.length) {
        await mkt.call('DELETE', `/api/forms/${form_id}/actions/delete`, { query: Object.fromEntries(remove_actions.map((id, i) => [`actions[${i}]`, id])) });
      }
      if (newActions.length) json.actions = newActions;
      if (fieldsChanged) {
        const notButton = kept.filter((f) => f.type !== 'button').map((f) => send.get(f.id));
        const btn = kept.filter((f) => f.type === 'button').map((f) => send.get(f.id));
        json.fields = [...notButton, ...added, ...btn];
      }
      const saved = fieldsChanged || formChanged ? (await sendForm(ctx, 'PATCH', `/api/forms/${form_id}/edit`, json)).form : null;
      if (!saved) return { updated: true, ...formOut(await getForm(ctx, form_id), ctx, true) };
      const notes = aliasNotes(saved, added.map((f) => f.alias), kept.filter((f) => f.type !== 'button').length);
      return { updated: true, ...formOut(saved, ctx, true), ...(newActions.length ? { action_note: ACTION_NOTE } : {}), ...(notes.length ? { alias_notes: notes } : {}) };
    },
  },
  {
    name: 'marketing_list_categories', app: 'marketing', title: 'List marketing categories',
    description: 'Categories in email marketing, for each kind of item (email, campaign, form, segment, asset, landing page; "any item" ones fit every kind).' + CATEGORY_RULE,
    input: { properties: { kind: { type: 'string', enum: [...Object.keys(BUNDLES), 'all'], description: 'Only this kind\'s categories (with the "any item" ones). Default: all' } } },
    async run({ kind = 'all' }, ctx) {
      const all = await allCategories(ctx);
      return { categories: all.filter((c) => kind === 'all' || c.bundle === BUNDLES[kind] || c.bundle === 'global').map(categoryOut) };
    },
  },
  {
    name: 'marketing_create_category', app: 'marketing', write: true, title: 'Add a marketing category',
    description: 'Add a category for one kind of item (email, campaign, form, segment, asset, landing page), or for every kind ("all"). Returns the existing one if that kind already has a category with the name.',
    input: {
      properties: {
        name: str('Category name', 190),
        kind: { type: 'string', enum: [...Object.keys(BUNDLES), 'all'], description: 'The kind of item it is for; "all" fits every kind' },
        description: str('What goes in it', 1000),
        color: str('Colour as a hex code such as #2a6ebb', 7),
      },
      required: ['name', 'kind'],
    },
    async run({ name, kind, description, color }, ctx) {
      const bundle = kind === 'all' ? 'global' : BUNDLES[kind];
      const same = (await allCategories(ctx)).find((c) => c.bundle === bundle && String(c.title).trim().toLowerCase() === name.trim().toLowerCase());
      if (same) return { created: false, ...categoryOut(same) };
      if (color != null && !/^#?[0-9a-f]{6}$/i.test(color)) throw fail('color is a hex code such as #2a6ebb.');
      const { body: b } = await ctx.apps.marketing.call('POST', '/api/categories/new', {
        json: { title: name.trim(), bundle, isPublished: true, ...(description ? { description } : {}), ...(color ? { color: color.replace(/^#/, '').toLowerCase() } : {}) },
      });
      if (!b || !b.category) throw fail('Email marketing didn\'t return the new category.');
      return { created: true, ...categoryOut(b.category) };
    },
  },
  {
    name: 'marketing_list_assets', app: 'marketing', title: 'List marketing assets',
    description: 'Files in email marketing (assets: guides, checklists, PDFs to download), with category, size, downloads, download_url and email_token. ' + ASSET_NOTE,
    input: { properties: { query: str('Title to search for', 100), limit: limit(200) } },
    async run({ query, limit: n = 100 }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', '/api/assets', { query: { search: query || undefined, limit: n, orderBy: 'id', orderByDir: 'ASC' } });
      return { assets: vals(b && b.assets).map(assetOut), note: ASSET_NOTE };
    },
  },
  {
    name: 'marketing_create_asset', app: 'marketing', write: true, title: 'Add a file to marketing assets',
    description: `Add a file to email marketing as an asset, from its https address (up to ${ASSET_MAX_MB} MB; PDF, Word, Excel, PowerPoint, images, text and other common types). `
      + 'Files from the person\'s computer need a public address first, or are added in Email marketing under Components > Assets. Published unless published is false. ' + ASSET_NOTE + CATEGORY_RULE,
    input: {
      properties: {
        title: str('Title shown in Email marketing and in downloads', 190),
        file_url: str('The file\'s https address', 1000),
        file_name: str('File name people get, with its extension. Default: the address\'s', 180),
        category: categoryArg('asset'),
        description: str('What the file is', 1000),
        published: { type: 'boolean', description: 'Default true: its download link works at once' },
      },
      required: ['title', 'file_url', 'category'],
    },
    async run({ title, file_url, file_name, category, description, published = true }, ctx) {
      const cat = await categoryFor(ctx, 'asset', category, false);
      const up = await uploadAsset(ctx, file_url, file_name);
      let b;
      try {
        ({ body: b } = await ctx.apps.marketing.call('POST', '/api/assets/new', {
          json: { title: title.trim(), storageLocation: 'local', file: up.file, originalFileName: up.name, category: cat.id, isPublished: !!published, description: [description, stamp(ctx)].filter(Boolean).join('\n\n') },
        }));
      } catch (e) { await dropUpload(ctx, up.file); throw e; }
      if (!b || !b.asset) { await dropUpload(ctx, up.file); throw fail('Email marketing didn\'t return the new asset.'); }
      return { created: true, ...assetOut(b.asset), file: up.name, note: ASSET_NOTE };
    },
  },
  {
    name: 'marketing_update_asset', app: 'marketing', write: true, title: 'Change a marketing asset',
    description: 'Change an asset\'s title, description, category or whether it is published, or replace its file from an https address. '
      + 'Its id, download_url and download counts stay, so links already sent keep working and get the new file.',
    input: {
      properties: {
        asset_id: { type: 'integer', description: 'Asset id (from marketing_list_assets)' },
        title: str('New title', 190),
        description: str('New description', 1000),
        category: categoryArg('asset'),
        published: { type: 'boolean', description: 'false stops its download link' },
        file_url: str('https address of a new file to replace it', 1000),
        file_name: str('With file_url: the new file\'s name, with its extension', 180),
      },
      required: ['asset_id'],
    },
    async run({ asset_id, title, description, category, published, file_url, file_name }, ctx) {
      await getAsset(ctx, asset_id);
      const json = {};
      if (title) json.title = title.trim();
      if (description != null) json.description = [description, stamp(ctx)].filter(Boolean).join('\n\n');
      if (category) json.category = (await categoryFor(ctx, 'asset', category, false)).id;
      if (published != null) json.isPublished = published;
      if (file_name && !file_url) throw fail('file_name goes with file_url.');
      if (!Object.keys(json).length && !file_url) throw fail('Say what to change.');
      const up = file_url ? await uploadAsset(ctx, file_url, file_name) : null;
      if (up) Object.assign(json, { storageLocation: 'local', file: up.file, originalFileName: up.name });
      let b;
      try {
        ({ body: b } = await ctx.apps.marketing.call('PATCH', `/api/assets/${asset_id}/edit`, { json }));
      } catch (e) { if (up) await dropUpload(ctx, up.file); throw e; }
      return { updated: true, ...assetOut(b.asset), ...(up ? { file: up.name } : {}), note: ASSET_NOTE };
    },
  },
  {
    name: 'marketing_list_pages', app: 'marketing', title: 'List landing pages',
    description: 'Landing pages in email marketing (such as a thank-you page after a form), with category, whether published, visits and url.',
    input: { properties: { query: str('Title to search for', 100), limit: limit(200) } },
    async run({ query, limit: n = 100 }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', '/api/pages', { query: { search: query || undefined, limit: n, orderBy: 'id', orderByDir: 'ASC' } });
      return { pages: vals(b && b.pages).map((p) => pageOut(p, ctx)) };
    },
  },
  {
    name: 'marketing_get_page', app: 'marketing', title: 'Read a landing page',
    description: 'One landing page with its HTML. To change it, edit html and pass it to marketing_update_page.',
    input: { properties: { page_id: { type: 'integer', description: 'Landing page id (from marketing_list_pages)' } }, required: ['page_id'] },
    async run({ page_id }, ctx) {
      return pageOut(await getPage(ctx, page_id), ctx, true);
    },
  },
  {
    name: 'marketing_create_page', app: 'marketing', write: true, title: 'Create a landing page',
    description: 'Create a landing page from a full HTML document (<!doctype html> ... </html>), at https://<marketing host>/<alias>. '
      + 'Published unless published is false, so anyone with the address can open it. Returns the existing page if the alias is taken. ' + PAGE_NOTE + CATEGORY_RULE,
    input: {
      properties: {
        title: str('Page title, shown in Email marketing', 190),
        alias: str('The address after the host: lowercase letters, digits and -. Default: from the title', 100),
        html: str('The whole page as an HTML document', 300000),
        category: categoryArg('page'),
        meta_description: str('Search and share description', 300),
        no_index: { type: 'boolean', description: 'Ask search engines not to list it (for thank-you pages). Default false' },
        published: { type: 'boolean', description: 'Default true' },
      },
      required: ['title', 'html', 'category'],
    },
    async run({ title, alias, html: page, category, meta_description, no_index = false, published = true }, ctx) {
      if (!HTML_DOC.test(page)) throw fail('Give the whole page as an HTML document, from <!doctype html> to </html>.');
      const a = alias != null ? alias.trim() : String(title).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a)) throw fail('alias has only lowercase letters, digits and single dashes.');
      const { body: found } = await ctx.apps.marketing.call('GET', '/api/pages', { query: { search: a, limit: 50 } });
      const same = vals(found && found.pages).find((p) => p.alias === a);
      if (same) return { created: false, ...pageOut(same, ctx), note: 'A page with this alias exists; use marketing_update_page to change it.' };
      const cat = await categoryFor(ctx, 'page', category, false);
      const { body: b } = await ctx.apps.marketing.call('POST', '/api/pages/new', {
        json: {
          title: title.trim(), alias: a, template: 'mautic_code_mode', customHtml: page, category: cat.id, isPublished: !!published,
          noIndex: !!no_index, ...(meta_description ? { metaDescription: meta_description } : {}),
        },
      });
      if (!b || !b.page) throw fail('Email marketing didn\'t return the new page.');
      return { created: true, ...pageOut(b.page, ctx), note: PAGE_NOTE };
    },
  },
  {
    name: 'marketing_update_page', app: 'marketing', write: true, title: 'Change a landing page',
    description: 'Change a landing page\'s title, HTML, category, description, search listing or whether it is published. Its address (alias) stays, so links keep working. '
      + 'To edit the HTML, start from marketing_get_page.',
    input: {
      properties: {
        page_id: { type: 'integer', description: 'Landing page id (from marketing_list_pages)' },
        title: str('New title', 190),
        html: str('The whole page as an HTML document', 300000),
        category: categoryArg('page'),
        meta_description: str('Search and share description', 300),
        no_index: { type: 'boolean', description: 'Ask search engines not to list it' },
        published: { type: 'boolean', description: 'false takes it offline' },
      },
      required: ['page_id'],
    },
    async run({ page_id, title, html: page, category, meta_description, no_index, published }, ctx) {
      await getPage(ctx, page_id);
      const json = {};
      if (title) json.title = title.trim();
      if (page != null) {
        if (!HTML_DOC.test(page)) throw fail('Give the whole page as an HTML document, from <!doctype html> to </html>.');
        Object.assign(json, { customHtml: page, template: 'mautic_code_mode' });
      }
      if (category) json.category = (await categoryFor(ctx, 'page', category, false)).id;
      if (meta_description != null) json.metaDescription = meta_description;
      if (no_index != null) json.noIndex = no_index;
      if (published != null) json.isPublished = published;
      if (!Object.keys(json).length) throw fail('Say what to change.');
      const { body: b } = await ctx.apps.marketing.call('PATCH', `/api/pages/${page_id}/edit`, { json });
      return { updated: true, ...pageOut(b.page, ctx), note: PAGE_NOTE };
    },
  },
  {
    name: 'marketing_list_emails', app: 'marketing', title: 'List marketing emails',
    description: 'Emails in email marketing: template emails (for campaigns) and segment emails (one send to segments, with segments and send_at), with subject, whether published, and how many were sent.',
    input: { properties: { query: str('Name or subject to search for', 100), limit: limit(100) } },
    async run({ query, limit: n = 50 }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', '/api/emails', { query: { search: query || undefined, limit: n } });
      return { emails: vals(b.emails).map((e) => emailOut(e, ctx)) };
    },
  },
  {
    name: 'marketing_get_email', app: 'marketing', title: 'Read a marketing email',
    description: 'One email: subject, preview text, body as text, body_html, and the campaigns that send it. '
      + 'To change a body and keep its links and layout, edit body_html and pass it to marketing_update_email as body_html.',
    input: { properties: { email_id: { type: 'integer', description: 'Email id (from marketing_list_emails)' } }, required: ['email_id'] },
    async run({ email_id }, ctx) {
      const e = await getEmail(ctx, email_id);
      const { body: c } = await ctx.apps.marketing.call('GET', '/api/campaigns', { query: { limit: 100 } });
      const campaigns = vals(c.campaigns)
        .filter((k) => liveEvents(k).some((ev) => ev.properties && Number(ev.properties.email) === Number(email_id)))
        .map((k) => ({ id: k.id, name: k.name, published: k.isPublished }));
      const note = addressNote(e.customHtml, ctx);
      return {
        ...emailOut(e, ctx), body: text(e.customHtml), body_html: String(e.customHtml || ''), campaigns,
        ...(note ? { address_note: note } : {}),
      };
    },
  },
  {
    name: 'marketing_create_email', app: 'marketing', write: true, title: 'Draft a marketing email',
    description: 'Save an email, unpublished: someone checks and publishes it in Email marketing. Without segment_ids it is a template email for campaigns; '
      + 'with segment_ids it is a segment email, one send to those segments, which can start at a set time (send_at). '
      + SEGMENT_NOTE + ' An unsubscribe link is added if the body has none. It gets a plain-text part built from the body, and a sender (from_name, from_address).'
      + ADDRESS_RULE + CATEGORY_RULE,
    input: { properties: EMAIL_INPUT, required: ['name', 'subject', 'category'] },
    async run(a, ctx) {
      const customHtml = body(a);
      if (!customHtml) throw fail('Give the body as text or HTML.');
      const segment = !!a.segment_ids;
      if (!segment && (a.send_at != null || a.time_zone != null)) {
        throw fail('send_at is for segment emails (give segment_ids). A campaign email goes out when its step runs: time the step instead.');
      }
      const publishUp = sendAt(a, ctx);
      const lists = segment ? await segmentIds(ctx, a.segment_ids) : undefined;
      const cat = await categoryFor(ctx, 'email', a.category, false);
      const sender = await senderFor(ctx, a);
      const { body: b } = await ctx.apps.marketing.call('POST', '/api/emails/new', {
        json: {
          name: a.name, subject: a.subject, preheaderText: a.preheader, customHtml, plainText: emailText(customHtml), ...sender,
          emailType: segment ? 'list' : 'template', isPublished: false,
          ...(segment ? { lists } : {}), ...(publishUp ? { publishUp } : {}), category: cat.id,
        },
      });
      const note = addressNote(customHtml, ctx);
      return {
        saved: true, ...emailOut(b.email, ctx), ...(sender.fromAddress ? {} : { sender_note: SENDER_NOTE }),
        ...(segment ? { segment_note: SEGMENT_NOTE } : {}), ...(note ? { address_note: note } : {}),
      };
    },
  },
  {
    name: 'marketing_update_email', app: 'marketing', write: true, title: 'Change a draft marketing email',
    description: 'Change an unpublished email\'s name, subject, preview text, body, category or sender; for a segment email also its segments and send time (send_at). '
      + 'Every change also rebuilds its plain-text part from the body, and gives it a sender if it has none. '
      + 'Published emails are refused: unpublish them in Email marketing first. To edit a body and keep its links, start from body_html in marketing_get_email.'
      + ADDRESS_RULE,
    input: {
      properties: { email_id: { type: 'integer', description: 'Email id (from marketing_list_emails)' }, ...EMAIL_INPUT },
      required: ['email_id'],
    },
    async run({ email_id, ...a }, ctx) {
      const e = await getEmail(ctx, email_id);
      if (e.isPublished) throw fail('That email is published. Unpublish it in Email marketing first.');
      const json = {};
      if (a.name) json.name = a.name;
      if (a.subject) json.subject = a.subject;
      if (a.preheader !== undefined) json.preheaderText = a.preheader;
      const customHtml = body(a);
      if (customHtml) json.customHtml = customHtml;
      if (a.category) json.category = (await categoryFor(ctx, 'email', a.category, false)).id;
      if ([a.segment_ids, a.send_at, a.time_zone].some((x) => x != null)) {
        if (e.emailType !== 'list') throw fail('That is a template email for campaigns: it has no segments or send time. A campaign email goes out when its step runs.');
        const publishUp = sendAt(a, ctx);
        if (publishUp !== undefined) json.publishUp = publishUp;
        if (a.segment_ids) json.lists = await segmentIds(ctx, a.segment_ids);
      }
      if (a.from_name) json.fromName = a.from_name;
      if (a.from_address) json.fromAddress = a.from_address;
      if (!Object.keys(json).length) throw fail('Say what to change.');
      const sender = await senderFor(ctx, a, e);
      if (sender.fromName !== e.fromName) json.fromName = sender.fromName;
      if (sender.fromAddress && sender.fromAddress !== e.fromAddress) json.fromAddress = sender.fromAddress;
      json.plainText = emailText(json.customHtml || e.customHtml);
      const { body: b } = await ctx.apps.marketing.call('PATCH', `/api/emails/${email_id}/edit`, { json });
      const note = addressNote(json.customHtml || e.customHtml, ctx);
      return {
        updated: true, ...emailOut(b.email, ctx), ...(b.email && b.email.fromAddress ? {} : { sender_note: SENDER_NOTE }),
        ...(note ? { address_note: note } : {}),
      };
    },
  },
  {
    name: 'marketing_email_stats', app: 'marketing', title: 'How a marketing email did',
    description: 'Results of one email: sent, opened (with open rate), clicks (total and per link, with how many people clicked each), failed sends, unsubscribed and bounced (with rates). Opens are counted when the reader\'s app loads images, so they are a low estimate. '
      + 'For who it went to and when each person opened or clicked, use marketing_email_activity.',
    input: { properties: { email_id: { type: 'integer', description: 'Email id (from marketing_list_emails or marketing_get_campaign)' } }, required: ['email_id'] },
    async run({ email_id }, ctx) {
      return emailStats(ctx, await getEmail(ctx, email_id));
    },
  },
  {
    name: 'marketing_campaign_stats', app: 'marketing', title: 'How a marketing campaign did',
    description: 'Results of one campaign: how many contacts entered it, how many are still in it and how many were taken out, and each of its emails\' results (sent, opened, clicks, unsubscribed, bounced).',
    input: { properties: { campaign_id: { type: 'integer', description: 'Campaign id (from marketing_list_campaigns)' } }, required: ['campaign_id'] },
    async run({ campaign_id }, ctx) {
      const { body: b } = await ctx.apps.marketing.call('GET', `/api/campaigns/${campaign_id}`, { ok: [404] });
      const c = b && b.campaign;
      if (!c) throw fail(`No campaign with id ${campaign_id}.`);
      const [entered, removed] = await Promise.all([
        stats(ctx, 'campaign_leads', [['campaign_id', campaign_id]]),
        stats(ctx, 'campaign_leads', [['campaign_id', campaign_id], ['manually_removed', 1]]),
      ]);
      const ids = [...new Set(liveEvents(c).filter((ev) => ev.type === 'email.send' && ev.properties && ev.properties.email).map((ev) => Number(ev.properties.email)))];
      const emails = [];
      for (const id of ids.slice(0, 10)) {
        try { emails.push(await emailStats(ctx, await getEmail(ctx, id))); } catch (e) { emails.push({ email_id: id, unavailable: e.userMessage || e.message }); }
      }
      return {
        id: c.id, name: c.name, active: !!c.isPublished,
        contacts_entered: entered.total, still_in: entered.total - removed.total, taken_out: removed.total,
        emails,
        url: `https://${ctx.apps.marketing.host}/s/campaigns/view/${c.id}`,
      };
    },
  },
  {
    name: 'marketing_email_activity', app: 'marketing', title: 'Who was sent, opened and clicked an email',
    description: 'Per-contact email activity, times in the workspace time zone. For one email (email_id): each contact it went to, when it was sent, '
      + 'whether it failed, when they first and last opened it and how many opens, and each link they clicked and when. For one contact (email or contact_id): '
      + 'every marketing email they were sent, with the same details. Give both for one contact and one email. only narrows it to contacts who opened, '
      + 'did not open, or clicked. Newest sends first; use offset for the next page. Opens count only when the reader\'s app loads images, so some '
      + '"not opened" were read. A click within 2 minutes of the send is marked likely_scanner: usually a mail security scanner, not the person.',
    input: {
      properties: {
        email_id: { type: 'integer', description: 'Email id (from marketing_list_emails or marketing_get_campaign)' },
        email: str('The contact\'s email', 200),
        contact_id: { type: 'integer', description: 'Or the contact id (from marketing_find_contact)' },
        only: { type: 'string', enum: ['opened', 'not_opened', 'clicked'], description: 'Only contacts who opened, did not open, or clicked' },
        limit: limit(200),
        offset: int('How many sends to skip, for the next page', 0, 100000),
      },
    },
    async run({ email_id, email, contact_id, only, limit: n = 50, offset = 0 }, ctx) {
      if (!email_id && !email && !contact_id) throw fail('Give an email_id, a contact (email or contact_id), or both.');
      const tz = ctx.apps.marketing.timeZone;
      const c = email || contact_id ? await oneContact(ctx, { email, contact_id }) : null;
      const e = email_id ? await getEmail(ctx, email_id) : null;
      const scope = [...(e ? [['email_id', e.id]] : []), ...(c ? [['lead_id', c.id]] : [])];

      // Clicks on tracked links in these emails, oldest first.
      const hits = await stats(ctx, 'page_hits', [...scope, ...(e ? [] : [['email_id', 'isNotNull', '']])], 1000,
        { 'order[0][col]': 'date_hit', 'order[0][dir]': 'ASC' });
      const newest = { 'order[0][col]': 'date_sent', 'order[0][dir]': 'DESC' };
      let sends;
      if (only === 'clicked') {
        // Each clicked contact and email once, latest click first; one send looked up for each.
        const pairs = [...new Map(hits.rows.filter((h) => h.lead_id && h.email_id).reverse()
          .map((h) => [`${h.lead_id}:${h.email_id}`, [Number(h.lead_id), Number(h.email_id)]])).values()];
        const page = pairs.slice(offset, offset + n);
        const rows = [];
        for (let i = 0; i < page.length; i += 10) {
          const got = await Promise.all(page.slice(i, i + 10).map(([lead, mail]) => stats(ctx, 'email_stats', [['email_id', mail], ['lead_id', lead], ['is_failed', 0]], 1, newest)));
          rows.push(...got.map((g) => g.rows[0]).filter(Boolean));
        }
        sends = { total: pairs.length, rows };
      } else {
        const where = [...scope];
        if (only) where.push(['is_failed', 0], ['is_read', only === 'opened' ? 1 : 0]);
        sends = await stats(ctx, 'email_stats', where, n, { start: offset, ...newest });
      }

      const clicksOf = (r) => hits.rows
        .filter((h) => Number(h.lead_id) === Number(r.lead_id) && Number(h.email_id) === Number(r.email_id))
        .map((h) => {
          const gap = statMs(h.date_hit) - statMs(r.date_sent);
          return { at: statTime(h.date_hit, tz), url: h.url ? clip(String(h.url), 300) : undefined, ...(gap >= 0 && gap < SCANNER_MS ? { likely_scanner: true } : {}) };
        });
      const [people, emails] = await Promise.all([
        c ? {} : namesById(ctx, 'contacts', [...new Set(sends.rows.map((r) => Number(r.lead_id)).filter(Boolean))]),
        e ? {} : namesById(ctx, 'emails', [...new Set(sends.rows.map((r) => Number(r.email_id)).filter(Boolean))]),
      ]);
      const rows = sends.rows.map((r) => {
        const clicks = clicksOf(r);
        const opened = String(r.is_read) === '1';
        return {
          ...(c ? {} : { contact_id: Number(r.lead_id) || undefined, name: people[Number(r.lead_id)], contact_email: r.email_address || undefined }),
          ...(e ? {} : { email_id: Number(r.email_id) || undefined, email_name: emails[Number(r.email_id)] }),
          sent_at: statTime(r.date_sent, tz),
          ...(String(r.is_failed) === '1' ? { failed: true } : {}),
          opened,
          ...(opened ? { first_opened: statTime(r.date_read, tz), last_opened: statTime(r.last_opened, tz), opens: Number(r.open_count) || 1 } : {}),
          ...(clicks.length ? { clicks } : {}),
        };
      });
      const next = offset + (only === 'clicked' ? n : rows.length);
      return {
        ...(e ? { email_id: e.id, email_name: e.name, subject: e.subject } : {}),
        ...(c ? { contact_id: c.id, contact_email: c.fields?.all?.email || undefined, contact_url: `https://${ctx.apps.marketing.host}/s/contacts/view/${c.id}` } : {}),
        time_zone: tz, total: sends.total, offset, sends: rows,
        ...(sends.total > next ? { more: `${sends.total - next} more: call again with offset ${next}.` } : {}),
        ...(hits.total > hits.rows.length ? { clicks_note: `Only the first ${hits.rows.length} of ${hits.total} clicks were read.` } : {}),
      };
    },
  },
  {
    name: 'marketing_set_do_not_contact', app: 'marketing', write: true, title: 'Stop or allow marketing email to a contact',
    description: 'Mark a contact Do Not Contact for email, for example when they asked by phone or email to get no more marketing email; they then get none, from any campaign or segment email. '
      + 'Or take off a Do Not Contact someone added by hand. An unsubscribe, a bounce or the email check\'s block can\'t be taken off here.',
    input: {
      properties: {
        email: str('The contact\'s email', 200),
        contact_id: { type: 'integer', description: 'Or the contact id (from marketing_find_contact)' },
        do_not_contact: { type: 'boolean', description: 'true to stop email to them, false to allow it again' },
        reason: str('Why, in a few words (saved on the contact)', 300),
      },
      required: ['do_not_contact'],
    },
    async run({ email, contact_id, do_not_contact, reason }, ctx) {
      const c = await oneContact(ctx, { email, contact_id });
      const entries = (c.doNotContact || []).filter((d) => !d.channel || d.channel === 'email');
      const out = { contact_id: c.id, email: (c.fields && c.fields.all && c.fields.all.email) || undefined, url: `https://${ctx.apps.marketing.host}/s/contacts/view/${c.id}` };
      if (do_not_contact) {
        if (entries.length) return { ...out, already: `Already Do Not Contact (${dncText(c)}).` };
        const why = [String(reason || '').trim() || 'Asked for no marketing email', stamp(ctx)].join(' — ');
        await ctx.apps.marketing.call('POST', `/api/contacts/${c.id}/dnc/email/add`, { json: { reason: 3, comments: clip(why, 500) } });
        return { ...out, do_not_contact: true };
      }
      if (!entries.length) return { ...out, already: 'Not Do Not Contact: they can get email.' };
      const locked = entries.filter((d) => Number(d.reason) !== 3 || /^Email check:/.test(String(d.comments || '')));
      if (locked.length) throw fail(`Not changed: this is ${dncText({ doNotContact: locked })}. Only a Do Not Contact added by hand can be taken off here.`);
      await ctx.apps.marketing.call('POST', `/api/contacts/${c.id}/dnc/email/remove`, { json: {} });
      return { ...out, do_not_contact: false };
    },
  },
];
