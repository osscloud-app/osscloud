// Tables (Teable), its API with the service account's token
// (TABLES_API_KEY), limited to the workspace's space (TABLES_SPACE_ID).
// Every call checks the person's own role in that space: anyone in it can
// read; owners, creators and editors can add and change records; owners and
// creators can make tables and add or change fields. Nothing is deleted.

import { fail, clip, str, limit } from './util.mjs';

const enc = encodeURIComponent;
const WRITE_ROLES = new Set(['owner', 'creator', 'editor']);
const BUILD_ROLES = new Set(['owner', 'creator']);
const FIELD_TYPES = ['singleLineText', 'longText', 'number', 'checkbox', 'date', 'singleSelect', 'multipleSelect', 'rating', 'user'];
const SELECTS = new Set(['singleSelect', 'multipleSelect']);
const MAX_FIELDS = 40;

const baseId = str('Base id (from tables_list)', 40);
const tableId = str('Table id (from tables_list)', 40);
const fields = (description) => ({ type: 'object', description, additionalProperties: true });

const link = (ctx, b, t, r) => `https://${ctx.apps.tables.host}/base/${b}/table/${t}${r ? `?recordId=${r}` : ''}`;

// The person's role in the space, or null when they aren't in it.
async function roleOf(ctx) {
  const t = ctx.apps.tables;
  const email = String(ctx.user.email).toLowerCase();
  for (let skip = 0; ; skip += 500) {
    const { body } = await t.call('GET', `/api/space/${enc(t.space)}/collaborators?take=500&skip=${skip}`);
    const page = (body && body.collaborators) || [];
    const me = page.find((c) => c.type === 'user' && String(c.email || '').toLowerCase() === email);
    if (me) return me.role;
    if (page.length < 500) return null;
  }
}

async function allowed(ctx, write, build = false) {
  const role = await roleOf(ctx);
  if (!role) throw fail('You aren\'t in Tables yet. Ask your workspace admin to give you Tables in People.');
  if (build && !BUILD_ROLES.has(role)) throw fail(`You're a ${role} in Tables. Only owners and creators can make tables or change fields.`);
  if (write && !WRITE_ROLES.has(role)) throw fail(`You're a ${role} in Tables, so you can read records but not change them.`);
  return role;
}

// The base, after checking it's in the workspace's space.
async function baseIn(ctx, b) {
  const { body: base } = await ctx.apps.tables.call('GET', `/api/base/${enc(b)}`);
  if (!base || base.spaceId !== ctx.apps.tables.space) throw fail('That base isn\'t in this workspace\'s Tables.');
  return base;
}

const fieldSpec = {
  type: 'object',
  properties: {
    name: str('Field name', 100),
    type: { type: 'string', enum: FIELD_TYPES, description: 'singleLineText, longText, number, checkbox, date, singleSelect, multipleSelect, rating (1-5 stars) or user (a person in Tables)' },
    choices: { type: 'array', items: { type: 'string', maxLength: 100 }, maxItems: 50, description: 'For singleSelect and multipleSelect: the options' },
    description: str('What the field is for. Starting it with "AI:" makes it an AI column (Claude fills it; {Field name} puts in a value)', 1000),
  },
  required: ['name', 'type'],
};

// A field spec from the tool's input -> Teable's field body.
function fieldBody(f) {
  const name = String(f.name || '').trim();
  if (!name) throw fail('Every field needs a name.');
  if (!FIELD_TYPES.includes(f.type)) throw fail(`"${name}": type must be one of ${FIELD_TYPES.join(', ')}.`);
  const body = { name, type: f.type };
  if (f.description) body.description = String(f.description).slice(0, 1000);
  if (SELECTS.has(f.type)) {
    const choices = [...new Set((f.choices || []).map((c) => String(c).trim()).filter(Boolean))];
    if (!choices.length) throw fail(`"${name}": a select field needs at least one choice.`);
    body.options = { choices: choices.map((c) => ({ name: c })) };
  } else if (f.choices && f.choices.length) {
    throw fail(`"${name}": only singleSelect and multipleSelect fields have choices.`);
  }
  return body;
}

// One field of a table, by id or by name.
async function fieldOf(ctx, t, key) {
  const { body } = await ctx.apps.tables.call('GET', `/api/table/${enc(t)}/field`);
  const all = Array.isArray(body) ? body : [];
  const k = String(key || '').trim().toLowerCase();
  const f = all.find((x) => x.id === key) || all.find((x) => String(x.name).toLowerCase() === k);
  if (!f) throw fail(`No field "${key}" in that table (tables_describe lists them).`);
  return f;
}

const fieldOut = (f) => ({
  id: f.id, name: f.name, type: f.type, description: f.description || undefined,
  choices: f.options && Array.isArray(f.options.choices) ? f.options.choices.map((c) => c.name) : undefined,
});

// The table, after checking its base is in the workspace's space.
async function table(ctx, b, t) {
  const { body: base } = await ctx.apps.tables.call('GET', `/api/base/${enc(b)}`);
  if (!base || base.spaceId !== ctx.apps.tables.space) throw fail('That base isn\'t in this workspace\'s Tables.');
  const { body } = await ctx.apps.tables.call('GET', `/api/base/${enc(b)}/table`);
  const found = (Array.isArray(body) ? body : []).find((x) => x.id === t);
  if (!found) throw fail('That table isn\'t in that base (tables_list shows the ids).');
  return { base, table: found };
}

const cell = (v) => (v == null ? undefined : typeof v === 'object' ? clip(JSON.stringify(v), 500) : clip(v, 500));

function record(ctx, b, t, r) {
  const out = {};
  for (const [k, v] of Object.entries(r.fields || {}).slice(0, MAX_FIELDS)) {
    const c = cell(v);
    if (c !== undefined && c !== '') out[k] = c;
  }
  return { id: r.id, fields: out, url: link(ctx, b, t, r.id) };
}

function checkFields(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f) || !Object.keys(f).length) throw fail('Give at least one field, as {"Field name": value}.');
  if (Object.keys(f).length > MAX_FIELDS) throw fail(`At most ${MAX_FIELDS} fields at once.`);
  if (JSON.stringify(f).length > 20_000) throw fail('Those values are too big.');
}

export default [
  {
    name: 'tables_list', app: 'tables', title: 'List bases and tables',
    description: 'The bases in Tables and the tables in each, with their ids and links. Start here.',
    input: { properties: {} },
    async run(_a, ctx) {
      const role = await allowed(ctx, false);
      const t = ctx.apps.tables;
      const { body } = await t.call('GET', `/api/space/${enc(t.space)}/base`);
      const bases = [];
      for (const b of (Array.isArray(body) ? body : []).slice(0, 50)) {
        const { body: tbs } = await t.call('GET', `/api/base/${enc(b.id)}/table`);
        bases.push({
          id: b.id, name: b.name || '(no name)',
          tables: (Array.isArray(tbs) ? tbs : []).map((x) => ({ id: x.id, name: x.name, url: link(ctx, b.id, x.id) })),
        });
      }
      return { your_role: role, bases };
    },
  },
  {
    name: 'tables_describe', app: 'tables', title: 'Describe a table',
    description: 'A table\'s fields: name, type, and the choices of select fields. Read this before adding or changing records.',
    input: { properties: { base_id: baseId, table_id: tableId }, required: ['base_id', 'table_id'] },
    async run({ base_id, table_id }, ctx) {
      await allowed(ctx, false);
      const { table: tb } = await table(ctx, base_id, table_id);
      const { body } = await ctx.apps.tables.call('GET', `/api/table/${enc(table_id)}/field`);
      return {
        table: tb.name, url: link(ctx, base_id, table_id),
        fields: (Array.isArray(body) ? body : []).map((f) => ({
          name: f.name, type: f.type,
          primary: f.isPrimary || undefined,
          computed: f.isComputed || undefined,
          choices: f.options && Array.isArray(f.options.choices) ? f.options.choices.map((c) => c.name) : undefined,
          description: f.description || undefined,
        })),
      };
    },
  },
  {
    name: 'tables_find_records', app: 'tables', title: 'Find records',
    description: 'Records in a table, optionally only those with some text in any field. Values come back as text.',
    input: {
      properties: { base_id: baseId, table_id: tableId, query: str('Text to look for in any field', 200), limit: limit(50) },
      required: ['base_id', 'table_id'],
    },
    async run({ base_id, table_id, query, limit: n = 20 }, ctx) {
      await allowed(ctx, false);
      await table(ctx, base_id, table_id);
      const q = new URLSearchParams({ fieldKeyType: 'name', cellFormat: 'text', take: String(Math.min(Math.max(n, 1), 50)) });
      if (query) { q.append('search[]', query); q.append('search[]', ''); q.append('search[]', 'true'); }
      const { body } = await ctx.apps.tables.call('GET', `/api/table/${enc(table_id)}/record?${q}`);
      return { records: ((body && body.records) || []).map((r) => record(ctx, base_id, table_id, r)) };
    },
  },
  {
    name: 'tables_add_record', app: 'tables', write: true, title: 'Add a record',
    description: 'Add one record to a table. Fields by name, as tables_describe shows them; select values and dates are matched to the field.',
    input: {
      properties: { base_id: baseId, table_id: tableId, fields: fields('The new record, as {"Field name": value}') },
      required: ['base_id', 'table_id', 'fields'],
    },
    async run({ base_id, table_id, fields: f }, ctx) {
      checkFields(f);
      await allowed(ctx, true);
      await table(ctx, base_id, table_id);
      const { body } = await ctx.apps.tables.call('POST', `/api/table/${enc(table_id)}/record`, {
        json: { fieldKeyType: 'name', typecast: true, records: [{ fields: f }] },
      });
      const r = body && body.records && body.records[0];
      if (!r) throw fail('Tables didn\'t return the new record.');
      return { added: record(ctx, base_id, table_id, r) };
    },
  },
  {
    name: 'tables_update_record', app: 'tables', write: true, title: 'Change a record',
    description: 'Change some fields of one record. Only the fields given change.',
    input: {
      properties: {
        base_id: baseId, table_id: tableId,
        record_id: str('Record id (from tables_find_records)', 40),
        fields: fields('The fields to change, as {"Field name": value}'),
      },
      required: ['base_id', 'table_id', 'record_id', 'fields'],
    },
    async run({ base_id, table_id, record_id, fields: f }, ctx) {
      checkFields(f);
      await allowed(ctx, true);
      await table(ctx, base_id, table_id);
      const { body } = await ctx.apps.tables.call('PATCH', `/api/table/${enc(table_id)}/record/${enc(record_id)}`, {
        json: { fieldKeyType: 'name', typecast: true, record: { fields: f } },
      });
      return { updated: record(ctx, base_id, table_id, body || { id: record_id }) };
    },
  },
  {
    name: 'tables_create_table', app: 'tables', write: true, title: 'Make a table',
    description: 'Make a new table in a base, with its fields. The first field is the table\'s primary field (what each record is called). Owners and creators only.',
    input: {
      properties: {
        base_id: baseId,
        name: str('Table name', 100),
        description: str('What the table is for', 1000),
        fields: { type: 'array', items: fieldSpec, minItems: 1, maxItems: 30, description: 'The fields, primary first' },
      },
      required: ['base_id', 'name', 'fields'],
    },
    async run({ base_id, name, description, fields: list }, ctx) {
      const tname = String(name || '').trim();
      if (!tname) throw fail('Give the table a name.');
      if (!Array.isArray(list) || !list.length) throw fail('Give at least one field.');
      const bodies = list.slice(0, 30).map(fieldBody);
      const names = bodies.map((b) => b.name.toLowerCase());
      if (new Set(names).size !== names.length) throw fail('Two fields have the same name.');
      await allowed(ctx, true, true);
      await baseIn(ctx, base_id);
      const { body: tb } = await ctx.apps.tables.call('POST', `/api/base/${enc(base_id)}/table/`, { json: { name: tname, fields: bodies } });
      if (!tb || !tb.id) throw fail('Tables didn\'t return the new table.');
      if (description) {
        await ctx.apps.tables.call('PUT', `/api/base/${enc(base_id)}/table/${enc(tb.id)}/description`, { json: { description: String(description).slice(0, 1000) } });
      }
      return { table: { id: tb.id, name: tb.name, url: link(ctx, base_id, tb.id), fields: (tb.fields || []).map(fieldOut) } };
    },
  },
  {
    name: 'tables_add_field', app: 'tables', write: true, title: 'Add a field',
    description: 'Add one field (column) to a table. Owners and creators only.',
    input: {
      properties: { base_id: baseId, table_id: tableId, ...fieldSpec.properties },
      required: ['base_id', 'table_id', 'name', 'type'],
    },
    async run({ base_id, table_id, ...spec }, ctx) {
      const body = fieldBody(spec);
      await allowed(ctx, true, true);
      await table(ctx, base_id, table_id);
      const { body: all } = await ctx.apps.tables.call('GET', `/api/table/${enc(table_id)}/field`);
      if ((Array.isArray(all) ? all : []).some((x) => String(x.name).toLowerCase() === body.name.toLowerCase())) throw fail(`That table already has a field called "${body.name}".`);
      const { body: f } = await ctx.apps.tables.call('POST', `/api/table/${enc(table_id)}/field`, { json: body });
      return { added: fieldOut(f || body) };
    },
  },
  {
    name: 'tables_update_field', app: 'tables', write: true, title: 'Rename a field or change its description',
    description: 'Rename a field, or change its description. A description starting with "AI:" makes it an AI column. Its type and values stay as they are. Owners and creators only.',
    input: {
      properties: {
        base_id: baseId, table_id: tableId,
        field: str('The field\'s name or id', 100),
        new_name: str('New name', 100),
        description: str('New description (empty to clear it)', 1000),
      },
      required: ['base_id', 'table_id', 'field'],
    },
    async run({ base_id, table_id, field, new_name, description }, ctx) {
      if (new_name === undefined && description === undefined) throw fail('Give a new name, a new description, or both.');
      if (new_name !== undefined && !String(new_name).trim()) throw fail('The new name can\'t be empty.');
      await allowed(ctx, true, true);
      await table(ctx, base_id, table_id);
      const f = await fieldOf(ctx, table_id, field);
      const change = {};
      if (new_name !== undefined) change.name = String(new_name).trim();
      if (description !== undefined) change.description = String(description).slice(0, 1000) || null;
      await ctx.apps.tables.call('PATCH', `/api/table/${enc(table_id)}/field/${enc(f.id)}`, { json: change });
      return { updated: fieldOut({ ...f, ...change }) };
    },
  },
  {
    name: 'tables_add_choices', app: 'tables', write: true, title: 'Add options to a select field',
    description: 'Add options to a single or multiple select field. Its existing options and values stay. Owners and creators only.',
    input: {
      properties: {
        base_id: baseId, table_id: tableId,
        field: str('The field\'s name or id', 100),
        choices: { type: 'array', items: { type: 'string', maxLength: 100 }, minItems: 1, maxItems: 50, description: 'Options to add' },
      },
      required: ['base_id', 'table_id', 'field', 'choices'],
    },
    async run({ base_id, table_id, field, choices }, ctx) {
      await allowed(ctx, true, true);
      await table(ctx, base_id, table_id);
      const f = await fieldOf(ctx, table_id, field);
      if (!SELECTS.has(f.type)) throw fail(`"${f.name}" isn't a select field.`);
      const have = (f.options && f.options.choices) || [];
      const known = new Set(have.map((c) => String(c.name).toLowerCase()));
      const add = [...new Set((choices || []).map((c) => String(c).trim()).filter(Boolean))].filter((c) => !known.has(c.toLowerCase()));
      if (!add.length) return { field: fieldOut(f), added: [], note: 'It already has all of those options.' };
      const { body } = await ctx.apps.tables.call('PUT', `/api/table/${enc(table_id)}/field/${enc(f.id)}/convert`, {
        json: { type: f.type, options: { ...f.options, choices: [...have, ...add.map((name) => ({ name }))] } },
      });
      return { field: fieldOut(body || f), added: add };
    },
  },
];
