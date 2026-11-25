/*
 * What time it is, for both agents: Alpaca's clock against the Mac's and against the trades of a snapshot. No network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {timeOf} = require('../src/alpaca-clock');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');
const {swingBeside, swingHolds} = require('./day-swing');
const h = require('./account-run-helpers');
const {runMonitor, runWeeklyReview} = require('./swing-fixture');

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
  assert.equal(d.events('clock_offset').length, 0);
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

// ---------------------------------------------------------------- swing

/**
 * @description Swing holding MSFT (stop 350) and NVDA on a Monday at noon by Alpaca's clock, the Mac's being off.
 * @param {Object} t Test context.
 * @param {number} skewMs How far Alpaca's clock is ahead of the Mac's.
 * @param {number} [tradeAgeMs] How old the last trades are.
 * @returns {Object} see swingBeside, and ex
 */
function swing(t, skewMs, tradeAgeMs = 0) {
  t.mock.timers.reset();
  t.mock.timers.enable({apis: ['Date'], now: NOW - skewMs});
  const ex = new DayMarket();
  swingHolds(ex);
  const s = swingBeside(ex, {});
  Object.assign(ex, {skewMs, tradeAgeMs});
  const {getSnapshots} = ex;
  ex.getSnapshots = async (...a) => {
    const out = await getSnapshots(...a);
    // A stock that is halted is quoted, so that the second look does not wait for another trade.
    Object.values(out).forEach((row) => {
      row.latestQuote = {bp: row.latestTrade.p, ap: row.latestTrade.p};
    });
    return out;
  };
  return Object.assign(s, {ex, events: name => h.events(s.dirs, name)});
}

test('swing: a Mac clock that is off refuses no stop, whichever way, and is journaled, and beyond 5 s said once a day', async (t) => {
  for(const skewMs of [0, 400, -400, 3000, -3000, 10e3, -10e3, 70e3, -70e3, 20 * 60e3, -20 * 60e3]) {
    for(const age of [0, 60e3]) {
      const s = swing(t, skewMs, age);
      s.ex.state.prices.MSFT = 340;
      /* eslint-disable no-await-in-loop */
      await s.run();
      assert.deepEqual(s.sent().map(x => x.slice(0, 3)), [['MSFT', 'sell', 'stop']], `${skewMs}`);
      await s.run();
      /* eslint-enable no-await-in-loop */
      const offsets = s.events('clock_offset').map(e => [Math.round(e.offsetMs / 1000) * 1000, e.saidMs]);
      assert.deepEqual(offsets, Math.abs(skewMs) < 1000 ? [] : [[skewMs, skewMs], [skewMs, skewMs]], `${skewMs}`);
      const said = s.notes.filter(n => /clock/.test(n.message));
      assert.equal(said.length, Math.abs(skewMs) > 5000 ? 1 : 0, `${skewMs}`);
      if(said.length) {
        const text = /^Trader: the Mac's clock is \d+ s \w+( of)? Alpaca's. Exits go by Alpaca's. Set the Mac's time.$/;
        assert.match(said[0].message, text);
      }
    }
  }
});

test('a trade a moment newer than the answer is no other clock; a full read for an exit sent again goes by it', async (t) => {
  const s = swing(t, 10e3);
  const clock = s.ex.getClock;
  s.ex.getClock = async () => {
    const c = await clock();
    return {...c, timestamp: iso(Date.parse(c.timestamp) - 500)};
  };
  await s.run();
  assert.match(s.notes[0].message, /10 s behind Alpaca's\. Exits go by Alpaca's/);
  // 20 minutes ahead; an exit's cancel has an unknown outcome, so the whole account is read again.
  const d = await lied(t, 0);
  d.ex.skewMs = 20 * 60e3;
  const at = (time) => {
    t.mock.timers.setTime(et(MON, time) - d.ex.skewMs);
    d.ex.step();
  };
  d.ex.frozen.add('NVDA');
  d.ex.state.prices.NVDA = 174;
  at('14:00');
  await d.run();
  d.ex.state.prices.NVDA = 165;
  at('14:10');
  d.ex.onCancel = (cancel, order) => {
    order.status = 'canceled';
    return 'unknown';
  };
  await d.run();
  assert.deepEqual(d.open().map(o => [o.symbol, o.limit_price]), [['NVDA', '163.35']], JSON.stringify(d.events('gate_rejected')));
});

test('swing: the age limits are as they were, by Alpaca\'s time', async (t) => {
  for(const skewMs of [0, 10 * 60e3, -10 * 60e3]) {
    for(const [minutes, isSold] of [[14, true], [16, false], [60, false]]) {
      const s = swing(t, skewMs);
      s.ex.state.prices.MSFT = 340;
      s.ex.halted.set('MSFT', iso(NOW - (minutes * 60e3)));
      // eslint-disable-next-line no-await-in-loop
      await s.run();
      assert.equal(s.sent().length, isSold ? 1 : 0, `${skewMs} ${minutes}`);
      if(!isSold) {
        assert.ok(s.events('gate_rejected')[0].reasons.includes('reference price is stale'));
      }
    }
  }
  // Nothing is sold within noSellsMinutesBeforeClose (15) of the close by Alpaca's clock, whatever the Mac says; until then it is.
  for(const skewMs of [0, 10 * 60e3, -10 * 60e3]) {
    for(const [time, isSold] of [['15:44', true], ['15:46', false]]) {
      const s = swing(t, skewMs);
      t.mock.timers.setTime(et(MON, time) - skewMs);
      s.ex.state.prices.MSFT = 340;
      // eslint-disable-next-line no-await-in-loop
      await s.run();
      assert.equal(s.sent().length, isSold ? 1 : 0, `${skewMs} ${time}`);
    }
  }
});

test('swing: an Alpaca clock that the trades contradict is not used', async (t) => {
  const s = swing(t, 0);
  const clock = s.ex.getClock;
  s.ex.getClock = async () => ({...await clock(), timestamp: iso(NOW - (20 * 60e3))});
  s.ex.state.prices.MSFT = 340;
  await s.run();
  assert.equal(s.sent().length, 1);
  assert.equal(s.events('alpaca_clock_contradicted').length, 1);
  assert.deepEqual(s.notes.filter(n => /Set the Mac/.test(n.message)), []);
  assert.match(s.notes[0].message, /^Trader: Alpaca's clock is 1200 s behind the Mac's/);
});

test('swing: the gate after a check-in goes by Alpaca\'s clock, too', async () => {
  for(const skewMs of [70e3, -70e3]) {
    const broker = new h.LiveBroker({positions: [h.position('MSFT', 3, 400, 360)], prices: {MSFT: 360}});
    const {getSnapshots} = broker;
    broker.getClock = async () => ({...broker.state.clock, timestamp: iso(Date.now() + skewMs)});
    broker.getSnapshots = async (...a) => {
      const out = await getSnapshots.apply(broker, a);
      Object.values(out).forEach((row) => {
        row.latestTrade.t = iso(Date.now() + skewMs);
      });
      return out;
    };
    const s = h.checkInSetup(() => [h.act({symbol: 'MSFT', action: 'exit', sources: []})], {broker});
    // eslint-disable-next-line no-await-in-loop
    await runMonitor({dirs: s.dirs, deps: s.deps});
    assert.deepEqual(broker.sent, [['MSFT', 'exit']], JSON.stringify(h.events(s.dirs, 'gate_rejected')));
    assert.equal(h.events(s.dirs, 'clock_offset').length, 2, 'both stages');
  }
});

test('second look: a trade newer than the corrected time is what time it is, for both agents', async (t) => {
  // Alpaca's clock took long to answer, so that any difference fits; the first trade is old, the second is 10 s ahead of the Mac.
  const later = (ex) => {
    const {getSnapshots} = ex;
    ex.getSnapshots = async (symbols, o = {}) => {
      const out = await getSnapshots.call(ex, symbols, o);
      Object.values(out).forEach((row) => {
        row.latestTrade.t = iso(Date.now() + (o.quick ? 10e3 : -60e3));
      });
      return out;
    };
  };
  const s = swing(t, 0, 60e3);
  later(s.ex);
  s.ex.state.prices.MSFT = 340;
  await s.run();
  assert.equal(s.sent().length, 1, JSON.stringify(s.events('gate_rejected')));
  const d = await lied(t, 0);
  later(d.ex);
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '14:00');
  assert.equal(d.sent().length, 4, JSON.stringify(d.events('gate_rejected').slice(-1)));
  // One an hour ahead, which nothing supports, is refused.
  const far = swing(t, 0, 60e3);
  const {getSnapshots} = far.ex;
  far.ex.getSnapshots = async (symbols, o = {}) => {
    const out = await getSnapshots.call(far.ex, symbols, o);
    Object.values(out).filter(() => o.quick).forEach((row) => {
      row.latestTrade.t = iso(Date.now() + 3600e3);
    });
    return out;
  };
  far.ex.state.prices.MSFT = 340;
  await far.run();
  assert.equal(far.sent().length, 0);
  assert.ok(far.events('gate_rejected')[0].reasons.includes('reference price timestamp is in the future'));
});

test('review: it judges no price\'s age, and journals how far the Mac\'s clock is off', async () => {
  for(const [skewMs, n] of [[0, 0], [70e3, 1]]) {
    const s = h.reviewSetup(() => []);
    s.deps.broker.getClock = async () => ({...s.deps.broker.state.clock, timestamp: iso(Date.now() + skewMs)});
    // eslint-disable-next-line no-await-in-loop
    await runWeeklyReview({dirs: s.dirs, deps: s.deps});
    assert.equal(h.events(s.dirs, 'clock_offset').length, n);
    assert.equal(h.events(s.dirs, 'plan_saved').length, 1);
  }
});
