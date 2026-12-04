// The workspace's proof library: customer quotes, numbers, logos and short
// stories the sales team reuses across rooms. Each room gets its own copy of
// what it uses (logos become the room's image files), so editing the library
// never changes a room that's already been sent.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ContentError } from './blocks.mjs';
import { writeJson } from './files.mjs';

const KINDS = {
  quote: { text: 600, by: 100, company: 100 },
  stat: { value: 20, label: 80 },
  logo: { name: 80 },
  story: { title: 120, text: 1000, url: 300 },
};
const clip = (v, n) => String(v || '').replace(/\r/g, '').trim().slice(0, n);

export function makeLibrary({ dir, now = () => new Date() }) {
  const root = path.join(dir, 'library');
  const files = path.join(root, 'files');
  fs.mkdirSync(files, { recursive: true });
  const index = path.join(root, 'items.json');
  // A library file that can't be read is never written over: changes are refused.
  let broken = false;
  const read = () => {
    if (!fs.existsSync(index)) return [];
    try { broken = false; return JSON.parse(fs.readFileSync(index, 'utf8')); } catch { broken = true; return []; }
  };
  const write = (items) => {
    if (broken) throw new ContentError('The library file can\'t be read, so it isn\'t changed. Ask an admin to check rooms_data/library/items.json.');
    writeJson(index, items);
  };

  const api = {
    list() { return read(); },
    get(id) { return read().find((x) => x.id === id) || null; },
    filePath(id) { return path.join(files, String(id).replace(/[^a-z0-9]/g, '')); },

    add(d, by, image = null) {
      const kind = String(d.kind || '');
      const shape = KINDS[kind];
      if (!shape) throw new ContentError('A library item is a quote, a stat, a logo or a story.');
      const item = { id: crypto.randomBytes(5).toString('hex'), kind, added_at: now().toISOString(), added_by: by };
      for (const [k, max] of Object.entries(shape)) item[k] = clip(d[k], max);
      if (kind === 'quote' && !item.text) throw new ContentError('Add the quote\'s words.');
      if (kind === 'stat' && (!item.value || !item.label)) throw new ContentError('A stat needs a number and what it counts.');
      if (kind === 'story' && !item.title) throw new ContentError('A story needs a title.');
      if (kind === 'story' && item.url && !/^https:\/\//.test(item.url)) throw new ContentError('A story\'s link must start with https://');
      if (kind === 'logo') {
        if (!image) throw new ContentError('A logo needs its image.');
        if (!item.name) throw new ContentError('Give the logo\'s company name.');
        fs.writeFileSync(api.filePath(item.id), image.buffer, { mode: 0o600 });
        item.mime = image.mime;
        item.size = image.buffer.length;
      }
      const items = read();
      if (items.length >= 500) throw new ContentError('The library is full (500 items).');
      items.push(item);
      write(items);
      return item;
    },

    remove(id) {
      const items = read();
      const i = items.findIndex((x) => x.id === id);
      if (i < 0) throw new ContentError('There\'s no such library item.');
      const [gone] = items.splice(i, 1);
      write(items);
      if (gone.kind === 'logo') fs.rmSync(api.filePath(gone.id), { force: true });
      return gone;
    },

    // Blocks for a room from these items: one Quote block per quote, one
    // Stats block for the stats, one Logos block for the logos, a Card per
    // story. `addLogo(item)` copies a logo into the room and gives its file id.
    async blocks(ids, addLogo) {
      const picked = read().filter((x) => ids.includes(x.id));
      const out = [];
      for (const q of picked.filter((x) => x.kind === 'quote')) out.push({ type: 'quote', props: { quote: q.text, by: [q.by, q.company].filter(Boolean).join(', '), label: 'What customers say', style: 'light' } });
      const stats = picked.filter((x) => x.kind === 'stat').slice(0, 6);
      if (stats.length) out.push({ type: 'stats', props: { items: stats.map((s) => ({ value: s.value, label: s.label })) } });
      const logos = picked.filter((x) => x.kind === 'logo').slice(0, 12);
      if (logos.length) {
        const items = [];
        for (const l of logos) items.push({ image: await addLogo(l), name: l.name });
        out.push({ type: 'logos', props: { title: 'Teams like yours use us', items, grey: true } });
      }
      for (const s of picked.filter((x) => x.kind === 'story')) out.push({ type: 'card', props: { title: s.title, text: s.text, ...(s.url ? { url: s.url, link_text: 'Read the story' } : {}), style: 'shadow' } });
      return out;
    },

    // What Claude may use in the AI tab: the words exactly as written, and
    // logos as "lib:<id>" image references.
    forAi() {
      return read().map((x) => (x.kind === 'logo' ? { id: x.id, kind: x.kind, name: x.name, use_as: `lib:${x.id}` } : { ...x, added_at: undefined, added_by: undefined }));
    },
  };
  return api;
}
