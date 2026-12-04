// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, madeIds, remember, phoneOf } = require('../crmsync/remind.js');

const NOW = Date.parse('2026-12-02T16:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

function memFs() {
  const files = {};
  return {
    files,
    readFileSync(p) { if (!(p in files)) throw new Error('ENOENT'); return files[p]; },
    appendFileSync(p, text) { files[p] = (files[p] || '') + text; },
  };
}

function setup({ tasks, people = [], brand = null, crmSync = {} }) {
  const fs = memFs();
  for (const t of tasks) remember(fs, '/cache', t.id, t.createdAt);
  const calls = [];
  async function request(o) {
    const u = new URL(o.url);
    calls.push(`${o.method} ${u.hostname}${u.pathname}`);
    const ok = (body) => ({ statusCode: 200, headers: { 'content-type': 'application/json' }, body });
    const ids = () => [...(u.searchParams.get('filter') || '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (u.hostname === 'twenty-server' && u.pathname === '/rest/tasks') return ok({ data: { tasks: tasks.filter((t) => ids().includes(t.id)) } });
    if (u.hostname === 'twenty-server' && u.pathname === '/rest/people') return ok({ data: { people: people.filter((p) => ids().includes(p.id)) } });
    if (u.hostname === 'ws-caddy' && u.pathname === '/.oss-brand/brand.json') {
      assert.equal(o.headers.Host, 'apps.example.com');
      return brand ? ok(brand) : { statusCode: 404, headers: {}, body: 'not found' };
    }
    throw new Error(`fake: no route for ${o.method} ${o.url}`);
  }
  const settings = {
    workspaceName: 'Acme', cacheDir: '/cache', caddyUrl: 'http://ws-caddy:80', appsHost: 'apps.example.com',
    mail: { enabled: true, from: 'no-reply@mail.example.com' },
    twenty: { url: 'http://twenty-server:3000', host: 'crm.example.com', apiKey: 'k' },
    crmSync: { enabled: true, dryRun: false, remindTo: 'sales@example.com, Owner@Example.com', timeZone: 'Asia/Tokyo', ...crmSync },
  };
  return { fs, calls, go: () => run({ settings, request, fs, now: () => NOW }) };
}

const task = (id, hours, extra = {}) => ({
  id, title: `Call: ${id}`, status: 'TODO', createdAt: hoursAgo(hours), deletedAt: null,
  assignee: { name: { firstName: 'Sam', lastName: 'Seller' } },
  taskTargets: [{ targetPersonId: `p-${id}` }],
  bodyV2: { markdown: `Someone clicked.\n\nPhone: (555) 010-${id.length}000\n\nMarketing: https://mkt.example.com/s/contacts/view/1` },
  ...extra,
});

test('outstanding tasks email: To do tasks past the hours, oldest first; in progress, done and recent ones left out', async () => {
  const tasks = [
    task('b', 50), task('a', 75), task('recent', 47),
    task('busy', 80, { status: 'IN_PROGRESS' }), task('done', 90, { status: 'DONE' }),
  ];
  const people = [{ id: 'p-a', emails: { primaryEmail: 'ann@acme.example' } }, { id: 'p-b', emails: { primaryEmail: 'bo@globex.example' } }];
  const s = setup({ tasks, people, brand: { color: '#0e7490', tokens: { light: { primary: '#0b5d73', tint: '#e6f2f5' } }, logo: 'logo.png', version: 7 } });
  const r = await s.go();
  assert.equal(r.send, true);
  assert.equal(r.count, 2);
  assert.equal(r.to, 'sales@example.com,owner@example.com');
  assert.equal(r.from, 'Acme CRM <no-reply@mail.example.com>');
  assert.equal(r.subject, '2 marketing lead tasks are still outstanding');
  assert.ok(r.html.indexOf('Call: a') < r.html.indexOf('Call: b'), 'oldest first');
  for (const gone of ['Call: recent', 'Call: busy', 'Call: done']) assert.ok(!r.html.includes(gone), gone);
  assert.match(r.html, /href="https:\/\/crm\.example\.com\/object\/task\/a"/);
  assert.match(r.html, /3 days outstanding/);
  assert.match(r.html, /2 days outstanding/);
  assert.match(r.html, /Sam Seller/);
  assert.match(r.html, /Phone: \(555\) 010-1000/);
  assert.match(r.html, /ann@acme\.example/);
  assert.match(r.html, /border-bottom:4px solid #0e7490/);
  assert.match(r.html, /background:#0b5d73;color:#ffffff/);
  assert.match(r.html, /src="https:\/\/apps\.example\.com\/\.oss-brand\/logo\.png\?v=7"/);
  assert.match(r.html, /Made Sun, Nov 29, 10:00 PM/, 'times in the workspace time zone');
  assert.match(r.text, /^2 marketing lead tasks are still outstanding/);
  assert.match(r.text, /https:\/\/crm\.example\.com\/object\/task\/b/);
});

test('outstanding tasks email: one task reads in the singular; text from contacts is escaped', async () => {
  const s = setup({ tasks: [task('x', 60, { title: 'Call: <b>Eve</b> & co' })] });
  const r = await s.go();
  assert.equal(r.subject, '1 marketing lead task is still outstanding');
  assert.match(r.html, /This task was made more than 48 hours ago and is still To do/);
  assert.match(r.html, /Call: &lt;b&gt;Eve&lt;\/b&gt; &amp; co/);
  assert.ok(!r.html.includes('<b>Eve'));
  assert.match(r.html, /<div style="font-size:18px;font-weight:700;">Acme<\/div>/, 'no brand: the name in place of a logo');
});

test('outstanding tasks email: nothing sent when none qualify, when off, in dry run or without mail', async () => {
  assert.deepEqual((await setup({ tasks: [task('r', 10)] }).go()).send, false);
  const off = await setup({ tasks: [task('a', 60)], crmSync: { remindTo: '' } }).go();
  assert.deepEqual(off, { send: false, why: 'no CRM_SYNC_REMIND_TO' });
  assert.equal((await setup({ tasks: [task('a', 60)], crmSync: { dryRun: true } }).go()).why, 'dry run');
  const s = setup({ tasks: [task('a', 60)], crmSync: { remindHours: 72 } });
  assert.equal((await s.go()).send, false, 'CRM_SYNC_REMIND_HOURS');
});

test('outstanding tasks email: kept ids are read once each; phone from the task, else the person', () => {
  const fs = memFs();
  remember(fs, '/c', 't1', 'x'); remember(fs, '/c', 't2', 'x'); remember(fs, '/c', 't1', 'y');
  fs.files['/c/crmsync-tasks.jsonl'] += 'not json\n';
  assert.deepEqual(madeIds(fs, '/c'), ['t1', 't2']);
  assert.deepEqual(madeIds(memFs(), '/none'), []);
  assert.equal(phoneOf({ bodyV2: { markdown: 'a\n\nPhone: 555 0100\n' } }, null), '555 0100');
  assert.equal(phoneOf({ bodyV2: { markdown: 'No phone number in Email marketing.' } }, { phones: { primaryPhoneNumber: '5550100', primaryPhoneCallingCode: '+1' } }), '+1 5550100');
});
