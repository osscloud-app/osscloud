// The two outside calls: Gotenberg's Chromium screenshot of a page, and
// OpenAI's image API for an AI picture.

// A page and its files -> the screenshot's bytes.
// assets: [{ name, data: Buffer, type }]
export async function screenshot({ url, html, assets = [], width, height, format = 'jpeg', quality = 90, scale = 1, fetch: f = fetch, timeout = 60_000 }) {
  const form = new FormData();
  form.append('files', new Blob([html], { type: 'text/html' }), 'index.html');
  for (const a of assets) form.append('files', new Blob([a.data], { type: a.type }), a.name);
  form.append('width', String(width));
  form.append('height', String(height));
  form.append('clip', 'true');
  form.append('format', format);
  if (format === 'jpeg') form.append('quality', String(quality));
  if (scale !== 1) form.append('deviceScaleFactor', String(scale));
  form.append('optimizeForSpeed', 'true');
  const res = await f(`${url}/forms/chromium/screenshot/html`, { method: 'POST', body: form, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) {
    const t = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(`renderer: Gotenberg answered ${res.status} ${t}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// The OpenAI size closest to the images it will be cropped into.
export function pictureSize(sizes) {
  const shapes = new Set(sizes.map((s) => (s === 'landscape' ? 'wide' : s === 'portrait' ? 'tall' : 'square')));
  if (shapes.size === 1 && shapes.has('wide')) return '1536x1024';
  if (shapes.size === 1 && shapes.has('tall')) return '1024x1536';
  return '1024x1024';
}

// The picture's description with the rules every AI picture follows, plus
// the workspace's own rules when set.
export function picturePrompt(prompt, { color, rules } = {}) {
  return [
    String(prompt).trim(),
    'A picture for a company\'s social media post.',
    color ? `Where it suits the picture, lean on colours that go with ${color}.` : '',
    'No text, letters, numbers, words, captions, signs, logos, brand marks, watermarks or user-interface elements anywhere in the picture.',
    String(rules || '').trim(),
  ].filter(Boolean).join('\n');
}

// One AI picture -> { data: Buffer, type }.
export async function aiPicture({ key, model, quality, prompt, size, color, rules, fetch: f = fetch, timeout = 150_000 }) {
  const res = await f('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt: picturePrompt(prompt, { color, rules }), n: 1, size, quality, output_format: 'jpeg', output_compression: 92 }),
    signal: AbortSignal.timeout(timeout),
  });
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const msg = body && body.error && body.error.message ? body.error.message : `status ${res.status}`;
    const e = new Error(`OpenAI refused the picture: ${String(msg).slice(0, 300)}`);
    e.status = res.status === 400 ? 400 : 502;
    throw e;
  }
  const b64 = body && body.data && body.data[0] && body.data[0].b64_json;
  if (!b64) throw new Error('OpenAI sent no picture');
  return { data: Buffer.from(b64, 'base64'), type: 'image/jpeg' };
}
