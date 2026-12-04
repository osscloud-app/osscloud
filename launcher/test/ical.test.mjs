// icalEvents (launcher/ical.js): events in a range from iCal text. Run with
// TZ=America/New_York so floating times and dates have a fixed zone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.TZ = 'America/New_York';
const src = readFileSync(new URL('../ical.js', import.meta.url), 'utf8');
const icalEvents = new Function(`${src}; return icalEvents;`)();

const cal = (...events) => ['BEGIN:VCALENDAR', ...events.flatMap((e) => ['BEGIN:VEVENT', ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
const iso = (t) => new Date(t).toISOString();
// Monday 2026-11-23 00:00 to Monday 2026-11-30 00:00, New York time.
const FROM = Date.parse('2026-11-23T05:00:00Z');
const TO = Date.parse('2026-11-30T05:00:00Z');
const week = (text) => icalEvents(text, FROM, TO);

test('a one-off event in UTC, with folded lines and escapes', () => {
  const [e, ...rest] = week(cal(['UID:a', 'SUMMARY:Family dinner\\, at home', 'DTSTART:20261126T233000Z', 'DTEND:20261127T013000Z',
    'DESCRIPTION:Bring', ' dessert']));
  assert.equal(rest.length, 0);
  assert.deepEqual([e.title, iso(e.start), iso(e.end), e.allDay], ['Family dinner, at home', '2026-11-26T23:30:00.000Z', '2026-11-27T01:30:00.000Z', false]);
});

test('times in a named zone, a Windows zone, and floating', () => {
  const evs = week(cal(
    ['UID:a', 'SUMMARY:Tokyo', 'DTSTART;TZID=Asia/Tokyo:20261126T090000', 'DURATION:PT1H'],
    ['UID:b', 'SUMMARY:Windows', 'DTSTART;TZID="Pacific Standard Time":20261126T090000', 'DTEND;TZID="Pacific Standard Time":20261126T100000'],
    ['UID:c', 'SUMMARY:Floating', 'DTSTART:20261126T090000', 'DTEND:20261126T093000'],
    ['UID:d', 'SUMMARY:Unknown zone', 'DTSTART;TZID=Nowhere/Else:20261126T090000', 'DTEND;TZID=Nowhere/Else:20261126T093000'],
  ));
  assert.deepEqual(evs.map((e) => [e.title, iso(e.start)]), [
    ['Tokyo', '2026-11-26T00:00:00.000Z'],
    ['Floating', '2026-11-26T14:00:00.000Z'],
    ['Unknown zone', '2026-11-26T14:00:00.000Z'],
    ['Windows', '2026-11-26T17:00:00.000Z'],
  ]);
  assert.equal(evs[0].end - evs[0].start, 3_600_000);
});

test('all-day events, one day and several', () => {
  const evs = week(cal(
    ['UID:a', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20261126', 'DTEND;VALUE=DATE:20261127'],
    ['UID:b', 'SUMMARY:Trip', 'DTSTART;VALUE=DATE:20261120', 'DTEND;VALUE=DATE:20261125'],
    ['UID:c', 'SUMMARY:Last week', 'DTSTART;VALUE=DATE:20261116', 'DTEND;VALUE=DATE:20261117'],
  ));
  assert.deepEqual(evs.map((e) => [e.title, e.allDay, new Date(e.start).getDate(), new Date(e.end).getDate()]), [
    ['Trip', true, 20, 25], ['Holiday', true, 26, 27],
  ]);
});

test('weekly with BYDAY, an EXDATE and a moved occurrence', () => {
  const evs = week(cal(
    ['UID:w', 'SUMMARY:Standup', 'DTSTART;TZID=America/New_York:20261005T090000', 'DTEND;TZID=America/New_York:20261005T091500',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR', 'EXDATE;TZID=America/New_York:20261125T090000'],
    ['UID:w', 'SUMMARY:Standup (moved)', 'RECURRENCE-ID;TZID=America/New_York:20261127T090000',
      'DTSTART;TZID=America/New_York:20261127T110000', 'DTEND;TZID=America/New_York:20261127T111500'],
  ));
  assert.deepEqual(evs.map((e) => [e.title, iso(e.start)]), [
    ['Standup', '2026-11-23T14:00:00.000Z'],
    ['Standup (moved)', '2026-11-27T16:00:00.000Z'],
  ]);
});

test('a cancelled occurrence and a cancelled event are left out', () => {
  const evs = week(cal(
    ['UID:d', 'SUMMARY:Gym', 'DTSTART:20261101T120000Z', 'DTEND:20261101T130000Z', 'RRULE:FREQ=DAILY'],
    ['UID:d', 'RECURRENCE-ID:20261124T120000Z', 'STATUS:CANCELLED', 'DTSTART:20261124T120000Z', 'DTEND:20261124T130000Z'],
    ['UID:x', 'SUMMARY:Off', 'STATUS:CANCELLED', 'DTSTART:20261126T120000Z', 'DTEND:20261126T130000Z'],
  ));
  assert.deepEqual(evs.map((e) => new Date(e.start).getUTCDate()), [23, 25, 26, 27, 28, 29]);
});

test('COUNT and UNTIL end a series; INTERVAL skips', () => {
  const count = week(cal(['UID:a', 'SUMMARY:A', 'DTSTART:20261120T150000Z', 'DTEND:20261120T160000Z', 'RRULE:FREQ=DAILY;COUNT=5']));
  assert.deepEqual(count.map((e) => new Date(e.start).getUTCDate()), [23, 24]);
  const until = week(cal(['UID:b', 'SUMMARY:B', 'DTSTART:20261120T150000Z', 'DTEND:20261120T160000Z', 'RRULE:FREQ=DAILY;UNTIL=20261125T150000Z']));
  assert.deepEqual(until.map((e) => new Date(e.start).getUTCDate()), [23, 24, 25]);
  const every2 = week(cal(['UID:c', 'SUMMARY:C', 'DTSTART:20261102T150000Z', 'DTEND:20261102T160000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2']));
  assert.deepEqual(every2.map((e) => new Date(e.start).getUTCDate()), []);
  const every2b = week(cal(['UID:c', 'SUMMARY:C', 'DTSTART:20261109T150000Z', 'DTEND:20261109T160000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2']));
  assert.deepEqual(every2b.map((e) => new Date(e.start).getUTCDate()), [23]);
});

test('monthly by weekday and by day, and yearly', () => {
  const evs = week(cal(
    ['UID:m', 'SUMMARY:4th Thursday', 'DTSTART;TZID=America/New_York:20260122T180000', 'DTEND;TZID=America/New_York:20260122T190000', 'RRULE:FREQ=MONTHLY;BYDAY=4TH'],
    ['UID:n', 'SUMMARY:Last Friday', 'DTSTART;TZID=America/New_York:20260130T180000', 'DTEND;TZID=America/New_York:20260130T190000', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR'],
    ['UID:o', 'SUMMARY:The 24th', 'DTSTART;VALUE=DATE:20260124', 'DTEND;VALUE=DATE:20260125', 'RRULE:FREQ=MONTHLY'],
    ['UID:p', 'SUMMARY:Birthday', 'DTSTART;VALUE=DATE:19901128', 'DTEND;VALUE=DATE:19901129', 'RRULE:FREQ=YEARLY'],
  ));
  assert.deepEqual(evs.map((e) => [e.title, new Date(e.start).getDate()]), [
    ['The 24th', 24], ['4th Thursday', 26], ['Last Friday', 27], ['Birthday', 28],
  ]);
});

test('across the clocks change, a repeating time keeps its local hour', () => {
  const evs = icalEvents(cal(['UID:a', 'SUMMARY:A', 'DTSTART;TZID=America/New_York:20261026T090000', 'DTEND;TZID=America/New_York:20261026T093000', 'RRULE:FREQ=WEEKLY']),
    Date.parse('2026-10-26T00:00:00Z'), Date.parse('2026-11-03T00:00:00Z'));
  assert.deepEqual(evs.map((e) => iso(e.start)), ['2026-10-26T13:00:00.000Z', '2026-11-02T14:00:00.000Z']);
});

test('join links and places', () => {
  const evs = week(cal(
    ['UID:a', 'SUMMARY:A', 'DTSTART:20261126T150000Z', 'DTEND:20261126T160000Z', 'DESCRIPTION:Join: https://meet.google.com/abc-defg-hij\\nThanks'],
    ['UID:b', 'SUMMARY:B', 'DTSTART:20261126T160000Z', 'DTEND:20261126T170000Z', 'LOCATION:https://example.zoom.us/j/123?pwd=x'],
    ['UID:c', 'SUMMARY:C', 'DTSTART:20261126T170000Z', 'DTEND:20261126T180000Z', 'LOCATION:123 Main St\\, Springfield', 'URL:javascript:alert(1)'],
    ['UID:d', 'SUMMARY:D', 'DTSTART:20261126T180000Z', 'DTEND:20261126T190000Z', 'DESCRIPTION:http://meet.google.com/abc'],
  ));
  assert.deepEqual(evs.map((e) => [e.where, e.join]), [
    ['Google Meet', 'https://meet.google.com/abc-defg-hij'],
    ['Zoom', 'https://example.zoom.us/j/123?pwd=x'],
    ['123 Main St, Springfield', null],
    [null, null],
  ]);
});

test('junk is ignored', () => {
  assert.deepEqual(icalEvents('', FROM, TO), []);
  assert.deepEqual(icalEvents('<html>', FROM, TO), []);
  assert.deepEqual(week(cal(['UID:a', 'SUMMARY:No start']), cal(['UID:b', 'DTSTART:2026', 'SUMMARY:Bad'])), []);
  assert.deepEqual(week(cal(['UID:c', 'DTSTART:20261126T150000Z', 'DTEND:20261126T160000Z', 'RRULE:FREQ=SECONDLY'])), []);
  assert.equal(week(cal(['UID:d', 'DTSTART:20261126T150000Z', 'DTEND:20261126T160000Z']))[0].title, 'Busy');
});

test("events and occurrences the calendar's owner declined are left out; others' declines don't count", () => {
  const owned = (...events) => cal(...events).replace('BEGIN:VCALENDAR', 'BEGIN:VCALENDAR\r\nX-WR-CALNAME:pat@example.com');
  const evs = week(owned(
    ['UID:a', 'SUMMARY:Declined', 'DTSTART:20261126T150000Z', 'DTEND:20261126T160000Z',
      'ATTENDEE;CN=Pat;PARTSTAT=DECLINED:mailto:Pat@Example.com', 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:sam@example.com'],
    ['UID:b', 'SUMMARY:Someone else declined', 'DTSTART:20261126T160000Z', 'DTEND:20261126T170000Z',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:pat@example.com', 'ATTENDEE;PARTSTAT=DECLINED:mailto:sam@example.com'],
    ['UID:c', 'SUMMARY:Weekly', 'DTSTART:20261102T150000Z', 'DTEND:20261102T160000Z', 'RRULE:FREQ=WEEKLY',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:pat@example.com'],
    ['UID:c', 'SUMMARY:Weekly', 'RECURRENCE-ID:20261123T150000Z', 'DTSTART:20261123T150000Z', 'DTEND:20261123T160000Z',
      'ATTENDEE;PARTSTAT=DECLINED:mailto:pat@example.com'],
  ));
  assert.deepEqual(evs.map((e) => e.title), ['Someone else declined']);
  const noOwner = week(cal(['UID:a', 'SUMMARY:Kept', 'DTSTART:20261126T150000Z', 'DTEND:20261126T160000Z',
    'ATTENDEE;PARTSTAT=DECLINED:mailto:pat@example.com']));
  assert.deepEqual(noOwner.map((e) => e.title), ['Kept']);
});
