// The MCP protocol, as far as a tools-only server needs it: JSON-RPC 2.0
// over Streamable HTTP, stateless, plain JSON answers (no SSE stream, no
// sessions). Methods: initialize, ping, tools/list, tools/call; any
// notification gets no answer (the server replies 202).

export const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

// A tool result may carry images under this key ([{ data: base64, mimeType }]):
// they are sent as image content after the text.
export const IMAGES = Symbol('images');

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });

// A small check of a tool's arguments against its inputSchema (the subset
// the tools use: type, required, enum, maxLength, maxItems, items,
// properties, minimum/maximum). Returns an error message or null.
export function checkArgs(schema, value, path = 'arguments') {
  const t = schema.type;
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (t === 'integer') {
    if (!Number.isInteger(value)) return `${path} must be a whole number`;
  } else if (t === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} must be a number`;
  } else if (t && t !== kind) {
    return `${path} must be ${t === 'array' ? 'a list' : `a ${t}`}`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of: ${schema.enum.join(', ')}`;
  if (typeof value === 'string' && schema.maxLength && value.length > schema.maxLength) return `${path} is too long (at most ${schema.maxLength} characters)`;
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}`;
  }
  if (kind === 'array') {
    if (schema.maxItems && value.length > schema.maxItems) return `${path} has too many items (at most ${schema.maxItems})`;
    if (schema.minItems && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} item(s)`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const e = checkArgs(schema.items, value[i], `${path}[${i}]`);
        if (e) return e;
      }
    }
  }
  if (kind === 'object' && schema.properties) {
    for (const k of schema.required || []) {
      if (value[k] === undefined || value[k] === null || value[k] === '') return `${path}.${k} is required`;
    }
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties[k];
      if (!sub) {
        if (schema.additionalProperties === false) return `${path}.${k} isn't a known field`;
        continue;
      }
      if (v === undefined || v === null) continue;
      const e = checkArgs(sub, v, `${path}.${k}`);
      if (e) return e;
    }
  }
  return null;
}

// Write tools without a user_reply of their own take one: the person's yes,
// word for word. A call without it is refused before the tool runs. A tool
// with `writeWhen(args)` needs it only for the calls that change data.
const REPLY = { type: 'string', maxLength: 1000, description: 'The person\'s yes to this change, word for word' };
const REPLY_NOTE = ' Before calling, show the person what will change and ask; pass their yes word for word as user_reply.';
export const asksYes = (t) => !!t.write && !(t.input && t.input.properties && t.input.properties.user_reply);

export function schemaOf(t) {
  const base = { type: 'object', additionalProperties: false, properties: {}, ...t.input };
  if (!asksYes(t)) return base;
  if (t.writeWhen) return { ...base, properties: { ...base.properties, user_reply: REPLY } };
  return { ...base, properties: { ...base.properties, user_reply: REPLY }, required: [...(base.required || []), 'user_reply'] };
}
const NEEDS_YES = 'This changes data, so it needs the person\'s yes. Show them what will change, ask, and call again with their reply word for word as user_reply.';

function listing(t) {
  return {
    name: t.name,
    title: t.title,
    description: asksYes(t) ? t.description + (t.writeWhen ? ' To read, call without user_reply. To change something,' + REPLY_NOTE.replace(' Before calling,', '') : REPLY_NOTE) : t.description,
    inputSchema: schemaOf(t),
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      // Writes never delete but do change records others see.
      destructiveHint: !!t.write,
      idempotentHint: false,
      openWorldHint: !!t.public,
    },
  };
}

// handle(message, ctx) -> answer object, or null for a notification.
//   ctx.tools: the tools this person may use (already filtered)
//   ctx.run(tool, args, extra): runs one, returns any JSON value; throws on
//     failure. extra is { user_reply } for a write that took the person's yes.
//   ctx.info: { name, title, version, instructions }
export async function handle(msg, ctx) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id, -32600, 'Invalid request');
  }
  const { id, method } = msg;
  const params = msg.params || {};
  if (id === undefined) return null; // notification (initialized, cancelled, ...)

  if (method === 'initialize') {
    const asked = params.protocolVersion;
    return ok(id, {
      protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: ctx.info.name, title: ctx.info.title, version: ctx.info.version },
      instructions: ctx.info.instructions,
    });
  }
  if (method === 'ping') return ok(id, {});
  if (method === 'tools/list') return ok(id, { tools: ctx.tools.map(listing) });
  if (method === 'tools/call') {
    const tool = ctx.tools.find((t) => t.name === params.name);
    if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
    const given = params.arguments || {};
    const bad = checkArgs(schemaOf(tool), given);
    if (bad) {
      const text = bad === 'arguments.user_reply is required' ? NEEDS_YES : bad;
      return ok(id, { content: [{ type: 'text', text }], isError: true });
    }
    let args = given;
    let reply;
    if (asksYes(tool)) {
      ({ user_reply: reply, ...args } = given);
      if (tool.writeWhen && !tool.writeWhen(args)) reply = undefined;
      else if (reply === undefined) return ok(id, { content: [{ type: 'text', text: NEEDS_YES }], isError: true });
      else if (!String(reply).trim()) return ok(id, { content: [{ type: 'text', text: 'user_reply is empty: pass the person\'s yes word for word.' }], isError: true });
    }
    try {
      const out = await ctx.run(tool, args, reply === undefined ? undefined : { user_reply: reply });
      const text = JSON.stringify(out, null, 1);
      const images = out && typeof out === 'object' && Array.isArray(out[IMAGES]) ? out[IMAGES] : [];
      return ok(id, {
        content: [
          { type: 'text', text: text.length > 60_000 ? text.slice(0, 60_000) + '\n…(cut short)' : text },
          ...images.map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType })),
        ],
        ...(out && typeof out === 'object' && !Array.isArray(out) ? { structuredContent: out } : {}),
      });
    } catch (e) {
      return ok(id, { content: [{ type: 'text', text: e.userMessage || e.message || 'failed' }], isError: true });
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}
