// Cleans rich text HTML from the editor down to an allow-list: paragraphs,
// line breaks, bold, italic, underline, strike, links (https, mailto, tel or
// #), lists, h2–h4, quotes and code. Other tags are removed (script, style and
// the like with their contents), no attributes are kept except a link's href,
// open tags are closed, and text is escaped.

const KEEP = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'blockquote', 'code']);
const DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'noscript', 'textarea', 'title', 'select', 'xmp', 'noembed', 'noframes', 'plaintext']);
const TAG = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

const escText = (t) => t
  .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const escAttr = (t) => String(t).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function href(attrs) {
  const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs || '');
  if (!m) return '';
  const v = (m[1] ?? m[2] ?? m[3] ?? '').replace(/&amp;/g, '&').trim();
  if (/[\u0000-\u001f\u007f\s]/.test(v.replace(/ /g, ''))) return '';
  return /^(https:\/\/|mailto:|tel:|#)/i.test(v) && v.length <= 500 ? v : '';
}

export function cleanRich(html) {
  const s = String(html ?? '');
  let out = '';
  let at = 0;
  let skip = null;
  const open = [];
  TAG.lastIndex = 0;
  for (let m = TAG.exec(s); m; m = TAG.exec(s)) {
    if (!skip) out += escText(s.slice(at, m.index));
    at = TAG.lastIndex;
    if (!m[2]) continue;
    const close = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (skip) { if (close && tag === skip) skip = null; continue; }
    if (DROP.has(tag)) { if (!close) skip = tag; continue; }
    if (!KEEP.has(tag)) continue;
    if (tag === 'br') { if (!close) out += '<br>'; continue; }
    if (close) {
      const i = open.lastIndexOf(tag);
      if (i < 0) continue;
      while (open.length > i) out += `</${open.pop()}>`;
      continue;
    }
    if (tag === 'a') {
      const h = href(m[3]);
      out += h ? `<a href="${escAttr(h)}"${/^https:/i.test(h) ? ' target="_blank" rel="noopener"' : ''}>` : '<a>';
    } else {
      out += `<${tag}>`;
    }
    open.push(tag);
  }
  if (!skip) out += escText(s.slice(at));
  while (open.length) out += `</${open.pop()}>`;
  return out;
}

// The visible text of cleaned rich text, for labels.
export const richText = (html) => String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
