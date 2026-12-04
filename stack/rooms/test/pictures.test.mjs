// Pictures for the AI tab: finding a page's images, AI pictures, and refs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pageImages, linksIn, linkedImages, downloadImage, aiPicture, refsIn, swapRefs, imageType, imageSize, jpegOrientation } from '../lib/pictures.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);

test('a page\'s images: largest srcset, preview image, backgrounds; no SVGs, icons, tiny or data images', () => {
  const html = `<meta property="og:image" content="/og.jpg">
    <img src="/a-small.jpg" srcset="/a-small.jpg 400w, /a-large.jpg 1600w" alt="Team &amp; tablet">
    <img src="/logo.svg" alt="Logo"><img src="/dot.png" width="1" height="1"><img src="data:image/png;base64,xx">
    <img data-src="https://cdn.example.com/b.webp" alt='Screen'>
    <div style="background-image: url('/bg.jpg')"></div><img src="/favicon.png">`;
  assert.deepEqual(pageImages(html, 'https://example.com/p/'), [
    { url: 'https://example.com/og.jpg', alt: 'Page preview image' },
    { url: 'https://example.com/a-large.jpg', alt: 'Team & tablet' },
    { url: 'https://cdn.example.com/b.webp', alt: 'Screen' },
    { url: 'https://example.com/bg.jpg', alt: '' },
  ]);
});

test('links in a request: https only, at most 5, without trailing punctuation', () => {
  assert.deepEqual(linksIn('Use https://example.com/a, and http://example.com/b and https://example.com/a.'), ['https://example.com/a']);
});

test('linked pages give numbered images; pages that fail are listed', async () => {
  const get = async (url) => {
    if (url.endsWith('/bad')) throw new Error('The address answered 404.');
    return { buffer: Buffer.from('<img src="/one.jpg" alt="One"><img src="/two.jpg">'), type: 'text/html' };
  };
  const out = await linkedImages(['https://example.com/ok', 'https://example.com/bad'], { fetch: get });
  assert.deepEqual(out.images.map((x) => [x.id, x.url]), [['w1', 'https://example.com/one.jpg'], ['w2', 'https://example.com/two.jpg']]);
  assert.equal(out.failed[0].url, 'https://example.com/bad');
});

test('a download must be a PNG, JPEG or WebP', async () => {
  const ok = await downloadImage('https://example.com/i/pic.png', { fetch: async () => ({ buffer: PNG }) });
  assert.equal(ok.mime, 'image/png');
  assert.equal(ok.name, 'pic.png');
  await assert.rejects(downloadImage('https://example.com/x.png', { fetch: async () => ({ buffer: Buffer.from('<svg></svg>') }) }), /not a PNG/);
  assert.equal(imageType(Buffer.from('GIF89a')), '');
});

test('an AI picture asks OpenAI for the shape and says no text or logos', async () => {
  let sent;
  const f = async (url, opts) => { sent = { url, body: JSON.parse(opts.body), auth: opts.headers.Authorization }; return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('jpg').toString('base64') }] })); };
  const pic = await aiPicture({ key: 'k', model: 'gpt-image-2', quality: 'medium', prompt: 'A team around a laptop', shape: 'tall', color: '#123456', fetch: f });
  assert.equal(sent.url, 'https://api.openai.com/v1/images/generations');
  assert.equal(sent.body.size, '1024x1536');
  assert.match(sent.body.prompt, /A team around a laptop[\s\S]*#123456[\s\S]*No text/);
  assert.equal(sent.auth, 'Bearer k');
  assert.equal(pic.buffer.toString(), 'jpg');
  await assert.rejects(aiPicture({ key: 'k', model: 'm', quality: 'low', prompt: 'x', fetch: async () => new Response('{"error":{"message":"blocked"}}', { status: 400 }) }), /blocked/);
});

test('picture refs are found anywhere in a page and swapped for file ids or removed', () => {
  const page = { root: { props: { bg_image: 'ai:1' } }, content: [{ type: 'image', props: { id: 'i', image: 'web:w2', alt: 'web:w2 is text here' } }, { type: 'logos', props: { items: [{ image: 'web:w9', name: 'Acme' }] } }] };
  assert.deepEqual(refsIn(page).sort(), ['ai:1', 'web:w2', 'web:w9']);
  const out = swapRefs(page, { 'web:w2': 'f1', 'ai:1': 'f2' });
  assert.equal(out.content[0].props.image, 'f1');
  assert.equal(out.root.props.bg_image, 'f2');
  assert.equal(out.content[1].props.items[0].image, undefined);
  assert.equal(out.content[0].props.alt, 'web:w2 is text here');
});

test('an image\'s size from its first bytes: PNG, JPEG and the three kinds of WebP', () => {
  const png = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png); png.writeUInt32BE(2325, 16); png.writeUInt32BE(1744, 20);
  assert.deepEqual(imageSize(png), { w: 2325, h: 1744 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 11, 8, 0x02, 0xd0, 0x05, 0x00, 3, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { w: 1280, h: 720 });
  const riff = (chunk) => { const b = Buffer.alloc(32); b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write(chunk, 12, 'latin1'); return b; };
  const lossy = riff('VP8 '); lossy.writeUInt16LE(640, 26); lossy.writeUInt16LE(480, 28);
  assert.deepEqual(imageSize(lossy), { w: 640, h: 480 });
  const lossless = riff('VP8L'); lossless.writeUInt32LE((99) | (49 << 14), 21);
  assert.deepEqual(imageSize(lossless), { w: 100, h: 50 });
  const ext = riff('VP8X'); ext.writeUIntLE(1999, 24, 3); ext.writeUIntLE(999, 27, 3);
  assert.deepEqual(imageSize(ext), { w: 2000, h: 1000 });
  assert.equal(imageSize(Buffer.from('%PDF-1.4')), null);
  assert.equal(imageSize(png.subarray(0, 18)), null, 'cut short');
});

test('a JPEG\'s EXIF orientation, 1 without EXIF', () => {
  const exif = (le, o) => {
    const tiff = Buffer.alloc(26);
    tiff.write(le ? 'II' : 'MM', 0, 'latin1');
    const w16 = (v, at) => (le ? tiff.writeUInt16LE(v, at) : tiff.writeUInt16BE(v, at));
    const w32 = (v, at) => (le ? tiff.writeUInt32LE(v, at) : tiff.writeUInt32BE(v, at));
    w16(42, 2); w32(8, 4); w16(1, 8); w16(0x0112, 10); w16(3, 12); w32(1, 14); w16(o, 18);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const len = Buffer.alloc(2); len.writeUInt16BE(body.length + 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, body, Buffer.from([0xff, 0xda, 0, 2])]);
  };
  assert.equal(jpegOrientation(exif(true, 6)), 6);
  assert.equal(jpegOrientation(exif(false, 8)), 8);
  assert.equal(jpegOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda, 0, 2])), 1);
});
