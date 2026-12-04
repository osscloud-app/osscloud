// Chat (Mattermost). Reads go through a provisioner token of the server's
// own (MCP_CHAT_ADMIN_TOKEN) but only for channels the person is a member of, checked
// on every call. Posts come from the Assistant bot (MCP_CHAT_BOT_TOKEN, made
// by scripts/setup-mcp.sh) and say who they're for; nothing is posted in a
// person's own name.

import { fail, stamp, clip, str, limit, isEmail } from './util.mjs';

const cache = { team: null, bot: null };

async function teamId(ctx) {
  if (cache.team) return cache.team;
  const { body } = await ctx.apps.chat.admin('GET', `/api/v4/teams/name/${encodeURIComponent(ctx.apps.chat.team)}`);
  return (cache.team = body.id);
}
async function botId(ctx) {
  if (cache.bot) return cache.bot;
  const { body } = await ctx.apps.chat.bot('GET', '/api/v4/users/me');
  return (cache.bot = body.id);
}
async function userByEmail(ctx, email) {
  const r = await ctx.apps.chat.admin('GET', `/api/v4/users/email/${encodeURIComponent(email)}`, { ok: [404] });
  if (r.status === 404 || !r.body || r.body.delete_at) return null;
  return r.body;
}
async function me(ctx) {
  const u = await userByEmail(ctx, ctx.user.email);
  if (!u) throw fail('You don\'t have a Chat account yet.');
  return u;
}
// A channel by its name (town-square), display name or id, that the person is in.
async function channelFor(ctx, uid, ref) {
  const tid = await teamId(ctx);
  const { body } = await ctx.apps.chat.admin('GET', `/api/v4/users/${uid}/teams/${tid}/channels`);
  const r = String(ref).replace(/^[#~]/, '').toLowerCase();
  const c = (body || []).find((x) => x.id === ref || x.name === r || String(x.display_name).toLowerCase() === r);
  if (!c) throw fail(`You're not in a channel called "${ref}".`);
  return c;
}

export default [
  {
    name: 'chat_list_channels', app: 'chat', title: 'List my chat channels',
    description: 'The Chat channels you\'re a member of.',
    input: { properties: {} },
    async run(_a, ctx) {
      const u = await me(ctx);
      const { body } = await ctx.apps.chat.admin('GET', `/api/v4/users/${u.id}/teams/${await teamId(ctx)}/channels`);
      return {
        channels: (body || []).filter((c) => c.type === 'O' || c.type === 'P')
          .map((c) => ({ name: c.name, title: c.display_name, private: c.type === 'P', purpose: c.purpose || undefined })),
      };
    },
  },
  {
    name: 'chat_read_channel', app: 'chat', title: 'Read a chat channel',
    description: 'The latest messages in a Chat channel you\'re a member of, oldest first.',
    input: { properties: { channel: str('Channel name, e.g. sales or town-square', 64), limit: limit(100) }, required: ['channel'] },
    async run({ channel, limit: n = 30 }, ctx) {
      const u = await me(ctx);
      const c = await channelFor(ctx, u.id, channel);
      const { body } = await ctx.apps.chat.admin('GET', `/api/v4/channels/${c.id}/posts`, { query: { per_page: n } });
      const posts = (body.order || []).map((id) => body.posts[id]).filter((p) => p && !p.type);
      const ids = [...new Set(posts.map((p) => p.user_id))];
      const users = ids.length ? (await ctx.apps.chat.admin('POST', '/api/v4/users/ids', { json: ids })).body : [];
      const name = Object.fromEntries((users || []).map((x) => [x.id, [x.first_name, x.last_name].filter(Boolean).join(' ') || x.username]));
      return {
        channel: c.display_name,
        messages: posts.reverse().map((p) => ({ at: new Date(p.create_at).toISOString(), from: name[p.user_id] || 'someone', text: clip(p.message, 1500), in_thread: !!p.root_id || undefined })),
      };
    },
  },
  {
    name: 'chat_post', app: 'chat', write: true, title: 'Post in chat',
    description: 'Post a message in a Chat channel you\'re in, or send a colleague a direct message. It comes from the Assistant bot and says it\'s from you.',
    input: {
      properties: {
        channel: str('Channel name (or give to_email instead)', 64),
        to_email: str('A colleague\'s work email, for a direct message', 200),
        message: str('The message (Markdown)', 8000),
      },
      required: ['message'],
    },
    async run({ channel, to_email, message }, ctx) {
      if (!!channel === !!to_email) throw fail('Give either a channel or a colleague\'s email.');
      const bot = await botId(ctx);
      let cid;
      let where;
      if (channel) {
        const u = await me(ctx);
        const c = await channelFor(ctx, u.id, channel);
        // The bot joins the channel (a member added it, through this call).
        await ctx.apps.chat.admin('POST', `/api/v4/channels/${c.id}/members`, { json: { user_id: bot } });
        cid = c.id;
        where = '#' + c.name;
      } else {
        if (!isEmail(to_email)) throw fail('That email address doesn\'t look right.');
        const them = await userByEmail(ctx, to_email);
        if (!them) throw fail(`${to_email} doesn't have a Chat account.`);
        const { body } = await ctx.apps.chat.bot('POST', '/api/v4/channels/direct', { json: [bot, them.id] });
        cid = body.id;
        where = `a direct message to ${to_email}`;
      }
      const { body: post } = await ctx.apps.chat.bot('POST', '/api/v4/posts', { json: { channel_id: cid, message: `${message}\n\n_${stamp(ctx)}_` } });
      return { posted: true, where, url: `https://${ctx.apps.chat.host}/${ctx.apps.chat.team}/pl/${post.id}` };
    },
  },
];
