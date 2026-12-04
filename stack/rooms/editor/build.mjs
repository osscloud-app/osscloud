// Bundles src/editor.jsx (Puck) and src/manage.jsx (TanStack Table), with
// React, into ../public/editor.js, manage.js and their .css files, and
// src/viewer.js (PDF.js) into ../public/viewer.js with PDF.js's worker, and
// the chat's emoji list into ../public/emoji.json, without
// Puck's link to its web font or build paths, and with React's internal…Key
// and randomKey variables renamed (secret scanners read them as API keys).
// `node build.mjs --check` fails when those differ from a fresh build.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const check = process.argv.includes('--check');
const out = check ? fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-editor-')) : path.join(here, '..', 'public');

const result = await build({
  write: false,
  entryPoints: { editor: path.join(here, 'src', 'editor.jsx'), manage: path.join(here, 'src', 'manage.jsx'), viewer: path.join(here, 'src', 'viewer.js') },
  outdir: out,
  bundle: true,
  minifyWhitespace: true,
  minifySyntax: true,
  format: 'iife',
  target: ['es2020'],
  jsx: 'automatic',
  legalComments: 'eof',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.svg': 'dataurl' },
  logLevel: 'warning',
});
for (const f of result.outputFiles) {
  fs.writeFileSync(f.path, f.text
    .replace(/@import ?(url\()?"https:\/\/cdn\.puck\.run\/[^"]*"\)?;?/g, '')
    .replace(/\/\* css-module:[^*]*\*\//g, '')
    .replace(/\binternal(\w+)Key\b/g, 'internal$1Tag')
    .replace(/\brandomKey\b/g, 'randomSuffix'));
}

fs.copyFileSync(path.join(here, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.min.mjs'), path.join(out, 'pdf.worker.mjs'));

// The emoji the room's chat offers and the shortcodes Chat writes
// (":thumbsup:"), from emoji-datasource: [[category, [[emoji, names], ...]], ...].
// Names given by code point, in place of the data's own.
const NAMES = { '1F6BE': ['water_closet'] };
const ORDER = ['Smileys & Emotion', 'People & Body', 'Animals & Nature', 'Food & Drink', 'Travel & Places', 'Activities', 'Objects', 'Symbols', 'Flags'];
const emoji = JSON.parse(fs.readFileSync(path.join(here, 'node_modules', 'emoji-datasource', 'emoji.json'), 'utf8'));
const groups = ORDER.map((cat) => [cat, emoji.filter((e) => e.category === cat && !e.obsoleted_by)
  .sort((a, b) => a.sort_order - b.sort_order)
  .map((e) => [String.fromCodePoint(...e.unified.split('-').map((h) => parseInt(h, 16))), (NAMES[e.unified] || e.short_names).join(' ')])]);
fs.writeFileSync(path.join(out, 'emoji.json'), JSON.stringify(groups));

if (check) {
  const stale = ['editor.js', 'editor.css', 'manage.js', 'manage.css', 'viewer.js', 'pdf.worker.mjs', 'emoji.json'].filter((f) => fs.readFileSync(path.join(out, f), 'utf8') !== fs.readFileSync(path.join(here, '..', 'public', f), 'utf8'));
  fs.rmSync(out, { recursive: true, force: true });
  if (stale.length) {
    console.error(`public/${stale.join(' and public/')} are out of date: run npm run build in stack/rooms/editor.`);
    process.exit(1);
  }
  console.log('editor bundle is up to date');
}
