const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createAgentView, costBasisDiffs, migrateSwing} = require('../src/agent-view');
const {getAgent} = require('../src/agents');
const {checkAccount} = require('../src/account-check');
const {computeSleeve} = require('../src/sleeve');
const {reconcileFillsAndLedger} = require('../src/ledger');
const {appendFill, fingerprint, loadLedger, readLedger, parseQty, formatQty} = require('../src/lots');
const {BrokerError, NotSentError, PaperBroker} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {evaluate} = require('../src/risk-gate');
const {NOW: GATE_NOW, makeLimits, makeSnapshot} = require('./helpers');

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

/**
 * @description Makes a broker list no past orders, so attribution has to look each one up.
 * @param {FixtureBroker} broker Broker.
 * @returns {FixtureBroker} the same broker
 */
function unlisted(broker) {
  broker.getOrdersSince = async () => [];
  return broker;
}

/**
 * @description The attribution cache file.
 * @param {string} dir State directory.
 * @returns {Object} parsed contents
 */
const readCacheFile = dir => JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8'));

/**
 * @description What a view says about one symbol: [qty, qty_available], or null without a position.
 * @param {Object} view View.
 * @param {string} [symbol] Symbol.
 * @returns {Promise<Array|null>} quantities
 */
async function held(view, symbol = 'SPY') {
  const p = (await view.getPositions()).find(x => x.symbol === symbol);
  return p ? [p.qty, p.qty_available] : null;
}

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
    cost_basis: '1830',
    unrealized_pl: '0',
    unrealized_plpc: '0',
    qty_available: '3',
    side: 'long',
    asset_class: 'us_equity',
  }]);
  const [mine] = await day.view.getPositions();
  assert.deepEqual([mine.qty, mine.avg_entry_price, mine.market_value, mine.qty_available], ['3', '605', '1830', '3']);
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
    unreadable: false,
    symbols: [{symbol: 'SPY', swing: '3', day: '3', lagging: '0', unattributed: '0', alpaca: '6', status: 'ok'}],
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
  assert.deepEqual(cache, {
    s1: 'swing',
    s2: 'swing',
    d1: 'day',
    d2: 'day',
    lastSyncAt: NOW.toISOString(),
    ledger: fingerprint(loadLedger(dir).rows),
    heldBack: [],
    laggingOrders: [],
    dropped: [],
    oldCursor: {fills: null, orders: null},
    answeredOn: {d1: '2026-11-24', d2: '2026-11-24'},
  });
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
  for(const name of ['getAccount', 'getClock', 'getAsset', 'getSnapshots', 'getDailyBars', 'getIntradayBars', 'getNews', 'getMostActives', 'getMovers',
    'getOrder', 'getAccountConfigurations', 'patchAccountConfigurations', 'submitOrder', 'cancelOrder']) {
    broker[name] = async (...args) => {
      calls.push([name, ...args]);
      return {from: name};
    };
  }
  const {view} = viewOf(broker, 'swing');
  for(const name of ['getAccount', 'getClock', 'getAsset', 'getSnapshots', 'getDailyBars', 'getIntradayBars', 'getNews', 'getMostActives', 'getMovers',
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
      fs.writeFileSync(path.join(dir, 'order-agent.json'), JSON.stringify({ledger: fingerprint([]), ...cache}));
    }
    if(withLedger) {
      fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '');
    }
    const broker = shared({fills: []});
    let asked = null;
    broker.getFillActivitiesSince = async (after) => {
      asked = asked || after.toISOString();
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
  assert.equal(await since({lastSyncAt: at(3600e3), ledger: undefined}, JAN), '2026-01-05T05:00:00.000Z');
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
  const broker = unlisted(shared());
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
  const broker = unlisted(shared({
    orders: [order('s1', 'swg-c1-entry-0')],
    fills: [1, 2, 3].map(n => activity(`a${n}`, 's1', 'buy', '1', '600')).concat([4, 5].map(n => activity(`b${n}`, 'gone', 'buy', '1', '600'))),
  }));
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

test('the order list attributes fills without a lookup', async () => {
  const broker = shared();
  broker.getOrder = async () => {
    throw new Error('down');
  };
  const {view} = viewOf(broker);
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
  assert.equal(asked[0], '2026-01-05T05:00:00.000Z');
  asked.length = 0;
  await view.sync({persist: true});
  assert.equal(contents(dir)['ledger.jsonl'], '');
  assert.deepEqual(asked, ['2026-11-19T16:00:00.000Z']);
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
    null, 'x', 5, {},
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
  const owners = Object.entries(readCacheFile(dir)).filter(([, v]) => typeof v === 'string' && ['swing', 'day', 'none'].includes(v));
  assert.deepEqual(Object.fromEntries(owners), {s1: 'swing', s2: 'swing', d1: 'day', d2: 'day'});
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
  for(const text of ['{', '[]', 'null', '{"s1":"night"}', '{"s1":7}', '{"lastSyncAt":"x"}', '{"lastSyncAt":5}',
    '{"ledger":5}', '{"ledger":{"lines":-1,"sha256":"x"}}', '{"heldBack":{}}', '{"heldBack":[5]}',
    '{"laggingOrders":{}}', '{"laggingOrders":[{"id":7}]}', '{"dropped":[5]}', '{"dropped":[{"key":7}]}',
    '{"oldCursor":5}', '{"oldCursor":{"fills":"x","orders":null}}']) {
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
  await view.submitOrder({symbol: 'SPY', side: 'sell', qty: 2, limitPrice: 600, clientOrderId: 'swg-c8-exit-0'});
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
    assert.equal((await view.getPositions())[0].qty_available, available);
    /* eslint-enable no-await-in-loop */
  }
});

test('a held-back sell that may be this agent\'s is not sellable again', async () => {
  const broker = shared({
    fills: [...shared().state.fills, activity('a8', 'unknown', 'sell', '1', '610', {transaction_time: '2026-11-24T15:00:00Z'})],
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

// ---------------------------------------------------------------- lagging fills

/**
 * @description attack3: swing sold 3 and day bought 3 more; neither activity has appeared yet.
 * @returns {FixtureBroker} broker
 */
const lagging = () => new FixtureBroker({
  orders: [
    order('s1', 'swg-a-entry-0', {qty: '3', filled_qty: '3'}),
    order('d1', 'day-a-entry-0', {qty: '3', filled_qty: '3'}),
    order('s2', 'swg-b-exit-0', {side: 'sell', qty: '3', filled_qty: '3', submitted_at: '2026-11-24T15:59:00Z'}),
    order('d2', 'day-b-entry-0', {qty: '3', filled_qty: '3', submitted_at: '2026-11-24T15:59:00Z'}),
  ],
  fills: [activity('a1', 's1', 'buy', '3', '600'), activity('a2', 'd1', 'buy', '3', '600')],
  positions: [position('SPY', '6')],
});

test('a filled sell whose activity has not appeared is not sellable again, even to a new process', async () => {
  const broker = lagging();
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(await held(view), ['3', '0']);
  // As buildSnapshot reads: in parallel, with a slow order list.
  const list = broker.getOrdersSince.bind(broker);
  broker.getOrdersSince = async (...args) => {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    return list(...args);
  };
  const other = viewOf(broker).view;
  await other.sync({persist: false});
  const reads = [other.getPositions(), other.getOpenOrders(), other.getOrdersSince(new Date(0))];
  const [positions] = await Promise.all(reads);
  assert.equal(positions[0].qty_available, '0');
  // The owner holding shares too changes nothing.
  broker.state.positions = [position('SPY', '9')];
  assert.deepEqual(await held(other), ['3', '0']);
  // Once the activity appears the position itself shrinks.
  broker.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-11-24T15:59:30Z'}));
  await view.sync({persist: true});
  assert.equal(await held(view), null);
});

test('a partly filled own sell reserves what filled unseen and what may still fill, once', async () => {
  const sell = over => order('s8', 'swg-c8-exit-0', {side: 'sell', qty: '2', submitted_at: '2026-11-24T15:00:00Z', status: 'partially_filled', filled_qty: '0.5', ...over});
  for(const [over, fills, available] of [
    [{}, [], '1'],
    [{}, ['0.25'], '1'],
    [{}, ['0.5'], '1'],
    [{status: 'canceled'}, [], '2.5'],
    [{status: 'canceled'}, ['0.5'], '2.5'],
    [{status: 'canceled', filled_qty: 'x'}, [], '0'],
    [{status: 'expired', filled_qty: '0'}, [], '3'],
  ]) {
    const broker = shared();
    const open = sell(over);
    broker.state.orders.push(open);
    if(open.status === 'partially_filled') {
      broker.state.openOrders.push(open);
    }
    fills.forEach((q, i) => broker.state.fills.push(activity(`p${i}`, 's8', 'sell', q, '610', {transaction_time: '2026-11-24T15:01:00Z'})));
    const {view} = viewOf(broker);
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    // eslint-disable-next-line no-await-in-loop
    const [p] = await view.getPositions();
    assert.equal(p.qty_available, available, JSON.stringify([over, fills]));
  }
});

test('sync reads the orders, from a day before its lookback, before it reads the fills; and needs them', async () => {
  const broker = shared();
  const calls = [];
  for(const name of ['getOpenOrders', 'getOrdersSince', 'getFillActivitiesSince']) {
    const real = broker[name].bind(broker);
    broker[name] = async (...args) => {
      calls.push([name, args[0] && args[0].toISOString()]);
      const rows = await real(...args);
      calls.push([`${name} done`]);
      return rows;
    };
  }
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(calls.map(c => c[0]), ['getOpenOrders', 'getOrdersSince', 'getOpenOrders done', 'getOrdersSince done',
    'getFillActivitiesSince', 'getFillActivitiesSince done']);
  assert.equal(calls[1][1], '2026-11-18T05:00:00.000Z');
  broker.getOrdersSince = async () => {
    throw new Error('orders down');
  };
  await assert.rejects(view.sync({persist: true}), /orders down/);
  await assert.rejects(view.getPositions(), /sync/);
});

test('lagging fills are listed, so a lagging buy is not extra and a lagging sell is not short', async () => {
  const broker = lagging();
  const views = {swing: viewOf(broker, 'swing').view, day: viewOf(broker, 'day').view};
  await views.swing.sync({persist: true});
  await views.day.sync({persist: true});
  assert.deepEqual(views.swing.lagging(), {SPY: {buy: '0', sell: '3'}});
  assert.deepEqual(views.day.lagging(), {SPY: {buy: '3', sell: '0'}});
  const check = (alpaca, withLag = true) => checkAccount({
    alpacaPositions: [position('SPY', alpaca)],
    books: {swing: views.swing.book(), day: views.day.book()},
    lagging: withLag ? {swing: views.swing.lagging(), day: views.day.lagging()} : undefined,
    unattributed: null,
  }).symbols[0].status;
  assert.equal(check('6'), 'ok');
  broker.state.orders.pop(); // day's buy never happened
  views.day = viewOf(broker, 'day').view;
  await views.day.sync({persist: true});
  assert.equal(check('3'), 'ok');
  assert.equal(check('3', false), 'short');
  assert.equal(check('6'), 'extra');
  // A sell that is in the ledger before its buy is: the lagging buy is what is left of it.
  const early = new FixtureBroker({
    orders: [
      order('s1', 'swg-a-entry-0', {qty: '5', filled_qty: '5'}),
      order('s2', 'swg-b-exit-0', {side: 'sell', qty: '3', filled_qty: '3'}),
    ],
    fills: [activity('a2', 's2', 'sell', '3', '600')],
  });
  const ahead = viewOf(early).view;
  await ahead.sync({persist: true});
  assert.deepEqual(ahead.lagging(), {SPY: {buy: '2', sell: '0'}});
  // A first buy of a symbol: no position yet, but not extra.
  const first = new FixtureBroker({orders: [order('s1', 'swg-a-entry-0', {qty: '2', filled_qty: '2', symbol: 'QQQ'})], positions: [position('QQQ', '2')]});
  const {view} = viewOf(first);
  await view.sync({persist: true});
  assert.deepEqual(view.book(), {});
  assert.deepEqual(view.lagging(), {QQQ: {buy: '2', sell: '0'}});
  // Orders from before the sleeve, and fully applied ones, do not lag; an unreadable one is unknown.
  for(const [over, want] of [
    [{submitted_at: '2026-11-18T15:00:00Z'}, {}],
    [{filled_qty: '0'}, {}],
    [{filled_qty: 'x'}, {QQQ: null}],
    [{symbol: null}, null],
  ]) {
    const orders = [{...first.state.orders[0], ...over}];
    const one = viewOf(new FixtureBroker({orders, positions: []})).view;
    // eslint-disable-next-line no-await-in-loop
    await one.sync({persist: true});
    assert.deepEqual(one.lagging(), want);
  }
});

// ---------------------------------------------------------------- sells that cannot be read

test('own or unknown sells that cannot be read leave nothing sellable', async () => {
  const own = order('s8', 'swg-c8-exit-0', {side: 'sell', qty: '3', filled_qty: '3', submitted_at: '2026-11-01T15:00:00Z'});
  const at = {transaction_time: '2026-11-24T15:00:00Z'};
  const cases = {
    'own, sell_short': [[own], activity('a8', 's8', 'sell_short', '3', '610', at)],
    'own, no side': [[own], activity('a8', 's8', null, '3', '610', at)],
    'own, no symbol': [[own], activity('a8', 's8', 'sell', '3', '610', {...at, symbol: null})],
    'own, no quantity': [[own], activity('a8', 's8', 'sell', 'x', '610', at)],
    'own, no time': [[own], activity('a8', 's8', 'sell', '3', '610', {transaction_time: 'x'})],
    'unknown, no quantity': [[], activity('a8', 's8', 'sell', 'x', '610', at)],
    'unknown, no side': [[], activity('a8', 's8', '?', '3', '610', at)],
    'unknown, no symbol': [[], activity('a8', 's8', 'sell', '3', '610', {...at, symbol: 7})],
    'unknown, no time': [[], activity('a8', 's8', 'sell', '3', '610', {transaction_time: 'x'})],
  };
  for(const [name, [orders, bad]] of Object.entries(cases)) {
    for(const isListed of [true, false]) {
      const base = shared();
      const broker = shared({orders: [...base.state.orders, ...orders], fills: [...base.state.fills, bad], positions: [position('SPY', '6')]});
      const {view} = viewOf(isListed ? broker : unlisted(broker));
      // eslint-disable-next-line no-await-in-loop
      await view.sync({persist: true});
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await held(view), ['3', '0'], `${name}, ${isListed ? '' : 'not '}listed`);
    }
  }
  // A buy, or the other agent's or the owner's fill, reserves nothing.
  for(const [orderId, side] of [['s8', 'buy'], ['d1', 'sell'], ['d1', null], ['m1', 'sell']]) {
    const base = shared();
    const broker = shared({
      orders: [...base.state.orders, order('m1', 'mine')],
      fills: [...base.state.fills, activity('a8', orderId, side, 'x', '610', at)],
    });
    const {view} = viewOf(broker);
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await held(view), ['3', '3'], `${orderId} ${side}`);
  }
});

test('nothing is sellable while a symbol is inconsistent, whatever was bought since', async () => {
  const broker = shared({
    orders: [order('s1', 'swg-a-entry-0'), order('s2', 'swg-b-exit-0', {side: 'sell'}), order('s3', 'swg-c-entry-0')],
    fills: [
      activity('a1', 's1', 'buy', '1', '600'),
      activity('a2', 's2', 'sell', '2', '600', {transaction_time: '2026-11-20T15:01:00Z'}),
      activity('a3', 's3', 'buy', '5', '600', {transaction_time: '2026-11-20T15:02:00Z'}),
    ],
    positions: [position('SPY', '10')],
  });
  const {view, dir} = viewOf(broker);
  await view.sync({persist: true});
  assert.deepEqual(view.inconsistentSymbols(), ['SPY']);
  assert.deepEqual(await held(view), ['5', '0']);
  // The owner settles it: the missing share is booked before the sale.
  appendFill(dir, {
    v: 1,
    type: 'adjustment',
    id: 'adj-1',
    agent: 'swing',
    symbol: 'SPY',
    side: 'buy',
    qty: '1',
    price: '600',
    time: '2026-11-20T15:00:30Z',
    reason: 'missed buy',
  });
  await view.sync({persist: true});
  assert.deepEqual(await held(view), ['5', '5']);
});

// ---------------------------------------------------------------- submits with no usable answer

const approvedSell = (over = {}) => ({symbol: 'SPY', side: 'sell', qty: 2, limitPrice: 600, clientOrderId: 'swg-c8-exit-0', ...over});

test('a sell whose submit has no usable answer is reserved until its order is seen', async () => {
  const reply = order('s8', 'swg-c8-exit-0', {side: 'sell', status: 'new', qty: '2', submitted_at: '2026-11-24T15:59:00Z'});
  const failures = [new Error('timeout'), new BrokerError('busy', 503), new BrokerError('slow', 408), new BrokerError('rate', 429),
    Object.assign(new BrokerError('client_order_id must be unique', 422), {mayHaveArrived: true})];
  const answers = [null, undefined, {}, 'ok', {id: 's8'}, {...reply, id: 's77', client_order_id: 'web-1'}, {...reply, id: 7},
    {...reply, side: 'buy'}];
  for(const answer of [...failures, ...answers]) {
    const broker = shared();
    const {view} = viewOf(broker);
    const submit = async () => {
      if(answer instanceof Error) {
        throw answer;
      }
      return answer;
    };
    broker.submitOrder = submit;
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    if(answer instanceof Error) {
      await assert.rejects(view.submitOrder(approvedSell()), answer);
    } else {
      assert.deepEqual(await view.submitOrder(approvedSell()), answer);
    }
    assert.deepEqual(await held(view), ['3', '1'], String(answer));
    // A sync that still does not see it changes nothing.
    await view.sync({persist: true});
    assert.deepEqual(await held(view), ['3', '1'], String(answer));
    // Then it does, and it had been rejected: free again.
    broker.state.orders.push({...reply, status: 'rejected'});
    await view.sync({persist: true});
    assert.deepEqual(await held(view), ['3', '3'], String(answer));
    /* eslint-enable no-await-in-loop */
  }
});

test('a definitive rejection reserves nothing, and an unknown quantity reserves everything', async () => {
  for(const status of [400, 401, 403, 404, 422]) {
    const broker = shared();
    const {view} = viewOf(broker);
    broker.submitOrder = async () => {
      throw new BrokerError('no', status);
    };
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    await assert.rejects(view.submitOrder(approvedSell()));
    assert.deepEqual(await held(view), ['3', '3'], String(status));
    /* eslint-enable no-await-in-loop */
  }
  for(const approved of [approvedSell({qty: NaN}), approvedSell({qty: '2'}), approvedSell({symbol: null}), approvedSell({side: undefined, qty: 0}), undefined]) {
    const broker = shared();
    const {view} = viewOf(broker);
    broker.submitOrder = async () => {
      throw new Error('timeout');
    };
    /* eslint-disable no-await-in-loop */
    await view.sync({persist: true});
    await assert.rejects(view.submitOrder(approved));
    assert.deepEqual(await held(view), ['3', '0'], JSON.stringify(approved));
    /* eslint-enable no-await-in-loop */
  }
  const broker = shared();
  const {view} = viewOf(broker);
  broker.submitOrder = async () => {
    throw new Error('timeout');
  };
  await view.sync({persist: true});
  await assert.rejects(view.submitOrder(approvedSell({side: 'buy', clientOrderId: 'swg-c8-entry-0'})));
  await assert.rejects(view.submitOrder(approvedSell({symbol: 'QQQ', clientOrderId: 'swg-c9-exit-0'})));
  assert.deepEqual(await held(view), ['3', '3']);
});

// ---------------------------------------------------------------- fills that never appear

const DAYS = ['24', '25', '26', '27', '28', '29', '30'].map(d => `2026-11-${d}`).concat(['2026-12-01', '2026-12-10', '2027-02-24']);

/**
 * @description One persisted sync of a fresh view on a date.
 * @param {Object} broker Broker.
 * @param {string} dir State directory.
 * @param {string} date YYYY-MM-DD.
 * @param {string} [id] Agent id.
 * @param {Object} [opts] sync options.
 * @returns {Promise<Object>} {view, journal}
 */
async function runOn(broker, dir, date, id = 'swing', opts = {persist: true}) {
  const out = viewOf(broker, id, {stateDir: dir, now: () => new Date(`${date}T16:00:00Z`)});
  await out.view.sync(opts);
  return out;
}

test('agent against agent: a sell whose activity never appears is never sellable again', async () => {
  const broker = lagging();
  const dirs = {swing: stateDir(), day: stateDir()};
  for(const date of DAYS) {
    /* eslint-disable no-await-in-loop */
    const {view: swing} = await runOn(broker, dirs.swing, date, 'swing');
    const {view: day} = await runOn(broker, dirs.day, date, 'day');
    assert.deepEqual(await held(swing), ['3', '0'], date);
    assert.deepEqual(await held(day), ['3', '3'], date);
    assert.deepEqual(swing.lagging(), {SPY: {buy: '0', sell: '3'}}, date);
    assert.deepEqual(day.lagging(), {SPY: {buy: '3', sell: '0'}}, date);
    const check = checkAccount({
      alpacaPositions: broker.state.positions,
      books: {swing: swing.book(), day: day.book()},
      lagging: {swing: swing.lagging(), day: day.lagging()},
    });
    assert.equal(check.symbols[0].status, 'ok', date);
    // A dry run knows it too, and writes nothing.
    const before = contents(dirs.swing);
    const {view: dry} = await runOn(broker, dirs.swing, date, 'swing', {persist: false});
    assert.deepEqual(await held(dry), ['3', '0'], date);
    assert.deepEqual(contents(dirs.swing), before);
    /* eslint-enable no-await-in-loop */
  }
});

test('agent against owner: the same, and the account check stays extra', async () => {
  const broker = lagging();
  broker.state.orders = broker.state.orders.filter(o => o.id === 's1' || o.id === 's2');
  broker.state.positions = [position('SPY', '3')];
  const dir = stateDir();
  for(const date of DAYS) {
    // eslint-disable-next-line no-await-in-loop
    const {view, journal} = await runOn(broker, dir, date);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await held(view), ['3', '0'], date);
    const check = checkAccount({
      alpacaPositions: broker.state.positions,
      books: {swing: view.book(), day: {}},
      lagging: {swing: view.lagging(), day: {}},
    });
    assert.equal(check.symbols[0].status, 'extra', date);
    // Journaled once it is more than a day old.
    assert.equal(journal.of('fills_missing').length, date === '2026-11-24' ? 0 : 1, date);
  }
});

test('an activity that appears weeks late is read, applied once, and ends the reserve', async () => {
  const broker = lagging();
  const dir = stateDir();
  for(const date of DAYS.slice(0, 9)) {
    // eslint-disable-next-line no-await-in-loop
    await runOn(broker, dir, date);
  }
  assert.equal(readCacheFile(dir).laggingOrders.length, 1);
  broker.state.fills.push(activity('a3', 's2', 'sell', '1', '610', {transaction_time: '2026-11-24T16:30:00Z'}));
  const {view} = await runOn(broker, dir, '2026-12-11');
  assert.deepEqual(await held(view), ['2', '0']);
  broker.state.fills.push(activity('a4', 's2', 'sell', '2', '610', {transaction_time: '2026-11-25T20:30:00Z'}));
  for(const date of ['2026-12-12', '2026-12-13']) {
    // eslint-disable-next-line no-await-in-loop
    const done = await runOn(broker, dir, date);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await held(done.view), null);
    assert.deepEqual(done.view.lagging(), {});
    assert.deepEqual(readCacheFile(dir).laggingOrders, []);
  }
  assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1', 'a3', 'a4']);
});

test('an order still open at the last sync is not forgotten by a long pause', async () => {
  const open = order('s8', 'swg-c8-exit-0', {side: 'sell', qty: '3', status: 'new', submitted_at: '2026-11-20T23:00:00Z'});
  const broker = shared({openOrders: [open]});
  broker.state.orders.push(open);
  const dir = stateDir();
  await runOn(broker, dir, '2026-11-23');
  // It fills on Monday; nothing runs until December, when the order list no longer reaches it.
  broker.state.openOrders = [];
  Object.assign(open, {status: 'filled', filled_qty: '3'});
  broker.state.positions = [position('SPY', '3')];
  const {view} = await runOn(broker, dir, '2026-12-10');
  assert.deepEqual(await held(view), ['3', '0']);
  // Not even when it cannot be read.
  const other = stateDir();
  Object.assign(open, {status: 'new', filled_qty: '0'});
  broker.state.openOrders = [open];
  await runOn(broker, other, '2026-11-23');
  broker.state.openOrders = [];
  broker.state.orders = broker.state.orders.filter(o => o !== open);
  const blind = await runOn(broker, other, '2026-12-10');
  assert.deepEqual(await held(blind.view), ['3', '0']);
});

test('an adjustment that names the order settles it, and a late fill of it is not counted again', async () => {
  const broker = lagging();
  const dir = stateDir();
  const adjust = (id, qty) => appendFill(dir, {
    v: 1,
    type: 'adjustment',
    id,
    agent: 'swing',
    symbol: 'SPY',
    side: 'sell',
    qty,
    price: '610',
    time: '2026-11-24T16:30:00Z',
    reason: 'activity never appeared',
    orderId: 's2',
  });
  await runOn(broker, dir, '2026-11-24');
  adjust('adj-1', '2');
  const part = await runOn(broker, dir, '2026-11-30');
  assert.deepEqual(await held(part.view), ['1', '0']);
  assert.deepEqual(part.view.lagging(), {SPY: {buy: '0', sell: '1'}});
  adjust('adj-2', '1');
  const all = await runOn(broker, dir, '2026-12-01');
  assert.equal(await held(all.view), null);
  assert.deepEqual(all.view.lagging(), {});
  assert.deepEqual(readCacheFile(dir).laggingOrders, []);
  // The activity turns up after all (in a full rebuild, say).
  broker.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-11-24T15:59:30Z'}));
  fs.rmSync(path.join(dir, 'order-agent.json'));
  const late = await runOn(broker, dir, '2026-12-02');
  assert.equal(await held(late.view), null);
  assert.deepEqual(late.view.inconsistentSymbols(), []);
  assert.deepEqual(readLedger(dir).map(l => l.fillId || l.id), ['a1', 'adj-1', 'adj-2']);
  assert.equal(late.journal.of('fill_covered_by_adjustment').length, 1);
  assert.deepEqual(await late.view.getFillActivitiesSince(new Date(0)).then(l => l.map(f => f.id)), ['a1']);
});

test('an adjustment settles an order whose filled quantity cannot be read', async () => {
  const broker = lagging();
  broker.state.orders.find(o => o.id === 's2').filled_qty = 'x';
  const dir = stateDir();
  const {view} = await runOn(broker, dir, '2026-11-24');
  assert.deepEqual([await held(view), view.lagging()], [['3', '0'], {SPY: null}]);
  appendFill(dir, {
    v: 1,
    type: 'adjustment',
    id: 'adj-1',
    agent: 'swing',
    symbol: 'SPY',
    side: 'sell',
    qty: '2',
    price: '0',
    time: '2026-11-24T16:30:00Z',
    reason: 'settled',
    orderId: 's2',
  });
  const after = await runOn(broker, dir, '2026-11-25');
  assert.deepEqual([await held(after.view), after.view.lagging()], [['1', '1'], {}]);
});

test('lagging orders survive a crash between append and cache, and a lost cache', async () => {
  const broker = lagging();
  const dir = stateDir();
  await runOn(broker, dir, '2026-11-24');
  const stale = fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8');
  broker.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-11-24T15:59:30Z'}));
  await runOn(broker, dir, '2026-11-25');
  fs.writeFileSync(path.join(dir, 'order-agent.json'), stale);
  const {view} = await runOn(broker, dir, '2026-12-05');
  assert.equal(await held(view), null);
  assert.deepEqual(view.lagging(), {});
  const lost = lagging();
  const other = stateDir();
  await runOn(lost, other, '2026-11-24');
  fs.rmSync(path.join(other, 'order-agent.json'));
  assert.deepEqual(await held((await runOn(lost, other, '2026-12-10')).view), ['3', '0']);
});

// ---------------------------------------------------------------- what held-back rows may block

/**
 * @description Swing owns 3 SPY and 3 QQQ, and one bad row turns up.
 * @param {*} row Activity.
 * @param {Object[]} [orders] More orders.
 * @returns {FixtureBroker} broker
 */
const withRow = (row, orders = []) => new FixtureBroker({
  orders: [
    order('s1', 'swg-a-entry-0', {qty: '3', filled_qty: '3'}),
    order('q1', 'swg-b-entry-0', {symbol: 'QQQ', qty: '3', filled_qty: '3'}),
    ...orders,
  ],
  fills: [activity('a1', 's1', 'buy', '3', '600'), activity('a2', 'q1', 'buy', '3', '500', {symbol: 'QQQ'}), row],
  positions: [position('SPY', '6'), position('QQQ', '6')],
});

/**
 * @description Sellable [SPY, QQQ].
 * @param {Object} view View.
 * @returns {Promise<string[]>} quantities
 */
const sellable = async view => [(await held(view))[1], (await held(view, 'QQQ'))[1]];

test('a row with no order id and no symbol blocks no sell, and flags that all buys must stop', async () => {
  for(const row of [
    {id: 'g1', price: '1', transaction_time: '2026-11-24T15:00:00Z'},
    activity('g1', null, 'sell', '1', '1', {symbol: null, transaction_time: '2026-11-24T15:00:00Z'}),
    activity('g1', null, 'sell', 'x', '1', {symbol: 5, transaction_time: 'x'}),
  ]) {
    const broker = withRow(row);
    const dir = stateDir();
    for(const date of ['2026-11-24', '2026-11-26', '2027-02-24']) {
      // eslint-disable-next-line no-await-in-loop
      const {view, journal} = await runOn(broker, dir, date);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await sellable(view), ['3', '3']);
      assert.deepEqual(view.heldBackFills().map(h => [h.fillId, h.stopsAllBuys]), [['g1', true]]);
      assert.equal(journal.of('fill_held_back').length, 1);
      assert.equal(journal.of('fill_held_back')[0].stopsAllBuys, true);
      broker.state.fills = broker.state.fills.filter(f => f.id !== 'g1');
    }
  }
});

test('a row with a symbol but no order id blocks that symbol only, while an own order in it lags', async () => {
  const row = activity('g1', null, 'sell', '1', '1', {transaction_time: '2026-11-24T15:00:00Z'});
  const late = order('s2', 'swg-c-add-0', {qty: '2', filled_qty: '2', submitted_at: '2026-11-24T14:00:00Z'});
  const calm = await runOn(withRow(row), stateDir(), '2026-11-24');
  assert.deepEqual(await sellable(calm.view), ['3', '3']);
  assert.deepEqual(calm.view.heldBackFills().map(h => [h.symbol, h.stopsAllBuys]), [['SPY', false]]);
  const broker = withRow(row, [late]);
  const dir = stateDir();
  for(const date of ['2026-11-24', '2026-11-30', '2027-02-24']) {
    // eslint-disable-next-line no-await-in-loop
    const {view} = await runOn(broker, dir, date);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await sellable(view), ['0', '3'], date);
  }
  broker.state.fills.push(activity('a3', 's2', 'buy', '2', '600', {transaction_time: '2026-11-24T14:30:00Z'}));
  const {view} = await runOn(broker, dir, '2027-02-25');
  assert.deepEqual(await sellable(view), ['5', '3']);
  assert.deepEqual(view.heldBackFills().map(h => h.fillId), ['g1']);
  // Lag in another symbol, or a row that is a buy, blocks nothing.
  const elsewhere = await runOn(withRow({...row, symbol: 'QQQ'}, [late]), stateDir(), '2026-11-24');
  assert.deepEqual(await sellable(elsewhere.view), ['3', '3']);
  const buy = await runOn(withRow({...row, side: 'buy'}, [late]), stateDir(), '2026-11-24');
  assert.deepEqual(await sellable(buy.view), ['3', '3']);
});

test('a row whose order cannot be resolved blocks for a day, then until the order list shows it is not ours', async () => {
  const row = over => activity('g1', 'gone', 'sell', '1', '1', {transaction_time: '2026-11-24T15:00:00Z', ...over});
  for(const [over, blocked] of [[{}, ['2', '3']], [{qty: 'x'}, ['0', '3']], [{symbol: null}, ['2', '2']], [{symbol: null, qty: 'x'}, ['0', '0']]]) {
    const broker = withRow(row(over));
    const dir = stateDir();
    const go = async (date) => {
      const {view} = await runOn(broker, dir, date);
      assert.deepEqual(view.heldBackFills().map(h => [h.fillId, h.owner, h.stopsAllBuys]), [['g1', null, 'symbol' in over]]);
      assert.equal('gone' in readCacheFile(dir), false, 'never cached as none');
      return sellable(view);
    };
    /* eslint-disable no-await-in-loop */
    assert.deepEqual(await go('2026-11-24'), blocked);
    assert.deepEqual(await go('2026-11-25'), ['3', '3']);
    broker.state.fills = broker.state.fills.filter(f => f.id !== 'g1');
    assert.deepEqual(await go('2026-12-20'), ['3', '3']);
    /* eslint-enable no-await-in-loop */
  }
});

test('an unresolved row keeps its block while its time, or the order list, cannot be relied on', async () => {
  const row = over => activity('g1', 'gone', 'sell', '1', '1', {transaction_time: '2026-11-24T15:00:00Z', ...over});
  const spy = async (broker, dir, date) => (await held((await runOn(broker, dir, date)).view))[1];
  // No readable time.
  const timeless = stateDir();
  for(const date of ['2026-11-24', '2026-11-30', '2027-02-24']) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await spy(withRow(row({transaction_time: 'x'})), timeless, date), '2', date);
  }
  // A malformed order in the list could be it.
  const odd = withRow(row(), [{id: 'gone', submitted_at: '2026-11-24T14:00:00Z'}]);
  const oddDir = stateDir();
  assert.equal(await spy(odd, oddDir, '2026-11-26'), '2');
  odd.state.orders.pop();
  assert.equal(await spy(odd, oddDir, '2026-11-27'), '3');
  // The history around the row cannot be read (the routine list can): blocked until it can.
  const dark = withRow(row());
  const list = dark.getOrdersSince.bind(dark);
  let isDark = true;
  dark.getOrdersSince = async (after, until) => {
    if(isDark && until) {
      throw new Error('history down');
    }
    return list(after, until);
  };
  const darkDir = stateDir();
  assert.equal(await spy(dark, darkDir, '2026-11-24'), '2');
  for(const date of ['2026-11-28', '2026-12-10']) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await spy(dark, darkDir, date), '2', date);
  }
  isDark = false;
  assert.equal(await spy(dark, darkDir, '2026-12-11'), '3');
});

test('an unresolved row that turns out to be ours in the order history counts, whenever that is', async () => {
  const row = activity('g1', 'late', 'sell', '1', '610', {transaction_time: '2026-11-24T15:00:00Z'});
  const broker = withRow(row);
  const dir = stateDir();
  await runOn(broker, dir, '2026-11-24');
  await runOn(broker, dir, '2026-11-26');
  // Queued over a weekend: submitted four days before it filled.
  broker.state.orders.push(order('late', 'swg-z-exit-0', {
    side: 'sell',
    qty: '1',
    filled_qty: '1',
    submitted_at: '2026-11-20T22:00:00Z',
  }));
  const {view} = await runOn(broker, dir, '2026-12-20');
  assert.deepEqual(await held(view), ['2', '2']);
  assert.deepEqual(view.heldBackFills(), []);
  // Found by the order history alone, with lookups failing.
  const bigger = {...broker.state.orders.find(o => o.id === 'late'), qty: '2', filled_qty: '2'};
  const blind = withRow(row, [bigger]);
  blind.getOrder = async () => {
    throw new Error('down');
  };
  const list = blind.getOrdersSince.bind(blind);
  blind.getOrdersSince = async (after, until) => (until ? list(after, until) : []);
  const blindDir = stateDir();
  await runOn(blind, blindDir, '2026-11-24');
  const found = await runOn(blind, blindDir, '2026-12-20');
  // What that order filled beyond the row is known from then on, too.
  assert.deepEqual(await held(found.view), ['2', '1']);
  assert.deepEqual(found.view.lagging(), {SPY: {buy: '0', sell: '1'}});
});

test('dropHeldBack removes one row for good, journals it, and needs a persisted sync', async () => {
  const row = activity('g1', 'gone', 'sell', 'x', '1', {transaction_time: 'x'});
  const broker = withRow(row);
  const dir = stateDir();
  const never = viewOf(broker, 'swing', {stateDir: dir}).view;
  assert.throws(() => never.dropHeldBack({fillId: 'g1', reason: 'r'}), /sync/);
  const dry = await runOn(broker, dir, '2026-11-24', 'swing', {persist: false});
  const before = contents(dir);
  assert.throws(() => dry.view.dropHeldBack({fillId: 'g1', reason: 'r'}), /persist/);
  assert.deepEqual(contents(dir), before);
  const {view, journal} = await runOn(broker, dir, '2026-11-24');
  assert.deepEqual(await sellable(view), ['0', '3']);
  for(const bad of [undefined, {}, {fillId: 'g1'}, {fillId: 'g1', reason: ''}, {fillId: 'a1', reason: 'r'}, {fillId: 'nope', reason: 'r'}]) {
    assert.throws(() => view.dropHeldBack(bad), /held back|reason/);
  }
  assert.equal(journal.of('fill_held_back_dropped').length, 0);
  view.dropHeldBack({fillId: 'g1', reason: 'not ours'});
  assert.deepEqual(journal.of('fill_held_back_dropped').map(e => [e.fillId, e.reason]), [['g1', 'not ours']]);
  assert.deepEqual(view.heldBackFills(), []);
  assert.deepEqual(await sellable(view), ['3', '3']);
  assert.throws(() => view.dropHeldBack({fillId: 'g1', reason: 'again'}), /held back/);
  await view.getFillActivitiesSince(new Date(0));
  assert.deepEqual(view.heldBackFills(), []);
  for(const date of ['2026-11-25', '2026-12-20']) {
    // eslint-disable-next-line no-await-in-loop
    const next = await runOn(broker, dir, date);
    assert.deepEqual(next.view.heldBackFills(), []);
    assert.equal(next.journal.of('fill_held_back').length, 0);
  }
  // Not applied either, even when it becomes readable and ours; its order then shows what is missing.
  broker.state.fills = [...broker.state.fills.slice(0, 2), activity('g1', 'gone', 'sell', '1', '610', {transaction_time: '2026-12-20T15:00:00Z'})];
  broker.state.orders.push(order('gone', 'swg-z-exit-0', {side: 'sell', qty: '1', filled_qty: '1', submitted_at: '2026-12-20T14:00:00Z'}));
  const last = await runOn(broker, dir, '2026-12-21');
  assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1', 'a2']);
  assert.deepEqual(await sellable(last.view), ['2', '3']);
  assert.deepEqual(last.view.lagging(), {SPY: {buy: '0', sell: '1'}});
});

test('an adjustment settles only an order of its own side and symbol, and a mismatch is journaled', async () => {
  const adjust = over => ({
    v: 1,
    type: 'adjustment',
    id: 'adj-1',
    agent: 'swing',
    symbol: 'SPY',
    side: 'sell',
    qty: '3',
    price: '1',
    time: '2026-11-24T16:30:00Z',
    reason: 'r',
    orderId: 's2',
    ...over,
  });
  for(const filled of ['3', 'x']) {
    for(const [over, orderOver, isSettled] of [
      [{}, {}, true],
      [{symbol: 'QQQ'}, {}, false],
      [{side: 'buy', id: 'adj-b'}, {}, false],
      [{symbol: 'QQQ', side: 'buy', id: 'adj-b'}, {}, false],
      [{}, {symbol: null}, true],
      [{side: 'buy'}, {symbol: null}, false],
    ]) {
      const broker = lagging();
      Object.assign(broker.state.orders.find(o => o.id === 's2'), {filled_qty: filled, ...orderOver});
      const dir = stateDir();
      const name = JSON.stringify([filled, over, orderOver]);
      /* eslint-disable no-await-in-loop */
      await runOn(broker, dir, '2026-11-24');
      if(over.symbol === 'QQQ' && over.side !== 'buy') {
        appendFill(dir, adjust({id: 'adj-0', symbol: 'QQQ', side: 'buy', orderId: undefined, time: '2026-11-24T16:00:00Z'}));
      }
      appendFill(dir, adjust(over));
      const {view, journal} = await runOn(broker, dir, '2026-11-25');
      const spy = await held(view);
      const lag = view.lagging();
      /* eslint-enable no-await-in-loop */
      if(isSettled) {
        assert.deepEqual([spy, lag], [null, {}], name);
      } else {
        assert.equal(spy[1], over.side === 'buy' && over.symbol !== 'QQQ' && filled === '3' && !('symbol' in orderOver) ? '3' : '0', name);
        assert.notDeepEqual(lag, {}, name);
      }
      const mismatch = journal.of('adjustment_mismatch').map(e => [e.id, e.orderId]);
      assert.deepEqual(mismatch, isSettled ? [] : [[over.id || 'adj-1', 's2']], name);
    }
  }
});

test('a fill is not skipped because of an adjustment for another symbol or side', async () => {
  for(const filled of ['3', 'x']) {
    const broker = lagging();
    broker.state.orders.find(o => o.id === 's2').filled_qty = filled;
    const dir = stateDir();
    /* eslint-disable no-await-in-loop */
    await runOn(broker, dir, '2026-11-24');
    appendFill(dir, {
      v: 1,
      type: 'adjustment',
      id: 'adj-1',
      agent: 'swing',
      symbol: 'QQQ',
      side: 'buy',
      qty: '3',
      price: '1',
      time: '2026-11-24T16:30:00Z',
      reason: 'r',
      orderId: 's2',
    });
    broker.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-11-24T15:59:30Z'}));
    const {view, journal} = await runOn(broker, dir, '2026-11-25');
    assert.equal(await held(view), null);
    assert.deepEqual(view.lagging(), filled === '3' ? {} : {SPY: null});
    assert.equal(journal.of('fill_covered_by_adjustment').length, 0);
    /* eslint-enable no-await-in-loop */
  }
});

test('a rejected order with no readable filled quantity filled nothing', async () => {
  for(const [status, filled, available] of [['rejected', null, '3'], ['rejected', 'x', '3'], ['rejected', undefined, '3'],
    ['rejected', '1', '2'], ['canceled', null, '0'], ['new', null, '0']]) {
    const broker = shared();
    broker.state.orders.push(order('s8', 'swg-c8-exit-0', {
      side: 'sell',
      qty: '3',
      status,
      filled_qty: filled,
      submitted_at: '2026-11-24T15:00:00Z',
    }));
    const {view} = viewOf(broker);
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await held(view))[1], available, `${status} ${filled}`);
  }
});

test('an order with no readable submitted time counts as old: journaled, and its fills looked for since the start', async () => {
  const broker = lagging();
  broker.state.orders.find(o => o.id === 's2').submitted_at = 'x';
  const dir = stateDir();
  for(const date of ['2026-11-24', '2026-12-10', '2027-02-24']) {
    // eslint-disable-next-line no-await-in-loop
    const {view, journal} = await runOn(broker, dir, date);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await held(view), ['3', '0'], date);
    assert.deepEqual(journal.of('fills_missing').map(e => e.orderId), ['s2'], date);
  }
  broker.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-12-29T15:59:30Z'}));
  const {view} = await runOn(broker, dir, '2027-02-25');
  assert.equal(await held(view), null);
  // However long the sleeve, a sync reads no more than 10 stretches, and gets through all of them.
  const long = lagging();
  Object.assign(long.state.orders.find(o => o.id === 's2'), {submitted_at: 'x'});
  long.state.fills[0].transaction_time = '2025-02-03T15:00:00Z';
  const old = stateDir({startDate: '2025-01-06'});
  await runOn(long, old, '2026-11-24');
  long.state.fills.push(activity('a3', 's2', 'sell', '3', '610', {transaction_time: '2026-10-30T15:59:30Z'}));
  let reads = 0;
  const read = long.getFillActivitiesSince.bind(long);
  long.getFillActivitiesSince = async (...args) => {
    reads += 1;
    return read(...args);
  };
  for(const date of ['2026-11-25', '2026-11-26', '2026-11-27']) {
    reads = 0;
    // eslint-disable-next-line no-await-in-loop
    await runOn(long, old, date);
    assert.ok(reads <= 11, `${reads} reads`);
  }
  assert.equal(await held((await runOn(long, old, '2026-11-28')).view), null);
});

test('more old stretches than a sync may read are read in turn, remembered only by a persisted sync', async () => {
  const dir = stateDir({startDate: '2026-01-05'});
  const at = (i, hours) => new Date(Date.parse('2026-01-06T15:00:00Z') + (i * 12 * DAY_MS) + (hours * 3600e3)).toISOString();
  const orders = Array.from({length: 25}, (_, i) =>
    order(`l${i}`, `swg-l${i}-entry-0`, {qty: '1', filled_qty: '1', submitted_at: at(i, 0)}));
  const broker = new FixtureBroker({orders, positions: [position('SPY', '25')]});
  const seen = [];
  const read = broker.getFillActivitiesSince.bind(broker);
  broker.getFillActivitiesSince = async (after, until) => {
    if(until) {
      seen.push(after.toISOString());
    }
    return read(after, until);
  };
  await runOn(broker, dir, '2026-11-24');
  const sync = async (opts) => {
    seen.length = 0;
    const {view} = await runOn(broker, dir, '2026-11-24', 'swing', opts);
    return [view, [...seen]];
  };
  const [, dryA] = await sync({persist: false});
  const [, dryB] = await sync({persist: false});
  assert.deepEqual(dryB, dryA);
  const all = new Set();
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const [, stretches] = await sync({persist: true});
    assert.equal(stretches.length, 10);
    stretches.forEach(x => all.add(x));
  }
  assert.equal(all.size, 25);
  // Whichever order's fill turns up, three syncs find it.
  for(const i of [24, 0, 12]) {
    broker.state.fills.push(activity(`late${i}`, `l${i}`, 'buy', '1', '600', {transaction_time: at(i, 1)}));
    for(let n = 0; n < 3; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sync({persist: true});
    }
    assert.ok(readLedger(dir).some(l => l.fillId === `late${i}`), String(i));
  }
});

test('an order list is proof only when it is not empty and has the orders of the fills around the row', async () => {
  const row = activity('g1', 'gone', 'sell', '1', '1', {transaction_time: '2026-11-24T15:00:00Z'});
  const spy = async (change) => {
    const broker = withRow(row);
    const dir = stateDir();
    await runOn(broker, dir, '2026-11-24');
    change(broker);
    const [, available] = await held((await runOn(broker, dir, '2026-11-26')).view);
    return available;
  };
  assert.equal(await spy(() => {}), '3');
  assert.equal(await spy(unlisted), '2');
  // It leaves out s1, whose fill (11-20) is in the ledger.
  assert.equal(await spy((b) => {
    b.state.orders = b.state.orders.filter(o => o.id !== 's1');
  }), '2');
  // An own order from long before says nothing about this list.
  const old = stateDir({startDate: '2026-10-01'});
  const broker = withRow(row);
  broker.state.orders[0].submitted_at = '2026-10-05T14:00:00Z';
  broker.state.fills[0].transaction_time = '2026-10-05T15:00:00Z';
  await runOn(broker, old, '2026-11-24');
  broker.state.orders = broker.state.orders.filter(o => o.id !== 's1');
  assert.equal((await held((await runOn(broker, old, '2026-11-26')).view))[1], '3');
  // But a list with nothing in it at all is no proof, even when no fill is known that it should show.
  const quiet = stateDir({startDate: '2026-10-01'});
  const still = withRow(row);
  still.state.fills.slice(0, 2).forEach(f => Object.assign(f, {transaction_time: '2026-10-05T15:00:00Z'}));
  await runOn(still, quiet, '2026-11-24');
  unlisted(still);
  assert.equal((await held((await runOn(still, quiet, '2026-11-26')).view))[1], '2');
});

// ---------------------------------------------------------------- refusals and budgets

test('a submit that was refused before it was sent reserves nothing', async () => {
  const paper = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'secretsecret'}, async () => {
    throw new Error('no request may be made');
  });
  const broker = shared();
  broker.submitOrder = approved => paper.submitOrder(approved);
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  await assert.rejects(view.submitOrder(approvedSell()), NotSentError);
  assert.deepEqual(await held(view), ['3', '3']);
  const fixture = viewOf(shared()).view;
  await fixture.sync({persist: true});
  await assert.rejects(fixture.submitOrder(approvedSell()), NotSentError);
  assert.deepEqual(await held(fixture), ['3', '3']);
  // The same words without the mark prove nothing.
  broker.submitOrder = async () => {
    throw new Error('refusing to submit an order that did not come from the risk gate');
  };
  await assert.rejects(view.submitOrder(approvedSell()));
  assert.deepEqual(await held(view), ['3', '1']);
});

test('re-reading open orders and looking up fills do not use up each other\'s lookups', async () => {
  const opens = Array.from({length: 30}, (_, i) => order(`p${i}`, `swg-p${i}-entry-0`, {status: 'new', symbol: 'QQQ'}));
  const broker = shared({openOrders: opens});
  const {view, dir} = viewOf(broker);
  await view.sync({persist: true});
  broker.state.openOrders = [];
  broker.state.orders.push(order('s3', 'swg-c3-add-0'));
  broker.state.fills.push(activity('a9', 's3', 'buy', '1', '600', {transaction_time: '2026-11-24T15:00:00Z'}));
  unlisted(broker);
  const real = broker.getOrder.bind(broker);
  const asked = [];
  broker.getOrder = async (id) => {
    asked.push(id);
    return real(id); // the open ones are gone: 404
  };
  await view.sync({persist: true});
  assert.ok(asked.includes('s3'));
  assert.equal(view.book().SPY.qty, '4');
  assert.deepEqual(asked.filter(id => id !== 's3'), ['p0', 'p1', 'p2']);
  assert.ok(dir);
});

// ---------------------------------------------------------------- bounded work

/**
 * @description A broker whose fills and orders are capped per read, like PaperBroker's 20 pages.
 * @param {Object[]} orders Orders.
 * @param {Object[]} fills Fills.
 * @param {number} cap Most rows one read returns.
 * @returns {FixtureBroker} broker, with `reads` counting the capped reads
 */
function capped(orders, fills, cap) {
  const broker = new FixtureBroker({orders, fills, positions: []});
  broker.reads = 0;
  for(const name of ['getOrdersSince', 'getFillActivitiesSince']) {
    const real = broker[name].bind(broker);
    broker[name] = async (...args) => {
      broker.reads += 1;
      const rows = await real(...args);
      if(rows.length > cap) {
        throw Object.assign(new Error('more than the cap'), {code: 'TOO_MANY_ROWS'});
      }
      return rows;
    };
  }
  return broker;
}

test('no sleeve length or fill count makes sync throw', async () => {
  const [orders, fills] = [[], []];
  const start = Date.parse('2026-01-06T15:00:00.000Z');
  for(let i = 0; i < 3000; i += 1) {
    // Bursts: 300 at a time, a second apart, several days between bursts, some on one instant.
    const at = new Date(start + (Math.floor(i / 300) * 30 * DAY_MS) + (Math.floor((i % 300) / 3) * 1000)).toISOString();
    orders.push(order(`o${i}`, i % 2 ? 'swg-c-entry-0' : 'day-c-entry-0', {filled_qty: '1', submitted_at: at}));
    fills.push(activity(`f${String(i).padStart(5, '0')}`, `o${i}`, 'buy', '1', '600', {transaction_time: at}));
  }
  const broker = capped(orders, fills, 100);
  broker.getOrder = async () => {
    throw new Error('no lookups needed');
  };
  const dir = stateDir({startDate: '2026-01-05'});
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '1500');
  assert.equal(readLedger(dir).length, 1500);
  assert.deepEqual(view.heldBackFills(), []);
  // The routine run afterwards reads only its lookback.
  broker.reads = 0;
  await view.sync({persist: true});
  assert.ok(broker.reads <= 2, `${broker.reads} reads`);
});

test('a fill exactly where two windows meet is read', async () => {
  const start = Date.parse('2026-01-05T05:00:00.000Z');
  const [orders, fills] = [[], []];
  for(let i = 1; i <= 10; i += 1) {
    for(const ms of [-2, -1, 0, 1]) {
      // The first window ends 30 days in; each later one starts and ends 1 ms earlier than the last would.
      const at = new Date(start + (i * 30 * DAY_MS) + ms - (i - 1)).toISOString();
      orders.push(order(`o${i}${ms}`, 'swg-c-entry-0', {submitted_at: at}));
      fills.push(activity(`f${i}${ms}`, `o${i}${ms}`, 'buy', '1', '600', {transaction_time: at}));
    }
  }
  for(const cap of [1000, 3]) {
    const broker = capped(orders, fills, cap);
    const {view} = viewOf(broker, 'swing', {stateDir: stateDir({startDate: '2026-01-05'})});
    // eslint-disable-next-line no-await-in-loop
    await view.sync({persist: true});
    assert.equal(view.book().SPY.qty, '40');
  }
});

test('more rows on one instant than can be read is an error, not a loop', async () => {
  const at = '2026-11-20T15:00:00.000Z';
  const fills = Array.from({length: 50}, (_, i) => activity(`f${i}`, 's1', 'buy', '1', '600', {transaction_time: at}));
  const broker = capped([order('s1', 'swg-c-entry-0')], fills, 10);
  await assert.rejects(viewOf(broker).view.sync({persist: true}), /more than the cap/);
  assert.ok(broker.reads < 200);
});

test('a year with an order that can never be read stays cheap, and its fill applies once when it can', async () => {
  const dir = stateDir({startDate: '2026-01-05'});
  const start = Date.parse('2026-01-06T15:00:00Z');
  const orders = [];
  const fills = [];
  const broker = capped(orders, fills, 60);
  const isLost = o => o.id === 'o3';
  const list = broker.getOrdersSince;
  broker.getOrdersSince = async (...args) => (await list(...args)).filter(o => !isLost(o));
  let lost = true;
  const get = broker.getOrder.bind(broker);
  let lookups = 0;
  broker.getOrder = async (id) => {
    lookups += 1;
    if(lost && id === 'o3') {
      throw new BrokerError('order not found', 404);
    }
    return get(id);
  };
  let t;
  const now = () => new Date(t);
  const run = async () => {
    const {view} = viewOf(broker, 'swing', {stateDir: dir, now});
    await view.sync({persist: true});
    return view;
  };
  for(let d = 0; d < 300; d += 1) {
    for(let i = 0; i < 2; i += 1) {
      const n = (d * 2) + i;
      const at = new Date(start + (d * DAY_MS) + (i * 1000)).toISOString();
      orders.push(order(`o${n}`, 'swg-c-entry-0', {filled_qty: '1', submitted_at: at}));
      fills.push(activity(`f${String(n).padStart(5, '0')}`, `o${n}`, 'buy', '1', '600', {transaction_time: at}));
    }
    broker.state.orders = orders;
    broker.state.fills = fills;
    t = start + (d * DAY_MS) + 3600e3;
    broker.reads = 0;
    lookups = 0;
    // eslint-disable-next-line no-await-in-loop
    const view = await run();
    if(d > 3) {
      assert.ok(broker.reads <= 4 && lookups <= 1, `day ${d}: ${broker.reads} reads, ${lookups} lookups`);
      assert.deepEqual(view.heldBackFills().map(h => [h.fillId, h.symbol, h.qty]), [['f00003', 'SPY', '1']], `day ${d}`);
      assert.equal(readCacheFile(dir).lastSyncAt, now().toISOString());
    }
  }
  assert.equal((await run()).book().SPY.qty, '599');
  lost = false;
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const view = await run();
    assert.equal(view.book().SPY.qty, '600');
    assert.deepEqual(view.heldBackFills(), []);
    assert.deepEqual(readCacheFile(dir).heldBack, []);
  }
  assert.equal(readLedger(dir).filter(l => l.fillId === 'f00003').length, 1);
});

test('a held-back fill that is in the ledger already (a crash before the cache was written) applies once', async () => {
  const dir = stateDir();
  const broker = unlisted(shared());
  const get = broker.getOrder.bind(broker);
  broker.getOrder = async () => {
    throw new Error('down');
  };
  const first = viewOf(broker, 'swing', {stateDir: dir});
  await first.view.sync({persist: true});
  const stale = fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8');
  assert.ok(readCacheFile(dir).heldBack.length >= 2);
  broker.getOrder = get;
  await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  const ledger = contents(dir)['ledger.jsonl'];
  fs.writeFileSync(path.join(dir, 'order-agent.json'), stale);
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.equal(contents(dir)['ledger.jsonl'], ledger);
  assert.equal(view.book().SPY.qty, '3');
  assert.deepEqual(readCacheFile(dir).heldBack, []);
});

test('a fill held back because its copies differ stays held back when Alpaca stops returning it', async () => {
  const dir = stateDir();
  const pair = ['1', '2'].map(q => activity('x1', 's1', 'buy', q, '600'));
  const broker = shared({fills: pair});
  await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  broker.state.fills = [];
  const gone = viewOf(broker, 'swing', {stateDir: dir}).view;
  await gone.sync({persist: true});
  assert.deepEqual(gone.book(), {});
  assert.deepEqual(gone.heldBackFills().map(h => h.fillId), ['x1']);
  // Alpaca settles on one: that one is applied.
  broker.state.fills = [pair[1]];
  const settled = viewOf(broker, 'swing', {stateDir: dir}).view;
  await settled.sync({persist: true});
  assert.equal(settled.book().SPY.qty, '2');
  assert.deepEqual(settled.heldBackFills(), []);
});

test('a malformed own row is kept as held back past the lookback, and goes once its order is fully in the ledger', async () => {
  const dir = stateDir({startDate: '2026-10-01'});
  const at = {submitted_at: '2026-10-05T14:59:00Z'};
  const row = over => activity('a8', 's8', 'sell', '1', '610', {transaction_time: '2026-10-06T15:00:00Z', ...over});
  const broker = shared({
    orders: [order('s1', 'swg-a-entry-0', {...at, qty: '3', filled_qty: '3'}), order('s8', 'swg-b-exit-0', {...at, side: 'sell', filled_qty: '1'})],
    fills: [activity('a1', 's1', 'buy', '3', '600', {transaction_time: '2026-10-05T15:00:00Z'}), row({side: 'sell_short'})],
    positions: [position('SPY', '6')],
  });
  const run = async (date) => {
    const {view} = viewOf(broker, 'swing', {stateDir: dir, now: () => new Date(`${date}T16:00:00Z`)});
    await view.sync({persist: true});
    return view;
  };
  await run('2026-10-07');
  for(const date of ['2026-10-20', '2026-11-03', '2026-11-20']) {
    // eslint-disable-next-line no-await-in-loop
    const view = await run(date);
    assert.deepEqual(view.heldBackFills().map(h => [h.fillId, h.symbol, h.owner]), [['a8', 'SPY', 'swing']]);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await held(view))[1], '2');
  }
  // The owner books it by hand under the order's own id: nothing is missing any more.
  appendFill(dir, {
    v: 1,
    type: 'fill',
    fillId: 'by-hand',
    orderId: 's8',
    clientOrderId: 'swg-b-exit-0',
    agent: 'swing',
    symbol: 'SPY',
    side: 'sell',
    qty: '1',
    price: '610',
    time: '2026-10-06T15:00:00Z',
    planEntryId: null,
    kind: 'exit',
  });
  const view = await run('2026-11-21');
  assert.deepEqual(view.heldBackFills(), []);
  assert.deepEqual(await held(view), ['2', '2']);
});

test('lookups stop after 3 failures in a row or 20 in all, the rest is held back, and reads do not try again', async () => {
  const many = (n, missing) => {
    const ids = Array.from({length: n}, (_, i) => `o${String(i).padStart(3, '0')}`);
    const broker = unlisted(new FixtureBroker({
      orders: ids.filter((_, i) => !missing(i)).map(id => order(id, 'swg-c-entry-0')).concat(order('zz', 'x')),
      fills: ids.map(id => activity(`f-${id}`, id, 'buy', '1', '600')),
      positions: [],
    }));
    const get = broker.getOrder.bind(broker);
    broker.asked = [];
    broker.getOrder = async (id) => {
      broker.asked.push(id);
      return get(id);
    };
    return broker;
  };
  const down = many(50, () => true);
  const a = viewOf(down);
  await a.view.sync({persist: true});
  assert.equal(down.asked.length, 3);
  assert.equal(a.view.heldBackFills().length, 50);
  await a.view.getFillActivitiesSince(new Date(0));
  await a.view.getFillActivitiesSince(new Date(0));
  assert.equal(down.asked.length, 3);
  const up = many(50, () => false);
  const b = viewOf(up);
  await b.view.sync({persist: true});
  assert.equal(up.asked.length, 20);
  assert.equal(b.view.book().SPY.qty, '20');
  assert.equal(b.view.heldBackFills().length, 30);
  await b.view.getFillActivitiesSince(new Date(0));
  assert.equal(up.asked.length, 20);
  // Later syncs get through the rest.
  await viewOf(up, 'swing', {stateDir: b.dir}).view.sync({persist: true});
  await b.view.sync({persist: true});
  assert.equal(b.view.book().SPY.qty, '50');
});

test('orders that can never be read do not starve the others', async () => {
  const ids = Array.from({length: 30}, (_, i) => `o${String(i).padStart(3, '0')}`);
  // The first 25 are gone for good; the last 5 can be read.
  const broker = unlisted(new FixtureBroker({
    orders: ids.slice(25).map(id => order(id, 'swg-c-entry-0')),
    fills: ids.map(id => activity(`f-${id}`, id, 'buy', '1', '600')),
    positions: [],
  }));
  const dir = stateDir();
  for(let i = 0; i < 12; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  }
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.equal(view.book().SPY.qty, '5');
  assert.equal(view.heldBackFills().length, 25);
});

test('answers are saved as they come, only by a persisted sync', async () => {
  const ids = Array.from({length: 10}, (_, i) => `o${i}`);
  const make = () => {
    const broker = unlisted(new FixtureBroker({
      orders: ids.map(id => order(id, 'day-c-entry-0')),
      fills: ids.map(id => activity(`f-${id}`, id, 'buy', '1', '600')),
    }));
    const get = broker.getOrder.bind(broker);
    broker.asked = 0;
    broker.getOrder = (id) => {
      broker.asked += 1;
      return broker.asked === 8 ? new Promise(() => {}) : get(id);
    };
    return broker;
  };
  const hang = (view, persist) => Promise.race([
    view.sync({persist}),
    new Promise((resolve) => {
      setTimeout(() => resolve('hung'), 100);
    }),
  ]);
  const broker = make();
  const {view, dir} = viewOf(broker);
  assert.equal(await hang(view, true), 'hung');
  assert.equal(Object.values(readCacheFile(dir)).filter(v => v === 'day').length, 7);
  assert.equal('lastSyncAt' in readCacheFile(dir), false);
  broker.asked = 100;
  await viewOf(broker, 'swing', {stateDir: dir}).view.sync({persist: true});
  assert.equal(broker.asked, 103);
  const dry = viewOf(make());
  assert.equal(await hang(dry.view, false), 'hung');
  assert.deepEqual(Object.keys(contents(dry.dir)), ['cost-basis.json']);
});

// ---------------------------------------------------------------- a ledger that lost lines

/**
 * @description Swing bought 3 and sold 3 in October; day owns the 3 SPY Alpaca holds.
 * @returns {Object} {broker, dir, file, run}
 */
function october() {
  const dir = stateDir({startDate: '2026-10-01'});
  const at = {submitted_at: '2026-10-05T14:59:00Z', qty: '3', filled_qty: '3'};
  const broker = new FixtureBroker({
    orders: [order('s1', 'swg-a-entry-0', at), order('s2', 'swg-b-exit-0', {...at, side: 'sell'})],
    fills: [
      activity('a1', 's1', 'buy', '3', '600', {transaction_time: '2026-10-05T15:00:00Z'}),
      activity('a2', 's2', 'sell', '3', '600', {transaction_time: '2026-10-06T15:00:00Z'}),
    ],
    positions: [position('SPY', '3')],
  });
  const run = async (opts = {persist: true}) => {
    const {view, journal} = viewOf(broker, 'swing', {stateDir: dir});
    await view.sync(opts);
    return {now: await held(view), journal, view};
  };
  return {broker, dir, file: path.join(dir, 'ledger.jsonl'), run};
}

test('a ledger that lost whole lines is rebuilt from the sleeve start', async () => {
  const damage = {
    'last line lost': t => `${t.split('\n')[0]}\n`,
    'first line lost': t => `${t.split('\n')[1]}\n`,
    'emptied': () => '',
    'deleted': () => null,
  };
  for(const [name, change] of Object.entries(damage)) {
    for(const persist of [true, false]) {
      const {file, run} = october();
      /* eslint-disable no-await-in-loop */
      assert.equal((await run()).now, null);
      const next = change(fs.readFileSync(file, 'utf8'));
      if(next === null) {
        fs.rmSync(file);
      } else {
        fs.writeFileSync(file, next);
      }
      const res = await run({persist});
      assert.equal(res.now, null, name);
      assert.deepEqual(res.view.inconsistentSymbols(), []);
      assert.equal(res.journal.of('ledger_incomplete').length, 1, name);
      if(persist) {
        assert.equal(readLedger(path.dirname(file)).length, 2);
        assert.equal((await run()).journal.of('ledger_incomplete').length, 0, name);
      }
      /* eslint-enable no-await-in-loop */
    }
  }
});

test('a ledger that only lost its last newline has lost nothing', async () => {
  const {file, run} = october();
  await run();
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -1));
  const res = await run();
  assert.equal(res.now, null);
  assert.deepEqual(res.journal.events.filter(e => /^ledger_/.test(e.event)), []);
  assert.equal(readLedger(path.dirname(file)).length, 2);
});

test('a ledger line that says something else than Alpaca stays a conflict, however old it is', async () => {
  const {dir, file, run} = october();
  await run();
  const text = fs.readFileSync(file, 'utf8').replace('"qty":"3"', '"qty":"30"');
  fs.writeFileSync(file, text);
  for(let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await run();
    assert.deepEqual(res.view.inconsistentSymbols(), ['SPY']);
    assert.deepEqual(res.now, ['27', '0']);
    assert.equal('lastSyncAt' in readCacheFile(dir), false);
  }
});

test('lines added by someone else (an adjustment), and a crash between append and cache, need no rebuild', async () => {
  const {dir, broker, run} = october();
  await run();
  const cache = fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8');
  broker.state.orders.push(order('s3', 'swg-c-entry-0', {qty: '1', filled_qty: '1', submitted_at: '2026-11-23T14:59:00Z'}));
  broker.state.fills.push(activity('a3', 's3', 'buy', '1', '600', {transaction_time: '2026-11-23T15:00:00Z'}));
  await run();
  fs.writeFileSync(path.join(dir, 'order-agent.json'), cache); // the crash: appended, cache not written
  const res = await run();
  assert.equal(res.journal.of('ledger_incomplete').length, 0);
  assert.equal(res.now[0], '1');
  assert.equal(readLedger(dir).length, 3);
});

test('a rebuild that fails part-way is rebuilt again, never trusted', async (t) => {
  for(const start of ['deleted', 'emptied']) {
    const {dir, file, run} = october();
    /* eslint-disable no-await-in-loop */
    await run();
    if(start === 'deleted') {
      fs.rmSync(file);
    } else {
      fs.writeFileSync(file, '');
    }
    const real = fs.writeFileSync;
    const mock = t.mock.method(fs, 'writeFileSync', (target, text, ...rest) => {
      if(typeof target !== 'number') {
        return real(target, text, ...rest);
      }
      real(target, text.slice(0, text.indexOf('\n') + 20)); // one whole line and a torn one
      throw new Error('ENOSPC');
    });
    await assert.rejects(run(), /ENOSPC/);
    mock.mock.restore();
    assert.equal('lastSyncAt' in readCacheFile(dir), false, start);
    assert.equal((await run()).now, null, start);
    assert.equal(readLedger(dir).length, 2);
    /* eslint-enable no-await-in-loop */
  }
});

test('the previous sync time is cleared before a rebuild reads anything', async () => {
  for(const name of ['getOpenOrders', 'getOrdersSince', 'getFillActivitiesSince']) {
    const {dir, broker, file, run} = october();
    /* eslint-disable no-await-in-loop */
    await run();
    fs.writeFileSync(file, '');
    broker[name] = async () => {
      throw new Error('down');
    };
    await assert.rejects(run(), /down/);
    /* eslint-enable no-await-in-loop */
    assert.equal('lastSyncAt' in readCacheFile(dir), false, name);
  }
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
  const visibleFrom = new Map();
  const gtc = new Set();
  const flaky = {lookups: false, round: 0, isLagging: true};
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
    // The owner's good-till-cancelled orders fill before any run sees them open.
    broker.state.openOrders = live.filter(o => !o.isGtc).map(o => o.row);
    broker.state.positions = symbols.filter(s => alpaca(s) > 0n).map((s) => {
      const inOrders = Object.keys(tags).reduce((sum, who) => sum + reserved(who, s), 0n);
      return position(s, formatQty(alpaca(s)), {qty_available: formatQty(alpaca(s) - inOrders), current_price: '100'});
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
    const isGtc = who === 'owner' && rnd() < 0.3;
    const row = order(`order-${n}`, `${tags[who]}c${n}-${side === 'buy' ? 'entry' : 'exit'}-0`, {
      symbol,
      side,
      qty: formatQty(qty),
      status: 'new',
      submitted_at: isGtc ? '2026-10-01T15:00:00.000Z' : new Date(clock).toISOString(),
    });
    broker.state.orders.push(row);
    live.push({who, symbol, side, left: qty, row, isGtc});
    if(isGtc) {
      gtc.add(row.id);
    }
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
    const fill = activity(`act-${n}`, o.row.id, o.side, formatQty(qty), (90 + (20 * rnd())).toFixed(2), {symbol: o.symbol, transaction_time: new Date(clock).toISOString()});
    // Alpaca shows it 0 to 3 syncs late.
    visibleFrom.set(fill.id, flaky.round + Math.floor(rnd() * 4));
    broker.state.fills.push(fill);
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
    if((flaky.isLagging && gtc.has(id)) || (flaky.lookups && rnd() < 0.5)) {
      throw new Error('lookup failed');
    }
    return getOrder.call(broker, id);
  };
  // Shuffled, with repeats.
  const isVisible = f => !flaky.isLagging || visibleFrom.get(f.id) <= flaky.round;
  const allVisible = id => broker.state.fills.filter(f => f.order_id === id).every(isVisible);
  // While lookups fail, some finished orders whose fills are all visible cannot be read in the list either. (An order left
  // out altogether would make the list incomplete, which Alpaca's is not.)
  const isHidden = o => flaky.lookups && rnd() < 0.8 && allVisible(o.id) && !live.some(l => l.row === o);
  broker.getOrdersSince = async (after, until) => broker.state.orders
    .filter(o => new Date(o.submitted_at) > after && !(until && new Date(o.submitted_at) >= until))
    .map(o => (isHidden(o) ? {id: o.id} : {...o}));
  broker.getFillActivitiesSince = async () => {
    const shown = broker.state.fills.filter(isVisible);
    const rows = shown.filter(() => rnd() < 0.1).concat(shown);
    return rows.map(r => [rnd(), r]).sort((a, b) => a[0] - b[0]).map(([, r]) => ({...r}));
  };
  return {broker, step, book, reserved, alpaca, symbols, flaky, isVisible};
}

test('property: two agents and the owner, at random, never share a share', async () => {
  let compared = 0;
  let heldBack = 0;
  let lagged = 0;
  let checked = 0;
  let released = 0;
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
      ex.flaky.round = round;
      ex.flaky.lookups = rnd() < 0.6;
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
          const free = parseQty(p.qty_available);
          const lots = open1.filter(l => l.symbol === p.symbol).reduce((sum, l) => sum + parseQty(l.qty), 0n);
          assert.equal(lots, parseQty(p.qty), `seed ${seed}: lots sum to the position`);
          assert.ok(free <= parseQty(p.qty), `seed ${seed}: sellable within the view's position`);
          assert.ok(free <= (alpaca.get(p.symbol) || 0n), `seed ${seed}: sellable within Alpaca's available`);
          assert.ok(free <= truth(id, p.symbol), `seed ${seed} round ${round} ${id} ${p.symbol}: sellable within the agent's own shares`);
          compared += 1;
        }
        heldBack += view.heldBackFills().length;
        released += view.heldBackFills().filter(h => h.isNotOurs && h.side === 'sell').length;
        const isComplete = ex.broker.state.fills.every(ex.isVisible);
        lagged += isComplete ? 0 : 1;
        if(!races && isComplete && !view.heldBackFills().length) {
          for(const s of ex.symbols) {
            assert.equal(net(view.book(), s), truth(id, s), `seed ${seed} round ${round}: ${id} ${s}`);
          }
        }
      }
      const pair = [views.swing, views.day];
      if(!races && pair.every(v => !v.heldBackFills().length)) {
        // However late the fills are, the filled orders say who owns what.
        const now = checkAccount({
          alpacaPositions: ex.broker.state.positions,
          books: {swing: views.swing.book(), day: views.day.book()},
          lagging: {swing: views.swing.lagging(), day: views.day.lagging()},
        });
        now.symbols.forEach((row) => {
          const want = ex.book('owner', row.symbol) > 1000n ? 'extra' : 'ok';
          assert.equal(row.status, want, `seed ${seed} round ${round} ${row.symbol}`);
          checked += 1;
        });
      }
    }
    ex.flaky.lookups = false;
    ex.flaky.isLagging = false;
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
  const counts = JSON.stringify({compared, heldBack, lagged, checked, released});
  assert.ok(compared > 500 && heldBack > 20 && lagged > 100 && checked > 50 && released > 0, counts);
});

// ---------------------------------------------------------------- swing runs through the view

/**
 * @description A real gate approval.
 * @param {Object} intent Intent fields.
 * @returns {Object} approved order
 */
function gateApproved(intent) {
  const full = {symbol: 'SPY', qty: 0.5, limit_price: 600, plan_entry_id: 'rv1-SPY', rationale: 'r', ...intent};
  const positions = [{symbol: 'SPY', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '600'}];
  const snapshot = makeSnapshot({positions: full.side === 'sell' ? positions : []});
  const {approved, rejected} = evaluate({intents: [full]}, snapshot, makeLimits(), {now: GATE_NOW, cycleId: 'c9'});
  assert.equal(approved.length, 1, JSON.stringify(rejected));
  return approved[0];
}
const approvedBuy = () => gateApproved({side: 'buy', kind: 'entry', confidence: 0.9});
const gateApprovedSell = () => gateApproved({side: 'sell', kind: 'exit'});

test('unrealized figures and cost basis come from own shares at Alpaca\'s price, as Alpaca formats them', async () => {
  const broker = shared({positions: [position('SPY', '6', {current_price: '549', unrealized_pl: '1', cost_basis: '2'})]});
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  const [p] = await view.getPositions();
  assert.deepEqual([p.cost_basis, p.unrealized_pl, p.unrealized_plpc], ['1830', '-183', '-0.1']);
  for(const positions of [[], [position('SPY', '6', {current_price: null})]]) {
    broker.state.positions = positions;
    // eslint-disable-next-line no-await-in-loop
    const [q] = await view.getPositions();
    assert.deepEqual([q.market_value, q.cost_basis, q.unrealized_pl, q.unrealized_plpc], [null, '1830', null, null]);
  }
});

test('sync refuses while cost-basis.json has positions and there is no ledger: migrate first', async () => {
  for(const persist of [true, false]) {
    const {view, dir} = viewOf(shared(), 'swing', {stateDir: stateDir({book: {SPY: {qty: 3, avgCost: 610}}})});
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(view.sync({persist}), /ledger\.jsonl is missing.*migrat/);
    assert.deepEqual(Object.keys(contents(dir)), ['cost-basis.json']);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(view.getPositions(), /not completed a sync/);
  }
  const empty = viewOf(shared());
  await empty.view.sync({persist: true});
  assert.equal(readLedger(empty.dir).length, 2);
});

test('with a ledger, an unreadable cost-basis.json does not stop a sync, and old fills are still read', async () => {
  const {view, dir} = viewOf(shared());
  await view.sync({persist: true});
  fs.rmSync(path.join(dir, 'order-agent.json'));
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), '{garbage');
  const again = viewOf(shared(), 'swing', {stateDir: dir});
  await again.view.sync({persist: true});
  assert.deepEqual(await held(again.view), ['3', '3']);
  assert.deepEqual(again.view.inconsistentSymbols(), []);
});

test('a held-back row without an id, first seen by a read after the sync, is exposed', async () => {
  const broker = shared();
  const {view} = viewOf(broker);
  await view.sync({persist: true});
  broker.state.fills.push(activity(undefined, 'zz', 'sell', '1', '600'), {nonsense: true});
  await view.getFillActivitiesSince(new Date('2026-11-20T00:00:00Z'));
  assert.deepEqual(view.heldBackFills().map(f => [f.fillId, f.symbol, f.stopsAllBuys]), [[null, null, true], [null, 'SPY', false]]);
});

test('the plan entry and kind recorded before the POST reach the ledger line', async () => {
  const broker = new FixtureBroker({positions: [position('SPY', '1')]});
  const dir = stateDir();
  let onDisk = null;
  broker.submitOrder = async (a) => {
    onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'order-plan.json'), 'utf8'))[a.clientOrderId];
    return order('n1', a.clientOrderId, {status: 'new'});
  };
  const a = approvedBuy();
  await viewOf(broker, 'swing', {stateDir: dir}).view.submitOrder(a);
  assert.deepEqual(onDisk, {planEntryId: 'rv1-SPY', kind: 'entry', at: NOW.toISOString()});
  broker.state.orders = [order('n1', a.clientOrderId, {filled_qty: '1'}), order('n2', 'swg-old-add-0', {filled_qty: '1'})];
  broker.state.fills = [activity('f1', 'n1', 'buy', '1', '600'), activity('f2', 'n2', 'buy', '1', '600')];
  const {view} = viewOf(broker, 'swing', {stateDir: dir});
  await view.sync({persist: true});
  assert.deepEqual(readLedger(dir).map(l => [l.planEntryId, l.kind]), [['rv1-SPY', 'entry'], [null, 'add']]);
  assert.deepEqual(view.lots().open.map(l => l.planEntryId), ['rv1-SPY', null]);
});

test('order-plan.json: old records go, a corrupt file is journaled and replaced, a failed write stops buys and not sells', async () => {
  const dir = stateDir();
  const file = path.join(dir, 'order-plan.json');
  const ago = days => new Date(NOW.getTime() - (days * DAY_MS)).toISOString();
  const record = days => ({planEntryId: 'p', kind: 'entry', at: ago(days)});
  fs.writeFileSync(file, JSON.stringify({'swg-a': record(401), 'swg-b': record(399), 'swg-c': {planEntryId: 5}}));
  const broker = new FixtureBroker();
  const sent = [];
  broker.submitOrder = async (a) => {
    sent.push(a.side);
    return order('n1', a.clientOrderId, {status: 'new', side: a.side});
  };
  const {view, journal} = viewOf(broker, 'swing', {stateDir: dir});
  const buy = approvedBuy();
  await view.submitOrder(buy);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), ['swg-b', buy.clientOrderId]);
  fs.writeFileSync(file, '{garbage');
  await view.submitOrder(buy);
  assert.equal(journal.of('order_plan_unreadable').length, 1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))), [buy.clientOrderId]);
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'x'), {recursive: true}); // a rename onto it fails
  sent.length = 0;
  await assert.rejects(view.submitOrder(buy), NotSentError);
  await view.submitOrder(gateApprovedSell());
  assert.deepEqual(sent, ['sell']);
  assert.equal(journal.of('order_plan_write_failed').length, 2);
});

test('costBasisDiffs: quantity, average cost and realized P&L, within their tolerances', async () => {
  const {view, dir} = viewOf(shared());
  await view.sync({persist: true});
  const diffs = (book, sleeve = {}) => {
    const file = path.join(dir, 'cost-basis.json');
    const base = JSON.parse(fs.readFileSync(file, 'utf8'));
    const next = {...base.sleeve, realizedPnlUsd: 0, realizedUnknown: false, ...sleeve};
    fs.writeFileSync(file, JSON.stringify({...base, book, sleeve: next}));
    return costBasisDiffs(dir, view.ledgerSummary());
  };
  assert.deepEqual(diffs({SPY: {qty: 3, avgCost: 610}}), []);
  assert.deepEqual(diffs({SPY: {qty: 3.0000009, avgCost: 610.0000009}}), []);
  assert.deepEqual(diffs({SPY: {qty: 3, avgCost: 610}, QQQ: {qty: 9e-7, avgCost: 1}}), []);
  assert.match(diffs({SPY: {qty: 3.0001, avgCost: 610}}).join(), /^SPY quantity/);
  assert.match(diffs({}).join(), /^SPY quantity: cost-basis 0, ledger 3$/);
  assert.match(diffs({SPY: {qty: 3, avgCost: 609}}).join(), /^SPY average cost/);
  assert.match(diffs({SPY: {qty: 3, avgCost: 610}, QQQ: {qty: 1, avgCost: 1}}).join(), /^QQQ quantity/);
  assert.match(diffs({SPY: null}).join(), /^SPY quantity/);
  assert.match(diffs({SPY: {qty: 3, avgCost: 610}}, {realizedPnlUsd: 0.01}).join(), /^realized P&L/);
  assert.deepEqual(diffs({SPY: {qty: 3, avgCost: 610}}, {realizedPnlUsd: 5, realizedUnknown: true}), []);
});
