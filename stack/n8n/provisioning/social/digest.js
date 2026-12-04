// The weekly Social digest in chat: last week's results per channel (TryPost
// analytics) and what is scheduled this week.

const L = require('./lib.js');

const num = (v) => (v == null ? '–' : typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(1) : String(v));
const val = (row, k) => (row && row[k] ? row[k].value : null);

// -> the message text, from what TryPost returned.
function compose({ settings, report, list, now }) {
  const tz = settings.timezone || 'UTC';
  const last = L.week(now, tz, -1);
  const cur = L.week(now, tz, 0);
  const lines = [`#### Social: the week of ${cur.label}`, '', `**Last week (${last.label})**`];
  const rows = (report && Array.isArray(report.performance)) ? report.performance : [];
  if (rows.length) {
    lines.push('', '| Channel | Posts | Reactions | Comments | Impressions | Clicks |', '|---|--:|--:|--:|--:|--:|');
    for (const r of rows) {
      lines.push(`| ${L.quote(r.name || r.username || L.network(r.platform), 60)} (${L.network(r.platform)}) | ${num(val(r, 'posts'))} | ${num(val(r, 'reactions'))} | ${num(val(r, 'comments'))} | ${num(val(r, 'impressions'))} | ${num(val(r, 'clicks'))} |`);
    }
  } else {
    lines.push('No results from the networks for last week.');
  }
  const failed = list.filter((p) => p.status === 'failed' && (L.ms(p.scheduled_at) || 0) >= last.start && (L.ms(p.scheduled_at) || 0) < last.end);
  if (failed.length) lines.push('', `:warning: ${failed.length} post${failed.length === 1 ? '' : 's'} didn't publish: ${[...new Set(failed.map((p) => p.display_name || L.network(p.platform)))].join(', ')}.`);

  const coming = list
    .filter((p) => ['scheduled', 'pending_approval'].includes(p.status))
    .filter((p) => { const t = L.ms(p.scheduled_at); return t != null && t >= cur.start && t < cur.end; })
    .sort((a, b) => L.ms(a.scheduled_at) - L.ms(b.scheduled_at));
  const waiting = coming.filter((p) => p.status === 'pending_approval').length;
  lines.push('', `**This week**: ${coming.length} post${coming.length === 1 ? '' : 's'} scheduled${waiting ? `, ${waiting} of them waiting for approval` : ''}`);
  for (const p of coming.slice(0, 15)) {
    lines.push(`- ${L.local(L.ms(p.scheduled_at), tz, now)} · ${p.display_name || L.network(p.platform)}${p.status === 'pending_approval' ? ' · waiting for approval' : ''} · ${L.quote(p.content, 80)}`);
  }
  if (coming.length > 15) lines.push(`- and ${coming.length - 15} more`);
  lines.push('', `[Open the calendar](https://${settings.trypost.host}/schedule/calendar)`);
  return lines.join('\n');
}

// One digest. -> { posted, text }
async function run({ settings, request, now = Date.now() }) {
  if (!settings) throw new Error('Social workflows are not set up: run scripts/setup-social.sh');
  const { tp, chat } = L.apis(settings, request);
  if (!chat || !settings.chat.channelId) return { skipped: 'no chat channel' };
  const last = L.week(now, settings.timezone || 'UTC', -1);
  const report = (await tp('GET', '/api/analytics', { query: { range: 'custom', start: last.from, end: last.to } })).body;
  const list = await L.posts(tp, { enough: (page) => page.some((p) => { const t = L.ms(p.scheduled_at); return t != null && t < last.start; }) });
  const text = compose({ settings, report, list, now });
  await L.say(chat, settings.chat.channelId, text);
  return { posted: true, text };
}

module.exports = { compose, run };
