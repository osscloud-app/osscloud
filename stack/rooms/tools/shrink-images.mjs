// Converts the PNG and JPEG images stored for rooms and templates to WebP,
// at most 2000 pixels on the longest side, under the same file names.
// Lists what it would do; with --apply it replaces each file that gets at
// least 20% smaller and keeps the original under DATA_DIR/image-originals.
// Needs cwebp. Run by scripts/shrink-room-images.sh.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { imageType, imageSize, jpegOrientation } from '../lib/pictures.mjs';

const MAX_SIDE = 2000;
const QUALITY = '85';
const DATA = process.env.DATA_DIR || '/data';
const apply = process.argv.includes('--apply');
const keep = path.join(DATA, 'image-originals');

// The stored files that may be images: rooms' files and templates' files.
function candidates() {
  const out = [];
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  for (const r of list(path.join(DATA, 'rooms'))) for (const f of list(path.join(DATA, 'rooms', r, 'files'))) out.push(path.join(DATA, 'rooms', r, 'files', f));
  for (const t of list(path.join(DATA, 'templates'))) for (const f of list(path.join(DATA, 'templates', t))) out.push(path.join(DATA, 'templates', t, f));
  return out.filter((p) => !path.basename(p).includes('.'));
}

function headOf(p, n = 256 * 1024) {
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.alloc(n);
  const got = fs.readSync(fd, buf, 0, n, 0);
  fs.closeSync(fd);
  return buf.subarray(0, got);
}

const kb = (n) => `${Math.round(n / 1024)} KB`;
let before = 0;
let after = 0;
let changed = 0;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shrink-'));
for (const p of candidates()) {
  const st = fs.statSync(p);
  if (!st.isFile()) continue;
  const head = headOf(p);
  const type = imageType(head.subarray(0, 16));
  if (type !== 'image/png' && type !== 'image/jpeg') continue;
  const rel = path.relative(DATA, p);
  const dims = imageSize(head);
  if (!dims) { console.log(`skip ${rel}: size unreadable`); continue; }
  if (type === 'image/jpeg' && jpegOrientation(head) !== 1) { console.log(`skip ${rel}: rotated JPEG`); continue; }
  const k = Math.min(1, MAX_SIDE / Math.max(dims.w, dims.h));
  const w = Math.round(dims.w * k);
  const h = Math.round(dims.h * k);
  const tmp = path.join(tmpDir, 'out.webp');
  try {
    execFileSync('cwebp', ['-quiet', '-q', QUALITY, '-metadata', 'none', ...(k < 1 ? ['-resize', String(w), String(h)] : []), p, '-o', tmp]);
  } catch (e) { console.log(`skip ${rel}: cwebp failed (${String(e.stderr || e.message).trim()})`); continue; }
  const size = fs.statSync(tmp).size;
  const worth = size <= st.size * 0.8;
  console.log(`${worth ? (apply ? 'done' : 'would') : 'keep'} ${rel}: ${type.slice(6)} ${dims.w}x${dims.h} ${kb(st.size)} -> webp ${w}x${h} ${kb(size)}`);
  before += st.size;
  if (!worth) { after += st.size; continue; }
  after += size;
  changed += 1;
  if (!apply) continue;
  const saved = path.join(keep, rel);
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.copyFileSync(p, saved);
  const next = `${p}.part`;
  fs.copyFileSync(tmp, next);
  if (process.getuid() === 0) fs.chownSync(next, st.uid, st.gid);
  fs.chmodSync(next, st.mode & 0o777);
  fs.renameSync(next, p);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`${changed} image(s) ${apply ? 'converted' : 'to convert'}: ${kb(before)} -> ${kb(after)}${apply && changed ? `; originals in ${keep}` : ''}`);
