const test = require('node:test');
const assert = require('node:assert/strict');
const {inTradingWindow, etClock} = require('../src/schedule-window');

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
