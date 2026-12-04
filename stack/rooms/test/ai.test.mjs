// The AI tab's call to Claude, against a fake streamed answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { aiEdit } from '../lib/ai.mjs';

const sse = (events) => new Response(new ReadableStream({
  start(c) {
    for (const e of events) c.enqueue(new TextEncoder().encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
    c.close();
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

const answer = (text, stop = 'end_turn', extra = []) => [
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 8 } } },
  ...extra,
  { type: 'content_block_start', index: 9, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 9, delta: { type: 'text_delta', text: text.slice(0, 20) } },
  { type: 'content_block_delta', index: 9, delta: { type: 'text_delta', text: text.slice(20) } },
  { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 50 } },
  { type: 'message_stop' },
];

const page = { root: { props: {} }, content: [{ type: 'heading', props: { id: 'h1', text: 'Hi' } }] };
const call = { key: 'k', model: 'claude-opus-5-5', page, instruction: 'Change it', blockId: 'h1', context: { title: 'T' } };

test('a streamed answer becomes the summary and page; the request is cached, streamed and has fallbacks', async (t) => {
  let sent;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    sent = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    const next = { ...page, content: [{ type: 'heading', props: { id: 'h1', text: 'Hello' } }] };
    return sse(answer(JSON.stringify({ summary: 'Changed the heading.', page_json: JSON.stringify(next), pictures: [{ id: '1', prompt: 'A team at work', shape: 'wide' }, { id: 'bad id!', prompt: 'x', shape: 'wide' }] })));
  });
  const out = await aiEdit(call);
  assert.equal(out.summary, 'Changed the heading.');
  assert.deepEqual(out.pictures, [{ id: '1', prompt: 'A team at work', shape: 'wide' }]);
  assert.equal(out.page.content[0].props.text, 'Hello');
  assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.headers['anthropic-version'], '2026-10-21');
  assert.equal(sent.body.model, 'claude-opus-5-5');
  assert.equal(sent.body.stream, true);
  assert.equal(sent.body.fallbacks, 'default');
  assert.equal(sent.body.output_config.format.type, 'json_schema');
  assert.deepEqual(sent.body.system.at(-1).cache_control, { type: 'ephemeral' });
  assert.match(sent.body.messages[0].content, /Images on the linked pages: none\.[\s\S]*AI pictures are off\.[\s\S]*Selected block id: h1[\s\S]*Request: Change it$/);
  assert.deepEqual(sent.body.output_config.format.schema.required, ['summary', 'page_json', 'pictures']);
});

test('text from before a fallback switch is dropped', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => sse(answer(JSON.stringify({ summary: 'ok', page_json: JSON.stringify(page) }), 'end_turn', [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"summary":"partial' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'fallback' } },
  ])));
  assert.equal((await aiEdit(call)).summary, 'ok');
});

test('refusals, cut-off answers, bad keys and busy times give plain messages', async (t) => {
  const run = async (res) => { t.mock.method(globalThis, 'fetch', async () => res); return aiEdit(call).then(() => 'no error', (e) => e.userMessage); };
  assert.match(await run(sse(answer('{}', 'refusal'))), /declined/);
  assert.match(await run(sse(answer('{"summary":"x","page_json":"{', 'max_tokens'))), /too long/);
  assert.match(await run(new Response('{"error":{"message":"bad key"}}', { status: 401 })), /key .* isn't valid/);
  assert.match(await run(new Response('{}', { status: 529 })), /busy/);
  assert.match(await run(sse(answer('not json'))), /couldn't be read/);
});

const fetchEvents = (id, url, result) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will read the page.' } },
  { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id, name: 'web_fetch', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: `{"url":"${url}"}` } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'web_fetch_tool_result', tool_use_id: id, content: result } },
];

test('links turn on web fetch; text before the fetch is not part of the answer; pages read are reported', async (t) => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_u, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sse(answer(JSON.stringify({ summary: 'Used the page.', page_json: JSON.stringify(page) }), 'end_turn',
      fetchEvents('srv1', 'https://example.com/a', { type: 'web_fetch_result', url: 'https://example.com/a', content: { type: 'document' } })));
  });
  const out = await aiEdit({ ...call, instruction: 'Use https://example.com/a for the intro' });
  assert.equal(out.summary, 'Used the page.');
  assert.deepEqual(out.read, [{ url: 'https://example.com/a', ok: true }]);
  assert.equal(bodies[0].tools[0].type, 'web_fetch_20260318');
  assert.equal(bodies[0].tools[0].max_uses, 5);
  await aiEdit(call);
  assert.equal(bodies[1].tools, undefined);
});

test('a paused turn is sent back with what came so far, and a failed page says why', async (t) => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_u, opts) => {
    bodies.push(JSON.parse(opts.body));
    if (bodies.length === 1) {
      return sse([{ type: 'message_start', message: { model: 'm', usage: { input_tokens: 5 } } },
        ...fetchEvents('srv2', 'https://example.com/b', { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' }),
        { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 3, server_tool_use: { web_fetch_requests: 1 } } }]);
    }
    return sse(answer(JSON.stringify({ summary: 'Could not read it; left placeholders.', page_json: JSON.stringify(page) })));
  });
  const out = await aiEdit({ ...call, instruction: 'Read https://example.com/b' });
  assert.equal(bodies.length, 2);
  const resent = bodies[1].messages[1];
  assert.equal(resent.role, 'assistant');
  assert.deepEqual(resent.content[1], { type: 'server_tool_use', id: 'srv2', name: 'web_fetch', input: { url: 'https://example.com/b' } });
  assert.deepEqual(out.read, [{ url: 'https://example.com/b', ok: false, why: 'the site didn\'t answer or refused' }]);
  assert.equal(out.usage.web_fetch_requests, 1);
  assert.equal(out.usage.input_tokens, 15);
});

test('web fetch turned off for the organisation gives a plain message', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"error":{"message":"Web fetch is not enabled for this organization."}}', { status: 400 }));
  await assert.rejects(aiEdit({ ...call, instruction: 'Read https://example.com/c' }), (e) => /Capabilities/.test(e.userMessage));
});
