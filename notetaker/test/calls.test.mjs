import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALL_ID, parseCall, callStatus, prettyNumber, localDigits, countryCode, mergeSides, talkStats, normalizeScorecard, SCORE_AREAS, normalizeGuide, progressSchema, normalizeProgress, callHistory, historyText, scorecardSystem, progressFromSummary, progressSystem, NAMES_RULE } from '../gateway/calls.mjs';

const ID = 'call_acme_20261130201500_17329500001234';
const details = (over = {}) => JSON.stringify({
  id: ID, workspace: 'acme', seller: 'Pat@Example.com', direction: 'out', customer: '+12125550100',
  sellerNumber: '+12125550199', status: 'ANSWER', talkS: 125, personId: '', startedAt: 1796000000, endedAt: 1796000130,
  recording: true, voicemail: false, ...over,
});

test('call ids', () => {
  assert.ok(CALL_ID.test(ID));
  assert.ok(CALL_ID.test('call_a-b_20261130201500_1'));
  assert.ok(!CALL_ID.test('call_../x_20261130201500_1'));
  assert.ok(!CALL_ID.test('bot_abcdefgh'));
});

test('parseCall keeps only safe values', () => {
  const c = parseCall(details(), 'acme');
  assert.equal(c.seller, 'pat@example.com');
  assert.equal(c.customer, '+12125550100');
  assert.equal(c.talkS, 125);
  assert.equal(c.startedAt, new Date(1796000000 * 1000).toISOString());
  assert.equal(parseCall(details(), 'globex'), null, 'another workspace');
  assert.equal(parseCall(details({ direction: 'sideways' }), 'acme'), null);
  assert.equal(parseCall('not json', 'acme'), null);
  const odd = parseCall(details({ customer: '212; rm -rf', personId: 'x', talkS: -4 }), 'acme');
  assert.equal(odd.customer, '');
  assert.equal(odd.personId, '');
  assert.equal(odd.talkS, 0);
});

test('callStatus in words', () => {
  assert.equal(callStatus({ direction: 'out', talkS: 10 }), 'Call');
  assert.equal(callStatus({ direction: 'out', talkS: 0, status: 'BUSY' }), 'Busy');
  assert.equal(callStatus({ direction: 'out', talkS: 0, status: 'NOANSWER' }), 'No answer');
  assert.equal(callStatus({ direction: 'in', talkS: 0 }), 'Missed call');
  assert.equal(callStatus({ direction: 'in', talkS: 30 }), 'Incoming call');
  assert.equal(callStatus({ direction: 'voicemail', talkS: 0, voicemail: true }), 'Voicemail');
});

test('phone numbers', () => {
  assert.equal(prettyNumber('+12125550100'), '+1 (212) 555-0100');
  assert.equal(prettyNumber('+442079460000'), '+44 2079460000');
  assert.equal(prettyNumber('12345'), '12345');
  assert.equal(countryCode('442079460000'), '44');
  assert.equal(countryCode('3531234567'), '353');
  assert.equal(countryCode('74951234567'), '7');
  assert.equal(localDigits('+1 (212) 555-0100'), '2125550100');
  assert.equal(localDigits('212-555-0100'), '2125550100');
  assert.equal(localDigits('+44 20 7946 0000'), '2079460000');
  assert.equal(localDigits('0044 20 7946 0000'), '2079460000');
  assert.equal(localDigits('020 7946 0000'), '2079460000');
  assert.equal(localDigits('+1 555'), '');
});

const w = (word, start, end) => ({ word, start, end });
const sides = [
  { name: 'Pat', words: [w('Hi', 0.5, 0.8), w(' there,', 0.8, 1.1), w(' it\'s', 1.2, 1.4), w(' Pat.', 1.4, 1.8), w(' How', 6, 6.2), w(' are', 6.2, 6.4), w(' things?', 6.4, 7)] },
  { name: 'Sam', words: [w('Hello', 2.5, 3), w(' Pat.', 3, 3.4), w(' Good', 7.5, 7.8), w(' thanks.', 7.8, 8.4)] },
];

test('mergeSides interleaves both sides by time', () => {
  const lines = mergeSides(sides);
  assert.deepEqual(lines.map((l) => [l.t, l.s, l.text]), [
    [0.5, 'Pat', 'Hi there, it\'s Pat.'],
    [2.5, 'Sam', 'Hello Pat.'],
    [6, 'Pat', 'How are things?'],
    [7.5, 'Sam', 'Good thanks.'],
  ]);
});

test('mergeSides breaks a line at a long pause', () => {
  const lines = mergeSides([{ name: 'Pat', words: [w('One.', 0, 0.5), w(' Two.', 3, 3.5)] }]);
  assert.equal(lines.length, 2);
});

test('talkStats measures each side', () => {
  const t = talkStats(sides, 'Pat');
  assert.equal(t.sellerShare, 55); // Pat 2.2 s of 4.0 s
  assert.equal(t.interruptions, 0);
  assert.equal(t.longestMonologueS, 1);
  const overlap = talkStats([{ name: 'Pat', words: [w('a', 0, 5)] }, { name: 'Sam', words: [w('b', 2, 3)] }], 'Pat');
  assert.equal(overlap.interruptions, 1);
});

test('normalizeScorecard clamps and keeps every area', () => {
  const at = (x) => (x === '0:06' ? 6 : null);
  const s = normalizeScorecard({
    overall: 14, summary: ' Good call. ',
    areas: [{ area: 'Opening', score: 9, comment: 'Clear.', at: '0:06' }, { area: 'Made up', score: 3, comment: 'x', at: '' }],
    strengths: [{ text: 'Warm', at: '0:06' }, { text: '', at: '' }],
    tips: [{ text: 'Ask more', instead: 'What matters most?', at: '9:99' }],
  }, at);
  assert.equal(s.overall, 10);
  assert.equal(s.summary, 'Good call.');
  assert.deepEqual(s.areas.map((a) => a.area), SCORE_AREAS);
  assert.deepEqual(s.areas[0], { area: 'Opening', score: 5, comment: 'Clear.', t: 6 });
  assert.equal(s.areas[1].score, 0);
  assert.equal(s.strengths.length, 1);
  assert.equal(s.tips[0].t, null);
});

test('normalizeGuide keeps one section per kind, in order, and drops empty ones', () => {
  const step = (label) => ({ label, say: ['  Hello   there '], tip: '' });
  const g = normalizeGuide({ sections: [
    { kind: 'customer', name: 'Customers', goal: '', steps: [step('Check in')], branchesTitle: '', branches: [], questions: [], objections: [], close: { title: '', say: [] } },
    { kind: 'new', name: '', goal: 'Book a meeting.', steps: [step('Opening'), step('')], branchesTitle: 'They use', branches: [{ label: 'Spreadsheet', ask: 'How?', match: 'Show the app.', next: 'Who?' }, { label: '' }], questions: ['How?', ''], objections: [{ label: 'Busy', answer: '' }, { label: 'Send info', answer: 'Sure.' }], close: { title: 'Book', say: ['Tue or Wed?'] } },
    { kind: 'new', name: 'Again', steps: [step('X')] },
    { kind: 'followup', name: 'Empty', steps: [], questions: [], objections: [], close: { say: [] } },
    { kind: 'other', name: 'Nope', steps: [step('Y')] },
  ] });
  assert.deepEqual(g.sections.map((s) => [s.kind, s.name]), [['new', 'First calls'], ['customer', 'Customers']]);
  const n = g.sections[0];
  assert.deepEqual(n.steps.map((s) => s.label), ['Opening']);
  assert.equal(n.steps[0].say[0], 'Hello there');
  assert.equal(n.branches.length, 1);
  assert.deepEqual(n.questions, ['How?']);
  assert.deepEqual(n.objections, [{ label: 'Send info', answer: 'Sure.' }]);
  assert.deepEqual(normalizeGuide(null), { sections: [] });
});

test('progressSchema lists the guide\'s steps and questions', () => {
  const guide = { sections: [{ steps: [{ label: 'Opening' }, { label: 'Pain' }], questions: ['How?'] }, { steps: [{ label: 'Opening' }], questions: [] }] };
  const s = progressSchema(guide);
  assert.deepEqual(s.properties.reached.enum, ['', 'Opening', 'Pain']);
  assert.deepEqual(s.properties.answers.items.properties.question.enum, ['', 'How?']);
  assert.equal(progressSchema(null).properties.reached.type, 'string');
  assert.equal(progressSchema(null).properties.reached.enum, undefined);
});

test('normalizeProgress falls back to safe values', () => {
  const p = normalizeProgress({ stage: 'won', outcome: 'maybe', reached: 'Pain', note: ' Busy. ', answers: [{ question: 'How?', answer: 'Spreadsheet' }, { question: '', answer: 'x' }] });
  assert.deepEqual(p, { stage: 'new', outcome: 'talked', callBack: '', reached: 'Pain', note: 'Busy.', answers: [{ question: 'How?', answer: 'Spreadsheet' }] });
});

test('callHistory: the last conversation, attempts since, answers and stage', () => {
  const call = (at, talkS, progress, status = 'Call') => ({ at, by: 'Pat', call: { talkS, status, direction: 'out' }, progress });
  const h = callHistory([
    call('2026-11-20T10:00:00Z', 200, { stage: 'new', outcome: 'talked', reached: 'Opening', note: 'Intro only.', answers: [{ question: 'How?', answer: 'Spreadsheet' }, { question: 'Who?', answer: 'Dana' }] }),
    call('2026-11-25T10:00:00Z', 240, { stage: 'new', outcome: 'call back', callBack: 'after Thursday', reached: 'Pain', note: 'Invoices run late.', answers: [{ question: 'How?', answer: 'Shared inbox' }] }),
    call('2026-11-27T10:00:00Z', 0, null, 'No answer'),
    call('2026-11-28T10:00:00Z', 25, { stage: 'new', outcome: 'left a voicemail', answers: [] }),
  ]);
  assert.equal(h.stage, 'new');
  assert.equal(h.last.note, 'Invoices run late.');
  assert.equal(h.last.reached, 'Pain');
  assert.equal(h.attempts, 2);
  assert.deepEqual(h.recent.map((r) => r.what), ['Left a voicemail', 'No answer']);
  assert.deepEqual(h.answers, { 'How?': 'Shared inbox', 'Who?': 'Dana' });
  assert.equal(h.calls, 4);
  assert.match(historyText(h), /Invoices run late\. It got as far as "Pain"\. They asked to be called back after Thursday\./);
  assert.match(historyText(h), /without a conversation: 2/);
});

test('callHistory: a booked meeting or a customer meeting moves the stage on', () => {
  assert.equal(callHistory([{ at: '2026-11-20', call: { talkS: 300 }, progress: { stage: 'followup', outcome: 'meeting booked', answers: [] } }]).stage, 'followup');
  assert.equal(callHistory([{ at: '2026-11-20', call: null, type: 'Sales demo' }]).stage, 'followup');
  assert.equal(callHistory([{ at: '2026-11-20', call: null, type: 'Onboarding' }, { at: '2026-11-21', call: { talkS: 60 }, progress: { stage: 'new', outcome: 'talked', answers: [] } }]).stage, 'customer');
  const none = callHistory([]);
  assert.deepEqual([none.stage, none.last, none.attempts, none.calls], ['new', null, 0, 0]);
  assert.equal(historyText(none), '');
});

test('scorecardSystem adds earlier contact only when there was some', () => {
  assert.doesNotMatch(scorecardSystem('Be brief.'), /Earlier contact/);
  assert.match(scorecardSystem('Be brief.', 'Last conversation: x'), /Earlier contact with this customer:\nLast conversation: x\nJudge this call from where it picked up/);
});

test('progressFromSummary: an older call counts as a conversation with its summary as the note', () => {
  const p = progressFromSummary({ type: 'Cold call', title: 'Late invoices', overview: 'Pat called Sam about late invoices. Sam asked for a call next week.' });
  assert.deepEqual(p, { stage: 'new', outcome: 'talked', callBack: '', reached: '', note: 'Pat called Sam about late invoices.', answers: [] });
  assert.equal(progressFromSummary({ type: 'Demo', title: 'Demo' }).stage, 'followup');
  assert.equal(progressFromSummary({ type: 'Follow-up' }).stage, 'new');
  assert.equal(progressFromSummary({ type: 'Customer check-in' }).stage, 'customer');
  assert.equal(progressFromSummary({ title: 'Late invoices' }).note, 'Late invoices');
  const h = callHistory([{ at: '2026-11-20', by: 'Pat', call: { talkS: 120, status: 'Call' }, progress: progressFromSummary({ overview: 'Talked about invoices.' }) }]);
  assert.equal(h.last.note, 'Talked about invoices.');
  assert.equal(h.attempts, 0);
});

test('normalizeGuide keeps lines for calling again and each step\'s tips', () => {
  const g = normalizeGuide({ sections: [{
    kind: 'new', name: 'First calls', goal: '', again: ['We spoke on [day].', '', 'Is now still good?', 'Extra'],
    steps: [{ label: 'Discovery', say: ['How do you do it today?'], tips: ['Small team: ask who does it today.', ' ', 'Then listen.', 'One', 'Two'] }, { label: 'Close', say: [], tip: 'Older answer shape.' }],
    branchesTitle: '', branches: [], questions: [], objections: [], close: { title: '', say: [] },
  }] });
  const s = g.sections[0];
  assert.deepEqual(s.again, ['We spoke on [day].', 'Is now still good?']);
  assert.deepEqual(s.steps[0].tips, ['Small team: ask who does it today.', 'Then listen.', 'One']);
  assert.deepEqual(s.steps[1].tips, ['Older answer shape.']);
});

test('call prompts refer to people by name, not he or she', () => {
  assert.match(NAMES_RULE, /Never use he, she/);
  assert.ok(scorecardSystem('').includes(NAMES_RULE));
  assert.ok(progressSystem({ sections: [] }).includes(NAMES_RULE));
});
