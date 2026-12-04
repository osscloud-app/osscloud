// Each person's Appearance (auto, light or dark) for the staff pages, kept
// in <dir>/appearance.json as { email: { mode, at } }. A choice older than
// the one kept is ignored.

import fs from 'node:fs';
import path from 'node:path';
import { ContentError } from './blocks.mjs';
import { writeJson } from './files.mjs';

export const MODES = ['auto', 'light', 'dark'];

export function makeAppearance({ dir }) {
  const file = path.join(dir, 'appearance.json');
  const read = () => {
    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return d && typeof d === 'object' ? d : {}; } catch { return {}; }
  };
  return {
    // The person's mode, or null when none is kept.
    get(email) {
      const r = read()[String(email).toLowerCase()];
      return r && MODES.includes(r.mode) ? r.mode : null;
    },
    // Keeps { mode, at } unless a newer one is kept; returns the mode kept.
    set(email, { mode, at } = {}) {
      if (!MODES.includes(mode)) throw new ContentError('mode must be auto, light or dark');
      if (!Number.isSafeInteger(at) || at < 0) throw new ContentError('at must be a time in seconds');
      const all = read();
      const key = String(email).toLowerCase();
      const cur = all[key];
      if (cur && Number.isSafeInteger(cur.at) && cur.at > at && MODES.includes(cur.mode)) return cur.mode;
      all[key] = { mode, at };
      writeJson(file, all);
      return mode;
    },
  };
}
