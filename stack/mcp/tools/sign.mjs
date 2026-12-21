// Sign (Documenso), API v1 with a team API token (DOCUMENSO_API_TOKEN,
// made in Documenso: Team settings -> API tokens). A signing request is made
// from a template as a DRAFT and never sent from chat: a person checks it
// and sends it from Documenso.

import { fail, str, limit, isEmail } from './util.mjs';

const recips = (t) => t.recipients || t.Recipient || [];
const link = (ctx, id) => `https://${ctx.apps.sign.host}/documents/${id}`;

export async function documents(ctx, n = 20) {
  const { body } = await ctx.apps.sign.call('GET', '/api/v1/documents', { query: { page: 1, perPage: n } });
  return (body.documents || []).map((d) => ({
    id: d.id, title: d.title, status: d.status, created: d.createdAt, completed: d.completedAt || undefined,
    recipients: recips(d).map((r) => ({ name: r.name || undefined, email: r.email, signed: r.signingStatus === 'SIGNED' })),
    url: link(ctx, d.id),
  }));
}

export default [
  {
    name: 'sign_list_templates', app: 'sign', title: 'List signing templates',
    description: 'Documenso templates that a signing request can be made from, with the recipient roles each one expects.',
    input: { properties: {} },
    async run(_a, ctx) {
      const { body } = await ctx.apps.sign.call('GET', '/api/v1/templates', { query: { page: 1, perPage: 50 } });
      return {
        templates: (body.templates || []).map((t) => ({
          id: t.id, title: t.title,
          recipients: recips(t).map((r) => ({ role: r.role, placeholder: r.name || r.email || undefined })),
        })),
      };
    },
  },
  {
    name: 'sign_list_documents', app: 'sign', title: 'List signing requests',
    description: 'Recent documents in Documenso with their status (draft, pending, completed) and who has signed.',
    input: { properties: { status: { type: 'string', enum: ['DRAFT', 'PENDING', 'COMPLETED'] }, limit: limit(50) } },
    async run({ status, limit: n = 20 }, ctx) {
      const all = await documents(ctx, status ? 50 : n);
      return { documents: (status ? all.filter((d) => d.status === status) : all).slice(0, n) };
    },
  },
  {
    name: 'sign_create_draft', app: 'sign', write: true, title: 'Draft a signing request',
    description: 'Make a DRAFT document from a template, filled in with the recipients in the template\'s order. Nothing is sent: open the link to check it and send it from Documenso.',
    input: {
      properties: {
        template_id: { type: 'integer', description: 'Template id (from sign_list_templates)' },
        title: str('Document title', 200),
        recipients: {
          type: 'array', minItems: 1, maxItems: 10,
          description: 'People to sign, in the same order as the template\'s recipients',
          items: { type: 'object', additionalProperties: false, properties: { name: str('Name', 100), email: str('Email', 200) }, required: ['name', 'email'] },
        },
      },
      required: ['template_id', 'recipients'],
    },
    // No "via <AI app>" mark in the title or message; the audit log has it.
    async run({ template_id, title, recipients }, ctx) {
      for (const r of recipients) if (!isEmail(r.email)) throw fail(`${r.email} doesn't look like an email address.`);
      const { body: t } = await ctx.apps.sign.call('GET', `/api/v1/templates/${template_id}`);
      const slots = recips(t);
      if (recipients.length > slots.length) throw fail(`That template has ${slots.length} recipient(s); you gave ${recipients.length}.`);
      const { body } = await ctx.apps.sign.call('POST', `/api/v1/templates/${template_id}/generate-document`, {
        json: {
          title: title || t.title,
          recipients: recipients.map((r, i) => ({ id: slots[i].id, name: r.name, email: r.email })),
        },
      });
      return { created: true, sent: false, document_id: body.documentId, url: link(ctx, body.documentId) };
    },
  },
];
