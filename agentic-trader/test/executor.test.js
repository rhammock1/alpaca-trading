const test = require('node:test');
const assert = require('node:assert/strict');
const {planIntents} = require('../src/executor');
const {evaluate} = require('../src/risk-gate');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');

const limits = makeLimits();
const TODAY = '2026-11-16';

/**
 * @description Builds a plan entry with overrides.
 * @param {Object} o Overrides.
 * @returns {Object} entry
 */
const entry = (o = {}) => ({
  id: 'e1',
  symbol: 'SPY',
  action: 'buy',
  targetUsd: 300,
  confidence: 0.9,
  thesis: 'because',
  entry: {limitPriceMax: 610, validUntil: '2026-11-20'},
  exitPlan: null,
  status: 'active',
  ...o,
});

/**
 * @description Runs the executor for entries against a snapshot.
 * @param {Object[]} entries Plan entries.
 * @param {Object} [snap] Snapshot overrides.
 * @returns {Object} result
 */
const run = (entries, snap = {}) => planIntents({entries}, makeSnapshot(snap), limits, {today: TODAY});

/**
 * @description Quotes override for a symbol price.
 * @param {string} s Symbol.
 * @param {number} p Price.
 * @returns {Object} quotes map
 */
const quote = (s, p) => ({...makeSnapshot().quotes, [s]: {price: p, timestamp: new Date().toISOString()}});

test('buy sized by target and confidence cap', () => {
  const {intents} = run([entry({targetUsd: 300, confidence: 0.6})]);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].kind, 'entry');
  assert.ok(intents[0].qty * intents[0].limit_price <= 87.5);
});

test('fractional qty floors to 4 dp', () => {
  const {intents} = run([entry({targetUsd: 100, confidence: 0.9})]);
  assert.equal(intents[0].limit_price, 606);
  assert.equal(intents[0].qty, 0.165);
});

test('whole shares for non-fractionable', () => {
  const {intents} = run([entry({symbol: 'ZZZZ', targetUsd: 100, entry: {limitPriceMax: 11, validUntil: '2026-11-20'}})]);
  assert.equal(intents[0].qty, 9);
});

test('entry not reached when price above max', () => {
  const r = run([entry({entry: {limitPriceMax: 590, validUntil: '2026-11-20'}})]);
  assert.equal(r.intents.length, 0);
  assert.equal(r.events[0].type, 'entry_not_reached');
});

test('expired entries produce no buy intents', () => {
  const r = run([entry({entry: {limitPriceMax: 610, validUntil: '2026-11-15'}})]);
  assert.equal(r.intents.length, 0);
  assert.equal(r.events[0].type, 'entry_expired');
});

test('no quote yields event and no intent', () => {
  const r = run([entry()], {quotes: {}});
  assert.equal(r.intents.length, 0);
  assert.equal(r.events[0].type, 'no_quote');
});

const held = (o = {}) => entry({
  id: 'h1',
  symbol: 'MSFT',
  action: 'hold',
  targetUsd: null,
  entry: null,
  exitPlan: {stopPrice: 400, targetPrice: 480, reviewBy: '2026-12-01'},
  ...o,
});

test('stop exit sells qty_available', () => {
  const r = run([held()], {quotes: quote('MSFT', 390)});
  assert.equal(r.intents.length, 1);
  assert.deepEqual([r.intents[0].kind, r.intents[0].side, r.intents[0].qty, r.intents[0].limit_price], ['stop', 'sell', 1, 386.1]);
  assert.ok(r.events.some(e => e.type === 'stop_hit'));
});

test('target exit is priced like a stop: ceilCents(ref x (1 - maxLimitDeviationPct))', () => {
  const r = run([held()], {quotes: quote('MSFT', 481.234)});
  assert.equal(r.intents[0].kind, 'target');
  assert.equal(r.intents[0].limit_price, 476.43);
});

test('suspected split or bad tick suppresses stop exit', () => {
  const snap = makeSnapshot({quotes: quote('MSFT', 100)});
  snap.snapshots = {MSFT: {prevDailyBar: {c: 200}}};
  const r = planIntents({entries: [held({exitPlan: {stopPrice: 180, targetPrice: 480, reviewBy: '2026-12-01'}})]}, snap, limits, {today: TODAY});
  assert.equal(r.intents.length, 0);
  assert.deepEqual(r.events.map(e => e.type), ['suspected_split_or_bad_tick']);
});

test('missing prevClose does not crash and proceeds', () => {
  const snap = makeSnapshot({quotes: quote('MSFT', 390)});
  snap.snapshots = {};
  assert.equal(planIntents({entries: [held()]}, snap, limits, {today: TODAY}).intents.length, 1);
});

test('no exit intent while an open sell exists', () => {
  const openOrders = [{symbol: 'MSFT', side: 'sell', qty: '1', filled_qty: '0', limit_price: '400'}];
  const r = run([held(), held({id: 'x', action: 'exit'})], {quotes: quote('MSFT', 390), openOrders});
  assert.equal(r.intents.length, 0);
});

test('no buy while any open order exists', () => {
  const openOrders = [{symbol: 'SPY', side: 'buy', qty: '0.1', filled_qty: '0', limit_price: '600'}];
  assert.equal(run([entry()], {openOrders}).intents.length, 0);
});

test('exit sells all qty_available', () => {
  const r = run([held({action: 'exit', exitPlan: null})]);
  assert.deepEqual([r.intents[0].kind, r.intents[0].qty, r.intents[0].limit_price], ['exit', 1, 415.8]);
});

test('trim computes excess', () => {
  const r = run([held({action: 'trim', targetUsd: 210, exitPlan: null})]);
  assert.equal(r.intents[0].kind, 'trim');
  assert.equal(r.intents[0].qty, 0.5);
});

test('trim of whole-share non-fractionable position floors to whole shares', () => {
  const snap = makeSnapshot();
  snap.positions = [{symbol: 'ZZZZ', qty: '10', qty_available: '10', side: 'long', market_value: '100'}];
  const r = planIntents({entries: [held({symbol: 'ZZZZ', action: 'trim', targetUsd: 55, exitPlan: null})]}, snap, limits, {today: TODAY});
  assert.equal(r.intents[0].qty, 4);
});

test('existing position counts toward target', () => {
  const r = run([entry({symbol: 'MSFT', action: 'add', targetUsd: 450, confidence: 0.9, entry: {limitPriceMax: 430, validUntil: '2026-11-20'}})]);
  assert.equal(r.intents.length, 0);
  assert.equal(r.events[0].type, 'below_min_order');
  const r2 = run([entry({symbol: 'MSFT', action: 'add', targetUsd: 300, entry: {limitPriceMax: 430, validUntil: '2026-11-20'}})], {positions: []});
  assert.equal(r2.intents[0].kind, 'add');
});

test('review due event', () => {
  const r = run([held({exitPlan: {stopPrice: 100, targetPrice: 900, reviewBy: TODAY}})]);
  assert.equal(r.events[0].type, 'review_due');
  assert.equal(r.intents.length, 0);
});

test('does not mutate inputs', () => {
  const plan = {entries: [entry()]};
  const snap = makeSnapshot();
  const before = JSON.stringify([plan, snap]);
  planIntents(plan, snap, limits, {today: TODAY});
  assert.equal(JSON.stringify([plan, snap]), before);
});

test('every produced intent passes gate shape checks', () => {
  const snap = makeSnapshot({quotes: quote('MSFT', 390)});
  const entries = [entry({targetUsd: 100}), entry({id: 'z', symbol: 'ZZZZ', targetUsd: 100, entry: {limitPriceMax: 11, validUntil: '2026-11-20'}}), held()];
  const {intents} = planIntents({entries}, snap, limits, {today: TODAY});
  assert.equal(intents.length, 3);
  const res = evaluate({intents}, snap, limits, {now: NOW, cycleId: 't'});
  for(const r of res.rejected) {
    assert.ok(!r.reasons.some(x => /malformed|unknown field|must be|decimals/i.test(x)), r.reasons.join(';'));
  }
});

test('stop hit plus add on same symbol yields only the stop sell, in either order', () => {
  const add = entry({id: 'a1', symbol: 'MSFT', action: 'add', targetUsd: 300, entry: {limitPriceMax: 500, validUntil: '2026-11-20'}});
  const hold = held({exitPlan: {stopPrice: 400, targetPrice: 480, reviewBy: '2026-12-01'}});
  for(const entries of [[add, hold], [hold, add]]) {
    const r = run(entries, {quotes: quote('MSFT', 390)});
    assert.deepEqual(r.intents.map(i => i.kind), ['stop']);
    assert.ok(r.events.some(e => e.type === 'buy_skipped_sell_pending'));
  }
});

test('add entry carrying an exitPlan still evaluates stop for a held symbol', () => {
  const add = entry({
    symbol: 'MSFT',
    action: 'add',
    entry: {limitPriceMax: 500, validUntil: '2026-11-20'},
    exitPlan: {stopPrice: 400, targetPrice: 480, reviewBy: '2026-12-01'},
  });
  assert.deepEqual(run([add], {quotes: quote('MSFT', 390)}).intents.map(i => i.kind), ['stop']);
});

test('trim is suppressed by the split guard; exit is not', () => {
  const snap = makeSnapshot({quotes: quote('MSFT', 100)});
  snap.snapshots = {MSFT: {prevDailyBar: {c: 200}}};
  const trim = planIntents({entries: [held({action: 'trim', targetUsd: 10, exitPlan: null})]}, snap, limits, {today: TODAY});
  assert.equal(trim.intents.length, 0);
  assert.deepEqual(trim.events.map(e => e.type), ['suspected_split_or_bad_tick']);
  const exit = planIntents({entries: [held({action: 'exit', exitPlan: null})]}, snap, limits, {today: TODAY});
  assert.equal(exit.intents.length, 1);
});

test('no_quote emitted once per symbol', () => {
  const r = run([entry(), entry({id: 'e2'})], {quotes: {}});
  assert.equal(r.events.filter(e => e.type === 'no_quote').length, 1);
});

test('zero_qty_skipped when a trim floors to zero or qty_available is 0', () => {
  const trim = run([held({action: 'trim', targetUsd: 419.9999, exitPlan: null})]);
  assert.equal(trim.intents.length, 0);
  assert.ok(trim.events.some(e => e.type === 'zero_qty_skipped'));
  const snap = makeSnapshot();
  snap.positions = [{symbol: 'MSFT', qty: '1', qty_available: '0', side: 'long', market_value: '420'}];
  const ex = planIntents({entries: [held({action: 'exit', exitPlan: null})]}, snap, limits, {today: TODAY});
  assert.ok(ex.events.some(e => e.type === 'zero_qty_skipped'));
});

test('stop wins when stop and target are both true', () => {
  const r = run([held({exitPlan: {stopPrice: 500, targetPrice: 300, reviewBy: '2026-12-01'}})]);
  assert.deepEqual(r.intents.map(i => i.kind), ['stop']);
});

test('filled buy entry keeps its exit plan: stop and review_due still apply, no new buy', () => {
  const filled = entry({
    symbol: 'MSFT',
    status: 'filled',
    entry: {limitPriceMax: 430, validUntil: '2026-11-20'},
    exitPlan: {stopPrice: 400, targetPrice: 480, reviewBy: TODAY},
  });
  const r = run([filled], {quotes: quote('MSFT', 390)});
  assert.deepEqual(r.intents.map(i => [i.kind, i.side]), [['stop', 'sell']]);
  assert.ok(r.events.some(e => e.type === 'review_due' && e.symbol === 'MSFT'));
  const noStop = run([filled], {quotes: quote('MSFT', 420)});
  assert.equal(noStop.intents.length, 0, 'a filled entry never buys again');
});

test('a stop blocked by a resting sell emits stop_suppressed_open_order', () => {
  const openOrders = [{symbol: 'MSFT', side: 'sell', qty: '1', filled_qty: '0', limit_price: '480'}];
  const r = run([held()], {quotes: quote('MSFT', 390), openOrders});
  assert.equal(r.intents.length, 0);
  const ev = r.events.find(e => e.type === 'stop_suppressed_open_order');
  assert.ok(ev, JSON.stringify(r.events));
  assert.equal(ev.symbol, 'MSFT');
  assert.equal(ev.detail.kind, 'stop');
});

test('an own open buy does not block a target (it is cancelled first); an open sell does', () => {
  const openOrders = [{symbol: 'MSFT', side: 'buy', qty: '1', filled_qty: '0', limit_price: '400'}];
  const r = run([held()], {quotes: quote('MSFT', 490), openOrders});
  assert.deepEqual(r.intents.map(i => [i.symbol, i.kind]), [['MSFT', 'target']]);
  assert.ok(!r.events.some(e => e.type === 'stop_suppressed_open_order'));
  const blocked = run([held()], {quotes: quote('MSFT', 490), openOrders: [{...openOrders[0], side: 'sell'}]});
  assert.equal(blocked.intents.length, 0);
  assert.deepEqual(
    blocked.events.filter(e => e.type === 'stop_suppressed_open_order').map(e => [e.symbol, e.detail.kind]),
    [['MSFT', 'target']],
  );
});

test('no suppression event when neither stop nor target fires', () => {
  const openOrders = [{symbol: 'MSFT', side: 'sell', qty: '1', filled_qty: '0', limit_price: '480'}];
  const r = run([held()], {quotes: quote('MSFT', 420), openOrders});
  assert.ok(!r.events.some(e => e.type === 'stop_suppressed_open_order'));
});
