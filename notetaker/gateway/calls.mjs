// Phone calls for the notetaker gateway: the call server (phone/) leaves each
// finished call in /calls/<workspace>/: <id>.json (its details), <id>.wav
// (both sides mixed), <id>-us.wav and <id>-them.wav (each side alone) or
// <id>-vm.wav (a voicemail). These helpers read those details, turn the two
// sides' transcripts into lines, measure who talked how much, and build the
// coaching scorecard request and answer.

export const CALL_ID = /^call_[a-z0-9-]{1,31}_[0-9]{14}_[0-9]{1,24}$/;
const E164 = /^\+[0-9]{8,15}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

// A call's details file → the fields kept, or null when it isn't one.
export function parseCall(raw, wsId) {
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || !CALL_ID.test(String(d.id)) || d.workspace !== wsId || !EMAIL.test(String(d.seller || ''))) return null;
  if (!['out', 'in', 'voicemail'].includes(d.direction)) return null;
  const num = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Math.floor(Number(x)) : 0);
  const startedAt = num(d.startedAt), endedAt = num(d.endedAt);
  return {
    id: d.id,
    seller: String(d.seller).toLowerCase(),
    direction: d.direction,
    customer: E164.test(String(d.customer || '')) ? d.customer : '',
    sellerNumber: E164.test(String(d.sellerNumber || '')) ? d.sellerNumber : '',
    status: /^[A-Z]{1,20}$/.test(String(d.status || '')) ? d.status : '',
    talkS: num(d.talkS),
    personId: UUID.test(String(d.personId || '')) ? d.personId : '',
    startedAt: startedAt ? new Date(startedAt * 1000).toISOString() : null,
    endedAt: endedAt ? new Date(endedAt * 1000).toISOString() : null,
    recording: d.recording === true,
    voicemail: d.voicemail === true,
  };
}

// What happened, in words.
export function callStatus(c) {
  if (c.voicemail) return 'Voicemail';
  if (c.talkS > 0) return c.direction === 'in' ? 'Incoming call' : 'Call';
  if (c.direction === 'out') return ({ BUSY: 'Busy', NOANSWER: 'No answer', CANCEL: 'Hung up before an answer', CONGESTION: 'Couldn\'t connect', CHANUNAVAIL: 'Couldn\'t connect' })[c.status] || 'No answer';
  return 'Missed call';
}

// Two-digit country codes; the others are 1 and 7 (one digit) or three digits.
const TWO_DIGIT = new Set('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(' '));

// The country code that a number's digits (no +) start with.
export function countryCode(d) {
  return /^[17]/.test(d) ? d[0] : TWO_DIGIT.has(d.slice(0, 2)) ? d.slice(0, 2) : d.slice(0, 3);
}

// "+1 (212) 555-0100" for country code 1, "+44 2079460000" for others.
export function prettyNumber(n) {
  const s = String(n || '');
  const m = /^\+1([0-9]{3})([0-9]{3})([0-9]{4})$/.exec(s);
  if (m) return `+1 (${m[1]}) ${m[2]}-${m[3]}`;
  if (!/^\+[0-9]{7,15}$/.test(s)) return s;
  const cc = countryCode(s.slice(1));
  return `+${cc} ${s.slice(1 + cc.length)}`;
}

// A number's digits without + and the country code (or a leading 0), for
// matching phone fields however they were typed; '' for under 6 digits.
export function localDigits(n) {
  const s = String(n || '').trim();
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('+')) d = d.slice(countryCode(d).length);
  else if (d.startsWith('00')) d = d.slice(2 + countryCode(d.slice(2)).length);
  else if (d.startsWith('0')) d = d.slice(1);
  return d.length >= 6 ? d : '';
}

// Whisper's words for each side (from fromWhisper: { word, start, end }) →
// transcript lines { t, s, text }, both sides interleaved by time. A side's
// line breaks at a pause of over 1.5 s, when the other side spoke in
// between, or once it is long and ends a sentence.
export function mergeSides(sides) {
  const words = [];
  for (const { name, words: ws } of sides) {
    for (const w of ws || []) {
      const word = String(w.word || '');
      if (!word.trim()) continue;
      words.push({ s: name, word, start: Number(w.start) || 0, end: Number(w.end) || Number(w.start) || 0 });
    }
  }
  words.sort((a, b) => a.start - b.start);
  const lines = [];
  let cur = null, lastEnd = 0;
  for (const w of words) {
    const pause = w.start - lastEnd;
    if (!cur || cur.s !== w.s || pause > 1.5 || (cur.text.length >= 160 && /[.?!]$/.test(cur.text.trimEnd())) || cur.text.length >= 450) {
      cur = { t: Math.round(w.start * 10) / 10, s: w.s, text: '' };
      lines.push(cur);
    }
    cur.text = cur.text ? cur.text + w.word : w.word.trimStart();
    lastEnd = Math.max(lastEnd, w.end);
  }
  return lines;
}

// Who talked how much, from the words' timings: each side's share of talk
// time, the longest stretch the seller talked without the customer saying
// anything, and how often one started while the other was still talking.
export function talkStats(sides, sellerName) {
  const spans = [];
  for (const { name, words } of sides) {
    for (const w of words || []) {
      const start = Number(w.start) || 0, end = Math.max(start, Number(w.end) || start);
      if (String(w.word || '').trim()) spans.push({ s: name, start, end });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  const talk = {};
  for (const sp of spans) talk[sp.s] = (talk[sp.s] || 0) + (sp.end - sp.start);
  const total = Object.values(talk).reduce((a, b) => a + b, 0);
  let longest = 0, runStart = null, runEnd = 0, interruptions = 0, prev = null;
  for (const sp of spans) {
    if (sp.s === sellerName) {
      if (runStart === null) runStart = sp.start;
      runEnd = sp.end;
      longest = Math.max(longest, runEnd - runStart);
    } else {
      runStart = null;
    }
    if (prev && prev.s !== sp.s && sp.start < prev.end - 0.3) interruptions++;
    prev = sp;
  }
  const share = (n) => (total ? Math.round((100 * (talk[n] || 0)) / total) : 0);
  return { sellerShare: share(sellerName), longestMonologueS: Math.round(longest), interruptions, talkS: Math.round(total) };
}

// --- coaching scorecard ----------------------------------------------------------

const AT = { type: 'string', description: 'The [m:ss] timestamp of the transcript line this comes from, copied exactly, without brackets.' };
export const SCORE_AREAS = ['Opening', 'Discovery', 'Listening', 'Value', 'Objections', 'Next step'];
export const SCORECARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overall', 'summary', 'areas', 'strengths', 'tips'],
  properties: {
    overall: { type: 'integer', description: 'Overall score from 1 to 10 for how well the seller ran this call, against the playbook.' },
    summary: { type: 'string', description: 'Two sentences for the seller: how the call went and the one thing that would most improve the next one.' },
    areas: {
      type: 'array',
      description: `One entry for each of: ${SCORE_AREAS.join(', ')}.`,
      items: {
        type: 'object', additionalProperties: false, required: ['area', 'score', 'comment', 'at'],
        properties: {
          area: { type: 'string', enum: SCORE_AREAS },
          score: { type: 'integer', description: '1 to 5; 0 when the call never reached this part.' },
          comment: { type: 'string', description: 'One or two sentences on what the seller did, quoting a short phrase where it helps.' },
          at: { ...AT, description: `${AT.description} Empty when the call never reached this part.` },
        },
      },
    },
    strengths: {
      type: 'array', description: 'Up to 2 things the seller did well, each at its moment.',
      items: { type: 'object', additionalProperties: false, required: ['text', 'at'], properties: { text: { type: 'string' }, at: AT } },
    },
    tips: {
      type: 'array', description: '2 or 3 specific things to do differently, each at the moment it applied, with what the seller could have said instead.',
      items: {
        type: 'object', additionalProperties: false, required: ['text', 'instead', 'at'],
        properties: {
          text: { type: 'string', description: 'What to do differently, in one sentence.' },
          instead: { type: 'string', description: 'What the seller could have said there, in their own voice: one or two sentences.' },
          at: AT,
        },
      },
    },
  },
};

export const DEFAULT_PLAYBOOK = `A good sales call:
- Opening: says who they are and why they're calling in the first 20 seconds, and asks for a moment of the person's time.
- Discovery: asks open questions about the customer's situation, goals and problems before pitching, and follows up on the answers.
- Listening: the customer talks at least as much as the seller; the seller doesn't talk over them.
- Value: ties what the company offers to what the customer said, in the customer's words, with a concrete example or number.
- Objections: acknowledges a concern, asks what's behind it, then answers it; doesn't argue.
- Next step: ends with a clear, agreed next step with a date (a meeting, a demo, a follow-up), or a clear no.`;

export const PLAYBOOK_MAX = 16000;

// callHistory's result → a few lines for Claude; '' when there was no earlier contact.
export function historyText(h) {
  if (!h || (!h.calls && !h.recent.length && !h.last)) return '';
  const day = (at) => String(at || '').slice(0, 10);
  const out = [`Stage before this call: ${SECTION_NAMES[h.stage] || h.stage}.`];
  if (h.last) out.push(`Last conversation (${day(h.last.at)}): ${h.last.note || h.last.outcome}${h.last.reached ? ` It got as far as "${h.last.reached}".` : ''}${h.last.callBack ? ` They asked to be called back ${h.last.callBack}.` : ''}`);
  if (h.attempts) out.push(`Calls since then without a conversation: ${h.attempts}.`);
  const qa = Object.entries(h.answers || {});
  if (qa.length) out.push(`Already answered: ${qa.map(([q, a]) => `${q} → ${a}`).join('; ')}`);
  return out.join('\n');
}

// How the notes refer to people.
export const NAMES_RULE = `Refer to each person by their name, or by their role (such as "the customer"). Never use he, she, him, her, his or hers for anyone, unless the transcript says which pronouns that person uses: a name doesn't tell you someone's pronouns. Where a sentence needs a pronoun, use they, them or their, or repeat the name. For example, write "Jordan from Acme asked for the price list; they will share it with their team", not "Jordan from Acme asked for the price list; he will share it with his team".`;

// situation: what happened on earlier calls with this customer (historyText), or ''.
export function scorecardSystem(playbook, situation = '') {
  return `You coach a salesperson on one recorded phone call, from its transcript. Only the salesperson (and their manager) read this.

The transcript comes from speech recognition: "[time] Speaker: words". Expect misheard words; read them in context.

Score the call against this playbook:
${String(playbook || DEFAULT_PLAYBOOK).slice(0, PLAYBOOK_MAX)}
${situation ? `
Earlier contact with this customer:
${situation}
Judge this call from where it picked up: use the part of the playbook for this kind of call, and don't mark the seller down for skipping steps or questions already covered earlier. Give 0 to areas that were done on earlier calls and not needed again.
` : ''}
You also get measured numbers (talk share, longest monologue, interruptions); use them for Listening rather than guessing.

Be specific and fair: point to the moments that matter, quote short phrases, and keep tips practical. Don't invent anything that wasn't said. If the call is too short or isn't a sales conversation (a wrong number, a voicemail, small talk), say so in the summary, give 0 for the parts it never reached, and keep the lists short.

${NAMES_RULE}`;
}

// Claude's answer → what is kept: times snapped like the summary's
// (atFn turns "m:ss" into a transcript line start, or null).
export function normalizeScorecard(out, atFn) {
  const str = (x, n) => String(x ?? '').trim().slice(0, n);
  const int = (x, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(x) || 0)));
  const areas = SCORE_AREAS.map((area) => {
    const a = (out.areas || []).find((x) => x.area === area) || {};
    return { area, score: int(a.score, 0, 5), comment: str(a.comment, 600), t: a.at ? atFn(a.at) : null };
  });
  return {
    overall: int(out.overall, 1, 10),
    summary: str(out.summary, 800),
    areas,
    strengths: (out.strengths || []).map((s) => ({ text: str(s.text, 400), t: atFn(s.at) })).filter((s) => s.text).slice(0, 3),
    tips: (out.tips || []).map((s) => ({ text: str(s.text, 400), instead: str(s.instead, 600), t: atFn(s.at) })).filter((s) => s.text).slice(0, 4),
  };
}

// --- call guide ------------------------------------------------------------------
// The playbook as sections for the phone panel's Guide, one per kind of call:
// a new prospect, a follow-up once a meeting is booked or held, and an
// existing customer.

export const SECTION_KINDS = ['new', 'followup', 'customer'];
export const SECTION_NAMES = { new: 'First calls', followup: 'Follow-up', customer: 'Customer' };
const LINE = (d) => ({ type: 'string', description: d });
const SECTION = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'name', 'goal', 'again', 'steps', 'branchesTitle', 'branches', 'questions', 'objections', 'close'],
  properties: {
    kind: { type: 'string', enum: SECTION_KINDS, description: 'new: calls to a prospect before any meeting or demo (including second and third attempts); followup: once a meeting or demo is booked or has happened; customer: someone who already buys from the company.' },
    name: LINE('The section\'s name, 1 to 3 words, e.g. "First calls".'),
    goal: LINE('What these calls are for, in one short sentence. Empty if the playbook doesn\'t say.'),
    again: { type: 'array', description: 'Up to 2 lines to open with when calling the same person again (a callback, or after an earlier call was cut short), word for word from the playbook. Empty if the playbook doesn\'t say.', items: { type: 'string' } },
    steps: {
      type: 'array', description: 'The stages every call of this kind goes through, in order, up to 9. Only stages: an alternative (another kind of customer, what to say when calling again, proof or prices to use only if they fit) is never a step; it goes in the tips of the step where it applies, or in "again".',
      items: {
        type: 'object', additionalProperties: false, required: ['label', 'say', 'tips'],
        properties: {
          label: LINE('The step\'s name, 1 to 3 words, unique in this section.'),
          say: { type: 'array', description: 'Up to 3 lines to say at this step, word for word from the playbook where it has them.', items: { type: 'string' } },
          tips: { type: 'array', description: 'Up to 3 short reminders for this step, including alternatives that apply here (e.g. "Another kind of customer: ask how they handle it today").', items: { type: 'string' } },
        },
      },
    },
    branchesTitle: LINE('What the branches depend on, as a short heading (e.g. "Current setup"). Empty when there are no branches.'),
    branches: {
      type: 'array', description: 'Up to 6 paths the call can take depending on the customer\'s answer, when the playbook has them.',
      items: {
        type: 'object', additionalProperties: false, required: ['label', 'ask', 'match', 'next'],
        properties: {
          label: LINE('The customer\'s answer, 1 to 3 words.'),
          ask: LINE('What to ask on this path.'),
          match: LINE('What to offer for it, in one or two sentences.'),
          next: LINE('The next question to ask.'),
        },
      },
    },
    questions: { type: 'array', description: 'The questions to ask on these calls, up to 12, each one short.', items: { type: 'string' } },
    objections: {
      type: 'array', description: 'Up to 8 objections with the answer to give.',
      items: {
        type: 'object', additionalProperties: false, required: ['label', 'answer'],
        properties: { label: LINE('The objection, 1 to 4 words.'), answer: LINE('What to say back, word for word from the playbook where it has it.') },
      },
    },
    close: {
      type: 'object', additionalProperties: false, required: ['title', 'say'],
      description: 'How to end the call with the next step.',
      properties: { title: LINE('A short heading for the close, e.g. "Book the meeting".'), say: { type: 'array', description: 'Up to 3 lines to say.', items: { type: 'string' } } },
    },
  },
};
export const GUIDE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sections'],
  properties: { sections: { type: 'array', description: 'One section for each kind of call the playbook covers, at most one per kind. A playbook with a single flow is one "new" section.', items: SECTION } },
};

export const GUIDE_SYSTEM = `You turn a sales team's call playbook into a quick-reference guide that a salesperson glances at during a live phone call.

Steps are the stages of the call in order; alternatives go in a step's tips or in the lines for calling again, never in a step of their own. Use only what the playbook says; don't add advice of your own. Keep the playbook's own wording for lines to say. Keep every other field short: a seller reads it while talking. Leave out anything the playbook doesn't cover (empty strings and empty lists are fine).`;

const clip = (x, n) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const listOf = (xs, max, f) => (Array.isArray(xs) ? xs : []).map(f).filter(Boolean).slice(0, max);
const linesOf = (xs, max, n) => listOf(xs, max, (x) => clip(x, n) || null);

// Claude's answer → what is kept: lengths and counts capped, empty items and
// repeated kinds dropped, sections in SECTION_KINDS order.
export function normalizeGuide(out) {
  const seen = new Set();
  const sections = listOf(out?.sections, 3, (o) => {
    if (!SECTION_KINDS.includes(o?.kind) || seen.has(o.kind)) return null;
    const s = {
      kind: o.kind,
      name: clip(o.name, 40) || SECTION_NAMES[o.kind],
      goal: clip(o.goal, 200),
      again: linesOf(o.again, 2, 400),
      steps: listOf(o.steps, 9, (x) => (clip(x?.label, 40) ? { label: clip(x.label, 40), say: linesOf(x.say, 3, 500), tips: linesOf(x.tips ?? [x.tip], 3, 300) } : null)),
      branchesTitle: clip(o.branchesTitle, 60),
      branches: listOf(o.branches, 6, (b) => (clip(b?.label, 40) ? { label: clip(b.label, 40), ask: clip(b.ask, 400), match: clip(b.match, 400), next: clip(b.next, 300) } : null)),
      questions: linesOf(o.questions, 12, 200),
      objections: listOf(o.objections, 8, (x) => (clip(x?.label, 40) && clip(x?.answer, 600) ? { label: clip(x.label, 40), answer: clip(x.answer, 600) } : null)),
      close: { title: clip(o.close?.title, 60), say: linesOf(o.close?.say, 3, 500) },
    };
    if (!s.steps.length && !s.questions.length && !s.objections.length && !s.close.say.length) return null;
    seen.add(o.kind);
    return s;
  });
  sections.sort((a, b) => SECTION_KINDS.indexOf(a.kind) - SECTION_KINDS.indexOf(b.kind));
  return { sections };
}

// --- where a call got to ---------------------------------------------------------
// After each answered call: how far through the guide it went, how it ended,
// what the customer answered, so the next call to them picks up from there.

export const OUTCOMES = ['talked', 'call back', 'meeting booked', 'not interested', 'wrong person', 'left a voicemail'];
const STAGES = ['new', 'followup', 'customer'];
const enumOr = (list, d) => (list.length ? { type: 'string', enum: ['', ...list], description: d } : LINE(d));

export function progressSchema(guide) {
  const steps = [...new Set((guide?.sections || []).flatMap((s) => s.steps.map((x) => x.label)))];
  const questions = [...new Set((guide?.sections || []).flatMap((s) => s.questions))];
  return {
    type: 'object',
    additionalProperties: false,
    required: ['stage', 'outcome', 'callBack', 'reached', 'note', 'answers'],
    properties: {
      stage: { type: 'string', enum: STAGES, description: 'Where this customer is after the call. new: a prospect with no meeting or demo yet; followup: a meeting or demo is booked or has happened; customer: they already buy from the company.' },
      outcome: { type: 'string', enum: OUTCOMES, description: 'How the call ended. talked: a conversation without one of the other endings; call back: they asked to be called again later; meeting booked: a meeting, demo or call was booked with a time; left a voicemail: the seller only reached voicemail.' },
      callBack: LINE('When they asked to be called back, in their words (e.g. "after Thursday"). Empty otherwise.'),
      reached: enumOr(steps, 'The last step of the guide\'s call flow that the conversation got to. Empty if none.'),
      note: LINE('One sentence for whoever calls them next: what was learned and what was agreed. Empty for a voicemail with nothing in it.'),
      answers: {
        type: 'array', description: 'The guide\'s questions the customer answered on this call, each with their answer in a few words.',
        items: { type: 'object', additionalProperties: false, required: ['question', 'answer'], properties: { question: enumOr(questions, 'The question, copied exactly.'), answer: LINE('Their answer, in a few words.') } },
      },
    },
  };
}

export function progressSystem(guide) {
  const flow = (guide?.sections || []).map((s) => `${s.name} (${s.kind}): ${s.steps.map((x) => x.label).join(' → ') || 'no steps'}`).join('\n');
  return `You read the transcript of one sales phone call and note where it got to, so the next person who calls this customer can pick up from there.

The team's call guide:
${flow || '(none yet)'}

The transcript comes from speech recognition: "[time] Speaker: words". Expect misheard words; read them in context. Only note what was actually said.

${NAMES_RULE}`;
}

export function normalizeProgress(out) {
  const o = out || {};
  return {
    stage: STAGES.includes(o.stage) ? o.stage : 'new',
    outcome: OUTCOMES.includes(o.outcome) ? o.outcome : 'talked',
    callBack: clip(o.callBack, 80),
    reached: clip(o.reached, 40),
    note: clip(o.note, 300),
    answers: listOf(o.answers, 12, (a) => (clip(a?.question, 200) && clip(a?.answer, 160) ? { question: clip(a.question, 200), answer: clip(a.answer, 160) } : null)),
  };
}

// --- a customer's history, for the next call ---------------------------------------
// items: earlier calls and meetings with this customer, any order, each
// { at, by, call?: { talkS, status, direction }, progress?, type?, booking? }.
// Gives the section to open, the last conversation, unanswered attempts
// since then, and every answer given so far (newest first).
const TALK_MIN_S = 20;
const MEETING_STAGE = (type) => (/onboard|check-in|support|customer/i.test(type || '') ? 'customer' : 'followup');

// A call written up without a progress note (an older call, or one whose
// note failed): a conversation, with its summary's first sentence (or its
// title) as the note and the stage from its call type.
export function progressFromSummary({ type = '', title = '', overview = '' } = {}) {
  const first = clip(overview, 600).match(/^.+?[.!?](?=\s|$)/)?.[0] || clip(overview, 300);
  const stage = /check-in|support|customer|onboard/i.test(type) ? 'customer' : /demo/i.test(type) ? 'followup' : 'new';
  return { stage, outcome: 'talked', callBack: '', reached: '', note: clip(first || title, 300), answers: [] };
}

export function callHistory(items) {
  const list = [...items].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  let stage = 'new';
  const up = (s) => { if (STAGES.indexOf(s) > STAGES.indexOf(stage)) stage = s; };
  let last = null;
  let attempts = 0;
  const answers = {};
  const recent = [];
  for (const it of list) {
    const call = it.call || null;
    if (!call) { up(MEETING_STAGE(it.type)); if (!last) recent.push({ at: it.at, by: it.by, kind: 'meeting', what: it.title || it.type || 'Meeting' }); continue; }
    const p = it.progress || null;
    if (p) up(p.stage);
    const talked = call.talkS >= TALK_MIN_S && p && p.outcome !== 'left a voicemail';
    if (talked && !last) last = { at: it.at, by: it.by, talkS: call.talkS, direction: call.direction, outcome: p.outcome, callBack: p.callBack, reached: p.reached, note: p.note, stage: p.stage };
    if (!talked && !last) attempts++;
    if (!last && recent.length < 5) recent.push({ at: it.at, by: it.by, kind: 'call', what: p?.outcome === 'left a voicemail' ? 'Left a voicemail' : call.status || 'No answer' });
    for (const a of p?.answers || []) if (!(a.question in answers)) answers[a.question] = a.answer;
  }
  return { stage, last, attempts, recent, answers, calls: list.filter((x) => x.call).length };
}
