/* Trading days, closes, deadlines and planning-session times from Alpaca's calendar rows. Pure. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {closeOf, coversDay, deadlineFor, deadlineOf, etInstant, isHorizon} = require('../src/market-calendar');
const {nextSessionStart, openOf, sessionStarts, tradingDays} = require('../src/market-calendar');
const {rowsFor} = require('./market-days');

const calendar = rowsFor('2026-10-19', '2027-04-30');
const at = iso => new Date(iso);
const deadline = (time, horizon, rows = calendar) => deadlineFor(time, horizon, rows).toISOString();

test('same_day: 30 minutes before the close of the purchase day, half days included', () => {
  assert.equal(deadline('2026-11-23T15:00:00.123456Z', 'same_day'), '2026-11-23T20:30:00.000Z');
  assert.equal(deadline('2026-11-27T14:45:00Z', 'same_day'), '2026-11-27T17:30:00.000Z', 'half day: 12:30 ET');
  assert.equal(deadline('2026-11-23T14:30:00-05:00', 'same_day'), '2026-11-23T20:30:00.000Z', 'offsets are read');
  // The New York date counts, not the UTC one.
  assert.equal(deadline('2026-11-24T00:30:00Z', 'same_day'), '2026-11-23T20:30:00.000Z');
});

test('two_day: the second trading day after, over a weekend, Thanksgiving and a half day (Review Focus 4)', () => {
  assert.equal(deadline('2026-11-23T15:00:00Z', 'two_day'), '2026-11-25T20:30:00.000Z');
  assert.equal(deadline('2026-11-20T15:00:00Z', 'two_day'), '2026-11-24T20:30:00.000Z', 'a weekend');
  assert.equal(deadline('2026-11-24T15:00:00Z', 'two_day'), '2026-11-27T17:30:00.000Z', 'ends on the half day');
  assert.equal(deadline('2026-11-25T15:00:00Z', 'two_day'), '2026-11-30T20:30:00.000Z', 'holiday, half day, weekend');
  assert.equal(deadline('2026-11-27T15:00:00Z', 'two_day'), '2026-12-01T20:30:00.000Z');
  assert.equal(deadline('2026-12-23T15:00:00Z', 'two_day'), '2026-12-28T20:30:00.000Z', 'Christmas');
});

test('deadlines in the weeks the clocks change', () => {
  assert.equal(deadline('2026-10-30T15:00:00Z', 'same_day'), '2026-10-30T19:30:00.000Z', 'EDT');
  assert.equal(deadline('2026-10-30T15:00:00Z', 'two_day'), '2026-11-03T20:30:00.000Z', 'EDT to EST');
  assert.equal(deadline('2027-03-12T15:00:00Z', 'same_day'), '2027-03-12T20:30:00.000Z', 'EST');
  assert.equal(deadline('2027-03-12T15:00:00Z', 'two_day'), '2027-03-16T19:30:00.000Z', 'EST to EDT');
  assert.equal(etInstant('2026-10-30', '16:00').toISOString(), '2026-10-30T20:00:00.000Z');
  assert.equal(etInstant('2026-11-02', '09:30').toISOString(), '2026-11-02T14:30:00.000Z');
});

test('a missing or unreadable calendar: 13:00 ET, and every weekday is a trading day', () => {
  const row = {date: '2026-11-25', open: '09:30', close: '16:00'};
  const bad = [{close: 'noon'}, {close: undefined}, {open: '16:00', close: '09:30'}, {open: '9:30'}, {date: 'x'}, {date: null}];
  const unreadable = [null, undefined, [], {}, 'x', [null], ...bad.map(b => [...calendar, {...row, ...b}]), [...calendar, row]];
  for(const rows of unreadable) {
    const name = String(JSON.stringify(rows)).slice(-80);
    const assumed = (time, horizon) => deadlineFor(time, horizon, rows).toISOString();
    assert.equal(assumed('2026-11-25T15:00:00Z', 'same_day'), '2026-11-25T17:30:00.000Z', name);
    assert.equal(assumed('2026-11-25T15:00:00Z', 'two_day'), '2026-11-27T17:30:00.000Z', name);
    assert.equal(assumed('2026-11-20T15:00:00Z', 'two_day'), '2026-11-24T17:30:00.000Z', name);
    assert.equal(assumed('2026-10-30T15:00:00Z', 'same_day'), '2026-10-30T16:30:00.000Z', `${name}, EDT`);
    assert.equal(tradingDays(rows), null, name);
    assert.equal(closeOf('2026-11-25', rows), null, name);
    assert.equal(coversDay('2026-11-25', rows), false, name);
  }
});

test('a calendar that does not reach far enough says nothing about the days beyond it', () => {
  const short = rowsFor('2026-11-23', '2026-11-25');
  assert.deepEqual(deadlineOf('2026-11-25T15:00:00Z', 'same_day', short).isAssumed, false);
  assert.equal(deadline('2026-11-25T15:00:00Z', 'two_day', short), '2026-11-27T17:30:00.000Z', 'the earliest it can be');
  assert.equal(deadlineOf('2026-11-25T15:00:00Z', 'two_day', short).isAssumed, true);
  assert.equal(deadline('2026-11-20T15:00:00Z', 'two_day', short), '2026-11-24T17:30:00.000Z', 'bought before it begins');
  // Between its first and last row a day that is not listed is not a session.
  assert.equal(closeOf('2026-11-26', calendar), null);
  assert.equal(coversDay('2026-11-26', calendar), true);
});

test('an assumed deadline is never later than the real one', () => {
  for(const {date} of calendar.slice(0, -10)) {
    for(const horizon of ['same_day', 'two_day']) {
      const time = `${date}T15:00:00Z`;
      assert.ok(deadlineFor(time, horizon, null) <= deadlineFor(time, horizon, calendar), `${date} ${horizon}`);
    }
  }
});

test('anything that is not a horizon is same_day; maxHoldTradingDays caps a horizon; an unreadable time is long past', () => {
  for(const horizon of [null, undefined, 'week', 2, 'two-day', 'constructor', '__proto__']) {
    assert.equal(deadline('2026-11-23T15:00:00Z', horizon), '2026-11-23T20:30:00.000Z', String(horizon));
    assert.equal(isHorizon(horizon), false);
  }
  assert.deepEqual(['same_day', 'two_day'].map(isHorizon), [true, true]);
  const capped = deadlineOf('2026-11-23T15:00:00Z', 'two_day', calendar, {maxTradingDays: 1});
  assert.equal(capped.at.toISOString(), '2026-11-24T20:30:00.000Z');
  for(const time of [null, undefined, '', 'x', 5]) {
    assert.ok(deadlineFor(time, 'two_day', calendar).getTime() === 0, String(time));
  }
});

test('a purchase on a day without a session: same_day is due at once', () => {
  assert.equal(deadline('2026-11-26T15:00:00Z', 'same_day'), '2026-11-26T15:00:00.000Z');
  assert.equal(deadline('2026-11-26T15:00:00Z', 'two_day'), '2026-11-30T20:30:00.000Z');
});

test('trading days, opens and closes', () => {
  assert.deepEqual(tradingDays(rowsFor('2026-11-24', '2026-11-30').reverse()), ['2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30']);
  assert.equal(closeOf('2026-11-27', calendar).toISOString(), '2026-11-27T18:00:00.000Z');
  assert.equal(openOf('2026-11-27', calendar).toISOString(), '2026-11-27T14:30:00.000Z');
  assert.equal(closeOf('2026-11-28', calendar), null);
});

test('planning sessions: five on a full day; on a half day measured back from the close, none before 9:45', () => {
  const et = (day, rows = calendar) => sessionStarts(day, rows).map(d => d.toISOString().slice(11, 16));
  assert.deepEqual(et('2026-11-25'), ['14:45', '16:00', '17:15', '18:30', '19:45']);
  assert.deepEqual(et('2026-10-30'), ['13:45', '15:00', '16:15', '17:30', '18:45'], 'EDT');
  assert.deepEqual(et('2026-11-27'), ['15:30', '16:45'], '10:30 and 11:45 ET');
  assert.deepEqual(et('2026-11-26'), []);
  assert.deepEqual(et('2026-11-25', null), []);
  const next = iso => nextSessionStart(at(iso), calendar);
  assert.equal(next('2026-11-25T14:46:00Z').toISOString(), '2026-11-25T16:00:00.000Z');
  assert.equal(next('2026-11-25T16:00:00Z').toISOString(), '2026-11-25T17:15:00.000Z', 'strictly after');
  assert.equal(next('2026-11-25T19:45:00Z'), null);
});
