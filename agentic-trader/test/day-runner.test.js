/*
 * The day runner: one trading pass at a time, on a market with a clock the test moves. No network, Keychain, phone or child
 * process (day-planning.test.js has those).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {BrokerError} = require('../src/broker');
const {acquireLock} = require('../src/lock');
const {readLedger} = require('../src/lots');
const {readLosses} = require('../src/loss-alerts');
const {getAgent} = require('../src/agents');
const {noteEvents} = require('../src/day-events');
const {writeSleeveClose} = require('../src/sleeve-close');
const {tmp} = require('./exchange');
const {DayMarket, buyOf, dayOn, et} = require('./day-market');

const MON = '2026-11-23';
const TUE = '2026-11-24';

/**
 * @description A market on a Monday morning, and the day agent on it.
 * @param {Object} t Test context.
 * @param {Object} [o] {market, time, ...dependency overrides}.
 * @returns {Promise<Object>} see dayOn
 */
async function monday(t, {market = {}, time = '09:30', ...over} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, time)});
  const ex = new DayMarket(market);
  return dayOn(ex, {t, ...over});
}

/**
 * @description The day agent holding symbols it bought in Monday's 9:45 session.
 * @param {Object} t Test context.
 * @param {Object} [o] {buys (symbol -> buyOf options), ...see monday}.
 * @returns {Promise<Object>} see dayOn
 */
async function holding(t, {buys = {NVDA: {}}, ...rest} = {}) {
  const d = await monday(t, rest);
  await d.runAt(MON, '09:40');
  const actions = Object.entries(buys).map(([symbol, o]) => buyOf(d.ex, symbol, o));
  const res = await d.sessionAt(MON, '09:46', actions);
  assert.deepEqual([res.planned.status, res.planned.accepted], ['saved', actions.length], JSON.stringify(d.events('plan_rejected')));
  await d.runAt(MON, '09:50');
  assert.deepEqual(d.sent().map(x => x[0]).sort(), Object.keys(buys).sort(), JSON.stringify(d.events('gate_rejected')));
  assert.deepEqual(d.open(), []);
  return d;
}
const messages = d => d.notes.map(n => n.message);
const snapshotDir = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

// ---------------------------------------------------------------- buying and selling

test('a planned entry is bought by the pass after the session, recorded with its exit, and never bought again', async (t) => {
  const d = await holding(t, {buys: {NVDA: {horizon: 'two_day'}}});
  assert.deepEqual(d.sent(), [['NVDA', 'buy', 'entry']]);
  const [order] = d.ex.submitted;
  assert.match(order.clientOrderId, /^day-dp\d{14}[0-9a-f]{4}-entry-0$/, 'by the planning process itself');
  const [line] = readLedger(d.dirs.stateDir);
  assert.deepEqual([line.symbol, line.side, line.planEntryId, line.agent], ['NVDA', 'buy', 'dy20261123-0945-1', 'day']);
  assert.equal(d.state('order-plan.json')[order.clientOrderId].horizon, 'two_day');
  assert.equal(d.plan().entries[0].status, 'filled');
  await d.runAt(MON, '09:55');
  assert.equal(d.ex.submitted.length, 1);
  assert.deepEqual(d.notes, [], 'a buy is silent');
});

test('an entry that filled anything is filled, also when it is sold again in the same session', async (t) => {
  const d = await monday(t);
  await d.runAt(MON, '09:40');
  d.ex.fillFraction = 0.3;
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  const [order] = d.ex.state.orders;
  assert.equal(order.status, 'partially_filled');
  d.ex.fillFraction = 1;
  d.ex.frozen.add('NVDA');
  d.ex.state.prices.NVDA = 170; // under its stop of 174.60
  const out = await d.runAt(MON, '09:50');
  assert.equal(d.plan().entries[0].status, 'filled');
  assert.equal(out.halted, undefined);
  assert.equal(order.status, 'canceled', 'its own buy is in the way of the stop');
  assert.deepEqual(d.sent(), [['NVDA', 'buy', 'entry'], ['NVDA', 'sell', 'stop']]);
  d.ex.frozen.clear();
  d.ex.step();
  d.ex.state.prices.NVDA = 180;
  await d.runAt(MON, '09:55');
  await d.runAt(MON, '10:30');
  assert.equal(d.ex.submitted.length, 2, 'not bought again');
});

test('stop, target and deadline: sold 1% under the price, with the reason in the ledger', async (t) => {
  const d = await holding(t, {buys: {NVDA: {}, MSFT: {}, XOM: {}}});
  Object.assign(d.ex.state.prices, {NVDA: 174, MSFT: 421});
  await d.runAt(MON, '10:05');
  const sells = () => d.ex.submitted.filter(o => o.side === 'sell');
  assert.deepEqual(sells().map(o => [o.symbol, o.kind, o.limitPrice]), [['NVDA', 'stop', 172.26], ['MSFT', 'target', 416.79]]);
  await d.runAt(MON, '15:25');
  assert.equal(sells().length, 2);
  await d.runAt(MON, '15:30');
  assert.deepEqual(sells().slice(2).map(o => [o.symbol, o.kind, o.limitPrice]), [['XOM', 'exit', 99]]);
  await d.runAt(MON, '15:35');
  const reasons = readLedger(d.dirs.stateDir).filter(l => l.side === 'sell').map(l => [l.symbol, l.exitReason]);
  assert.deepEqual(reasons.sort(), [['MSFT', 'target'], ['NVDA', 'stop'], ['XOM', 'deadline']]);
  assert.deepEqual(d.ex.net('NVDA') + d.ex.net('MSFT') + d.ex.net('XOM'), 0n);
});

test('a bad print: the second look refuses the stop, once on the phone', async (t) => {
  const d = await holding(t);
  const snapshots = d.ex.getSnapshots;
  d.ex.getSnapshots = async (symbols, o) => {
    d.ex.state.prices.NVDA = o && o.quick ? 180 : 170;
    return snapshots(symbols);
  };
  await d.run();
  d.at(MON, '09:55');
  await d.run();
  assert.equal(d.sent().length, 1);
  assert.deepEqual(messages(d), ['Day trader: Couldn\'t sell NVDA: price is back above its stop (174.6): 170, then 180']);
  assert.equal(d.notes[0].title, 'Day trader alert');
});

test('a plan\'s exit is sold as plan_exit; a hold tightens the record for good', async (t) => {
  const d = await holding(t, {buys: {NVDA: {horizon: 'two_day'}, MSFT: {horizon: 'two_day'}}});
  const hold = {...buyOf(d.ex, 'MSFT'), action: 'hold', target_usd: null, entry: null, sources: [], horizon: 'two_day'};
  hold.exit_plan = {stop_price: 396, target_price: 415, review_by: MON};
  const exit = {...hold, symbol: 'NVDA', action: 'exit', exit_plan: null, horizon: null};
  const res = await d.sessionAt(MON, '11:01', [hold, exit]);
  assert.deepEqual([res.planned.accepted, d.sent().slice(2)], [2, [['NVDA', 'sell', 'exit']]]);
  const records = Object.values(d.state('order-plan.json'));
  assert.deepEqual(records.find(r => r.planEntryId === 'dy20261123-0945-2').stop, 396);
  assert.equal(d.state('day-run.json').tightened[0].stop, 396);
  d.ex.state.prices.MSFT = 395;
  await d.runAt(MON, '11:05');
  assert.deepEqual(d.sent().slice(3), [['MSFT', 'sell', 'stop']]);
});

test('entries of an earlier session are cancelled when the next one starts', async (t) => {
  const d = await monday(t);
  await d.runAt(MON, '09:40');
  await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
  const [order] = d.ex.state.orders;
  assert.equal(order.status, 'filled');
  await d.sessionAt(MON, '11:01', []);
  d.ex.frozen.add('MSFT');
  await d.sessionAt(MON, '12:16', [buyOf(d.ex, 'MSFT')]);
  assert.equal(d.open().length, 1);
  await d.runAt(MON, '12:20');
  assert.equal(d.open().length, 1);
  const out = await d.runAt(MON, '13:31');
  assert.deepEqual([out.cancelled, d.open(), d.ex.cancelled.map(c => c.reason)], [1, [], ['entry_expired']]);
});

// ---------------------------------------------------------------- pricing an exit again

/**
 * @description A holding whose stop is resting too high, 5 minutes later.
 * @param {Object} t Test context.
 * @param {Object} [o] See holding.
 * @returns {Promise<Object>} see dayOn
 */
async function resting(t, o) {
  const d = await holding(t, o);
  d.ex.state.prices.NVDA = 174;
  d.at(MON, '10:05');
  await d.run();
  d.ex.state.prices.NVDA = 165; // before anything fills
  assert.deepEqual(d.open().map(x => [x.symbol, x.limit_price]), [['NVDA', '172.26']]);
  return d;
}

test('a resting exit is cancelled and sent again at the new price, in one run, the cancel on record first', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  let pendingAtCancel = null;
  d.ex.onCancel = () => {
    pendingAtCancel = d.state('day-run.json').pendingExits;
  };
  d.ex.takeCount();
  const out = await d.run();
  assert.equal(d.ex.counts.getAsset, 1, 'read twice, asked once');
  assert.deepEqual([out.cancelled, out.submitted], [1, 1]);
  assert.deepEqual(pendingAtCancel.map(x => [x.symbol, x.kind]), [['NVDA', 'stop']]);
  assert.deepEqual(d.open().map(x => [x.limit_price, /^day-dr\d{14}[0-9a-f]{4}r1-stop-0$/.test(x.client_order_id)]), [['163.35', true]]);
  d.ex.step();
  await d.runAt(MON, '10:15');
  assert.equal(d.ex.net('NVDA'), 0n);
  assert.deepEqual(readLedger(d.dirs.stateDir).filter(l => l.side === 'sell').map(l => l.exitReason), ['stop']);
  assert.deepEqual(d.state('day-run.json').pendingExits, []);
  assert.deepEqual(messages(d).filter(m => /replaced/.test(m)), []);
});

test('the new sell is refused at first: tried every 2 seconds, one alert about the first refusal and none about the rest', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  let refusals = 0;
  d.ex.fault = (name, [a]) => {
    if(name === 'submitOrder' && a.side === 'sell' && refusals < 4) {
      refusals += 1;
      throw new BrokerError('not now', 403, null);
    }
  };
  await d.run();
  assert.equal(refusals, 4);
  assert.deepEqual(d.open().map(x => x.limit_price), ['163.35']);
  assert.deepEqual(messages(d).slice(-1), ['Day trader: stop sell of NVDA failed: not now']);
  assert.equal(d.notes.filter(n => /NVDA failed/.test(n.message)).length, 1);
});

test('no new sell in time: journaled, alerted durably once a day, and the next run sends it whatever the price', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  let isDown = false;
  d.ex.onCancel = () => {
    isDown = true;
  };
  d.ex.fault = (name) => {
    if(isDown && name === 'getFillActivitiesSince') {
      throw new BrokerError('down', 503, null);
    }
  };
  const before = Date.now();
  await d.run();
  assert.ok(Date.now() - before >= 108e3 && Date.now() - before < 115e3, 'until the watchdog would be near');
  assert.deepEqual(d.events('exit_not_replaced').map(e => e.symbol), ['NVDA']);
  const alert = d.notes.filter(n => /exit could not be replaced: NVDA/.test(n.message));
  assert.deepEqual(alert.map(n => [n.title, n.priority]), [['Day trader alert', 'high']]);
  assert.deepEqual(d.open(), []);
  // The price is back above the stop by then: the exit goes on all the same.
  isDown = false;
  d.ex.state.prices.NVDA = 176;
  await d.runAt(MON, '10:15');
  assert.equal(d.ex.net('NVDA'), 0n);
});

test('a new sell that is refused for 2 minutes stays within the request budget', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  d.ex.takeCount();
  d.ex.fault = (name) => {
    if(name === 'submitOrder') {
      throw new BrokerError('not now', 403, null);
    }
  };
  await d.run();
  const n = d.ex.takeCount();
  assert.ok(n / 5 < 90, `${n} requests in a run`);
  assert.equal(d.events('exit_not_replaced').length, 1);
  assert.equal(d.notes.length, 2, messages(d).join());
});

test('a cancel whose outcome is unknown is waited for, and nothing is sent beside it', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  const [order] = d.open();
  let polls = 0;
  d.ex.onCancel = () => {
    order.status = 'pending_cancel';
    return 'unknown';
  };
  const list = d.ex.getOpenOrders;
  d.ex.getOpenOrders = async () => {
    polls += 1;
    if(polls > 8) {
      order.status = 'canceled';
    }
    return list();
  };
  await d.run();
  assert.deepEqual(d.open().map(x => x.limit_price), ['163.35']);
  assert.equal(d.events('exit_not_replaced').length, 0);
});

test('a cancel that did nothing leaves the old exit resting; one that filled first needs no new one', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  d.ex.onCancel = (c, o) => ({...o});
  await d.run();
  assert.deepEqual(d.open().map(x => x.limit_price), ['172.26']);
  assert.equal(d.events('exit_not_replaced').length, 0);
  d.at(MON, '10:15');
  d.ex.onCancel = (c, o) => {
    d.ex.fill(o, {price: 172.26});
    return {...o};
  };
  await d.run();
  assert.deepEqual([d.open(), d.ex.net('NVDA')], [[], 0n]);
  assert.equal(d.events('exit_not_replaced').length, 0);
});

test('no false alarm: an exit that filled as it was cancelled, its fill not published yet, or whose rest is dust', async (t) => {
  const lagging = await resting(t);
  lagging.at(MON, '10:10');
  const [order] = lagging.open();
  lagging.ex.onCancel = () => {
    lagging.ex.fill(order, {price: 172.26, hidden: true});
    return 'unknown';
  };
  await lagging.run();
  assert.equal(lagging.events('exit_not_replaced').length, 0);
  assert.equal(lagging.ex.submitted.length, 2);
  t.mock.timers.reset();
  const dust = await resting(t);
  dust.at(MON, '10:10');
  const [sell] = dust.open();
  dust.ex.onCancel = () => {
    dust.ex.fill(sell, {price: 172.26, qty: (Number(sell.qty) - 0.005).toFixed(9)});
    sell.status = 'canceled';
    return {...sell};
  };
  await dust.run();
  assert.deepEqual([dust.events('exit_not_replaced').length, dust.open()], [0, []]);
  assert.ok(messages(dust).some(m => /what is left of NVDA \(0\.005 shares\)/.test(m)));
});

test('nothing is cancelled for a new price when the pending exit cannot be kept, or the run is late', async (t) => {
  const d = await resting(t);
  d.at(MON, '10:10');
  const {renameSync} = fs;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if(String(to).endsWith('day-run.json')) {
      throw new Error('disk full');
    }
    return renameSync.call(fs, from, to);
  });
  await d.run();
  rename.mock.restore();
  assert.deepEqual([d.ex.cancelled, d.open().length], [[], 1]);
  assert.match(d.events('reprice_skipped')[0].reason, /could not be written/);
  d.at(MON, '10:15');
  const quotes = d.ex.getSnapshots;
  d.ex.getSnapshots = async (...a) => {
    t.mock.timers.setTime(Date.now() + 46e3);
    return quotes(...a);
  };
  await d.run();
  assert.deepEqual([d.ex.cancelled, d.open().length], [[], 1]);
  assert.match(d.events('reprice_skipped')[1].reason, /too little time/);
});

test('another holding\'s resting exit is not touched by the second call', async (t) => {
  const d = await holding(t, {buys: {NVDA: {}, MSFT: {}}});
  Object.assign(d.ex.state.prices, {NVDA: 174, MSFT: 387});
  ['NVDA', 'MSFT'].forEach(x => d.ex.frozen.add(x));
  d.at(MON, '10:05');
  await d.run();
  d.ex.state.prices.NVDA = 165; // MSFT's rests where it would go now
  d.at(MON, '10:10');
  d.ex.onCancel = () => {
    d.ex.state.prices.MSFT = 370; // only now too high
  };
  await d.run();
  assert.deepEqual(d.ex.cancelled.map(c => c.symbol), ['NVDA']);
  assert.deepEqual(d.open().map(x => x.symbol).sort(), ['MSFT', 'NVDA']);
});

// ---------------------------------------------------------------- what stops it

test('kill switches: either of the day agent\'s stops everything before anything is read', async (t) => {
  for(const i of [0, 1]) {
    // eslint-disable-next-line no-await-in-loop
    const d = await holding(t);
    d.ex.state.prices.NVDA = 100;
    fs.writeFileSync(d.deps.killSwitchPath[i], '');
    d.ex.takeCount();
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await d.runAt(MON, '10:05')).halted, 'kill switch');
    assert.deepEqual([d.ex.takeCount(), d.sent().length, d.spawned], [0, 1, []]);
    t.mock.timers.reset();
  }
});

test('limits that may not be used, an account that cannot be read: nothing is ordered, said once a day', async (t) => {
  const bad = await monday(t, {limits: {limits: {mode: 'live'}, sha256: 'x'}});
  assert.equal((await bad.run()).halted, 'limits unreadable');
  assert.match(messages(bad)[0], /^Day trader: run stopped: risk limits failed to load/);
  await bad.run();
  assert.equal(bad.notes.length, 1);
  t.mock.timers.reset();
  for(const [method, halted] of [['getAccountConfigurations', 'account config check failed'], ['getPositions', 'snapshot failed'],
    ['getFillActivitiesSince', 'attribution sync failed'], ['getClock', 'snapshot failed']]) {
    // eslint-disable-next-line no-await-in-loop
    const d = await holding(t);
    d.ex.state.prices.NVDA = 100;
    d.ex.fault = (name) => {
      if(name === method) {
        throw new BrokerError('down', 503, null);
      }
    };
    // eslint-disable-next-line no-await-in-loop
    const out = await d.runAt(MON, '10:05');
    assert.deepEqual([out.halted, d.sent().length, d.spawned], [halted, 1, []], method);
    assert.equal(d.notes.length, 1, `${method}: ${messages(d)}`);
    d.ex.fault = () => {};
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, '10:10');
    assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop'], 'the next run goes on');
    t.mock.timers.reset();
  }
});

test('a plan that cannot be read: exits go on from the records, nothing is bought, said once a day', async (t) => {
  const d = await holding(t);
  fs.writeFileSync(path.join(d.dirs.stateDir, 'plan.json'), '{');
  await d.runAt(MON, '09:55');
  d.ex.state.prices.NVDA = 170;
  await d.runAt(MON, '10:00');
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop']);
  assert.deepEqual(messages(d).filter(m => /plan\.json/.test(m)).length, 1);
});

test('buys are left for the next run when this one is late', async (t) => {
  const d = await resting(t, {buys: {NVDA: {}}});
  const {submitOrder} = d.ex;
  d.ex.submitOrder = async (a) => {
    if(a.side === 'buy') {
      throw new Error('not yet');
    }
    return submitOrder(a);
  };
  d.ex.frozen.add('NVDA');
  await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'MSFT')]);
  d.ex.state.prices.NVDA = 150;
  d.ex.submitOrder = submitOrder;
  d.at(MON, '11:07');
  let isDown = false;
  d.ex.onCancel = () => {
    isDown = true;
  };
  const open = d.ex.getOpenOrders;
  d.ex.getOpenOrders = async () => {
    if(isDown) {
      t.mock.timers.setTime(Date.now() + 30e3);
      throw new BrokerError('down', 503, null);
    }
    return open();
  };
  await d.run();
  assert.deepEqual(d.events('buys_left_for_next_run').map(e => e.symbols), [['MSFT']]);
  assert.equal(d.ex.submitted.filter(o => o.symbol === 'MSFT').length, 0);
  Object.assign(d.ex, {getOpenOrders: open, onCancel: undefined});
  await d.runAt(MON, '11:12');
  assert.equal(d.ex.submitted.filter(o => o.symbol === 'MSFT').length, 1);
});

test('the calendar cannot be read: no buys, own open buys go, exits go on, one alert a day', async (t) => {
  const d = await holding(t);
  d.at(TUE, '09:35');
  d.ex.fault = (name) => {
    if(name === 'getCalendar') {
      throw new BrokerError('down', 503, null);
    }
  };
  await d.run();
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'exit'], 'overdue, assumed or not');
  assert.equal(d.events('day_calendar_unread').length, 1);
  await d.runAt(TUE, '09:40');
  assert.equal(messages(d).filter(m => /calendar could not be read/.test(m)).length, 1);
});

test('the calendar is read once a day, from 40 days back to past the next month, and kept', async (t) => {
  const d = await monday(t);
  await d.run();
  await d.runAt(MON, '09:35');
  assert.equal(d.ex.counts.getCalendar, 1);
  const {fetchedOn, rows} = d.state('day-calendar.json');
  assert.deepEqual([fetchedOn, rows[0].date, rows[rows.length - 1].date], [MON, '2026-10-14', '2027-01-05']);
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-calendar.json'), '{torn');
  await d.runAt(MON, '09:40');
  assert.equal(d.ex.counts.getCalendar, 2, 'unreadable: read again');
  await d.runAt(TUE, '09:40');
  assert.equal(d.ex.counts.getCalendar, 3);
});

test('drawdown and daily loss stop buys, not exits, and are said with the day agent\'s name', async (t) => {
  const d = await holding(t, {buys: {NVDA: {horizon: 'two_day'}}});
  fs.writeFileSync(path.join(d.dirs.stateDir, 'equity-hwm.json'), JSON.stringify({hwm: 1400}));
  writeSleeveClose(d.dirs.stateDir, {date: '2026-11-20', equityUsd: 1100});
  fs.writeFileSync(path.join(d.dirs.stateDir, 'sleeve-close.json'), JSON.stringify({date: '2026-11-20', equityUsd: 1100}));
  const basis = d.state('cost-basis.json');
  basis.sleeve.startDate = '2026-11-20';
  fs.writeFileSync(path.join(d.dirs.stateDir, 'cost-basis.json'), JSON.stringify(basis));
  await d.sessionAt(MON, '11:01', [buyOf(d.ex, 'MSFT')]);
  const said = messages(d).join('\n');
  assert.match(said, /^Day trader: Drawdown halt: equity \$/m);
  assert.match(said, /^Day trader: Daily loss halt: day P&L \$-\d+/m);
  assert.deepEqual([...new Set(d.notes.filter(n => n.thread === 'halt').map(n => n.title))], ['Day trader halt']);
  assert.equal(d.sent().length, 1, 'no buy');
  d.ex.state.prices.NVDA = 170;
  await d.runAt(MON, '11:05');
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop']);
  assert.equal(d.notes.filter(n => n.thread === 'halt').length, 2, 'once each');
});

test('a short dispute freezes the symbol, says so at once, and leaves the others alone', async (t) => {
  const d = await holding(t, {buys: {NVDA: {}, MSFT: {}}});
  d.ex.extra.NVDA = -0.1;
  Object.assign(d.ex.state.prices, {NVDA: 170, MSFT: 380});
  await d.runAt(MON, '10:05');
  assert.deepEqual(d.sent().slice(2), [['MSFT', 'sell', 'stop']]);
  assert.match(messages(d)[0], /^Day trader: NVDA is SHORT: Alpaca holds fewer shares than the agents own/);
  assert.ok(messages(d).some(m => /^Day trader: Couldn't sell NVDA: account check: symbol short/.test(m)));
});

// ---------------------------------------------------------------- alerts

test('losses are grouped: the first at once, the rest together after 30 minutes, none lost; wins are silent', async (t) => {
  const d = await holding(t, {buys: {NVDA: {}, MSFT: {}, XOM: {}, JPM: {}}});
  const losses = () => d.notes.filter(n => n.thread === 'loss').map(n => n.message);
  d.ex.state.prices.NVDA = 174;
  await d.runAt(MON, '10:05');
  await d.runAt(MON, '10:10');
  assert.equal(losses().length, 1);
  assert.match(losses()[0], /^Day trader: Loss: NVDA −\$\d\.\d\d$/);
  d.ex.state.prices.MSFT = 386;
  await d.runAt(MON, '10:15');
  d.ex.state.prices.XOM = 96;
  await d.runAt(MON, '10:20');
  d.ex.state.prices.JPM = 270;
  await d.runAt(MON, '10:25');
  assert.equal(losses().length, 1);
  await d.runAt(MON, '10:40');
  assert.equal(losses().length, 2);
  assert.match(losses()[1], /^Day trader: Losses: MSFT −\$\d\.\d\d, XOM −\$\d\.\d\d\. Together −\$\d\.\d\d$/);
  await d.runAt(MON, '11:40');
  assert.deepEqual([losses().length, readLosses(d.dirs.stateDir).pending], [2, []]);
  assert.equal(d.notes.length, 2, messages(d).join());
});

test('a loss is on disk before the books have it: a crash in between repeats it', async (t) => {
  const d = await holding(t);
  d.ex.state.prices.NVDA = 174;
  await d.runAt(MON, '10:05');
  const {renameSync} = fs;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if(String(to).endsWith('cost-basis.json')) {
      throw new Error('killed here');
    }
    return renameSync.call(fs, from, to);
  });
  d.at(MON, '10:10');
  await d.run();
  rename.mock.restore();
  assert.equal(d.notes.filter(n => n.thread === 'loss').length, 1);
  await d.runAt(MON, '10:15');
  assert.match(d.state('cost-basis.json').sleeve.realizedPnlUsd.toString(), /^-/);
});

test('failed exits are said at once, durably, once a day each; nothing is repeated by every run', async (t) => {
  const d = await holding(t);
  d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString());
  for(const time of ['15:30', '15:35', '15:40', '15:45', '15:50', '15:55']) {
    // eslint-disable-next-line no-await-in-loop
    await d.runAt(MON, time);
  }
  assert.deepEqual(messages(d), ['Day trader: NVDA is due to be sold but cannot be: no recent price. It is tried again every run.']);
  const ofNvda = type => d.events('day_event').filter(e => e.type === type && e.symbol === 'NVDA').length;
  assert.deepEqual([ofNvda('exit_blocked'), ofNvda('deadline_reached')], [1, 1], 'the journal, too');
  assert.equal(d.notes[0].priority, 'high');
});

test('an alert that could not be sent goes out with a later run', async (t) => {
  const sent = [];
  let isDown = true;
  const notify = (message, opts) => {
    if(!isDown) {
      sent.push({message, ...opts});
    }
    return isDown ? {sent: false, reason: 'down'} : {sent: true};
  };
  const d = await holding(t, {notify});
  d.ex.halted.set('NVDA', new Date(Date.now() - 1000).toISOString());
  await d.runAt(MON, '15:30');
  isDown = false;
  d.ex.halted.clear();
  await d.runAt(MON, '15:35');
  assert.match(sent[0].message, /^Day trader: NVDA is due to be sold/);
  assert.equal(sent[0].title, 'Day trader alert');
});

test('every once-a-day alert is durable, also one that shared code raises: it goes out when the phone is back', async (t) => {
  const sent = [];
  let isDown = true;
  const notify = (message) => {
    if(!isDown) {
      sent.push(message);
    }
    return isDown ? {sent: false, reason: 'down'} : {sent: true};
  };
  const d = await holding(t, {notify});
  d.ex.fault = (name) => {
    if(name === 'getPositions') {
      throw new BrokerError('down', 503, null);
    }
  };
  await d.runAt(MON, '10:05');
  isDown = false;
  d.ex.fault = () => {};
  await d.runAt(MON, '10:10');
  assert.match(sent[0], /^Day trader: run stopped: snapshot failed/);
  await d.runAt(MON, '10:15');
  assert.equal(sent.length, 1);
});

test('what is said of a holding is said once, however many days it lasts, and forgotten in the end', (t) => {
  t.mock.timers.enable({apis: ['Date'], now: et(MON, '10:00')});
  const dirs = {stateDir: tmp(), logDir: tmp()};
  const notes = [];
  const note = (day) => {
    const run = {...dirs, journal: {write: () => {}}, isDry: false, today: day, seenEvents: new Set()};
    const event = {type: 'dust', symbol: 'NVDA', detail: {qty: '0.001'}, alertKey: 'dust:NVDA:2026-11-23T15:00:00Z'};
    noteEvents({...run, notify: m => notes.push(m) && {sent: true}}, [event]);
  };
  [MON, TUE, '2026-11-25'].forEach(note);
  assert.equal(notes.length, 1);
  const file = path.join(dirs.stateDir, 'day-alerts.json');
  fs.writeFileSync(file, JSON.stringify({...JSON.parse(fs.readFileSync(file, 'utf8')), old: '2026-09-01T00:00:00Z'}));
  note('2026-11-27');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['dust:NVDA:2026-11-23T15:00:00Z']);
});

// ---------------------------------------------------------------- what is kept between runs

test('an entry is marked by its fills\' record, by symbol and time without one, and before its fills are published', async (t) => {
  const marked = d => d.plan().entries[0].status;
  const planned = async (change) => {
    const d = await monday(t);
    await d.runAt(MON, '09:40');
    d.ex.frozen.add('NVDA');
    await d.sessionAt(MON, '09:46', [buyOf(d.ex, 'NVDA')]);
    assert.equal(marked(d), 'active');
    const [order] = d.ex.state.orders;
    change(d, order);
    d.at(MON, '09:50');
    await d.run();
    const status = marked(d);
    t.mock.timers.reset();
    return status;
  };
  const back = new Date(et(MON, '09:40'));
  assert.equal(await planned((d, order) => d.ex.fill(order, {price: 180, at: back})), 'filled', 'a clock that differs');
  assert.equal(await planned((d, order) => {
    d.ex.fill(order, {price: 180, at: new Date(et(MON, '09:47'))});
    fs.writeFileSync(path.join(d.dirs.stateDir, 'order-plan.json'), '{}');
  }), 'filled', 'no record');
  assert.equal(await planned((d, order) => d.ex.fill(order, {price: 180, qty: '0.1', hidden: true})), 'filled', 'not published yet');
  assert.equal(await planned(() => {}), 'active');
});

test('day-run.json is written when it changes, and a part that is damaged is said', async (t) => {
  const d = await holding(t);
  const file = path.join(d.dirs.stateDir, 'day-run.json');
  const {ino} = fs.statSync(file);
  await d.runAt(MON, '09:55');
  assert.equal(fs.statSync(file).ino, ino);
  fs.writeFileSync(file, JSON.stringify({v: 1, pendingExits: [{symbol: 'X'}], tightened: []}));
  await d.runAt(MON, '10:00');
  assert.deepEqual(messages(d).map(m => /day-run\.json is damaged in part/.test(m)), [true]);
});


test('day-run.json that is damaged counts as nothing, is kept aside and said; stops and deadlines go on', async (t) => {
  const d = await holding(t);
  const file = path.join(d.dirs.stateDir, 'day-run.json');
  for(const text of ['{', '[]', '{"v":2}', '{"v":1,"pendingExits":{},"tightened":[]}']) {
    fs.writeFileSync(file, text);
    // eslint-disable-next-line no-await-in-loop
    await d.run();
    assert.equal(fs.readFileSync(`${file}.bad`, 'utf8'), text);
    assert.deepEqual(d.state('day-run.json'), {v: 1, pendingExits: [], tightened: []});
  }
  assert.equal(messages(d).filter(m => /day-run\.json is damaged/.test(m)).length, 1, 'once a day');
  // Usable items are kept when others are not.
  const [{time: firstFillTime}] = readLedger(d.dirs.stateDir);
  const good = {symbol: 'NVDA', firstFillTime, kind: 'stop'};
  fs.writeFileSync(file, JSON.stringify({v: 1, pendingExits: [good, {symbol: 'X'}, 5], tightened: [null]}));
  await d.runAt(MON, '10:05');
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop'], 'the exit that had been decided');
});

test('day-run.json that cannot be read now is not written over', async (t) => {
  const d = await holding(t);
  const file = path.join(d.dirs.stateDir, 'day-run.json');
  const before = JSON.stringify({v: 1, pendingExits: [], tightened: [{symbol: 'ZZZ', firstFillTime: 'x', clientOrderIds: []}]});
  fs.writeFileSync(file, before);
  const {readFileSync} = fs;
  const read = t.mock.method(fs, 'readFileSync', (f, ...rest) => {
    if(String(f).endsWith('day-run.json')) {
      throw Object.assign(new Error('too many open files'), {code: 'EMFILE'});
    }
    return readFileSync.call(fs, f, ...rest);
  });
  d.ex.state.prices.NVDA = 170;
  await d.runAt(MON, '10:05');
  read.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(d.sent()[1], ['NVDA', 'sell', 'stop']);
  assert.ok(messages(d).some(m => /day-run\.json could not be read/.test(m)));
});

// ---------------------------------------------------------------- one at a time, and dry

test('a second runner ends at once; the lock of a dead one is no obstacle', async (t) => {
  const d = await holding(t);
  const other = acquireLock(path.join(d.dirs.stateDir, 'day-run.lock'), {label: 'day runner'});
  d.ex.takeCount();
  assert.deepEqual(await d.run(), {skipped: 'busy'});
  assert.equal(d.ex.takeCount(), 0);
  assert.equal(d.events('day_run_skipped').length, 1);
  other.release();
  fs.writeFileSync(path.join(d.dirs.stateDir, 'day-run.lock'), JSON.stringify({pid: 99999999, startedAt: new Date().toISOString()}));
  assert.equal((await d.run()).halted, undefined);
  assert.equal(fs.existsSync(path.join(d.dirs.stateDir, 'day-run.lock')), false);
});

test('the account lock stays held: nothing is ordered or planned, and it is said once a day', async (t) => {
  const d = await holding(t);
  const held = acquireLock(path.join(d.dirs.stateDir, 'cycle.lock'), {label: 'swing monitor'});
  d.ex.takeCount();
  assert.equal((await d.run()).halted, 'locked');
  assert.equal((await d.run()).halted, 'locked');
  assert.equal(d.ex.takeCount(), 0);
  assert.deepEqual(messages(d), [
    'Day trader: run skipped: another run holds state/cycle.lock. If this repeats, check for a stuck process.']);
  held.release();
});

test('a dry run writes nothing, sends nothing and cancels nothing, and says what it would do', async (t) => {
  const d = await resting(t, {buys: {NVDA: {}, MSFT: {}}});
  d.ex.state.prices.MSFT = 380;
  d.at(MON, '10:10');
  const all = () => [snapshotDir(d.dirs.stateDir), snapshotDir(d.dirs.logDir), d.ex.submitted.length, d.notes.length];
  const before = all();
  const out = await d.run({dryRun: true});
  assert.deepEqual(all(), before);
  assert.deepEqual([d.ex.cancelled, out.mode, d.spawned.length], [[], 'dry-run', 0]);
  assert.deepEqual(out.intents.map(i => [i.symbol, i.kind]), [['MSFT', 'stop']]);
  assert.deepEqual(out.cancels, [{symbol: 'NVDA', side: 'sell', reason: 'reprice_exit'}]);
  assert.deepEqual(out.wouldSend.map(i => [i.symbol, i.side, i.kind]), [['MSFT', 'sell', 'stop']]);
  assert.equal(out.exitReasons.MSFT, 'stop');
  // On a machine where it never ran, too.
  const root = tmp();
  const fresh = dayOn(d.ex, {t, dirs: {stateDir: path.join(root, 'state'), logDir: path.join(root, 'logs')}});
  await fresh.run({dryRun: true});
  assert.deepEqual(fs.readdirSync(root), ['state'], 'where the account lock was');
  assert.deepEqual(fs.readdirSync(fresh.dirs.stateDir), []);
});

test('offline: the fixture broker, dry only', async (t) => {
  const d = await monday(t);
  await assert.rejects(d.run({offline: true}), /only allowed with --dry-run/);
  const out = await d.run({dryRun: true, offline: true, deps: {...d.deps, broker: undefined}});
  assert.equal(out.mode, 'dry-run');
  assert.equal(d.ex.takeCount(), 0);
});

test('a run that fails in an unforeseen way says so once a day, gives its locks back and does not plan', async (t) => {
  const d = await holding(t);
  const now = () => {
    throw new Error('boom');
  };
  d.at(MON, '11:01');
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const out = await d.run({deps: {...d.deps, accountLock: {now}}});
    assert.deepEqual([out.halted, out.error, d.spawned], ['error', 'boom', []]);
  }
  assert.deepEqual(messages(d), ['Day trader: the run failed: boom. The next one is in 5 minutes.']);
  assert.equal(d.notes[0].priority, 'high');
  // One that cannot even begin, too.
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const out = await d.run({deps: {...d.deps, killSwitchPath: ['']}});
    assert.deepEqual([out.halted, /kill switch paths/.test(out.error)], ['error', true]);
  }
  assert.equal(d.notes.length, 2);
  assert.match(messages(d)[1], /^Day trader: the run could not start: kill switch paths missing or invalid/);
  assert.deepEqual(fs.readdirSync(d.dirs.stateDir).filter(f => f.endsWith('.lock')), []);
});

test('it is the day agent\'s run: its prefix, its limits, never swing\'s', async (t) => {
  const d = await holding(t);
  assert.ok(d.ex.submitted.every(o => o.clientOrderId.startsWith(getAgent('day').prefix)));
  const {makeLimits} = require('./helpers'); // eslint-disable-line global-require
  const swings = await d.run({deps: {...d.deps, limits: {limits: makeLimits(), sha256: 'x'}}});
  assert.equal(swings.halted, 'limits unreadable');
});
