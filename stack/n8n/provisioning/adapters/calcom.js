// Booking (cal.diy). Reads and changes the users table
// through n8n's Postgres node as the database role prov_calcom
// (scripts/setup-provisioning.sh). Workflow "Provision · calcom":
//   Prepare (prepare) -> Run SQL (only when there is SQL) -> Finish (finish)
//
// ensure: with sso-bridge (settings.calcom.bridgeKey) a new
// person needs nothing (the bridge makes the account at their first visit);
// without it, emails them the sign-up link once. An existing account is
// unlocked and given its role (ADMIN or USER). deactivate: locks it.
// Teams and memberships aren't touched. Columns: users.id, email, username,
// name, locked, role.

const LIST = `SELECT id, email, username, name, locked, role::text AS role FROM users ORDER BY id`;
const ENSURE = `UPDATE users SET locked = false, role = $2::"UserPermissionRole" WHERE id = $1 RETURNING id`;
const DEACTIVATE = `UPDATE users SET locked = true WHERE id = $1 RETURNING id`;

function prepare(j, settings) {
  const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
  if (j.op === 'list') {
    return { ...base, sql: LIST, params: [] };
  }
  if (j.dryRun) {
    const status = j.op === 'deactivate' ? 'would-deactivate' : (j.reasons || []).includes('create') ? 'would-create' : 'would-update';
    return { ...base, result: { status, note: 'dry run' } };
  }
  if (j.op === 'deactivate') {
    return { ...base, sql: DEACTIVATE, params: [Number(j.account.id)] };
  }
  if (j.op === 'ensure' && !j.account && settings.calcom && settings.calcom.bridgeKey) {
    return { ...base, result: { status: 'pending', note: 'their account is made the first time they open Booking' } };
  }
  if (j.op === 'ensure' && !j.account && j.person.prevStatus === 'invited') {
    return { ...base, result: { status: 'invited', note: `sign-up link emailed ${String(j.person.prevAt || '').slice(0, 10)}; waiting for them to sign up` } };
  }
  if (j.op === 'ensure' && !j.account) {
    const host = settings.calcom && settings.calcom.host;
    const name = (j.person.name || '').split(' ')[0] || 'Hi';
    return {
      ...base,
      result: {
        status: 'invited',
        note: 'sign-up link emailed',
        link: `https://${host}/signup?email=${encodeURIComponent(j.person.email)}`,
        mail: {
          subject: `Your ${settings.workspaceName || ''} booking page`.replace('  ', ' '),
          text: `${name},\n\nYou now have Booking for scheduling meetings.\n` +
            `Create your account with this email address (${j.person.email}) here:\n\n` +
            `  https://${host}/signup?email=${encodeURIComponent(j.person.email)}\n\n` +
            'Sign in with your work account first if you are asked to.\n\n' +
            'Then connect your calendar so people can only book times when you are free.\n' +
            'For Google Calendar, do this in a normal browser tab, not inside the hub\n' +
            "(Google won't show its sign-in page there): open\n\n" +
            `  https://${host}/apps/google-calendar\n\n` +
            'and click Install.\n',
        },
      },
    };
  }
  if (j.op === 'ensure') {
    const admin = j.person.role === 'admin';
    return { ...base, sql: ENSURE, params: [Number(j.account.id), admin ? 'ADMIN' : 'USER'] };
  }
  return { ...base, result: { status: 'error', note: `unknown op ${j.op}` } };
}

// Never managed: the app's own placeholder accounts, if any, and the address accounts that own combined pages.
const isProtected = (u, settings) => {
  const email = String(u.email).toLowerCase();
  return email.endsWith('@page-address.invalid') || ((settings.calcom && settings.calcom.protected) || []).includes(email);
};

function finish(p, rows, settings, error) {
  const base = { app: p.app, label: p.label, op: p.op, reasons: p.reasons, person: p.person, account: p.account, dryRun: p.dryRun };
  if (p.result) return { ...base, ...p.result };
  if (error) return { ...base, status: 'error', note: `booking database: ${error}` };
  rows = rows.filter((r) => r && r.id !== undefined);
  if (p.op === 'list') {
    return {
      ...base,
      status: 'ok',
      accounts: rows.map((u) => ({
        id: u.id,
        email: u.email,
        username: u.username,
        name: u.name,
        active: !u.locked,
        role: u.role === 'ADMIN' ? 'admin' : 'member',
        protected: isProtected(u, settings),
      })),
    };
  }
  if (rows.length === 0) return { ...base, status: 'error', note: 'booking database: no such user any more' };
  if (p.op === 'deactivate') {
    return { ...base, status: 'deactivated', id: p.account.id, note: 'locked; booking pages and history kept' };
  }
  return { ...base, status: 'active', id: p.account.id, note: p.account.active ? undefined : 'unlocked' };
}

module.exports = { prepare, finish };
