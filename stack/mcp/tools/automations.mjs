// Automations (n8n), workspace admins only. The assistant runs a workflow only
// if an admin opted it in: it's published, tagged "assistant", and starts with
// a Webhook node that checks the "Assistant webhook secret" credential
// (X-Assistant-Secret). This is how a new multi-step job becomes available
// in chat without new code here: build it in n8n, tag it, describe its inputs
// in the Webhook node's Notes. Workflows are listed with n8n's API key
// (N8N_API_KEY) and run through their webhook, never by id or by an
// arbitrary path.

import { fail, clip, str, via } from './util.mjs';

const TAG = 'assistant';

async function tagged(ctx) {
  const { body } = await ctx.apps.flows.api('GET', '/api/v1/workflows', { query: { tags: TAG, active: true, limit: 100 } });
  return (body.data || []).map((w) => {
    const hook = (w.nodes || []).find((n) => n.type === 'n8n-nodes-base.webhook' && !n.disabled);
    return hook && hook.parameters && hook.parameters.path && String(hook.parameters.httpMethod || 'GET').toUpperCase() === 'POST'
      && hook.parameters.authentication === 'headerAuth'
      ? { id: w.id, name: w.name, path: hook.parameters.path, inputs: clip(hook.notes || '', 1500) || undefined }
      : null;
  }).filter(Boolean);
}

export default [
  {
    name: 'automation_list', app: 'flows', title: 'List automations I can run',
    description: 'n8n workflows an admin made available to the AI assistant (tagged "assistant"), with the inputs each expects.',
    input: { properties: {} },
    async run(_a, ctx) {
      return { automations: (await tagged(ctx)).map(({ id, name, inputs }) => ({ id, name, inputs })) };
    },
  },
  {
    name: 'automation_run', app: 'flows', write: true, title: 'Run an automation',
    description: 'Run one of the automations from automation_list with the inputs it describes. Whatever the workflow does happens for real.',
    input: {
      properties: {
        id: str('Automation id (from automation_list)', 64),
        input: { type: 'object', description: 'The inputs the automation asks for' },
      },
      required: ['id'],
    },
    async run({ id, input = {} }, ctx) {
      if (JSON.stringify(input).length > 20_000) throw fail('That input is too big.');
      const w = (await tagged(ctx)).find((x) => x.id === id);
      if (!w) throw fail('No automation with that id is available to the AI assistant.');
      const r = await ctx.apps.flows.hook('POST', `/webhook/${encodeURI(w.path)}`, {
        json: { input, requested_by: { name: ctx.user.name, email: ctx.user.email }, via: via(ctx).toLowerCase().replace(/\s+/g, '') },
        timeout: 60000,
      });
      return { ran: w.name, result: typeof r.body === 'string' ? clip(r.body, 5000) : r.body };
    },
  },
];
