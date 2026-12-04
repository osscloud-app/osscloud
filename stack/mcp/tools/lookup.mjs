// One question across the apps: "who is this, and what is on file about them?"
// Asks only the apps this person may use (and that are set up), in
// parallel, and says which ones couldn't answer.

import { fail, str, isEmail } from './util.mjs';
import { findPeople } from './crm.mjs';
import { searchContacts, searchConversations } from './helpdesk.mjs';
import { findClients } from './invoice.mjs';
import { findContacts } from './marketing.mjs';
import { bookingsFor } from './booking.mjs';
import { documents } from './sign.mjs';

export default [
  {
    name: 'lookup_contact', app: '*', title: 'Look someone up everywhere',
    description: 'Everything on a customer or contact across the apps you can use: CRM record, help desk tickets, bookings, invoices, signing requests and marketing. Best with an email address.',
    input: { properties: { query: str('Email address (best) or name', 150) }, required: ['query'] },
    async run({ query }, ctx) {
      const q = query.trim();
      if (q.length < 3) throw fail('Give an email address or at least three characters of a name.');
      const email = isEmail(q) ? q.toLowerCase() : null;
      const jobs = {
        crm: () => findPeople(ctx, q, 5),
        helpdesk: async () => ({ customers: await searchContacts(ctx, q, 5), tickets: await searchConversations(ctx, q, 10) }),
        invoice: () => findClients(ctx, q, 5),
        marketing: () => findContacts(ctx, q, 5),
        booking: () => (email ? bookingsFor(ctx, { attendee: email, n: 10 }) : null),
        sign: async () => (email ? (await documents(ctx, 50)).filter((d) => d.recipients.some((r) => String(r.email).toLowerCase() === email)).slice(0, 10) : null),
      };
      const out = {};
      const missing = [];
      await Promise.all(Object.entries(jobs).map(async ([app, job]) => {
        if (!ctx.apps[app] || !ctx.can.member(app)) return;
        try {
          const r = await job();
          if (r !== null) out[app] = r;
        } catch (e) {
          missing.push(`${app}: ${e.userMessage || 'didn\'t answer'}`);
        }
      }));
      return { query: q, ...out, ...(missing.length ? { could_not_check: missing } : {}) };
    },
  },
];
