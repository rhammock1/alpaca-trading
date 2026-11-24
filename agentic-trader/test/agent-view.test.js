const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createAgentView, migrateSwing} = require('../src/agent-view');
const {getAgent} = require('../src/agents');
const {checkAccount} = require('../src/account-check');
const {computeSleeve} = require('../src/sleeve');
const {reconcileFillsAndLedger} = require('../src/ledger');
const {readLedger, parseQty, formatQty} = require('../src/lots');
const {PaperBroker} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {makeLimits} = require('./helpers');

const NOW = new Date('2026-11-24T16:00:00.000Z');
const START = '2026-11-19';
const DAY_MS = 86400e3;
const ET_MIDNIGHT = '2026-11-19T05:00:00.000Z';

/**
 * @description A fresh temp directory.
 * @returns {string} path
 */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-view-'));

/**
 * @description A state directory whose sleeve has started.
 * @param {Object} [over] Parts of cost-basis.json to replace (book, sleeve fields).
 * @returns {string} path
 */
function stateDir({book = {}, ...sleeve} = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({
    book,
    applied: {},
    invalid: {},
    pendingCooldowns: {},
    sleeve: {startDate: START, startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false, ...sleeve},
  }));
  return dir;
}

/**
 * @description Journal stub capturing events.
 * @returns {Object} journal
 */
const makeJournal = () => ({
  events: [],
  write(event, data) {
    this.events.push({event, ...data});
  },
  of(event) {
    return this.events.filter(e => e.event === event);
  },
});

/**
 * @description An order.
 * @param {string} id Order id.
 * @param {string} tag Client order id.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} order
 */
const order = (id, tag, over = {}) => ({
  id,
  client_order_id: tag,
  symbol: 'SPY',
  side: 'buy',
  qty: '1',
  filled_qty: '0',
  limit_price: '600',
  status: 'filled',
  submitted_at: '2026-11-20T14:59:00Z',
  ...over,
});

/**
 * @description A FILL activity.
 * @param {string} id Activity id.
 * @param {string} orderId Order id.
 * @param {string} side 'buy' or 'sell'.
 * @param {string} qty Quantity.
 * @param {string} price Price.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} activity
 */
const activity = (id, orderId, side, qty, price, over = {}) => ({
  id,
  activity_type: 'FILL',
  order_id: orderId,
  symbol: 'SPY',
  side,
  qty,
  price,
  transaction_time: '2026-11-20T15:00:00Z',
  ...over,
});

/**
 * @description An Alpaca position.
 * @param {string} symbol Symbol.
 * @param {string} qty Quantity.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} position
 */
const position = (symbol, qty, over = {}) => ({symbol, qty, qty_available: qty, side: 'long', asset_class: 'us_equity', avg_entry_price: '1', current_price: '610', ...over});

/**
 * @description A view over a broker.
 * @param {Object} broker Broker.
 * @param {string} id Agent id.
 * @param {Object} [over] Other options to replace.
 * @returns {Object} {view, dir, journal}
 */
function viewOf(broker, id = 'swing', over = {}) {
  const dir = over.stateDir || stateDir();
  const journal = over.journal || makeJournal();
  const view = createAgentView({broker, agent: getAgent(id), stateDir: dir, journal, now: () => NOW, ...over});
  return {view, dir, journal};
}

/**
 * @description Every file in a directory with its contents.
 * @param {string} dir Directory.
 * @returns {Object} name -> text
 */
const contents = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

/**
 * @description A fixture where both agents hold SPY: swing 2 @ 600 and 1 @ 630, day 4 @ 605 less 1 @ 620.
 * @param {Object} [over] FixtureBroker overrides.
 * @returns {FixtureBroker} broker
 */
const shared = (over = {}) => new FixtureBroker({
  orders: [order('s1', 'swg-c1-entry-0'), order('s2', 'swg-c2-add-0'), order('d1', 'day-c1-entry-0'), order('d2', 'day-c2-target-0')],
  fills: [
    activity('a1', 's1', 'buy', '2', '600'),
    activity('a2', 'd1', 'buy', '4', '605', {transaction_time: '2026-11-20T15:01:00Z'}),
    activity('a3', 's2', 'buy', '1', '630', {transaction_time: '2026-11-20T15:02:00Z'}),
    activity('a4', 'd2', 'sell', '1', '620', {transaction_time: '2026-11-20T15:03:00Z'}),
  ],
  positions: [position('SPY', '6')],
  ...over,
});

// ---------------------------------------------------------------- views

test('both agents hold SPY with separate quantity, cost and P&L', async () => {
  const broker = shared();
  const swing = viewOf(broker, 'swing');
  const day = viewOf(broker, 'day');
  await swing.view.sync({persist: true});
  await day.view.sync({persist: true});
  assert.deepEqual(await swing.view.getPositions(), [{
    symbol: 'SPY',
    qty: '3',
    avg_entry_price: '610',
    current_price: '610',
    market_value: '1830',
    qty_available: '3',
    side: 'long',
    asset_class: 'us_equity',
  }]);
  const [held] = await day.view.getPositions();
  assert.deepEqual([held.qty, held.avg_entry_price, held.market_value, held.qty_available], ['3', '605', '1830', '3']);
  assert.deepEqual(swing.view.lots().closed, []);
  assert.deepEqual(day.view.lots().closed.map(l => [l.qty, l.pnlUsd, l.kind]), [['1', 15, 'target']]);
  assert.deepEqual(day.view.book(), {SPY: {qty: '3', avgCost: 605}});
  const check = checkAccount({
    alpacaPositions: await broker.getPositions(),
    books: {swing: swing.view.book(), day: day.view.book()},
    unattributed: swing.view.unattributed(),
  });
  assert.deepEqual(check, {
    ok: true,
    symbols: [{symbol: 'SPY', swing: '3', day: '3', unattributed: '0', alpaca: '6', status: 'ok'}],
  });
});

test('ledger lines carry the order, and positions survive a new view without lookups', async () => {
  const broker = shared();
  const {view, dir} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(readLedger(dir)[0], {
    v: 1,
    type: 'fill',
    fillId: 'a1',
    orderId: 's1',
    clientOrderId: 'swg-c1-entry-0',
    agent: 'swing',
    symbol: 'SPY',
    side: 'buy',
    qty: '2',
    price: '600',
    time: '2026-11-20T15:00:00Z',
    planEntryId: null,
    kind: 'entry',
  });
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8'));
  assert.deepEqual(cache, {s1: 'swing', s2: 'swing', d1: 'day', d2: 'day', lastSyncAt: NOW.toISOString()});
  broker.getOrder = async () => {
    throw new Error('must not be looked up again');
  };
  const again = viewOf(broker, 'swing', {stateDir: dir});
  await again.view.sync({persist: true});
  assert.equal((await again.view.getPositions())[0].qty, '3');
  assert.equal(readLedger(dir).length, 2);
});

test('orders, open orders and fills are only this agent\'s', async () => {
  const orders = [order('s1', 'swg-c1-entry-0'), order('d1', 'day-c1-entry-0'), order('m1', 'my-own-order'),
    order('m2', 'SWG-upper'), order('m3', ' swg-space')];
  const fills = orders.map((o, i) => activity(`a${i}`, o.id, 'buy', '1', '600'));
  const broker = new FixtureBroker({orders, openOrders: orders, fills, positions: [position('SPY', '5')]});
  for(const [id, own] of [['swing', 's1'], ['day', 'd1']]) {
    const {view} = viewOf(broker, id);
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: false});
    assert.deepEqual((await view.getOrdersSince(new Date(0))).map(o => o.id), [own]);
    assert.deepEqual((await view.getOpenOrders()).map(o => o.id), [own]);
    assert.deepEqual((await view.getFillActivitiesSince(new Date(0))).map(f => f.order_id), [own]);
    assert.deepEqual(view.unattributed(), {SPY: '3'});
    /* eslint-enable no-await-in-loop */
  }
});

test('reads that depend on attribution throw until sync has completed in this instance', async () => {
  const broker = shared();
  const {view, dir} = viewOf(broker);
  const reads = {
    getPositions: () => view.getPositions(),
    getFillActivitiesSince: () => view.getFillActivitiesSince(new Date(0)),
    book: () => view.book(),
    lots: () => view.lots(),
    unattributed: () => view.unattributed(),
    heldBackFills: () => view.heldBackFills(),
    inconsistentSymbols: () => view.inconsistentSymbols(),
  };
  const allThrow = async () => {
    for(const [name, read] of Object.entries(reads)) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(async () => read(), /sync/, name);
    }
  };
  await allThrow();
  await view.sync({persist: true});
  for(const read of Object.values(reads)) {
    // eslint-disable-next-line no-await-in-loop
    await read();
  }
  // Another instance over the same state has not synced, and a failed sync un-syncs this one.
  await assert.rejects(viewOf(broker, 'swing', {stateDir: dir}).view.getPositions(), /sync/);
  broker.getFillActivitiesSince = async () => {
    throw new Error('activities down');
  };
  await assert.rejects(view.sync({persist: true}), /activities down/);
  await allThrow();
  for(const opts of [undefined, {}, {persist: 'yes'}]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(view.sync(opts), /persist/);
  }
});

test('everything else passes through, including submit and cancel', async () => {
  const broker = shared();
  const calls = [];
  for(const name of ['getAccount', 'getClock', 'getAsset', 'getSnapshots', 'getDailyBars', 'getNews', 'getMostActives', 'getMovers',
    'getOrder', 'getAccountConfigurations', 'patchAccountConfigurations', 'submitOrder', 'cancelOrder']) {
    broker[name] = async (...args) => {
      calls.push([name, ...args]);
      return {from: name};
    };
  }
  const {view} = viewOf(broker, 'swing');
  for(const name of ['getAccount', 'getClock', 'getAsset', 'getSnapshots', 'getDailyBars', 'getNews', 'getMostActives', 'getMovers',
    'getOrder', 'getAccountConfigurations', 'patchAccountConfigurations', 'submitOrder', 'cancelOrder']) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await view[name]('x', 7), {from: name});
    assert.deepEqual(calls.pop(), [name, 'x', 7]);
  }
  assert.equal(view.mode, 'fixture');
  // Over the real broker too (its transport is bound to the instance), and nothing lower level is exposed.
  const paper = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async () => ({ok: true, status: 200, text: async () => '{"cash":"1"}'}));
  const real = viewOf(paper).view;
  assert.deepEqual(await real.getAccount(), {cash: '1'});
  for(const name of ['request', 'trading', 'data']) {
    assert.equal(real[name], undefined);
  }
  assert.throws(() => createAgentView({broker, agent: {...getAgent('swing')}, stateDir: tmp()}), /known agent profile/);
});

// ---------------------------------------------------------------- sync

test('persist false writes nothing at all, and reads never write', async () => {
  const dir = stateDir();
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '{"torn');
  const before = contents(dir);
  const {view} = viewOf(shared(), 'swing', {stateDir: dir});
  await view.sync({persist: false});
  assert.equal((await view.getPositions())[0].qty, '3');
  await view.getFillActivitiesSince(new Date(0));
  await view.getOrdersSince(new Date(0));
  await view.getOpenOrders();
  assert.deepEqual(contents(dir), before);
  const missing = path.join(tmp(), 'state');
  const fresh = viewOf(shared(), 'swing', {stateDir: missing}).view;
  await fresh.sync({persist: false});
  await fresh.getPositions();
  assert.equal(fs.existsSync(missing), false);
  // A persisted sync, then reads: the reads change nothing (even for a fill that arrived in between).
  const broker = shared();
  const kept = viewOf(broker);
  await kept.view.sync({persist: true});
  const after = contents(kept.dir);
  broker.state.orders.push(order('s9', 'swg-c9-entry-0'));
  broker.state.fills.push(activity('a9', 's9', 'buy', '1', '600', {transaction_time: '2026-11-24T15:59:00Z'}));
  assert.equal((await kept.view.getFillActivitiesSince(new Date(0))).length, 3);
  await kept.view.getPositions();
  assert.deepEqual(contents(kept.dir), after);
});

test('sync looks back to min(now - 5 days, last sync - 1 day), floored at the sleeve start', async () => {
  const since = async (cache, startDate, withLedger = true) => {
    const dir = stateDir({startDate});
    if(cache) {
      fs.writeFileSync(path.join(dir, 'order-agent.json'), JSON.stringify(cache));
    }
    if(withLedger) {
      fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '');
    }
    const broker = shared({fills: []});
    let asked = null;
    broker.getFillActivitiesSince = async (after) => {
      asked = after.toISOString();
      return [];
    };
    await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
    return asked;
  };
  const at = ms => new Date(NOW.getTime() - ms).toISOString();
  const JAN = '2026-01-05';
  assert.equal(await since({lastSyncAt: at(3600e3)}, JAN), at(5 * DAY_MS));
  assert.equal(await since({lastSyncAt: at(10 * DAY_MS)}, JAN), at(11 * DAY_MS));
  assert.equal(await since({lastSyncAt: at(-9 * DAY_MS)}, JAN), at(5 * DAY_MS));
  assert.equal(await since({lastSyncAt: at(3600e3)}, '2026-11-23'), '2026-11-23T05:00:00.000Z');
  assert.equal(await since({lastSyncAt: at(30 * DAY_MS)}, START), ET_MIDNIGHT);
  // No known last sync, or no ledger to add to: everything since the sleeve started.
  assert.equal(await since(null, JAN), '2026-01-05T05:00:00.000Z');
  assert.equal(await since({lastSyncAt: at(3600e3)}, JAN, false), '2026-01-05T05:00:00.000Z');
  // No sleeve yet: it would start today.
  const dir = tmp();
  const broker = shared({fills: []});
  let asked;
  broker.getFillActivitiesSince = async (after) => {
    asked = after.toISOString();
    return [];
  };
  await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  assert.equal(asked, '2026-11-24T05:00:00.000Z');
});

test('fills from before the sleeve started are not this sleeve\'s', async () => {
  const broker = shared({
    fills: [
      activity('a0', 's1', 'buy', '9', '600', {transaction_time: '2026-11-19T04:59:59.999Z'}),
      activity('a1', 's1', 'buy', '2', '600', {transaction_time: ET_MIDNIGHT}),
    ],
  });
  broker.getFillActivitiesSince = async () => broker.state.fills;
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '2');
});

test('the last sync time is kept only by a persisted sync', async () => {
  const {view, dir} = viewOf(shared());
  await view.sync({persist: false});
  assert.equal(fs.existsSync(path.join(dir, 'order-agent.json')), false);
  await view.sync({persist: true});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8')).lastSyncAt, NOW.toISOString());
});

test('partial fills, duplicates, repeats and any arrival order give the same ledger result', async () => {
  const t = '2026-11-20T15:00:00Z';
  const fills = [
    activity('a1', 's1', 'buy', '0.333333333', '600', {transaction_time: t}),
    activity('a2', 's1', 'buy', '0.333333333', '601', {transaction_time: t}),
    activity('a3', 's1', 'buy', '0.333333334', '602', {transaction_time: t}),
    activity('a4', 's2', 'sell', '0.5', '610', {transaction_time: '2026-11-20T15:00:00.000001Z'}),
  ];
  const orders = [order('s1', 'swg-c1-entry-0'), order('s2', 'swg-c2-trim-0', {side: 'sell'})];
  const results = [];
  const repeated = [3, 0, 0, 2, 1, 3, 2].map(i => fills[i]);
  for(const list of [fills, [...fills].reverse(), repeated]) {
    const broker = new FixtureBroker({orders, fills: list, positions: [position('SPY', '0.5')]});
    const {view, dir} = viewOf(broker);
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    await view.sync({persist: true});
    results.push({lots: view.lots(), book: view.book(), inconsistent: view.inconsistentSymbols()});
    /* eslint-enable no-await-in-loop */
    assert.equal(readLedger(dir).length, 4);
  }
  assert.equal(results[0].book.SPY.qty, '0.5');
  assert.deepEqual(results[0].inconsistent, []);
  assert.deepEqual(results[0].lots.open.map(l => [l.fillId, l.qty]), [['a2', '0.166666666'], ['a3', '0.333333334']]);
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
});

test('fills arriving one sync at a time, sell first, end in the same place', async () => {
  const broker = shared({orders: [order('s1', 'swg-c1-entry-0'), order('s2', 'swg-c2-exit-0', {side: 'sell'})], fills: []});
  const {view, journal} = viewOf(broker);
  const buy = activity('a1', 's1', 'buy', '2', '600');
  const sell = activity('a2', 's2', 'sell', '2', '610', {transaction_time: '2026-11-20T16:00:00Z'});
  broker.state.fills = [sell];
  await view.sync({persist: true});
  assert.deepEqual(view.inconsistentSymbols(), ['SPY']);
  assert.deepEqual(await view.getPositions(), []);
  assert.equal(journal.of('ledger_oversell').length, 1);
  broker.state.fills = [sell, buy];
  await view.sync({persist: true});
  assert.deepEqual(view.inconsistentSymbols(), []);
  assert.deepEqual(view.lots().closed.map(l => l.pnlUsd), [20]);
});

test('an oversell is journaled, marks the symbol, and never goes negative', async () => {
  const broker = shared({
    orders: [order('s1', 'swg-c1-entry-0'), order('s2', 'swg-c2-exit-0', {side: 'sell'}), order('q1', 'swg-c3-entry-0', {symbol: 'QQQ'})],
    fills: [
      activity('a1', 's1', 'buy', '2', '600'),
      activity('a2', 's2', 'sell', '5', '610', {transaction_time: '2026-11-20T16:00:00Z'}),
      activity('a3', 'q1', 'buy', '1', '500', {symbol: 'QQQ'}),
    ],
    positions: [position('QQQ', '1')],
  });
  const {view, journal} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(view.inconsistentSymbols(), ['SPY']);
  assert.deepEqual(journal.of('ledger_oversell'), [{event: 'ledger_oversell', symbol: 'SPY', fillId: 'a2', qty: '3'}]);
  assert.deepEqual((await view.getPositions()).map(p => [p.symbol, p.qty]), [['QQQ', '1']]);
});

test('a fill that changes after it was applied marks the symbol', async () => {
  const broker = shared();
  const {view, journal} = viewOf(broker);
  await view.sync({persist: true});
  broker.state.fills[0].qty = '1';
  await view.sync({persist: true});
  assert.deepEqual(view.inconsistentSymbols(), ['SPY']);
  assert.equal(journal.of('fill_conflict').length, 1);
  assert.equal(view.book().SPY.qty, '3');
});

// ---------------------------------------------------------------- attribution

test('a failed lookup holds the fill back, is not cached, does not stop others, and is applied later', async () => {
  const broker = shared();
  const real = broker.getOrder.bind(broker);
  const asked = [];
  for(const failure of [
    async () => {
      throw Object.assign(new Error('order not found'), {status: 404});
    },
    async () => null,
    async () => ({id: 's2'}),
    async () => order('other', 'swg-c2-add-0'),
    async () => order('s2', ''),
    async () => order('s2', 7),
  ]) {
    broker.getOrder = async (id) => {
      asked.push(id);
      return id === 's2' ? failure() : real(id);
    };
    const {view, dir, journal} = viewOf(broker);
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    assert.equal(view.book().SPY.qty, '2');
    assert.deepEqual(view.heldBackFills().map(h => [h.fillId, h.orderId, h.symbol, h.side, h.qty]), [['a3', 's2', 'SPY', 'buy', '1']]);
    assert.equal(typeof view.heldBackFills()[0].reason, 'string');
    assert.equal(journal.of('fill_held_back').length, 1);
    const cache = JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8'));
    assert.equal('s2' in cache, false);
    assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1']);
    // The net of other fills is unknown while one of them might be among the held-back ones.
    assert.deepEqual(view.unattributed(), {SPY: null});
    broker.getOrder = real;
    await view.sync({persist: true});
    assert.equal(view.book().SPY.qty, '3');
    assert.deepEqual(view.heldBackFills(), []);
    /* eslint-enable no-await-in-loop */
  }
  assert.ok(asked.includes('s2'));
});

test('an order is looked up once, even when it fails or has several fills', async () => {
  const broker = shared({
    orders: [order('s1', 'swg-c1-entry-0')],
    fills: [1, 2, 3].map(n => activity(`a${n}`, 's1', 'buy', '1', '600')).concat([4, 5].map(n => activity(`b${n}`, 'gone', 'buy', '1', '600'))),
  });
  const real = broker.getOrder.bind(broker);
  const asked = [];
  broker.getOrder = async (id) => {
    asked.push(id);
    return real(id);
  };
  const {view, dir} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(asked, ['s1', 'gone']);
  await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  assert.deepEqual(asked, ['s1', 'gone', 'gone']);
});

test('orders the view already fetched attribute without a lookup', async () => {
  const broker = shared();
  broker.getOrder = async () => {
    throw new Error('down');
  };
  const {view} = viewOf(broker);
  await view.getOrdersSince(new Date(0));
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '3');
  assert.deepEqual(view.heldBackFills(), []);
});

test('a persisted sync with no fills leaves an empty ledger, so the next one looks back only as far as it must', async () => {
  const dir = stateDir({startDate: '2026-01-05'});
  const broker = shared({fills: []});
  const asked = [];
  broker.getFillActivitiesSince = async (after) => {
    asked.push(after.toISOString());
    return [];
  };
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  await view.sync({persist: true});
  assert.equal(contents(dir)['ledger.jsonl'], '');
  assert.deepEqual(asked, ['2026-01-05T05:00:00.000Z', '2026-11-19T16:00:00.000Z']);
});

test('a held-back fill stays inside the lookback until it is applied', async () => {
  const dir = stateDir({startDate: '2026-11-02'});
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '');
  const broker = shared({
    orders: [],
    fills: [activity('a1', 's1', 'buy', '2', '600', {transaction_time: '2026-11-10T15:00:00Z'})],
  });
  // Two weeks of runs while the lookup keeps failing.
  for(let d = 10; d <= 24; d += 1) {
    const now = () => new Date(`2026-11-${d}T16:00:00Z`);
    // eslint-disable-next-line no-await-in-loop
    await viewOf(broker, 'swing', {stateDir: dir, now}).view.sync({persist: true});
  }
  broker.state.orders = [order('s1', 'swg-c1-entry-0')];
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '2');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8')).lastSyncAt, NOW.toISOString());
});

test('malformed orders and activities are journaled and held back, and the rest is applied', async () => {
  const bad = [
    null, 'x', 5, {}, [],
    activity('b1', 's1', 'buy', '1e3', '600'),
    activity('b2', 's1', 'buy', '-1', '600'),
    activity('b3', 's1', 'buy', '0', '600'),
    activity('b4', 's1', 'buy', 1, '600'),
    activity('b5', 's1', 'buy', '1.0000000001', '600'),
    activity('b6', 's1', 'hold', '1', '600'),
    activity('b7', 's1', 'buy', '1', '0'),
    activity('b8', 's1', 'buy', '1', 'x'),
    activity('b9', 's1', 'buy', '1', '600', {transaction_time: 'x'}),
    activity('b10', 's1', 'buy', '1', '600', {symbol: '__proto__'}),
    activity('b11', null, 'buy', '1', '600'),
    activity('b12', 'lastSyncAt', 'buy', '1', '600'),
    activity(7, 's1', 'buy', '1', '600'),
    activity('b13', '__proto__', 'buy', '1', '600'),
  ];
  const badOrders = [null, 5, {}, {id: 'z1'}, {client_order_id: 'swg-x-entry-0'}, order(5, 'swg-x-entry-0')];
  const base = shared();
  const broker = shared({
    fills: [...bad, ...base.state.fills],
    orders: [...badOrders, ...base.state.orders],
    openOrders: badOrders,
  });
  const {view, dir, journal} = viewOf(broker);
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '3');
  assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1', 'a3']);
  assert.equal(view.heldBackFills().length, bad.length);
  assert.equal(journal.of('fill_held_back').length, bad.length);
  assert.ok(view.heldBackFills().some(h => h.symbol === null));
  assert.deepEqual(await view.getOpenOrders(), []);
  assert.deepEqual((await view.getOrdersSince(new Date(0))).map(o => o.id), ['s1', 's2']);
  assert.ok(journal.of('order_malformed').length > 0);
  assert.equal((await view.getFillActivitiesSince(new Date(0))).length, 2);
  await assert.doesNotReject(view.sync({persist: true}));
  const cache = JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8'));
  assert.deepEqual(Object.keys(cache).sort(), ['d1', 'd2', 's1', 's2']);
});

test('two different activities with one id are both held back, in either order', async () => {
  const pair = [activity('x1', 's1', 'buy', '1', '600'), activity('x1', 's1', 'buy', '2', '600')];
  for(const fills of [pair, [...pair].reverse(), [pair[0], null, pair[0], pair[1]]]) {
    const {view} = viewOf(shared({fills}));
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    assert.deepEqual(view.book(), {});
    assert.ok(view.heldBackFills().some(h => h.fillId === 'x1'));
  }
});

test('a corrupt attribution cache is rebuilt from the sleeve start, never trusted', async () => {
  for(const text of ['{', '[]', 'null', '{"s1":"night"}', '{"s1":7}', '{"lastSyncAt":"x"}', '{"lastSyncAt":5}']) {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'order-agent.json'), text);
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '');
    const {view, journal} = viewOf(shared(), 'swing', {stateDir: dir});
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    assert.equal(view.book().SPY.qty, '3', text);
    assert.equal(journal.of('order_agent_cache_unreadable').length, 1);
  }
});

test('a malformed ledger, another agent\'s ledger or a corrupt sleeve refuses to sync', async () => {
  const line = agent => JSON.stringify({
    v: 1,
    type: 'fill',
    fillId: 'a1',
    orderId: 's1',
    clientOrderId: 'x',
    agent,
    symbol: 'SPY',
    side: 'buy',
    qty: '1',
    price: '1',
    time: '2026-11-20T15:00:00Z',
    planEntryId: null,
    kind: null,
  });
  for(const text of ['{\n', `${line('day')}\n`, `x\n${line('swing')}\n`]) {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), text);
    const before = contents(dir);
    const {view} = viewOf(shared(), 'swing', {stateDir: dir});
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(view.sync({persist: true}), /ledger/);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(view.getPositions(), /sync/);
    assert.deepEqual(contents(dir), before);
  }
  const dir = stateDir({startDate: 'x'});
  await assert.rejects(viewOf(shared(), 'swing', {stateDir: dir}).view.sync({persist: true}), /corrupt/);
});

test('a truncated last line is repaired by a persisted sync and its fill is applied again', async () => {
  const {view, dir, journal} = viewOf(shared());
  await view.sync({persist: true});
  const file = path.join(dir, 'ledger.jsonl');
  const whole = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, whole.slice(0, -20));
  const again = viewOf(shared(), 'swing', {stateDir: dir, journal});
  await again.view.sync({persist: true});
  assert.equal(fs.readFileSync(file, 'utf8'), whole);
  assert.equal(again.view.book().SPY.qty, '3');
  assert.equal(journal.of('ledger_truncated_line').length, 1);
  assert.equal(journal.of('ledger_line_repaired').length, 1);
});

test('adjustment lines count as fills', async () => {
  const {view, dir} = viewOf(shared());
  await view.sync({persist: true});
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), `${JSON.stringify({v: 1, type: 'adjustment', id: 'adj-1', agent: 'swing', symbol: 'SPY', side: 'sell', qty: '1', price: '590', time: '2026-11-23T15:00:00Z', reason: 'owner sold'})}\n`);
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '2');
  assert.equal((await view.getPositions())[0].avg_entry_price, '610');
});

// ---------------------------------------------------------------- positions

test('sellable quantity never includes the other agent\'s shares', async () => {
  const sellable = async (id, over) => {
    const {view} = viewOf(shared(over), id);
    await view.sync({persist: true});
    const [p] = await view.getPositions();
    return p.qty_available;
  };
  const open = (id, tag, over = {}) => order(id, tag, {side: 'sell', status: 'new', ...over});
  assert.equal(await sellable('swing', {}), '3');
  assert.equal(await sellable('swing', {positions: [position('SPY', '6', {qty_available: '2.5'})]}), '2.5');
  // Own open sells are reserved; the other agent's, the owner's and buys are not.
  const openOrders = [open('s8', 'swg-c8-trim-0', {qty: '0.75'}), open('d8', 'day-c8-exit-0', {qty: '3'}), open('m8', 'mine', {qty: '1'}),
    order('s9', 'swg-c9-add-0', {status: 'new', qty: '5'})];
  assert.equal(await sellable('swing', {openOrders}), '2.25');
  assert.equal(await sellable('day', {openOrders}), '0');
  // A partly filled own sell: what the ledger already has is not reserved twice.
  const partly = {
    openOrders: [open('s8', 'swg-c8-trim-0', {qty: '2', filled_qty: '0.5', status: 'partially_filled'})],
    fills: [...shared().state.fills, activity('a8', 's8', 'sell', '0.5', '610', {transaction_time: '2026-11-20T16:00:00Z'})],
  };
  assert.equal(await sellable('swing', partly), '1');
  // Over-reserved, or Alpaca's figure missing, malformed or negative: none.
  assert.equal(await sellable('swing', {openOrders: [open('s8', 'swg-c8-trim-0', {qty: '9'})]}), '0');
  assert.equal(await sellable('swing', {openOrders: [open('s8', 'swg-c8-trim-0', {qty: 'x'})]}), '0');
  assert.equal(await sellable('swing', {openOrders: [open('s8', 'swg-c8-trim-0', {symbol: null})]}), '0');
  for(const avail of [undefined, null, '', '-2', '1e3', 3, '0']) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await sellable('swing', {positions: [position('SPY', '6', {qty_available: avail})]}), '0');
  }
});

test('an own sell that fills, unseen, between sync and the positions read is not sellable again', async () => {
  const broker = shared({openOrders: [order('s8', 'swg-c8-exit-0', {side: 'sell', status: 'new', qty: '3'})]});
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  // It fills: gone from the open orders, and Alpaca's remaining 3 shares are all the day agent's.
  broker.state.openOrders = [];
  broker.state.positions = [position('SPY', '3')];
  assert.equal((await view.getPositions())[0].qty_available, '0');
});

test('an own sell submitted through the view is reserved at once, and a cancel frees what did not fill', async () => {
  const broker = shared();
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  const sell = order('s8', 'swg-c8-exit-0', {side: 'sell', status: 'new', qty: '2'});
  broker.submitOrder = async () => sell;
  await view.submitOrder({});
  assert.equal((await view.getPositions())[0].qty_available, '1');
  broker.cancelOrder = async () => ({...sell, status: 'canceled', filled_qty: '0.5'});
  await view.cancelOrder({});
  assert.equal((await view.getPositions())[0].qty_available, '2.5');
  // The half share that filled is reserved until its fill reaches the ledger.
  broker.state.orders.push(sell);
  broker.state.fills.push(activity('a8', 's8', 'sell', '0.5', '610', {transaction_time: '2026-11-24T15:00:00Z'}));
  await view.sync({persist: true});
  const [p] = await view.getPositions();
  assert.deepEqual([p.qty, p.qty_available], ['2.5', '2.5']);
});

test('a late answer that a finished sell is still open does not undo the finish', async () => {
  const sell = order('s8', 'swg-c8-exit-0', {side: 'sell', status: 'new', qty: '2'});
  const broker = shared({openOrders: [sell]});
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  broker.cancelOrder = async () => ({...sell, status: 'canceled'});
  await view.cancelOrder({});
  assert.equal((await view.getPositions())[0].qty_available, '3');
});

test('a sell that left the open orders is re-read at the next sync, and stays reserved when it cannot be', async () => {
  const sell = order('s8', 'swg-c8-exit-0', {side: 'sell', status: 'new', qty: '2'});
  const broker = shared({openOrders: [sell]});
  const {view, journal} = viewOf(broker);
  await view.sync({persist: true});
  broker.state.openOrders = [];
  await view.sync({persist: true});
  assert.equal((await view.getPositions())[0].qty_available, '1');
  assert.equal(journal.of('order_refresh_failed').length, 1);
  broker.state.orders.push({...sell, status: 'expired'});
  await view.sync({persist: true});
  assert.equal((await view.getPositions())[0].qty_available, '3');
});

test('a sell that filled before the sleeve started reserves nothing, one that filled since does', async () => {
  const filled = at => order('s8', 'swg-c8-exit-0', {side: 'sell', qty: '2', filled_qty: '2', submitted_at: at});
  for(const [at, available] of [['2026-11-18T15:00:00Z', '3'], ['2026-11-20T15:00:00Z', '1']]) {
    const broker = shared();
    broker.state.orders.push(filled(at));
    const {view} = viewOf(broker);
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    await view.getOrdersSince(new Date(0));
    assert.equal((await view.getPositions())[0].qty_available, available);
    /* eslint-enable no-await-in-loop */
  }
});

test('a held-back sell that may be this agent\'s is not sellable again', async () => {
  const broker = shared({
    fills: [...shared().state.fills, activity('a8', 'unknown', 'sell', '1', '610', {transaction_time: '2026-11-20T16:00:00Z'})],
    positions: [position('SPY', '5')],
  });
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  const [p] = await view.getPositions();
  assert.deepEqual([p.qty, p.qty_available], ['3', '2']);
  assert.deepEqual(view.heldBackFills().map(h => h.symbol), ['SPY']);
});

test('no price is invented when Alpaca has no position or no usable price', async () => {
  for(const positions of [[], [position('QQQ', '1')], [position('SPY', '6', {current_price: null})], [position('SPY', '6', {current_price: '0'})],
    [position('SPY', '6', {current_price: 'x'})], [position('SPY', '6', {current_price: 610})], [null, {}, position('SPY', '6'), position('SPY', '6')]]) {
    const {view, journal} = viewOf(shared({positions}));
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    const list = await view.getPositions();
    /* eslint-enable no-await-in-loop */
    assert.deepEqual(list.map(p => [p.symbol, p.qty, p.current_price, p.market_value]), [['SPY', '3', null, null]]);
    assert.equal(journal.of('position_price_missing').length, 1);
    const sleeve = {startingCapitalUsd: 5000, realizedPnlUsd: 0, realizedUnknown: false};
    const res = computeSleeve({sleeve, book: {SPY: {qty: 3, avgCost: 610}}, positions: list, openOrders: []});
    assert.equal(res.known, false);
  }
});

test('quantity and average cost agree with cost-basis.json after the real reconcile', async () => {
  const broker = shared();
  const {view, dir} = viewOf(broker);
  await view.sync({persist: true});
  const opts = {stateDir: dir, journal: makeJournal(), notify: () => {}, limits: makeLimits(), now: () => NOW};
  await reconcileFillsAndLedger({broker: view, ...opts});
  const {book, sleeve} = JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'), 'utf8'));
  assert.deepEqual(book, {SPY: {qty: 3, avgCost: 610}});
  const positions = await view.getPositions();
  assert.equal(Number(positions[0].avg_entry_price), book.SPY.avgCost);
  const funded = {...sleeve, startingCapitalUsd: 5000};
  assert.equal(computeSleeve({sleeve: funded, book, positions, openOrders: []}).known, true);
});

test('the fixture broker keeps its defaults and takes orders, open orders and fills', async () => {
  const plain = new FixtureBroker();
  assert.deepEqual(await plain.getOpenOrders(), []);
  assert.deepEqual(await plain.getOrdersSince(new Date(0)), []);
  assert.deepEqual(await plain.getFillActivitiesSince(new Date(0)), []);
  await assert.rejects(plain.getOrder('x'), /fixture broker has no orders/);
  const set = shared({openOrders: [order('p1', 'swg-c5-entry-0', {status: 'new'})]});
  assert.equal((await set.getOrder('p1')).id, 'p1');
  await assert.rejects(set.getOrder('nope'), e => e.status === 404);
  assert.equal((await set.getOrdersSince(new Date('2026-11-20T14:59:00Z'))).length, 0);
  assert.equal((await set.getFillActivitiesSince(new Date('2026-11-20T15:01:00Z'))).length, 2);
  (await set.getOpenOrders())[0].id = 'changed';
  assert.equal((await set.getOpenOrders())[0].id, 'p1');
});

// ---------------------------------------------------------------- migration

/**
 * @description A state directory that swing's fills in shared() explain.
 * @param {Object} [over] Parts of cost-basis.json to replace.
 * @returns {string} path
 */
const migratable = (over = {}) => stateDir({book: {SPY: {qty: 3, avgCost: 610}}, ...over});

/**
 * @description Runs the migration at NOW.
 * @param {Object} broker Broker.
 * @param {string} dir State directory.
 * @param {Object} [journal] Journal.
 * @returns {Promise<Object>} result
 */
const migrate = (broker, dir, journal = makeJournal()) =>
  migrateSwing({broker, stateDir: dir, now: () => NOW, journal});

test('migrateSwing builds the ledger from swing\'s own fills when they match the book', async () => {
  const dir = migratable();
  const before = contents(dir);
  const journal = makeJournal();
  const res = await migrate(shared(), dir, journal);
  assert.equal(res.fills, 2);
  assert.deepEqual(Object.keys(contents(dir)), ['cost-basis.json', 'ledger.jsonl']);
  assert.equal(contents(dir)['cost-basis.json'], before['cost-basis.json']);
  assert.deepEqual(readLedger(dir).map(l => [l.fillId, l.agent]), [['a1', 'swing'], ['a3', 'swing']]);
  const {view} = viewOf(shared(), 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.equal(readLedger(dir).length, 2);
  assert.equal(view.book().SPY.qty, '3');
});

test('migrateSwing refuses every mismatch, says what differs, and writes nothing', async () => {
  const cases = [
    [{book: {SPY: {qty: 3.000000002, avgCost: 610}}}, /SPY quantity: cost-basis 3\.000000002, fills 3/],
    [{book: {SPY: {qty: 3, avgCost: 610.00001}}}, /SPY average cost: cost-basis 610\.00001, fills 610/],
    [{book: {}}, /SPY quantity: cost-basis 0, fills 3/],
    [{book: {SPY: {qty: 3, avgCost: 610}, QQQ: {qty: 1, avgCost: 500}}}, /QQQ quantity: cost-basis 1, fills 0/],
    [{book: {SPY: {qty: '3', avgCost: 610}}}, /SPY/],
    [{book: {SPY: {qty: 3, avgCost: null}}}, /SPY/],
    [{book: {SPY: null}}, /SPY/],
    [{realizedPnlUsd: 0.01}, /realized P&L: sleeve 0\.01, fills 0/],
    [{book: {SPY: {qty: 2, avgCost: 600}}, realizedPnlUsd: 5}, /SPY quantity.*SPY average cost.*realized P&L/s],
    [{startDate: '2026-11-21'}, /SPY quantity: cost-basis 3, fills 0/],
  ];
  for(const [over, message] of cases) {
    const dir = migratable(over);
    const before = contents(dir);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(migrate(shared(), dir), message);
    assert.deepEqual(contents(dir), before);
  }
});

test('migrateSwing compares realized P&L only when the sleeve knows it', async () => {
  const sold = () => shared({
    orders: [...shared().state.orders, order('s3', 'swg-c3-target-0', {side: 'sell'})],
    fills: [...shared().state.fills, activity('a5', 's3', 'sell', '1', '620.01', {transaction_time: '2026-11-20T17:00:00Z'})],
  });
  const book = {SPY: {qty: 2, avgCost: 610}};
  const go = over => migrate(sold(), stateDir({book, ...over}));
  assert.equal((await go({realizedPnlUsd: 10.01})).fills, 3);
  await assert.rejects(go({realizedPnlUsd: 10}), /realized P&L: sleeve 10, fills 10\.01/);
  assert.equal((await go({realizedPnlUsd: 99, realizedUnknown: true})).fills, 3);
});

test('migrateSwing refuses a second run, held-back fills, a missing sleeve and a broker failure', async () => {
  const dir = migratable();
  await migrate(shared(), dir);
  const before = contents(dir);
  await assert.rejects(migrate(shared(), dir), /already exists/);
  assert.deepEqual(contents(dir), before);
  const refuses = async (broker, where, message) => {
    const was = contents(where);
    await assert.rejects(migrate(broker, where), message);
    assert.deepEqual(contents(where), was);
  };
  const missing = shared();
  missing.state.orders = missing.state.orders.filter(o => o.id !== 'd1');
  await refuses(missing, migratable(), /a2/);
  await refuses(shared({fills: [...shared().state.fills, activity('zz', 's1', 'buy', '-1', '600')]}), migratable(), /zz/);
  await refuses(shared(), tmp(), /sleeve/);
  await refuses(shared(), migratable({startDate: '2026-11-25'}), /future/);
  const oldShape = tmp();
  fs.writeFileSync(path.join(oldShape, 'cost-basis.json'), JSON.stringify({SPY: {qty: 3, avgCost: 610}}));
  await refuses(shared(), oldShape, /sleeve/);
  const down = shared();
  down.getFillActivitiesSince = async () => {
    throw new Error('activities down');
  };
  await refuses(down, migratable(), /activities down/);
});

// ---------------------------------------------------------------- two agents, at random

/**
 * @description A fixed-seed generator (mulberry32).
 * @param {number} seed Seed.
 * @returns {Function} returns a number in [0, 1)
 */
function generator(seed) {
  let a = seed;
  return () => {
    /* eslint-disable no-bitwise */
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    /* eslint-enable no-bitwise */
  };
}

/**
 * @description A simulated Alpaca account used by swing, day and the owner, as a FixtureBroker. Its own records are the
 *   truth the views are compared with. The owner only sells shares the owner bought.
 * @param {Function} rnd Random numbers.
 * @returns {Object} {broker, step, book, reserved, alpaca, symbols, flaky, settle}
 */
function exchange(rnd) {
  const symbols = ['SPY', 'QQQ', 'AAPL'];
  const tags = {swing: 'swg-', day: 'day-', owner: 'web-'};
  const books = new Map();
  const live = [];
  const flaky = {lookups: false, hide: 0};
  let n = 0;
  let clock = Date.parse('2026-11-20T15:00:00Z');
  const broker = new FixtureBroker({positions: []});
  const key = (who, symbol) => `${who} ${symbol}`;
  const book = (who, symbol) => books.get(key(who, symbol)) || 0n;
  const reserved = (who, symbol) => live
    .filter(o => o.who === who && o.symbol === symbol && o.side === 'sell').reduce((sum, o) => sum + o.left, 0n);
  const alpaca = symbol => Object.keys(tags).reduce((sum, who) => sum + book(who, symbol), 0n);
  const units = max => BigInt(1 + Math.floor(rnd() * Number(max)));
  const pick = list => list[Math.floor(rnd() * list.length)];
  const publish = () => {
    broker.state.openOrders = live.map(o => o.row);
    broker.state.positions = symbols.filter(s => alpaca(s) > 0n).map((s) => {
      const held = Object.keys(tags).reduce((sum, who) => sum + reserved(who, s), 0n);
      return position(s, formatQty(alpaca(s)), {qty_available: formatQty(alpaca(s) - held), current_price: '100'});
    });
  };
  const place = () => {
    const who = pick(Object.keys(tags));
    const symbol = pick(symbols);
    const free = book(who, symbol) - reserved(who, symbol);
    const side = free > 0n && rnd() < 0.5 ? 'sell' : 'buy';
    const all = side === 'sell' && rnd() < 0.3;
    const qty = all ? free : units(side === 'sell' ? free : 5000000000n);
    n += 1;
    const row = order(`order-${n}`, `${tags[who]}c${n}-${side === 'buy' ? 'entry' : 'exit'}-0`, {symbol, side, qty: formatQty(qty), status: 'new', submitted_at: new Date(clock).toISOString()});
    broker.state.orders.push(row);
    live.push({who, symbol, side, left: qty, row});
  };
  const trade = () => {
    const o = pick(live);
    const qty = rnd() < 0.4 ? o.left : units(o.left);
    n += 1;
    o.left -= qty;
    o.row.filled_qty = formatQty(parseQty(o.row.filled_qty) + qty);
    o.row.status = o.left === 0n ? 'filled' : 'partially_filled';
    books.set(key(o.who, o.symbol), book(o.who, o.symbol) + (o.side === 'buy' ? qty : -qty));
    if(o.left === 0n) {
      live.splice(live.indexOf(o), 1);
    }
    broker.state.fills.push(activity(`act-${n}`, o.row.id, o.side, formatQty(qty), (90 + (20 * rnd())).toFixed(2), {symbol: o.symbol, transaction_time: new Date(clock).toISOString()}));
  };
  const step = ({placing = true} = {}) => {
    // Sometimes the clock does not move, so fills share timestamps.
    clock += rnd() < 0.3 ? 0 : 1000;
    const what = rnd();
    if(placing && (!live.length || what < 0.4)) {
      place();
    } else if(live.length && what < 0.9) {
      trade();
    } else if(live.length) {
      const [gone] = live.splice(Math.floor(rnd() * live.length), 1);
      gone.row.status = 'canceled';
    }
    publish();
  };
  const {getOrder} = FixtureBroker.prototype;
  broker.getOrder = async (id) => {
    if(flaky.lookups && rnd() < 0.5) {
      throw new Error('lookup failed');
    }
    return getOrder.call(broker, id);
  };
  // Shuffled, with repeats.
  broker.getFillActivitiesSince = async () => {
    const rows = broker.state.fills.filter(() => rnd() < 0.1).concat(broker.state.fills);
    return rows.map(r => [rnd(), r]).sort((a, b) => a[0] - b[0]).map(([, r]) => ({...r}));
  };
  return {broker, step, book, reserved, alpaca, symbols, flaky};
}

test('property: two agents and the owner, at random, never share a share', async () => {
  let compared = 0;
  let heldBack = 0;
  for(let seed = 1; seed <= 25; seed += 1) {
    const rnd = generator(seed);
    const ex = exchange(rnd);
    const dirs = {swing: stateDir({startDate: '2026-11-20'}), day: stateDir({startDate: '2026-11-20'})};
    const open = id => viewOf(ex.broker, id, {stateDir: dirs[id]}).view;
    const views = {swing: open('swing'), day: open('day')};
    const truth = (id, s) => ex.book(id, s);
    const net = (book, s) => (book[s] ? parseQty(book[s].qty) : 0n);
    /* eslint-disable no-await-in-loop, no-loop-func */
    for(let round = 0; round < 12; round += 1) {
      for(let i = 0; i < 6; i += 1) {
        ex.step();
      }
      ex.flaky.lookups = rnd() < 0.4;
      for(const id of ['swing', 'day']) {
        if(rnd() < 0.3) {
          views[id] = open(id); // a new process: only what was persisted survives
        }
        await views[id].sync({persist: rnd() < 0.8});
      }
      const races = rnd() < 0.5;
      if(races) {
        // Resting orders fill or are cancelled between the sync and the reads. (An agent's own new orders come only from
        // its own run, through its view.)
        ex.step({placing: false});
        ex.step({placing: false});
      }
      const alpaca = new Map(ex.broker.state.positions.map(p => [p.symbol, parseQty(p.qty_available)]));
      for(const id of ['swing', 'day']) {
        const view = views[id];
        const list = await view.getPositions();
        const open1 = view.lots().open;
        for(const p of list) {
          const sellable = parseQty(p.qty_available);
          const lots = open1.filter(l => l.symbol === p.symbol).reduce((sum, l) => sum + parseQty(l.qty), 0n);
          assert.equal(lots, parseQty(p.qty), `seed ${seed}: lots sum to the position`);
          assert.ok(sellable <= parseQty(p.qty), `seed ${seed}: sellable within the view's position`);
          assert.ok(sellable <= (alpaca.get(p.symbol) || 0n), `seed ${seed}: sellable within Alpaca's available`);
          assert.ok(sellable <= truth(id, p.symbol), `seed ${seed} round ${round} ${id} ${p.symbol}: sellable within the agent's own shares`);
          compared += 1;
        }
        heldBack += view.heldBackFills().length;
        if(!races && !view.heldBackFills().length) {
          for(const s of ex.symbols) {
            assert.equal(net(view.book(), s), truth(id, s), `seed ${seed} round ${round}: ${id} ${s}`);
          }
        }
      }
    }
    ex.flaky.lookups = false;
    const check = {};
    for(const id of ['swing', 'day']) {
      await views[id].sync({persist: true});
      assert.deepEqual(views[id].heldBackFills(), []);
      assert.deepEqual(views[id].inconsistentSymbols(), []);
      check[id] = views[id].book();
      const fresh = open(id);
      await fresh.sync({persist: false});
      assert.deepEqual(fresh.lots(), views[id].lots());
    }
    /* eslint-enable no-await-in-loop, no-loop-func */
    const other = views.swing.unattributed();
    assert.deepEqual(views.day.unattributed(), other);
    for(const s of ex.symbols) {
      const owner = other[s] ? BigInt(parseQty(other[s])) : 0n;
      assert.equal(net(check.swing, s) + net(check.day, s) + owner, ex.alpaca(s), `seed ${seed}: books plus owner equal Alpaca, ${s}`);
      assert.equal(owner, ex.book('owner', s));
    }
    const res = checkAccount({alpacaPositions: ex.broker.state.positions, books: check, unattributed: other});
    assert.equal(res.symbols.some(r => r.status === 'short'), false);
    for(const row of res.symbols) {
      assert.equal(row.status === 'extra', ex.book('owner', row.symbol) > 1000n, `seed ${seed} ${row.symbol}`);
    }
  }
  assert.ok(compared > 500 && heldBack > 20, `${compared} positions compared, ${heldBack} fills held back`);
});
