// Sign (Documenso). People sign in through Authentik and Documenso creates
// their account on the first sign-in, so there's nothing to create here. It
// has no admin API (only its admin page), so n8n works through n8n's Postgres
// node as the role prov_documenso, which may only read users, change
// `disabled`, end sessions, read organisations and their groups, and add and
// remove organisation members (scripts/setup-provisioning.sh).
// Workflow "Provision · documenso":
//   Prepare (prepare) -> Run SQL (only when there is SQL) -> Finish (finish)
//
// With settings.documenso.organisation (DOCUMENSO_ORGANISATION: an
// organisation's name or url slug), everyone with Sign is added to that
// organisation, in its internal MEMBER group, once their account exists;
// the list marks accounts not in it yet with needs ['organisation'].
// Deactivate = disabled, open sessions ended (Documenso's own "Disable user"
// doesn't end sessions), and removed from that organisation unless they own
// it. Documents and signatures stay. Documenso's ADMIN role and organisation
// roles above MEMBER stay manual.
// Re-check these columns when upgrading Documenso: "User" (id, email, name,
// disabled), "Session" ("userId"), "Organisation" (id, type, name, url,
// "ownerUserId"), "OrganisationGroup" (id, "organisationId", type,
// "organisationRole"), "OrganisationMember" (id, "createdAt", "updatedAt",
// "userId", "organisationId", unique on "userId", "organisationId"),
// "OrganisationGroupMember" (id, "groupId", "organisationMemberId"), and the
// id format (prefix_ plus 16 letters).

const orgOf = (settings) => String((settings && settings.documenso && settings.documenso.organisation) || '').trim();

// The organisation named by $n: by url slug, else by name when no url matches.
const ORG = (n) => `o AS (SELECT id, name, "ownerUserId" FROM "Organisation" WHERE type = 'ORGANISATION' AND ` +
  `(url = $${n} OR (lower(name) = lower($${n}) AND NOT EXISTS (SELECT 1 FROM "Organisation" WHERE type = 'ORGANISATION' AND url = $${n}))))`;
// One organisation found.
const ONE = '(SELECT count(*) FROM o) = 1';
// A Documenso-style id: prefix_ and 16 letters from its alphabet.
const ID = (prefix) => `'${prefix}_' || (SELECT string_agg(substr('abcdefhiklmnorstuvwxyz', floor(random() * 22)::int + 1, 1), '') FROM generate_series(1, 16))`;

function prepare(j, settings) {
  const base = { app: j.app, label: j.label, op: j.op, reasons: j.reasons, person: j.person || null, account: j.account || null, dryRun: !!j.dryRun };
  const org = orgOf(settings);
  if (j.op === 'list') {
    if (!org) return { ...base, sql: 'SELECT id, email, name, disabled FROM "User" ORDER BY id', params: [] };
    return {
      ...base,
      sql: `WITH ${ORG(1)} SELECT u.id, u.email, u.name, u.disabled, ` +
        `(${ONE} AND EXISTS (SELECT 1 FROM "OrganisationMember" m WHERE m."userId" = u.id AND m."organisationId" IN (SELECT id FROM o))) AS in_org ` +
        'FROM "User" u ORDER BY u.id',
      params: [org],
    };
  }
  if (j.op === 'ensure' && !j.account) {
    return { ...base, result: { status: 'pending', note: 'account is created on their first sign-in to Sign' } };
  }
  if (j.dryRun) {
    return { ...base, result: { status: j.op === 'deactivate' ? 'would-deactivate' : 'would-update', note: 'dry run' } };
  }
  const id = Number(j.account.id);
  if (j.op === 'deactivate') {
    if (!org) {
      return {
        ...base,
        sql: 'WITH u AS (UPDATE "User" SET disabled = true WHERE id = $1 RETURNING id), ' +
          's AS (DELETE FROM "Session" WHERE "userId" = $1 RETURNING 1) SELECT id FROM u',
        params: [id],
      };
    }
    return {
      ...base,
      sql: `WITH ${ORG(2)}, ` +
        'u AS (UPDATE "User" SET disabled = true WHERE id = $1 RETURNING id), ' +
        's AS (DELETE FROM "Session" WHERE "userId" = $1 RETURNING 1), ' +
        `m AS (DELETE FROM "OrganisationMember" WHERE "userId" = $1 AND ${ONE} AND "organisationId" IN (SELECT id FROM o WHERE "ownerUserId" <> $1) RETURNING id) ` +
        'SELECT u.id, (SELECT count(*) FROM o) AS orgs, (SELECT min(name) FROM o) AS org_name, (SELECT count(*) FROM m) AS removed, ' +
        'EXISTS (SELECT 1 FROM o WHERE "ownerUserId" = $1) AS owner FROM u',
      params: [id, org],
    };
  }
  if (j.op === 'ensure') {
    if (!org) {
      if (j.account.active) return { ...base, result: { status: 'active', id: j.account.id } };
      return { ...base, sql: 'UPDATE "User" SET disabled = false WHERE id = $1 RETURNING id', params: [id] };
    }
    const enable = j.account.active ? '' : 'e AS (UPDATE "User" SET disabled = false WHERE id = $1 RETURNING id), ';
    return {
      ...base,
      sql: `WITH ${ORG(2)}, ` +
        `g AS (SELECT id FROM "OrganisationGroup" WHERE ${ONE} AND "organisationId" IN (SELECT id FROM o) ` +
        "AND type = 'INTERNAL_ORGANISATION' AND \"organisationRole\" = 'MEMBER' ORDER BY id LIMIT 1), " +
        enable +
        'm AS (INSERT INTO "OrganisationMember" (id, "createdAt", "updatedAt", "userId", "organisationId") ' +
        `SELECT ${ID('member')}, now(), now(), u.id, o.id FROM "User" u, o, g WHERE u.id = $1 ` +
        'ON CONFLICT ("userId", "organisationId") DO NOTHING RETURNING id), ' +
        'gm AS (INSERT INTO "OrganisationGroupMember" (id, "groupId", "organisationMemberId") ' +
        `SELECT ${ID('group_member')}, g.id, m.id FROM g, m) ` +
        'SELECT u.id, (SELECT count(*) FROM o) AS orgs, (SELECT min(name) FROM o) AS org_name, (SELECT count(*) FROM g) AS groups, (SELECT count(*) FROM m) AS added ' +
        'FROM "User" u WHERE u.id = $1',
      params: [id, org],
    };
  }
  return { ...base, result: { status: 'error', note: `unknown op ${j.op}` } };
}

// Documenso's own system accounts (service account, placeholder for deleted
// accounts) are never managed.
function isProtected(u, settings) {
  const local = String(u.email || '').split('@')[0];
  return ['serviceaccount', 'deleted-account'].includes(local) ||
    ((settings.documenso && settings.documenso.protected) || []).includes(String(u.email).toLowerCase());
}

// Why the organisation can't be used, from the count of matches.
function orgProblem(org, orgs) {
  if (orgs === 0) return `no Sign organisation named "${org}" (DOCUMENSO_ORGANISATION)`;
  return `${orgs} Sign organisations are named "${org}"; set DOCUMENSO_ORGANISATION to its url slug`;
}

function finish(p, rows, settings, error) {
  const base = { app: p.app, label: p.label, op: p.op, reasons: p.reasons, person: p.person, account: p.account, dryRun: p.dryRun };
  if (p.result) return { ...base, ...p.result };
  if (error) return { ...base, status: 'error', note: `sign database: ${error}` };
  rows = rows.filter((r) => r && r.id !== undefined);
  const org = orgOf(settings);
  if (p.op === 'list') {
    return {
      ...base,
      status: 'ok',
      accounts: rows.map((u) => ({
        id: u.id, email: u.email, name: u.name, active: !u.disabled, role: null, protected: isProtected(u, settings),
        ...(org && !u.in_org ? { needs: ['organisation'] } : {}),
      })),
    };
  }
  if (rows.length === 0) return { ...base, status: 'error', note: 'sign database: no such user any more' };
  const r = rows[0];
  const orgs = Number(r.orgs);
  // The organisation's own name when exactly one matched, else the setting.
  const shown = (orgs === 1 && r.org_name) || org;
  if (p.op === 'deactivate') {
    if (!org) return { ...base, status: 'deactivated', id: p.account.id, note: 'disabled and signed out; documents kept' };
    const left = orgs !== 1 ? `not removed from an organisation: ${orgProblem(org, orgs)}`
      : r.owner ? `still in "${shown}" (they own it)`
      : Number(r.removed) > 0 ? `removed from "${shown}"` : `not in "${shown}"`;
    return { ...base, status: 'deactivated', id: p.account.id, note: `disabled and signed out; ${left}; documents kept` };
  }
  const enabled = p.account && !p.account.active;
  if (!org) return { ...base, status: 'active', id: p.account.id, note: 'enabled again' };
  if (orgs !== 1) return { ...base, status: 'error', id: p.account.id, note: (enabled ? 'enabled again; ' : '') + orgProblem(org, orgs) };
  if (Number(r.groups) === 0) return { ...base, status: 'error', id: p.account.id, note: `Sign organisation "${shown}" has no member group` };
  const parts = [enabled && 'enabled again', Number(r.added) > 0 && `added to "${shown}"`].filter(Boolean);
  return { ...base, status: 'active', id: p.account.id, ...(parts.length ? { note: parts.join('; ') } : {}) };
}

module.exports = { prepare, finish };
