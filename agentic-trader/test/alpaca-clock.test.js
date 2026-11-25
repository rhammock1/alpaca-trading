/*
 * What time it is, for both agents: Alpaca's clock against the Mac's and against the trades of a snapshot. No network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {adoptTime, timeOf} = require('../src/alpaca-clock');
const {nearCloseReason} = require('../src/cycle');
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

test('no trade moves the time: it is Alpaca\'s, or the Mac\'s', () => {
  const old = {NVDA: -90e3, MSFT: -30e3};
  for(const said of [0, 10e3, -10e3, 20 * 60e3, -20 * 60e3]) {
    for(const trades of [{}, {NVDA: -25 * 60e3}, {NVDA: said, MSFT: said + 4000}]) {
      assert.equal(offsetOf({said, trades}), said);
    }
  }
  assert.equal(offsetOf({said: -20 * 60e3, trades: {NVDA: -21 * 60e3}}), -20 * 60e3);
  assert.equal(offsetOf({trades: old}), 0);
  assert.equal(offsetOf({trades: {NVDA: 4000}}), 0);
  assert.equal(offsetOf({said: 35e3, tookMs: 40e3, trades: {NVDA: 25e3}}), 0, 'a slow answer is no clock that is off');
  // In the future of both clocks, however many of them, near or far: nothing is made of it.
  for(const ms of [6000, 4 * 60e3, 60 * 60e3]) {
    for(const said of [0, -10e3, -20 * 60e3]) {
      assert.equal(offsetOf({said, trades: {NVDA: ms, MSFT: ms, XOM: ms, JPM: -25 * 60e3}}), said, `${ms} ${said}`);
    }
    assert.equal(offsetOf({said: 10e3, trades: {NVDA: 10e3 + ms}}), 10e3);
  }
});

test('Alpaca\'s answer is not used when trades are more than 5 s in its future and not in the Mac\'s', () => {
  for(const said of [-10e3, -60e3, -20 * 60e3]) {
    for(const trade of [said + 5001, -1000, 0, 4999]) {
      const isMac = trades => timeOf(taken({said, trades}), NOW).isContradicted;
      const time = timeOf(taken({said, trades: {NVDA: trade, MSFT: trade, XOM: -80 * 60e3}}), NOW);
      assert.deepEqual([time.offsetMs, time.saidMs, time.isContradicted], [0, said, true], `${said} ${trade}`);
      assert.equal(isMac({NVDA: trade}), true, 'the only symbol there is');
      // One of several may be a bad stamp.
      assert.equal(isMac({NVDA: trade, XOM: -80 * 60e3}), false, 'one of two');
      assert.equal(isMac({NVDA: trade, MSFT: 60 * 60e3}), false, 'one, beside a stamp in the future of both');
      assert.equal(isMac({NVDA: trade, MSFT: trade, XOM: 60 * 60e3}), true, 'two, beside such a stamp');
      assert.equal(isMac({NVDA: trade, MSFT: said + 5000}), false, 'the other is not far enough');
    }
    assert.equal(timeOf(taken({said, trades: {NVDA: said + 5000, MSFT: said + 5000}}), NOW).isContradicted, false);
  }
  for(const said of [0, 60e3]) {
    assert.equal(timeOf(taken({said, trades: {NVDA: said + 60e3, MSFT: -61e3}}), NOW).isContradicted, false);
  }
  const odd = {...taken({said: 7000}), quotes: {NVDA: {price: 1, timestamp: 'soon'}, MSFT: null}};
  assert.equal(timeOf(odd, NOW).offsetMs, 7000);
  assert.equal(timeOf({...odd, quotes: undefined, clock: null}, NOW).offsetMs, 0);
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

test('an Alpaca clock that stands still delays no exit, and the owner is not told to set the Mac\'s', async (t) => {
  const d = await lied(t, -20 * 60e3);
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '14:00');
  assert.deepEqual(d.sent().slice(3), [['XOM', 'sell', 'stop']], JSON.stringify(d.events('gate_rejected').slice(-1)));
  await d.runAt(MON, '15:31');
  assert.deepEqual(d.sent().slice(4).map(x => x[0]).sort(), ['MSFT', 'NVDA'], 'due by the Mac\'s clock and the trades');
  const said = d.notes.filter(n => /clock/.test(n.message));
  assert.equal(said.length, 1);
  const text = /^Day trader: Alpaca's clock answer looked old: it is 1200 s .*, and trades of [23] symbols/;
  assert.match(said[0].message, text);
  assert.doesNotMatch(said[0].message, /nothing to set/);
  assert.doesNotMatch(said[0].message, /Set the Mac/);
  assert.equal(said[0].priority, 'high');
  const [e] = d.events('alpaca_clock_contradicted');
  assert.deepEqual([e.saidMs, e.newestTrade], [-20 * 60e3, iso(et(MON, '14:00'))]);
  assert.equal(d.events('clock_offset').length, 0);
});

test('trades in the future of both clocks: only those symbols are refused, and the time stays', async (t) => {
  const d = await lied(t, 0);
  const snapshots = d.ex.getSnapshots;
  d.ex.getSnapshots = async (...a) => {
    const out = await snapshots(...a);
    if(out.XOM) {
      out.XOM.latestTrade.t = iso(Date.parse(out.XOM.latestTrade.t) + 60e3);
    }
    return out;
  };
  Object.assign(d.ex.state.prices, {XOM: 96, NVDA: 170});
  await d.runAt(MON, '14:00');
  assert.deepEqual(d.sent().slice(3), [['NVDA', 'sell', 'stop']]);
  await d.runAt(MON, '15:29');
  assert.equal(d.sent().length, 4, 'it is 15:29');
  assert.deepEqual(d.notes.filter(n => /clock/.test(n.message)), []);
  await d.runAt(MON, '15:30');
  assert.deepEqual(d.sent().slice(4).map(x => x[0]), ['MSFT']);
  assert.ok(d.events('exits_failed').some(e => e.exits.XOM), 'and that is said');
});

test('a run that goes by the Mac\'s clock does so to its end', async (t) => {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  const run = {time: {offsetMs: 0}, journal: {write: () => {}}, isDry: true, notify: () => {}};
  adoptTime(run, taken({said: -60e3, trades: {NVDA: -1000, MSFT: -1000}}));
  assert.deepEqual(run.time, {offsetMs: 0, isMac: true});
  const again = adoptTime(run, taken({said: -60e3, trades: {NVDA: -90e3}}));
  assert.deepEqual([run.time.offsetMs, again.takenAt], [0, iso(NOW)]);
  t.mock.timers.reset();
});

test('M-2: what is left of the session goes by Alpaca\'s clock or the Mac\'s, whichever is later', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  const limits = {noSellsMinutesBeforeClose: 1, noNewBuysMinutesBeforeClose: 15};
  const left = (saidMs, closeMs, trades = {}) => {
    const run = {time: {offsetMs: 0}, journal: {write: () => {}}, isDry: true, notify: () => {}};
    const raw = taken({said: saidMs, trades});
    const snapshot = adoptTime(run, {...raw, clock: {...raw.clock, is_open: true, next_close: iso(NOW + closeMs)}});
    return [0, 30e3].map(passed => nearCloseReason('sell', {snapshot, limits}, NOW + passed));
  };
  const within = 'within 1 minutes of market close';
  const over = 'the market has closed';
  assert.deepEqual(left(0, 100e3), [null, null]);
  assert.deepEqual(left(0, 80e3), [null, within]);
  assert.deepEqual(left(60e3, 100e3), [within, within], 'Alpaca\'s is later');
  assert.deepEqual(left(60e3, 160e3), [null, null]);
  assert.deepEqual(left(-20 * 60e3, 80e3), [null, within], 'the Mac\'s is later: Alpaca\'s would leave 21 minutes');
  assert.deepEqual(left(-20 * 60e3, -1000), [over, over]);
  assert.deepEqual(left(-20 * 60e3, 80e3, {NVDA: -1000, MSFT: -1000}), [null, within], 'and so it is when Alpaca\'s looked old');
  t.mock.timers.reset();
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
        const text = /^Trader: the Mac's clock is \d+ s \w+( of)? Alpaca's. Exits .* Set the Mac's time.$/;
        assert.match(said[0].message, text);
      }
    }
  }
});

test('a full read for an exit sent again goes by Alpaca\'s clock; a trade a moment newer than the answer is no other', async (t) => {
  const s = swing(t, 10e3);
  const clock = s.ex.getClock;
  s.ex.getClock = async () => {
    const c = await clock();
    return {...c, timestamp: iso(Date.parse(c.timestamp) - 500)};
  };
  await s.run();
  assert.match(s.notes[0].message, /10 s behind Alpaca's\. Exits go by Alpaca's, but none is sent/);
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
  // Nothing is sold within noSellsMinutesBeforeClose (15) of the close by Alpaca's clock, nor by the Mac's when that is later.
  for(const [skewMs, time, isSold] of [[0, '15:44', true], [0, '15:46', false], [10 * 60e3, '15:44', true], [10 * 60e3, '15:46', false],
    [-10 * 60e3, '15:34', true], [-10 * 60e3, '15:36', false]]) {
    const s = swing(t, skewMs);
    t.mock.timers.setTime(et(MON, time) - skewMs);
    s.ex.state.prices.MSFT = 340;
    // eslint-disable-next-line no-await-in-loop
    await s.run();
    assert.equal(s.sent().length, isSold ? 1 : 0, `${skewMs} ${time}`);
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
  assert.match(s.notes[0].message, /^Trader: Alpaca's clock answer looked old: it is 1200 s .* trades of 2 symbols/);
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

/**
 * @description A market whose second look shows a trade at another time than its first.
 * @param {Object} ex Market.
 * @param {number} firstMs The first's time, from the Mac's now.
 * @param {number} laterMs The second's.
 */
function twoLooks(ex, firstMs, laterMs) {
  const {getSnapshots} = ex;
  ex.getSnapshots = async (symbols, o = {}) => {
    const out = await getSnapshots.call(ex, symbols, o);
    Object.values(out).forEach((row) => {
      row.latestTrade.t = iso(Date.now() + (o.quick ? laterMs : firstMs));
    });
    return out;
  };
}

test('second look: a trade in the future of both clocks is refused; one that contradicts only Alpaca\'s makes it the Mac\'s', async (t) => {
  for(const laterMs of [10e3, 3600e3]) {
    const s = swing(t, 0, 60e3);
    twoLooks(s.ex, -60e3, laterMs);
    s.ex.state.prices.MSFT = 340;
    // eslint-disable-next-line no-await-in-loop
    await s.run();
    assert.equal(s.sent().length, 0);
    assert.ok(s.events('gate_rejected')[0].reasons.includes('reference price timestamp is in the future'));
  }
  // Alpaca's clock says it is 10 minutes ago; the first trade is older than that, the second is of now.
  const slow = (ex) => {
    const {getClock} = ex;
    ex.getClock = async () => {
      const c = await getClock.call(ex);
      return {...c, timestamp: iso(Date.parse(c.timestamp) - (10 * 60e3))};
    };
  };
  const s = swing(t, 0);
  slow(s.ex);
  twoLooks(s.ex, -11 * 60e3, -1000);
  Object.assign(s.ex.state.prices, {MSFT: 340, NVDA: 90});
  await s.run();
  assert.equal(s.sent().length, 2, JSON.stringify(s.events('gate_rejected')));
  const one = swing(t, 0);
  slow(one.ex);
  twoLooks(one.ex, -11 * 60e3, -1000);
  one.ex.state.prices.MSFT = 340;
  await one.run();
  assert.equal(one.sent().length, 0, 'one of two symbols does not change the clock');
  const d = await lied(t, -10 * 60e3);
  twoLooks(d.ex, -11 * 60e3, -1000);
  Object.assign(d.ex.state.prices, {XOM: 96, NVDA: 170});
  await d.runAt(MON, '14:00');
  assert.equal(d.sent().length, 5, JSON.stringify(d.events('gate_rejected').slice(-1)));
  assert.equal(d.notes.filter(n => /clock answer looked old/.test(n.message)).length, 1);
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
