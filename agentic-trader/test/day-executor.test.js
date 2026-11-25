/*
 * The day agent's executor: forced exits, stops, targets, repricing and entries. Pure: made-up snapshots, no state, no
 * network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {dayIntents, exitFactsOf, exitLimit} = require('../src/day-executor');
const {deadlineFor, closeOf, openOf, sessionStarts, tradingDays} = require('../src/market-calendar');
const {holdingsOf, readFacts, tightenFacts} = require('../src/holdings');
const {approveCancel, evaluate} = require('../src/risk-gate');
const {getAgent} = require('../src/agents');
const {etDate} = require('../src/time');
const {formatQty, parseQty} = require('../src/lots');
const {rowsFor} = require('./market-days');
const {makeDayLimits, makeLimits, makeSnapshot} = require('./helpers');

const day = getAgent('day');
const limits = makeDayLimits();
const calendar = rowsFor('2026-11-09', '2026-12-18');
const MINUTE = 60e3;
const MON_11 = '2026-11-23T16:05:00.000Z'; // Monday 11:05 ET, in the 11:00 session
const at = iso => new Date(iso);
const plus = (iso, minutes) => new Date(Date.parse(iso) + (minutes * MINUTE)).toISOString();

/**
 * @description A holding, as the view has it.
 * @param {Object} [o] Overrides.
 * @returns {Object} holding
 */
const holding = (o = {}) => ({
  symbol: 'SPY',
  qty: '0.15',
  firstFillTime: '2026-11-23T15:00:00.123Z',
  horizon: 'two_day',
  stop: 95,
  target: 110,
  shortenedAt: null,
  planEntryId: 'p1',
  clientOrderIds: ['day-c1-entry-0'],
  ...o,
});

/**
 * @description A position of a holding's.
 * @param {Object} h Holding.
 * @param {Object} [o] Overrides.
 * @returns {Object} position
 */
const positionOf = (h, o = {}) => ({
  symbol: h.symbol,
  qty: h.qty,
  qty_available: h.qty,
  avg_entry_price: '100',
  market_value: String(Number(h.qty) * 100),
  side: 'long',
  asset_class: 'us_equity',
  ...o,
});

/**
 * @description A buy entry of the plan.
 * @param {Object} [o] Overrides.
 * @returns {Object} entry
 */
const buyEntry = (o = {}) => ({
  id: 'e1',
  symbol: 'QQQ',
  action: 'buy',
  targetUsd: 80,
  confidence: 0.9,
  thesis: 'because',
  horizon: 'same_day',
  entry: {limitPriceMax: 110, validUntil: '2026-11-23'},
  exitPlan: {stopPrice: 95, targetPrice: 120, reviewBy: '2026-11-23'},
  createdAt: '2026-11-23T16:01:00.000Z',
  status: 'active',
  ...o,
});

const holdEntry = (o = {}) => buyEntry({id: 'h1', symbol: 'SPY', action: 'hold', targetUsd: null, entry: null, exitPlan: null, horizon: undefined, ...o});
const exitEntry = (o = {}) => holdEntry({id: 'x1', action: 'exit', thesis: 'done', ...o});

const IDS = {};

/**
 * @description An open order of the day agent's.
 * @param {Object} [o] Overrides; kind: that of its client order id.
 * @returns {Object} order
 */
function order({kind = 'exit', ...o} = {}) {
  IDS.n = (IDS.n || 0) + 1;
  return {
    id: `bbbbbbbb-0000-0000-0000-${String(IDS.n).padStart(12, '0')}`,
    client_order_id: `day-c${IDS.n}-${kind}-0`,
    symbol: 'SPY',
    side: 'sell',
    qty: '0.15',
    filled_qty: '0',
    limit_price: '99',
    status: 'new',
    submitted_at: plus(MON_11, -5),
    ...o,
  };
}

/**
 * @description Runs the executor.
 * @param {Object} [o] {now, holdings, positions (default: the holdings'), prices {symbol: price}, quoteAges {symbol:
 *   seconds}, previous {symbol: previous close}, orders, entries, calendar, limits, clock, assets, lastRun,
 *   snap (snapshot overrides), mayReprice}.
 * @returns {Object} result
 */
function run(o = {}) {
  const now = o.now || MON_11;
  const holdings = o.holdings || [];
  const prices = {SPY: 100, QQQ: 100, MSFT: 100, AAPL: 100, NVDA: 100, JPM: 100, ...o.prices};
  const quotes = {};
  for(const [s, price] of Object.entries(prices).filter(([, p]) => p !== null)) {
    quotes[s] = {price, timestamp: plus(now, -((o.quoteAges || {})[s] || 10) / 60)};
  }
  const close = closeOf(etDate(at(now)), calendar);
  const snapshot = makeSnapshot({
    agentId: 'day',
    takenAt: now,
    lossFillTimes: {},
    todayEtDate: etDate(at(now)),
    positions: o.positions || holdings.map(h => positionOf(h)),
    openOrders: o.orders || [],
    quotes,
    snapshots: Object.fromEntries(Object.entries(o.previous || {}).map(([s, c]) => [s, {prevDailyBar: {c}}])),
    clock: {is_open: true, next_close: close ? close.toISOString() : plus(now, 300), ...o.clock},
  });
  Object.assign(snapshot.assets, o.assets);
  Object.assign(snapshot, o.snap);
  const args = {
    plan: o.plan === undefined ? {entries: o.entries || []} : o.plan,
    snapshot,
    limits: o.limits || limits,
    openLots: holdings,
    calendar: o.calendar === undefined ? calendar : o.calendar,
    now: at(now),
    ...o.lastRun ? {lastRun: o.lastRun} : {},
    ...o.mayReprice === undefined ? {} : {mayReprice: o.mayReprice},
  };
  const before = JSON.stringify(args);
  const out = dayIntents(args);
  assert.equal(JSON.stringify(args), before, 'its inputs are not changed');
  return {...out, snapshot, now: at(now)};
}

const sold = res => res.intents.filter(i => i.side === 'sell').map(i => [i.symbol, i.kind, i.limit_price]);
const bought = res => res.intents.filter(i => i.side === 'buy').map(i => i.symbol);
const types = res => res.events.map(e => e.type);
const one = (res, type) => res.events.find(e => e.type === type);
const cancelled = res => res.cancels.map(c => [c.order.symbol, c.reason]);

// ---------------------------------------------------------------- deadlines

test('two_day: nothing before 30 minutes before the close of the second trading day; from then on every call until gone', () => {
  const holdings = [holding()]; // Monday
  for(const now of ['2026-11-23T20:59:00Z', '2026-11-24T20:59:00Z', '2026-11-25T20:29:59Z']) {
    assert.deepEqual(sold(run({now, holdings})), [], now);
  }
  for(const now of ['2026-11-25T20:30:00Z', '2026-11-25T20:35:00Z', '2026-11-25T20:40:00Z']) {
    const res = run({now, holdings});
    assert.deepEqual(sold(res), [['SPY', 'exit', 99]], now);
    assert.equal(one(res, 'deadline_reached').detail.deadline, '2026-11-25T20:30:00.000Z');
  }
  const left = run({now: '2026-11-25T20:45:00Z', holdings: [holding({qty: '0.05'})]});
  assert.deepEqual(left.intents.map(i => i.qty), [0.05], 'what a partial exit left');
});

test('same_day: 30 minutes before the close, and on a half day before that close', () => {
  const same = holding({horizon: 'same_day'});
  assert.deepEqual(sold(run({now: '2026-11-23T20:29:00Z', holdings: [same]})), []);
  assert.deepEqual(sold(run({now: '2026-11-23T20:30:00Z', holdings: [same]})), [['SPY', 'exit', 99]]);
  const friday = holding({horizon: 'same_day', firstFillTime: '2026-11-27T15:31:00Z'});
  assert.deepEqual(sold(run({now: '2026-11-27T17:29:00Z', holdings: [friday]})), []);
  assert.deepEqual(sold(run({now: '2026-11-27T17:30:00Z', holdings: [friday]})), [['SPY', 'exit', 99]]);
});

test('Review Focus 4: bought Wednesday Nov 25 (two_day) it is sold Monday Nov 30; bought Tuesday, at 12:30 on the half day', () => {
  const wednesday = [holding({firstFillTime: '2026-11-25T15:00:00Z'})];
  for(const now of ['2026-11-25T20:55:00Z', '2026-11-27T17:55:00Z', '2026-11-30T20:25:00Z']) {
    assert.deepEqual(sold(run({now, holdings: wednesday})), [], now);
  }
  assert.equal(sold(run({now: '2026-11-30T20:30:00Z', holdings: wednesday})).length, 1);
  const tuesday = [holding({firstFillTime: '2026-11-24T15:00:00Z'})];
  assert.deepEqual(sold(run({now: '2026-11-27T17:25:00Z', holdings: tuesday})), []);
  const due = run({now: '2026-11-27T17:30:00Z', holdings: tuesday});
  assert.deepEqual([sold(due).length, types(due).includes('deadline_reached')], [1, true]);
  const next = run({now: '2026-11-30T14:31:00Z', holdings: tuesday});
  assert.deepEqual([sold(next).length, types(next).includes('holding_overdue')], [1, true], 'and first thing after it');
});

test('weeks the clocks change: 30 minutes before 16:00 in New York', () => {
  const rows = rowsFor('2026-10-19', '2026-11-13');
  const clock = now => ({is_open: true, next_close: closeOf(etDate(at(now)), rows).toISOString()});
  const at2 = (now, h) => sold(run({now, holdings: [h], calendar: rows, clock: clock(now)})).length;
  const friday = holding({firstFillTime: '2026-10-30T15:00:00Z'});
  assert.deepEqual([at2('2026-11-03T19:35:00Z', friday), at2('2026-11-03T20:30:00Z', friday)], [0, 1]);
  const same = holding({firstFillTime: '2026-10-30T15:00:00Z', horizon: 'same_day'});
  assert.deepEqual([at2('2026-10-30T19:29:00Z', same), at2('2026-10-30T19:30:00Z', same)], [0, 1]);
});

test('overdue: sold from the next open, before anything else', () => {
  const holdings = [
    holding({symbol: 'AAPL', firstFillTime: '2026-11-25T14:35:00Z'}), // stop
    holding({symbol: 'MSFT', firstFillTime: '2026-11-20T15:00:00Z'}), // overdue since Tuesday
  ];
  const res = run({now: '2026-11-25T14:40:00Z', holdings, prices: {AAPL: 90}});
  assert.deepEqual(sold(res), [['MSFT', 'exit', 99], ['AAPL', 'stop', 89.1]]);
  assert.match(one(res, 'holding_overdue').alertKey, /MSFT.*2026-11-25/);
});

test('bought after its own same-day deadline: due at once', () => {
  const late = holding({horizon: 'same_day', firstFillTime: '2026-11-23T20:40:00Z'});
  const res = run({now: '2026-11-23T20:41:00Z', holdings: [late]});
  assert.deepEqual([sold(res).length, types(res).includes('holding_overdue')], [1, true]);
});

test('maxHoldTradingDays 1: the next trading day, whatever the horizon says', () => {
  const tight = makeDayLimits({maxHoldTradingDays: 1});
  assert.equal(sold(run({now: '2026-11-24T20:30:00Z', holdings: [holding()], limits: tight})).length, 1);
  assert.equal(sold(run({now: '2026-11-24T20:30:00Z', holdings: [holding()]})).length, 0);
});

test('the clock\'s close counts when it is the earlier', () => {
  const same = holding({horizon: 'same_day'});
  const clock = {next_close: '2026-11-23T18:00:00.000Z'};
  assert.deepEqual(sold(run({now: '2026-11-23T17:29:00Z', holdings: [same], clock})), []);
  assert.deepEqual(sold(run({now: '2026-11-23T17:30:00Z', holdings: [same], clock})), [['SPY', 'exit', 99]]);
  assert.deepEqual(sold(run({now: '2026-11-23T17:50:00Z', holdings: [same], clock})), [['SPY', 'exit', 98]]);
});

test('a position without a known purchase time, or whose time cannot be read, is sold now', () => {
  const pos = positionOf(holding());
  const unknown = run({positions: [pos], holdings: []});
  assert.deepEqual([sold(unknown).length, types(unknown).includes('holding_overdue')], [1, true]);
  assert.equal(sold(run({holdings: [holding({firstFillTime: 'noon'})]})).length, 1);
  const snapshot = makeSnapshot();
  assert.throws(() => dayIntents({plan: null, snapshot, limits, calendar, now: at(MON_11)}), /openLots/);
});

// ---------------------------------------------------------------- priority

test('overdue, deadline, stop, target, Claude exit, then entries; one sell per symbol, for all that is sellable', () => {
  const now = '2026-11-25T15:00:00Z';
  const recent = {firstFillTime: '2026-11-25T14:40:00Z'};
  const holdings = [
    holding({symbol: 'AAPL', ...recent}),
    holding({symbol: 'JPM', ...recent}),
    holding({symbol: 'MSFT', ...recent}),
    holding({symbol: 'NVDA', firstFillTime: '2026-11-19T15:00:00Z'}),
    holding({symbol: 'SPY', horizon: 'same_day', firstFillTime: '2026-11-25T14:40:00Z'}),
  ];
  const entries = [buyEntry({createdAt: '2026-11-25T14:50:00.000Z'}), exitEntry({symbol: 'AAPL', createdAt: '2026-11-25T14:50:00.000Z'})];
  const clock = {next_close: '2026-11-25T16:10:00.000Z'};
  const prices = {JPM: 111, MSFT: 94};
  // SPY's deadline is 15:40 by the clock's close; at 15:00 it is not due yet.
  const early = run({now, holdings, entries, prices, clock});
  assert.deepEqual(early.intents.map(i => `${i.symbol} ${i.kind}`), ['NVDA exit', 'MSFT stop', 'JPM target', 'AAPL exit', 'QQQ entry']);
  const later = run({now: '2026-11-25T15:40:00Z', holdings, entries, prices, clock});
  assert.deepEqual(later.intents.map(i => `${i.symbol} ${i.kind}`), ['NVDA exit', 'SPY exit', 'MSFT stop', 'JPM target', 'AAPL exit']);
});

test('one symbol with every reason to sell gets one sell, for the first of them', () => {
  const h = holding({qty: '0.333333333', horizon: 'same_day', stop: 101, target: 99});
  const entries = [exitEntry(), holdEntry({action: 'trim', targetUsd: 5})];
  const of = (now, o = {}) => run({now, holdings: [h], entries, ...o});
  const due = of('2026-11-23T20:30:00Z');
  assert.deepEqual(due.intents.map(i => [i.kind, i.qty, i.plan_entry_id]), [['exit', 0.333333333, 'p1']]);
  assert.match(due.intents[0].rationale, /deadline/);
  assert.deepEqual(sold(of(MON_11)), [['SPY', 'stop', 99]]);
  assert.deepEqual(sold(of(MON_11, {holdings: [{...h, stop: 90}]})), [['SPY', 'target', 99]]);
  const claude = of(MON_11, {holdings: [{...h, stop: 90, target: 120}]});
  assert.deepEqual(claude.intents.map(i => [i.kind, i.plan_entry_id, i.rationale]), [['exit', 'x1', 'done']]);
  const partly = of(MON_11, {positions: [positionOf(h, {qty_available: '0.2'})]});
  assert.deepEqual(partly.intents.map(i => i.qty), [0.2], 'what is available');
});

test('trims do not exist; an exit from before the holding is not for it', () => {
  const trim = run({holdings: [holding()], entries: [holdEntry({action: 'trim', targetUsd: 5})]});
  assert.deepEqual([trim.intents, types(trim)], [[], ['trim_ignored']]);
  const early = exitEntry({createdAt: '2026-11-23T14:50:00.000Z'});
  const stale = run({holdings: [holding()], entries: [early]});
  assert.deepEqual([stale.intents, types(stale)], [[], ['exit_stale']]);
  assert.equal(run({holdings: [holding()], entries: [exitEntry({createdAt: '?'})]}).intents.length, 1);
  const inactive = ['filled', 'expired', 'superseded'].map(status => exitEntry({id: status, status}));
  assert.deepEqual(run({holdings: [holding()], entries: inactive}).intents, []);
});

// ---------------------------------------------------------------- stops, targets, tightening

test('stops and targets come from the holding, and the result says what the second look needs', () => {
  const res = run({holdings: [holding()], prices: {SPY: 94.5}, entries: []});
  assert.deepEqual(sold(res), [['SPY', 'stop', 93.56]]); // 93.555 rounded up
  assert.deepEqual(res.triggers, {entries: [{id: 'p1', symbol: 'SPY', exitPlan: {stopPrice: 95, targetPrice: 110}}]});
  assert.equal(res.intents[0].plan_entry_id, 'p1');
  assert.deepEqual(sold(run({holdings: [holding()], prices: {SPY: 95}})), [['SPY', 'stop', 94.05]], 'at the stop');
  assert.deepEqual(sold(run({holdings: [holding()], prices: {SPY: 110}})), [['SPY', 'target', 108.9]], 'at the target');
  assert.deepEqual(sold(run({holdings: [holding({target: null})], prices: {SPY: 500}})), []);
});

test('two holdings never share an id in the triggers', () => {
  const unusable = [holding({symbol: 'JPM', planEntryId: null}), holding({symbol: 'AAPL', planEntryId: 'x'.repeat(101)})];
  const holdings = [holding(), holding({symbol: 'MSFT'}), ...unusable];
  const res = run({holdings, prices: {SPY: 90, MSFT: 90, JPM: 90, AAPL: 90}});
  assert.deepEqual(res.intents.map(i => [i.symbol, i.plan_entry_id]).sort(), [
    ['AAPL', 'holding-AAPL'], ['JPM', 'holding-JPM'], ['MSFT', 'p1'], ['SPY', 'holding-SPY'],
  ]);
  assert.equal(new Set(res.triggers.entries.map(e => e.id)).size, 4);
});

test('a later plan tightens: an earlier horizon, a higher stop, a lower target', () => {
  const exitPlan = {stopPrice: 98, targetPrice: 105, reviewBy: '2026-11-23'};
  const entries = [holdEntry({horizon: 'same_day', exitPlan})];
  const res = run({holdings: [holding()], entries});
  const {firstFillTime, clientOrderIds} = holding();
  const shortenedAt = '2026-11-23T16:01:00.000Z';
  assert.deepEqual(res.tightened, [
    {symbol: 'SPY', firstFillTime, clientOrderIds, horizon: 'same_day', stop: 98, target: 105, shortenedAt},
  ]);
  assert.deepEqual(one(res, 'holding_tightened').detail.changes.map(c => c.field), ['horizon', 'stop', 'target']);
  assert.equal(sold(run({holdings: [holding()], entries, prices: {SPY: 97.9}}))[0][1], 'stop');
  assert.equal(sold(run({holdings: [holding()], entries, prices: {SPY: 105}}))[0][1], 'target');
  assert.equal(sold(run({now: '2026-11-23T20:30:00Z', holdings: [holding()], entries})).length, 1, 'due today');
});

test('a later plan never loosens: a later horizon, a lower stop or a higher target is ignored and said', () => {
  const exitPlan = {stopPrice: 90, targetPrice: 130, reviewBy: '2026-11-23'};
  const entries = [holdEntry({horizon: 'two_day', exitPlan})];
  const held = [holding({horizon: 'same_day'})];
  const res = run({holdings: held, entries});
  assert.deepEqual([res.tightened, res.intents], [[], []]);
  assert.deepEqual(one(res, 'looser_ignored').detail.ignored, [
    {field: 'horizon', held: 'same_day', asked: 'two_day'}, {field: 'stop', held: 95, asked: 90}, {field: 'target', held: 110, asked: 130},
  ]);
  assert.equal(sold(run({holdings: held, entries, prices: {SPY: 94}}))[0][1], 'stop');
  assert.equal(sold(run({holdings: held, entries, prices: {SPY: 111}}))[0][1], 'target');
  assert.equal(sold(run({now: '2026-11-23T20:30:00Z', holdings: held, entries})).length, 1);
});

test('only holds made after the purchase tighten: not a plan from before it, not a buy, not one that is over', () => {
  const exitPlan = {stopPrice: 99, targetPrice: 101, reviewBy: '2026-11-23'};
  const not = [
    holdEntry({exitPlan, createdAt: '2026-11-23T14:59:00.000Z'}),
    holdEntry({exitPlan, createdAt: 'x'}),
    holdEntry({exitPlan, status: 'superseded'}),
    holdEntry({exitPlan, status: 'expired'}),
    buyEntry({symbol: 'SPY', exitPlan}),
    holdEntry({exitPlan, symbol: 'MSFT'}),
  ];
  for(const e of not) {
    assert.deepEqual(run({holdings: [holding()], entries: [e]}).tightened, [], JSON.stringify(e));
  }
  assert.equal(run({holdings: [holding()], entries: [holdEntry({exitPlan})]}).tightened.length, 1);
});

test('no readable record: same_day, a stop 5% under average cost, no target, one alert', () => {
  const none = holding({horizon: null, stop: null, target: null, planEntryId: null});
  const res = run({holdings: [none]});
  const again = run({now: plus(MON_11, 5), holdings: [none]});
  assert.deepEqual([one(res, 'no_exit_record').alertKey, res.intents], [one(again, 'no_exit_record').alertKey, []]);
  assert.match(one(res, 'no_exit_record').alertKey, /SPY/);
  const positions = [positionOf(none, {avg_entry_price: '200'})];
  assert.deepEqual(sold(run({holdings: [none], positions, prices: {SPY: 190.01}})), []);
  assert.equal(sold(run({holdings: [none], positions, prices: {SPY: 190}}))[0][1], 'stop');
  assert.deepEqual(sold(run({holdings: [none], positions, prices: {SPY: 1000}})), []);
  assert.equal(sold(run({now: '2026-11-23T20:30:00Z', holdings: [none]})).length, 1);
  // What is on record of the rest still counts when it is tighter.
  const partly = {...none, stop: 99, target: 103};
  assert.equal(sold(run({holdings: [partly], prices: {SPY: 98}}))[0][1], 'stop');
  assert.equal(sold(run({holdings: [partly], prices: {SPY: 103}}))[0][1], 'target');
});

test('a holding without a record keeps what tightened it through lastRun, whatever later plans and calls say', () => {
  const none = holding({horizon: null, stop: null, target: null, planEntryId: null, clientOrderIds: []});
  const {firstFillTime} = none;
  const tighten = (stopPrice, targetPrice) => [holdEntry({exitPlan: {stopPrice, targetPrice, reviewBy: 'x'}})];
  const first = run({holdings: [none], entries: tighten(97, 120), prices: {SPY: 96.5}});
  assert.equal(sold(first)[0][1], 'stop');
  const expected = {symbol: 'SPY', firstFillTime, clientOrderIds: [], horizon: 'same_day', stop: 97, target: 120, shortenedAt: null};
  assert.deepEqual(first.tightened, [expected]);
  const lastRun = {tightened: first.tightened, pendingExits: []};
  const second = run({holdings: [none], entries: tighten(96, 130), lastRun});
  assert.deepEqual(second.tightened, [expected], 'returned by every call');
  assert.deepEqual(one(second, 'looser_ignored').detail.ignored.map(i => i.field), ['stop', 'target']);
  assert.equal(sold(run({holdings: [none], lastRun, prices: {SPY: 96.5}}))[0][1], 'stop', 'without any plan');
  assert.equal(sold(run({holdings: [none], lastRun, prices: {SPY: 120}}))[0][1], 'target');
  const tighter = run({holdings: [none], entries: tighten(98, 110), lastRun});
  assert.deepEqual(tighter.tightened, [{...expected, stop: 98, target: 110}]);
  // Kept while the market is closed or the position is not listed; gone with the holding; garbage is nothing.
  assert.deepEqual(run({holdings: [none], lastRun, clock: {is_open: false}}).tightened, [expected]);
  assert.deepEqual(run({holdings: [none], lastRun, positions: []}).tightened, [expected]);
  assert.deepEqual(run({holdings: [{...none, firstFillTime: '2026-11-23T15:30:00Z'}], lastRun}).tightened, []);
  assert.deepEqual(run({lastRun}).tightened, []);
  for(const bad of [null, 5, [null, 5, {symbol: 'SPY'}], [{symbol: 'SPY', firstFillTime, stop: 'x', target: -1, horizon: 5}]]) {
    const res = run({holdings: [none], lastRun: {tightened: bad}});
    assert.deepEqual([res.intents, types(res).includes('no_exit_record')], [[], true], JSON.stringify(bad));
  }
  // One that has a record takes them too (a record that could not be written), and is returned until it has them.
  const kept = {...expected, stop: 99};
  assert.equal(sold(run({holdings: [holding()], lastRun: {tightened: [kept]}, prices: {SPY: 98.5}}))[0][1], 'stop');
});

test('T7-c: shortened to same_day on a later day, it is sold at once, without the overdue alert', () => {
  const now = '2026-11-24T16:05:00.000Z';
  const entries = [holdEntry({horizon: 'same_day', createdAt: '2026-11-24T16:01:00.000Z'})];
  const first = run({now, holdings: [holding()], entries});
  assert.deepEqual(sold(first), [['SPY', 'exit', 99]]);
  assert.match(first.intents[0].rationale, /^horizon_shortened/);
  const isQuiet = res => !types(res).includes('holding_overdue') && types(res).includes('horizon_shortened');
  assert.ok(isQuiet(first));
  assert.equal(one(first, 'horizon_shortened').alertKey, undefined);
  assert.equal(first.tightened[0].shortenedAt, '2026-11-24T16:01:00.000Z');
  // Once it is on record, and the rest of that day.
  const short = [holding({horizon: 'same_day', shortenedAt: '2026-11-24T16:01:00.000Z'})];
  const of = (at2, holdings = short) => run({now: at2, holdings});
  assert.ok(isQuiet(of('2026-11-24T16:10:00Z')) && isQuiet(of('2026-11-24T20:55:00Z')));
  // Still there after that session: overdue.
  assert.ok(types(of('2026-11-25T14:31:00Z')).includes('holding_overdue'));
  // After the stop in priority it is not.
  const both = run({now, holdings: [holding(), holding({symbol: 'AAPL'})], entries, prices: {AAPL: 90}});
  assert.deepEqual(sold(both).map(x => x[0]), ['SPY', 'AAPL']);
  // On the purchase day it is an ordinary same-day holding.
  const same = [holding({horizon: 'same_day', shortenedAt: '2026-11-23T16:01:00.000Z'})];
  assert.deepEqual(sold(of('2026-11-23T20:29:00Z', same)), []);
  assert.ok(types(of('2026-11-23T20:30:00Z', same)).includes('deadline_reached'));
  assert.ok(types(of('2026-11-24T14:31:00Z', same)).includes('holding_overdue'), 'missed its deadline');
  // Shortening never puts a deadline off: overdue stays overdue, the deadline the deadline.
  const late = {horizon: 'same_day', firstFillTime: '2026-11-19T15:00:00Z', shortenedAt: '2026-11-24T16:01:00.000Z'};
  assert.ok(types(of('2026-11-24T16:05:00Z', [holding(late)])).includes('holding_overdue'));
  const atEnd = {...late, firstFillTime: '2026-11-20T15:00:00Z', shortenedAt: '2026-11-24T20:40:00.000Z'};
  assert.ok(types(of('2026-11-24T20:45:00Z', [holding(atEnd)])).includes('deadline_reached'));
  const bad = [holding({horizon: 'same_day', shortenedAt: 'x'})];
  assert.ok(types(of('2026-11-24T16:05:00Z', bad)).includes('holding_overdue'), 'an unreadable time is none');
});

test('records that could not be read: bought today same_day, earlier two_day; 5% stop, no target; one alert a day', () => {
  const unread = o => holding({horizon: null, stop: null, target: null, clientOrderIds: [], isUnread: true, ...o});
  const today = unread();
  const older = unread({symbol: 'AAPL', firstFillTime: '2026-11-20T15:00:00Z'});
  const res = run({holdings: [today, older]});
  assert.deepEqual([res.intents, types(res)], [[], ['exit_records_unread']], 'nothing is sold as overdue');
  assert.equal(one(res, 'exit_records_unread').symbol, null);
  assert.match(one(res, 'exit_records_unread').alertKey, /2026-11-23$/);
  const keyOf = now => one(run({now, holdings: [today]}), 'exit_records_unread').alertKey;
  assert.equal(keyOf(plus(MON_11, 5)), one(res, 'exit_records_unread').alertKey);
  assert.notEqual(keyOf('2026-11-24T15:00:00Z'), keyOf(MON_11));
  // Today's is due today; the older one (Friday's) on Tuesday.
  assert.deepEqual(sold(run({now: '2026-11-23T20:30:00Z', holdings: [today, older]})).map(x => x[0]), ['SPY']);
  assert.deepEqual(sold(run({now: '2026-11-24T20:29:00Z', holdings: [today, older]})), []);
  assert.deepEqual(sold(run({now: '2026-11-24T20:30:00Z', holdings: [today, older]})).map(x => x[0]), ['AAPL']);
  const late = run({now: '2026-11-25T14:31:00Z', holdings: [older]});
  assert.deepEqual([sold(late).length, types(late).includes('holding_overdue')], [1, true], 'that deadline still holds');
  assert.equal(sold(run({holdings: [today], prices: {SPY: 95}}))[0][1], 'stop');
  assert.deepEqual(sold(run({holdings: [today], prices: {SPY: 95.01}})), []);
  assert.deepEqual(sold(run({holdings: [today], prices: {SPY: 500}})), []);
  assert.equal(one(run({}), 'exit_records_unread'), undefined);
});

test('what is assumed while the records cannot be read is never kept for when they can', () => {
  const unread = holding({horizon: null, stop: null, target: null, clientOrderIds: [], isUnread: true});
  const {firstFillTime} = unread;
  const entries = [holdEntry({exitPlan: {stopPrice: 97, targetPrice: 120, reviewBy: 'x'}})];
  const first = run({holdings: [unread], entries});
  assert.deepEqual(first.tightened, [{symbol: 'SPY', firstFillTime, clientOrderIds: [], stop: 97, target: 120}], 'the plan\'s alone');
  const next = run({now: '2026-11-23T20:40:00Z', holdings: [holding()], lastRun: {tightened: first.tightened}});
  assert.deepEqual([next.intents, next.triggers.entries[0].exitPlan], [[], {stopPrice: 97, targetPrice: 110}], 'two_day again');
  // What was kept from before counts meanwhile, and stays kept.
  const kept = {symbol: 'SPY', firstFillTime, clientOrderIds: ['day-c1-entry-0'], horizon: 'same_day', stop: 98, target: 105};
  const before = {...kept, shortenedAt: '2026-11-24T16:01:00.000Z'};
  const now = '2026-11-24T16:05:00.000Z';
  const res = run({now, holdings: [unread], lastRun: {tightened: [before]}});
  assert.ok(types(res).includes('horizon_shortened'));
  assert.deepEqual(res.tightened, [before]);
  const higher = [holdEntry({exitPlan: {stopPrice: 99, targetPrice: 130}})];
  const more = run({now, holdings: [unread], entries: higher, lastRun: {tightened: [before]}});
  assert.deepEqual(more.tightened, [{...before, stop: 99}]);
  // A plan's own shortening of an older one is the plan's.
  const shorter = [holdEntry({horizon: 'same_day', createdAt: '2026-11-24T16:01:00.000Z'})];
  const short = run({now, holdings: [unread], entries: shorter});
  assert.deepEqual(short.tightened, [
    {symbol: 'SPY', firstFillTime, clientOrderIds: [], horizon: 'same_day', shortenedAt: '2026-11-24T16:01:00.000Z'},
  ]);
});

test('what a plan says while the records cannot be read is kept as it says it, not as it compares with what is assumed', () => {
  const unread = o => holding({horizon: null, stop: null, target: null, clientOrderIds: [], isUnread: true, ...o});
  const {firstFillTime} = unread();
  const record = holding({stop: 90});
  const plan = (o, e) => [holdEntry({horizon: 'same_day', exitPlan: {stopPrice: 93, targetPrice: 105, ...o}, ...e})];
  const first = run({holdings: [unread()], entries: plan()});
  // Assumed: same_day and a stop of 95, which hold meanwhile.
  assert.deepEqual([first.intents, first.triggers.entries[0].exitPlan], [[], {stopPrice: 95, targetPrice: 105}]);
  const said = {symbol: 'SPY', firstFillTime, clientOrderIds: [], horizon: 'same_day', stop: 93, target: 105};
  const at1 = '2026-11-23T16:01:00.000Z';
  assert.deepEqual(first.tightened, [{...said, shortenedAt: at1}]);
  assert.deepEqual(one(first, 'holding_tightened').detail.changes.map(c => c.field), ['horizon', 'stop', 'target']);
  assert.equal(one(first, 'looser_ignored'), undefined);
  const lastRun = {tightened: first.tightened};
  const recovered = run({holdings: [record], lastRun});
  assert.deepEqual(recovered.triggers.entries[0].exitPlan, {stopPrice: 93, targetPrice: 105});
  const [kept] = recovered.tightened;
  assert.deepEqual([kept.horizon, kept.stop, kept.clientOrderIds], ['same_day', 93, record.clientOrderIds], 'on its way to the record');
  assert.equal(sold(run({holdings: [record], lastRun, prices: {SPY: 93}}))[0][1], 'stop');
  assert.deepEqual(sold(run({holdings: [record], lastRun, prices: {SPY: 94}})), [], 'the assumed stop is gone');
  assert.ok(types(run({now: '2026-11-23T20:30:00Z', holdings: [record], lastRun})).includes('deadline_reached'));
  // Still unread: the same plan says nothing new, a looser one is ignored, a tighter one counts.
  const again = run({holdings: [unread()], entries: plan(), lastRun});
  assert.deepEqual([again.tightened, types(again)], [first.tightened, ['exit_records_unread']]);
  const loose = run({holdings: [unread()], entries: plan({stopPrice: 92, targetPrice: 106}, {horizon: 'two_day'}), lastRun});
  assert.deepEqual(loose.tightened, first.tightened);
  assert.deepEqual(one(loose, 'looser_ignored').detail.ignored.map(i => i.field), ['horizon', 'stop', 'target']);
  const more = run({holdings: [unread()], entries: plan({stopPrice: 94}), lastRun});
  assert.deepEqual(more.tightened, [{...said, stop: 94, shortenedAt: at1}]);
  // A record that is tighter than what was said stays.
  const tight = run({holdings: [holding({stop: 94, target: 104})], lastRun});
  assert.deepEqual(tight.triggers.entries[0].exitPlan, {stopPrice: 94, targetPrice: 104});
  // An older holding: two_day says nothing about when it was shortened, a later same_day does.
  const older = unread({firstFillTime: '2026-11-20T15:00:00Z'});
  const two = run({holdings: [older], entries: plan({}, {horizon: 'two_day'})});
  assert.deepEqual(two.tightened, [{...said, firstFillTime: older.firstFillTime, horizon: 'two_day'}]);
  const short = run({holdings: [older], entries: plan(), lastRun: {tightened: two.tightened}});
  assert.deepEqual(short.tightened, [{...said, firstFillTime: older.firstFillTime, shortenedAt: at1}]);
  assert.ok(types(short).includes('horizon_shortened'));
  // Values that are not usable are not kept, whoever said them.
  const bad = run({holdings: [unread()], entries: plan({stopPrice: -1, targetPrice: 'x'}, {horizon: 'x'})});
  assert.deepEqual(bad.tightened, []);
  const stored = {symbol: 'SPY', firstFillTime, clientOrderIds: 'x', horizon: 5, stop: 'x', target: 120};
  const quiet = plan({targetPrice: null}, {horizon: null});
  const res = run({holdings: [unread()], entries: quiet, lastRun: {tightened: [stored]}});
  assert.deepEqual(res.tightened, [{symbol: 'SPY', firstFillTime, clientOrderIds: [], stop: 93, target: 120}]);
});

test('a holding worth under $1.05 is dust: neither sold nor overdue, one alert', () => {
  const previous = {SPY: 100};
  const dust = holding({qty: '0.0099', firstFillTime: '2026-11-19T15:00:00Z'});
  const open = order({qty: '0.0099', limit_price: '150', submitted_at: plus(MON_11, -9)});
  const res = run({holdings: [dust], orders: [open], entries: [buyEntry({symbol: 'SPY'})], previous});
  assert.deepEqual([res.intents, res.cancels, types(res)], [[], [], ['dust', 'entry_blocked']]);
  const now = '2026-11-25T14:31:00Z';
  const later = run({now, holdings: [dust], prices: {SPY: 70}, previous});
  assert.deepEqual(types(later), ['dust']);
  assert.equal(one(later, 'dust').alertKey, one(res, 'dust').alertKey, 'once per holding');
  const other = run({holdings: [{...dust, firstFillTime: '2026-11-20T15:00:00Z'}], previous});
  assert.notEqual(one(other, 'dust').alertKey, one(res, 'dust').alertKey);
  assert.deepEqual(types(run({now, holdings: [{...dust, qty: '0.0104'}], previous})), ['dust'], '$1.04: 2% under it and the cents below');
  assert.equal(sold(run({now, holdings: [{...dust, qty: '0.0105'}], previous})).length, 1, 'exactly $1.05');
  // A price that may be a bad tick makes nothing dust.
  const tick = run({now: '2026-11-25T20:30:00Z', holdings: [holding()], prices: {SPY: 1}, previous: {SPY: 100}});
  assert.equal(sold(tick).length, 1);
});

test('without a recent price and a known previous close nothing is dust', () => {
  const now = '2026-11-25T14:31:00Z'; // overdue
  const previous = {SPY: 100};
  const dust = holding({qty: '0.0099', firstFillTime: '2026-11-19T15:00:00Z'});
  const of = o => run({now, holdings: [dust], previous, ...o});
  assert.deepEqual(types(of({quoteAges: {SPY: 900}})), ['dust']);
  const positions = [positionOf(dust, {current_price: '100'})];
  for(const o of [{quoteAges: {SPY: 901}}, {prices: {SPY: null}}, {prices: {SPY: null}, positions}]) {
    const res = of(o);
    assert.deepEqual([res.intents, types(res).includes('dust')], [[], false], JSON.stringify(o));
    assert.equal(one(res, 'exit_blocked').detail.reason, 'no recent price');
  }
  for(const bad of [undefined, {}, {SPY: 0}, {SPY: -1}, {SPY: NaN}, {SPY: null}, {SPY: 'x'}]) {
    const res = of({previous: bad});
    assert.deepEqual([sold(res).length, types(res).includes('dust')], [1, false], JSON.stringify(bad));
  }
});

test('a split or a bad tick (40% under the previous close) stops stops and targets, not deadlines, overdue or Claude\'s exits', () => {
  const o = {previous: {SPY: 100}, prices: {SPY: 60}};
  const guarded = run({holdings: [holding()], ...o});
  assert.deepEqual([guarded.intents, types(guarded)], [[], ['suspected_split_or_bad_tick']]);
  assert.deepEqual(run({holdings: [holding({target: 50, stop: 40})], ...o}).intents, []);
  assert.equal(sold(run({holdings: [holding()], previous: {SPY: 100}, prices: {SPY: 60.01}}))[0][1], 'stop');
  assert.equal(sold(run({now: '2026-11-25T20:30:00Z', holdings: [holding()], ...o}))[0][1], 'exit');
  assert.equal(sold(run({now: '2026-11-30T14:31:00Z', holdings: [holding()], ...o}))[0][1], 'exit');
  assert.equal(sold(run({holdings: [holding()], entries: [exitEntry()], ...o}))[0][1], 'exit');
});

// ---------------------------------------------------------------- prices

test('1% under the last price until the last 10 minutes, then 2%; on the half day before its close', () => {
  const same = [holding({horizon: 'same_day'})];
  assert.deepEqual(sold(run({now: '2026-11-23T20:49:59Z', holdings: same})), [['SPY', 'exit', 99]]);
  assert.deepEqual(sold(run({now: '2026-11-23T20:50:00Z', holdings: same})), [['SPY', 'exit', 98]]);
  const friday = [holding({horizon: 'same_day', firstFillTime: '2026-11-27T15:31:00Z'})];
  assert.deepEqual(sold(run({now: '2026-11-27T17:49:00Z', holdings: friday})), [['SPY', 'exit', 99]]);
  assert.deepEqual(sold(run({now: '2026-11-27T17:50:00Z', holdings: friday})), [['SPY', 'exit', 98]]);
  // Stops and targets too.
  assert.deepEqual(sold(run({now: '2026-11-23T20:55:00Z', holdings: [holding()], prices: {SPY: 90}})), [['SPY', 'stop', 88.2]]);
});

test('the price is whole cents, rounded up, and never past maxSellDeviationPct', () => {
  assert.equal(exitLimit(94.5, {left: 60, limits}), 93.56);
  assert.equal(exitLimit(33.33, {left: 5, limits}), 32.67);
  assert.equal(exitLimit(100, {left: 10, limits}), 98);
  assert.equal(exitLimit(100, {left: null, limits}), 99, 'an unknown close');
  const tight = makeDayLimits({maxSellDeviationPct: 0.015});
  assert.deepEqual([exitLimit(100, {left: 60, limits: tight}), exitLimit(100, {left: 5, limits: tight})], [99, 98.5]);
  assert.equal(exitLimit(100, {left: 60, limits: makeDayLimits({maxSellDeviationPct: 0.005})}), 99.5);
  const now = at('2026-11-23T20:55:00Z');
  for(let p = 5; p < 400; p += 0.37) {
    const price = Math.round(p * 100) / 100;
    const held = holding({horizon: 'same_day', qty: '1.333333333'});
    const res = run({now: now.toISOString(), holdings: [held], prices: {SPY: price}});
    const gated = evaluate({intents: res.intents}, res.snapshot, limits, {now, agent: day});
    assert.equal(gated.approved.length, 1, `${price}: ${JSON.stringify(gated.rejected)}`);
  }
});

// ---------------------------------------------------------------- halts and missing prices

test('Review Focus 5: a halted stock is sold while a recent price exists, else alerted once a session and kept trying', () => {
  const due = '2026-11-25T20:30:00Z';
  const halted = {assets: {SPY: {tradable: false, class: 'us_equity', status: 'active', exchange: 'NASDAQ', name: 'SPY', fractionable: true}}};
  assert.equal(sold(run({now: due, holdings: [holding()], quoteAges: {SPY: 899}, ...halted})).length, 1, 'the gate decides about the halt');
  const old = run({now: due, holdings: [holding()], quoteAges: {SPY: 901}, entries: [buyEntry({symbol: 'SPY', createdAt: plus(due, -5)})]});
  assert.deepEqual([old.intents, one(old, 'exit_blocked').detail.reason], [[], 'no recent price']);
  const later = run({now: plus(due, 5), holdings: [holding()], quoteAges: {SPY: 1200}});
  assert.equal(one(later, 'exit_blocked').alertKey, one(old, 'exit_blocked').alertKey, 'one alert a session');
  const gone = run({now: due, holdings: [holding()], prices: {SPY: null}});
  assert.deepEqual([gone.intents, types(gone).includes('exit_blocked')], [[], true]);
  // The next session: still halted at the open (another alert), then sold first.
  const open = '2026-11-27T14:30:00Z';
  const next = run({now: open, holdings: [holding()], quoteAges: {SPY: 90000}});
  assert.notEqual(one(next, 'exit_blocked').alertKey, one(old, 'exit_blocked').alertKey);
  const other = holding({symbol: 'AAPL', firstFillTime: '2026-11-27T14:30:30Z'});
  const resumed = run({now: plus(open, 10), holdings: [other, holding()], prices: {AAPL: 90}});
  assert.deepEqual(sold(resumed).map(s => s[0]), ['SPY', 'AAPL']);
  const future = run({now: due, holdings: [holding()], quoteAges: {SPY: -60}});
  assert.deepEqual([future.intents.length, types(future).includes('exit_blocked')], [0, true], 'a time in the future is no price');
});

test('without a price there is no stop or target, and that is said', () => {
  const res = run({holdings: [holding()], prices: {SPY: 90}, quoteAges: {SPY: 901}, entries: [exitEntry()]});
  assert.deepEqual([res.intents, types(res)], [[], ['no_quote']]);
});

test('nothing available to sell: waited for, and alerted when it is overdue or the close is near', () => {
  const positions = [positionOf(holding(), {qty_available: '0'})];
  const of = now => run({now, holdings: [holding()], positions});
  assert.deepEqual(types(of('2026-11-25T20:31:00Z')), ['deadline_reached', 'exit_waiting']);
  assert.ok(one(of('2026-11-25T20:51:00Z'), 'exit_blocked').alertKey);
  assert.ok(one(of('2026-11-27T14:31:00Z'), 'exit_blocked').alertKey);
  const unknown = run({now: '2026-11-25T20:31:00Z', holdings: [holding()], positions: [positionOf(holding(), {qty_available: undefined})]});
  assert.deepEqual(unknown.intents, []);
});

test('a closed market: no orders, no repricing', () => {
  for(const is_open of [false, undefined, 'true']) {
    const res = run({now: '2026-11-30T14:29:00Z', holdings: [holding()], clock: {is_open}, orders: [order()], entries: [buyEntry()]});
    assert.deepEqual([res.intents, res.cancels, types(res).includes('market_closed')], [[], [], true], String(is_open));
  }
});

// ---------------------------------------------------------------- repricing

test('an exit open for more than 4 minutes at another price is cancelled now; the new sell comes with the next call', () => {
  const now = '2026-11-25T20:35:00Z';
  const resting = o => order({submitted_at: plus(now, -5), limit_price: '99', ...o});
  const positions = [positionOf(holding(), {qty_available: '0'})];
  const of = (orders, o = {}) => run({now, holdings: [holding()], positions, prices: {SPY: 98.5}, orders, ...o});
  const res = of([resting()]);
  assert.deepEqual([res.intents, cancelled(res)], [[], [['SPY', 'reprice_exit']]]);
  assert.ok(approveCancel({...res.cancels[0], openOrders: res.snapshot.openOrders}).cancel);
  assert.deepEqual(one(res, 'exit_repriced').detail, {from: 99, to: 97.52, kind: 'exit'});
  assert.deepEqual(res.pendingExits, [{symbol: 'SPY', firstFillTime: holding().firstFillTime, kind: 'exit'}]);
  // Not when it is recent, or at the price, or being cancelled already, or not ours.
  for(const o of [{submitted_at: plus(now, -4)}, {limit_price: '97.52'}, {status: 'pending_cancel'}, {client_order_id: 'swg-c1-exit-0'}]) {
    const not = of([resting(o)]);
    assert.deepEqual([not.intents, not.cancels], [[], []], JSON.stringify(o));
  }
  assert.equal(of([resting({submitted_at: undefined, created_at: plus(now, -5)})]).cancels.length, 1);
  assert.equal(of([resting({submitted_at: 'x'})]).cancels.length, 1, 'an unreadable age is old');
  // Only down: one that rests lower would have filled, so a new one at a higher price is worse.
  for(const limit_price of ['97.52', '97.51', '90', 'x', null]) {
    const not = of([resting({limit_price})]);
    assert.deepEqual([not.cancels, types(not).includes('exit_resting')], [[], true], String(limit_price));
  }
  assert.equal(of([resting({limit_price: '97.53'})]).cancels.length, 1);
  assert.deepEqual(of([resting()], {prices: {SPY: null}}).cancels, [], 'without a price it stays');
  // The next call, with nothing open any more.
  const {pendingExits} = res;
  const next = run({now: plus(now, 1), holdings: [holding()], prices: {SPY: 98.5}, lastRun: {pendingExits}});
  assert.deepEqual(sold(next), [['SPY', 'exit', 97.52]]);
});

test('at 2% in the last 10 minutes an exit resting at 1% is repriced though the price has not moved', () => {
  const now = '2026-11-25T20:51:00Z';
  const positions = [positionOf(holding(), {qty_available: '0'})];
  const res = run({now, holdings: [holding()], positions, orders: [order({submitted_at: plus(now, -5), limit_price: '99'})]});
  assert.deepEqual(cancelled(res), [['SPY', 'reprice_exit']]);
});

test('an exit is not cancelled when its successor might not be accepted: it stays, and that is said', () => {
  const positions = [positionOf(holding(), {qty_available: '0'})];
  const holdings = [holding({horizon: 'same_day'})];
  const of = (now, o = {}) => {
    const orders = [order({submitted_at: plus(now, -6)})];
    return run({now, holdings, positions, prices: {SPY: 98.5}, orders, ...o});
  };
  const isLeft = (res, name) => assert.deepEqual([res.cancels, types(res).includes('exit_resting')], [[], true], name);
  const now = '2026-11-23T20:40:00Z';
  assert.equal(of(now).cancels.length, 1);
  // The last minutes: the gate takes sells until 1 minute before the close, and the cancel takes its time.
  assert.equal(of('2026-11-23T20:56:00Z').cancels.length, 1, '4 minutes');
  isLeft(of(now, {mayReprice: false}), 'the call after a cancel starts no other: nothing would follow it');
  isLeft(of('2026-11-23T20:56:01Z'), 'less than 4');
  isLeft(of('2026-11-23T20:59:10Z'), 'less than 1');
  isLeft(of(now, {clock: {next_close: null}}), 'unknown to the gate');
  isLeft(of(now, {clock: {next_close: '2026-11-23T20:43:00Z'}}), 'the clock\'s close');
  const five = makeDayLimits({noSellsMinutesBeforeClose: 5});
  isLeft(of('2026-11-23T20:52:01Z', {limits: five}), 'under 8 minutes');
  assert.equal(of('2026-11-23T20:51:59Z', {limits: five}).cancels.length, 1);
  const halts = {
    'kill switch': {killSwitchActive: true},
    'kill switch unknown': {killSwitchActive: undefined},
    'guard': {accountGuard: {ok: false, reasons: ['x']}},
    'guard unknown': {accountGuard: null},
    'short': {disputed: {SPY: 'short'}},
    'settled cash unknown': {settledCashUsd: NaN},
  };
  Object.entries(halts).forEach(([name, snap]) => isLeft(of(now, {snap}), name));
  assert.equal(of(now, {snap: {disputed: {SPY: 'extra', QQQ: 'short'}}}).cancels.length, 1);
  const {assets} = makeSnapshot();
  isLeft(of(now, {assets: {SPY: {...assets.SPY, tradable: false}}}), 'not tradable');
  assert.equal(of(now, {quoteAges: {SPY: 840}}).cancels.length, 1);
  isLeft(of(now, {quoteAges: {SPY: 841}}), 'too old within a minute');
});

test('an exit resting in the last 10 minutes of its deadline\'s session is alerted, once per holding', () => {
  const key = (now, h, o = {}) => {
    const orders = [order({submitted_at: plus(now, -1), symbol: 'SPY'})];
    return one(run({now, holdings: [h], orders, ...o}), 'exit_resting').alertKey;
  };
  const same = holding({horizon: 'same_day'});
  assert.equal(key('2026-11-23T20:49:00Z', same), undefined);
  assert.ok(key('2026-11-23T20:50:00Z', same));
  assert.equal(key('2026-11-23T20:58:00Z', same), key('2026-11-23T20:50:00Z', same));
  assert.notEqual(key('2026-11-23T20:50:00Z', {...same, firstFillTime: '2026-11-23T15:30:00Z'}), key('2026-11-23T20:50:00Z', same));
  assert.equal(key('2026-11-23T20:50:00Z', holding(), {prices: {SPY: 90}}), undefined, 'a stop on another day');
});

test('never two sells at once: any open sell of the symbol, however old, is in the way', () => {
  const now = '2026-11-25T20:35:00Z';
  const recent = {submitted_at: plus(now, -1)};
  for(const o of [recent, {limit_price: '99', submitted_at: plus(now, -9)}, {status: 'pending_cancel'}, {side: 'other'}]) {
    assert.deepEqual(sold(run({now, holdings: [holding()], orders: [order(o)]})), [], JSON.stringify(o));
  }
  const blocked = run({now, holdings: [holding()], orders: [order({submitted_at: plus(now, -1)})]});
  assert.ok(types(blocked).includes('exit_resting'));
  // An own open buy is not: conflicts.js cancels it first.
  const buy = order({side: 'buy', kind: 'entry', limit_price: '99'});
  assert.equal(sold(run({now, holdings: [holding()], orders: [buy]})).length, 1);
});

test('an exit that was decided goes on after its cancel, though its price has come back; a split still stops it', () => {
  const pending = kind => ({pendingExits: [{symbol: 'SPY', firstFillTime: holding().firstFillTime, kind}]});
  for(const kind of ['stop', 'target', 'exit']) {
    const res = run({holdings: [holding()], lastRun: pending(kind)});
    assert.deepEqual(sold(res), [['SPY', kind, 99]]);
    assert.deepEqual(res.pendingExits, pending(kind).pendingExits, 'until it is gone');
  }
  const split = {previous: {SPY: 200}};
  assert.deepEqual(sold(run({holdings: [holding()], lastRun: pending('target'), ...split})), []);
  // Not for another holding of the symbol, nor for garbage.
  const rebought = [holding({firstFillTime: '2026-11-23T15:30:00Z'})];
  assert.deepEqual(run({holdings: rebought, lastRun: pending('stop')}), {...run({holdings: rebought}), pendingExits: []});
  for(const lastRun of [{}, {pendingExits: null}, {pendingExits: [null, 5, {symbol: 'SPY'}]}]) {
    assert.deepEqual(run({holdings: [holding()], lastRun}).intents, []);
  }
  const kept = run({holdings: [holding()], orders: [order({kind: 'stop'})], prices: {SPY: 96}});
  assert.equal(kept.pendingExits[0].kind, 'stop', 'the kind of the cancelled order');
  const doubtful = run({holdings: [holding()], orders: [order({kind: 'stop'})], prices: {SPY: 50}, previous: {SPY: 100}});
  assert.deepEqual(doubtful.cancels, [], 'a doubtful price reprices nothing');
});

// ---------------------------------------------------------------- entries

test('an entry: sized, priced and shaped as swing\'s, with the day limits', () => {
  const res = run({entries: [buyEntry()]});
  assert.deepEqual(res.intents, [{
    symbol: 'QQQ',
    side: 'buy',
    qty: 0.792, // $80 at 101
    limit_price: 101,
    kind: 'entry',
    plan_entry_id: 'e1',
    rationale: 'because',
    confidence: 0.9,
  }]);
  const gated = evaluate({intents: res.intents}, res.snapshot, limits, {now: res.now, agent: day});
  assert.equal(gated.approved.length, 1, JSON.stringify(gated.rejected));
  const usd = e => run({entries: [buyEntry(e)]}).intents.map(i => i.qty * i.limit_price);
  assert.ok(usd({confidence: 0.6})[0] <= 25 && usd({confidence: 0.6})[0] > 24.9, 'scaled by confidence');
  assert.ok(usd({targetUsd: 500})[0] <= 100);
  assert.deepEqual(usd({targetUsd: 19}), []);
  assert.equal(run({entries: [buyEntry({entry: {limitPriceMax: 100.5, validUntil: 'x'}})]}).intents[0].limit_price, 100.5);
  assert.deepEqual(types(run({entries: [buyEntry({entry: {limitPriceMax: 99, validUntil: 'x'}})]})), ['entry_not_reached']);
  const whole = {QQQ: {...res.snapshot.assets.QQQ, fractionable: false}};
  const cheap = buyEntry({exitPlan: {stopPrice: 28, targetPrice: 40}});
  assert.deepEqual(run({entries: [cheap], assets: whole, prices: {QQQ: 30}}).intents.map(i => i.qty), [2]);
  assert.deepEqual(exitFactsOf({entries: [buyEntry(), holdEntry()]}), new Map([['e1', {horizon: 'same_day', stop: 95, target: 120}]]));
  assert.deepEqual(exitFactsOf(null), new Map());
});

test('an entry needs a horizon, a stop, a target and a price limit', () => {
  const bad = [{horizon: undefined}, {horizon: 'week'}, {exitPlan: null}, {exitPlan: {stopPrice: 0, targetPrice: 120}}, {entry: null},
    {exitPlan: {stopPrice: 95}}, {entry: {limitPriceMax: 'x'}}, {targetUsd: null}, {confidence: undefined}];
  for(const o of bad) {
    const res = run({entries: [buyEntry(o)]});
    assert.deepEqual([res.intents, types(res)], [[], ['entry_invalid']], JSON.stringify(o));
  }
  for(const o of [{status: 'filled'}, {status: 'expired'}, {status: 'superseded'}]) {
    assert.deepEqual(run({entries: [buyEntry(o)]}).intents, []);
  }
  assert.deepEqual(types(run({entries: [buyEntry({action: 'add'})]})), ['add_ignored']);
  assert.deepEqual(run({plan: null}).intents, []);
});

test('no entry in a symbol that is held, being sold, or has an own open order', () => {
  const entries = [buyEntry({symbol: 'SPY'})];
  const why = o => one(run({entries, ...o}), 'entry_blocked').detail.reason;
  assert.equal(why({holdings: [holding()]}), 'held');
  assert.equal(why({holdings: [holding()], prices: {SPY: 90}}), 'held');
  assert.equal(why({holdings: [holding()], positions: []}), 'held', 'in the ledger');
  assert.equal(why({positions: [positionOf(holding())]}), 'held', 'in the positions');
  assert.equal(why({orders: [order({side: 'buy', kind: 'entry', submitted_at: plus(MON_11, -1)})]}), 'open order');
  assert.equal(why({orders: [order()]}), 'open order');
  const dust = run({entries, positions: [positionOf(holding(), {qty: '0.0000005', qty_available: '0.0000005'})]});
  assert.deepEqual([bought(dust), sold(dust)], [['SPY'], []], '1e-6 shares or less are nothing');
  assert.deepEqual(bought(run({entries: [buyEntry(), buyEntry({id: 'e2'})]})), ['QQQ'], 'one buy per symbol');
});

test('no entry where the gate would refuse it: a blocked or disputed symbol, or one in its cooldown', () => {
  const why = snap => (one(run({entries: [buyEntry()], snap}), 'entry_blocked') || {detail: {}}).detail.reason;
  assert.match(why({buyBlocks: {QQQ: 'a fill is held back'}}), /a fill is held back/);
  assert.match(why({disputed: {QQQ: 'extra'}}), /extra/);
  assert.match(why({lossFillTimes: {QQQ: plus(MON_11, -29)}}), /cooldown/);
  assert.match(why({lossFillTimes: {QQQ: 'x'}}), /QQQ/);
  assert.match(why({lossCooldownUntil: {QQQ: '2026-11-24'}}), /cooldown/);
  assert.match(why({lossCooldownUntil: {QQQ: 5}}), /cooldown/);
  const others = {buyBlocks: {SPY: 'x'}, disputed: {SPY: 'short'}, lossFillTimes: {QQQ: plus(MON_11, -31), SPY: MON_11}};
  assert.equal(why({...others, lossCooldownUntil: {QQQ: '2026-11-23'}}), undefined);
  // They take no place in the batch.
  const symbols = ['SPY', 'QQQ', 'MSFT', 'AAPL', 'NVDA', 'JPM', 'XOM', 'COST'];
  const entries = symbols.map((symbol, n) => buyEntry({id: `e${n}`, symbol}));
  const tight = makeDayLimits({maxProposalsPerCycle: 2});
  const o = {entries, limits: tight, snap: {buyBlocks: Object.fromEntries(symbols.slice(0, 5).map(x => [x, 'x']))}};
  const res = run({...o, prices: {XOM: 100, COST: 100}});
  const gated = evaluate({intents: res.intents}, res.snapshot, tight, {now: res.now, agent: day});
  assert.deepEqual(gated.approved.map(a => a.symbol), ['JPM', 'XOM']);
});

test('an entry ends after 90 minutes, at the next session\'s start, and at the buy cutoff', () => {
  const on = (now, createdAt, o = {}) => bought(run({now, entries: [buyEntry({createdAt})], ...o})).length;
  // Sessions at 9:45, 11:00, 12:15, 13:30 and 14:45 ET.
  assert.equal(on('2026-11-23T15:59:59Z', '2026-11-23T14:46:00Z'), 1);
  assert.equal(on('2026-11-23T16:00:00Z', '2026-11-23T14:46:00Z'), 0, 'the next session\'s start');
  assert.equal(on('2026-11-23T16:01:00Z', '2026-11-23T16:00:30Z'), 1, 'that session\'s own');
  // 90 minutes, for a plan made before any session.
  assert.equal(on('2026-11-23T14:35:00Z', '2026-11-23T13:05:00Z'), 1, 'exactly 90');
  assert.equal(on('2026-11-23T14:35:01Z', '2026-11-23T13:05:00Z'), 0);
  assert.equal(on('2026-11-23T20:00:00Z', '2026-11-23T19:50:00Z'), 1, 'one hour left');
  assert.equal(on('2026-11-23T20:00:01Z', '2026-11-23T19:50:00Z'), 0, 'less');
  assert.equal(on('2026-11-27T17:00:00Z', '2026-11-27T16:50:00Z'), 1, 'half day');
  assert.equal(on('2026-11-27T17:00:01Z', '2026-11-27T16:50:00Z'), 0);
  assert.equal(on('2026-11-27T16:45:00Z', '2026-11-27T15:35:00Z'), 0, 'its next session is at 11:45');
  const clock = {next_close: '2026-11-23T18:00:00.000Z'};
  assert.equal(on('2026-11-23T17:00:01Z', '2026-11-23T16:50:00Z', {clock}), 0, 'the clock\'s close when it is the earlier');
  for(const createdAt of ['x', undefined, '2026-11-23T16:01:00Z', '2026-11-20T16:00:00Z']) {
    assert.equal(on('2026-11-23T16:00:30Z', createdAt), 0, String(createdAt));
  }
  assert.ok(types(run({now: '2026-11-23T16:00:00Z', entries: [buyEntry({createdAt: '2026-11-23T14:46:00Z'})]})).includes('entry_expired'));
});

test('a stale or missing price buys nothing', () => {
  assert.deepEqual(types(run({entries: [buyEntry()], quoteAges: {QQQ: 301}})), ['no_quote']);
  assert.deepEqual(types(run({entries: [buyEntry()], prices: {QQQ: null}})), ['no_quote']);
  assert.equal(run({entries: [buyEntry()], quoteAges: {QQQ: 299}}).intents.length, 1);
});

test('an open buy is cancelled when its entry is over, the next session starts, or the cutoff passes', () => {
  const buy = (submitted_at, o = {}) => order({symbol: 'QQQ', side: 'buy', kind: 'entry', submitted_at, ...o});
  const of = (now, submitted, createdAt, o = {}) =>
    run({now, orders: [buy(submitted)], entries: createdAt ? [buyEntry({createdAt})] : [], ...o});
  const live = of('2026-11-23T15:30:00Z', '2026-11-23T14:50:00Z', '2026-11-23T14:46:00Z');
  assert.deepEqual([live.cancels, types(live)], [[], ['entry_blocked']]);
  const next = of('2026-11-23T16:00:00Z', '2026-11-23T14:50:00Z', '2026-11-23T14:46:00Z');
  assert.deepEqual(cancelled(next), [['QQQ', 'entry_expired']]);
  assert.ok(approveCancel({...next.cancels[0], openOrders: next.snapshot.openOrders}).cancel);
  assert.equal(of('2026-11-23T14:40:00Z', '2026-11-23T13:10:00Z', '2026-11-23T13:05:00Z').cancels.length, 1, '90 minutes');
  assert.equal(of('2026-11-23T20:00:01Z', '2026-11-23T19:52:00Z', '2026-11-23T19:50:00Z').cancels.length, 1, 'cutoff');
  assert.equal(of('2026-11-23T20:00:00Z', '2026-11-23T19:52:00Z', '2026-11-23T19:50:00Z').cancels.length, 0);
  // The new session wants it again: the old order is still the old session's.
  const again = of('2026-11-23T16:03:00Z', '2026-11-23T15:58:00Z', '2026-11-23T16:02:00Z');
  assert.deepEqual([cancelled(again), bought(again)], [[['QQQ', 'entry_expired']], []]);
  // Its entry is gone, or over; but a filled one's rest may still fill.
  assert.equal(of('2026-11-23T15:30:00Z', '2026-11-23T14:50:00Z', null).cancels.length, 1);
  const marked = (status) => {
    const entries = [buyEntry({createdAt: '2026-11-23T14:46:00Z', status})];
    return run({now: '2026-11-23T15:30:00Z', orders: [buy('2026-11-23T14:50:00Z')], entries}).cancels.length;
  };
  assert.deepEqual(['filled', 'expired', 'superseded'].map(marked), [0, 1, 1]);
  assert.equal(of('2026-11-23T15:30:00Z', 'x', '2026-11-23T14:46:00Z').cancels.length, 1, 'an unreadable time');
  assert.equal(of('2026-11-23T15:30:00Z', '2026-11-23T14:45:50Z', '2026-11-23T14:46:00Z').cancels.length, 0, 'clocks differ by seconds');
  // Never swing's, the owner's, a sell's, or one that is being cancelled.
  for(const o of [{client_order_id: 'swg-c1-entry-0'}, {client_order_id: 'x'}, {status: 'pending_cancel'}]) {
    assert.deepEqual(run({now: '2026-11-23T20:30:00Z', orders: [buy('2026-11-23T14:50:00Z', o)]}).cancels, [], JSON.stringify(o));
  }
  const closed = of('2026-11-23T21:00:30Z', '2026-11-23T19:52:00Z', '2026-11-23T19:50:00Z', {clock: {is_open: false, next_close: '2026-11-24T21:00:00Z'}});
  assert.equal(closed.cancels.length, 1, 'also after the close');
});

// ---------------------------------------------------------------- the calendar

test('without a calendar: no entries, open buys cancelled, an alert a day, and the earliest deadlines', () => {
  for(const bad of [null, [], [{date: 'x'}], rowsFor('2026-11-09', '2026-11-20')]) {
    const open = order({symbol: 'QQQ', side: 'buy', kind: 'entry', submitted_at: plus(MON_11, -5)});
    const res = run({calendar: bad, entries: [buyEntry(), buyEntry({id: 'e2', symbol: 'MSFT'})], orders: [open]});
    assert.deepEqual([res.intents, cancelled(res)], [[], [['QQQ', 'entry_expired']]]);
    assert.match(one(res, 'calendar_unreadable').alertKey, /2026-11-23/);
  }
  const same = [holding({horizon: 'same_day'})];
  assert.deepEqual(sold(run({now: '2026-11-23T17:29:00Z', holdings: same, calendar: null})), []);
  assert.deepEqual(sold(run({now: '2026-11-23T17:30:00Z', holdings: same, calendar: null})), [['SPY', 'exit', 99]]);
  const wednesday = [holding({firstFillTime: '2026-11-25T15:00:00Z'})];
  assert.deepEqual(sold(run({now: '2026-11-27T17:30:00Z', holdings: wednesday, calendar: null})), [['SPY', 'exit', 99]], 'the second weekday');
  assert.equal(one(run({holdings: same}), 'calendar_unreadable'), undefined);
  // Stops and targets go on.
  assert.equal(sold(run({holdings: [holding()], prices: {SPY: 90}, calendar: null}))[0][1], 'stop');
  // The last 10 minutes are the clock's when only it knows the close.
  assert.deepEqual(sold(run({now: '2026-11-23T19:00:00Z', holdings: same, calendar: null})), [['SPY', 'exit', 99]]);
  assert.deepEqual(sold(run({now: '2026-11-23T20:55:00Z', holdings: same, calendar: null})), [['SPY', 'exit', 98]]);
});

test('an entry whose deadline the calendar does not reach is not bought', () => {
  const short = rowsFor('2026-11-09', '2026-11-24');
  const two = run({entries: [buyEntry({horizon: 'two_day'})], calendar: short});
  assert.deepEqual([two.intents, one(two, 'entry_blocked').detail.reason], [[], 'deadline unknown']);
  assert.equal(run({entries: [buyEntry()], calendar: short}).intents.length, 1);
});

test('only the day agent\'s limits', () => {
  assert.throws(() => run({limits: makeLimits()}), /limits/);
});

// ---------------------------------------------------------------- random sequences

/**
 * @description A repeatable random number generator (mulberry32).
 * @param {number} seed Seed.
 * @returns {Function} () -> number in [0, 1)
 */
function randomOf(seed) {
  let a = seed;
  /* eslint-disable no-bitwise */
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /* eslint-enable no-bitwise */
}

const SYMBOLS = ['SPY', 'QQQ', 'MSFT', 'AAPL', 'NVDA', 'JPM'];

/**
 * A market in which the day agent trades for some days: prices walk, orders fill whole, partly or not at all. A liquid
 * one fills all that is marketable in the last 10 minutes; in another an exit may go unfilled, and then its order must
 * be resting.
 */
class Market {
  /** @param {number} seed Seed. @param {boolean} isLiquid See above. */
  constructor(seed, isLiquid) {
    this.random = randomOf(seed);
    this.isLiquid = isLiquid;
    this.prices = Object.fromEntries(SYMBOLS.map(s => [s, 100]));
    this.lines = [];
    this.records = new Map();
    this.open = [];
    this.plan = {entries: []};
    this.lastRun = null;
    this.serial = 0;
    this.seen = {sells: 0, buys: 0, timed: 0, reprices: 0, kept: 0, resting: 0, flagged: 0};
  }

  /** @param {number} p Probability. @returns {boolean} whether it happens */
  chance(p) {
    return this.random() < p;
  }

  /** @returns {Object[]} holdings that are worth selling */
  get holdings() {
    return holdingsOf(this.lines, this.records);
  }

  /** @param {Object} h Holding. @returns {boolean} whether it is dust */
  isDust(h) {
    return Number(h.qty) * this.prices[h.symbol] < 1.05;
  }

  /** @param {string} now Time. */
  makePlan(now) {
    const held = new Set(this.holdings.map(h => h.symbol));
    const exitPlan = {stopPrice: 90 + (this.random() * 10), targetPrice: 100 + (this.random() * 10), reviewBy: 'x'};
    const horizon = () => (this.chance(0.5) ? 'two_day' : 'same_day');
    this.plan = {
      entries: SYMBOLS.filter(() => this.chance(0.7)).map((symbol) => {
        this.serial += 1;
        const o = {id: `e${this.serial}`, symbol, createdAt: now};
        if(!held.has(symbol)) {
          const entry = {limitPriceMax: 1000, validUntil: 'x'};
          const wide = {stopPrice: 85, targetPrice: 115, reviewBy: 'x'};
          return buyEntry({...o, horizon: horizon(), entry, exitPlan: wide});
        }
        return this.chance(0.2) ? exitEntry(o) : holdEntry({...o, horizon: horizon(), exitPlan});
      }),
    };
  }

  /** @param {Object} o Open order. @param {bigint} units What fills. @param {string} now Time. */
  fill(o, units, now) {
    if(units > 0n) {
      this.serial += 1;
      o.filled_qty = formatQty(parseQty(o.filled_qty) + units);
      const {client_order_id: clientOrderId, id: orderId, symbol, side, planEntryId} = o;
      const fillId = `f${String(this.serial).padStart(6, '0')}`;
      const base = {v: 1, type: 'fill', agent: 'day', planEntryId, kind: 'x', price: String(this.prices[symbol])};
      this.lines.push({...base, fillId, orderId, clientOrderId, symbol, side, qty: formatQty(units), time: now});
    }
    if(o.filled_qty === o.qty) {
      this.open = this.open.filter(x => x !== o);
    }
  }

  /** @param {number} ms Time. @param {boolean} isLate Whether it is the last 10 minutes. */
  trade(ms, isLate) {
    for(const o of [...this.open]) {
      const left = parseQty(o.qty) - parseQty(o.filled_qty);
      const [limit, price] = [Number(o.limit_price), this.prices[o.symbol]];
      const isMarketable = o.side === 'sell' ? limit <= price : limit >= price;
      const roll = isLate && this.isLiquid ? 0 : this.random();
      if(isMarketable && roll < (this.isLiquid ? 0.8 : 0.5)) {
        this.fill(o, roll < (this.isLiquid ? 0.4 : 0.15) || left < 10n ? left : left / 3n, new Date(ms).toISOString());
      }
    }
  }

  /**
   * @description One call, its cancels and its orders.
   * @param {number} ms Time.
   * @param {Object[]|null} rows Calendar.
   * @param {Object} flags Snapshot overrides, quote ages and mayReprice.
   * @returns {Object} result
   */
  call(ms, rows, {snap, quoteAges, mayReprice}) {
    const now = new Date(ms).toISOString();
    const {holdings, plan, prices, lastRun} = this;
    const isSell = h => o => o.symbol === h.symbol && o.side === 'sell';
    const positions = holdings.map((h) => {
      const left = o => parseQty(o.qty) - parseQty(o.filled_qty);
      const reserved = this.open.filter(isSell(h)).reduce((sum, o) => sum + left(o), 0n);
      return positionOf(h, {qty_available: formatQty(parseQty(h.qty) - reserved)});
    });
    const orders = this.open.map(o => ({...o}));
    const state = {holdings, positions, orders, plan, prices, previous: prices, lastRun};
    const res = run({now, ...state, calendar: rows, snap, quoteAges, mayReprice});
    const all = res.intents.map(i => i.symbol);
    assert.equal(new Set(all).size, all.length, 'one order per symbol');
    const gateAt = {now: res.now, agent: day, cycleId: `c${this.serial}`};
    const gated = evaluate({intents: res.intents}, res.snapshot, limits, gateAt);
    if(!snap && !quoteAges) {
      assert.deepEqual(gated.rejected.filter(x => x.intent.side === 'sell'), [], 'the gate takes every sell');
    }
    for(const {order: o, reason} of res.cancels) {
      assert.ok(approveCancel({order: o, reason, openOrders: orders}).cancel);
      this.open = this.open.filter(x => x.id !== o.id);
    }
    for(const {clientOrderIds, ...t} of res.tightened) {
      for(const id of clientOrderIds) {
        const record = this.records.get(id);
        const {facts, changes} = tightenFacts(readFacts(record), t);
        const isShortened = changes.some(x => x.field === 'horizon');
        this.records.set(id, {...record, ...facts, ...isShortened ? {shortenedAt: t.shortenedAt} : {}});
      }
    }
    const facts = exitFactsOf(plan);
    for(const a of gated.approved) {
      const {symbol, side, qty, limitPrice, planEntryId} = a;
      if(side === 'sell') {
        assert.ok(!this.open.some(o => o.symbol === symbol && o.side === 'sell'), 'never two sells');
        this.open = this.open.filter(o => o.symbol !== symbol); // conflicts.js cancels the buy
        this.seen.sells += 1;
      } else {
        assert.ok(!holdings.some(h => h.symbol === symbol) && !this.open.some(o => o.symbol === symbol), 'no adding');
        this.seen.buys += 1;
      }
      const sent = {symbol, side, qty: formatQty(parseQty(qty.toFixed(9))), limit_price: String(limitPrice)};
      const o = order({kind: a.kind, ...sent, submitted_at: now});
      this.open.push({...o, planEntryId});
      if(side === 'buy') {
        this.records.set(o.client_order_id, {planEntryId, ...facts.get(planEntryId)});
      }
    }
    this.lastRun = {pendingExits: res.pendingExits, tightened: res.tightened};
    const isTimed = e => ['deadline_reached', 'holding_overdue', 'horizon_shortened'].includes(e.type);
    this.seen.timed += res.events.filter(isTimed).length;
    this.seen.kept += res.events.filter(e => e.type === 'exit_resting').length;
    return res;
  }

  /**
   * @description A run: a call, and, when it cancelled an exit, another some seconds later. Whatever rested before it
   *   has a successor after it.
   * @param {number} ms Time.
   * @param {boolean} isLate Whether it is the last 10 minutes.
   * @returns {boolean} whether the gate would take sells
   */
  run(ms, isLate) {
    const rows = this.chance(0.03) ? null : calendar;
    const flagged = this.chance(0.08);
    const flags = flagged ? [
      {snap: {killSwitchActive: true}},
      {snap: {accountGuard: {ok: false, reasons: ['x']}}},
      {snap: {disputed: Object.fromEntries(SYMBOLS.map(s => [s, 'short']))}},
      {quoteAges: Object.fromEntries(SYMBOLS.map(s => [s, 880]))},
    ][Math.floor(this.random() * 4)] : {};
    this.seen.flagged += flagged ? 1 : 0;
    const rested = new Set(this.open.filter(o => o.side === 'sell').map(o => o.symbol));
    const res = this.call(ms, rows, flags);
    const reprices = res.cancels.filter(x => x.reason === 'reprice_exit').length;
    if(reprices) {
      this.seen.reprices += reprices;
      const age = {quoteAges: Object.fromEntries(SYMBOLS.map(s => [s, 10]))};
      const wait = 2000 + (this.random() * 43000);
      this.call(ms + wait, rows, {...flags.quoteAges ? age : flags, mayReprice: false});
      const now = new Set(this.open.filter(o => o.side === 'sell').map(o => o.symbol));
      [...rested].forEach(s => assert.ok(now.has(s), `${s} rested before ${new Date(ms).toISOString()} and has no successor`));
    }
    this.trade(ms + 46000, isLate);
    return !flagged;
  }

  /** @param {string} date Session. @returns {boolean} whether its last run could sell */
  session(date) {
    const closeMs = closeOf(date, calendar).getTime();
    const starts = sessionStarts(date, calendar).map(d => d.getTime());
    let isSellable = false;
    for(let t = openOf(date, calendar).getTime(); t < closeMs; t += 5 * MINUTE) {
      const left = (closeMs - t) / MINUTE;
      SYMBOLS.forEach((s) => {
        this.prices[s] = Math.round(this.prices[s] * (1 + ((this.random() - 0.5) * 0.02)) * 100) / 100;
      });
      this.trade(t, left <= 10);
      if(starts.includes(t) && this.chance(0.9)) {
        this.makePlan(new Date(t).toISOString());
      }
      if(left <= 15 || this.chance(0.9)) { // a run may be missed
        // A run starts anywhere in its minute, and in the last one it may be as late as a minute before the close.
        const late = left <= 5 && !this.isLiquid ? 4 * MINUTE : MINUTE;
        isSellable = this.run(t + Math.floor(this.random() * late), left <= 10);
      }
    }
    return isSellable;
  }
}

/**
 * @description Runs markets.
 * @param {boolean} isLiquid See Market.
 * @param {Function} check Called after each session with {m, date, isSellable, label}, before its orders expire.
 * @returns {Object} sums of what was seen
 */
function simulate(isLiquid, check) {
  const days = tradingDays(calendar).filter(d => d >= '2026-11-19' && d <= '2026-12-03');
  const sums = {};
  for(let seed = 1; seed <= 8; seed += 1) {
    const m = new Market(seed, isLiquid);
    for(const date of days) {
      const isSellable = m.session(date);
      check({m, date, isSellable, label: `seed ${seed}, ${date}`});
      m.open = []; // day orders
    }
    Object.entries(m.seen).forEach(([key, n]) => {
      sums[key] = (sums[key] || 0) + n;
    });
  }
  return sums;
}

const lastDayOf = h => etDate(deadlineFor(h.firstFillTime, h.horizon, calendar));

test('whatever the plans, fills, missed runs and outages: no holding outlives the session of its deadline', () => {
  let nights = 0;
  const horizons = new Map(); // holding -> the horizon it was bought with
  const sums = simulate(true, ({m, date, isSellable, label}) => {
    for(const h of m.holdings.filter(x => isSellable && !m.isDust(x))) {
      const key = `${label.split(',')[0]} ${h.symbol} ${h.firstFillTime}`;
      horizons.set(key, horizons.get(key) || h.horizon);
      assert.ok(lastDayOf(h) > date, `${label}: ${JSON.stringify(h)}`);
      assert.equal(horizons.get(key), 'two_day', 'a same-day one never to the next day');
      nights += 1;
    }
  });
  const text = JSON.stringify({...sums, nights});
  assert.ok(sums.buys > 200 && sums.sells > 200 && nights > 30 && sums.timed > 100 && sums.flagged > 100, text);
});

test('however little fills: no holding past its deadline ends a session without an order resting, nor loses one to a reprice', () => {
  let resting = 0;
  const sums = simulate(false, ({m, date, isSellable, label}) => {
    for(const h of m.holdings.filter(x => isSellable && !m.isDust(x) && lastDayOf(x) <= date)) {
      assert.ok(m.open.some(o => o.symbol === h.symbol && o.side === 'sell'), `${label}: ${JSON.stringify(h)}`);
      resting += 1;
    }
  });
  const text = JSON.stringify({...sums, resting});
  assert.ok(sums.reprices > 100 && sums.kept > 100 && resting > 10 && sums.flagged > 100, text);
});

test('an entry is not bought at or below its stop, nor at or above its target', () => {
  const entryAt = (price, e = {}) => run({prices: {QQQ: price}, entries: [buyEntry(e)]});
  for(const price of [95.01, 100, 109.9]) {
    assert.equal(entryAt(price).intents.length, 1, String(price));
  }
  for(const price of [95, 94.99, 50]) {
    const {intents, events} = entryAt(price);
    assert.deepEqual([intents, events], [[], [{type: 'entry_past_exit', symbol: 'QQQ', detail: {id: 'e1', ref: price, stop: 95, target: 120}}]]);
  }
  const wide = {entry: {limitPriceMax: 130, validUntil: 'x'}};
  assert.deepEqual([119.9, 120, 121].map(price => entryAt(price, wide).intents.length), [1, 0, 0]);
});

test('why each holding is sold is said, by symbol', () => {
  const h = (symbol, o = {}) => holding({symbol, planEntryId: `p-${symbol}`, ...o});
  const FRIDAY = '2026-11-20T15:00:00Z';
  const holdings = [
    h('SPY', {firstFillTime: '2026-11-18T15:00:00Z'}), // due on Friday
    h('QQQ', {firstFillTime: FRIDAY, horizon: 'same_day', shortenedAt: '2026-11-23T15:00:00Z'}),
    h('MSFT', {stop: 101}),
    h('AAPL', {target: 99}),
    h('NVDA'),
    h('JPM'),
  ];
  const entries = [exitEntry({symbol: 'NVDA', createdAt: '2026-11-23T16:01:00.000Z'})];
  const {intents, exitReasons} = run({holdings, entries});
  assert.deepEqual(exitReasons, {SPY: 'overdue', QQQ: 'horizon_shortened', MSFT: 'stop', AAPL: 'target', NVDA: 'plan_exit'});
  assert.deepEqual(intents.map(i => i.symbol).sort(), Object.keys(exitReasons).sort());
  const late = run({now: '2026-11-23T20:35:00.000Z', holdings: [h('SPY', {horizon: 'same_day'})]});
  assert.deepEqual(late.exitReasons, {SPY: 'deadline'});
  assert.deepEqual(run({holdings: [h('SPY')]}).exitReasons, {});
});
