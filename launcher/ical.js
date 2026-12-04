// iCal (RFC 5545) events that overlap a time range: one-off and repeating
// events (DAILY, WEEKLY, MONTHLY, YEARLY with INTERVAL, COUNT, UNTIL, BYDAY,
// BYMONTHDAY, BYMONTH), minus EXDATEs, with moved and cancelled occurrences.
//   icalEvents(text, fromMs, toMs) -> [{uid, title, start, end, allDay, where, join}]
// start and end are ms since 1970. Times with a TZID are read in that zone
// (Windows zone names included), floating times and dates in the browser's.
// Events the calendar's owner declined are left out; the owner is the
// address in X-WR-CALNAME, as Google names a person's calendar.
'use strict';

const ICAL_WINDOWS_TZ = {
  'Pacific Standard Time': 'America/Los_Angeles', 'Mountain Standard Time': 'America/Denver',
  'Central Standard Time': 'America/Chicago', 'Eastern Standard Time': 'America/New_York',
  'Atlantic Standard Time': 'America/Halifax', 'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest', 'E. Europe Standard Time': 'Europe/Bucharest',
  'India Standard Time': 'Asia/Kolkata', 'China Standard Time': 'Asia/Shanghai',
  'Tokyo Standard Time': 'Asia/Tokyo', 'AUS Eastern Standard Time': 'Australia/Sydney',
  UTC: 'UTC', 'Coordinated Universal Time': 'UTC',
};
const ICAL_DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const ICAL_DAY = 86_400_000;
const ICAL_JOIN = /https:\/\/(?:[\w-]+\.)*(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si)\/[^\s<>"'\\]*/i;

function icalEvents(text, fromMs, toMs) {
  const { events: items, owner } = icalParse(String(text || ''));
  const overrides = new Map();
  for (const ev of items) {
    if (ev.rid && ev.uid) {
      const t = icalInstant(ev.rid);
      if (t != null) overrides.set(`${ev.uid} ${t}`, ev);
    }
  }
  const out = [];
  const add = (ev, s, e) => {
    if (s < toMs && e > fromMs) {
      out.push({ uid: ev.uid || '', title: ev.title || 'Busy', start: s, end: e, allDay: ev.start.date, ...icalPlace(ev) });
    }
  };
  for (const ev of items) {
    if (!ev.start || ev.status === 'CANCELLED' || (owner && ev.declined.includes(owner))) continue;
    const s0 = icalInstant(ev.start);
    if (s0 == null) continue;
    const len = icalLength(ev, s0);
    if (ev.rid || !ev.rrule) { add(ev, s0, s0 + len); continue; }
    const ex = new Set(ev.exdates.map(icalInstant));
    for (const s of icalExpand(ev, fromMs - len - ICAL_DAY, toMs + ICAL_DAY)) {
      if (ex.has(s) || overrides.has(`${ev.uid} ${s}`)) continue;
      add(ev, s, s + len);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function icalParse(text) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const events = [];
  let ev = null;
  let owner = '';
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { ev = { exdates: [], declined: [] }; continue; }
    if (line === 'END:VEVENT') { if (ev) events.push(ev); ev = null; continue; }
    if (!ev) {
      const cal = /^X-WR-CALNAME:\s*([^\s@]+@[^\s@]+)\s*$/i.exec(line);
      if (cal) owner = cal[1].toLowerCase();
      continue;
    }
    const m = /^([A-Za-z0-9-]+)((?:;[^:]*)?):(.*)$/.exec(line);
    if (!m) continue;
    const params = {};
    for (const p of m[2].split(';').slice(1)) {
      const i = p.indexOf('=');
      if (i > 0) params[p.slice(0, i).toUpperCase()] = p.slice(i + 1).replace(/^"|"$/g, '');
    }
    const v = m[3];
    switch (m[1].toUpperCase()) {
      case 'UID': ev.uid = v; break;
      case 'SUMMARY': ev.title = icalText(v).slice(0, 120); break;
      case 'DTSTART': ev.start = icalDate(v, params); break;
      case 'DTEND': ev.end = icalDate(v, params); break;
      case 'DURATION': ev.duration = v; break;
      case 'RRULE': ev.rrule = v; break;
      case 'EXDATE': for (const x of v.split(',')) { const d = icalDate(x, params); if (d) ev.exdates.push(d); } break;
      case 'RECURRENCE-ID': ev.rid = icalDate(v, params); break;
      case 'STATUS': ev.status = v.toUpperCase(); break;
      case 'LOCATION': ev.location = icalText(v); break;
      case 'URL': ev.url = v; break;
      case 'DESCRIPTION': ev.description = icalText(v); break;
      case 'X-GOOGLE-CONFERENCE': ev.conference = v; break;
      case 'ATTENDEE':
        if ((params.PARTSTAT || '').toUpperCase() === 'DECLINED') ev.declined.push(v.replace(/^mailto:/i, '').trim().toLowerCase());
        break;
      default: break;
    }
  }
  return { events, owner };
}

function icalText(v) {
  return v.replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c)).trim();
}

function icalDate(v, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
  if (!m) return null;
  const date = !m[4] || params.VALUE === 'DATE';
  return {
    y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
    h: date ? 0 : Number(m[4]), mi: date ? 0 : Number(m[5]), s: date ? 0 : Number(m[6]),
    utc: Boolean(m[7]), date, tz: params.TZID || '',
  };
}

// Minutes the zone is ahead of UTC at instant t.
function icalZoneOffset(tz, t) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(t));
  const g = (k) => Number(p.find((x) => x.type === k).value);
  return (Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - t) / 60_000;
}

function icalInstant(w) {
  if (!w) return null;
  if (w.utc) return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  const tz = w.date ? '' : (ICAL_WINDOWS_TZ[w.tz] || w.tz);
  if (tz) {
    try {
      const guess = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
      const t = guess - icalZoneOffset(tz, guess) * 60_000;
      return guess - icalZoneOffset(tz, t) * 60_000;
    } catch { /* unknown zone: read as local time */ }
  }
  return new Date(w.y, w.mo - 1, w.d, w.h, w.mi, w.s).getTime();
}

function icalLength(ev, s0) {
  const e = icalInstant(ev.end);
  if (e != null && e > s0) return e - s0;
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(ev.duration || '');
  if (m && m[0] !== 'P') return (((Number(m[1] || 0) * 7 + Number(m[2] || 0)) * 24 + Number(m[3] || 0)) * 60 + Number(m[4] || 0)) * 60_000 + Number(m[5] || 0) * 1000;
  return ev.start.date ? ICAL_DAY : 0;
}

function icalPlace(ev) {
  const join = [ev.conference, ev.location, ev.url, ev.description].map((x) => ICAL_JOIN.exec(x || '')?.[0]).find(Boolean) || null;
  const loc = (ev.location || '').split('\n')[0].trim();
  const named = join && (/zoom\.us/i.test(join) ? 'Zoom' : /meet\.google/i.test(join) ? 'Google Meet' : /teams\./i.test(join) ? 'Teams' : 'Video call');
  return { where: (loc && !/^https?:\/\//i.test(loc) ? loc.slice(0, 60) : named) || null, join };
}

// Start times (ms) of a repeating event's occurrences up to toMs; those
// before fromMs are counted (for COUNT) but not returned.
function icalExpand(ev, fromMs, toMs) {
  const r = Object.fromEntries(ev.rrule.split(';').map((p) => p.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k.toUpperCase(), v.toUpperCase()]));
  const freq = r.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return [];
  const s = ev.start;
  const interval = Math.max(1, Number(r.INTERVAL) || 1);
  const count = Number(r.COUNT) || 0;
  const untilW = r.UNTIL ? icalDate(r.UNTIL, {}) : null;
  const until = untilW ? (untilW.date ? icalInstant({ ...s, y: untilW.y, mo: untilW.mo, d: untilW.d }) : icalInstant(untilW)) : null;
  const byday = (r.BYDAY || '').split(',').map((x) => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(x)).filter(Boolean)
    .map((x) => ({ n: x[1] ? Number(x[1]) : 0, wd: ICAL_DOW[x[2]] }));
  const bymd = (r.BYMONTHDAY || '').split(',').map(Number).filter((x) => x && Math.abs(x) <= 31);
  const bymonth = (r.BYMONTH || '').split(',').map(Number).filter((x) => x >= 1 && x <= 12);
  const wkst = ICAL_DOW[r.WKST] ?? 1;

  const dayNo = (y, mo, d) => Date.UTC(y, mo - 1, d) / ICAL_DAY;
  const civil = (dn) => { const x = new Date(dn * ICAL_DAY); return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate() }; };
  const weekday = (dn) => (((dn + 4) % 7) + 7) % 7;
  const monthLen = (y, mo) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const inMonth = (y, mo) => {
    const len = monthLen(y, mo);
    const first = dayNo(y, mo, 1);
    const days = [];
    if (byday.length) {
      for (const b of byday) {
        const all = [];
        for (let d = 0; d < len; d++) if (weekday(first + d) === b.wd) all.push(first + d);
        if (!b.n) days.push(...all);
        else { const x = b.n > 0 ? all[b.n - 1] : all[all.length + b.n]; if (x != null) days.push(x); }
      }
      if (bymd.length) return days.filter((dn) => bymd.some((m) => (m > 0 ? m : len + m + 1) === civil(dn).d));
    } else if (bymd.length) {
      for (const m of bymd) { const d = m > 0 ? m : len + m + 1; if (d >= 1 && d <= len) days.push(first + d - 1); }
    } else if (s.d <= len) days.push(first + s.d - 1);
    return days;
  };

  const startDn = dayNo(s.y, s.mo, s.d);
  const fromDn = Math.floor(fromMs / ICAL_DAY) - 2;
  const toDn = Math.ceil(toMs / ICAL_DAY) + 2;
  const out = [];
  let n = 0;
  const emit = (dn) => {
    if (dn < startDn) return true;
    if (bymonth.length && freq !== 'YEARLY' && !bymonth.includes(civil(dn).mo)) return true;
    if (count && n >= count) return false;
    if (dn > toDn) return false;
    if (until != null && dn > Math.ceil(until / ICAL_DAY) + 1) return false;
    if (dn < fromDn && until == null) { n += 1; return true; }
    const t = icalInstant({ ...s, ...civil(dn) });
    if (until != null && t > until) return false;
    n += 1;
    if (t >= fromMs && t < toMs) out.push(t);
    return true;
  };
  const ws0 = startDn - ((weekday(startDn) - wkst + 7) % 7);
  for (let i = 0; i < 20_000; i++) {
    let days;
    if (freq === 'DAILY') days = [startDn + i * interval];
    else if (freq === 'WEEKLY') {
      const ws = ws0 + i * 7 * interval;
      days = byday.length ? byday.map((b) => ws + ((b.wd - wkst + 7) % 7)) : [ws + (startDn - ws0)];
    } else if (freq === 'MONTHLY') {
      const k = s.y * 12 + (s.mo - 1) + i * interval;
      days = inMonth(Math.floor(k / 12), (k % 12) + 1);
    } else {
      const y = s.y + i * interval;
      days = (bymonth.length ? bymonth : [s.mo]).flatMap((mo) => (byday.length || bymd.length ? inMonth(y, mo) : (s.d <= monthLen(y, mo) ? [dayNo(y, mo, s.d)] : [])));
    }
    days = [...new Set(days)].sort((a, b) => a - b);
    let go = true;
    for (const dn of days) if (!(go = emit(dn))) break;
    if (!go) break;
    if (days.length && days[0] > toDn) break;
    if (!days.length && freq === 'DAILY') break;
  }
  return out;
}
