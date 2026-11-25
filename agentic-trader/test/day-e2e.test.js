/*
 * Whole days of both agents on one fixture exchange: what the day agent buys is sold in time whatever happens, nothing is
 * ordered twice, neither agent sells the other's shares, and swing is what it would be alone. No network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {BrokerError} = require('../src/broker');
const {agentOfClientOrderId} = require('../src/agents');
const {readLedger, formatQty, parseQty} = require('../src/lots');
const {closeOf, deadlineFor, tradingDays} = require('../src/market-calendar');
const {runMonitor} = require('../src/monitor');
const {readJournal} = require('../src/journal');
const {etDate} = require('../src/time');
const {StubDecisionEngine} = require('../decision-engine');
const {migratedState, tmp} = require('./exchange');
const {API, DayMarket, buyOf, dayOn, et, runTimes} = require('./day-market');
const {buy, hold, writePlan} = require('./account-run-helpers');
const {makeLimits} = require('./helpers');

const [MON, TUE, WED, FRI, NEXT_MON] = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'];
const MINUTE = 60e3;

/**
 * @description The day agent on a new market.
 * @param {Object} t Test context.
 * @param {Object} [o] {day, time, ...dependency overrides}.
 * @returns {Object} see dayOn
 */
function start(t, {day = MON, time = '09:30', ...over} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: et(day, time)});
  return dayOn(new DayMarket(), {t, ...over});
}

/**
 * @description What an agent's filled orders come to.
 * @param {Exchange} ex Exchange.
 * @param {string} id Agent id.
 * @returns {Map<string, bigint>} symbol -> units
 */
function owned(ex, id) {
  const out = new Map();
  for(const f of ex.state.fills) {
    const order = ex.state.orders.find(o => o.id === f.order_id);
    if(agentOfClientOrderId(order.client_order_id) === id) {
      const units = f.side === 'buy' ? parseQty(f.qty) : -parseQty(f.qty);
      out.set(f.symbol, (out.get(f.symbol) || 0n) + units);
    }
  }
  return out;
}

/**
 * @description What must hold whatever happens: no agent has sold more than it bought, no client order id is used twice, and
 *   there is never a second open sell, or a second open buy, of the day agent's in one symbol.
 * @param {Exchange} ex Exchange.
 */
function assertSound(ex) {
  for(const id of ['swing', 'day']) {
    owned(ex, id).forEach((units, symbol) => assert.ok(units >= 0n, `${id} sold more ${symbol} than it had`));
  }
  const ids = ex.state.orders.map(o => o.client_order_id);
  assert.equal(new Set(ids).size, ids.length, 'an order id twice');
  const open = ex.open.filter(o => agentOfClientOrderId(o.client_order_id) === 'day').map(o => `${o.symbol} ${o.side}`);
  assert.equal(new Set(open).size, open.length, `open twice: ${open}`);
}

/**
 * @description Asserts that nothing the day agent holds is past the session of its deadline.
 * @param {Object} d From dayOn.
 * @param {string} day The day that has just ended.
 */
function assertNothingOutlived(d, day) {
  const bought = new Map();
  for(const l of readLedger(d.dirs.stateDir).filter(x => x.side === 'buy')) {
    bought.set(l.symbol, l); // the last buy
  }
  const records = d.state('order-plan.json');
  owned(d.ex, 'day').forEach((units, symbol) => {
    if(units > 1000n) {
      const line = bought.get(symbol);
      const {horizon} = records[line.clientOrderId];
      const deadline = deadlineFor(line.time, horizon, d.ex.calendarRows);
      assert.ok(etDate(deadline) > day, `${symbol} (${horizon}, bought ${line.time}) is still held after ${day}`);
    }
  });
}

/**
 * @description Runs of a day, every 5 minutes.
 * @param {Object} d From dayOn.
 * @param {string} day Date.
 * @param {Function} [each] Called before each run with its time.
 * @returns {Promise<void>} Resolves after the close.
 */
async function wholeDay(d, day, each = () => {}) {
  for(const time of runTimes(d.ex, day)) {
    d.at(day, time);
    /* eslint-disable no-await-in-loop */
    await each(time);
    await d.run();
    /* eslint-enable no-await-in-loop */
    d.ex.step();
    assertSound(d.ex);
  }
  d.endDay(day);
}

// ---------------------------------------------------------------- horizons over a holiday week

test('Thanksgiving week: same-day and two-day deadlines, over the holiday, on the half day and after it', async (t) => {
  const d = start(t, {day: TUE});
  const soldAt = () => Object.fromEntries(readLedger(d.dirs.stateDir).filter(l => l.side === 'sell').map(l => [l.symbol, l.time]));
  const actions = {
    [`${TUE} 09:50`]: [buyOf(d.ex, 'NVDA', {horizon: 'same_day'}), buyOf(d.ex, 'MSFT', {horizon: 'two_day'})],
    [`${WED} 09:50`]: [buyOf(d.ex, 'XOM', {horizon: 'two_day'}), buyOf(d.ex, 'JPM', {horizon: 'same_day'})],
    [`${FRI} 10:35`]: [buyOf(d.ex, 'QQQ', {horizon: 'same_day'}), buyOf(d.ex, 'AAPL', {horizon: 'two_day'})],
  };
  for(const day of [TUE, WED, FRI, NEXT_MON, '2026-12-01']) {
    // eslint-disable-next-line no-await-in-loop
    await wholeDay(d, day, async (time) => {
      const planned = actions[`${day} ${time}`];
      if(planned) {
        d.answer = planned;
        assert.equal((await d.session()).planned.accepted, 2);
        d.ex.step();
      }
    });
    assertNothingOutlived(d, day);
  }
  const est = (day, time) => new Date(et(day, time)).toISOString();
  assert.deepEqual(soldAt(), {
    NVDA: est(TUE, '15:30'),
    JPM: est(WED, '15:30'),
    MSFT: est(FRI, '12:30'), // Wednesday and the half day
    QQQ: est(FRI, '12:30'),
    XOM: est(NEXT_MON, '15:30'), // the half day and Monday
    AAPL: est('2026-12-01', '15:30'),
  });
  assert.ok(readLedger(d.dirs.stateDir).filter(l => l.side === 'sell').every(l => l.exitReason === 'deadline'));
  assert.deepEqual(d.notes, [], d.notes.map(n => n.message).join());
});

test('a stock that is halted at its deadline is sold first thing when it trades again, and it is said', async (t) => {
  const d = start(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.halted.set('NVDA', new Date().toISOString());
  for(const time of ['15:30', '15:35', '15:40', '15:45', '15:50', '15:55']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  assert.equal(d.sent().length, 1);
  d.endDay(MON);
  await d.runAt(TUE, '09:30');
  assert.equal(d.sent().length, 1);
  d.ex.halted.clear();
  await d.runAt(TUE, '09:35');
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'exit']);
  await d.runAt(TUE, '09:40');
  assert.deepEqual([d.ex.net('NVDA'), readLedger(d.dirs.stateDir).pop().exitReason], [0n, 'overdue']);
  const blocked = 'Day trader: NVDA is due to be sold but cannot be: no recent price. It is tried again every run.';
  const said = d.notes.map(n => n.message);
  assert.deepEqual(said.filter(m => m === blocked).length, 2, 'once each day');
  assert.equal(said.filter(m => /^Day trader: NVDA is past its deadline/.test(m)).length, 1);
  assert.equal(said.length, 3, said.join());
});

test('a sell that will not fill is priced down every run, 2% under in the last 10 minutes, and gone by the close', async (t) => {
  const d = start(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.frozen.add('NVDA');
  const limits = [];
  for(const [time, price] of [['15:30', 180], ['15:35', 177], ['15:40', 174], ['15:45', 171], ['15:50', 168], ['15:55', 165]]) {
    d.ex.state.prices.NVDA = price;
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
    assertSound(d.ex);
    limits.push(Number(d.open()[0].limit_price) / price);
  }
  assert.deepEqual(limits.map(x => x.toFixed(2)), ['0.99', '0.99', '0.99', '0.99', '0.98', '0.98']);
  assert.equal(d.ex.cancelled.length, 5);
  d.ex.frozen.clear();
  d.ex.step();
  assert.equal(d.ex.net('NVDA'), 0n);
});

// ---------------------------------------------------------------- gaps

test('the Mac asleep for hours, and for a day: what is due is sold by the first run after it', async (t) => {
  const d = start(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'MSFT', {horizon: 'two_day'}), buyOf(d.ex, 'XOM', {stop: 0.95})]);
  d.ex.state.prices.XOM = 94;
  await d.runAt(MON, '15:52'); // asleep since 9:46
  assert.deepEqual(d.sent().slice(3).map(x => x[0]).sort(), ['NVDA', 'XOM']);
  d.endDay(MON);
  // Asleep all of Tuesday and Wednesday (MSFT was due on Wednesday), and over the holiday.
  await d.runAt(FRI, '09:30');
  assert.deepEqual(d.sent()[5], ['MSFT', 'sell', 'exit']);
  assert.equal(d.ex.net('MSFT'), 0n);
  assertSound(d.ex);
  assert.ok(d.notes.some(n => /MSFT is past its deadline/.test(n.message)));
});

test('a run that is cut short by sleep for hours submits nothing stale when it wakes', async (t) => {
  const d = start(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.state.prices.NVDA = 170;
  d.at(MON, '10:05');
  const submit = d.ex.submitOrder;
  const quotes = d.ex.getSnapshots;
  d.ex.getSnapshots = async (...a) => {
    const out = await quotes(...a);
    t.mock.timers.setTime(et(MON, '13:05')); // asleep between the quotes and the gate
    return out;
  };
  const out = await d.run();
  assert.deepEqual([out.submitted, d.sent().length, d.ex.submitOrder === submit], [0, 1, true]);
  d.ex.getSnapshots = quotes;
  await d.runAt(MON, '13:10');
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop']);
});

// ---------------------------------------------------------------- network drops

test('a drop at any read or write of a run: the next one goes on, nothing twice', async (t) => {
  const names = API.filter(n => !['patchAccountConfigurations', 'getMostActives', 'getMovers', 'getIntradayBars', 'getNews', 'getOrder'].includes(n));
  for(const name of names) {
    for(const kind of ['refused', 'lost']) {
      const d = start(t);
      /* eslint-disable no-await-in-loop */
      await d.runAt(MON, '09:40');
      await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'MSFT'), buyOf(d.ex, 'XOM', {horizon: 'two_day'})]);
      // A resting stop to be priced again, a target to be sold, and an entry to buy.
      d.ex.frozen.add('NVDA');
      d.ex.state.prices.NVDA = 174;
      await d.runAt(MON, '10:55');
      d.ex.state.prices.NVDA = 165;
      d.ex.state.prices.MSFT = 425;
      d.at(MON, '11:01');
      d.answer = [buyOf(d.ex, 'JPM')];
      const hold2 = d.deps.spawn;
      let n = 0;
      d.ex.fault = (called) => {
        if(called === name) {
          n += 1;
          if(n <= 2) {
            if(kind === 'lost' && name === 'submitOrder') {
              return 'lost';
            }
            throw kind === 'lost' ? new TypeError('fetch failed') : new BrokerError('down', 503, null);
          }
        }
        return undefined;
      };
      await d.run();
      assertSound(d.ex);
      d.ex.fault = () => {};
      d.ex.frozen.clear();
      d.at(MON, '11:06');
      await d.session();
      await d.runAt(MON, '11:10');
      await d.runAt(MON, '11:15');
      await d.runAt(MON, '11:20');
      assertSound(d.ex);
      const now = owned(d.ex, 'day');
      const label = `${name} ${kind}`;
      assert.deepEqual([now.get('NVDA'), now.get('MSFT')], [0n, 0n], label);
      assert.ok(now.get('XOM') > 0n && now.get('JPM') > 0n, label);
      assert.equal(d.sent().filter(x => x[0] === 'JPM').length, 1, label);
      assert.equal(d.sent().filter(x => x[0] === 'MSFT' && x[1] === 'sell').length <= 2, true, label);
      await d.runAt(MON, '15:30');
      await d.runAt(MON, '15:35');
      assert.equal(owned(d.ex, 'day').get('JPM'), 0n, label);
      assert.equal(d.deps.spawn, hold2);
      /* eslint-enable no-await-in-loop */
      t.mock.timers.reset();
    }
  }
});

test('a sell or a buy whose answer was lost is never sent again', async (t) => {
  const d = start(t);
  await d.runAt(MON, '09:40');
  d.ex.frozen.add('NVDA');
  d.ex.fault = name => (name === 'submitOrder' ? 'lost' : undefined);
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  d.ex.fault = () => {};
  await d.runAt(MON, '09:50');
  await d.runAt(MON, '09:55');
  assert.equal(d.sent().length, 1);
  d.ex.frozen.clear();
  d.ex.step();
  d.ex.state.prices.NVDA = 170;
  d.ex.frozen.add('NVDA');
  d.ex.fault = name => (name === 'submitOrder' ? 'lost' : undefined);
  await d.runAt(MON, '10:05');
  d.ex.fault = () => {};
  assert.equal(d.sent().length, 2);
  await d.runAt(MON, '10:08');
  assert.equal(d.sent().length, 2, 'it rests at its price');
  d.ex.frozen.clear();
  d.ex.step();
  await d.runAt(MON, '10:15');
  assert.equal(owned(d.ex, 'day').get('NVDA'), 0n);
  assert.ok(d.notes.some(n => /answer was lost/.test(n.message)));
});

// ---------------------------------------------------------------- both agents

/**
 * @description Swing on the same exchange.
 * @param {Exchange} ex Exchange.
 * @param {Object} o {dayDir, entries}.
 * @returns {Object} {dirs, notes, run, sent}
 */
function swingOn(ex, {dayDir = null, entries}) {
  const dirs = {stateDir: migratedState(ex, 'swing'), logDir: tmp()};
  const notes = [];
  writePlan(dirs, entries);
  const deps = {
    broker: ex,
    engine: new StubDecisionEngine(),
    anthropicKey: null,
    dataSourceConfig: {secUserAgent: null, fredApiKey: null},
    limits: {limits: makeLimits(), sha256: 'x'},
    sources: {domains: ['sec.gov'], sha256: 'y'},
    config: {llm: {}, web: {}, notify: {paths: []}},
    notify: (message, opts) => {
      notes.push({message, ...opts});
    },
    killSwitchPath: path.join(tmp(), 'KILL_SWITCH'),
    accountLock: {waitMs: 0},
    otherStateDir: dayDir,
  };
  return {
    dirs,
    notes,
    run: () => runMonitor({dirs, deps}),
    sent: () => ex.submitted.filter(o => o.clientOrderId.startsWith('swg-')).map(o => [o.symbol, o.side, o.kind, o.qty, o.limitPrice]),
  };
}

/**
 * @description Swing buying MSFT and NVDA two days ago.
 * @param {Exchange} ex Exchange.
 */
function swingHolds(ex) {
  const at = new Date(Date.now() - (3 * 86400e3));
  ex.trade({tag: 'swg-a-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400, at});
  ex.trade({tag: 'swg-a-entry-1', symbol: 'NVDA', side: 'buy', qty: 2, price: 180, at});
}

test('conflicts, both ways: the other\'s buy is cancelled for a sell, stays planned, and is sent again; nothing else is touched', async (t) => {
  const d = start(t);
  swingHolds(d.ex);
  const swing = swingOn(d.ex, {dayDir: d.dirs.stateDir, entries: [hold('MSFT', 350, 500), hold('NVDA', 100, 500), buy('XOM', 100.4, 200)]});
  d.deps.otherStateDir = swing.dirs.stateDir;
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'XOM'), buyOf(d.ex, 'NVDA')]);
  // 1. Swing's buy of XOM rests when the day agent's stop of it is due.
  d.ex.frozen.add('XOM');
  await swing.run();
  assert.deepEqual(swing.sent().map(x => x[0]), ['XOM']);
  const [swings] = d.ex.open;
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '09:55');
  assert.deepEqual([swings.status, d.sent().slice(2)], ['canceled', [['XOM', 'sell', 'stop']]]);
  assert.deepEqual(d.ex.cancelled.map(c => [c.symbol, c.reason]), [['XOM', 'wash_conflict']]);
  d.at(MON, '09:57');
  await swing.run();
  assert.equal(swing.sent().length, 1, 'not while the day agent sells it');
  d.ex.frozen.clear();
  d.ex.step();
  d.at(MON, '10:10');
  await swing.run();
  assert.deepEqual(swing.sent().map(x => [x[0], x[1]]), [['XOM', 'buy'], ['XOM', 'buy']]);
  d.ex.step();
  // 2. The day agent's buy of MSFT rests when swing's stop of it is due.
  d.ex.frozen.add('MSFT');
  await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'MSFT', {stop: 0.94})]);
  const days = d.open().find(o => o.symbol === 'MSFT');
  assert.equal(days.status, 'new');
  d.ex.state.prices.MSFT = 345;
  d.at(MON, '11:10');
  await swing.run();
  assert.deepEqual([days.status, swing.sent().pop().slice(0, 3)], ['canceled', ['MSFT', 'sell', 'stop']]);
  const after = await d.runAt(MON, '11:12');
  assert.equal(after.submitted, 0, 'not while swing sells it; and its price is under its own stop');
  d.ex.frozen.clear();
  d.ex.step();
  d.ex.state.prices.MSFT = 400;
  await d.runAt(MON, '11:20');
  assert.equal(d.sent().filter(x => x[0] === 'MSFT').length, 2, 'the entry was still planned');
  // Both hold NVDA: each sells its own only.
  const dayNvda = owned(d.ex, 'day').get('NVDA');
  await d.runAt(MON, '15:30');
  d.ex.step();
  assert.deepEqual([owned(d.ex, 'day').get('NVDA'), owned(d.ex, 'swing').get('NVDA')], [0n, 2000000000n]);
  const sold = d.ex.submitted.find(o => o.symbol === 'NVDA' && o.side === 'sell');
  assert.equal(formatQty(parseQty(String(sold.qty))), formatQty(dayNvda));
  assertSound(d.ex);
});

test('an owner\'s own trade of a symbol both hold: disputed only while it does not add up, and the rest goes on', async (t) => {
  const d = start(t);
  swingHolds(d.ex);
  const swing = swingOn(d.ex, {dayDir: d.dirs.stateDir, entries: [hold('MSFT', 350, 500), hold('NVDA', 100, 500)]});
  d.deps.otherStateDir = swing.dirs.stateDir;
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA'), buyOf(d.ex, 'XOM')]);
  // The owner sells shares of swing's by hand.
  d.ex.trade({tag: 'by-hand', symbol: 'NVDA', side: 'sell', qty: 1, price: 180});
  Object.assign(d.ex.state.prices, {NVDA: 170, XOM: 90});
  await d.runAt(MON, '10:05');
  assert.deepEqual(d.sent().slice(2), [['XOM', 'sell', 'stop']], 'NVDA is frozen for both');
  await swing.run();
  assert.deepEqual(swing.sent(), []);
  assert.ok(d.notes.some(n => /NVDA is SHORT/.test(n.message) && n.title === 'Day trader alert'));
  // The owner buys it back.
  d.ex.trade({tag: 'by-hand-2', symbol: 'NVDA', side: 'buy', qty: 1, price: 170});
  await d.runAt(MON, '10:15');
  assert.deepEqual(d.sent().slice(3), [['NVDA', 'sell', 'stop']]);
  assertSound(d.ex);
});

/**
 * @description Text without what differs between any two runs.
 * @param {string} text Text.
 * @returns {string} text
 */
const normal = text => text.replace(/\b(mn|ci)\d{14}[0-9a-f]{4}/g, '$1RUN').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME')
  .replace(/"waitedMs":\d+/g, '"waitedMs":0').replace(/"sha256":"[0-9a-f]{64}"/g, '"sha256":"X"');
const ACCOUNT_EVENTS = new Set(['attribution', 'order_cancelled', 'account_guard_warning']);

test('swing is the same with and without the day agent trading beside it: orders, books, alerts and journal', async (t) => {
  const days = async (withDay) => {
    const d = start(t);
    swingHolds(d.ex);
    const entries = [hold('MSFT', 350, 480), hold('NVDA', 150, 500), buy('QQQ', 502, 300)];
    const swing = swingOn(d.ex, {dayDir: withDay ? d.dirs.stateDir : null, entries});
    d.deps.otherStateDir = swing.dirs.stateDir;
    /* eslint-disable no-await-in-loop */
    for(const [day, msft] of [[MON, 400], [TUE, 410], [WED, 345]]) {
      for(const time of ['09:40', '10:10', '10:40', '11:10', '12:40', '15:30', '15:40']) {
        d.at(day, time);
        if(withDay && time === '09:40') {
          await d.run();
        }
        if(withDay && time === '10:10') {
          d.at(day, '09:50');
          const actions = ['MSFT', 'NVDA', 'XOM', 'JPM'].map((s, i) => buyOf(d.ex, s, {horizon: i % 2 ? 'two_day' : 'same_day', usd: 60}));
          d.answer = actions;
          await d.session();
          d.at(day, '10:10');
        }
        if(withDay) {
          await d.run();
          d.ex.step();
        }
        if(time === '11:10') {
          Object.assign(d.ex.state.prices, {MSFT: msft, XOM: 95, JPM: 262});
        }
        await swing.run();
        d.ex.step();
      }
      d.endDay(day);
      fs.writeFileSync(
        path.join(swing.dirs.stateDir, 'sleeve-close.json'),
        JSON.stringify({date: day, equityUsd: JSON.parse(fs.readFileSync(path.join(swing.dirs.stateDir, 'cost-basis.json'), 'utf8')).sleeve.startingCapitalUsd}),
      );
      Object.assign(d.ex.state.prices, {XOM: 100, JPM: 250});
    }
    /* eslint-enable no-await-in-loop */
    const journal = fs.readdirSync(swing.dirs.logDir).sort().flatMap(f => readJournal(path.basename(f, '.jsonl'), swing.dirs.logDir))
      .filter(r => !ACCOUNT_EVENTS.has(r.event))
      .map((r) => {
        const copy = {...r};
        ['ts', 'equity', 'cash', 'lastEquity', 'settledCashUsd'].forEach(k => delete copy[k]);
        return normal(JSON.stringify(copy));
      });
    const files = {};
    for(const name of fs.readdirSync(swing.dirs.stateDir).filter(f => f !== 'order-agent.json').sort()) {
      files[name] = normal(fs.readFileSync(path.join(swing.dirs.stateDir, name), 'utf8'));
    }
    const result = {sent: swing.sent(), notes: swing.notes, files, journal};
    const bought = d.sent().length;
    assertSound(d.ex);
    t.mock.timers.reset();
    return {result, bought};
  };
  const alone = await days(false);
  const beside = await days(true);
  assert.ok(beside.bought > 15 && alone.bought === 0, `${beside.bought}`);
  assert.ok(alone.result.sent.length >= 2);
  assert.deepEqual(beside.result, alone.result);
});

// ---------------------------------------------------------------- anything at all

/**
 * @description A repeatable source of numbers.
 * @param {number} seed Seed.
 * @returns {Function} () => number in [0, 1)
 */
function random(seed) {
  let x = (seed * 2654435761) % 4294967296;
  return () => {
    x = ((x * 1664525) + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

test('at random: over a week of both agents with drops, lost answers, sleep, halts and partial fills', async (t) => {
  // More seeds by hand: DAY_E2E_SEEDS=20.
  const seeds = Number(process.env.DAY_E2E_SEEDS) || 1;
  for(let seed = 1; seed <= seeds; seed += 1) {
    const rnd = random(seed);
    const d = start(t, {day: '2026-11-18'});
    swingHolds(d.ex);
    const swing = swingOn(d.ex, {dayDir: d.dirs.stateDir, entries: [hold('MSFT', 300, 600), hold('NVDA', 100, 400), buy('QQQ', 520, 300)]});
    d.deps.otherStateDir = swing.dirs.stateDir;
    const symbols = ['NVDA', 'MSFT', 'XOM', 'JPM', 'AAPL', 'COST', 'SPY'];
    const pick = list => list[Math.floor(rnd() * list.length)];
    const days = tradingDays(d.ex.calendarRows).filter(x => x >= '2026-11-18' && x <= '2026-11-30');
    /* eslint-disable no-await-in-loop */
    for(const day of days) {
      let isLate = false;
      for(const time of runTimes(d.ex, day)) {
        d.at(day, time);
        isLate = closeOf(day, d.ex.calendarRows).getTime() - Date.now() <= 30 * MINUTE;
        for(const s of symbols) {
          d.ex.state.prices[s] = Number((d.ex.state.prices[s] * (1 + ((rnd() - 0.5) * 0.012))).toFixed(2));
        }
        // The last half hour is kind: whatever is due must be gone by the close.
        d.ex.fillFraction = isLate ? 1 : pick([1, 1, 0.4]);
        d.ex.halted.clear();
        if(!isLate && rnd() < 0.05) {
          d.ex.halted.set(pick(symbols), new Date(Date.now() - (30 * MINUTE)).toISOString());
        }
        const down = !isLate && rnd() < 0.1 ? pick(API) : null;
        const isLost = rnd() < 0.5;
        d.ex.fault = (name) => {
          if(name !== down) {
            return undefined;
          }
          if(name === 'submitOrder' && isLost) {
            return 'lost';
          }
          throw new BrokerError('down', 503, null);
        };
        const isAsleep = !isLate && rnd() < 0.3;
        if(!isAsleep) {
          await d.run();
          if(rnd() < 0.2) {
            d.answer = Array.from({length: 3}, () => pick(symbols)).filter((s, i, all) => all.indexOf(s) === i)
              .map(s => buyOf(d.ex, s, {horizon: pick(['same_day', 'two_day']), usd: 25 + Math.floor(rnd() * 70)}));
            await d.session();
          }
          if(rnd() < 0.15) {
            await swing.run();
          }
        }
        d.ex.fault = () => {};
        d.ex.step();
        assertSound(d.ex);
        owned(d.ex, 'swing').forEach((units, s) => assert.ok(units >= 0n, s));
      }
      d.endDay(day);
      await d.run(); // after the close: the books are up to date, nothing is ordered
      assertNothingOutlived(d, day);
      assert.deepEqual(d.open(), [], 'nothing is left open over night');
    }
    /* eslint-enable no-await-in-loop */
    const bought = d.sent().filter(x => x[1] === 'buy').length;
    assert.ok(bought >= 10, `seed ${seed}: ${bought} buys`);
    const ledger = readLedger(d.dirs.stateDir);
    const book = new Map();
    ledger.forEach(l => book.set(l.symbol, (book.get(l.symbol) || 0n) + (l.side === 'buy' ? parseQty(l.qty) : -parseQty(l.qty))));
    owned(d.ex, 'day').forEach((units, s) => assert.equal(book.get(s), units, `seed ${seed}: the ledger's ${s}`));
    t.mock.timers.reset();
  }
});

// ---------------------------------------------------------------- requests

test('requests: with 25 holdings and nothing to do, with 10 exits, and beside swing for 5 minutes', async (t) => {
  const prices = Object.fromEntries(Array.from({length: 26}, (_, i) => [`ZZ${String.fromCharCode(65 + i)}`, 20 + i]));
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '09:30')});
  const ex = new DayMarket({prices: {...prices, MSFT: 400, NVDA: 180, SPY: 600}});
  swingHolds(ex);
  const d = dayOn(ex, {t});
  const swing = swingOn(ex, {dayDir: d.dirs.stateDir, entries: [hold('MSFT', 350, 500), hold('NVDA', 100, 500)]});
  d.deps.otherStateDir = swing.dirs.stateDir;
  const symbols = Object.keys(prices).slice(0, 25);
  await d.runAt(MON, '09:40');
  for(const [time, from] of [['09:46', 0], ['11:01', 10], ['12:16', 20]]) {
    // eslint-disable-next-line no-await-in-loop
    await d.sessionAt(MON, time, symbols.slice(from, from + 10).map(s => buyOf(ex, s, {horizon: 'two_day', usd: 25, confidence: 0.6})));
  }
  await d.runAt(MON, '12:25');
  assert.equal([...owned(ex, 'day').values()].filter(u => u > 0n).length, 25);
  ex.takeCount();
  await d.runAt(MON, '12:30');
  const idle = ex.takeCount();
  symbols.slice(0, 10).forEach((s) => {
    ex.state.prices[s] = Number((ex.state.prices[s] * 0.95).toFixed(2));
    ex.frozen.add(s);
  });
  await d.runAt(MON, '12:35');
  const exits = ex.takeCount();
  symbols.slice(0, 10).forEach((s) => {
    ex.state.prices[s] = Number((ex.state.prices[s] * 0.95).toFixed(2));
  });
  await d.runAt(MON, '12:40');
  const repriced = ex.takeCount();
  // Five minutes with all of it: the runner, swing's monitor, and a planning session with its read and its pass.
  ex.frozen.clear();
  ex.step();
  d.answer = [];
  d.at(MON, '13:31');
  await d.run();
  const runner = ex.takeCount();
  await swing.run();
  const monitor = ex.takeCount();
  await d.session();
  const planning = ex.takeCount();
  const perMinute = (runner + monitor + planning) / 5;
  t.diagnostic(JSON.stringify({idle, exits, repriced, runner, monitor, planning, perMinute}));
  assert.ok(idle <= 45, `idle ${idle}`);
  assert.ok(exits <= 60, `exits ${exits}`);
  assert.ok(repriced <= 120, `repriced ${repriced}`);
  assert.ok(perMinute < 120, `${perMinute} a minute`);
});
