// A small PostgreSQL client for read-only queries: one connection per query,
// SCRAM-SHA-256 or md5 sign-in, the simple query protocol, rows as objects of
// strings (null for NULL). Arrays and other types come back as Postgres text.

import net from 'node:net';
import crypto from 'node:crypto';

const int32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])]);
const msg = (type, body) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha = (data) => crypto.createHash('sha256').update(data).digest();
const xor = (a, b) => Buffer.from(a.map((x, i) => x ^ b[i]));

// SCRAM-SHA-256 (RFC 5802/7677): the client's final message and the
// signature the server must send back.
export function scramFinal(password, clientNonce, clientFirstBare, serverFirst) {
  const attrs = Object.fromEntries(serverFirst.split(',').map((x) => [x[0], x.slice(2)]));
  if (!attrs.r || !attrs.r.startsWith(clientNonce)) throw new Error('Postgres: bad SCRAM nonce');
  const salted = crypto.pbkdf2Sync(password.normalize('NFKC'), Buffer.from(attrs.s, 'base64'), Number(attrs.i), 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const withoutProof = `c=biws,r=${attrs.r}`;
  const auth = `${clientFirstBare},${serverFirst},${withoutProof}`;
  const proof = xor(clientKey, hmac(sha(clientKey), auth)).toString('base64');
  const serverSig = hmac(hmac(salted, 'Server Key'), auth).toString('base64');
  return { message: `${withoutProof},p=${proof}`, serverSig };
}

export function makePg({ host, port = 5432, user, password = '', database, connect = net.connect, timeoutMs = 10000 }) {
  if (!host || !user || !database) return null;

  async function query(sql) {
    const socket = connect({ host, port });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Postgres timed out')));
    let buf = Buffer.alloc(0);
    let wake = null;
    let failed = null;
    socket.on('data', (d) => { buf = Buffer.concat([buf, d]); if (wake) { const w = wake; wake = null; w(); } });
    socket.on('error', (e) => { failed = e; if (wake) { const w = wake; wake = null; w(); } });
    socket.on('close', () => { failed = failed || new Error('Postgres closed the connection'); if (wake) { const w = wake; wake = null; w(); } });
    // The next whole message from the server: { type, body }.
    const next = async () => {
      for (;;) {
        if (buf.length >= 5) {
          const len = buf.readInt32BE(1);
          if (buf.length >= len + 1) {
            const out = { type: String.fromCharCode(buf[0]), body: buf.subarray(5, len + 1) };
            buf = buf.subarray(len + 1);
            return out;
          }
        }
        if (failed) throw failed;
        await new Promise((res) => { wake = res; });
      }
    };
    const fail = (body) => {
      const fields = {};
      for (const part of body.toString('utf8').split('\0')) if (part) fields[part[0]] = part.slice(1);
      return new Error(`Postgres: ${fields.M || 'error'}`);
    };
    try {
      await new Promise((res, rej) => { socket.once('connect', res); socket.once('error', rej); });
      // The startup message has no type byte: length, protocol 3.0, settings.
      const startup = Buffer.concat([int32(196608), cstr('user'), cstr(user), cstr('database'), cstr(database), Buffer.from([0])]);
      socket.write(Buffer.concat([int32(startup.length + 4), startup]));
      let nonce = '';
      let bare = '';
      let serverSig = '';
      for (;;) {
        const m = await next();
        if (m.type === 'E') throw fail(m.body);
        if (m.type === 'R') {
          const code = m.body.readInt32BE(0);
          if (code === 0) continue;
          if (code === 3) { socket.write(msg('p', cstr(password))); continue; }
          if (code === 5) {
            const salt = m.body.subarray(4, 8);
            const inner = crypto.createHash('md5').update(password + user).digest('hex');
            socket.write(msg('p', cstr('md5' + crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner), salt])).digest('hex'))));
            continue;
          }
          if (code === 10) {
            nonce = crypto.randomBytes(18).toString('base64');
            bare = `n=,r=${nonce}`;
            const first = Buffer.from(`n,,${bare}`);
            socket.write(msg('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(first.length), first])));
            continue;
          }
          if (code === 11) {
            const f = scramFinal(password, nonce, bare, m.body.subarray(4).toString('utf8'));
            serverSig = f.serverSig;
            socket.write(msg('p', Buffer.from(f.message)));
            continue;
          }
          if (code === 12) {
            if (!m.body.subarray(4).toString('utf8').includes(`v=${serverSig}`)) throw new Error('Postgres: the server\'s SCRAM signature is wrong');
            continue;
          }
          throw new Error(`Postgres: sign-in method ${code} isn't supported`);
        }
        if (m.type === 'Z') break;
      }
      socket.write(msg('Q', cstr(sql)));
      let cols = [];
      const rows = [];
      let error = null;
      for (;;) {
        const m = await next();
        if (m.type === 'T') {
          const n = m.body.readInt16BE(0);
          cols = [];
          let at = 2;
          for (let i = 0; i < n; i++) {
            const end = m.body.indexOf(0, at);
            cols.push(m.body.subarray(at, end).toString('utf8'));
            at = end + 1 + 18;
          }
        } else if (m.type === 'D') {
          const n = m.body.readInt16BE(0);
          const row = {};
          let at = 2;
          for (let i = 0; i < n; i++) {
            const len = m.body.readInt32BE(at);
            at += 4;
            row[cols[i]] = len < 0 ? null : m.body.subarray(at, at + len).toString('utf8');
            if (len > 0) at += len;
          }
          rows.push(row);
        } else if (m.type === 'E') error = fail(m.body);
        else if (m.type === 'Z') break;
      }
      socket.write(msg('X', Buffer.alloc(0)));
      if (error) throw error;
      return rows;
    } finally {
      socket.destroy();
    }
  }

  return { query };
}
