/*
 * What the day agent holds, and the facts that travel with it: when its first fill was, and the horizon, stop and target recorded at
 * the buy. Fixture exchange and temp directories only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {holdingsOf, readFacts, tightenFacts} = require('../src/holdings');
const {ORDER_PLAN_FILE, readOrderPlans, recordOrderPlan, tightenOrderPlan} = require('../src/order-plan');
const {createAgentView} = require('../src/agent-view');
const {getAgent} = require('../src/agents');
const {evaluate} = require('../src/risk-gate');
const {readLedger} = require('../src/lots');
const {Exchange, migratedState, daysAgo} = require('./exchange');
const {NOW, makeDayLimits, makeSnapshot} = require('./helpers');

const day = getAgent('day');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'holdings-'));
const FACTS = {horizon: 'two_day', stop: 95, target: 110};

/**
 * @description A journal that keeps what it is given.
 * @returns {Object} {write, of}
 */
function memoryJournal() {
  const rows = [];
  return {write: (event, data) => rows.push({event, ...data}), of: event => rows.filter(r => r.event === event)};
}

let serial = 0;

/**
 * @description A ledger line.
 * @param {string} side Side.
 * @param {string} qty Quantity.
 * @param {string} time HH:MM (UTC) on 2026-11-23, or a whole timestamp.
 * @param {Object} [o] Overrides.
 * @returns {Object} line
 */
function line(side, qty, time, o = {}) {
  serial += 1;
  return {
    v: 1,
    type: 'fill',
    fillId: `f${String(serial).padStart(4, '0')}`,
    orderId: `o${serial}`,
    clientOrderId: `day-c${serial}-x-0`,
    agent: 'day',
    symbol: 'SPY',
    side,
    qty,
    price: '100',
    time: time.length > 5 ? time : `2026-11-23T${time}:00.5Z`,
    planEntryId: 'p1',
    kind: 'entry',
    ...o,
  };
}

const records = entries => new Map(entries.map(([id, r]) => [id, {planEntryId: 'p1', kind: 'entry', at: NOW.toISOString(), ...r}]));
const buyOf = (clientOrderId, qty, time, o = {}) => line('buy', qty, time, {clientOrderId, ...o});
const R1 = records([['day-c1-entry-0', FACTS]]);

test('a holding has its first fill\'s time, exact quantity, plan entry and recorded facts', () => {
  const lines = [buyOf('day-c1-entry-0', '0.333333333', '15:02'), buyOf('day-c1-entry-0', '0.1', '15:00')];
  const firstFillTime = '2026-11-23T15:00:00.5Z';
  assert.deepEqual(holdingsOf(lines, R1), [{symbol: 'SPY', qty: '0.433333333', firstFillTime, ...FACTS, planEntryId: 'p1'}]);
  assert.deepEqual(holdingsOf([], R1), []);
});

test('partial fills share the first one\'s time, also when a partial exit has sold that lot', () => {
  const lines = [
    buyOf('day-c1-entry-0', '1', '15:00'), buyOf('day-c1-entry-0', '2', '15:05'),
    line('sell', '1.5', '15:10'), buyOf('day-c1-entry-0', '1', '15:20'),
  ];
  const [h] = holdingsOf(lines, R1);
  assert.deepEqual([h.qty, h.firstFillTime], ['2.5', '2026-11-23T15:00:00.5Z'], 'the first lot is gone; the holding is the same');
});

test('sold out and bought again the same day: a new clock and the new order\'s facts', () => {
  const two = records([['day-c1-entry-0', FACTS], ['day-c2-entry-0', {horizon: 'same_day', stop: 90, target: null}]]);
  const lines = [
    buyOf('day-c1-entry-0', '1', '15:00'), line('sell', '0.4', '15:30'), line('sell', '0.6', '15:31'),
    buyOf('day-c2-entry-0', '2', '17:00', {planEntryId: 'p2'}),
  ];
  const firstFillTime = '2026-11-23T17:00:00.5Z';
  const facts = {horizon: 'same_day', stop: 90, target: null};
  assert.deepEqual(holdingsOf(lines, two), [{symbol: 'SPY', qty: '2', firstFillTime, ...facts, planEntryId: 'p2'}]);
  // What is left of 1e-6 shares or less is nothing: no holding of its own, and no old clock for the next one.
  const dust = [buyOf('day-c1-entry-0', '1', '15:00'), line('sell', '0.9999995', '15:30')];
  assert.deepEqual(holdingsOf(dust, two), []);
  assert.equal(holdingsOf([...dust, lines[3]], two)[0].firstFillTime, firstFillTime);
});

test('a fill published late still counts in its place, and symbols are separate', () => {
  const late = buyOf('day-c1-entry-0', '1', '14:59');
  const other = buyOf('day-c9-entry-0', '3', '16:00', {symbol: 'QQQ'});
  const found = holdingsOf([buyOf('day-c1-entry-0', '1', '15:00'), other, late], R1);
  assert.deepEqual(found.map(h => [h.symbol, h.qty, h.firstFillTime]), [
    ['QQQ', '3', '2026-11-23T16:00:00.5Z'], ['SPY', '2', '2026-11-23T14:59:00.5Z'],
  ]);
});

test('without a readable record there are no facts: same_day and a default stop are the executor\'s to apply', () => {
  const none = {horizon: null, stop: null, target: null};
  const buy = buyOf('day-c1-entry-0', '1', '15:00');
  const of = (r, lines = [buy]) => {
    const [{horizon, stop, target}] = holdingsOf(lines, r);
    return {horizon, stop, target};
  };
  assert.deepEqual(of(new Map()), none);
  const bad = [{}, {...FACTS, horizon: 'week'}, {...FACTS, stop: '95'}, {...FACTS, stop: 0}, {...FACTS, stop: null}, {...FACTS, target: 'x'},
    {...FACTS, target: -1}, {...FACTS, target: undefined}, {horizon: 'two_day'}];
  bad.forEach(r => assert.deepEqual(of(records([['day-c1-entry-0', r]])), none, JSON.stringify(r)));
  assert.deepEqual(of(R1, [{...buy, clientOrderId: null}]), none);
  // Shares an adjustment added have no record, unless it names an order whose fills say which.
  const added = {...line('buy', '1', '15:30'), type: 'adjustment', id: 'a1', reason: 'r', orderId: undefined, clientOrderId: undefined};
  assert.deepEqual(of(R1, [added]), none);
  assert.deepEqual(of(R1, [buy, added]), {horizon: null, stop: 95, target: 110}, 'what is known of the stop and target still counts');
  assert.deepEqual(of(R1, [buy, {...added, orderId: buy.orderId}]), FACTS);
});

test('two orders in one holding: the tightest of their facts', () => {
  const r = records([['day-c1-entry-0', FACTS], ['day-c2-entry-0', {horizon: 'same_day', stop: 93, target: 105}]]);
  const [h] = holdingsOf([buyOf('day-c1-entry-0', '1', '15:00'), buyOf('day-c2-entry-0', '1', '15:05')], r);
  assert.deepEqual([h.horizon, h.stop, h.target], ['same_day', 95, 105]);
});

test('tightenFacts: an earlier horizon, a higher stop and a lower target; anything looser is ignored and said', () => {
  const t = next => tightenFacts(FACTS, next);
  assert.deepEqual(t({horizon: 'same_day', stop: 96, target: 109}), {
    facts: {horizon: 'same_day', stop: 96, target: 109},
    changes: [{field: 'horizon', from: 'two_day', to: 'same_day'}, {field: 'stop', from: 95, to: 96}, {field: 'target', from: 110, to: 109}],
    ignored: [],
  });
  const loose = t({horizon: 'two_day', stop: 94, target: 111});
  assert.deepEqual([loose.facts, loose.changes], [FACTS, []]);
  assert.deepEqual(loose.ignored, [{field: 'stop', held: 95, asked: 94}, {field: 'target', held: 110, asked: 111}]);
  const longer = tightenFacts({...FACTS, horizon: 'same_day'}, {horizon: 'two_day'});
  assert.deepEqual([longer.facts.horizon, longer.ignored], ['same_day', [{field: 'horizon', held: 'same_day', asked: 'two_day'}]]);
  // Each on its own.
  assert.deepEqual(t({stop: 99, target: 120}).facts, {...FACTS, stop: 99});
  assert.deepEqual(t({}), {facts: FACTS, changes: [], ignored: []});
  assert.deepEqual(t({horizon: null, stop: null, target: null}).facts, FACTS, 'nothing said is nothing changed');
  const first = tightenFacts({horizon: 'same_day', stop: null, target: null}, {stop: 90, target: 120});
  assert.deepEqual(first.facts, {horizon: 'same_day', stop: 90, target: 120}, 'a first stop or target is tighter than none');
  for(const bad of [{horizon: 'week'}, {stop: '99'}, {stop: NaN}, {stop: Infinity}, {stop: -1}, {target: '1'}, {target: 0}, {target: -5}]) {
    assert.deepEqual([t(bad).facts, t(bad).ignored.length], [FACTS, 1], JSON.stringify(bad));
  }
});

test('order-plan.json: facts are recorded, old records still load, and only tighter facts replace them', () => {
  const dir = tmp();
  const journal = memoryJournal();
  const file = path.join(dir, ORDER_PLAN_FILE);
  const old = {planEntryId: 'p0', kind: 'entry', at: NOW.toISOString()};
  fs.writeFileSync(file, JSON.stringify({'day-old-entry-0': old}));
  const o = {now: NOW, journal};
  recordOrderPlan(dir, {clientOrderId: 'day-c1-entry-0', planEntryId: 'p1', kind: 'entry'}, {...o, exit: FACTS});
  recordOrderPlan(dir, {clientOrderId: 'day-c2-exit-0', planEntryId: 'p1', kind: 'exit'}, o);
  const read = () => readOrderPlans(dir, journal);
  assert.deepEqual(read().get('day-old-entry-0'), old);
  assert.equal(readFacts(read().get('day-old-entry-0')), null);
  assert.deepEqual(readFacts(read().get('day-c1-entry-0')), FACTS);
  assert.equal(readFacts(read().get('day-c2-exit-0')), null);
  assert.deepEqual(read().get('day-c2-exit-0'), {planEntryId: 'p1', kind: 'exit', at: NOW.toISOString()}, 'as before without facts');
  // Unusable facts are not recorded, and that is journaled.
  recordOrderPlan(dir, {clientOrderId: 'day-c3-entry-0', planEntryId: 'p3', kind: 'entry'}, {...o, exit: {...FACTS, stop: 0}});
  assert.deepEqual(read().get('day-c3-entry-0'), {planEntryId: 'p3', kind: 'entry', at: NOW.toISOString()});
  assert.equal(journal.of('exit_facts_unusable').length, 1);

  tightenOrderPlan(dir, {planEntryId: 'p1', horizon: 'same_day', stop: 97, target: 111}, o);
  assert.deepEqual(readFacts(read().get('day-c1-entry-0')), {horizon: 'same_day', stop: 97, target: 110});
  tightenOrderPlan(dir, {planEntryId: 'p1', horizon: 'two_day', stop: 96, target: 200}, o);
  assert.deepEqual(readFacts(read().get('day-c1-entry-0')), {horizon: 'same_day', stop: 97, target: 110}, 'never looser');
  assert.deepEqual(read().get('day-old-entry-0'), old, 'other entries stay');
  assert.deepEqual(read().get('day-c2-exit-0'), {planEntryId: 'p1', kind: 'exit', at: NOW.toISOString()});
  const before = fs.statSync(file).mtimeMs;
  tightenOrderPlan(dir, {planEntryId: 'nobody', horizon: 'same_day', stop: 99, target: 1}, o);
  assert.equal(fs.statSync(file).mtimeMs, before, 'nothing to tighten: not written');
});

/**
 * @description A gate-approved day buy of 0.1 SPY.
 * @returns {Object} order
 */
function approvedBuy() {
  const intent = {symbol: 'SPY', side: 'buy', qty: 0.1, limit_price: 600, kind: 'entry', plan_entry_id: 'rv1-1', confidence: 0.9, rationale: 'r'};
  const snapshot = makeSnapshot({agentId: 'day', lossFillTimes: {}});
  return evaluate({intents: [intent]}, snapshot, makeDayLimits(), {now: NOW, cycleId: 'c1', agent: day}).approved[0];
}

test('the view records the facts before the POST, and holdings() has them after a restart', async () => {
  const ex = new Exchange({prices: {SPY: 600, QQQ: 500}});
  ex.trade({tag: 'day-c0-entry-0', symbol: 'QQQ', side: 'buy', qty: 1, price: 500, at: daysAgo(1)});
  const dir = migratedState(ex, 'day');
  const journal = memoryJournal();
  const make = () => createAgentView({broker: ex, agent: day, stateDir: dir, journal});
  const view = make();
  await view.sync({persist: true});
  const a = approvedBuy();
  let atPost = null;
  const post = ex.submitOrder.bind(ex);
  let given = null;
  ex.submitOrder = async (...args) => {
    given = args;
    atPost = JSON.parse(fs.readFileSync(path.join(dir, ORDER_PLAN_FILE), 'utf8'))[a.clientOrderId];
    return post(...args);
  };
  view.setExitFacts(new Map([['rv1-1', FACTS], ['rv1-2', {...FACTS, stop: 1}]]));
  await view.submitOrder(a);
  assert.deepEqual(given, [a], 'the broker is given the order alone');
  assert.deepEqual([atPost.planEntryId, atPost.kind, readFacts(atPost)], ['rv1-1', 'entry', FACTS]);
  const placed = ex.state.orders.find(o => o.client_order_id === a.clientOrderId);
  ex.fill(placed, {qty: '0.04', price: 599, at: new Date(Date.now() - 2000)});
  ex.fill(placed, {price: 600, at: new Date(Date.now() - 1000)});
  const again = make();
  assert.throws(() => again.holdings(), /has not completed a sync/);
  await again.sync({persist: true});
  const [qqq, spy] = again.holdings();
  assert.deepEqual([qqq.symbol, qqq.horizon, qqq.stop, qqq.target], ['QQQ', null, null, null]);
  const first = ex.state.fills.find(f => f.symbol === 'SPY');
  assert.deepEqual(spy, {symbol: 'SPY', qty: '0.1', firstFillTime: first.transaction_time, ...FACTS, planEntryId: 'rv1-1'});
  assert.equal(readLedger(dir).length, 3);
});
