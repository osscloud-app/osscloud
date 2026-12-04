// Bundles JsSIP into ../jssip.js as one script that sets window.JsSIP.
//   cd launcher/phone-lib && npm ci && npm run build
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';

const v = JSON.parse(readFileSync(new URL('./node_modules/jssip/package.json', import.meta.url))).version;
await build({
  stdin: { contents: "import JsSIP from 'jssip'; window.JsSIP = JsSIP;", resolveDir: new URL('.', import.meta.url).pathname },
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  legalComments: 'eof',
  banner: { js: `/* JsSIP ${v} (MIT, jssip.net), bundled by launcher/phone-lib/build.mjs */` },
  define: { 'process.env.NODE_ENV': '"production"' },
  outfile: new URL('../jssip.js', import.meta.url).pathname,
});
// Removes the authors' email addresses that JsSIP's package.json brings in.
const out = new URL('../jssip.js', import.meta.url).pathname;
writeFileSync(out, readFileSync(out, 'utf8').replace(/ ?<[a-z0-9._-]+@aliax\.net>/g, ''));
console.log(`launcher/jssip.js: JsSIP ${v}`);
