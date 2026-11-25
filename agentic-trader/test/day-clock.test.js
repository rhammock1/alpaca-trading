/*
 * What time it is, for the day agent: Alpaca's clock against the Mac's and against the trades of a snapshot. No network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {timeOf} = require('../src/day-clock');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');

const MON = '2026-11-23';
const NOW = et(MON, '12:00');
const iso = ms => new Date(ms).toISOString();

/**
 * @description A snapshot taken just now.
 * @param {Object} o {said (Alpaca's clock less the Mac's, ms), tookMs (its answer), trades (ms from now, by symbol)}.
 * @returns {Object} snapshot
 */
const taken = ({said = 0, tookMs = 0, trades = {}}) => ({
  clock: {timestamp: iso(NOW - tookMs + said)},
  clockAskedAt: iso(NOW - tookMs),
  clockReadAt: iso(NOW),
  takenAt: iso(NOW - tookMs),
  quotes: Object.fromEntries(Object.entries(trades).map(([s, ms]) => [s, {price: 1, timestamp: iso(NOW + ms)}])),
});
const offsetOf = o => timeOf(taken(o), NOW).offsetMs;

test('N-1: the corrected time is never earlier than the newest trade of the snapshot', () => {
  const old = {NVDA: -90e3, MSFT: -30e3};
  assert.equal(offsetOf({trades: old}), 0);
  assert.equal(offsetOf({said: 10e3, trades: old}), 10e3);
  assert.equal(offsetOf({said: -10e3, trades: old}), -10e3, 'trades older than it do not contradict it');
  // Newer than the corrected time, by little or by a minute.
  assert.equal(offsetOf({trades: {NVDA: 800, MSFT: -30e3}}), 800);
  assert.equal(offsetOf({said: 10e3, trades: {NVDA: 12e3}}), 12e3);
  assert.equal(offsetOf({said: -3000, trades: {NVDA: -1000}}), -1000);
  // Its answer took 40 s, so that anything fits: the trades say more.
  assert.equal(offsetOf({said: 35e3, tookMs: 40e3, trades: {NVDA: 25e3}}), 25e3);
  assert.equal(offsetOf({trades: {NVDA: 4 * 60e3}}), 4 * 60e3);
  assert.equal(offsetOf({trades: {NVDA: 10 * 60e3, MSFT: (10 * 60e3) - 5000, XOM: -5000}}), 10 * 60e3, 'two stocks agree');
});

test('N-1: one trade that neither clock nor another stock supports does not set the time', () => {
  const trades = {NVDA: 60 * 60e3, MSFT: -5000, XOM: -90e3};
  assert.equal(offsetOf({trades}), 0);
  assert.equal(offsetOf({said: 10e3, trades}), 10e3);
  assert.equal(offsetOf({said: -10e3, trades: {NVDA: 60 * 60e3, MSFT: -30e3}}), -10e3);
  assert.equal(offsetOf({trades: {NVDA: 60 * 60e3}}), 0);
  const odd = {...taken({said: 7000}), quotes: {NVDA: {price: 1, timestamp: 'soon'}, MSFT: null}};
  assert.equal(timeOf(odd, NOW).offsetMs, 7000);
  assert.equal(timeOf({...odd, quotes: undefined, clock: null}, NOW).offsetMs, 0);
});

test('N-1: an earlier clock that the trades contradict is ignored, and said to be', () => {
  for(const said of [-10e3, -60e3, -20 * 60e3]) {
    const time = timeOf(taken({said, trades: {NVDA: -1000, MSFT: -80e3}}), NOW);
    assert.deepEqual([time.offsetMs, time.saidMs, time.isContradicted], [0, said, true]);
  }
  const both = timeOf(taken({said: -60e3, trades: {NVDA: 9000}}), NOW);
  assert.deepEqual([both.offsetMs, both.isContradicted], [9000, true]);
  assert.equal(timeOf(taken({said: -60e3, trades: {NVDA: -61e3}}), NOW).isContradicted, false);
  assert.equal(timeOf(taken({said: 60e3, trades: {NVDA: -61e3}}), NOW).isContradicted, false);
});

/**
 * @description The day agent holding NVDA, XOM and MSFT (same day), fresh trades, and an Alpaca clock that is wrong.
 * @param {Object} t Test context.
 * @param {number} lieMs How far it is off.
 * @returns {Promise<Object>} see dayOn
 */
async function lied(t, lieMs) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:30')});
  const d = dayOn(new DayMarket(), {t});
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', ['NVDA', 'XOM', 'MSFT'].map(s => buyOf(d.ex, s)));
  await d.runAt(MON, '09:50');
  d.notes.length = 0;
  d.ex.tradeAgeMs = 0;
  const clock = d.ex.getClock;
  d.ex.getClock = async () => {
    const c = await clock();
    return {...c, timestamp: iso(Date.parse(c.timestamp) + lieMs)};
  };
  return d;
}

test('N-1: an Alpaca clock that stands still delays no exit, and the owner is not told to set the Mac\'s', async (t) => {
  const d = await lied(t, -20 * 60e3);
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '14:00');
  assert.deepEqual(d.sent().slice(3), [['XOM', 'sell', 'stop']], JSON.stringify(d.events('gate_rejected').slice(-1)));
  await d.runAt(MON, '15:31');
  assert.deepEqual(d.sent().slice(4).map(x => x[0]).sort(), ['MSFT', 'NVDA'], 'due by the Mac\'s clock and the trades');
  const said = d.notes.filter(n => /clock/.test(n.message));
  assert.equal(said.length, 1);
  assert.match(said[0].message, /^Day trader: Alpaca's clock is 1200 s behind the Mac's, but trades are newer/);
  assert.doesNotMatch(said[0].message, /Set the Mac/);
  assert.equal(said[0].priority, 'high');
  const [e] = d.events('alpaca_clock_contradicted');
  assert.deepEqual([e.saidMs, e.offsetMs], [-20 * 60e3, 0]);
  assert.equal(d.events('mac_clock_off').length, 0);
});

test('N-1: trades ahead of both clocks are what time it is, and of the Mac that is said', async (t) => {
  const d = await lied(t, 0);
  const snapshots = d.ex.getSnapshots;
  d.ex.getSnapshots = async (...a) => {
    const out = await snapshots(...a);
    Object.values(out).forEach((row) => {
      row.latestTrade.t = iso(Date.parse(row.latestTrade.t) + 60e3);
    });
    return out;
  };
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '14:00');
  assert.deepEqual(d.sent().slice(3), [['XOM', 'sell', 'stop']], JSON.stringify(d.events('gate_rejected').slice(-1)));
  await d.runAt(MON, '15:29');
  assert.equal(d.sent().length, 6, 'it is 15:30 by the trades');
  const said = d.notes.filter(n => /clock/.test(n.message));
  assert.deepEqual(said.map(n => /60 s behind the trades/.test(n.message)), [true], said.map(n => n.message).join());
});
