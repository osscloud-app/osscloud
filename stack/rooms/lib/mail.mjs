// Email from Deal rooms through the workspace's SMTP server (SMTP_* in
// .env, as the other apps use). STARTTLS when the server offers it; a
// password is only ever sent over TLS. Text and HTML parts, base64 encoded.

import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const clean = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

// The message as SMTP DATA: { from: {name, email}, to: {name, email} or a
// list of them, cc: a list, subject, text, html, replyTo, attachments:
// [{ filename, type, content (a Buffer) }] }.
export function message({ from, to, cc = [], subject, text, html, replyTo, attachments = [] }) {
  const boundary = 'b' + crypto.randomBytes(12).toString('hex');
  const mixed = 'm' + crypto.randomBytes(12).toString('hex');
  const addr = (a) => (a.name ? `${header(clean(a.name))} <${clean(a.email)}>` : `<${clean(a.email)}>`);
  const list = (x) => [].concat(x).map(addr).join(', ');
  const lines = [
    `From: ${addr(from)}`,
    `To: ${list(to)}`,
    ...(cc.length ? [`Cc: ${list(cc)}`] : []),
    ...(replyTo ? [`Reply-To: <${clean(replyTo)}>`] : []),
    `Subject: ${header(clean(subject))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${clean(from.email).split('@')[1] || 'rooms'}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    ...(attachments.length ? [`Content-Type: multipart/mixed; boundary="${mixed}"`, '', `--${mixed}`] : []),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(text)),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(html || text)),
    `--${boundary}--`,
    '',
    ...attachments.flatMap((a) => {
      const name = clean(a.filename).replace(/"/g, '');
      return [`--${mixed}`, `Content-Type: ${clean(a.type || 'application/octet-stream')}; name="${header(name)}"`, `Content-Disposition: attachment; filename="${header(name)}"`, 'Content-Transfer-Encoding: base64', '', wrap76(Buffer.from(a.content).toString('base64'))];
    }),
    ...(attachments.length ? [`--${mixed}--`, ''] : []),
  ];
  return lines.join('\r\n');
}

export function makeMail(env, { log = () => {}, connect = net.connect, upgrade = tls.connect } = {}) {
  const host = env.SMTP_HOST || '';
  if (!host) return null;
  const port = Number(env.SMTP_PORT || 587);
  const user = env.SMTP_USER || '';
  const pass = env.SMTP_PASSWORD || '';
  const from = { email: env.SMTP_FROM || `no-reply@${host}`, name: env.SMTP_FROM_NAME || '' };

  function talk(socket) {
    let buf = '';
    let waiting = null;
    const onData = (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\r\n');
      // A reply is complete at a line "NNN text" (not "NNN-text").
      const done = lines.findIndex((l) => /^\d{3} /.test(l));
      if (done >= 0 && waiting) {
        const reply = lines.slice(0, done + 1);
        buf = lines.slice(done + 1).join('\r\n');
        const w = waiting; waiting = null;
        w({ code: Number(reply[done].slice(0, 3)), lines: reply });
      }
    };
    socket.on('data', onData);
    return {
      read: () => new Promise((resolve, reject) => { waiting = resolve; socket.once('error', reject); if (buf) onData(Buffer.alloc(0)); }),
      off: () => socket.off('data', onData),
    };
  }

  async function step(io, socket, line, ok) {
    if (line !== null) socket.write(line + '\r\n');
    const r = await io.read();
    if (!ok.includes(r.code)) throw new Error(`SMTP ${line ? line.split(' ')[0] : 'greeting'}: ${r.lines.join(' ').slice(0, 200)}`);
    return r;
  }

  return {
    from,
    // `logAs` replaces the subject in the log (for subjects holding a code).
    // bcc gets the message without being named in it.
    async send({ to, cc = [], bcc = [], subject, text, html, replyTo, fromName, logAs = '', attachments = [] }) {
      let socket = connect({ host, port });
      await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
      socket.setTimeout(30000, () => socket.destroy(new Error('SMTP timed out')));
      try {
        let io = talk(socket);
        const name = os.hostname() || 'rooms';
        await step(io, socket, null, [220]);
        let hello = await step(io, socket, `EHLO ${name}`, [250]);
        let secure = false;
        if (hello.lines.some((l) => /STARTTLS/i.test(l))) {
          await step(io, socket, 'STARTTLS', [220]);
          io.off();
          socket = upgrade({ socket, servername: host });
          await new Promise((resolve, reject) => { socket.once('secureConnect', resolve); socket.once('error', reject); });
          io = talk(socket);
          secure = true;
          hello = await step(io, socket, `EHLO ${name}`, [250]);
        }
        if (user) {
          if (!secure) throw new Error('SMTP: the server offers no TLS, so the password isn\'t sent');
          await step(io, socket, 'AUTH LOGIN', [334]);
          await step(io, socket, b64(user), [334]);
          await step(io, socket, b64(pass), [235]);
        }
        await step(io, socket, `MAIL FROM:<${clean(from.email)}>`, [250]);
        for (const a of [...[].concat(to), ...cc, ...bcc]) await step(io, socket, `RCPT TO:<${clean(a.email)}>`, [250, 251]);
        await step(io, socket, 'DATA', [354]);
        await step(io, socket, `${message({ from: fromName ? { ...from, name: fromName } : from, to, cc, subject, text, html, replyTo, attachments })}\r\n.`, [250]);
        socket.write('QUIT\r\n');
      } finally {
        socket.end();
      }
      log(`mail to ${[...[].concat(to), ...cc].map((a) => a.email).join(', ')}: ${logAs || clean(subject).slice(0, 80)}`);
    },
  };
}
