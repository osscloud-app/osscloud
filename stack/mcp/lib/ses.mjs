// Email address check with the Amazon SES v2 GetEmailAddressInsights API,
// signed with AWS Signature Version 4. Uses the global fetch (https).

import crypto from 'node:crypto';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();

// SigV4 headers for one request. headers: lowercase names; host is added.
export function sign({ method, host, path, query = '', headers = {}, body = '', region, service, key, secret, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host, 'x-amz-date': amzDate };
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([n, v]) => [n.toLowerCase(), String(v).trim()]));
  const signed = names.join(';');
  const canonical = [method, path, query, names.map((n) => `${n}:${lower[n]}\n`).join(''), signed, sha256(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const k = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', k).update(toSign).digest('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

const verdict = (x) => (x && x.ConfidenceVerdict) || undefined;

// AWS's answer -> { verdict, refuse: reason | null, risky: [reasons] }.
export function judge(body) {
  const mv = (body && body.MailboxValidation) || {};
  const ev = mv.Evaluations || {};
  const v = verdict(mv.IsValid);
  if (!v) throw new Error('AWS gave no verdict');
  let refuse = null;
  if (verdict(ev.IsDisposable) === 'HIGH') refuse = 'throwaway address';
  else if (verdict(ev.IsRandomInput) === 'HIGH') refuse = 'looks made up';
  else if (v === 'LOW') refuse = 'AWS says it is unlikely to be delivered';
  const risky = [];
  if (!refuse && v === 'MEDIUM') risky.push('might not be delivered');
  if (!refuse && verdict(ev.IsRandomInput) === 'MEDIUM') risky.push('might be made up');
  if (!refuse && verdict(ev.IsRoleAddress) === 'HIGH') risky.push('role address (like info@)');
  return { verdict: v, refuse, risky };
}

// makeEmailCheck({ key, secret, region }) -> { check(address), checkMany(addresses) }.
// check throws when AWS can't be reached or refuses the request.
export function makeEmailCheck({ key, secret, region = 'us-east-1', fetch: f = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 3 }) {
  const host = `email.${region}.amazonaws.com`;
  const path = '/v2/email/email-address-insights/';

  async function check(address) {
    const body = JSON.stringify({ EmailAddress: address });
    for (let attempt = 0; ; attempt++) {
      const headers = sign({ method: 'POST', host, path, headers: { 'content-type': 'application/json' }, body, region, service: 'ses', key, secret });
      delete headers.host;
      const res = await f(`https://${host}${path}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      if (res.status === 429 && attempt < retries) { await sleep(500 * 2 ** attempt); continue; }
      if (res.status !== 200) throw new Error(`AWS answered ${res.status}: ${text.slice(0, 200)}`);
      return judge(JSON.parse(text));
    }
  }

  // Checks up to 5 at a time. Each result is a check() answer or { error }.
  async function checkMany(addresses, width = 5) {
    const out = new Array(addresses.length);
    let next = 0;
    const worker = async () => {
      while (next < addresses.length) {
        const i = next++;
        try { out[i] = await check(addresses[i]); } catch (e) { out[i] = { error: e.message }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, addresses.length) }, worker));
    return out;
  }

  return { check, checkMany };
}
