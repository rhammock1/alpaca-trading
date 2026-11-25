const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  inTradingWindow,
  etClock,
  reportDue,
  reviewDue,
  REPORT_START,
  REVIEW_START,
  closeRecordedToday,
  reviewedToday,
  scheduledReviewAttempts,
  MAX_SCHEDULED_REVIEW_ATTEMPTS,
} = require('../src/schedule-window');

// 2026-11-23 is a Monday (EST, UTC-5). 2026-07-?? summer tests use EDT (UTC-4).
const est = (hhmm, day = '2026-11-23') => new Date(`${day}T${hhmm}:00-05:00`);
const edt = (hhmm, day) => new Date(`${day}T${hhmm}:00-04:00`);

test('window boundaries on a Monday', () => {
  assert.equal(inTradingWindow(est('09:39')), false);
  assert.equal(inTradingWindow(est('09:40')), true);
  assert.equal(inTradingWindow(est('12:00')), true);
  assert.equal(inTradingWindow(est('15:40')), true);
  assert.equal(inTradingWindow(est('15:41')), false);
});

test('weekends are outside the window', () => {
  assert.equal(inTradingWindow(est('12:00', '2026-11-21')), false); // Saturday
  assert.equal(inTradingWindow(est('12:00', '2026-11-22')), false); // Sunday
  assert.equal(inTradingWindow(est('12:00', '2026-11-27')), true); // Friday
});

test('DST: March spring-forward (2026-03-08) and November fall-back (2026-11-01)', () => {
  assert.equal(inTradingWindow(est('09:40', '2026-03-06')), true); // Friday, EST
  assert.equal(inTradingWindow(edt('09:39', '2026-03-09')), false); // Monday after, EDT
  assert.equal(inTradingWindow(edt('09:40', '2026-03-09')), true);
  assert.equal(inTradingWindow(edt('15:41', '2026-03-09')), false);
  // 09:40 EST is 14:40Z; wrongly applying EDT would call it 10:40 ET and still be true, so check an edge both ways
  assert.equal(inTradingWindow(new Date('2026-03-09T13:39:00Z')), false); // 09:39 EDT
  assert.equal(inTradingWindow(new Date('2026-03-09T13:40:00Z')), true);
  assert.equal(inTradingWindow(new Date('2026-11-02T14:39:00Z')), false); // 09:39 EST
  assert.equal(inTradingWindow(new Date('2026-11-02T14:40:00Z')), true);
  assert.equal(inTradingWindow(new Date('2026-11-02T20:40:00Z')), true); // 15:40 EST
  assert.equal(inTradingWindow(new Date('2026-11-02T20:41:00Z')), false);
});

test('etClock reports weekday and HH:MM in New York time', () => {
  assert.deepEqual(etClock(est('09:40')), {weekday: 'Mon', time: '09:40'});
});


test('reportDue: weekday 16:20-23:59 ET and no report yet', () => {
  assert.deepEqual(reportDue(est('16:19'), false), {due: false, reason: 'outside_window'});
  assert.deepEqual(reportDue(est('16:20'), false), {due: true});
  assert.deepEqual(reportDue(est('23:59'), false), {due: true});
  assert.deepEqual(reportDue(est('16:30'), true), {due: false, reason: 'already_done'});
  assert.equal(reportDue(est('09:00'), true).reason, 'outside_window');
  assert.equal(REPORT_START, '16:20');
});

test('reportDue: weekends are outside', () => {
  assert.equal(reportDue(est('17:00', '2026-11-21'), false).reason, 'outside_window'); // Sat
  assert.equal(reportDue(est('17:00', '2026-11-22'), false).reason, 'outside_window'); // Sun
  assert.equal(reportDue(est('17:00', '2026-11-27'), false).due, true); // Fri
});

test('reviewDue: Sunday 18:00-23:59 ET and not yet reviewed', () => {
  const sun = '2026-11-22';
  assert.deepEqual(reviewDue(est('17:59', sun), false), {due: false, reason: 'outside_window'});
  assert.deepEqual(reviewDue(est('18:00', sun), false), {due: true});
  assert.deepEqual(reviewDue(est('23:59', sun), false), {due: true});
  assert.deepEqual(reviewDue(est('18:30', sun), true), {due: false, reason: 'already_done'});
  assert.equal(reviewDue(est('19:00', '2026-11-23'), false).reason, 'outside_window'); // Mon
  assert.equal(reviewDue(est('19:00', '2026-11-21'), false).reason, 'outside_window'); // Sat
  assert.equal(REVIEW_START, '18:00');
});

test('report/review gates around DST', () => {
  // 2026-11-01 Sunday fall-back day: 18:00 EST = 23:00Z, 17:59 EST = 22:59Z
  assert.equal(reviewDue(new Date('2026-11-01T22:59:00Z'), false).due, false);
  assert.equal(reviewDue(new Date('2026-11-01T23:00:00Z'), false).due, true);
  // 2026-03-08 Sunday spring-forward day: 18:00 EDT = 22:00Z
  assert.equal(reviewDue(new Date('2026-03-08T21:59:00Z'), false).due, false);
  assert.equal(reviewDue(new Date('2026-03-08T22:00:00Z'), false).due, true);
  // Monday 2026-03-09 16:20 EDT = 20:20Z; Monday 2026-11-02 16:20 EST = 21:20Z
  assert.equal(reportDue(new Date('2026-03-09T20:19:00Z'), false).due, false);
  assert.equal(reportDue(new Date('2026-03-09T20:20:00Z'), false).due, true);
  assert.equal(reportDue(new Date('2026-11-02T21:19:00Z'), false).due, false);
  assert.equal(reportDue(new Date('2026-11-02T21:20:00Z'), false).due, true);
});

test('closeRecordedToday / reviewedToday read files in ET date terms', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const now = new Date('2026-11-22T23:30:00Z'); // 18:30 ET Sunday
  assert.equal(closeRecordedToday(now, dir), false);
  fs.writeFileSync(path.join(dir, '2026-11-22.md'), 'x'); // a report of that day says nothing about its close
  assert.equal(closeRecordedToday(now, dir), false);
  fs.writeFileSync(path.join(dir, 'sleeve-close.json'), JSON.stringify({date: '2026-11-22', equityUsd: 1}));
  assert.equal(closeRecordedToday(now, dir), true);
  assert.equal(reviewedToday(now, dir), false); // no plan.json
  fs.writeFileSync(path.join(dir, 'plan.json'), '{not json');
  assert.equal(reviewedToday(now, dir), false);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({reviewId: 'r', createdAt: '2026-11-15T23:05:00Z'}));
  assert.equal(reviewedToday(now, dir), false);
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({reviewId: 'r', createdAt: '2026-11-22T23:05:00Z'}));
  assert.equal(reviewedToday(now, dir), true);
  // 2026-11-23T03:00Z is still Sunday 22:00 ET
  assert.equal(reviewedToday(new Date('2026-11-23T03:00:00Z'), dir), true);
});

test('reviewDue caps scheduled attempts at 2 per day', () => {
  const sun = est('19:00', '2026-11-22');
  assert.equal(MAX_SCHEDULED_REVIEW_ATTEMPTS, 2);
  assert.deepEqual(reviewDue(sun, false, 0), {due: true});
  assert.deepEqual(reviewDue(sun, false, 1), {due: true});
  assert.deepEqual(reviewDue(sun, false, 2), {due: false, reason: 'attempts_exhausted'});
  assert.deepEqual(reviewDue(sun, true, 5), {due: false, reason: 'already_done'});
  assert.equal(reviewDue(est('17:00', '2026-11-22'), false, 9).reason, 'outside_window');
});

test('scheduledReviewAttempts counts today\'s review_scheduled_attempt markers only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swj-'));
  const now = new Date('2026-11-22T23:30:00Z');
  assert.equal(scheduledReviewAttempts(now, dir), 0);
  const lines = [
    {event: 'review_scheduled_attempt'}, {event: 'review_start'}, {event: 'review_scheduled_attempt'},
    {event: 'review_skipped_schedule'},
  ].map(r => JSON.stringify(r)).join('\n');
  fs.writeFileSync(path.join(dir, '2026-11-22.jsonl'), `${lines}\nnot json\n`);
  fs.writeFileSync(path.join(dir, '2026-11-15.jsonl'), `${JSON.stringify({event: 'review_scheduled_attempt'})}\n`);
  assert.equal(scheduledReviewAttempts(now, dir), 2);
});
