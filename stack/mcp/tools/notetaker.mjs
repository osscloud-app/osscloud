// Notetaker: the person's recorded meetings (and, with the CRM, those filed
// on a CRM contact), each meeting's summary and transcript, and sending the
// notetaker into a meeting. All through the notetaker gateway as that person.

import { fail, clip, str, limit } from './util.mjs';

const nt = (ctx) => ctx.apps.notetaker;
const call = (ctx, method, path, opts) => nt(ctx).call(ctx.user, method, path, opts);
const page = (ctx, id, t) => `https://${nt(ctx).appsHost}/notetaker-meeting.html?id=${encodeURIComponent(id)}${t ? `&t=${Math.floor(t)}` : ''}`;
const BOT_ID = /^bot_[A-Za-z0-9]{8,40}$/;
const clock = (t) => {
  const s = Math.max(0, Math.floor(Number(t) || 0));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? h + ':' : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
};
const minutes = (s) => (s ? Math.round(Number(s) / 60) : undefined);

const card = (ctx, m) => ({
  id: m.id, title: m.title, when: m.when, platform: m.platformName, by: m.by || undefined,
  contact: m.contact || undefined, type: m.type || undefined, minutes: minutes(m.durationS),
  recorded: !!m.hasRecording, ready: m.stage === 'ready' ? true : m.stage || undefined,
  not_recorded_because: m.hasRecording ? undefined : m.reason || m.status || undefined,
  hidden_from_team: m.hidden || undefined,
  url: page(ctx, m.id),
});

const CALL_ID = /^call_[a-z0-9-]{1,31}_[0-9]{14}_[0-9]{1,24}$/;
const callCard = (ctx, m) => ({
  id: m.id, title: m.title, when: m.when, by: m.by || undefined,
  direction: m.call?.direction, number: m.call?.number || undefined, result: m.call?.status,
  contact: m.contact || undefined, type: m.type || undefined, talk_minutes: minutes(m.call?.talkS),
  recorded: !!m.hasRecording, ready: m.stage === 'ready' ? true : m.stage || undefined,
  hidden_from_team: m.hidden || undefined,
  url: page(ctx, m.id),
});

export default [
  {
    name: 'notetaker_list_meetings', app: 'notetaker', title: 'List recorded meetings',
    description: 'Meetings the notetaker recorded, newest first: your own, or the team\'s (meetings filed on a CRM contact, for people with the CRM, except ones their owner hid from the team). With query, only meetings whose transcript or title has every word, with the matching moments and a link to each.',
    input: {
      properties: {
        whose: { type: 'string', enum: ['mine', 'team'], description: 'mine (default) or team' },
        query: str('Words to look for in transcripts and titles', 100),
        limit: limit(50),
      },
    },
    async run({ whose = 'mine', query, limit: n = 20 }, ctx) {
      const r = await call(ctx, 'GET', '/meetings', { query: { scope: whose, q: query ? String(query).trim() : undefined } });
      if (whose === 'team' && !r.crm) throw fail('Team meetings are the ones filed on a CRM contact, and you don\'t have the CRM.');
      if (!query) return { whose, meetings: (r.meetings || []).slice(0, n).map((m) => card(ctx, m)) };
      return {
        whose, query: r.q,
        meetings: (r.results || []).slice(0, n).map((m) => ({
          ...card(ctx, m),
          moments: (m.hits || []).map((h) => ({ at: clock(h.t), speaker: h.s || undefined, text: h.text, url: page(ctx, m.id, h.t) })),
        })),
      };
    },
  },
  {
    name: 'notetaker_get_meeting', app: 'notetaker', title: 'Open a recorded meeting',
    description: 'One recorded meeting or phone call: its summary (overview, purpose, takeaways, topics and action items, each with the time it was said) and, with transcript true, the transcript with speakers and times. Ids come from notetaker_list_meetings (bot_… for meetings, call_… for phone calls).',
    input: {
      properties: {
        meeting_id: str('Meeting id (bot_…) or call id (call_…)', 80),
        transcript: { type: 'boolean', description: 'Include the transcript (default: summary only)' },
      },
      required: ['meeting_id'],
    },
    async run({ meeting_id, transcript }, ctx) {
      if (!BOT_ID.test(meeting_id) && !CALL_ID.test(meeting_id)) throw fail('That isn\'t a meeting id (they look like bot_… or call_…).');
      const m = await call(ctx, 'GET', `/bots/${meeting_id}`);
      const sm = m.summary || null;
      const at = (t) => (t == null ? undefined : clock(t));
      const out = {
        id: m.id, title: m.title, when: m.when, platform: m.platformName, by: m.by || undefined,
        contact: m.contact ? m.contact.name : undefined, type: m.type || undefined, minutes: minutes(m.durationS),
        recorded: !!m.hasRecording, status: m.stage || m.status || undefined,
        hidden_from_team: m.hidden || undefined,
        summary: sm ? {
          overview: sm.overview || undefined,
          purpose: sm.purpose && sm.purpose.text ? sm.purpose.text : undefined,
          takeaways: (sm.takeaways || []).map((k) => ({ label: k.label || undefined, text: k.text, at: at(k.t) })),
          topics: (sm.topics || []).map((tp) => ({ title: tp.title, at: at(tp.t), points: (tp.points || []).map((p) => p.text) })),
          action_items: (sm.actionItems || []).map((a) => ({ task: a.task, owner: a.owner, at: at(a.t) })),
        } : undefined,
        summary_missing: sm ? undefined : m.summaryFailed ? 'The summary failed.' : m.summaryOff ? `No summary (${m.summaryOff}).` : m.stage && m.stage !== 'ready' ? `Still ${m.stage}.` : 'No summary.',
        url: page(ctx, m.id),
      };
      if (transcript) {
        const lines = (m.lines || []).map((l) => `[${clock(l.t)}] ${l.s ? l.s + ': ' : ''}${l.text}`);
        let text = '';
        let cut = false;
        for (const l of lines) {
          if (text.length + l.length > 40000) { cut = true; break; }
          text += l + '\n';
        }
        out.transcript = text.trim() || (m.transcriptFailed ? 'The transcript failed.' : 'No transcript yet.');
        if (cut) out.transcript_cut = `The transcript is longer: the rest is on the meeting page (${out.url}).`;
      }
      return out;
    },
  },
  {
    name: 'notetaker_send', app: 'notetaker', write: true, title: 'Send the notetaker to a meeting',
    description: 'Send the notetaker into a Zoom, Google Meet or Teams meeting now, from its link; everyone in the meeting sees it join and record. Optionally file the recording on a CRM person or company (id from crm_search). At most two at a time per person.',
    input: {
      properties: {
        meeting_url: str('The meeting link', 1000),
        crm_type: { type: 'string', enum: ['person', 'company'], description: 'File it on a CRM person or company' },
        crm_id: str('That CRM record\'s id', 64),
        crm_name: str('Its name', 120),
      },
      required: ['meeting_url'],
    },
    async run({ meeting_url, crm_type, crm_id, crm_name }, ctx) {
      if (!/^https:\/\//.test(String(meeting_url).trim())) throw fail('Give the meeting link, starting with https://');
      if (!!crm_type !== !!crm_id) throw fail('Give both crm_type and crm_id, or neither.');
      const json = { meetingUrl: String(meeting_url).trim() };
      if (crm_type) json.contact = { type: crm_type, id: crm_id, name: clip(crm_name || '', 120) };
      const r = await call(ctx, 'POST', '/bots', { json });
      return { sent: true, id: r.id, status: r.status || undefined, url: page(ctx, r.id) };
    },
  },
  {
    name: 'phone_list_calls', app: 'notetaker', group: 'phone', title: 'List phone calls',
    description: 'Phone calls made and taken from the launcher\'s phone, newest first: your own, or (for Phone admins) the team\'s, including calls their seller hid from the team. Each with its result (answered, no answer, voicemail…), the customer and a link to its recording, transcript and coaching.',
    input: {
      properties: {
        whose: { type: 'string', enum: ['mine', 'team'], description: 'mine (default) or team (Phone admins)' },
        limit: limit(50),
      },
    },
    async run({ whose = 'mine', limit: n = 20 }, ctx) {
      const r = await call(ctx, 'GET', '/meetings', { query: { scope: whose } });
      return { whose, calls: (r.meetings || []).filter((m) => m.kind === 'call').slice(0, n).map((m) => callCard(ctx, m)) };
    },
  },
  {
    name: 'phone_get_call', app: 'notetaker', group: 'phone', title: 'Open a phone call',
    description: 'One phone call: its summary and action items, the coaching scorecard (only for the person who made or took it, and Phone admins) and, with transcript true, the transcript. Call ids come from phone_list_calls.',
    input: {
      properties: {
        call_id: str('Call id (call_…)', 80),
        transcript: { type: 'boolean', description: 'Include the transcript (default: no)' },
      },
      required: ['call_id'],
    },
    async run({ call_id, transcript }, ctx) {
      if (!CALL_ID.test(call_id)) throw fail('That isn\'t a call id (they look like call_…).');
      const m = await call(ctx, 'GET', `/bots/${call_id}`);
      const sm = m.summary || null;
      const at = (t) => (t == null ? undefined : clock(t));
      const sc = m.scorecard || null;
      const out = {
        ...callCard(ctx, { ...m, contact: m.contact ? m.contact.name : undefined }),
        summary: sm ? {
          overview: sm.overview || undefined,
          action_items: (sm.actionItems || []).map((a) => ({ task: a.task, owner: a.owner, at: at(a.t) })),
        } : undefined,
        coaching: sc ? {
          score: `${sc.overall}/10`, summary: sc.summary,
          talk: m.talk ? { seller_share_percent: m.talk.sellerShare, longest_stretch_seconds: m.talk.longestMonologueS, talked_over: m.talk.interruptions } : undefined,
          areas: sc.areas.map((a) => ({ area: a.area, score: a.score ? `${a.score}/5` : 'not reached', comment: a.comment || undefined, at: at(a.t) })),
          strengths: sc.strengths.map((x) => ({ text: x.text, at: at(x.t) })),
          tips: sc.tips.map((x) => ({ text: x.text, instead: x.instead || undefined, at: at(x.t) })),
        } : m.coachOff ? `No coaching (${m.coachOff === 'short' ? 'too short or a voicemail' : m.coachOff}).` : undefined,
      };
      if (transcript) {
        const text = (m.lines || []).map((l) => `[${clock(l.t)}] ${l.s ? l.s + ': ' : ''}${l.text}`).join('\n');
        out.transcript = text.slice(0, 40000) || 'No transcript yet.';
        if (text.length > 40000) out.transcript_cut = `The transcript is longer: the rest is on the call page (${out.url}).`;
      }
      return out;
    },
  },
];
