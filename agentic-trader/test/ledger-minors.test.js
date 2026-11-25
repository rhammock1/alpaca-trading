/*
 * What the ledger and the attribution cache owe the day runner: a cache that does not grow for ever, a sale that arrives
 * before its purchase, and a fill in a stretch without any order. Fixture exchange: no network, Keychain or phone.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createAgentView} = require('../src/agent-view');
const {getAgent} = require('../src/agents');
const {FixtureBroker} = require('../src/fixture-broker');
const {openAccountSession} = require('../src/account-session');
const {snapshotSleeve} = require('../src/cycle');
const {appendFill, createLedger, readLedger} = require('../src/lots');
const {makeLimits} = require('./helpers');
const {Exchange, migratedState} = require('./exchange');

const DAY_MS = 86400e3;
const START = '2026-11-19';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-minors-'));
const cacheOf = dir => JSON.parse(fs.readFileSync(path.join(dir, 'order-agent.json'), 'utf8'));
const editCache = (dir, change) => {
  fs.writeFileSync(path.join(dir, 'order-agent.json'), JSON.stringify(change(cacheOf(dir))));
};

/**
 * @description A state directory whose sleeve has started.
 * @param {string} [startDate] Its first day.
 * @returns {string} path
 */
function stateDir(startDate = START) {
  const dir = tmp();
  const sleeve = {startDate, startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false};
  const state = {book: {}, applied: {}, invalid: {}, pendingCooldowns: {}, sleeve};
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify(state));
  return dir;
}

const order = (id, tag, over = {}) => ({
  id,
  client_order_id: tag,
  symbol: 'SPY',
  side: 'buy',
  qty: '1',
  filled_qty: '1',
  limit_price: '600',
  status: 'filled',
  submitted_at: '2026-11-20T14:59:00Z',
  ...over,
});
const activity = (id, orderId, side, qty, over = {}) => ({
  id,
  activity_type: 'FILL',
  order_id: orderId,
  symbol: 'SPY',
  side,
  qty,
  price: '600',
  transaction_time: '2026-11-20T15:00:00Z',
  ...over,
});

/**
 * @description A persisted swing sync at a time.
 * @param {Object} broker Broker.
 * @param {string} dir State directory.
 * @param {string} at Time.
 * @returns {Promise<Object>} view
 */
async function syncAt(broker, dir, at) {
  const view = createAgentView({broker, agent: getAgent('swing'), stateDir: dir, now: () => new Date(at)});
  await view.sync({persist: true});
  return view;
}

// ---------------------------------------------------------------- the cache's growth

test('answers about orders are forgotten after 400 days, not those of open lots, lagging orders or held-back fills', async () => {
  const dir = stateDir('2026-01-02');
  const old = {submitted_at: '2026-01-05T15:00:00Z'};
  const at = {transaction_time: '2026-01-05T15:00:01Z'};
  const broker = new FixtureBroker({
    orders: [
      order('kept', 'swg-a-entry-0', old),
      order('sold-buy', 'swg-a-entry-1', {...old, symbol: 'QQQ'}),
      order('sold-sell', 'swg-a-exit-0', {...old, symbol: 'QQQ', side: 'sell'}),
      order('lags', 'swg-a-entry-2', {...old, symbol: 'XOM'}),
      order('theirs', 'day-a-entry-0', old),
      order('owners', 'manual', old),
      order('never', 'swg-a-entry-3', {...old, filled_qty: '0', status: 'canceled'}),
    ],
    fills: [
      activity('f1', 'kept', 'buy', '1', at),
      activity('f2', 'sold-buy', 'buy', '1', {...at, symbol: 'QQQ'}),
      activity('f3', 'sold-sell', 'sell', '1', {...at, symbol: 'QQQ', transaction_time: '2026-01-06T15:00:00Z'}),
      activity('f4', 'theirs', 'buy', 'x', at), // malformed and day's: not swing's to hold back for long
    ],
  });
  await syncAt(broker, dir, '2026-01-07T15:00:00Z');
  const ids = ['kept', 'sold-buy', 'sold-sell', 'lags', 'theirs', 'owners', 'never'];
  const known = () => ids.filter(id => cacheOf(dir)[id] !== undefined);
  assert.deepEqual(known(), ids);
  assert.deepEqual(Object.keys(cacheOf(dir).answeredOn).sort(), ['lags', 'never', 'owners', 'theirs'], 'the ledger dates its own');
  broker.state.orders = [];
  broker.state.fills = [];
  await syncAt(broker, dir, '2027-02-08T15:00:00Z'); // 399 days
  assert.deepEqual(known(), ids);
  const view = await syncAt(broker, dir, '2027-02-13T15:00:00Z');
  assert.deepEqual(known(), ['kept', 'lags'], 'an open lot, and an order whose fills never came');
  assert.deepEqual(Object.keys(cacheOf(dir).answeredOn), ['lags']);
  assert.deepEqual(view.book(), {SPY: {qty: '1', avgCost: 600}});
  // Forgotten ones are learnt again when they are seen again, and the ledger is as it was.
  broker.state.orders = [order('theirs', 'day-a-entry-0', {submitted_at: '2027-02-13T15:00:00Z'})];
  await syncAt(broker, dir, '2027-02-14T15:00:00Z');
  assert.deepEqual([cacheOf(dir).theirs, cacheOf(dir).answeredOn.theirs], ['day', '2027-02-14']);
  assert.equal(readLedger(dir).length, 3);
});

test('a held-back fill\'s order is not forgotten, and answers of unknown age count from now', async () => {
  const dir = stateDir('2026-01-02');
  const mine = order('mine', 'swg-a-entry-0', {submitted_at: '2026-01-05T15:00:00Z', filled_qty: 'x'});
  const row = activity('f1', 'mine', 'buy', 'x', {transaction_time: '2026-01-05T15:00:01Z'});
  const broker = new FixtureBroker({orders: [mine], fills: [row]});
  await syncAt(broker, dir, '2026-01-07T15:00:00Z');
  broker.state.orders = [];
  broker.state.fills = [];
  const view = await syncAt(broker, dir, '2027-03-01T15:00:00Z');
  assert.deepEqual([cacheOf(dir).mine, view.heldBackFills().length], ['swing', 1]);
  // A cache from before this, or with dates that are not.
  for(const answeredOn of [undefined, 'x', {other: 'yesterday'}, {other: 5}]) {
    editCache(dir, c => ({...c, other: 'day', answeredOn}));
    // eslint-disable-next-line no-await-in-loop
    await syncAt(broker, dir, '2027-03-02T15:00:00Z');
    assert.deepEqual([cacheOf(dir).other, cacheOf(dir).answeredOn.other], ['day', '2027-03-02'], String(answeredOn));
    assert.equal(cacheOf(dir).heldBack.length, 1, 'nothing else is lost over it');
  }
});

// ---------------------------------------------------------------- a sale before its purchase

/**
 * @description A swing session with its fills reconciled, as a run makes it.
 * @param {Exchange} ex Exchange.
 * @param {string} dir State directory.
 * @returns {Promise<Object>} {session, notes, events, sleeve (the snapshot's)}
 */
async function reconciled(ex, dir) {
  const notes = [];
  const events = [];
  const journal = {cycleId: `c${events.length}`, write: (event, data) => events.push({event, ...data})};
  const notify = (message, opts, meta) => notes.push({message, ...opts, ...meta});
  const alertCtx = {stateDir: dir, journal, isDry: false, notify};
  const args = {broker: ex, agent: getAgent('swing'), stateDir: dir, otherStateDir: null, logDir: tmp(), journal, alertCtx};
  const session = await openAccountSession({...args, persist: true});
  assert.equal(session.failed, false);
  await session.reconcile({notify, limits: makeLimits(), orderFills: false});
  await session.check();
  const {view} = session;
  const [positions, openOrders] = [await view.getPositions(), await view.getOpenOrders()];
  const {disputed, lagging} = session.status();
  return {session, notes, events, sleeve: snapshotSleeve(dir, positions, openOrders, disputed, lagging)};
}
const costBasis = dir => JSON.parse(fs.readFileSync(path.join(dir, 'cost-basis.json'), 'utf8'));

test('a sale booked before its late purchase waits for it: the sleeve is unknown only until then', async () => {
  const ex = new Exchange({prices: {SPY: 600, MSFT: 400}});
  ex.trade({tag: 'swg-a-entry-0', symbol: 'MSFT', side: 'buy', qty: 1, price: 400, at: new Date(Date.now() - (3 * DAY_MS))});
  const dir = migratedState(ex, 'swing');
  const before = costBasis(dir);
  const minutes = n => new Date(Date.now() - (n * 60e3));
  // Both filled; the sale's activity is published first.
  ex.trade({tag: 'swg-b-entry-0', symbol: 'SPY', side: 'buy', qty: 2, price: 600, at: minutes(30), hidden: true});
  ex.trade({tag: 'swg-c-stop-0', symbol: 'SPY', side: 'sell', qty: 2, price: 590, at: minutes(20)});
  for(let i = 0; i < 2; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const {session, notes, events, sleeve} = await reconciled(ex, dir);
    assert.deepEqual(session.view.inconsistentSymbols(), ['SPY']);
    assert.equal(costBasis(dir).sleeve.realizedUnknown, false);
    assert.deepEqual([costBasis(dir).sleeve, costBasis(dir).book], [before.sleeve, before.book]);
    assert.equal(sleeve.known, false, 'no buys meanwhile');
    assert.ok(session.status().buyBlocks.SPY);
    assert.deepEqual(notes.filter(n => /unknown cost|disagree|Loss/.test(n.message)), []);
    assert.deepEqual(events.filter(e => e.event === 'sale_waits_for_purchase').map(e => e.symbol), ['SPY']);
  }
  ex.hidden.clear();
  const after = await reconciled(ex, dir);
  assert.deepEqual([costBasis(dir).sleeve.realizedPnlUsd, costBasis(dir).sleeve.realizedUnknown], [-20, false]);
  assert.equal(after.sleeve.known, true);
  assert.deepEqual(after.notes.map(n => n.message), ['Loss: SPY −$20.00 (−1.7%) — stop']);
  const again = await reconciled(ex, dir);
  assert.deepEqual(again.notes, [], 'booked once');
});

test('a sale of more than is booked waits as a whole, also behind lines that were booked after it', async () => {
  const ex = new Exchange({prices: {SPY: 600}});
  const days = n => new Date(Date.now() - (n * DAY_MS));
  ex.trade({tag: 'swg-a-entry-0', symbol: 'SPY', side: 'buy', qty: 1, price: 500, at: days(5)});
  const dir = migratedState(ex, 'swing');
  ex.trade({tag: 'swg-b-entry-0', symbol: 'SPY', side: 'buy', qty: 2, price: 600, at: days(0.04), hidden: true});
  ex.trade({tag: 'swg-c-exit-0', symbol: 'SPY', side: 'sell', qty: 3, price: 610, at: days(0.03)});
  ex.trade({tag: 'swg-d-entry-0', symbol: 'SPY', side: 'buy', qty: 1, price: 620, at: days(0.02)});
  const first = await reconciled(ex, dir);
  assert.deepEqual([first.sleeve.known, costBasis(dir).sleeve.realizedUnknown], [false, false]);
  assert.deepEqual(costBasis(dir).book, {SPY: {qty: 1, avgCost: 500}}, 'nothing after it either');
  ex.hidden.clear();
  const {sleeve} = await reconciled(ex, dir);
  // 1 at 500 and 2 at 600 is 566.67 on average; 3 sold at 610.
  const {realizedPnlUsd, realizedUnknown} = costBasis(dir).sleeve;
  assert.deepEqual([realizedPnlUsd, realizedUnknown, sleeve.known], [130, false, true]);
  assert.deepEqual(costBasis(dir).book, {SPY: {qty: 1, avgCost: 620}});
});

test('a late sale that does not fit before lines already applied waits, too', async () => {
  const ex = new Exchange({prices: {SPY: 600}});
  const days = n => new Date(Date.now() - (n * DAY_MS));
  const dir = migratedState(ex, 'swing');
  ex.trade({tag: 'swg-a-entry-0', symbol: 'SPY', side: 'buy', qty: 1, price: 590, at: days(0.05), hidden: true});
  ex.trade({tag: 'swg-b-exit-0', symbol: 'SPY', side: 'sell', qty: 1, price: 600, at: days(0.04), hidden: true});
  ex.trade({tag: 'swg-c-entry-0', symbol: 'SPY', side: 'buy', qty: 1, price: 610, at: days(0.03)});
  await reconciled(ex, dir);
  assert.deepEqual(costBasis(dir).book, {SPY: {qty: 1, avgCost: 610}});
  const [late] = ex.hidden;
  ex.hidden = new Set([late]); // the sale is published, its purchase is not
  const {session} = await reconciled(ex, dir);
  assert.deepEqual([session.view.inconsistentSymbols(), costBasis(dir).sleeve.realizedUnknown], [['SPY'], false]);
  ex.hidden.clear();
  const {sleeve} = await reconciled(ex, dir);
  const {realizedPnlUsd, realizedUnknown} = costBasis(dir).sleeve;
  assert.deepEqual([realizedPnlUsd, realizedUnknown, sleeve.known], [10, false, true]);
});

// ---------------------------------------------------------------- a fill in a stretch without any order

/**
 * @description Swing's SPY position, and a sell in it, an order id of which nothing is known.
 * @param {Object[]} orders Orders Alpaca lists.
 * @returns {Object} {dir, broker, sellable: at => Promise<string>, windows (of getOrdersSince)}
 */
function quietStretch(orders) {
  const dir = stateDir('2026-01-02');
  const time = '2026-01-05T15:00:00Z';
  const line = {v: 1, type: 'fill', fillId: 'b1', orderId: 'b', clientOrderId: 'swg-a-entry-0', agent: 'swing', symbol: 'SPY'};
  createLedger(dir, []);
  appendFill(dir, {...line, side: 'buy', qty: '3', price: '600', time, planEntryId: null, kind: 'entry'});
  const row = activity('g1', 'gone', 'sell', '1', {transaction_time: '2026-06-15T15:00:00Z'});
  const position = {symbol: 'SPY', qty: '3', qty_available: '3', side: 'long', asset_class: 'us_equity', current_price: '600'};
  const broker = new FixtureBroker({orders, fills: [row], positions: [position]});
  const windows = [];
  const list = broker.getOrdersSince.bind(broker);
  broker.getOrdersSince = async (after, until) => {
    windows.push([after, until]);
    return list(after, until);
  };
  return {
    dir,
    broker,
    windows,
    sellable: async (at) => {
      windows.length = 0;
      const positions = await (await syncAt(broker, dir, at)).getPositions();
      return positions.find(p => p.symbol === 'SPY').qty_available;
    },
  };
}

test('a stretch without any order is proof once the list, read on, has the first later order', async () => {
  const later = order('w1', 'swg-z-entry-0', {symbol: 'QQQ', filled_qty: '0', status: 'canceled', submitted_at: '2026-08-20T15:00:00Z'});
  const s = quietStretch([later]);
  // Nothing is listed until the sync is past that order's time.
  assert.equal(await s.sellable('2026-06-15T16:00:00Z'), '2', 'its first day');
  s.broker.state.fills = [];
  assert.equal(await s.sellable('2026-11-24T15:00:00Z'), '3');
  assert.ok(s.windows.length <= 16, `${s.windows.length} reads`); // 6 of which are the five months since the last sync
  assert.equal(await s.sellable('2026-11-25T15:00:00Z'), '3', 'remembered');
  assert.ok(s.windows.length <= 2);
});

test('no later order, a later order that is garbage, or a list that leaves a known order out: still blocked', async () => {
  const empty = quietStretch([]);
  await empty.sellable('2026-06-15T16:00:00Z');
  assert.equal(await empty.sellable('2026-11-24T15:00:00Z'), '2');
  const garbage = quietStretch([{id: 'gone', submitted_at: '2026-08-20T15:00:00Z'}]);
  await garbage.sellable('2026-06-15T16:00:00Z');
  assert.equal(await garbage.sellable('2026-11-24T15:00:00Z'), '2');
  // The ledger knows of an order in July that the list does not have.
  const gap = quietStretch([order('w1', 'swg-z-entry-0', {symbol: 'QQQ', filled_qty: '0', status: 'canceled', submitted_at: '2026-08-20T15:00:00Z'})]);
  await gap.sellable('2026-06-15T16:00:00Z');
  const [line] = readLedger(gap.dir);
  appendFill(gap.dir, {...line, fillId: 'b2', orderId: 'b2', symbol: 'QQQ', time: '2026-07-15T15:00:00Z'});
  assert.equal(await gap.sellable('2026-11-24T15:00:00Z'), '2');
  // A read that fails on the way proves nothing, and the next sync tries again.
  const dark = quietStretch([order('w1', 'swg-z-entry-0', {symbol: 'QQQ', filled_qty: '0', status: 'canceled', submitted_at: '2026-08-20T15:00:00Z'})]);
  await dark.sellable('2026-06-15T16:00:00Z');
  editCache(dark.dir, c => ({...c, lastSyncAt: '2026-11-23T15:00:00.000Z'}));
  const list = dark.broker.getOrdersSince;
  dark.broker.getOrdersSince = async (after, until) => {
    if(after > new Date('2026-07-01') && until) {
      throw new Error('history down');
    }
    return list(after, until);
  };
  assert.equal(await dark.sellable('2026-11-24T15:00:00Z'), '2');
  dark.broker.getOrdersSince = list;
  assert.equal(await dark.sellable('2026-11-25T15:00:00Z'), '3');
});

test('a held-back row without an id, seen after the sync, stops buys at once', async () => {
  const ex = new Exchange({prices: {SPY: 600}});
  const dir = migratedState(ex, 'swing');
  const {session} = await reconciled(ex, dir);
  assert.deepEqual(session.status().buyHalts, []);
  ex.state.fills.push({side: 'sell', qty: '1', price: '1', transaction_time: new Date().toISOString()});
  await session.view.getFillActivitiesSince(new Date(Date.now() - (29 * DAY_MS))); // further back than the sync has read, in one window
  assert.deepEqual(session.status().buyHalts, ['a fill of an unknown symbol is held back']);
});
