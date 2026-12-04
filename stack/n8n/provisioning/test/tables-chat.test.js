// node --test stack/n8n/provisioning/test/
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, marker, plain, value, shown, waitingForAi } = require('../tables/chat.js');

const F = {
  title: { id: 'fT', name: 'Title', type: 'singleLineText', isPrimary: true },
  company: { id: 'fC', name: 'Company', type: 'singleLineText' },
  area: { id: 'fA', name: 'Area', type: 'singleSelect' },
  details: { id: 'fD', name: 'Details', type: 'longText' },
  owner: { id: 'fO', name: 'Owner', type: 'user' },
  files: { id: 'fF', name: 'Files', type: 'attachment' },
  summary: { id: 'fS', name: 'Summary', type: 'longText', description: 'AI: One sentence about {Details}' },
};
const FIELDS = Object.values(F);
const NOW = Date.parse('2026-06-01T12:00:00Z');
const rec = (n, fields, ago = 3600e3) => ({ id: `rec${n}`, autoNumber: n, createdTime: new Date(NOW - ago).toISOString(), fields });

// A fake Teable (one base, one table, plus one without a Chat line) and a fake Chat.
function world({ description = 'Chat: ~requests | Company, Area', records = [], channels = { requests: { id: 'ch1', type: 'O' } }, member = true, users = [] } = {}) {
  const tables = [{ id: 'tbl1', name: 'Requests', description }, { id: 'tbl2', name: 'Other', description: 'Just notes' }];
  const posts = [];
  const calls = [];
  const joined = new Set(member ? ['ch1'] : []);
  const adds = [];
  const request = async (o) => {
    const u = new URL(o.url);
    const path = u.pathname;
    calls.push([o.method, u.host + path]);
    const ok = (body, statusCode = 200) => ({ statusCode, headers: { 'content-type': 'application/json' }, body });
    if (u.host === 'mattermost:8065') {
      if (path === '/api/v4/users/me') return ok({ id: 'bot1' });
      if (path === '/api/v4/teams/name/acme') return ok({ id: 'team1' });
      let m = path.match(/^\/api\/v4\/teams\/team1\/channels\/name\/([\w-]+)$/);
      if (m) {
        const c = channels[m[1]];
        if (!c) return ok({}, 404);
        if (c.type === 'P' && !joined.has(c.id)) return ok({ id: 'app.channel.get_by_name.missing.app_error' }, 404);
        return ok({ id: c.id, type: c.type, name: m[1], creator_id: c.creator });
      }
      m = path.match(/^\/api\/v4\/channels\/(\w+)\/members\/bot1$/);
      if (m) return joined.has(m[1]) ? ok({}) : ok({}, 404);
      m = path.match(/^\/api\/v4\/channels\/(\w+)\/members$/);
      if (m && o.method === 'POST') {
        if (o.body.user_id === 'bot1') joined.add(m[1]); else adds.push([m[1], o.body.user_id]);
        return ok({}, 201);
      }
      if (path === '/api/v4/users') {
        const page = Number(u.searchParams.get('page')) || 0;
        assert.equal(u.searchParams.get('in_team'), 'team1');
        return ok(page ? [] : users);
      }
      if (path === '/api/v4/channels' && o.method === 'POST') {
        if (channels[o.body.name]) return ok({ id: 'store.sql_channel.save_channel.exists.app_error' }, 400);
        channels[o.body.name] = { id: 'chNew', type: 'O', creator: 'bot1' };
        joined.add('chNew');
        return ok({ id: 'chNew' }, 201);
      }
      if (path === '/api/v4/posts') { posts.push(o.body); return ok({ id: `p${posts.length}` }, 201); }
      return ok({}, 404);
    }
    if (path === '/api/space/spc1/base') return ok([{ id: 'bse1', name: 'Forms' }]);
    if (path === '/api/base/bse1/table') return ok(tables);
    if (path === '/api/table/tbl1/field') return ok(FIELDS);
    if (path === '/api/table/tbl1/aggregation/row-count') return ok({ rowCount: records.length });
    if (path === '/api/table/tbl1/record') {
      const skip = Number(u.searchParams.get('skip')) || 0;
      const take = Number(u.searchParams.get('take'));
      return ok({ records: records.slice(skip, skip + take) });
    }
    return ok({}, 404);
  };
  return { request, posts, calls, tables, records, channels, adds, users };
}
const settings = (extra = {}) => ({
  cacheDir: '/cache',
  teable: { url: 'http://caddy:80', host: 'tables.example.com', token: 'k1', space: 'spc1', chatToken: 'bot-token', timeZone: 'UTC', ...extra },
  mattermost: { url: 'http://mattermost:8065', host: 'chat.example.com', team: 'acme' },
});
const memFs = () => {
  const files = {};
  return {
    files,
    readFileSync: (f) => { if (!(f in files)) throw new Error('none'); return files[f]; },
    writeFileSync: (f, d) => { files[f] = d; },
    renameSync: (a, b) => { files[b] = files[a]; delete files[a]; },
  };
};

test('tables chat: the Chat line in a description', () => {
  assert.deepEqual(marker('Customer requests\nChat: ~Requests | Company, Area'), { channel: 'requests', fields: ['Company', 'Area'] });
  assert.deepEqual(marker('chat: support'), { channel: 'support', fields: [] });
  assert.deepEqual(marker('From the site\n\nChat: \\~new\\_ideas | Area \\(main\\), Company'), { channel: 'new_ideas', fields: ['Area (main)', 'Company'] });
  assert.deepEqual(marker('Chat: Not A Name'), { channel: 'not a name', fields: [] });
  assert.deepEqual(marker('  chat:~ops|Company'), { channel: 'ops', fields: ['Company'] });
  assert.equal(marker('We chat: about things'), null);
  assert.equal(marker(''), null);
  assert.equal(marker(null), null);
});

test('tables chat: values are plain text without mentions or Markdown', () => {
  assert.equal(plain('Hi @team and @all'), 'Hi @​team and @​all');
  assert.equal(plain('mail jane@example.com'), 'mail jane@example.com');
  assert.equal(plain('![x](http://example.com/a.png) **b** ~~c~~ `d`'), '!\\[x\\](http://example.com/a.png) \\*\\*b\\*\\* \\~\\~c\\~\\~ \\`d\\`');
  assert.equal(plain('line one\n\n# line two\n> quote'), 'line one # line two > quote');
  assert.equal(plain('x'.repeat(400)).length, 300);
});

test('tables chat: values by field type', () => {
  assert.equal(value({ type: 'checkbox' }, true), 'Yes');
  assert.equal(value({ type: 'checkbox' }, false), '');
  assert.equal(value({ type: 'multipleSelect' }, ['A', 'B']), 'A, B');
  assert.equal(value({ type: 'user' }, { id: 'u1', title: 'Jane Doe' }), 'Jane Doe');
  assert.equal(value({ type: 'link' }, [{ id: 'r1', title: 'Globex' }, { id: 'r2', title: 'Acme' }]), 'Globex, Acme');
  assert.equal(value({ type: 'date', options: { formatting: { time: 'None', timeZone: 'America/New_York' } } }, '2026-03-04T08:00:00.000Z'), '2026-03-04');
  assert.equal(value({ type: 'date' }, '2026-03-04T08:05:00.000Z', 'UTC'), '2026-03-04 08:05');
  assert.equal(value({ type: 'number' }, 0), '0');
  assert.equal(value({ type: 'singleLineText' }, null), '');
});

test('tables chat: the fields a post shows', () => {
  const r = rec(1, { fT: 'A', fD: 'text', fF: [{ name: 'a.png' }], fO: { title: 'Jane' } });
  assert.deepEqual(shown(FIELDS, ['area', 'Company', 'Nope', 'Title'], r).map((f) => f.name), ['Area', 'Company']);
  assert.deepEqual(shown(FIELDS, [], r).map((f) => f.name), ['Details', 'Owner']);
});

test('tables chat: waits for empty AI columns on a new record only', () => {
  const show = [F.company, F.summary];
  assert.equal(waitingForAi(rec(1, { fC: 'Acme' }, 60e3), show, NOW), true);
  assert.equal(waitingForAi(rec(1, { fC: 'Acme', fS: 'Done.' }, 60e3), show, NOW), false);
  assert.equal(waitingForAi(rec(1, { fC: 'Acme' }, 20 * 60e3), show, NOW), false);
  assert.equal(waitingForAi(rec(1, { fC: 'Acme' }, 60e3), [F.company], NOW), false);
});

test('tables chat: off without Tables or the bot token', async () => {
  const w = world();
  assert.equal((await run({ settings: settings({ chatToken: '' }), request: w.request })).status, 'off');
  assert.equal((await run({ settings: {}, request: w.request })).status, 'off');
  assert.equal(w.calls.length, 0);
});

test('tables chat: existing records are skipped, then each new one is posted once', async () => {
  const w = world({ records: [rec(1, { fT: 'Old one', fC: 'Acme' })] });
  const fs = memFs();
  let out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(out.posted, 0);
  assert.deepEqual(out.started, ['Requests -> ~requests']);
  assert.equal(w.posts.length, 0);

  w.records.push(rec(2, { fT: 'Export to CSV', fC: 'Globex', fA: 'Reports', fD: 'Long text not shown' }));
  w.records.push(rec(3, { fT: 'Dark mode @all', fC: 'Acme' }));
  out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(out.posted, 2);
  assert.deepEqual(w.posts.map((p) => p.channel_id), ['ch1', 'ch1']);
  assert.equal(w.posts[0].message, 'New in Requests: **[Export to CSV](https://tables.example.com/base/bse1/table/tbl1?recordId=rec2)**\nCompany: Globex\nArea: Reports');
  assert.match(w.posts[1].message, /Dark mode @​all/);
  assert.equal(w.posts[0].props.remove_link_preview, 'true');

  out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(out.posted, 0);
  assert.equal(w.posts.length, 2);
  assert.ok(!w.calls.some(([, p]) => p.endsWith('/api/table/tbl2/aggregation/row-count')), 'a table without a Chat line is not read');
});

test('tables chat: only the newest records are read', async () => {
  const records = Array.from({ length: 250 }, (_, i) => rec(i + 1, { fT: `R${i + 1}` }));
  const w = world({ records });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(JSON.parse(fs.files['/cache/tables-chat.json']).tables.tbl1.last, 250);
  assert.ok(w.calls.some(([, p]) => p.endsWith('/api/table/tbl1/record')));
});

test('tables chat: a post waits for its AI column, up to 15 minutes', async () => {
  const w = world({ description: 'Chat: ~requests | Company, Summary', records: [] });
  const fs = memFs();
  const s = settings({ aiKey: 'sk-test' });
  await run({ settings: s, request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'New idea', fC: 'Acme' }, 60e3));
  let out = await run({ settings: s, request: w.request, fs, now: NOW });
  assert.equal(out.posted, 0);
  assert.equal(out.waiting, 1);
  w.records[0].fields.fS = 'A short summary.';
  out = await run({ settings: s, request: w.request, fs, now: NOW });
  assert.equal(out.posted, 1);
  assert.match(w.posts[0].message, /Summary: A short summary\./);
});

test('tables chat: AI columns are not waited for without an AI key', async () => {
  const w = world({ description: 'Chat: ~requests | Summary', records: [] });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'New idea' }, 60e3));
  const out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(out.posted, 1);
});

test('tables chat: joins a public channel, makes a missing one, waits on a private one', async () => {
  let w = world({ member: false, records: [] });
  let fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One' }));
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.ok(w.calls.some(([m, p]) => m === 'POST' && p.endsWith('/api/v4/channels/ch1/members')));
  assert.equal(w.posts.length, 1);

  w = world({ description: 'Chat: ~new-ideas', channels: {}, records: [] });
  fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One' }));
  let out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.deepEqual(out.started, ['made ~new-ideas']);
  assert.equal(w.posts[0].channel_id, 'chNew');

  w = world({ channels: { requests: { id: 'ch1', type: 'P' } }, member: false, records: [] });
  fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One' }));
  out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(w.posts.length, 0);
  assert.match(out.problems[0].problem, /private: add the tables bot/);
});

test('tables chat: a bad channel name or a missing field is reported', async () => {
  const w = world({ description: 'Chat: ~Bad Name | Company, Budget', records: [] });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One' }));
  const out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(w.posts.length, 0);
  assert.match(out.problems[0].problem, /isn't a channel name/);
});

test('tables chat: removing the Chat line forgets the table', async () => {
  const w = world({ records: [rec(1, { fT: 'One' })] });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.tables[0].description = 'No longer posted';
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.deepEqual(JSON.parse(fs.files['/cache/tables-chat.json']).tables, {});
});

test('tables chat: a missing field is reported, and the rest of the post still goes', async () => {
  const w = world({ description: 'Chat: ~requests | Company, Budget', records: [] });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One', fC: 'Acme' }));
  const out = await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(out.posted, 1);
  assert.deepEqual(out.problems, [{ table: 'Requests', problem: 'no field "Budget"' }]);
  assert.match(w.posts[0].message, /Company: Acme$/);
});

test('tables chat: a channel the bot made gets the team\'s people, each once', async () => {
  const users = [
    { id: 'u1', username: 'ana' }, { id: 'u2', username: 'ben' },
    { id: 'b2', username: 'crm', is_bot: true }, { id: 'p1', username: 'provisioner' },
  ];
  const w = world({ description: 'Chat: ~new-ideas', channels: {}, records: [], users });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.deepEqual(w.adds, []);
  w.records.push(rec(1, { fT: 'One' }));
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.deepEqual(w.adds, [['chNew', 'u1'], ['chNew', 'u2']]);

  // Someone new in the team is added at the next post; people already added aren't added again.
  w.users.push({ id: 'u3', username: 'cy' });
  w.records.push(rec(2, { fT: 'Two' }));
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.deepEqual(w.adds.slice(2), [['chNew', 'u3']]);
  assert.equal(w.posts.length, 2);
});

test('tables chat: a channel someone else made keeps its own members', async () => {
  const w = world({ records: [], users: [{ id: 'u1', username: 'ana' }] });
  const fs = memFs();
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  w.records.push(rec(1, { fT: 'One' }));
  await run({ settings: settings(), request: w.request, fs, now: NOW });
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.adds, []);
});
