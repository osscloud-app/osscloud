// The sales team as Deal rooms sees it: each seller's own defaults (contact
// details, booking page, welcome note, working hours, chat settings), and who
// is working right now, from those hours in each seller's time zone.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ContentError } from './blocks.mjs';
import { hoursText } from './booking.mjs';
import { writeJson } from './files.mjs';
import { DEFAULT_SUBJECT, DEFAULT_BODY } from './proposal.mjs';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const zoneOk = (z) => { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; } };
const text = (v, max) => String(v || '').replace(/\r/g, '').trim().slice(0, max);

export const DEFAULTS = {
  name: '', role: '', phone: '', booking_url: '', welcome: '',
  time_zone: '', days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '09:00', end: '17:00',
  chat_on: true, chat_invitees: [], onboarding: true, intro_video: null, hours_source: 'own', sign_template: '', support_tab: true,
  proposal_subject: DEFAULT_SUBJECT, proposal_body: DEFAULT_BODY,
};

// A seller's defaults, checked: only known fields with values that fit.
export function cleanDefaults(d = {}, fallbackZone = 'UTC') {
  const out = { ...DEFAULTS };
  out.name = text(d.name, 80);
  out.role = text(d.role, 80);
  out.phone = text(d.phone, 40);
  out.welcome = text(d.welcome, 600);
  if (d.booking_url) {
    let u;
    try { u = new URL(String(d.booking_url)); } catch { throw new ContentError('The booking page must be a web address (https://…).'); }
    if (u.protocol !== 'https:') throw new ContentError('The booking page must start with https://');
    out.booking_url = u.href;
  }
  out.time_zone = d.time_zone && zoneOk(d.time_zone) ? String(d.time_zone) : (zoneOk(fallbackZone) ? fallbackZone : 'UTC');
  if (Array.isArray(d.days)) out.days = DAYS.filter((x) => d.days.includes(x));
  if (TIME.test(d.start || '')) out.start = d.start;
  if (TIME.test(d.end || '')) out.end = d.end;
  if (out.end <= out.start) throw new ContentError('Working hours must end after they start.');
  out.chat_on = d.chat_on !== false;
  out.onboarding = d.onboarding !== false;
  out.support_tab = d.support_tab !== false;
  out.hours_source = d.hours_source === 'booking' ? 'booking' : 'own';
  out.proposal_subject = text(d.proposal_subject, 200).replace(/\n+/g, ' ') || DEFAULT_SUBJECT;
  out.proposal_body = text(d.proposal_body, 4000) || DEFAULT_BODY;
  out.sign_template = String(d.sign_template || '').replace(/\D/g, '').slice(0, 12);
  out.chat_invitees = (Array.isArray(d.chat_invitees) ? d.chat_invitees : String(d.chat_invitees || '').split(/[\s,;]+/))
    .map((x) => String(x).trim().toLowerCase()).filter((x) => EMAIL.test(x)).slice(0, 20);
  return out;
}

// Whether `now` is inside the seller's working hours, in their time zone:
// a date's own ranges first, then the weekly ranges, then days, start and end.
export function isWorking(seller, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: seller.time_zone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now).map((p) => [p.type, p.value]));
  const day = String(parts.weekday || '').slice(0, 3).toLowerCase();
  const hm = `${String(parts.hour).replace('24', '00')}:${parts.minute}`;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const inside = (r) => r.start < r.end && hm >= r.start && hm < r.end;
  if (seller.dates && seller.dates[date]) return seller.dates[date].some(inside);
  if (Array.isArray(seller.ranges)) return seller.ranges.some((r) => r.day === day && inside(r));
  return (seller.days || []).includes(day) && hm >= seller.start && hm < seller.end;
}

// The sellers in a Sales setup record (topics.team.sellers), by email, with
// their hours as { time_zone, days, start, end }. Hours from "booking" are
// read as Monday to Friday, 9 to 5.
export function setupHours(rec) {
  const out = new Map();
  const list = rec && rec.topics && rec.topics.team && Array.isArray(rec.topics.team.sellers) ? rec.topics.team.sellers : [];
  for (const x of list) {
    const email = String((x && x.email) || '').toLowerCase();
    if (!EMAIL.test(email) || !zoneOk(x.time_zone)) continue;
    const h = x.hours && typeof x.hours === 'object' ? x.hours : { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '09:00', end: '17:00' };
    const days = Array.isArray(h.days) ? DAYS.filter((d) => h.days.includes(d)) : [];
    if (!TIME.test(h.start || '') || !TIME.test(h.end || '') || h.end <= h.start) continue;
    out.set(email, { name: String(x.name || '').slice(0, 80), time_zone: x.time_zone, days, start: h.start, end: h.end, booking: x.hours === 'booking' });
  }
  return out;
}

export function makeTeam({ dir, timeZone = 'UTC', now = () => new Date(), setupFile = '', booking = null }) {
  const folder = path.join(dir, 'sellers');
  fs.mkdirSync(folder, { recursive: true });
  const file = (email) => path.join(folder, crypto.createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, 24) + '.json');
  let turn = 0;
  let setup = { at: -1, sellers: new Map() };
  // The Sales setup's sellers, read again when the file changes.
  const fromSetup = () => {
    if (!setupFile) return setup.sellers;
    let at = 0;
    try { at = fs.statSync(setupFile).mtimeMs; } catch { at = 0; }
    if (at !== setup.at) {
      let rec = null;
      try { rec = at ? JSON.parse(fs.readFileSync(setupFile, 'utf8')) : null; } catch { rec = null; }
      setup = { at, sellers: setupHours(rec) };
    }
    return setup.sellers;
  };
  // A seller's hours: from Booking when the Sales setup or their own
  // defaults say so and Booking has a schedule for them; else from the Sales
  // setup when it lists them; else their own.
  const withSetup = (s) => {
    const h = fromSetup().get(s.email);
    const wantsBooking = h ? h.booking : s.hours_source === 'booking';
    const b = wantsBooking && booking ? booking.get(s.email) : null;
    const name = s.name || (h && h.name) || '';
    if (b) {
      const days = [...new Set(b.ranges.map((r) => r.day))];
      const starts = b.ranges.map((r) => r.start).sort();
      const ends = b.ranges.map((r) => r.end).sort();
      return { ...s, name, time_zone: b.time_zone, ranges: b.ranges, dates: b.dates, days, start: starts[0] || s.start, end: ends[ends.length - 1] || s.end, hours_text: hoursText(b.ranges), hours_from: h ? 'setup-booking' : 'booking' };
    }
    const missing = wantsBooking ? { booking_missing: true } : {};
    if (!h) return { ...s, ...missing, hours_from: 'rooms' };
    return { ...s, ...missing, name, time_zone: h.time_zone, days: h.days, start: h.start, end: h.end, hours_from: 'setup' };
  };

  const teamsFile = path.join(dir, 'teams.json');
  // Other ways to pay, as the Payment tab shows them: plain text.
  const payText = (t) => String(t || '').replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 1500);
  const cleanList = (v) => [...new Set((Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter((x) => EMAIL.test(x)))].slice(0, 30);

  const api = {
    // The workspace's onboarding and support teams: { onboarding, support },
    // each a list of emails.
    teams() {
      try { const t = JSON.parse(fs.readFileSync(teamsFile, 'utf8')); return { onboarding: cleanList(t.onboarding), support: cleanList(t.support), pay_other: payText(t.pay_other) }; } catch { return { onboarding: [], support: [], pay_other: '' }; }
    },
    setTeams(d, by) {
      const cur = api.teams();
      const out = { onboarding: d.onboarding !== undefined ? cleanList(d.onboarding) : cur.onboarding, support: d.support !== undefined ? cleanList(d.support) : cur.support, pay_other: d.pay_other !== undefined ? payText(d.pay_other) : cur.pay_other };
      writeJson(teamsFile, { ...out, updated_at: now().toISOString(), updated_by: by });
      return out;
    },
    get(email) {
      const f = file(email);
      const blank = { email: String(email).toLowerCase(), ...DEFAULTS, time_zone: timeZone, saved: false };
      if (!fs.existsSync(f)) return withSetup(blank);
      // A file that can't be read counts as no defaults, so rooms keep working.
      try { return withSetup({ ...DEFAULTS, ...JSON.parse(fs.readFileSync(f, 'utf8')), saved: true }); } catch { return withSetup(blank); }
    },
    save(email, d, by) {
      const prev = api.get(email);
      const rec = { email: String(email).toLowerCase(), ...cleanDefaults(d, timeZone), intro_video: prev.intro_video || null, updated_at: now().toISOString(), updated_by: by };
      writeJson(file(email), rec);
      return api.get(email);
    },
    // The seller's intro video: its file, and { name, size, at } or null.
    videoPath(email) { return file(email).replace(/\.json$/, '.mp4'); },
    setVideo(email, meta) {
      const f = file(email);
      let rec = { email: String(email).toLowerCase(), ...DEFAULTS, time_zone: timeZone };
      try { if (fs.existsSync(f)) rec = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* damaged: defaults */ }
      if (!meta) fs.rmSync(api.videoPath(email), { force: true });
      writeJson(file(email), { ...rec, intro_video: meta, updated_at: now().toISOString() });
      return api.get(email);
    },
    all() {
      const saved = fs.readdirSync(folder).filter((x) => x.endsWith('.json')).map((x) => {
        try { return withSetup({ ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(folder, x), 'utf8')), saved: true }); } catch { return null; }
      }).filter(Boolean);
      const known = new Set(saved.map((x) => x.email));
      const more = [...fromSetup().keys()].filter((e) => !known.has(e)).map((e) => api.get(e));
      return [...saved, ...more];
    },
    // Who should act for a room now: its owner when working, otherwise the
    // next working person in turn (from `pool`, or every seller), otherwise
    // the owner anyway.
    onNow(owner, at = now(), pool = null) {
      const o = api.get(owner);
      if (isWorking(o, at)) return { ...o, reason: 'owner' };
      const people = pool ? pool.map((e) => api.get(e)) : api.all();
      const on = people.filter((s) => s.email !== o.email && isWorking(s, at)).sort((a, b) => a.email.localeCompare(b.email));
      if (on.length) return { ...on[turn++ % on.length], reason: 'on now' };
      return { ...o, reason: 'nobody on' };
    },
    // The page settings a new room takes from its owner's defaults.
    pageProps(email) {
      const s = api.get(email);
      const out = {};
      if (s.name) out.contact_name = s.name;
      if (s.role) out.contact_role = s.role;
      out.contact_email = s.email;
      if (s.booking_url) out.booking_url = s.booking_url;
      return { root: out, welcome: s.welcome };
    },
  };
  return api;
}
