// Booking (Cal.com), through the n8n workflow "Assistant · Bookings"
// (stack/n8n/assistant/), which reads Cal.com's database as the read-only
// role mcp_calcom and answers its webhook (with
// the shared X-Assistant-Secret). Members see their own bookings; Booking
// admins see everyone's. Nothing is booked or cancelled from chat; a booking on
// a page shared by several people can be handed to someone else on that page
// (Booking's change-owner API, BOOKING_OWNER_API_SECRET).

import { fail, str, limit, isEmail, via } from './util.mjs';

const day = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

async function ask(ctx, body) {
  const r = await ctx.apps.booking.hook('POST', '/webhook/assistant-bookings', { json: body });
  const rows = Array.isArray(r.body) ? r.body : r.body ? [r.body] : [];
  return rows.filter((x) => x && Object.keys(x).length);
}

export async function bookingsFor(ctx, { attendee, from, to, n = 20 }) {
  const now = new Date();
  const start = from || new Date(now.getTime() - 30 * 86400_000).toISOString().slice(0, 10);
  const end = to || new Date(now.getTime() + 60 * 86400_000).toISOString().slice(0, 10);
  const rows = await ask(ctx, {
    op: 'bookings', from: start, to: end, limit: n,
    attendee: attendee || '',
    host_email: ctx.can.admin('booking') ? '' : ctx.user.email,
  });
  return rows.map((b) => ({
    uid: b.uid, title: b.title, start: b.startTime, end: b.endTime, status: b.status,
    shared_page: b.scheduling_type ? true : undefined,
    event_type: b.event_type || undefined, host: b.host || undefined,
    attendees: b.attendees || [], location: b.location || undefined,
  }));
}

export default [
  {
    name: 'booking_list', app: 'booking', title: 'List bookings',
    description: 'Meetings booked through the booking pages: past 30 days and next 60 by default. Filter by a guest\'s email or a date range. Members see their own; Booking admins see everyone\'s. shared_page: booked on a page shared by several people, so booking_set_owner can hand it to someone else on that page.',
    input: {
      properties: {
        attendee_email: str('Only bookings with this guest', 200),
        from: str('From date, YYYY-MM-DD', 10),
        to: str('Up to date (not included), YYYY-MM-DD', 10),
        limit: limit(50),
      },
    },
    async run({ attendee_email, from, to, limit: n = 20 }, ctx) {
      if ((from && !day(from)) || (to && !day(to))) throw fail('Give dates as YYYY-MM-DD.');
      if (attendee_email && !isEmail(attendee_email)) throw fail('That email address doesn\'t look right.');
      return { bookings: await bookingsFor(ctx, { attendee: attendee_email, from, to, n }) };
    },
  },
  {
    name: 'booking_event_types', app: 'booking', title: 'Booking pages and links',
    description: 'The kinds of meeting people can book with you (or, for Booking admins, with anyone), with the link to send someone so they can book one.',
    input: { properties: {} },
    async run(_a, ctx) {
      const rows = await ask(ctx, { op: 'event_types', host_email: ctx.can.admin('booking') ? '' : ctx.user.email });
      return {
        event_types: rows.map((e) => ({
          title: e.title, minutes: e.length,
          owner: e.username,
          link: `https://${ctx.apps.booking.host}/${e.username}/${e.slug}`,
        })),
      };
    },
  },
  {
    name: 'booking_shared_pages', app: 'booking', title: 'Shared booking pages',
    description: 'Booking pages shared by several people that you\'re on (Booking admins: all of them): who owns each, who\'s on it, whether a time shows when anyone or everyone is free, and its link. A booking on one goes to someone free then, taking turns.',
    input: { properties: {} },
    async run(_a, ctx) {
      const rows = await ask(ctx, { op: 'shared_pages', host_email: ctx.can.admin('booking') ? '' : ctx.user.email });
      return {
        pages: rows.map((p) => ({
          title: p.title, minutes: p.length, owner: p.owner_name || p.owner_username,
          shows_times_when: String(p.scheduling_type).toLowerCase() === 'collective' ? 'everyone is free' : 'anyone is free',
          people: (p.people || []).map((x) => x.name || x.email),
          link: `https://${ctx.apps.booking.host}/${p.owner_username}/${p.slug}`,
        })),
      };
    },
  },
  {
    name: 'booking_set_owner', app: 'booking', write: true, title: 'Hand a booking to someone else',
    description: 'Gives a booking on a shared page to another person on that page: they get their own meeting and calendar event, the old ones go, and the guest\'s join, reschedule and cancel links keep working (the guest isn\'t emailed). For people on the page and Booking admins. Use booking_list for the booking\'s uid, and say who holds it now and who will get it before asking.',
    input: {
      properties: {
        booking_uid: str('The booking\'s uid (from booking_list)', 64),
        new_owner_email: str('Work email of the person to give it to', 200),
        reason: str('A short note for the new owner (optional)', 300),
      },
      required: ['booking_uid', 'new_owner_email'],
    },
    async run({ booking_uid, new_owner_email, reason }, ctx) {
      if (!ctx.apps.booking.owner) throw fail('Handing bookings on isn\'t set up in this workspace (BOOKING_OWNER_API_SECRET).');
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(booking_uid || '')) throw fail('That doesn\'t look like a booking uid: use the uid from booking_list.');
      if (!isEmail(new_owner_email)) throw fail('That email address doesn\'t look right.');
      const to = new_owner_email.toLowerCase();
      const page = (await ask(ctx, { op: 'booking_page', uid: booking_uid }))[0];
      if (!page) throw fail('No booking with that uid.');
      if (page.team_id || !page.scheduling_type) throw fail('That booking isn\'t on a page shared by several people, so it can\'t be handed on.');
      const people = page.people || [];
      const me = String(ctx.user.email || '').toLowerCase();
      if (!ctx.can.admin('booking') && !people.some((x) => x.email === me)) throw fail('Only people on this booking\'s page, or Booking admins, can hand it on.');
      const them = people.find((x) => x.email === to);
      if (!them) throw fail(`${new_owner_email} isn't on this booking's page. People on it: ${people.map((x) => x.email).join(', ')}.`);
      if (to === page.owner_email) throw fail(`${them.name || to} already holds this booking.`);
      const r = await ctx.apps.booking.owner('POST', '/api/bookings/change-owner', {
        json: { bookingUid: booking_uid, newOwnerEmail: to, reason: [`${via(ctx)}, for ${me}`, reason].filter(Boolean).join(': ') },
        ok: 'any',
      });
      if (r.status !== 200) {
        const why = (r.body && r.body.message) || `error ${r.status}`;
        const plain = {
          change_owner_needs_app: `${them.name || to} hasn't connected the meeting app this booking uses (${page.location || 'its location'}).`,
          change_owner_past: 'This booking is over.',
          change_owner_not_accepted: 'Only accepted bookings can change hands.',
        };
        throw fail(plain[why] || `Booking refused: ${why}`);
      }
      return { handed_on: true, booking: page.title, from: page.owner_name || page.owner_email, to: them.name || to, guests_emailed: false };
    },
  },
];
