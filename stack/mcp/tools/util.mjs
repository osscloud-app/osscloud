// Small helpers shared by the tools.

// A failure whose message is safe and useful to show in the chat.
export function fail(message) {
  const e = new Error(message);
  e.userMessage = message;
  return e;
}

// The AI app the person signed in from, such as "Claude" or "ChatGPT".
export const via = (ctx) => ctx.user.via || 'the assistant';

// Who a change was made for, added to every note, comment and draft the
// assistant writes (apps see the service account as the author). In
// parentheses, not <...>: Invoice Ninja strips anything like an HTML tag.
export const stamp = (ctx) => `via ${via(ctx)} for ${ctx.user.name} (${ctx.user.email})`;

export const clip = (s, n = 1500) => {
  const t = String(s ?? '').replace(/\s+\n/g, '\n').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

// Plain text -> simple HTML paragraphs (for apps whose notes are HTML).
export function html(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return String(text).split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}

// HTML -> readable text (for showing app notes and messages).
export const text = (h) => clip(String(h ?? '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'), 2000);

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');

// HTML -> the plain-text part of an email: paragraphs split by blank lines,
// list items as "- ", web links as "text (url)", no length limit.
export function plainText(h) {
  const s = String(h ?? '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (m, q, href, inner) => {
      const t = decode(inner.replace(/<[^>]+>/g, '')).trim();
      const u = decode(href).trim();
      return !t ? u : t === u || /^(mailto|tel):/i.test(u) ? t : `${t} (${u})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/li>\s*/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h\d|ul|ol|table|tr|blockquote)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  return decode(s).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

export const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));

// Common input-schema pieces.
export const str = (description, maxLength = 200) => ({ type: 'string', description, maxLength });
export const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
export const limit = (max = 20) => int(`How many to return (1-${max})`, 1, max);
