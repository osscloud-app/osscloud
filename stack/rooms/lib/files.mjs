// Saving JSON files safely: written to a temporary file, flushed to disk,
// then put in place, so a crash leaves the old file or the new one.

import fs from 'node:fs';

export function writeJson(file, data, { pretty = true } = {}) {
  writeFileSafe(file, JSON.stringify(data, null, pretty ? 2 : 0) + '\n');
}

// Bytes or text saved the same way; the temporary file is removed if it fails.
export function writeFileSafe(file, buf) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, buf);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// Whether a file is there and starts like a PDF.
export function isPdf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(5);
    return fs.readSync(fd, b, 0, 5, 0) === 5 && b.toString() === '%PDF-';
  } catch { return false; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
