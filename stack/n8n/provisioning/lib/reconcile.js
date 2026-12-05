// The provisioning rules, as pure functions (no I/O; tested in test/).
//
// Authentik says who should have which app (groups app-<app> and
// app-<app>-admin); each adapter lists the accounts an app has. This file
// compares the two and decides what to do:
//   - someone should have the app but has no account  -> ensure (create/invite)
//   - their account is deactivated                     -> ensure (reactivate)
//   - their role or email in the app is out of date    -> ensure (update)
//   - the adapter says the account needs something      -> ensure (update)
//     (account.needs, e.g. ['team'])
//   - an active account nobody should have             -> deactivate
// Accounts are never deleted. Accounts an adapter marks `protected`
// (break-glass admins, bots, the API user, an app's owner) are never touched.

// Accounts are matched to people by the app's account id, remembered from an
// earlier sync in attributes.provisioning.<app>.id, else by email.
const norm = (email) => String(email || '').trim().toLowerCase();

// Adapters that work in another app, and that app's profile: Social's
// adapter manages its Chat channels.
const NEEDS = { social: 'chat' };

// Which apps exist (from the app groups) and are switched on in this
// workspace (COMPOSE_PROFILES), each with its member and admin group names.
// An app has an adapter if either of its groups names one. An adapter whose
// app in NEEDS is off is left out.
function registry(groups, settings) {
  const apps = {};
  for (const g of groups) {
    const p = g.attributes.provision;
    if (!p || !p.app) continue;
    const a = (apps[p.app] = apps[p.app] || { app: p.app, label: p.label || p.app, adapter: null, groups: {} });
    if (p.adapter) a.adapter = p.adapter;
    a.groups[p.role === 'admin' ? 'admin' : 'member'] = g.name;
  }
  const profiles = new Set(settings.profiles || []);
  const appSettings = settings.apps || {};
  return Object.values(apps)
    .filter((a) => a.adapter)
    .filter((a) => profiles.has(a.app))
    .filter((a) => !NEEDS[a.adapter] || profiles.has(NEEDS[a.adapter]))
    .filter((a) => !(appSettings[a.app] && appSettings[a.app].paused))
    .map((a) => ({
      ...a,
      workflowId: 'provision-adapter-' + a.adapter,
      // A per-app switch (--live chat / --dry-run chat) beats the global one.
      dryRun: appSettings[a.app] && appSettings[a.app].dryRun !== undefined ? !!appSettings[a.app].dryRun : !!settings.dryRun,
    }))
    .sort((x, y) => x.app.localeCompare(y.app));
}

// People who should have `app`: active, real (not service accounts), with an
// email, in the app's member or admin group. Admin wins.
function desired(app, users) {
  const out = [];
  for (const u of users) {
    if (!u.is_active || u.type !== 'internal' || !u.email) continue;
    const isAdmin = app.groups.admin && u.groups.includes(app.groups.admin);
    const isMember = app.groups.member && u.groups.includes(app.groups.member);
    if (!isAdmin && !isMember) continue;
    out.push(person(u, isAdmin ? 'admin' : 'member', app.app));
  }
  return out;
}

function person(u, role, app) {
  const prev = ((u.attributes || {}).provisioning || {})[app] || {};
  return {
    pk: u.pk,
    uuid: u.uuid,
    username: u.username,
    name: u.name,
    email: u.email,
    role,
    knownId: prev.id || null,
    // What the last sync recorded (e.g. "invited" on <date>), so apps without
    // a pending state of their own don't email the same invitation every hour.
    prevStatus: prev.status || null,
    prevAt: prev.at || null,
  };
}

// Allowed deactivations in one run for one app before the breaker trips:
// always up to `min`, more only up to `fraction` of the app's managed
// accounts.
function deactivationLimit(activeManaged, breaker = {}) {
  const min = breaker.min !== undefined ? breaker.min : 3;
  const fraction = breaker.fraction !== undefined ? breaker.fraction : 0.25;
  return Math.max(min, Math.ceil(activeManaged * fraction));
}

// Compare. `scope` limits the run to one person ({pk, email, knownIds}) for
// a webhook about a single user; otherwise every account is considered.
// Returns {actions, unchanged, breaker, blocked}.
//
// Accounts that can't be deactivated (account.canDeactivate false, or the
// whole app with canDeactivate false: Twenty's joined members) get no
// deactivate action; they come back in `blocked` instead. Their hard stop is
// Caddy's group check in front of the app.
function diff(app, want, accounts, { scope = null, breaker = {}, bulkOk = false, canDeactivate = true } = {}) {
  const byId = new Map();
  const byEmail = new Map();
  for (const acc of accounts) {
    if (acc.id !== undefined && acc.id !== null) byId.set(String(acc.id), acc);
    if (acc.email) {
      const k = norm(acc.email);
      // Several accounts with one email (rare): prefer an active one.
      if (!byEmail.has(k) || (!byEmail.get(k).active && acc.active)) byEmail.set(k, acc);
    }
  }

  const matched = new Set();
  const actions = [];
  const unchanged = [];
  for (const p of want) {
    if (scope && p.pk !== scope.pk) continue;
    let acc = (p.knownId && byId.get(String(p.knownId))) || byEmail.get(norm(p.email)) || null;
    if (acc) matched.add(acc);
    if (acc && acc.protected) {
      unchanged.push({ person: p, account: acc, note: 'protected account' });
      continue;
    }
    const reasons = [];
    if (!acc) reasons.push('create');
    else {
      if (!acc.active) reasons.push('reactivate');
      if (acc.role && acc.role !== p.role) reasons.push('role');
      if (acc.email && norm(acc.email) !== norm(p.email)) reasons.push('email');
      if (acc.pending) reasons.push('pending');
      // Anything else the adapter found out of date (e.g. Booking: not on the
      // company's team yet).
      if (Array.isArray(acc.needs)) reasons.push(...acc.needs);
      // Apps that sign in through Authentik and key the account on the
      // person's Authentik id (Chat) report that id as
      // `signInId`: null or another id means it isn't linked to them yet.
      if (acc.signInId !== undefined && String(acc.signInId) !== String(p.pk)) reasons.push('sign-in');
    }
    if (reasons.length === 0) unchanged.push({ person: p, account: acc });
    else actions.push({ op: 'ensure', reasons, person: p, account: acc });
  }

  // Accounts nobody should have any more.
  const wantedEmails = new Set(want.map((p) => norm(p.email)));
  const wantedIds = new Set(want.map((p) => p.knownId).filter(Boolean).map(String));
  const removals = [];
  for (const acc of accounts) {
    if (matched.has(acc) || acc.protected || !acc.active) continue;
    // A second open invitation for someone who already has one (two syncs
    // at once, before the lock): withdraw the extra one.
    const extraInvite = acc.pending && wantedEmails.has(norm(acc.email));
    if (!extraInvite && (wantedIds.has(String(acc.id)) || wantedEmails.has(norm(acc.email)))) continue;
    if (scope) {
      const mine = norm(acc.email) === norm(scope.email) || (scope.knownId && String(acc.id) === String(scope.knownId));
      if (!mine) continue;
    }
    removals.push({ op: 'deactivate', reasons: ['no access'], person: null, account: acc });
  }

  const can = (acc) => canDeactivate && acc.canDeactivate !== false;
  const blocked = removals.filter((r) => !can(r.account)).map((r) => r.account);
  const doable = removals.filter((r) => can(r.account));
  const activeManaged = accounts.filter((a) => a.active && !a.protected && can(a)).length;
  const limit = deactivationLimit(activeManaged, breaker);
  let tripped = null;
  if (doable.length > limit && !bulkOk) {
    tripped = { wanted: doable.length, limit, accounts: doable.map((r) => r.account.email || String(r.account.id)) };
  } else {
    actions.push(...doable);
  }
  return { actions, unchanged, breaker: tripped, blocked };
}

// What to record on the person in Authentik for this app (People page).
// Kept small: status, a human note, the app's account id, when.
function statusEntry(result, now) {
  const e = { status: result.status, at: now };
  if (result.id !== undefined && result.id !== null) e.id = String(result.id);
  if (result.note) e.note = String(result.note).slice(0, 300);
  // Where to start in the app while their invitation is open (the launcher's
  // tile opens it): an https link only.
  if (typeof result.link === 'string' && /^https:\/\/[^\s"<>]+$/.test(result.link)) e.link = result.link.slice(0, 600);
  return e;
}

module.exports = { registry, desired, diff, deactivationLimit, statusEntry, norm };
