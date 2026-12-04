// Projects (Plane CE). n8n works in Plane's database through n8n's Postgres
// node, as the role prov_plane (scripts/setup-provisioning.sh), doing what
// Plane's own screens do:
//   - new person: an *accepted* workspace invitation for their email. Plane
//     adds them to the workspace, with that role, when they first sign in
//     (authentication/utils/workspace_project_join.py). n8n emails them the
//     link. Only app-pm members get past the gate to sign in at all.
//   - deactivate: workspace_members.is_active = false, which is what
//     "Remove member" in Plane does; the account and its work stay. An open
//     invitation is withdrawn instead (marked deleted).
//   - roles: 20 = Admin, 15 = Member.
// Workflow "Provision · plane": Prepare -> Run SQL -> Finish.
// Re-check these tables when upgrading Plane (scripts/check-versions.sh).

const ROLE = { admin: 20, member: 15 };

// The workspace: settings.plane.workspace (slug) or the oldest one.
const WS = `ws AS (SELECT id, slug FROM workspaces WHERE deleted_at IS NULL AND ($1 = '' OR slug = $1) ORDER BY created_at LIMIT 1)`;

const LIST = `WITH ${WS}
SELECT 'workspace' AS kind, ws.id::text AS id, ws.slug AS email, NULL AS name, NULL::int AS role, true AS active
  FROM ws
UNION ALL
SELECT 'member', wm.id::text, u.email, coalesce(nullif(u.display_name, ''), u.email), wm.role, wm.is_active
  FROM workspace_members wm JOIN users u ON u.id = wm.member_id JOIN ws ON ws.id = wm.workspace_id
 WHERE wm.deleted_at IS NULL AND NOT u.is_bot
UNION ALL
SELECT 'invite', i.id::text, i.email, NULL, i.role, true
  FROM workspace_member_invites i JOIN ws ON ws.id = i.workspace_id
 WHERE i.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM workspace_members wm JOIN users u ON u.id = wm.member_id
                    WHERE wm.workspace_id = ws.id AND wm.deleted_at IS NULL AND lower(u.email) = lower(i.email))`;

function prepare(j, settings) {
  const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
  const slug = (settings.plane && settings.plane.workspace) || '';
  if (j.op === 'list') return { ...base, sql: LIST, params: [slug] };
  if (j.dryRun) {
    const status = j.op === 'deactivate' ? 'would-deactivate' : (j.reasons || []).includes('create') ? 'would-create' : 'would-update';
    return { ...base, result: { status, note: 'dry run' } };
  }
  const acc = j.account;
  if (j.op === 'deactivate') {
    if (acc.pending) {
      return { ...base, sql: 'UPDATE workspace_member_invites SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid RETURNING id::text AS id', params: [String(acc.id)] };
    }
    return { ...base, sql: 'UPDATE workspace_members SET is_active = false, updated_at = now() WHERE id = $1::uuid RETURNING id::text AS id', params: [String(acc.id)] };
  }
  const role = ROLE[j.person.role] || ROLE.member;
  if (j.op === 'ensure' && !acc) {
    return {
      ...base,
      sql: `WITH ${WS}
INSERT INTO workspace_member_invites (id, created_at, updated_at, email, accepted, token, message, responded_at, role, workspace_id)
SELECT gen_random_uuid(), now(), now(), $2, true, md5(random()::text || clock_timestamp()::text), '', now(), $3, ws.id FROM ws
RETURNING id::text AS id, (SELECT slug FROM ws) AS slug`,
      params: [slug, j.person.email, role],
    };
  }
  if (j.op === 'ensure' && acc.pending) {
    return { ...base, sql: 'UPDATE workspace_member_invites SET role = $2, updated_at = now() WHERE id = $1::uuid RETURNING id::text AS id', params: [String(acc.id), role] };
  }
  if (j.op === 'ensure') {
    return { ...base, sql: 'UPDATE workspace_members SET is_active = true, role = $2, updated_at = now() WHERE id = $1::uuid RETURNING id::text AS id', params: [String(acc.id), role] };
  }
  return { ...base, result: { status: 'error', note: `unknown op ${j.op}` } };
}

function finish(p, rows, settings, error) {
  const base = { app: p.app, label: p.label, op: p.op, reasons: p.reasons, person: p.person, account: p.account, dryRun: p.dryRun };
  if (p.result) return { ...base, ...p.result };
  if (error) return { ...base, status: 'error', note: `Projects database: ${error}` };
  rows = rows.filter((r) => r && r.id !== undefined && r.id !== null);
  if (p.op === 'list') {
    const ws = rows.find((r) => r.kind === 'workspace');
    if (!ws) return { ...base, status: 'error', note: "Projects isn't set up yet: no Plane workspace (an admin creates it once)" };
    return {
      ...base,
      status: 'ok',
      accounts: rows.filter((r) => r.kind !== 'workspace').map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name,
        active: !!r.active,
        pending: r.kind === 'invite',
        role: r.role >= 20 ? 'admin' : 'member',
        protected: ((settings.plane && settings.plane.protected) || []).includes(String(r.email).toLowerCase()),
      })),
    };
  }
  if (rows.length === 0) {
    return { ...base, status: 'error', note: p.op === 'ensure' && !p.account ? "Projects isn't set up yet: no Plane workspace" : 'Projects database: no such member any more' };
  }
  if (p.op === 'deactivate') {
    return { ...base, status: 'deactivated', id: p.account.id, note: p.account.pending ? 'invitation withdrawn' : 'removed from the workspace; their work is kept' };
  }
  if (!p.account) {
    const host = settings.plane && settings.plane.host;
    const name = (p.person.name || '').split(' ')[0] || 'Hi';
    return {
      ...base,
      status: 'invited',
      id: rows[0].id,
      note: 'joins the workspace on first sign-in; link emailed',
      mail: {
        subject: `Your ${settings.workspaceName || ''} Projects account`.replace('  ', ' '),
        text: `${name},\n\nYou now have Projects (Plane). Sign up or sign in with this email address (${p.person.email}) at:\n\n` +
          `  https://${host}/\n\nYou'll join the team's workspace automatically. Sign in with your work account first if you are asked to.\n`,
      },
    };
  }
  if (p.account.pending) return { ...base, status: 'invited', id: p.account.id, note: 'waiting for their first sign-in' };
  return { ...base, status: 'active', id: p.account.id, note: p.account.active ? undefined : 'back in the workspace' };
}

module.exports = { prepare, finish };
