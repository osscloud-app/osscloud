// Projects (Plane CE), public API v1 with an API token (PLANE_TOKEN, made
// in Plane: Profile settings -> API tokens, by a workspace admin) for the
// workspace PLANE_WORKSPACE. The token sees every project, so app-pm members
// can see projects they aren't in inside Plane.

import { fail, stamp, html, text, str, limit } from './util.mjs';

const base = (ctx) => `/api/v1/workspaces/${encodeURIComponent(ctx.apps.pm.workspace)}`;
const results = (b) => (Array.isArray(b) ? b : b && Array.isArray(b.results) ? b.results : []);
const link = (ctx, p, i) => `https://${ctx.apps.pm.host}/${ctx.apps.pm.workspace}/projects/${p}/issues/${i}`;

const issue = (x, ctx, pid) => ({
  id: x.id, number: x.sequence_id || undefined,
  title: x.name, priority: x.priority, state: x.state_detail ? x.state_detail.name : x.state,
  due: x.target_date || undefined, created_at: x.created_at,
  url: link(ctx, pid, x.id),
});

const project = str('Project id (from projects_list)', 64);
const issueId = str('Issue id (from projects_search_issues)', 64);

async function states(ctx, pid) {
  return results((await ctx.apps.pm.call('GET', `${base(ctx)}/projects/${pid}/states/`)).body);
}

// A project's members ({ id, name, email }), without Plane's bot users, and labels ({ id, name }).
async function members(ctx, pid) {
  const list = results((await ctx.apps.pm.call('GET', `${base(ctx)}/projects/${pid}/members/`)).body);
  return list.map((m) => m.member && typeof m.member === 'object' ? m.member : m)
    .filter((u) => !u.is_bot && !/^bot_user_/i.test(String(u.email || '')))
    .map((u) => ({
    id: u.id, email: String(u.email || '').toLowerCase(),
    name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.display_name || u.email || u.id,
  }));
}
async function labels(ctx, pid) {
  return results((await ctx.apps.pm.call('GET', `${base(ctx)}/projects/${pid}/labels/`)).body).map((l) => ({ id: l.id, name: l.name }));
}
// The member each name or email in `who` names; throws on one that fits none or several.
function pickMembers(all, who) {
  return who.map((w) => {
    const q = String(w).trim().toLowerCase();
    let hit = all.filter((m) => m.email === q || m.name.toLowerCase() === q);
    if (!hit.length) hit = all.filter((m) => m.name.toLowerCase().split(/\s+/).includes(q) || m.email.split('@')[0] === q);
    if (hit.length === 1) return hit[0];
    throw fail(hit.length
      ? `More than one project member fits "${w}": ${hit.map((m) => `${m.name} (${m.email})`).join(', ')}. Give their email.`
      : `Nobody in this project fits "${w}". Its members: ${all.map((m) => `${m.name} (${m.email})`).join(', ') || 'none'}.`);
  });
}
const nameList = (ids, all) => (ids || []).map((id) => (all.find((x) => x.id === (id && id.id ? id.id : id)) || {}).name || id);

export default [
  {
    name: 'projects_list', app: 'pm', title: 'List projects',
    description: 'The workspace\'s projects in Plane, with their ids.',
    input: { properties: {} },
    async run(_a, ctx) {
      const { body } = await ctx.apps.pm.call('GET', `${base(ctx)}/projects/`);
      return { projects: results(body).filter((p) => !p.archived_at).map((p) => ({ id: p.id, name: p.name, key: p.identifier, description: p.description || undefined })) };
    },
  },
  {
    name: 'projects_search_issues', app: 'pm', title: 'Find issues in a project',
    description: 'Issues in one project, newest first, optionally only those whose title contains some text.',
    input: { properties: { project_id: project, query: str('Text in the title', 100), limit: limit(50) }, required: ['project_id'] },
    async run({ project_id, query, limit: n = 20 }, ctx) {
      const [{ body }, st] = await Promise.all([
        ctx.apps.pm.call('GET', `${base(ctx)}/projects/${project_id}/issues/`, { query: { per_page: 100, order_by: '-created_at' } }),
        states(ctx, project_id),
      ]);
      const name = Object.fromEntries(st.map((s) => [s.id, s.name]));
      const q = (query || '').toLowerCase();
      return {
        issues: results(body).filter((x) => !q || String(x.name).toLowerCase().includes(q)).slice(0, n)
          .map((x) => ({ ...issue(x, ctx, project_id), state: name[x.state] || x.state })),
      };
    },
  },
  {
    name: 'projects_get_issue', app: 'pm', title: 'Open an issue',
    description: 'One issue with its description, links and latest comments.',
    input: { properties: { project_id: project, issue_id: issueId }, required: ['project_id', 'issue_id'] },
    async run({ project_id, issue_id }, ctx) {
      const p = `${base(ctx)}/projects/${project_id}/issues/${issue_id}`;
      const [{ body: x }, { body: c }, { body: l }, st, who, tags] = await Promise.all([
        ctx.apps.pm.call('GET', p + '/'),
        ctx.apps.pm.call('GET', p + '/comments/'),
        ctx.apps.pm.call('GET', p + '/links/'),
        states(ctx, project_id),
        members(ctx, project_id).catch(() => []),
        labels(ctx, project_id).catch(() => []),
      ]);
      const name = Object.fromEntries(st.map((s) => [s.id, s.name]));
      return {
        ...issue(x, ctx, project_id), state: name[x.state] || x.state,
        assignees: nameList(x.assignees, who), labels: nameList(x.labels, tags),
        description: text(x.description_html || x.description_stripped || ''),
        links: results(l).map((k) => ({ title: k.title || undefined, url: k.url })),
        comments: results(c).slice(-15).map((k) => ({ at: k.created_at, text: text(k.comment_html || k.comment_stripped || '') })),
      };
    },
  },
  {
    name: 'projects_create_issue', app: 'pm', write: true, title: 'Create an issue',
    description: 'Create an issue in a project, optionally with a link back to where it came from (a help desk ticket or CRM record).',
    input: {
      properties: {
        project_id: project,
        title: str('Issue title', 255),
        description: str('Details', 20000),
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low', 'none'] },
        due: str('Due date, YYYY-MM-DD', 10),
        link_url: str('Link to the source (ticket or CRM record URL)', 1000),
        link_title: str('Name for that link', 100),
      },
      required: ['project_id', 'title'],
    },
    async run(a, ctx) {
      if (a.due && !/^\d{4}-\d{2}-\d{2}$/.test(a.due)) throw fail('Give the due date as YYYY-MM-DD.');
      if (a.link_url && !/^https:\/\//.test(a.link_url)) throw fail('The link must start with https://');
      const { body: x } = await ctx.apps.pm.call('POST', `${base(ctx)}/projects/${a.project_id}/issues/`, {
        json: {
          name: a.title,
          description_html: html(`${a.description || ''}\n\n— ${stamp(ctx)}`.trim()),
          priority: a.priority || 'none',
          ...(a.due ? { target_date: a.due } : {}),
        },
      });
      if (a.link_url) {
        await ctx.apps.pm.call('POST', `${base(ctx)}/projects/${a.project_id}/issues/${x.id}/links/`, { json: { url: a.link_url, title: a.link_title || 'Source' } });
      }
      return { created: true, ...issue(x, ctx, a.project_id) };
    },
  },
  {
    name: 'projects_comment', app: 'pm', write: true, title: 'Comment on an issue',
    description: 'Add a comment to an issue.',
    input: { properties: { project_id: project, issue_id: issueId, comment: str('The comment', 10000) }, required: ['project_id', 'issue_id', 'comment'] },
    async run({ project_id, issue_id, comment }, ctx) {
      await ctx.apps.pm.call('POST', `${base(ctx)}/projects/${project_id}/issues/${issue_id}/comments/`, { json: { comment_html: html(`${comment}\n\n— ${stamp(ctx)}`) } });
      return { added: true, url: link(ctx, project_id, issue_id) };
    },
  },
  {
    name: 'projects_add_link', app: 'pm', write: true, title: 'Link an issue to something',
    description: 'Add a link to an existing issue, for example back to the help desk ticket or CRM record it came from. Check projects_get_issue first: the link may already be there.',
    input: { properties: { project_id: project, issue_id: issueId, url: str('The link (https://...)', 1000), title: str('Name for that link', 100) }, required: ['project_id', 'issue_id', 'url'] },
    async run({ project_id, issue_id, url, title }, ctx) {
      if (!/^https:\/\//.test(url)) throw fail('The link must start with https://');
      await ctx.apps.pm.call('POST', `${base(ctx)}/projects/${project_id}/issues/${issue_id}/links/`, { json: { url, title: title || 'Link' } });
      return { added: true, url: link(ctx, project_id, issue_id) };
    },
  },
  {
    name: 'projects_set_state', app: 'pm', write: true, title: 'Move an issue to another state',
    description: 'Change an issue\'s state by name (for example Todo, In Progress, Done, as the project names them).',
    input: { properties: { project_id: project, issue_id: issueId, state: str('State name', 60) }, required: ['project_id', 'issue_id', 'state'] },
    async run({ project_id, issue_id, state }, ctx) {
      const st = await states(ctx, project_id);
      const s = st.find((x) => x.name.toLowerCase() === state.toLowerCase());
      if (!s) throw fail(`That project has no state "${state}". Its states: ${st.map((x) => x.name).join(', ')}.`);
      await ctx.apps.pm.call('PATCH', `${base(ctx)}/projects/${project_id}/issues/${issue_id}/`, { json: { state: s.id } });
      return { updated: true, state: s.name, url: link(ctx, project_id, issue_id) };
    },
  },
  {
    name: 'projects_update_issue', app: 'pm', write: true, title: 'Change or assign an issue',
    description: 'Change an issue: its title, description, priority or due date, who it is assigned to, or its labels. '
      + 'assignees and labels are the whole new list (an empty list clears it): read projects_get_issue first and keep the ones that stay. A new description replaces the old one.',
    input: {
      properties: {
        project_id: project,
        issue_id: issueId,
        title: str('New title', 255),
        description: str('New description (replaces the old one)', 20000),
        priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low', 'none'] },
        due: str('New due date, YYYY-MM-DD, or "none" to clear it', 10),
        assignees: { type: 'array', maxItems: 20, items: str('A project member\'s name or email', 200), description: 'Everyone it is assigned to' },
        labels: { type: 'array', maxItems: 20, items: str('A label\'s name', 100), description: 'All its labels, by name' },
      },
      required: ['project_id', 'issue_id'],
    },
    async run(a, ctx) {
      const json = {};
      if (a.title !== undefined) {
        if (!String(a.title).trim()) throw fail('The title can\'t be empty.');
        json.name = String(a.title).trim();
      }
      if (a.description !== undefined) json.description_html = html(`${a.description}\n\n— ${stamp(ctx)}`.trim());
      if (a.priority) json.priority = a.priority;
      if (a.due !== undefined) {
        if (String(a.due).trim().toLowerCase() === 'none') json.target_date = null;
        else if (/^\d{4}-\d{2}-\d{2}$/.test(a.due)) json.target_date = a.due;
        else throw fail('Give the due date as YYYY-MM-DD, or "none".');
      }
      let who = [];
      let tags = [];
      if (a.assignees) {
        who = await members(ctx, a.project_id);
        json.assignees = [...new Set(pickMembers(who, a.assignees).map((m) => m.id))];
      }
      if (a.labels) {
        tags = await labels(ctx, a.project_id);
        json.labels = a.labels.map((n) => {
          const t = tags.find((x) => x.name.toLowerCase() === String(n).trim().toLowerCase());
          if (!t) throw fail(`That project has no label "${n}". Its labels: ${tags.map((x) => x.name).join(', ') || 'none'}.`);
          return t.id;
        });
      }
      if (!Object.keys(json).length) throw fail('Say what to change: title, description, priority, due, assignees or labels.');
      const { body: x } = await ctx.apps.pm.call('PATCH', `${base(ctx)}/projects/${a.project_id}/issues/${a.issue_id}/`, { json });
      const st = await states(ctx, a.project_id).catch(() => []);
      const s = st.find((y) => y.id === x.state);
      const out = { updated: true, ...issue(x, ctx, a.project_id), ...(s ? { state: s.name } : {}) };
      if (a.assignees) out.assignees = nameList(x.assignees, who);
      if (a.labels) out.labels = nameList(x.labels, tags);
      return out;
    },
  },
];
