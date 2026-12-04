// Chat posts for the sync's CRM tasks: one message per task in the channel
// from CRM_SYNC_CHAT_CHANNEL, linking to the task.

const { client } = require('../lib/http.js');

// Text with @all, @channel and @here made inert.
const inert = (text) => String(text || '').replace(/@(all|channel|here)\b/gi, '@​$1');

// The message for one task.
function taskMessage({ title, link, markdown, mention }) {
  const lines = [`**[${inert(title).replace(/[[\]]/g, '')}](${link})**`];
  if (mention) lines.push(`For @${mention}`);
  if (markdown) lines.push('', inert(markdown));
  return lines.join('\n');
}

// A function that posts one message to the channel, without link previews, or null when chat isn't set up.
function chatFor(request, cfg) {
  if (!cfg.chatToken || !cfg.chatChannelId) return null;
  const call = client(request, { base: cfg.chatUrl, host: cfg.chatHost, name: 'Chat', headers: { Authorization: 'Bearer ' + cfg.chatToken } });
  return async (message) => {
    const r = await call('POST', '/api/v4/posts', { json: { channel_id: cfg.chatChannelId, message, props: { remove_link_preview: 'true' } } });
    return r.body && r.body.id;
  };
}

module.exports = { taskMessage, chatFor, inert };
