// Status page (Kener). People sign in through Authentik and
// Kener creates their account on the first sign-in, so there's nothing to
// create here. Kener only re-reads someone's role from their groups when they
// sign in (and its sign-in lasts a year), so this keeps roles and on/off in
// step with People straight away. n8n works through n8n's Postgres node as
// the role prov_kener, which may only read users, switch them on or off,
// and add or remove their roles
// (scripts/setup-provisioning.sh). Workflow "Provision · kener":
//   Prepare (prepare) -> Run SQL (only when there is SQL) -> Finish (finish)
//
// Roles: admin -> Kener's "admin", member -> "status_editor" (made by
// scripts/setup-status.sh). Other roles someone was given by hand stay.
// Deactivate = is_active 0: Kener refuses that account's session on its next
// request. Incidents and everything else they made stay.
//
// Never managed: Kener's local accounts (the break-glass admin), and the
// workspace's admins, whom Kener makes Administrator from their group at
// sign-in whether or not they're in the status page's groups.

const ROLE_OF = { admin: 'admin', member: 'status_editor' };

function prepare(j) {
  const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
  if (j.op === 'list') {
    return {
      ...base,
      admins: j.admins || [],
      sql: 'SELECT u.id, u.email, u.name, u.is_active, u.auth_provider, ' +
        "COALESCE(string_agg(r.roles_id, ',' ORDER BY r.roles_id), '') AS roles " +
        'FROM users u LEFT JOIN users_roles r ON r.users_id = u.id GROUP BY u.id ORDER BY u.id',
      params: [],
    };
  }
  if (j.op === 'ensure' && !j.account) {
    return { ...base, result: { status: 'pending', note: 'account is created on their first sign-in to the status page' } };
  }
  if (j.dryRun) {
    return { ...base, result: { status: j.op === 'deactivate' ? 'would-deactivate' : 'would-update', note: 'dry run' } };
  }
  if (j.op === 'deactivate') {
    return { ...base, sql: 'UPDATE users SET is_active = 0, updated_at = now() WHERE id = $1 RETURNING id', params: [Number(j.account.id)] };
  }
  if (j.op === 'ensure') {
    const role = ROLE_OF[j.person && j.person.role] || ROLE_OF.member;
    return {
      ...base,
      sql: 'WITH d AS (DELETE FROM users_roles WHERE users_id = $1 AND roles_id IN (\'admin\', \'status_editor\') AND roles_id <> $2 RETURNING 1), ' +
        'i AS (INSERT INTO users_roles (roles_id, users_id) VALUES ($2, $1) ON CONFLICT DO NOTHING RETURNING 1), ' +
        'u AS (UPDATE users SET is_active = 1, updated_at = now() WHERE id = $1 RETURNING id) ' +
        'SELECT id FROM u',
      params: [Number(j.account.id), role],
    };
  }
  return { ...base, result: { status: 'error', note: `unknown op ${j.op}` } };
}

// What People calls their role in Kener: Administrator wins.
function roleOf(roles) {
  const r = String(roles || '').split(',');
  if (r.includes('admin')) return 'admin';
  if (r.includes('status_editor')) return 'member';
  return 'none';
}

function finish(p, rows, settings, error) {
  const base = { app: p.app, label: p.label, op: p.op, reasons: p.reasons, person: p.person, account: p.account, dryRun: p.dryRun };
  if (p.result) return { ...base, ...p.result };
  if (error) return { ...base, status: 'error', note: `status page database: ${error}` };
  rows = rows.filter((r) => r && r.id !== undefined);
  if (p.op === 'list') {
    const admins = new Set((p.admins || []).map((e) => String(e).toLowerCase()));
    const extra = ((settings.kener && settings.kener.protected) || []).map((e) => String(e).toLowerCase());
    return {
      ...base,
      status: 'ok',
      accounts: rows.map((u) => {
        const email = String(u.email || '').toLowerCase();
        return {
          id: u.id, email: u.email, name: u.name, active: Number(u.is_active) === 1, role: roleOf(u.roles),
          protected: u.auth_provider !== 'oidc' || admins.has(email) || extra.includes(email),
        };
      }),
    };
  }
  if (rows.length === 0) return { ...base, status: 'error', note: 'status page database: no such user any more' };
  if (p.op === 'deactivate') return { ...base, status: 'deactivated', id: p.account.id, note: 'switched off; incidents they posted stay' };
  const label = (p.person && p.person.role) === 'admin' ? 'Administrator' : 'Status editor';
  return { ...base, status: 'active', id: p.account.id, note: `role in Kener: ${label}` };
}

module.exports = { prepare, finish, roleOf };
