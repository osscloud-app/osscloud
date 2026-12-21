// Makes Mautic's "mautic-api" user (an Administrator with a local password)
// or brings its password and role in line, as Mautic's admin over the API.
// Reads four lines on stdin: MKT_HOST, DOMAIN, MAUTIC_ADMIN_PASSWORD,
// MAUTIC_API_PASSWORD. MAUTIC_URL sets the address (default http://mautic-web:80).
import http from 'node:http';

function call(base, host, auth, method, path, json) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
    const req = http.request({
      method, hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search,
      headers: { Host: host, 'X-Forwarded-Proto': 'https', Authorization: auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) },
      timeout: 30000,
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* text */ }
        if (res.statusCode >= 300) reject(new Error(`Mautic ${method} ${u.pathname} -> ${res.statusCode} ${String(text).slice(0, 200)}`));
        else resolve(parsed);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Mautic: no answer')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function apiUser({ base, host, domain, adminPassword, apiPassword }) {
  if (!adminPassword || !apiPassword) throw new Error('MAUTIC_ADMIN_PASSWORD and MAUTIC_API_PASSWORD are needed');
  const auth = 'Basic ' + Buffer.from(`admin:${adminPassword}`).toString('base64');
  const roles = Object.values((await call(base, host, auth, 'GET', '/api/roles?limit=100')).roles || {});
  const adminRole = roles.find((r) => r.isAdmin) || { id: 1 };
  const users = Object.values((await call(base, host, auth, 'GET', '/api/users?limit=200&search=mautic-api')).users || {});
  const user = users.find((u) => u.username === 'mautic-api');
  const plainPassword = { password: apiPassword, confirm: apiPassword };
  if (!user) {
    await call(base, host, auth, 'POST', '/api/users/new', {
      username: 'mautic-api', firstName: 'Provisioning', lastName: 'n8n', email: `mautic-api@${domain}`,
      plainPassword, role: adminRole.id, isPublished: true,
    });
    return 'created';
  }
  await call(base, host, auth, 'PATCH', `/api/users/${user.id}/edit`, { plainPassword, isPublished: true, role: adminRole.id });
  return 'updated';
}

// Runs when piped into `node --input-type=module -e`; importing it only defines apiUser.
if (!process.argv[1]) {
  const lines = [];
  for await (const chunk of process.stdin) lines.push(chunk);
  const [host, domain, adminPassword, apiPassword] = Buffer.concat(lines).toString('utf8').split('\n');
  apiUser({ base: process.env.MAUTIC_URL || 'http://mautic-web:80', host, domain, adminPassword, apiPassword })
    .then((what) => console.log(`user mautic-api ${what}`))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
