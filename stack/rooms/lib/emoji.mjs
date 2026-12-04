// Emoji shortcodes (":thumbsup:", as Chat writes them) turned into emoji,
// from the list the build makes (public/emoji.json). Unknown codes stay.

import fs from 'node:fs';

let names = null;
let chars = null;
function load() {
  if (names) return names;
  names = new Map();
  chars = new Map();
  try {
    const groups = JSON.parse(fs.readFileSync(new URL('../public/emoji.json', import.meta.url), 'utf8'));
    for (const [, list] of groups) {
      for (const [ch, n] of list) {
        for (const name of n.split(' ')) if (!names.has(name)) names.set(name, ch);
        if (!chars.has(ch)) chars.set(ch, n.split(' ')[0]);
      }
    }
  } catch { /* no list: codes stay as written */ }
  return names;
}

export function emojify(text) {
  const map = load();
  return String(text || '').replace(/:([a-z0-9_+-]{1,40}):/gi, (all, name) => map.get(name.toLowerCase()) || all);
}

// An emoji's Chat name ("+1" for 👍), and the emoji for a Chat name.
export function nameOf(ch) { load(); return chars.get(ch) || chars.get(String(ch).replace(/\uFE0F/g, '')) || ''; }
export function charOf(name) { return load().get(String(name || '').toLowerCase()) || ''; }
