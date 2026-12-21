// Status page (Kener 4), its v4 API with an API key (KENER_API_KEY, made in
// Kener: Manage -> API keys). Anyone with the status page can read; only its
// admins may open or update an incident, which shows on the PUBLIC status
// page. The text carries no "via <AI app>" mark (the audit log has it).

import { fail, str, limit } from './util.mjs';

const STATES = ['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED'];
const now = () => Math.floor(Date.now() / 1000);
const incident = (i, ctx) => ({
  id: i.id, title: i.title, state: i.state,
  started: i.start_date_time ? new Date(i.start_date_time * 1000).toISOString() : undefined,
  ended: i.end_date_time ? new Date(i.end_date_time * 1000).toISOString() : undefined,
  monitors: (i.monitors || []).map((m) => m.monitor_tag || m.tag || m),
  url: i.url || `https://${ctx.apps.status.host}/incidents/${i.id}`,
});

export default [
  {
    name: 'status_current', app: 'status', title: 'What\'s up and what\'s down',
    description: 'Each monitor on the status page with its latest state (UP, DEGRADED, DOWN), and any open incidents.',
    input: { properties: {} },
    async run(_a, ctx) {
      const { body } = await ctx.apps.status.call('GET', '/api/v4/monitors', { query: { status: 'ACTIVE' } });
      const mons = (body.monitors || []).slice(0, 40);
      const t = now();
      const states = await Promise.all(mons.map(async (m) => {
        const r = await ctx.apps.status.call('GET', `/api/v4/monitors/${encodeURIComponent(m.tag)}/data`, { query: { start_ts: t - 30 * 60, end_ts: t } }).catch(() => null);
        const pts = (r && r.body && r.body.data) || [];
        const last = pts.reduce((a, b) => (!a || b.timestamp > a.timestamp ? b : a), null);
        return { tag: m.tag, name: m.name, state: last ? last.status : 'NO DATA', checked: last ? new Date(last.timestamp * 1000).toISOString() : undefined, hidden: m.is_hidden === true || m.is_hidden === 'YES' || undefined };
      }));
      const inc = await ctx.apps.status.call('GET', '/api/v4/incidents', { query: { start_ts: t - 30 * 86400, end_ts: t } });
      return {
        monitors: states,
        open_incidents: ((inc.body && inc.body.incidents) || []).filter((i) => i.state !== 'RESOLVED').map((i) => incident(i, ctx)),
      };
    },
  },
  {
    name: 'status_incidents', app: 'status', title: 'Recent incidents',
    description: 'Incidents on the status page in the last few days.',
    input: { properties: { days: { type: 'integer', minimum: 1, maximum: 90, description: 'How far back (default 7)' }, limit: limit(50) } },
    async run({ days = 7, limit: n = 20 }, ctx) {
      const t = now();
      const { body } = await ctx.apps.status.call('GET', '/api/v4/incidents', { query: { start_ts: t - days * 86400, end_ts: t } });
      return { incidents: (body.incidents || []).slice(0, n).map((i) => incident(i, ctx)) };
    },
  },
  {
    name: 'status_create_incident', app: 'status', write: true, admin: true, public: true, title: 'Open an incident',
    description: 'Open an incident on the PUBLIC status page, with its first update. Status page admins only.',
    input: {
      properties: {
        title: str('Title customers see', 150),
        update: str('First update customers see', 3000),
        state: { type: 'string', enum: STATES, description: 'Default INVESTIGATING' },
        monitors: {
          type: 'array', maxItems: 20, description: 'Affected monitors',
          items: { type: 'object', additionalProperties: false, properties: { tag: str('Monitor tag (from status_current)', 100), impact: { type: 'string', enum: ['DOWN', 'DEGRADED', 'MAINTENANCE'] } }, required: ['tag'] },
        },
      },
      required: ['title', 'update'],
    },
    async run({ title, update, state = 'INVESTIGATING', monitors = [] }, ctx) {
      const { body } = await ctx.apps.status.call('POST', '/api/v4/incidents', {
        json: { title, start_date_time: now(), monitors: monitors.map((m) => ({ monitor_tag: m.tag, impact: m.impact || 'DOWN' })) },
      });
      const id = body.incident && body.incident.id;
      if (!id) throw fail('The status page didn\'t return the new incident.');
      await ctx.apps.status.call('POST', `/api/v4/incidents/${id}/comments`, { json: { comment: update, state } });
      return { created: true, ...incident({ ...body.incident, state }, ctx) };
    },
  },
  {
    name: 'status_update_incident', app: 'status', write: true, admin: true, public: true, title: 'Post an incident update',
    description: 'Add an update to an incident on the PUBLIC status page and set its state (RESOLVED closes it). Status page admins only.',
    input: {
      properties: { incident_id: { type: 'integer', description: 'Incident id' }, update: str('Update customers see', 3000), state: { type: 'string', enum: STATES } },
      required: ['incident_id', 'update', 'state'],
    },
    async run({ incident_id, update, state }, ctx) {
      await ctx.apps.status.call('POST', `/api/v4/incidents/${incident_id}/comments`, { json: { comment: update, state } });
      return { updated: true, incident_id, state };
    },
  },
];
