// CRM (Twenty). Its API can't add or remove members with an API key (only
// as a signed-in person), so n8n works in its database through n8n's Postgres
// node, as the role prov_twenty (scripts/setup-provisioning.sh). That role
// may read members and roles, and add, re-role and withdraw invitations;
// nothing else. Workflow "Provision · twenty": Prepare -> Run SQL -> Finish.
//
// New person: a real Twenty invitation, made the way Twenty makes one
// (core."appToken", type INVITATION_TOKEN: their email, the Admin or Member
// role, a random token, 30 days; workspace-invitation.service.js). It shows
// under Members > Invite in Twenty, where it can be resent or deleted, and
// its personal link works only for their email. n8n emails the link
// (Twenty's "resend" emails it too, with mail set up).
// With sso-bridge (settings.twenty.bridgeKey) the link n8n
// gives (email and the launcher's first click) is the bridge's
// /crm/sso?join=…&sig=…, signed for their email only: the bridge signs them
// up with the invitation and a random password, so joining is one click and
// they never set a CRM password. Twenty's own link still works without it.
// Before they join: a role change updates the invitation; losing the CRM
// withdraws it (deletedAt, as Twenty's own filters expect).
// After they join: Twenty can't deactivate anyone (its only option deletes
// the member). Removing app-crm refuses them at the door
// (Caddy, app_access); their account and records stay ("blocked"). Changing
// a member's role is done in Twenty's settings by hand; the status says so.
// Re-check these tables when upgrading Twenty.

const ROLE = { admin: 'Admin', member: 'Member' };

const WS = `w AS (SELECT id, "inviteHash" FROM core.workspace WHERE "activationStatus" = 'ACTIVE' ORDER BY id LIMIT 1)`;

const LIST = `WITH ${WS}
SELECT 'workspace' AS kind, w.id::text AS id, w."inviteHash" AS email, NULL AS name, NULL AS role
  FROM w
UNION ALL
SELECT 'member', uw.id::text, u.email, trim(coalesce(u."firstName", '') || ' ' || coalesce(u."lastName", '')), string_agg(r.label, ',')
  FROM core."userWorkspace" uw
  JOIN w ON w.id = uw."workspaceId"
  JOIN core."user" u ON u.id = uw."userId" AND u."deletedAt" IS NULL
  LEFT JOIN core."roleTarget" rt ON rt."userWorkspaceId" = uw.id
  LEFT JOIN core.role r ON r.id = rt."roleId"
 WHERE uw."deletedAt" IS NULL
 GROUP BY uw.id, u.email, u."firstName", u."lastName"
UNION ALL
SELECT 'invite', t.id::text, t.context ->> 'email', NULL, r.label
  FROM core."appToken" t
  JOIN w ON w.id = t."workspaceId"
  LEFT JOIN core.role r ON r.id::text = t.context ->> 'roleId'
 WHERE t.type = 'INVITATION_TOKEN' AND t."deletedAt" IS NULL AND t."revokedAt" IS NULL AND t."expiresAt" > now()
   AND NOT EXISTS (SELECT 1 FROM core."userWorkspace" uw JOIN core."user" u ON u.id = uw."userId"
                    WHERE uw."workspaceId" = w.id AND uw."deletedAt" IS NULL AND lower(u.email) = lower(t.context ->> 'email'))`;

// The bridge's join link is signed for one email (stack/sso-bridge/bridge.mjs
// checks it against the email Authentik vouches for).
function joinSignature(key, email, token) {
  return require('crypto').createHmac('sha256', key).update(`crm-join\n${String(email).toLowerCase()}\n${token}`).digest('hex');
}

// $1 email, $2 role label, $3 token (made here, like Twenty: 32 random bytes, hex).
const INVITE = `WITH ${WS},
r AS (SELECT r.id FROM core.role r JOIN w ON w.id = r."workspaceId" WHERE r.label = $2 LIMIT 1)
INSERT INTO core."appToken" ("workspaceId", type, value, "expiresAt", context)
SELECT w.id, 'INVITATION_TOKEN', $3, now() + interval '30 days',
       jsonb_build_object('email', $1::text) || coalesce((SELECT jsonb_build_object('roleId', r.id::text) FROM r), '{}'::jsonb)
  FROM w
RETURNING id::text AS id, (SELECT "inviteHash" FROM w) AS invite_hash`;

// $1 invitation id, $2 role label.
const REROLE = `WITH ${WS},
r AS (SELECT r.id FROM core.role r JOIN w ON w.id = r."workspaceId" WHERE r.label = $2 LIMIT 1)
UPDATE core."appToken" t SET context = t.context || jsonb_build_object('roleId', (SELECT id::text FROM r)), "updatedAt" = now()
 WHERE t.id = $1::uuid AND t.type = 'INVITATION_TOKEN' AND EXISTS (SELECT 1 FROM r)
RETURNING t.id::text AS id`;

const WITHDRAW = `UPDATE core."appToken" SET "deletedAt" = now(), "updatedAt" = now()
 WHERE id = $1::uuid AND type = 'INVITATION_TOKEN' AND "deletedAt" IS NULL
RETURNING id::text AS id`;

function prepare(j) {
  const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
  if (j.op === 'list') return { ...base, sql: LIST, params: [] };
  if (j.dryRun) {
    const status = j.op === 'deactivate' ? 'would-deactivate' : (j.reasons || []).includes('create') ? 'would-create' : 'would-update';
    return { ...base, result: { status, note: 'dry run' } };
  }
  const acc = j.account;
  if (j.op === 'deactivate') {
    if (acc && acc.pending) return { ...base, sql: WITHDRAW, params: [String(acc.id)] };
    return { ...base, result: { status: 'blocked', id: acc && acc.id, note: "Twenty can't deactivate accounts; access is refused at the door" } };
  }
  const role = ROLE[j.person.role] || ROLE.member;
  if (!acc) {
    const token = require('crypto').randomBytes(32).toString('hex');
    return { ...base, sql: INVITE, params: [j.person.email, role, token], token };
  }
  if (acc.pending) {
    if (acc.role === j.person.role) return { ...base, result: { status: 'invited', id: acc.id, note: 'invitation in Twenty; waiting for them to join' } };
    return { ...base, sql: REROLE, params: [String(acc.id), role] };
  }
  const note = acc.role !== j.person.role ? `make them ${j.person.role === 'admin' ? 'an Admin' : 'a Member'} in the CRM's settings (Members)` : undefined;
  return { ...base, result: { status: note ? 'manual' : 'active', id: acc.id, note } };
}

const isAdminRole = (labels) => /(^|,)admin(,|$)/i.test(labels || '');

function finish(p, rows, settings, error) {
  const base = { app: p.app, label: p.label, op: p.op, reasons: p.reasons, person: p.person, account: p.account, dryRun: p.dryRun };
  if (p.result) return { ...base, ...p.result };
  if (error) return { ...base, status: 'error', note: `CRM database: ${error}` };
  rows = rows.filter((r) => r && r.id !== undefined && r.id !== null);
  if (p.op === 'list') {
    const protectedEmails = (settings.twenty && settings.twenty.protected) || [];
    return {
      ...base,
      status: 'ok',
      blockedNote: "Twenty can't deactivate accounts: the CRM refuses them at the sign-in gate; the account and its records stay",
      accounts: rows.filter((r) => r.kind !== 'workspace').map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name || undefined,
        active: true,
        pending: r.kind === 'invite',
        role: isAdminRole(r.role) ? 'admin' : 'member',
        // Joined members can't be deactivated; open invitations can be withdrawn.
        canDeactivate: r.kind === 'invite',
        protected: protectedEmails.includes(String(r.email).toLowerCase()),
      })),
    };
  }
  if (p.op === 'deactivate') {
    // Nothing updated = already withdrawn (often by another sync started by
    // the same change a moment earlier): the outcome is the same.
    return { ...base, status: 'deactivated', id: p.account.id, note: 'invitation withdrawn' };
  }
  if (p.account && p.account.pending) {
    if (!rows.length) return { ...base, status: 'error', note: 'CRM database: no such invitation any more' };
    return { ...base, status: 'invited', id: p.account.id, note: 'invitation in Twenty updated to the new role' };
  }
  // A new invitation.
  if (!rows.length) return { ...base, status: 'manual', note: "the CRM isn't set up yet: a workspace admin opens it once to create the workspace" };
  const host = settings.twenty && settings.twenty.host;
  const bridgeKey = settings.twenty && settings.twenty.bridgeKey;
  const link = bridgeKey
    ? `https://${host}/crm/sso?join=${p.token}&sig=${joinSignature(bridgeKey, p.person.email, p.token)}`
    : `https://${host}/invite/${rows[0].invite_hash}?inviteToken=${p.token}&email=${encodeURIComponent(p.person.email)}`;
  const name = (p.person.name || '').split(' ')[0] || 'Hi';
  return {
    ...base,
    status: 'invited',
    id: rows[0].id,
    note: 'invitation in Twenty (Members > Invite)',
    link,
    mail: {
      subject: `Your ${settings.workspaceName || ''} CRM account`.replace('  ', ' '),
      text: `${name},\n\nYou now have the CRM (Twenty). Join it here (the link works for ${p.person.email} only, for 30 days):\n\n` +
        `  ${link}\n\nSign in with your work account first if you are asked to.\n`,
    },
  };
}

module.exports = { prepare, finish, joinSignature };
