// Sellers' working hours from Booking (Cal.com): each person's default
// schedule (weekly ranges and date overrides) in the schedule's time zone,
// read through a read-only database role and kept in memory between reads.

const NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export const HOURS_SQL = `select lower(u.email) as email, coalesce(s."timeZone", u."timeZone") as tz,
  a.days::text as days, to_char(a."startTime", 'HH24:MI') as start, to_char(a."endTime", 'HH24:MI') as "end", a.date::text as date
from users u
join "Schedule" s on s.id = coalesce(u."defaultScheduleId", (select min(x.id) from "Schedule" x where x."userId" = u.id))
join "Availability" a on a."scheduleId" = s.id`;

// Rows from HOURS_SQL as a Map of email -> { time_zone, ranges: [{ day,
// start, end }], dates: { 'YYYY-MM-DD': [{ start, end }] } }.
export function hoursFrom(rows) {
  const out = new Map();
  for (const r of rows) {
    if (!r.email || !r.tz || !r.start || !r.end) continue;
    const h = out.get(r.email) || { time_zone: r.tz, ranges: [], dates: {} };
    const end = r.end === '00:00' && r.start !== '00:00' ? '24:00' : r.end;
    if (r.date) (h.dates[r.date] = h.dates[r.date] || []).push({ start: r.start, end });
    else for (const d of String(r.days || '').replace(/[{}]/g, '').split(',').filter(Boolean)) h.ranges.push({ day: NAMES[Number(d)], start: r.start, end });
    out.set(r.email, h);
  }
  for (const h of out.values()) h.ranges.sort((a, b) => NAMES.indexOf(a.day) - NAMES.indexOf(b.day) || a.start.localeCompare(b.start));
  return out;
}

// "Mon–Fri 09:00–17:00", or each day's ranges when they differ.
export function hoursText(ranges) {
  const byDay = NAMES.map((d) => ranges.filter((r) => r.day === d).map((r) => `${r.start}–${r.end}`).join(' and ')).map((t, i) => [NAMES[i], t]).filter(([, t]) => t);
  if (!byDay.length) return 'no hours set';
  const cap = (d) => d[0].toUpperCase() + d.slice(1);
  const same = byDay.every(([, t]) => t === byDay[0][1]);
  const run = byDay.length > 1 && byDay.every(([d], i) => i === 0 || NAMES.indexOf(d) === NAMES.indexOf(byDay[i - 1][0]) + 1);
  if (same && run) return `${cap(byDay[0][0])}–${cap(byDay[byDay.length - 1][0])} ${byDay[0][1]}`;
  return byDay.map(([d, t]) => `${cap(d)} ${t}`).join(', ');
}

export function makeBookingHours({ pg, log = () => {}, everyMs = 10 * 60_000 }) {
  if (!pg) return null;
  let hours = new Map();
  let at = 0;
  const api = {
    get(email) { return hours.get(String(email || '').toLowerCase()) || null; },
    async refresh() {
      try {
        hours = hoursFrom(await pg.query(HOURS_SQL));
        at = Date.now();
      } catch (e) { log(`Booking hours: ${e.message}`); }
      return hours.size;
    },
    readAt() { return at; },
    start() {
      api.refresh();
      const t = setInterval(() => api.refresh(), everyMs);
      if (t.unref) t.unref();
    },
  };
  return api;
}
