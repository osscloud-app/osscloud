// Downloads a file from a public https address (pages and images for the AI tab):
// only https, only hosts that resolve to public internet addresses (checked
// again on each redirect, and the connection goes to the checked address),
// at most `maxBytes`, within `timeout`. Links on one of the workspace's own
// hosts, on a listed path, go over http to that app on the workspace network.

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const v4 = (a) => a.split('.').map(Number);
function privateV4(a) {
  const [x, y] = v4(a);
  return x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254)
    || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 192 && y === 0) || (x === 198 && (y === 18 || y === 19));
}
export function privateAddress(addr) {
  if (net.isIPv4(addr)) return privateV4(addr);
  const a = addr.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a) || /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return privateV4(mapped[1]);
  return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || /^::ffff:/.test(a) || /^2001:db8:/.test(a);
}

async function publicAddress(host) {
  if (net.isIP(host)) {
    if (privateAddress(host)) throw new Error('That address is on a private network.');
    return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  const all = await dns.promises.lookup(host, { all: true });
  if (!all.length || all.some((x) => privateAddress(x.address))) throw new Error('That address is on a private network.');
  return all[0];
}

// A download's file name: from Content-Disposition, else the address's last
// part; left as it is when it isn't valid percent-encoding.
export function fileName(disposition, pathname) {
  const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(disposition || ''));
  const raw = (named && named[1]) || String(pathname || '').split('/').pop() || 'file';
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// The workspace's own hosts whose public files can be fetched: each host, the
// app it is served by, and the paths allowed there.
export function ownHosts(env) {
  const list = [];
  if (env.MKT_HOST) {
    list.push({ host: env.MKT_HOST, base: 'http://mautic-web:80', paths: [/^\/asset\/(?!\.+$)[\w:.-]+$/, /^\/media\/(?:files|images)\/(?!\.+$)[\w.-]+$/] });
  }
  return list;
}

// The own-host entry a URL matches: same host, default port, allowed path.
export function ownRoute(url, own = []) {
  if (url.port) return null;
  const host = url.hostname.toLowerCase();
  return own.find((o) => String(o.host || '').toLowerCase() === host && o.paths.some((p) => p.test(url.pathname))) || null;
}

export async function fetchPublic(link, { maxBytes = 30 * 1024 * 1024, timeout = 60000, redirects = 3, own = [] } = {}) {
  let url;
  try { url = new URL(link); } catch { throw new Error('That isn\'t a web address.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use an https:// address.');
  const route = ownRoute(url, own);
  const ip = route ? null : await publicAddress(url.hostname);
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': 'deal-rooms-fetch', Accept: '*/*' };
    const onResponse = (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects.'));
        return resolve(fetchPublic(new URL(res.headers.location, url).href, { maxBytes, timeout, redirects: redirects - 1, own }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`The address answered ${res.statusCode}.`)); }
      if (Number(res.headers['content-length'] || 0) > maxBytes) { res.destroy(); return reject(new Error(`That file is over ${Math.round(maxBytes / 1024 / 1024)} MB.`)); }
      const chunks = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > maxBytes) { res.destroy(); reject(new Error(`That file is over ${Math.round(maxBytes / 1024 / 1024)} MB.`)); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const name = fileName(res.headers['content-disposition'], url.pathname);
        resolve({ buffer: Buffer.concat(chunks), type: String(res.headers['content-type'] || '').split(';')[0], name });
      });
      res.on('error', reject);
    };
    let req;
    if (route) {
      const base = new URL(route.base);
      req = http.request({
        method: 'GET', timeout, host: base.hostname, port: base.port || 80, path: url.pathname + url.search,
        headers: { ...headers, Host: url.hostname, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': url.hostname },
      }, onResponse);
    } else {
      req = https.request(url, {
        method: 'GET', timeout, headers,
        lookup: (_h, o, cb) => (o && o.all ? cb(null, [{ address: ip.address, family: ip.family }]) : cb(null, ip.address, ip.family)),
      }, onResponse);
    }
    req.on('timeout', () => req.destroy(new Error('The download took too long.')));
    req.on('error', reject);
    req.end();
  });
}
