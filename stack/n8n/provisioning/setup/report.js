// Run by scripts/setup-provisioning.sh --sync-now: reads the output of
// `n8n execute --rawOutput` (one Provision · Sync run) on stdin and prints
// what happened, per app and person. Prints no secrets (there are none in
// the workflow data).

const fs = require('fs');
const text = fs.readFileSync(0, 'utf8');
const start = text.indexOf('{');
if (start < 0) { console.log(text.trim() || 'no output from n8n'); process.exit(1); }
let run;
try { run = JSON.parse(text.slice(start)); } catch (e) { console.log('could not read n8n output:', text.slice(0, 500)); process.exit(1); }
const rd = (run.data && run.data.resultData) || {};
if (rd.error) { console.log('Sync failed:', rd.error.message); process.exit(1); }
const out = (name) => ((((rd.runData || {})[name] || [])[0] || {}).data || { main: [[]] }).main[0] || [];

const plan = out('Plan').map((i) => i.json);
if (!plan.length) { console.log('Nothing to sync (no apps switched on, or no one in scope).'); process.exit(0); }
const lists = Object.fromEntries(out('List accounts').map((i) => [i.json.app, i.json]));
const applied = out('Apply').map((i) => i.json);
const summary = applied.find((j) => j.op === 'summary') || {};
const record = out('Record').map((i) => i.json);

for (const p of plan) {
  const l = lists[p.app] || {};
  const acts = applied.filter((a) => a.app === p.app && a.op !== 'summary');
  const head = `${p.label}${p.dryRun ? ' (dry run)' : ''}: ${p.want.length} should have it, ${(l.accounts || []).length} accounts in the app`;
  console.log(head);
  if (l.status && l.status !== 'ok') console.log(`  ! couldn't list accounts: ${l.note}`);
  if (!acts.length && l.status === 'ok') console.log('  nothing to change');
  for (const a of acts) {
    const who = (a.person && a.person.email) || (a.account && a.account.email) || '?';
    console.log(`  ${a.status.padEnd(16)} ${who}${a.note ? '  (' + a.note + ')' : ''}`);
  }
}
for (const b of summary.breakers || []) {
  console.log(`! ${b.label}: stopped before deactivating ${b.wanted} accounts (limit ${b.limit}): ${b.accounts.join(', ')}`);
  console.log('  If that is intended: scripts/setup-provisioning.sh --allow-bulk, then --sync-now');
}
const done = record.find((r) => r.done);
if (done) console.log(`\nStatus updated for ${done.written} people in Authentik.`);
const mails = record.filter((r) => r.to);
if (mails.length) console.log(`Emails sent: ${mails.length}`);
