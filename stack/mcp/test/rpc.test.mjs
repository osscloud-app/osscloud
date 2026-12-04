import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, checkArgs } from '../lib/rpc.mjs';

const tool = {
  name: 't_write', title: 'Write', description: 'd', write: true,
  input: { properties: { n: { type: 'integer', minimum: 1, maximum: 5 }, s: { type: 'string', maxLength: 3 } }, required: ['n'] },
};
const ctx = (over = {}) => ({
  tools: [tool],
  info: { name: 'x', title: 'X', version: '1', instructions: 'hi' },
  run: async (_t, args, extra) => ({ got: args, extra }),
  ...over,
});
const call = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });

test('initialize agrees a protocol version', async () => {
  const r = await handle(call('initialize', { protocolVersion: '2025-06-18' }), ctx());
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  const r2 = await handle(call('initialize', { protocolVersion: '1999-01-01' }), ctx());
  assert.equal(r2.result.protocolVersion, '2025-11-25');
});

test('notifications get no answer', async () => {
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx()), null);
});

test('tools/list marks writes for Claude to confirm', async () => {
  const r = await handle(call('tools/list'), ctx());
  const t = r.result.tools[0];
  assert.equal(t.annotations.readOnlyHint, false);
  assert.equal(t.annotations.destructiveHint, true);
  assert.equal(t.inputSchema.additionalProperties, false);
});

test('a write lists user_reply as required and says to ask first; a read and a tool with its own user_reply don\'t change', async () => {
  const read = { name: 't_read', title: 'Read', description: 'r', input: { properties: { q: { type: 'string' } } } };
  const own = { name: 't_own', title: 'Own', description: 'o', write: true, input: { properties: { user_reply: { type: 'string', maxLength: 1000 } } } };
  const r = await handle(call('tools/list'), ctx({ tools: [tool, read, own] }));
  const [w, rd, o] = r.result.tools;
  assert.deepEqual(w.inputSchema.required, ['n', 'user_reply']);
  assert.equal(w.inputSchema.properties.user_reply.type, 'string');
  assert.match(w.description, /^d Before calling, show the person what will change and ask/);
  assert.equal(rd.inputSchema.properties.user_reply, undefined);
  assert.equal(rd.description, 'r');
  assert.equal(o.inputSchema.required, undefined);
  assert.equal(o.description, 'o');
});

test('a write without the person\'s yes is refused before it runs', async () => {
  let ran = false;
  const c = ctx({ run: async () => { ran = true; } });
  const none = await handle(call('tools/call', { name: 't_write', arguments: { n: 1 } }), c);
  assert.equal(none.result.isError, true);
  assert.match(none.result.content[0].text, /needs the person's yes/);
  for (const user_reply of ['', '   ']) {
    const r = await handle(call('tools/call', { name: 't_write', arguments: { n: 1, user_reply } }), c);
    assert.equal(r.result.isError, true, JSON.stringify(user_reply));
  }
  assert.equal(ran, false);
});

test('a tool with its own user_reply gets it in its arguments, unchecked here', async () => {
  const own = { name: 't_own', write: true, input: { properties: { user_reply: { type: 'string' } } } };
  const r = await handle(call('tools/call', { name: 't_own', arguments: {} }), ctx({ tools: [own] }));
  assert.deepEqual(r.result.structuredContent.got, {});
  const r2 = await handle(call('tools/call', { name: 't_own', arguments: { user_reply: 'yes' } }), ctx({ tools: [own] }));
  assert.deepEqual(r2.result.structuredContent.got, { user_reply: 'yes' });
  assert.equal(r2.result.structuredContent.extra, undefined);
});

test('tools/call checks the arguments first', async () => {
  let ran = false;
  const c = ctx({ run: async () => { ran = true; } });
  for (const args of [{ user_reply: 'yes' }, { n: 9, user_reply: 'yes' }, { n: 1.5, user_reply: 'yes' }, { n: 1, s: 'long', user_reply: 'yes' }, { n: 1, extra: true, user_reply: 'yes' }]) {
    const r = await handle(call('tools/call', { name: 't_write', arguments: args }), c);
    assert.equal(r.result.isError, true, JSON.stringify(args));
  }
  assert.equal(ran, false);
});

test('tools/call returns text and structured content', async () => {
  const r = await handle(call('tools/call', { name: 't_write', arguments: { n: 2, user_reply: 'Yes, go ahead' } }), ctx());
  assert.deepEqual(r.result.structuredContent, { got: { n: 2 }, extra: { user_reply: 'Yes, go ahead' } });
  assert.match(r.result.content[0].text, /"n": 2/);
});

test('a tool the person can\'t see can\'t be called', async () => {
  const r = await handle(call('tools/call', { name: 'people_list', arguments: {} }), ctx());
  assert.equal(r.error.code, -32602);
});

test('a failing tool is an error result, not a protocol error', async () => {
  const e = Object.assign(new Error('internal detail'), { userMessage: 'Not found in the app.' });
  const r = await handle(call('tools/call', { name: 't_write', arguments: { n: 1, user_reply: 'yes' } }), ctx({ run: async () => { throw e; } }));
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, 'Not found in the app.');
});

test('bad requests and unknown methods', async () => {
  assert.equal((await handle({ id: 1, method: 'x' }, ctx())).error.code, -32600);
  assert.equal((await handle(call('resources/list'), ctx())).error.code, -32601);
});

test('checkArgs: nested lists of objects', () => {
  const s = { type: 'array', maxItems: 2, items: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false } };
  assert.equal(checkArgs(s, [{ a: 'x' }]), null);
  assert.match(checkArgs(s, [{}]), /\[0\]\.a is required/);
  assert.match(checkArgs(s, [{ a: 'x' }, { a: 'y' }, { a: 'z' }]), /too many/);
});

test('a tool that only sometimes changes data asks for the person\'s yes only when it does', async () => {
  const mixed = { name: 't_mixed', title: 'Mixed', description: 'd', write: true, writeWhen: (a) => !!a.set, input: { properties: { set: { type: 'object' } } } };
  let ran = 0;
  const c = ctx({ tools: [mixed], run: async (_t, args, extra) => { ran += 1; return { args, extra }; } });
  const listed = (await handle(call('tools/list', {}), c)).result.tools[0];
  assert.ok(listed.inputSchema.properties.user_reply);
  assert.ok(!(listed.inputSchema.required || []).includes('user_reply'));
  const read = await handle(call('tools/call', { name: 't_mixed', arguments: {} }), c);
  assert.equal(read.result.isError, undefined, JSON.stringify(read.result));
  const write = await handle(call('tools/call', { name: 't_mixed', arguments: { set: { a: 1 } } }), c);
  assert.equal(write.result.isError, true);
  assert.match(write.result.content[0].text, /needs the person's yes/);
  const yes = await handle(call('tools/call', { name: 't_mixed', arguments: { set: { a: 1 }, user_reply: 'Yes, change it' } }), c);
  assert.equal(yes.result.isError, undefined);
  assert.equal(ran, 2);
});
