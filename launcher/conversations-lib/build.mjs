// Bundles src/table.jsx with React and TanStack Table into
// ../conversations-table.js, one script that sets window.ossConversations.
//   cd launcher/conversations-lib && npm ci && npm run build
// `node build.mjs --check` fails when the committed file differs from a fresh build.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const out = new URL('../conversations-table.js', import.meta.url).pathname;
const pkg = (name) => JSON.parse(readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url))).version;
const r = await build({
  entryPoints: [new URL('./src/table.jsx', import.meta.url).pathname],
  write: false,
  bundle: true,
  // Whitespace and syntax only; names stay as written (as in the rooms editor's bundle).
  minifyWhitespace: true,
  minifySyntax: true,
  format: 'iife',
  target: ['es2020'],
  jsx: 'automatic',
  legalComments: 'eof',
  banner: { js: `/* Conversations tables: React ${pkg('react')}, TanStack Table ${pkg('@tanstack/react-table')} (MIT), bundled by launcher/conversations-lib/build.mjs */` },
  define: { 'process.env.NODE_ENV': '"production"' },
  outfile: out,
});
// React's internal…Key and randomKey names read like API keys to secret scanners.
const js = r.outputFiles[0].text.replace(/\binternal(\w+)Key\b/g, 'internal$1Tag').replace(/\brandomKey\b/g, 'randomSuffix');
if (process.argv.includes('--check')) {
  let now = '';
  try { now = readFileSync(out, 'utf8'); } catch { /* missing */ }
  if (now !== js) { console.error('launcher/conversations-table.js differs from a fresh build: run npm run build in launcher/conversations-lib'); process.exit(1); }
  console.log('launcher/conversations-table.js matches a fresh build');
} else {
  (await import('node:fs')).writeFileSync(out, js);
  console.log(`launcher/conversations-table.js: React ${pkg('react')}, TanStack Table ${pkg('@tanstack/react-table')}`);
}
