/*
 * The owner's decisions about fills and orders (state/ledger-drops.jsonl): held-back rows dropped for good, and orders that no
 * longer reserve shares. They survive losing the attribution cache. No network, Keychain or real state.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {createAgentView, migrateSwing} = require('../src/agent-view');
const {getAgent} = require('../src/agents');
const {BrokerError} = require('../src/broker');
const {FixtureBroker} = require('../src/fixture-broker');
const {appendDecisions, readDecisions, DROPS_FILE} = require('../src/ledger-drops');
const {appendFill, readLedger} = require('../src/lots');

const START = '2026-11-19';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-drops-'));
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
 * @description A state directory whose sleeve has started.
 * @param {Object} [book] cost-basis book.
 * @returns {string} path
 */
function stateDir(book = {}) {
  const dir = tmp();
  const sleeve = {startDate: START, startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false};
  fs.writeFileSync(path.join(dir, 'cost-basis.json'), JSON.stringify({book, applied: {}, invalid: {}, pendingCooldowns: {}, sleeve}));
  return dir;
}

const order = (id, tag, over = {}) => ({
  id,
  client_order_id: tag,
  symbol: 'SPY',
  side: 'buy',
  qty: '3',
  filled_qty: '3',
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
const position = qty => ({symbol: 'SPY', qty, qty_available: qty, side: 'long', asset_class: 'us_equity', current_price: '610'});

/**
 * @description A broker on which swing bought 3 SPY; day, if anyone, has the rest.
 * @param {Object} [o] {orders, fills, open, held}.
 * @returns {FixtureBroker} broker
 */
const brokerWith = ({orders = [], fills = [], open = [], held = '9'} = {}) => new FixtureBroker({
  orders: [order('s1', 'swg-a-entry-0'), ...orders],
  openOrders: open,
  fills: [activity('a1', 's1', 'buy', '3'), ...fills],
  positions: [position(held)],
});

/**
 * @description One sync of a fresh view.
 * @param {Object} broker Broker.
 * @param {string} dir State directory.
 * @param {Object} [o] {date, persist}.
 * @returns {Promise<Object>} {view, journal}
 */
async function run(broker, dir, {date = '2026-11-24', persist = true} = {}) {
  const journal = makeJournal();
  const view = createAgentView({broker, agent: getAgent('swing'), stateDir: dir, journal, now: () => new Date(`${date}T16:00:00Z`)});
  await view.sync({persist});
  return {view, journal};
}

const sellable = async view => (await view.getPositions())[0].qty_available;
const cacheOf = dir => path.join(dir, 'order-agent.json');
const contents = dir => Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
const drop = (key, over = {}) => ({v: 1, type: 'drop', key, fillId: null, orderId: null, symbol: null, side: null, reason: 'r', at: '2026-11-24T16:00:00.000Z', ...over});
const settled = (orderId, over = {}) => ({v: 1, type: 'settled', orderId, symbol: 'SPY', side: 'sell', qty: '1', submittedAt: null, reason: 'r', at: '2026-11-24T16:00:00.000Z', ...over});

// ---------------------------------------------------------------- the file

test('the file: appended, fsynced, read back; a torn tail is ignored and repaired; anything else malformed throws', (t) => {
  const dir = tmp();
  const none = readDecisions(dir);
  assert.deepEqual([none.drops.size, none.settled.size], [0, 0]);
  let synced = 0;
  const real = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    synced += 1;
    return real(fd);
  });
  appendDecisions(dir, [drop('id g1', {fillId: 'g1'})]);
  assert.ok(synced >= 2, 'the file and its new directory entry');
  appendDecisions(dir, [settled('o1'), drop('row {"x":1}')]);
  const file = path.join(dir, DROPS_FILE);
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 4);
  fs.appendFileSync(file, '{"v":1,"type":"dr');
  const journal = makeJournal();
  const before = fs.readFileSync(file, 'utf8');
  const read = readDecisions(dir, {journal});
  assert.deepEqual([[...read.drops.keys()], [...read.settled.keys()]], [['id g1', 'row {"x":1}'], ['o1']]);
  assert.equal(read.drops.get('id g1').reason, 'r');
  assert.deepEqual(journal.events.map(e => e.event), ['ledger_truncated_line']);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'reading never writes');
  appendDecisions(dir, [drop('id g2')], {journal});
  assert.equal(journal.of('ledger_line_repaired').length, 1);
  assert.deepEqual([...readDecisions(dir).drops.keys()], ['id g1', 'row {"x":1}', 'id g2']);
  // A whole last line that only lost its newline counts.
  fs.writeFileSync(file, JSON.stringify(drop('id g9')));
  assert.deepEqual([...readDecisions(dir).drops.keys()], ['id g9']);
  appendDecisions(dir, [drop('id g10')]);
  assert.deepEqual([...readDecisions(dir).drops.keys()], ['id g9', 'id g10']);
  for(const bad of ['', '{', '[]', JSON.stringify({...drop('k'), v: 2}), JSON.stringify(drop('')), JSON.stringify({...drop('k'), reason: ''}),
    JSON.stringify(settled('')), JSON.stringify(settled('o', {qty: 5})), JSON.stringify({...drop('k'), type: 'x'}), JSON.stringify({...drop('k'), at: 'x'})]) {
    fs.writeFileSync(file, `${bad}\n${JSON.stringify(drop('id g1'))}\n`);
    assert.throws(() => readDecisions(dir), /ledger-drops\.jsonl line 1/, bad);
  }
  const clean = tmp();
  assert.throws(() => appendDecisions(clean, [drop('a'), drop('')]), /key/);
  appendDecisions(clean, []);
  assert.deepEqual(fs.readdirSync(clean), [], 'a bad line writes nothing');
});

test('a damaged drops file stops the sync, like a damaged ledger: a dropped fill must not be counted', async () => {
  const dir = stateDir();
  await run(brokerWith(), dir);
  fs.writeFileSync(path.join(dir, DROPS_FILE), '{"v":1}\n');
  await assert.rejects(run(brokerWith(), dir), /ledger-drops\.jsonl line 1/);
});

// ---------------------------------------------------------------- drops

/**
 * @description A buy of 2 whose order cannot be looked up yet.
 * @returns {FixtureBroker} broker
 */
const unreadable = () => brokerWith({fills: [activity('g1', 'x1', 'buy', '2')]});

test('a dropped row stays dropped when the cache is lost (7/7 before, 5 now), with its details on record', async () => {
  const broker = unreadable();
  const dir = stateDir();
  const {view, journal} = await run(broker, dir);
  assert.deepEqual(view.heldBackFills().map(f => f.key), ['id g1']);
  view.dropHeldBack({key: 'id g1', reason: 'adjusted by hand'});
  assert.equal(journal.of('fill_held_back_dropped').length, 1);
  const [line] = readDecisions(dir).drops.values();
  assert.deepEqual([line.fillId, line.orderId, line.symbol, line.side, line.reason], ['g1', 'x1', 'SPY', 'buy', 'adjusted by hand']);
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheOf(dir), 'utf8')).heldBack, []);
  appendFill(dir, {
    v: 1,
    type: 'adjustment',
    id: 'adj',
    agent: 'swing',
    symbol: 'SPY',
    side: 'buy',
    qty: '2',
    price: '600',
    time: '2026-11-24T16:00:00Z',
    reason: 'no order named',
  });
  fs.rmSync(cacheOf(dir));
  broker.state.orders.push(order('x1', 'swg-x-entry-0', {qty: '2', filled_qty: '2'}));
  for(const date of ['2026-11-25', '2026-12-20']) {
    // eslint-disable-next-line no-await-in-loop
    const next = await run(broker, dir, {date});
    assert.equal(next.view.book().SPY.qty, '5', date);
    assert.deepEqual(next.view.heldBackFills(), []);
    assert.equal(next.journal.of('fill_held_back').length, 0);
  }
  assert.deepEqual(readLedger(dir).map(l => l.fillId || l.id), ['a1', 'adj']);
});

test('the decision is on record before anything else changes, and cannot be made without it', async (t) => {
  const broker = unreadable();
  const dir = stateDir();
  const {view} = await run(broker, dir);
  const before = contents(dir);
  const real = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if(to === cacheOf(dir)) {
      throw new Error('crash');
    }
    return real(from, to);
  });
  assert.throws(() => view.dropHeldBack({key: 'id g1', reason: 'r'}), /crash/);
  t.mock.restoreAll();
  assert.equal(readDecisions(dir).drops.size, 1);
  assert.equal(contents(dir)['order-agent.json'], before['order-agent.json']);
  const next = await run(broker, dir, {date: '2026-11-25'});
  assert.deepEqual(next.view.heldBackFills(), [], 'the crash lost nothing');
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheOf(dir), 'utf8')).heldBack, []);

  const other = stateDir();
  const second = await run(unreadable(), other);
  fs.mkdirSync(path.join(other, DROPS_FILE));
  assert.throws(() => second.view.dropHeldBack({key: 'id g1', reason: 'r'}));
  assert.equal(second.view.heldBackFills().length, 1);
});

test('drops that only the cache has move to the file on its first write, or on the next saved sync', async () => {
  const withCached = async () => {
    const dir = stateDir();
    const broker = brokerWith({fills: [activity('g1', 'x1', 'buy', '2'), activity('g2', 'x2', 'buy', '1')]});
    await run(broker, dir);
    const cache = JSON.parse(fs.readFileSync(cacheOf(dir), 'utf8'));
    cache.heldBack = cache.heldBack.filter(h => h.row.id !== 'g1');
    cache.dropped = [{key: 'id g1', reason: 'old', at: '2026-11-23T16:00:00.000Z'}];
    fs.writeFileSync(cacheOf(dir), JSON.stringify(cache));
    return {dir, broker};
  };
  const a = await withCached();
  const before = contents(a.dir);
  const dry = await run(a.broker, a.dir, {persist: false});
  assert.deepEqual(dry.view.heldBackFills().map(f => f.fillId), ['g2'], 'honoured before it is moved');
  assert.deepEqual(contents(a.dir), before);
  await run(a.broker, a.dir);
  assert.deepEqual([...readDecisions(a.dir).drops.values()].map(d => [d.key, d.reason, d.at]), [['id g1', 'old', '2026-11-23T16:00:00.000Z']]);
  fs.rmSync(cacheOf(a.dir));
  const later = await run(a.broker, a.dir, {date: '2026-11-26'});
  assert.deepEqual(later.view.heldBackFills().map(f => f.fillId), ['g2']);
  await run(a.broker, a.dir, {date: '2026-11-27'});
  assert.equal(readDecisions(a.dir).lines, 1, 'moved once');

  // A crash between the two files: the cache still has it, and it is not written twice.
  const again = JSON.parse(fs.readFileSync(cacheOf(a.dir), 'utf8'));
  fs.writeFileSync(cacheOf(a.dir), JSON.stringify({...again, dropped: [{key: 'id g1', reason: 'old', at: '2026-11-23T16:00:00.000Z'}]}));
  await run(a.broker, a.dir, {date: '2026-11-28'});
  assert.equal(readDecisions(a.dir).lines, 1);

  const b = await withCached();
  const {view} = await run(b.broker, b.dir, {persist: true});
  view.dropHeldBack({key: 'id g2', reason: 'new'});
  assert.deepEqual([...readDecisions(b.dir).drops.keys()], ['id g1', 'id g2']);
});

test('what was dropped is listed with its order, and whose that turned out to be', async () => {
  const dir = stateDir();
  const broker = unreadable();
  const {view} = await run(broker, dir);
  assert.deepEqual(view.droppedFills(), []);
  view.dropHeldBack({key: 'id g1', reason: 'r'});
  const want = {key: 'id g1', fillId: 'g1', orderId: 'x1', symbol: 'SPY', side: 'buy', owner: null};
  assert.deepEqual(view.droppedFills(), [want]);
  broker.state.orders.push(order('x1', 'day-x-entry-0', {qty: '2', filled_qty: '2'}));
  assert.deepEqual((await run(broker, dir, {date: '2026-11-25'})).view.droppedFills(), [{...want, owner: 'day'}]);
});

// ---------------------------------------------------------------- released orders

/**
 * @description Swing's sell of 1, open at the first sync, then gone from Alpaca altogether.
 * @returns {Promise<{broker: FixtureBroker, dir: string}>} setup after the first sync
 */
async function vanished() {
  const sell = order('v1', 'swg-v-exit-0', {side: 'sell', qty: '1', filled_qty: '0', status: 'new', submitted_at: '2026-11-24T15:00:00Z'});
  const broker = brokerWith({open: [sell]});
  const dir = stateDir();
  await run(broker, dir);
  broker.state.openOrders = [];
  return {broker, dir, sell};
}

test('an order Alpaca no longer returns is listed, can be released, and then reserves nothing', async () => {
  const {broker, dir} = await vanished();
  const {view, journal} = await run(broker, dir, {date: '2026-11-25'});
  assert.equal(await sellable(view), '2');
  assert.deepEqual(view.laggingOrders(), [{
    orderId: 'v1',
    clientOrderId: 'swg-v-exit-0',
    symbol: 'SPY',
    side: 'sell',
    qty: '1',
    filledQty: '0',
    status: 'new',
    submittedAt: '2026-11-24T15:00:00Z',
    missingQty: '0',
    isOpen: false,
    isFinal: false,
    isDoubtful: false,
  }]);
  assert.deepEqual(await view.checkRelease('v1'), {orderId: 'v1', symbol: 'SPY', side: 'sell', missingQty: '0', why: 'Alpaca no longer has it (404)'});
  await view.releaseOrder({orderId: 'v1', reason: 'never reached the exchange'});
  assert.deepEqual(journal.of('ledger_order_released').map(e => [e.orderId, e.reason]), [['v1', 'never reached the exchange']]);
  assert.equal(await sellable(view), '3', 'at once');
  assert.deepEqual(view.laggingOrders(), []);
  assert.equal((await run(broker, dir, {date: '2026-11-25'})).journal.of('order_refresh_failed').length, 0, 'not asked for again');
  fs.rmSync(cacheOf(dir));
  const later = await run(broker, dir, {date: '2026-12-25'});
  assert.equal(await sellable(later.view), '3');
  assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1'], 'the ledger is untouched');
});

test('a released order that Alpaca shows again counts again: open, or filled with fills to come; its fills are applied', async () => {
  const {broker, dir, sell} = await vanished();
  const {view} = await run(broker, dir, {date: '2026-11-25'});
  await view.releaseOrder({orderId: 'v1', reason: 'r'});
  broker.state.openOrders = [sell];
  const open = await run(broker, dir, {date: '2026-11-26'});
  assert.equal(await sellable(open.view), '2', 'open after all');
  assert.deepEqual(open.view.laggingOrders(), [], 'open, and nothing is missing');
  broker.state.openOrders = [];
  broker.state.orders.push({...sell, status: 'filled', filled_qty: '1'});
  const filled = await run(broker, dir, {date: '2026-11-26'});
  assert.equal(await sellable(filled.view), '2', 'filled, its activity still to come');
  assert.deepEqual(filled.view.lagging(), {SPY: {buy: '0', sell: '1'}});
  broker.state.fills.push(activity('v-fill', 'v1', 'sell', '1', {transaction_time: '2026-11-26T15:00:00Z'}));
  const applied = await run(broker, dir, {date: '2026-11-27'});
  assert.equal(applied.view.book().SPY.qty, '2');
  assert.deepEqual(applied.view.lagging(), {});
});

test('a finished order whose filled quantity cannot be read can be released, and stays so while Alpaca says no more', async () => {
  const sell = order('v1', 'swg-v-exit-0', {side: 'sell', qty: '1', filled_qty: null, status: 'canceled', submitted_at: '2026-11-24T15:00:00Z'});
  const broker = brokerWith({orders: [sell]});
  const dir = stateDir();
  const {view} = await run(broker, dir);
  assert.equal(await sellable(view), '0');
  assert.equal(view.laggingOrders()[0].missingQty, null);
  assert.match((await view.checkRelease('v1')).why, /canceled.*filled quantity cannot be read/);
  await view.releaseOrder({orderId: 'v1', reason: 'r'});
  assert.equal(await sellable(view), '3');
  assert.deepEqual(view.lagging(), {});
  const later = await run(broker, dir, {date: '2026-11-25'});
  assert.deepEqual([await sellable(later.view), later.view.lagging()], ['3', {}]);
  sell.filled_qty = '1';
  broker.state.orders = broker.state.orders.map(o => (o.id === 'v1' ? {...o, filled_qty: '1'} : o));
  assert.equal(await sellable((await run(broker, dir, {date: '2026-11-25'})).view), '2', 'now it can be read');
});

test('release refuses: open orders, readable ones, unknown ones, failed reads, odd answers, no reason, no saved sync', async () => {
  const refuse = async (setup, why, {orderId = 'v1', reason = 'r', persist = true} = {}) => {
    const {broker, dir} = await vanished();
    const {view} = await run(broker, dir, {date: '2026-11-25', persist});
    setup(broker);
    const before = contents(dir);
    await assert.rejects(view.releaseOrder({orderId, reason}), why);
    assert.deepEqual(contents(dir), before);
    assert.equal(await sellable(view).catch(() => '2'), '2');
  };
  const answers = (fn) => {
    const answer = async (id) => {
      const o = fn(id);
      if(o instanceof Error) {
        throw o;
      }
      return o;
    };
    return (broker) => {
      broker.getOrder = answer;
    };
  };
  const v1 = order('v1', 'swg-v-exit-0', {side: 'sell', qty: '1', filled_qty: '0'});
  await refuse(answers(() => ({...v1, status: 'new'})), /still lists it as new/);
  await refuse(answers(() => ({...v1, status: 'pending_cancel'})), /still lists it as pending_cancel/);
  await refuse(answers(() => ({...v1, status: 'pending_cancel', filled_qty: null})), /still lists it/);
  await refuse(answers(() => ({...v1, status: 'filled', filled_qty: '1'})), /can be read.*adjust/);
  await refuse(answers(() => ({...v1, status: 'rejected', filled_qty: null})), /can be read/);
  await refuse(answers(() => ({...v1, id: 'other', status: 'canceled', filled_qty: null})), /no usable answer/);
  await refuse(answers(() => ({...v1, client_order_id: 'day-x-exit-0', status: 'canceled', filled_qty: null})), /not this agent's|no usable answer/);
  await refuse(answers(() => null), /no usable answer/);
  for(const err of [new BrokerError('down', 503, null), new BrokerError('rate', 429, null), new Error('not found 404')]) {
    // eslint-disable-next-line no-await-in-loop
    await refuse(answers(() => err), /could not be read/);
  }
  await refuse(() => {}, /no unsettled order/, {orderId: 's1'});
  await refuse(() => {}, /no unsettled order/, {orderId: 'nope'});
  await refuse(() => {}, /reason/, {reason: ''});
  await refuse(() => {}, /persist/, {persist: false});
  const {broker, dir, sell} = await vanished();
  broker.state.openOrders = [sell];
  const {view} = await run(broker, dir, {date: '2026-11-25'});
  broker.getOrder = async () => {
    throw new BrokerError('not found', 404, null);
  };
  await assert.rejects(view.releaseOrder({orderId: 'v1', reason: 'r'}), /lists it as open/);
});

test('a held-back sell of a released order still reserves', async () => {
  const {broker, dir} = await vanished();
  const row = activity('bad', 'v1', 'sell', '1', {price: 'x', transaction_time: '2026-11-24T15:30:00Z'});
  broker.state.fills.push(row);
  const {view} = await run(broker, dir, {date: '2026-11-25'});
  await view.releaseOrder({orderId: 'v1', reason: 'r'});
  assert.equal(await sellable(view), '2');
});

// ---------------------------------------------------------------- adjustments said not to be for an order

const adjustmentLine = (over = {}) => ({
  v: 1,
  type: 'adjustment',
  id: 'adj',
  agent: 'swing',
  symbol: 'SPY',
  side: 'buy',
  qty: '2',
  price: '600',
  time: '2026-11-25T17:00:00Z',
  reason: 'r',
  ...over,
});

/**
 * @description Swing has 3 SPY; its order of 2, open at the first sync, is gone from Alpaca and released.
 * @param {string} side Side of the order.
 * @returns {Promise<Object>} {broker, dir, late (its fill)}
 */
async function releasedOrder(side) {
  const gone = order('v1', 'swg-v-add-0', {side, qty: '2', filled_qty: '0', status: 'new', submitted_at: '2026-11-24T15:00:00Z'});
  const broker = brokerWith({open: [gone]});
  const dir = stateDir();
  await run(broker, dir);
  broker.state.openOrders = [];
  const {view} = await run(broker, dir, {date: '2026-11-25'});
  await view.releaseOrder({orderId: 'v1', reason: 'r'});
  assert.deepEqual(view.releasedOrders(), [{orderId: 'v1', symbol: 'SPY', side, qty: '2', submittedAt: '2026-11-24T15:00:00Z'}]);
  return {broker, dir, gone, late: activity('late', 'v1', side, '2', {transaction_time: '2026-11-25T15:00:00Z'})};
}

test('a late fill of an order that an adjustment names counts once; of one it is said not to be for, it is held back', async () => {
  for(const side of ['buy', 'sell']) {
    /* eslint-disable no-await-in-loop */
    const after = side === 'buy' ? '5' : '1';
    const named = await releasedOrder(side);
    appendFill(named.dir, adjustmentLine({side, orderId: 'v1'}));
    named.broker.state.fills.push(named.late);
    const once = await run(named.broker, named.dir, {date: '2026-11-26'});
    assert.equal(once.view.book().SPY.qty, after);
    assert.deepEqual([once.view.inconsistentSymbols(), once.view.possibleDoubleCounts()], [[], []]);

    const other = await releasedOrder(side);
    appendFill(other.dir, adjustmentLine({side, notFor: ['v1']}));
    const quiet = await run(other.broker, other.dir, {date: '2026-11-26'});
    assert.deepEqual([quiet.view.heldBackFills(), quiet.view.possibleDoubleCounts()], [[], []], 'nothing has turned up');
    other.broker.state.fills.push(other.late);
    for(const date of ['2026-11-26', '2026-11-27', '2026-12-27']) {
      const {view, journal} = await run(other.broker, other.dir, {date});
      assert.equal(view.book().SPY.qty, after, `${side} ${date}`);
      assert.deepEqual(view.inconsistentSymbols(), []);
      assert.deepEqual(view.heldBackFills().map(f => [f.fillId, f.owner, f.symbol]), [['late', 'swing', 'SPY']]);
      assert.match(view.heldBackFills()[0].reason, /double/);
      assert.deepEqual(view.possibleDoubleCounts(), ['SPY']);
      assert.deepEqual(journal.of('possible_double_count').map(e => [e.symbol, e.orderId, e.adjustmentId]), [['SPY', 'v1', 'adj']]);
      assert.equal(await sellable(view), side === 'buy' ? '5' : '0', 'a sell of it may have taken them');
      const read = await view.getFillActivitiesSince(new Date('2026-11-19T00:00:00Z'));
      assert.deepEqual(read.map(f => f.id), ['a1']);
    }
    // It was other shares after all: an adjustment that names it settles it, and the fill is not counted again.
    if(side === 'buy') {
      appendFill(other.dir, adjustmentLine({id: 'adj2', orderId: 'v1'}));
      const both = await run(other.broker, other.dir, {date: '2026-12-28'});
      assert.equal(both.view.book().SPY.qty, '7');
      assert.deepEqual([both.view.heldBackFills(), both.view.possibleDoubleCounts()], [[], []]);
    } else {
      // It was the same shares: dropped.
      const last = await run(other.broker, other.dir, {date: '2026-12-28'});
      last.view.dropHeldBack({key: 'id late', reason: 'the same shares'});
      const done = await run(other.broker, other.dir, {date: '2026-12-29'});
      assert.deepEqual([done.view.book().SPY.qty, await sellable(done.view)], ['1', '1']);
      assert.deepEqual([done.view.heldBackFills(), done.view.possibleDoubleCounts()], [[], []]);
    }
    /* eslint-enable no-await-in-loop */
  }
});

test('an order said not to be meant that is listed as filled, or a dropped row\'s that turns out to be ours, is flagged', async () => {
  const {broker, dir, gone} = await releasedOrder('buy');
  appendFill(dir, adjustmentLine({notFor: ['v1']}));
  broker.state.orders.push({...gone, status: 'canceled', filled_qty: '0'});
  const nothing = await run(broker, dir, {date: '2026-11-25'});
  assert.deepEqual([nothing.view.possibleDoubleCounts(), nothing.view.releasedOrders()], [[], []], 'it filled nothing');
  broker.state.orders = broker.state.orders.map(o => (o.id === 'v1' ? {...gone, status: 'filled', filled_qty: '2'} : o));
  const seen = await run(broker, dir, {date: '2026-11-25'});
  assert.deepEqual(seen.view.possibleDoubleCounts(), ['SPY']);
  assert.equal(seen.view.book().SPY.qty, '5');

  const other = unreadable();
  const where = stateDir();
  (await run(other, where)).view.dropHeldBack({key: 'id g1', reason: 'r'});
  appendFill(where, adjustmentLine({notFor: ['x1']}));
  assert.deepEqual((await run(other, where, {date: '2026-11-25'})).view.possibleDoubleCounts(), []);
  other.state.orders.push(order('x1', 'day-x-entry-0', {qty: '2', filled_qty: '2'}));
  assert.deepEqual((await run(other, where, {date: '2026-11-25'})).view.possibleDoubleCounts(), [], 'the other agent\'s');
  const own = stateDir();
  const mine = unreadable();
  (await run(mine, own)).view.dropHeldBack({key: 'id g1', reason: 'r'});
  appendFill(own, adjustmentLine({notFor: ['x1']}));
  mine.state.orders.push(order('x1', 'swg-x-entry-0', {qty: '2', filled_qty: '2'}));
  const flagged = await run(mine, own, {date: '2026-11-25'});
  assert.deepEqual([flagged.view.possibleDoubleCounts(), flagged.view.book().SPY.qty], [['SPY'], '5']);
});

test('only an adjustment of the same symbol and side is in doubt; each that excluded the order counts', async () => {
  // Another side, or another symbol: not the same shares, and the fill is booked.
  for(const over of [{side: 'sell', qty: '1'}, {symbol: 'MSFT'}]) {
    /* eslint-disable no-await-in-loop */
    const {broker, dir, late} = await releasedOrder('buy');
    appendFill(dir, adjustmentLine({...over, notFor: ['v1']}));
    broker.state.fills.push(late);
    const {view} = await run(broker, dir, {date: '2026-11-26'});
    assert.deepEqual([view.possibleDoubleCounts(), view.heldBackFills()], [[], []], JSON.stringify(over));
    assert.equal(view.book().SPY.qty, over.side === 'sell' ? '4' : '5');
    /* eslint-enable no-await-in-loop */
  }
  const {broker, dir, late} = await releasedOrder('buy');
  appendFill(dir, adjustmentLine({notFor: ['v1']}));
  appendFill(dir, adjustmentLine({id: 'other', side: 'sell', qty: '1', notFor: ['v1']}));
  broker.state.fills.push(late);
  const both = await run(broker, dir, {date: '2026-11-26'});
  assert.deepEqual(both.view.possibleDoubleCounts(), ['SPY'], 'a later one does not hide it');
  assert.deepEqual(both.view.doubtfulOrders().map(d => [d.orderId, d.adjustments.map(a => a.id)]), [['v1', ['adj']]]);

  // A dropped row without a readable symbol, excluded in two symbols.
  const odd = brokerWith({fills: [activity('g1', 'x1', 'buy', '2', {symbol: null})]});
  const where = stateDir();
  (await run(odd, where)).view.dropHeldBack({key: 'id g1', reason: 'r'});
  appendFill(where, adjustmentLine({notFor: ['x1']}));
  appendFill(where, adjustmentLine({id: 'm', symbol: 'MSFT', notFor: ['x1']}));
  odd.state.orders.push(order('x1', 'swg-x-entry-0', {symbol: null, qty: '2', filled_qty: '2'}));
  assert.deepEqual((await run(odd, where, {date: '2026-11-25'})).view.possibleDoubleCounts(), ['MSFT', 'SPY']);
  odd.state.orders = odd.state.orders.map(o => (o.id === 'x1' ? {...o, symbol: 'SPY'} : o));
  assert.deepEqual((await run(odd, where, {date: '2026-11-25'})).view.possibleDoubleCounts(), ['SPY']);
});

test('a decision about an adjustment that the ledger no longer has means nothing: the fill is booked', async () => {
  const {broker, dir, late} = await releasedOrder('buy');
  const line = {v: 1, orderId: 'v1', adjustmentId: 'adj', symbol: 'SPY', side: 'buy', reason: 'r', at: '2026-11-25T18:00:00.000Z'};
  appendDecisions(dir, [{...line, type: 'same', qty: '2', fillIds: ['late']}]);
  broker.state.fills.push(late);
  const {view} = await run(broker, dir, {date: '2026-11-26'});
  assert.deepEqual([view.book().SPY.qty, view.releasedOrders().length], ['5', 1]);
  for(const bad of [{qty: 2}, {qty: 'x'}, {fillIds: 'late'}, {adjustmentId: ''}, {orderId: ''}]) {
    assert.throws(() => appendDecisions(dir, [{...line, type: 'same', qty: '2', fillIds: [], ...bad}]), /malformed/);
  }
});

test('decisions about an order and an adjustment: parts add up and count once; lines without a part count as they did', () => {
  const dir = stateDir();
  const line = {v: 1, orderId: 'v1', adjustmentId: 'adj', symbol: 'SPY', side: 'buy', reason: 'r', at: '2026-11-25T18:00:00.000Z'};
  const same = (qty, over = {}) => ({...line, type: 'same', qty, fillIds: [], ...over});
  appendDecisions(dir, [
    same('2'), // from before: the first about the two counts
    same('4'), // and a second did nothing
    {...line, type: 'different'},
    same('1', {part: 1}),
    same('1', {part: 1}), // written twice
    same('3', {part: 2, adjustmentId: 'other'}),
    {...line, type: 'different', part: 2},
    same('5', {part: 3}),
  ]);
  const read = readDecisions(dir);
  assert.deepEqual([...read.doubles.values()].map(d => [d.type, d.adjustmentId, d.qty, d.part]), [
    ['same', 'adj', '2', undefined], ['same', 'adj', '1', 1], ['same', 'other', '3', 2], ['different', 'adj', undefined, 2],
    ['same', 'adj', '5', 3]]);
  assert.equal(read.lines, 8);
  const first = stateDir();
  appendDecisions(first, [{...line, type: 'different'}, same('2'), same('2', {part: 1})]);
  assert.deepEqual([...readDecisions(first).doubles.values()].map(d => [d.type, d.part]), [['different', undefined], ['same', 1]]);
  for(const part of [0, -1, 1.5, '1', null]) {
    assert.throws(() => appendDecisions(dir, [same('1', {part})]), /malformed part/, String(part));
    assert.throws(() => appendDecisions(dir, [{...line, type: 'different', part}]), /malformed part/, String(part));
  }
});

// ---------------------------------------------------------------- migration

test('migrateSwing: dry proves and writes nothing; an oversell refuses; the proof shows both sides', async () => {
  const dir = stateDir({SPY: {qty: 3, avgCost: 600}});
  const before = contents(dir);
  const opts = {broker: brokerWith(), stateDir: dir, now: () => new Date('2026-11-24T16:00:00Z')};
  const dry = await migrateSwing({...opts, isDry: true});
  assert.deepEqual(contents(dir), before);
  assert.equal(dry.fills, 1);
  assert.deepEqual(dry.proof, {
    symbols: [{symbol: 'SPY', qty: '3', costBasisQty: 3, avgCost: 600, costBasisAvgCost: 600}],
    realizedPnlUsd: 0,
    costBasisRealizedPnlUsd: 0,
    isRealizedCompared: true,
  });
  assert.match(dry.sha256, /^[0-9a-f]{64}$/);
  // What was shown is what is written, or nothing is.
  await assert.rejects(migrateSwing({...opts, expect: 'other'}), /changed since/);
  assert.deepEqual(contents(dir), before);
  const done = await migrateSwing({...opts, expect: dry.sha256});
  assert.deepEqual(done, dry);
  assert.deepEqual(readLedger(dir).map(l => l.fillId), ['a1']);

  // Sold more than was bought, then bought again: the moving average never saw it, the lots did.
  const broker = brokerWith({
    orders: [order('s2', 'swg-b-exit-0', {side: 'sell', qty: '4', filled_qty: '4'}), order('s3', 'swg-c-entry-0', {qty: '2', filled_qty: '2'})],
    fills: [
      activity('a2', 's2', 'sell', '4', {transaction_time: '2026-11-20T16:00:00Z'}),
      activity('a3', 's3', 'buy', '2', {transaction_time: '2026-11-20T17:00:00Z'}),
    ],
  });
  const odd = stateDir({SPY: {qty: 2, avgCost: 600}});
  const was = contents(odd);
  for(const isDry of [true, false]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(migrateSwing({...opts, broker, stateDir: odd, isDry}), /refused.*sold 1 more SPY than/);
  }
  assert.deepEqual(contents(odd), was);
});
