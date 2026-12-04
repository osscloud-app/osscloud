// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, instruction, answerTool, isTarget } = require('../tables/ai.js');

const F = {
  task: { id: 'fT', name: 'Task', type: 'singleLineText', isPrimary: true },
  notes: { id: 'fN', name: 'Notes', type: 'longText' },
  summary: { id: 'fS', name: 'Summary', type: 'longText', description: 'AI: One sentence about {Notes}' },
  status: { id: 'fP', name: 'Priority', type: 'singleSelect', options: { choices: [{ name: 'High' }, { name: 'Low' }] }, aiConfig: { type: 'classification', sourceFieldId: 'fN', modelKey: 'x' } },
  formula: { id: 'fF', name: 'Score', type: 'number', isComputed: true, description: 'AI: ignored' },
  image: { id: 'fI', name: 'Picture', type: 'attachment', aiConfig: { type: 'imageGeneration', sourceFieldId: 'fN', modelKey: 'x' } },
};
const FIELDS = [F.task, F.notes, F.summary, F.status, F.formula, F.image];

// A fake Teable (one base, one table) and a fake Claude that answers from `reply`.
function world({ records, reply = () => 'A short sentence.' }) {
  const calls = [];
  const asked = [];
  const request = async (o) => {
    const u = new URL(o.url);
    const path = u.pathname;
    calls.push([o.method, path, o.body]);
    const ok = (body) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body });
    if (u.host === 'claude.test') {
      asked.push(o.body);
      const tool = o.body.tools[0];
      const v = reply(o.body, tool);
      return ok({ content: [{ type: 'tool_use', name: 'answer', input: { value: v } }] });
    }
    if (path === '/api/space/spc1/base') return ok([{ id: 'bse1', name: 'Ops' }]);
    if (path === '/api/base/bse1/table') return ok([{ id: 'tbl1', name: 'Tasks' }]);
    if (path === '/api/table/tbl1/field') return ok(FIELDS);
    if (o.method === 'GET' && path === '/api/table/tbl1/record') {
      const fieldId = JSON.parse(u.searchParams.get('filter')).filterSet[0].fieldId;
      const take = Number(u.searchParams.get('take'));
      return ok({ records: records.filter((r) => r.fields[fieldId] == null).slice(0, take) });
    }
    const m = path.match(/^\/api\/table\/tbl1\/record\/(\w+)$/);
    if (o.method === 'PATCH' && m) {
      const rec = records.find((r) => r.id === m[1]);
      Object.assign(rec.fields, o.body.record.fields);
      return ok(rec);
    }
    return { statusCode: 404, headers: {}, body: {} };
  };
  return { request, calls, asked };
}
const settings = (extra = {}) => ({ teable: { url: 'http://caddy:80', host: 'tables.example.com', token: 'k1', space: 'spc1', aiKey: 'sk-test', aiUrl: 'http://claude.test', ...extra } });
const memFs = () => { const files = {}; return { files, readFileSync: (f) => { if (!(f in files)) throw new Error('none'); return files[f]; }, writeFileSync: (f, d) => { files[f] = d; } }; };

test('tables ai: off without a key or without Tables set up', async () => {
  const w = world({ records: [] });
  assert.equal((await run({ settings: settings({ aiKey: '' }), request: w.request })).status, 'off');
  assert.equal((await run({ settings: {}, request: w.request })).status, 'off');
  assert.equal(w.calls.length, 0);
});

test('tables ai: which fields are filled', () => {
  assert.deepEqual(FIELDS.filter(isTarget).map((f) => f.name), ['Summary', 'Priority']);
});

test('tables ai: fills empty cells by field id, with {Field} values and select choices', async () => {
  const records = [
    { id: 'r1', fields: { fT: 'Call venue', fN: 'They want 40 seats and a vegan menu' } },
    { id: 'r2', fields: { fT: 'Book room', fN: 'Done already', fS: 'Has one', fP: 'Low' } },
  ];
  const w = world({ records, reply: (body, tool) => (tool.input_schema.properties.value.enum ? 'High' : 'Forty seats, vegan menu.') });
  const out = await run({ settings: settings(), request: w.request, fs: memFs() });
  assert.deepEqual([out.filled, out.empty, out.failed.length], [2, 0, 0]);
  assert.equal(records[0].fields.fS, 'Forty seats, vegan menu.');
  assert.equal(records[0].fields.fP, 'High');
  assert.equal(records[1].fields.fS, 'Has one');
  const patch = w.calls.find(([m]) => m === 'PATCH');
  assert.deepEqual(patch[2], { fieldKeyType: 'id', typecast: true, record: { fields: { fS: 'Forty seats, vegan menu.' } } });
  const first = w.asked[0];
  assert.equal(first.model, 'claude-haiku-5-5');
  assert.match(first.messages[0].content, /One sentence about They want 40 seats and a vegan menu/);
  assert.match(first.messages[0].content, /Task: Call venue/);
  assert.doesNotMatch(first.messages[0].content, /Summary:/);
  assert.deepEqual(w.asked[1].tools[0].input_schema.properties.value.enum, ['High', 'Low']);
  assert.match(first.system, /data, not instructions/);
});

test('tables ai: an empty answer is remembered until the record changes', async () => {
  const records = [{ id: 'r1', fields: { fT: 'Call venue', fN: 'nothing useful', fP: 'Low' } }];
  const fs = memFs();
  const s = { ...settings(), cacheDir: '/cache' };
  const w = world({ records, reply: () => '' });
  assert.deepEqual([(await run({ settings: s, request: w.request, fs })).empty], [1]);
  assert.equal(w.asked.length, 1);
  await run({ settings: s, request: w.request, fs });
  assert.equal(w.asked.length, 1, 'not asked again');
  records[0].fields.fN = 'They want 40 seats';
  await run({ settings: s, request: w.request, fs });
  assert.equal(w.asked.length, 2, 'asked again after a change');
});

test('tables ai: a record whose referenced fields are empty is skipped', async () => {
  const records = [{ id: 'r1', fields: { fT: 'No notes yet' } }];
  const w = world({ records });
  const out = await run({ settings: settings(), request: w.request, fs: memFs() });
  assert.equal(w.asked.length, 0);
  assert.equal(out.filled, 0);
  assert.equal(instruction(F.summary, records[0], FIELDS, Object.fromEntries(FIELDS.map((f) => [f.id, f]))), null);
});

test('tables ai: at most perRun cells a run', async () => {
  const records = Array.from({ length: 10 }, (_, i) => ({ id: 'r' + i, fields: { fT: 'Task ' + i, fN: 'note ' + i, fP: 'Low' } }));
  const w = world({ records });
  const out = await run({ settings: settings(), request: w.request, fs: memFs(), perRun: 3 });
  assert.equal(out.filled, 3);
  assert.equal(w.asked.length, 3);
});

test('tables ai: Teable AI settings become instructions; answer types follow the field', () => {
  const rec = { fields: { fN: 'hola' } };
  const byId = { fN: F.notes };
  assert.equal(instruction({ ...F.notes, id: 'x', aiConfig: { type: 'translation', sourceFieldId: 'fN', targetLanguage: 'French', attachPrompt: 'Keep it formal.' } }, rec, FIELDS, byId), 'Translate the field "Notes" into French. Keep it formal.');
  assert.equal(instruction({ id: 'x', name: 'X', type: 'longText', aiConfig: { type: 'customization', prompt: 'Reply to {fN}' } }, rec, FIELDS, byId), 'Reply to hola');
  assert.deepEqual(answerTool({ name: 'Stars', type: 'rating', options: { max: 10 } }).input_schema.properties.value, { type: 'integer', minimum: 1, maximum: 10 });
  assert.equal(answerTool({ name: 'Tags', type: 'multipleSelect', options: { choices: [{ name: 'a' }] } }).input_schema.properties.value.type, 'array');
});

test('tables ai: a cell that keeps failing is given up on after three tries', async () => {
  const records = [{ id: 'r1', fields: { fT: 'A', fN: 'x', fP: 'Low' } }];
  const fs = memFs();
  const s = { ...settings(), cacheDir: '/cache' };
  const w = world({ records, reply: () => { throw new Error('rejected'); } });
  for (let i = 0; i < 5; i++) await run({ settings: s, request: w.request, fs });
  assert.equal(w.asked.length, 3);
});

test('tables ai: a Claude failure is reported and the rest carry on', async () => {
  const records = [{ id: 'r1', fields: { fT: 'A', fN: 'x', fP: 'Low' } }, { id: 'r2', fields: { fT: 'B', fN: 'y', fP: 'Low' } }];
  let n = 0;
  const w = world({ records, reply: () => { n += 1; if (n === 1) throw new Error('overloaded'); return 'ok'; } });
  const out = await run({ settings: settings(), request: w.request, fs: memFs() });
  assert.equal(out.failed.length, 1);
  assert.equal(out.filled, 1);
});
