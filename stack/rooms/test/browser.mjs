// Test helpers: a browser opening a room link (its cookie kept by hand) and
// a fake SMTP server that keeps each message.

import net from 'node:net';

const ROOM_COOKIE = /rr_[0-9a-f]+=[0-9a-f]{16}/;

// A browser for the room link at base: enter(email) posts the email and
// keeps the room cookie; go(method, path, body) sends it along.
export function browser(base, link) {
  const tok = link.split('/').pop();
  const b = {
    tok,
    cookie: '',
    url: `${base}/r/${tok}`,
    async go(method, p = '', body) {
      const r = await fetch(`${b.url}${p}`, { method, redirect: 'manual', headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(b.cookie ? { Cookie: b.cookie } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const set = ROOM_COOKIE.exec(String(r.headers.get('set-cookie') || ''));
      if (set) b.cookie = set[0];
      return r;
    },
    async enter(email, tz = 'Europe/Lisbon') {
      const r = await b.go('POST', '/enter', { email, tz });
      return { status: r.status, body: await r.json() };
    },
  };
  return b;
}

// Answers SMTP without TLS or sign-in; each message's raw text goes in mails.
export function fakeSmtp(mails) {
  return net.createServer((c) => {
    let buf = '';
    let inData = false;
    c.write('220 fake\r\n');
    c.on('data', (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          mails.push(buf.slice(0, end));
          buf = buf.slice(end + 5);
          inData = false;
          c.write('250 ok\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (/^EHLO/i.test(line)) c.write('250-fake\r\n250 OK\r\n');
        else if (/^DATA/i.test(line)) { inData = true; c.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) c.end('221 bye\r\n');
        else c.write('250 ok\r\n');
      }
    });
  });
}

// The text of a base64 MIME part's message, decoded (subject lines stay as they are).
export const decoded = (raw) => raw.replace(/\r\n\r\n([A-Za-z0-9+/=\r\n]+?)(?=\r\n--)/g, (_, b) => `\r\n\r\n${Buffer.from(b.replace(/\r\n/g, ''), 'base64').toString('utf8')}`);
