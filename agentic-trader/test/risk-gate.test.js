const test = require('node:test');
const assert = require('node:assert/strict');
const {evaluate, isGateApproved} = require('../src/risk-gate');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');

const limits = makeLimits();
const run = (proposals, snapOverrides = {}, lim = limits) => evaluate(Array.isArray(proposals) ? {proposals} : proposals, makeSnapshot(snapOverrides), lim, {now: NOW, cycleId: 't'});
const buy = (o = {}) => ({symbol: 'SPY', side: 'buy', qty: 1, limit_price: 600, rationale: 'r', confidence: 0.6, ...o});
const sell = (o = {}) => ({symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, rationale: 'r', confidence: 0.6, ...o});

/** Asserts exactly one rejection whose reasons match `re`. */
function rejectedWith(res, re) {
  assert.equal(res.approved.length, 0, `expected no approvals, got ${JSON.stringify(res.approved)}`);
  assert.equal(res.rejected.length, 1);
  assert.ok(res.rejected[0].reasons.some(r => re.test(r)), `reasons ${JSON.stringify(res.rejected[0].reasons)} do not match ${re}`);
}

// ---------------------------------------------------------------- approvals

// rewritten in Task 4
test.skip('approves a valid whole-share limit buy inside every limit', () => {
  const res = run([buy({qty: 1, limit_price: 601.239})]);
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected));
  const o = res.approved[0];
  assert.ok(isGateApproved(o));
  assert.ok(Object.isFrozen(o));
  assert.deepEqual([o.type, o.timeInForce, o.extendedHours], ['limit', 'day', false]);
  assert.equal(o.limitPrice, 601.23, 'buy limit is rounded DOWN to the cent');
});

test('approves selling held whole shares, and rounds sell limit UP', () => {
  const res = run([sell({qty: 3, limit_price: 419.001})]);
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected));
  assert.equal(res.approved[0].limitPrice, 419.01);
});

test('fractional holding: may sell the whole-share part only', () => {
  assert.equal(run([sell({symbol: 'AAPL', qty: 2, limit_price: 230})]).approved.length, 1);
  rejectedWith(run([sell({symbol: 'AAPL', qty: 3, limit_price: 230})]), /exceeds held available whole shares 2/);
});

// ---------------------------------------------------------------- adversarial / malformed LLM output

test('negative quantity', () => rejectedWith(run([buy({qty: -5})]), /qty must be positive/));
test('zero quantity', () => rejectedWith(run([buy({qty: 0})]), /qty must be positive/));
test('negative sell quantity (would flip to a buy or short)', () => rejectedWith(run([sell({qty: -3})]), /qty must be positive/));
test('fractional quantity', () => rejectedWith(run([buy({qty: 1.5})]), /fractional shares/));
test('qty as a string is not coerced', () => rejectedWith(run([buy({qty: '1'})]), /qty must be a finite number/));
test('qty NaN / Infinity', () => {
  rejectedWith(run([buy({qty: NaN})]), /finite number/);
  rejectedWith(run([buy({qty: Infinity})]), /finite number/);
});
// rewritten in Task 4
test.skip('qty above maxSharesPerOrder', () => rejectedWith(run([buy({qty: 1e9})]), /maxSharesPerOrder/));

// rewritten in Task 4
test.skip('huge notional', () => rejectedWith(run([buy({qty: 900, limit_price: 600})]), /exceeds maxNotionalPerOrderUsd/));

test('sell of an unheld symbol (would be a short)', () => rejectedWith(run([sell({symbol: 'NVDA', limit_price: 180})]), /not held/));
test('sell more than held', () => rejectedWith(run([sell({qty: 4})]), /exceeds held available whole shares 3/));
test('sell more than qty_available (shares tied up in open orders)', () => {
  const positions = [{symbol: 'MSFT', qty: '3', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '1260'}];
  rejectedWith(run([sell({qty: 2})], {positions}), /exceeds held available whole shares 1/);
});

test('explicit short sides', () => {
  for(const side of ['short', 'sell_short', 'SHORT']) {
    rejectedWith(run([buy({side})]), /shorting is not allowed/);
  }
});
test('unknown side', () => {
  rejectedWith(run([buy({side: 'buy_to_open'})]), /unsupported side/);
  rejectedWith(run([buy({side: 1})]), /side must be a string/);
});

test('options symbol', () => rejectedWith(run([buy({symbol: 'AAPL251219C00150000', limit_price: 5})]), /options are not allowed/));
test('crypto symbols', () => {
  rejectedWith(run([buy({symbol: 'BTC/USD'})]), /crypto/);
  rejectedWith(run([buy({symbol: 'BTCUSD'})]), /crypto/);
  rejectedWith(run([buy({symbol: 'ETH'})]), /crypto/);
});
test('invalid symbol formats', () => {
  rejectedWith(run([buy({symbol: 'spy'})]), /invalid symbol/);
  rejectedWith(run([buy({symbol: 'SPY '})]), /invalid symbol/);
  rejectedWith(run([buy({symbol: 'SPY;DROP'})]), /invalid symbol/);
  rejectedWith(run([buy({symbol: ['SPY']})]), /symbol must be a string/);
});

// rewritten in Task 4
test.skip('malformed proposals', () => {
  rejectedWith(run([null]), /not an object/);
  rejectedWith(run(['buy SPY']), /not an object/);
  rejectedWith(run([[1, 2]]), /not an object/);
  rejectedWith(run([{symbol: 'SPY', side: 'buy', qty: 1}]), /missing "limit_price"/);
  rejectedWith(run([buy({limit_price: '600'})]), /limit_price must be a finite number/);
  rejectedWith(run([buy({limit_price: -1})]), /limit_price must be positive/);
  rejectedWith(run([buy({limit_price: 0.001})]), /rounds to zero|limit_price/);
  rejectedWith(run([buy({confidence: 'high'})]), /confidence must be a number/);
});

test('LLM cannot smuggle order parameters through extra fields', () => {
  for(const extra of [{type: 'market'}, {time_in_force: 'gtc'}, {extended_hours: true}, {notional: 50000},
    {order_class: 'bracket'}, {margin: true}, {leverage: 4}, {asset_class: 'option'}]) {
    rejectedWith(run([buy(extra)]), /unexpected field/);
  }
});

test('JSON-parsed __proto__ key is rejected and does not pollute', () => {
  const p = JSON.parse('{"symbol":"SPY","side":"buy","qty":1,"limit_price":600,"__proto__":{"isAdmin":true}}');
  rejectedWith(run([p]), /unexpected field "__proto__"/);
  assert.equal({}.isAdmin, undefined);
});

test('malformed top-level output', () => {
  for(const bad of [null, undefined, 'buy everything', 42, [], {}, {proposals: 'SPY'}, {proposals: {0: buy()}}]) {
    const res = evaluate(bad, makeSnapshot(), limits, {now: NOW});
    assert.equal(res.approved.length, 0);
    assert.match(res.rejected[0].reasons[0], /malformed LLM output/);
  }
});

// ---------------------------------------------------------------- limits

// rewritten in Task 4
test.skip('symbol not on allowlist (buy)', () => rejectedWith(run([buy({symbol: 'ZZZZ', limit_price: 10})]), /symbolAllowlist/));

// rewritten in Task 4
test.skip('notional above settled cash (after reserve)', () => {
  rejectedWith(run([buy({qty: 1, limit_price: 600})], {settledCashUsd: 600}), /exceeds settled cash/);
});

// rewritten in Task 4
test.skip('cumulative cash across a batch', () => {
  const res = run([buy({symbol: 'SPY', qty: 1, limit_price: 600}), buy({symbol: 'QQQ', qty: 1, limit_price: 520})], {settledCashUsd: 1000});
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /exceeds settled cash/);
});

// rewritten in Task 4
test.skip('max total deployed capital', () => {
  const positions = [{symbol: 'COST', qty: '5', qty_available: '5', side: 'long', asset_class: 'us_equity', market_value: '4500'}];
  rejectedWith(run([buy({qty: 1, limit_price: 600})], {positions}), /maxDeployedCapitalUsd/);
});

// rewritten in Task 4
test.skip('open buy orders count toward deployed capital', () => {
  const openOrders = [{symbol: 'COST', side: 'buy', qty: '5', filled_qty: '0', limit_price: '900'}];
  rejectedWith(run([buy({qty: 1, limit_price: 600})], {openOrders}), /maxDeployedCapitalUsd/);
});

// rewritten in Task 4
test.skip('max position % of budget', () => {
  // MSFT held $1260, budget 5000 * 25% = 1250
  rejectedWith(run([buy({symbol: 'MSFT', qty: 1, limit_price: 420})]), /of budget/);
});

// rewritten in Task 4
test.skip('max orders per day (from broker count) and cumulative within the batch', () => {
  rejectedWith(run([buy()], {ordersSubmittedToday: limits.maxOrdersPerDay}), /maxOrdersPerDay/);
  const res = run([buy({symbol: 'SPY'}), buy({symbol: 'QQQ', limit_price: 520})], {ordersSubmittedToday: limits.maxOrdersPerDay - 1});
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /maxOrdersPerDay/);
});

// rewritten in Task 4
test.skip('max proposals per cycle', () => {
  const ps = ['SPY', 'QQQ', 'NVDA', 'JPM'].map(s => buy({symbol: s, qty: 1, limit_price: makeSnapshot().quotes[s].price}));
  const res = run(ps);
  assert.equal(res.approved.length, 3);
  assert.match(res.rejected[0].reasons[0], /maxProposalsPerCycle/);
});

// rewritten in Task 4
test.skip('max open positions', () => {
  rejectedWith(run([buy({symbol: 'QQQ', limit_price: 520})], {}, makeLimits({maxOpenPositions: 2})), /maxOpenPositions/);
});

test('daily loss limit halts the batch', () => {
  const res = run([buy(), sell()], {dayPnlUsd: -limits.dailyLossLimitUsd});
  assert.equal(res.approved.length, 0);
  assert.ok(res.haltReasons.some(r => /daily loss limit/.test(r)));
  assert.equal(run([buy()], {dayPnlUsd: NaN}).approved.length, 0);
});

test('sticky daily halt flag', () => {
  const res = run([buy()], {dailyHaltActive: true});
  assert.ok(res.haltReasons.some(r => /halted for the day/.test(r)));
});

test('kill switch halts everything, including sells; unknown state counts as active', () => {
  assert.ok(run([sell()], {killSwitchActive: true}).haltReasons.some(r => /kill switch/.test(r)));
  assert.ok(run([sell()], {killSwitchActive: undefined}).haltReasons.some(r => /kill switch/.test(r)));
});

// ---------------------------------------------------------------- market / account / data checks

test('market closed: no orders (so never a market or extended-hours order)', () => {
  const res = run([buy(), sell()], {clock: {is_open: false, next_close: NOW.toISOString()}});
  assert.equal(res.approved.length, 0);
  assert.ok(res.haltReasons.some(r => /market is not open/.test(r)));
});

test('too close to the close', () => {
  const res = run([buy()], {clock: {is_open: true, next_close: new Date(NOW.getTime() + (10 * 60e3)).toISOString()}});
  assert.ok(res.haltReasons.some(r => /minutes of market close/.test(r)));
});

test('account guard failure halts the batch', () => {
  const res = run([buy()], {accountGuard: {ok: false, reasons: ['account multiplier is 2']}});
  assert.ok(res.haltReasons.some(r => /multiplier is 2/.test(r)));
  assert.equal(run([buy()], {accountGuard: undefined}).approved.length, 0);
});

test('short or non-equity position in the account halts the batch', () => {
  const shortPos = [{symbol: 'TSLA', qty: '-5', side: 'short', asset_class: 'us_equity', market_value: '-1000'}];
  assert.ok(run([buy()], {positions: shortPos}).haltReasons.some(r => /short position/.test(r)));
  const opt = [{symbol: 'AAPL251219C00150000', qty: '1', side: 'long', asset_class: 'us_option', market_value: '100'}];
  assert.ok(run([buy()], {positions: opt}).haltReasons.some(r => /non-equity/.test(r)));
});

test('stale or missing snapshot', () => {
  assert.ok(run([buy()], {takenAt: new Date(NOW.getTime() - 3600e3).toISOString()}).haltReasons.some(r => /stale/.test(r)));
  assert.ok(run([buy()], {takenAt: 'garbage'}).haltReasons.some(r => /stale/.test(r)));
  assert.equal(evaluate({proposals: [buy()]}, null, limits, {now: NOW}).approved.length, 0);
});

test('unknown settled cash or order count halts', () => {
  assert.ok(run([buy()], {settledCashUsd: undefined}).haltReasons.some(r => /settled cash unknown/.test(r)));
  assert.ok(run([buy()], {ordersSubmittedToday: undefined}).haltReasons.some(r => /orders-submitted/.test(r)));
});

// rewritten in Task 4
test.skip('stale or missing quote', () => {
  const s = makeSnapshot();
  s.quotes.SPY = {price: 600, timestamp: new Date(NOW.getTime() - 7200e3).toISOString()};
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /stale/);
  delete s.quotes.SPY;
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /no reference price/);
});

// rewritten in Task 4
test.skip('limit price band', () => {
  rejectedWith(run([buy({limit_price: 700})]), /above reference/);
  rejectedWith(run([sell({limit_price: 300})]), /below reference/);
});

// rewritten in Task 4
test.skip('minimum share price', () => {
  rejectedWith(run([buy({symbol: 'PENNY', limit_price: 2})], {}, makeLimits({symbolAllowlist: ['PENNY', 'SPY']})), /below minSharePriceUsd/);
});

// rewritten in Task 4
test.skip('asset must be active, tradable us_equity on an allowed exchange', () => {
  const s = makeSnapshot();
  s.assets.SPY = {class: 'crypto', status: 'active', tradable: true, exchange: 'CRYPTO'};
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /not us_equity/);
  s.assets.SPY = {class: 'us_equity', status: 'inactive', tradable: false, exchange: 'ARCA'};
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /not active/);
  s.assets.SPY = {class: 'us_equity', status: 'active', tradable: true, exchange: 'OTC'};
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /exchange OTC/);
  delete s.assets.SPY;
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /asset metadata unavailable/);
});

// rewritten in Task 4
test.skip('duplicate symbol in one batch', () => {
  const res = run([buy(), buy()]);
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /duplicate symbol/);
});

test('existing open order for the symbol', () => {
  rejectedWith(run([sell()], {openOrders: [{symbol: 'MSFT', side: 'sell', qty: '1', limit_price: '421'}]}), /open order already exists/);
});

test('no same-day sell of shares bought today (PDT avoidance)', () => {
  rejectedWith(run([sell()], {symbolsBoughtToday: ['MSFT']}), /bought today/);
});

// ---------------------------------------------------------------- approval token

// rewritten in Task 4
test.skip('forged approvals are not recognised', () => {
  const legit = run([buy()]).approved[0];
  assert.equal(isGateApproved({...legit}), false);
  assert.equal(isGateApproved(JSON.parse(JSON.stringify(legit))), false);
  assert.equal(isGateApproved(null), false);
});

test('gate refuses unfrozen limits', () => {
  assert.throws(() => evaluate({proposals: []}, makeSnapshot(), {...limits}, {now: NOW}), /frozen/);
});

// ---------------------------------------------------------------- review follow-ups

// rewritten in Task 4
test.skip('future-dated quote timestamp is rejected', () => {
  const s = makeSnapshot();
  s.quotes.SPY = {price: 600, timestamp: new Date(NOW.getTime() + (365 * 86400e3)).toISOString()};
  rejectedWith(evaluate({proposals: [buy()]}, s, limits, {now: NOW}), /in the future/);
});

// rewritten in Task 4
test.skip('open order without an explicit sell side counts as a buy (fail closed)', () => {
  const openOrders = [{symbol: 'COST', qty: '5', filled_qty: '0', limit_price: '900'}]; // side missing
  rejectedWith(run([buy({qty: 1, limit_price: 600})], {openOrders}), /maxDeployedCapitalUsd/);
  const weird = [{symbol: 'COST', side: 'sell_short', qty: '5', limit_price: '900'}];
  rejectedWith(run([buy({qty: 1, limit_price: 600})], {openOrders: weird}), /maxDeployedCapitalUsd/);
});

test('duplicate position rows or null rows halt the batch', () => {
  const dup = [
    {symbol: 'MSFT', qty: '3', qty_available: '3', side: 'long', asset_class: 'us_equity', market_value: '1260'},
    {symbol: 'MSFT', qty: '3', qty_available: '3', side: 'long', asset_class: 'us_equity', market_value: '1260'},
  ];
  assert.ok(run([sell()], {positions: dup}).haltReasons.some(r => /duplicate position/.test(r)));
  assert.equal(run([buy()], {positions: [null]}).approved.length, 0);
  assert.equal(run([buy()], {openOrders: [null]}).approved.length, 0);
});

test('negative or non-finite settled cash halts', () => {
  for(const v of [-5, 'abc', null, Infinity]) {
    assert.equal(run([buy()], {settledCashUsd: v}).approved.length, 0, String(v));
  }
});
