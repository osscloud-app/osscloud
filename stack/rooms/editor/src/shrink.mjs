// Shrinks an image File in the browser before upload: at most MAX_SIDE
// pixels on its longest side, saved as WebP (or JPEG/PNG where the browser
// can't write WebP). Returns the original when that is already smaller.

export const MAX_SIDE = 2000;
const QUALITY = 0.85;

// The size an image of w×h is drawn at, its longest side at most `max`.
export function fitSize(w, h, max = MAX_SIDE) {
  const k = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

// A file name with another extension.
export const renamed = (name, ext) => `${String(name || 'image').replace(/\.[^.]+$/, '')}.${ext}`;

const blobOf = (canvas, type, quality) => new Promise((ok) => canvas.toBlob(ok, type, quality));

// Whether any pixel of the canvas is see-through.
function hasAlpha(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

export async function shrinkImage(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { return file; }
  // A WebP that fits is kept as it is.
  if (file.type === 'image/webp' && Math.max(bmp.width, bmp.height) <= MAX_SIDE) { bmp.close(); return file; }
  const { w, h } = fitSize(bmp.width, bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  let out = await blobOf(canvas, 'image/webp', QUALITY);
  if (!out || out.type !== 'image/webp') {
    const type = file.type === 'image/jpeg' || !hasAlpha(ctx, w, h) ? 'image/jpeg' : 'image/png';
    out = await blobOf(canvas, type, QUALITY);
  }
  if (!out || out.size >= file.size) return file;
  const ext = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' }[out.type];
  return new File([out], renamed(file.name, ext), { type: out.type, lastModified: file.lastModified });
}
