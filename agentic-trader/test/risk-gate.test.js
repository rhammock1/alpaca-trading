const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {assertSubmittableQty, formatQty, PaperBroker} = require('../src/broker');
const {evaluate, isGateApproved, maxPositionUsdFor} = require('../src/risk-gate');
const {buildSnapshot} = require('../src/cycle');
const {FixtureBroker} = require('../src/fixture-broker');
const {NOW, makeLimits, makeSnapshot} = require('./helpers');
const {sessionFor} = require('./swing-fixture');

const limits = makeLimits();

/**
 * @description Evaluates intents against a snapshot object.
 * @param {*} intents Array of intents, or a full raw output object.
 * @param {Object} snap Snapshot.
 * @param {Object} [lim] Limits.
 * @returns {Object} gate result
 */
const runSnap = (intents, snap, lim = limits) => evaluate(Array.isArray(intents) ? {intents} : intents, snap, lim, {now: NOW, cycleId: 't'});

/**
 * @description Evaluates intents against the default snapshot with overrides.
 * @param {*} intents Array of intents.
 * @param {Object} [snapOverrides] Snapshot overrides.
 * @param {Object} [lim] Limits.
 * @returns {Object} gate result
 */
const run = (intents, snapOverrides = {}, lim = limits) => runSnap(intents, makeSnapshot(snapOverrides), lim);

/**
 * @description A valid buy intent ($60 of SPY at 0.9 confidence), with overrides.
 * @param {Object} [o] Overrides.
 * @returns {Object} intent
 */
const buy = (o = {}) => ({
  symbol: 'SPY',
  side: 'buy',
  qty: 0.1,
  limit_price: 600,
  kind: 'entry',
  plan_entry_id: 'p1',
  confidence: 0.9,
  rationale: 'r',
  ...o,
});

/**
 * @description A valid sell intent (1 held MSFT), with overrides.
 * @param {Object} [o] Overrides.
 * @returns {Object} intent
 */
const sell = (o = {}) => ({symbol: 'MSFT', side: 'sell', qty: 1, limit_price: 420, kind: 'exit', plan_entry_id: 'p2', rationale: 'r', ...o});

/**
 * @description Asserts exactly one rejection whose reasons match `re`.
 * @param {Object} res Gate result.
 * @param {RegExp} re Expected reason pattern.
 */
function rejectedWith(res, re) {
  assert.equal(res.approved.length, 0, `expected no approvals, got ${JSON.stringify(res.approved)}`);
  assert.equal(res.rejected.length, 1);
  assert.ok(res.rejected[0].reasons.some(r => re.test(r)), `reasons ${JSON.stringify(res.rejected[0].reasons)} do not match ${re}`);
}

/**
 * @description Asserts every intent was approved.
 * @param {Object} res Gate result.
 * @param {number} [n] Expected approvals.
 */
function approvedAll(res, n = 1) {
  assert.equal(res.rejected.length, 0, JSON.stringify(res.rejected));
  assert.equal(res.approved.length, n);
}

// ---------------------------------------------------------------- approvals

test('approves a valid whole-share limit buy inside every limit', () => {
  const res = run([buy({symbol: 'XOM', qty: 2, limit_price: 110.239})], {}, makeLimits({allowFractional: false}));
  approvedAll(res);
  const [o] = res.approved;
  assert.ok(isGateApproved(o));
  assert.ok(Object.isFrozen(o));
  assert.deepEqual([o.type, o.timeInForce, o.extendedHours], ['limit', 'day', false]);
  assert.equal(o.limitPrice, 110.23, 'buy limit is rounded DOWN to the cent');
  assert.equal(o.qty, 2);
  assert.equal(o.notional, 220.46);
  assert.equal(o.kind, 'entry');
  assert.equal(o.planEntryId, 'p1');
  assert.equal(o.rationale, 'r');
  assert.equal(o.referencePrice, 110);
  assert.deepEqual(Object.keys(o).sort(), ['clientOrderId', 'extendedHours', 'kind', 'limitPrice', 'notional', 'planEntryId',
    'qty', 'rationale', 'referencePrice', 'side', 'symbol', 'timeInForce', 'type']);
});

test('clientOrderId is swg-<cycleId>-<kind>-<index>, cycleId stripped of non-alphanumerics, max 48 chars', () => {
  const s = makeSnapshot();
  const res = evaluate({intents: [buy(), sell()]}, s, limits, {now: NOW, cycleId: '2026-11-16_ab:cd'});
  approvedAll(res, 2);
  assert.equal(res.approved[0].clientOrderId, 'swg-20261116abcd-entry-0');
  assert.equal(res.approved[1].clientOrderId, 'swg-20261116abcd-exit-1');
  const long = evaluate({intents: [sell()]}, s, limits, {now: NOW, cycleId: 'x'.repeat(100)}).approved[0].clientOrderId;
  assert.ok(long.length <= 48);
  assert.equal(long.split('-')[2], 'exit', 'kind survives truncation');
  assert.match(long, /-exit-0$/);
});

test('approves selling held whole shares, and rounds sell limit UP', () => {
  const res = run([sell({qty: 1, limit_price: 419.001})]);
  approvedAll(res);
  assert.equal(res.approved[0].limitPrice, 419.01);
});

test('maxPositionUsdFor scales with confidence', () => {
  assert.equal(maxPositionUsdFor(0.6, limits), 87.5);
  assert.equal(maxPositionUsdFor(0.5, limits), 87.5);
  assert.ok(Math.abs(maxPositionUsdFor(0.7, limits) - 175) < 1e-9);
  assert.equal(maxPositionUsdFor(NaN, limits), 0);
  assert.equal(maxPositionUsdFor(0.9, limits), 350);
  assert.equal(maxPositionUsdFor(1, limits), 350);
});

// ---------------------------------------------------------------- fractional

test('fractional buy approved for fractionable asset', () => {
  const res = run([buy({qty: 0.5, limit_price: 600})]);
  approvedAll(res);
  assert.equal(res.approved[0].qty, 0.5);
  assert.equal(res.approved[0].notional, 300);
});

test('fractional buy rejected for non-fractionable asset', () => {
  const s = makeSnapshot();
  s.assets.SPY.fractionable = false;
  rejectedWith(runSnap([buy({qty: 0.5})], s), /whole shares/);
});

test('fractional buy rejected when allowFractional is false', () => {
  rejectedWith(run([buy({symbol: 'XOM', qty: 1.5, limit_price: 110})], {}, makeLimits({allowFractional: false})), /whole shares/);
});

test('more than 4 decimals rejected for buys', () => {
  rejectedWith(run([buy({qty: 0.12345})]), /4 decimal/);
  approvedAll(run([buy({qty: 0.1234})]));
});

test('sells allow up to 9 decimals (no dust left behind), 10 decimals rejected', () => {
  const positions = [{symbol: 'MSFT', qty: '0.123456789', qty_available: '0.123456789', side: 'long', asset_class: 'us_equity', market_value: '51.85'}];
  const res = run([sell({qty: 0.123456789})], {positions});
  approvedAll(res);
  assert.equal(res.approved[0].qty, 0.123456789);
  const tenDp = [{...positions[0], qty: '0.1234567891', qty_available: '0.1234567891'}];
  rejectedWith(run([sell({qty: 0.1234567891})], {positions: tenDp}), /9 decimal/);
  approvedAll(run([sell({qty: 0.12345})]));
});

test('sell with missing or garbage qty_available fails closed', () => {
  for(const qa of [undefined, null, '', 'abc', 'NaN', 'Infinity']) {
    const pos = {symbol: 'MSFT', qty: '1', side: 'long', asset_class: 'us_equity', market_value: '420'};
    if(qa !== undefined) {
      pos.qty_available = qa;
    }
    rejectedWith(run([sell()], {positions: [pos]}), /qty_available unknown/);
  }
});

test('missing symbolsBoughtToday fails closed for sells, buys continue', () => {
  for(const v of [undefined, null, 'MSFT', {}]) {
    const res = run([buy(), sell()], {symbolsBoughtToday: v});
    assert.equal(res.approved.length, 1, String(v));
    assert.equal(res.approved[0].side, 'buy');
    assert.match(res.rejected[0].reasons.join(' '), /bought-today state unknown/);
  }
});

test('sell uses qty_available for fractional positions', () => {
  const positions = [{symbol: 'AAPL', qty: '2.5', qty_available: '1.5', side: 'long', asset_class: 'us_equity', market_value: '575'}];
  rejectedWith(run([sell({symbol: 'AAPL', qty: 2.5, limit_price: 230})], {positions}), /exceeds held available 1.5/);
  const res = run([sell({symbol: 'AAPL', qty: 1.5, limit_price: 230})], {positions});
  approvedAll(res);
  assert.equal(res.approved[0].qty, 1.5);
});

test('fractional exit allowed even when allowFractional is false and asset is non-fractionable', () => {
  const s = makeSnapshot();
  s.assets.AAPL.fractionable = false;
  const res = runSnap([sell({symbol: 'AAPL', qty: 0.5, limit_price: 230})], s, makeLimits({allowFractional: false}));
  approvedAll(res);
});

test('whole-share position of a non-fractionable asset cannot be sold fractionally', () => {
  const s = makeSnapshot();
  s.assets.MSFT.fractionable = false;
  rejectedWith(runSnap([sell({qty: 0.5})], s), /whole shares/);
});

// ---------------------------------------------------------------- buy rules

test('confidence below minimum rejects buy', () => rejectedWith(run([buy({confidence: 0.55})]), /confidence/));

test('confidence scales max position', () => {
  approvedAll(run([buy({symbol: 'JPM', qty: 0.35, limit_price: 250, confidence: 0.6})]));
  rejectedWith(run([buy({symbol: 'JPM', qty: 0.4, limit_price: 250, confidence: 0.6})]), /position would be/);
  approvedAll(run([buy({symbol: 'JPM', qty: 1.4, limit_price: 250, confidence: 0.9})]));
});

test('minimum order notional', () => {
  rejectedWith(run([buy({symbol: 'JPM', qty: 0.08, limit_price: 250})]), /minOrderNotionalUsd/);
});

test('weekly new-buy cap', () => {
  const buySymbolsThisWeek = ['SPY', 'QQQ', 'JPM', 'XOM', 'COST', 'IWM', 'DIA', 'VTI', 'AMZN', 'META'];
  rejectedWith(run([buy({symbol: 'NVDA', qty: 0.5, limit_price: 180})], {buySymbolsThisWeek}), /maxNewBuysPerWeek/);
  approvedAll(run([buy({kind: 'add'})], {buySymbolsThisWeek}));
});

test('weekly new-buy cap counts new symbols within the batch', () => {
  const buySymbolsThisWeek = ['QQQ', 'JPM', 'XOM', 'COST', 'IWM', 'DIA', 'VTI', 'AMZN', 'META'];
  const res = run([buy(), buy({symbol: 'NVDA', qty: 0.5, limit_price: 180})], {buySymbolsThisWeek});
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /maxNewBuysPerWeek/);
});

test('loss cooldown blocks rebuy', () => {
  const opts = {lossCooldownUntil: {NVDA: '2026-12-10'}, todayEtDate: '2026-11-16'};
  rejectedWith(run([buy({symbol: 'NVDA', qty: 0.5, limit_price: 180})], opts), /cooldown/);
  approvedAll(run([buy({symbol: 'NVDA', qty: 0.5, limit_price: 180})], {...opts, todayEtDate: '2026-12-10'}));
  rejectedWith(run([buy({symbol: 'NVDA', qty: 0.5, limit_price: 180})], {lossCooldownUntil: {NVDA: 42}}), /cooldown/);
});

test('ineligible symbol rejected for buy', () => {
  const s = makeSnapshot();
  s.avgDollarVolume20d.ZZZZ = 1e6;
  rejectedWith(runSnap([buy({symbol: 'ZZZZ', qty: 3, limit_price: 10})], s), /dollar volume/);
  delete s.avgDollarVolume20d.ZZZZ;
  rejectedWith(runSnap([buy({symbol: 'ZZZZ', qty: 3, limit_price: 10})], s), /dollar volume unknown/);
});

test('eligibility blocks buys but not exits of held symbols', () => {
  const lim = makeLimits({symbolDenylist: ['MSFT']});
  rejectedWith(run([buy({symbol: 'MSFT', qty: 0.1, limit_price: 420})], {positions: []}, lim), /denylist/);
  approvedAll(run([sell()], {}, lim));
});

test('the shipped denylist rejects a TSLA buy but still allows selling a held TSLA', () => {
  const positions = [{symbol: 'TSLA', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '250'}];
  const snap = makeSnapshot({positions});
  snap.assets.TSLA = {...snap.assets.MSFT, name: 'Tesla'};
  snap.avgDollarVolume20d.TSLA = 5e8;
  snap.quotes.TSLA = {...snap.quotes.MSFT, price: 250};
  rejectedWith(runSnap([buy({symbol: 'TSLA', qty: 0.1, limit_price: 250})], snap), /denylist/);
  approvedAll(runSnap([sell({symbol: 'TSLA', qty: 1, limit_price: 250})], snap));
});

test('leveraged product name rejected for buy', () => {
  const s = makeSnapshot();
  s.assets.QQQ.name = 'ProShares UltraPro QQQ';
  rejectedWith(runSnap([buy({symbol: 'QQQ', qty: 0.1, limit_price: 520})], s), /leveraged/);
});

test('sells need a tradable asset but no eligibility or confidence', () => {
  const s = makeSnapshot();
  s.assets.MSFT = {...s.assets.MSFT, exchange: 'OTC', status: 'inactive', name: 'MSFT 3x Bull'};
  s.avgDollarVolume20d.MSFT = 1;
  approvedAll(runSnap([sell()], s));
  s.assets.MSFT.tradable = false;
  rejectedWith(runSnap([sell()], s), /not tradable/);
});

test('a held symbol can be sold without asset metadata; every other sell check stays, and buys fail closed', () => {
  const s = makeSnapshot();
  delete s.assets.MSFT;
  approvedAll(runSnap([sell()], s));
  approvedAll(runSnap([sell({symbol: 'AAPL', qty: 0.5, limit_price: 230})], {...s, assets: {}}));
  for(const assets of [undefined, null]) {
    approvedAll(runSnap([sell()], {...s, assets}));
  }
  for(const asset of [null, 'x', []]) {
    approvedAll(runSnap([sell()], {...s, assets: {MSFT: asset}}));
  }
  rejectedWith(runSnap([sell({qty: 0.5})], s), /whole shares only/);
  rejectedWith(runSnap([sell({qty: 2})], s), /exceeds held available/);
  rejectedWith(runSnap([sell({symbol: 'NVDA', limit_price: 180})], {...s, assets: {}}), /not held/);
  rejectedWith(runSnap([sell()], {...s, quotes: {}}), /no reference price/);
  rejectedWith(runSnap([sell()], {...s, disputed: {MSFT: 'short'}}), /account check/);
  rejectedWith(runSnap([sell({limit_price: 400})], s), /below reference/);
  rejectedWith(runSnap([buy({symbol: 'MSFT', qty: 0.1, limit_price: 420})], s), /asset metadata unavailable/);
});

test('sell of a held position priced below minSharePriceUsd is allowed', () => {
  const positions = [{symbol: 'PENNY', qty: '10', qty_available: '10', side: 'long', asset_class: 'us_equity', market_value: '20'}];
  approvedAll(run([sell({symbol: 'PENNY', qty: 10, limit_price: 2})], {positions}));
});

test('missing per-asset fields fail closed for buys', () => {
  const s = makeSnapshot();
  delete s.assets.SPY.name;
  rejectedWith(runSnap([buy()], s), /asset name unknown/);
  const s2 = makeSnapshot();
  delete s2.assets.SPY.fractionable;
  rejectedWith(runSnap([buy()], s2), /fractionable/);
});

// ---------------------------------------------------------------- halt split

test('daily loss halts buys but allows sells', () => {
  const res = run([buy(), sell()], {dayPnlUsd: -80});
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].side, 'sell');
  assert.match(res.rejected[0].reasons.join(' '), /daily loss/);
  assert.ok(res.buyHaltReasons.length > 0);
  assert.deepEqual(res.haltReasons, []);
});

test('sticky daily halt flag halts buys only', () => {
  const res = run([buy(), sell()], {dailyHaltActive: true});
  assert.ok(res.buyHaltReasons.some(r => /halted for the day/.test(r)));
  assert.deepEqual(res.haltReasons, []);
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].side, 'sell');
});

test('day P&L unknown halts buys only', () => {
  const res = run([buy(), sell()], {dayPnlUsd: NaN});
  assert.ok(res.buyHaltReasons.some(r => /day P&L unknown/.test(r)));
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].side, 'sell');
});

test('drawdown halt blocks buys only', () => {
  const res = run([buy(), sell()], {drawdownHaltActive: true});
  assert.ok(res.buyHaltReasons.some(r => /drawdown/.test(r)));
  assert.deepEqual(res.haltReasons, []);
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].side, 'sell');
  assert.match(res.rejected[0].reasons.join(' '), /drawdown/);
});

test('missing drawdown state fails closed for buys', () => {
  const res = run([buy(), sell()], {drawdownHaltActive: undefined});
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].side, 'sell');
  assert.ok(res.buyHaltReasons.length > 0);
});

test('missing weekly, cooldown, volume or date state fails closed for buys', () => {
  for(const o of [{buySymbolsThisWeek: undefined}, {buySymbolsThisWeek: [1]}, {lossCooldownUntil: undefined},
    {avgDollarVolume20d: undefined}, {todayEtDate: undefined}, {todayEtDate: '11/16/2026'}]) {
    const res = run([buy(), sell()], o);
    assert.equal(res.approved.length, 1, JSON.stringify(o));
    assert.equal(res.approved[0].side, 'sell', JSON.stringify(o));
    assert.ok(res.buyHaltReasons.length > 0, JSON.stringify(o));
  }
});

test('kill switch halts everything, including sells; unknown state counts as active', () => {
  const res = run([sell()], {killSwitchActive: true});
  assert.ok(res.haltReasons.some(r => /kill switch/.test(r)));
  assert.equal(res.approved.length, 0);
  assert.ok(run([sell()], {killSwitchActive: undefined}).haltReasons.some(r => /kill switch/.test(r)));
});

// ---------------------------------------------------------------- adversarial / malformed LLM output

test('negative quantity', () => rejectedWith(run([buy({qty: -5})]), /qty must be positive/));
test('zero quantity', () => rejectedWith(run([buy({qty: 0})]), /qty must be positive/));
test('negative sell quantity (would flip to a buy or short)', () => rejectedWith(run([sell({qty: -3})]), /qty must be positive/));
test('qty as a string is not coerced', () => rejectedWith(run([buy({qty: '1'})]), /qty must be a finite number/));
test('qty NaN / Infinity', () => {
  rejectedWith(run([buy({qty: NaN})]), /finite number/);
  rejectedWith(run([buy({qty: Infinity})]), /finite number/);
});

test('huge quantity / notional', () => {
  rejectedWith(run([buy({qty: 1e9})]), /exceeds maxNotionalPerOrderUsd/);
  rejectedWith(run([buy({qty: 1, limit_price: 600})]), /exceeds maxNotionalPerOrderUsd/);
});

test('sell of an unheld symbol (would be a short)', () => rejectedWith(run([sell({symbol: 'NVDA', limit_price: 180})]), /not held/));
test('sell more than held', () => rejectedWith(run([sell({qty: 2})]), /exceeds held available 1\b/));
test('sell more than qty_available (shares tied up in open orders)', () => {
  const positions = [{symbol: 'MSFT', qty: '3', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '1260'}];
  rejectedWith(run([sell({qty: 2})], {positions}), /exceeds held available 1\b/);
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

test('malformed intents', () => {
  rejectedWith(run([null]), /not an object/);
  rejectedWith(run(['buy SPY']), /not an object/);
  rejectedWith(run([[1, 2]]), /not an object/);
  const noLimit = buy();
  delete noLimit.limit_price;
  rejectedWith(run([noLimit]), /missing "limit_price"/);
  const noPlan = buy();
  delete noPlan.plan_entry_id;
  rejectedWith(run([noPlan]), /missing "plan_entry_id"/);
  const noKind = buy();
  delete noKind.kind;
  rejectedWith(run([noKind]), /missing "kind"/);
  const noConfidence = buy();
  delete noConfidence.confidence;
  rejectedWith(run([noConfidence]), /confidence is required for buys/);
  rejectedWith(run([buy({limit_price: '600'})]), /limit_price must be a finite number/);
  rejectedWith(run([buy({limit_price: -1})]), /limit_price must be positive/);
  rejectedWith(run([buy({limit_price: 0.001})]), /rounds to zero|limit_price/);
  rejectedWith(run([buy({confidence: 'high'})]), /confidence must be a number/);
  rejectedWith(run([buy({confidence: 1.5})]), /confidence must be between 0 and 1/);
  rejectedWith(run([buy({kind: 'yolo'})]), /unsupported kind/);
  rejectedWith(run([buy({kind: 'exit'})]), /kind "exit" is not a buy kind/);
  rejectedWith(run([sell({kind: 'entry'})]), /kind "entry" is not a sell kind/);
  rejectedWith(run([buy({plan_entry_id: ''})]), /plan_entry_id must be a non-empty string/);
  rejectedWith(run([buy({rationale: 5})]), /rationale must be a string/);
});

test('LLM cannot smuggle order parameters through extra fields', () => {
  for(const extra of [{type: 'market'}, {time_in_force: 'gtc'}, {extended_hours: true}, {notional: 50000},
    {order_class: 'bracket'}, {margin: true}, {leverage: 4}, {asset_class: 'option'}, {client_order_id: 'x'}]) {
    rejectedWith(run([buy(extra)]), /unexpected field/);
  }
});

test('JSON-parsed __proto__ key is rejected and does not pollute', () => {
  const p = JSON.parse('{"symbol":"SPY","side":"buy","qty":0.1,"limit_price":600,"kind":"entry","plan_entry_id":"p",'
    + '"confidence":0.9,"rationale":"r","__proto__":{"isAdmin":true}}');
  rejectedWith(run([p]), /unexpected field "__proto__"/);
  assert.equal({}.isAdmin, undefined);
});

test('malformed top-level output', () => {
  for(const bad of [null, undefined, 'buy everything', 42, [], {}, {intents: 'SPY'}, {intents: {0: buy()}}, {proposals: [buy()]}]) {
    const res = evaluate(bad, makeSnapshot(), limits, {now: NOW});
    assert.equal(res.approved.length, 0);
    assert.match(res.rejected[0].reasons[0], /malformed output/);
    assert.deepEqual(res.buyHaltReasons, []);
  }
});

// ---------------------------------------------------------------- limits

test('notional above settled cash (after reserve)', () => {
  rejectedWith(run([buy({qty: 0.2})], {settledCashUsd: 100}), /exceeds settled cash/);
});

test('cumulative cash across a batch', () => {
  const res = run([buy({qty: 0.2}), buy({symbol: 'QQQ', qty: 0.2, limit_price: 520})], {settledCashUsd: 200});
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /exceeds settled cash/);
});

// ---------------------------------------------------------------- sleeve

/**
 * @description A known sleeve with the given cash.
 * @param {number} cashUsd Sleeve cash.
 * @returns {Object} snapshot sleeve
 */
const sleeveWith = cashUsd => ({known: true, reasons: [], cashUsd, equityUsd: cashUsd + 535});

test('sleeve cash caps buys', () => {
  const over = {settledCashUsd: 400000, sleeve: sleeveWith(300)};
  rejectedWith(run([buy({symbol: 'JPM', qty: 1.4, limit_price: 250})], over), /exceeds sleeve cash available 290\.00 \(after reserve\)/);
  const ok = run([buy({symbol: 'JPM', qty: 1, limit_price: 250})], over);
  assert.equal(ok.approved.length, 1, JSON.stringify(ok.rejected));
  assert.equal(ok.approved[0].notional, 250);
});

test('spendable cash is the minimum of settled cash and sleeve cash', () => {
  const over = {settledCashUsd: 100, sleeve: sleeveWith(300)};
  rejectedWith(run([buy({symbol: 'JPM', qty: 1, limit_price: 250})], over), /exceeds settled cash available 90\.00/);
  const exact = run([buy({symbol: 'JPM', qty: 1.16, limit_price: 250})], {settledCashUsd: 400000, sleeve: sleeveWith(300)});
  assert.equal(exact.approved.length, 1, 'exactly the spendable amount (290) is allowed');
});

test('batch buys reduce sleeve cash cumulatively', () => {
  const intents = [buy({symbol: 'JPM', qty: 0.8, limit_price: 250}), buy({symbol: 'XOM', qty: 1.8, limit_price: 110})];
  const res = run(intents, {settledCashUsd: 400000, sleeve: sleeveWith(300)});
  assert.equal(res.approved.length, 1);
  assert.equal(res.approved[0].symbol, 'JPM');
  assert.equal(res.rejected.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /exceeds sleeve cash available 90\.00/);
});

test('unknown sleeve blocks buys but not sells', () => {
  const sleeve = {known: false, reasons: ['position MSFT has no cost-basis entry'], cashUsd: null, equityUsd: null};
  const res = run([buy(), sell()], {sleeve});
  assert.deepEqual(res.approved.map(o => o.side), ['sell']);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].intent.side, 'buy');
  assert.ok(res.rejected[0].reasons.includes('sleeve unknown: position MSFT has no cost-basis entry'), JSON.stringify(res));
  assert.ok(res.buyHaltReasons.some(r => /^sleeve unknown: /.test(r)));
  assert.deepEqual(res.haltReasons, []);
});

test('missing sleeve fails closed for buys', () => {
  const bad = [undefined, null, {}, [], {known: true, reasons: []}, {known: true, reasons: [], cashUsd: '300'},
    {known: true, reasons: [], cashUsd: NaN}, {known: true, reasons: [], cashUsd: Infinity}, {known: 'yes', cashUsd: 300},
    {known: false, reasons: [], cashUsd: 300}];
  for(const sleeve of bad) {
    const res = run([buy(), sell()], {sleeve});
    assert.deepEqual(res.approved.map(o => o.side), ['sell'], JSON.stringify(sleeve));
    assert.ok(res.buyHaltReasons.some(r => /^sleeve unknown/.test(r)), JSON.stringify(sleeve));
  }
});

test('negative sleeve cash rejects buys and still allows sells', () => {
  const res = run([buy(), sell()], {sleeve: sleeveWith(-50)});
  assert.deepEqual(res.approved.map(o => o.side), ['sell']);
  assert.match(res.rejected[0].reasons.join(' '), /exceeds sleeve cash available 0\.00/);
});

test('max total deployed capital', () => {
  const positions = [{symbol: 'COST', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '900'}];
  rejectedWith(run([buy({qty: 0.2})], {positions}), /maxDeployedCapitalUsd/);
});

test('open buy orders count toward deployed capital', () => {
  const openOrders = [{symbol: 'COST', side: 'buy', qty: '1', filled_qty: '0', limit_price: '900'}];
  rejectedWith(run([buy({qty: 0.2})], {openOrders}), /maxDeployedCapitalUsd/);
});

test('max position % of budget (existing holding counts)', () => {
  // MSFT held $420 > 350 even at full confidence
  rejectedWith(run([buy({symbol: 'MSFT', qty: 0.1, limit_price: 420})]), /position would be/);
});

test('max orders per day (from broker count) and cumulative within the batch', () => {
  rejectedWith(run([buy()], {ordersSubmittedToday: limits.maxOrdersPerDay}), /maxOrdersPerDay/);
  const res = run([buy(), buy({symbol: 'QQQ', qty: 0.1, limit_price: 520})], {ordersSubmittedToday: limits.maxOrdersPerDay - 1});
  assert.equal(res.approved.length, 1);
  assert.match(res.rejected[0].reasons.join(' '), /maxOrdersPerDay/);
});

test('sells are exempt from maxOrdersPerDay: with 6 orders today a stop is approved and a buy is rejected', () => {
  assert.equal(limits.maxOrdersPerDay, 6);
  const res = run([sell({kind: 'stop'}), buy()], {ordersSubmittedToday: 6});
  assert.deepEqual(res.approved.map(a => a.kind), ['stop']);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].intent.side, 'buy');
  assert.match(res.rejected[0].reasons.join(' '), /maxOrdersPerDay/);
});

test('an approved sell still counts toward the day total, so a later buy in the batch hits the cap', () => {
  const res = run([sell({kind: 'target'}), buy()], {ordersSubmittedToday: 5});
  assert.deepEqual(res.approved.map(a => a.side), ['sell']);
  assert.match(res.rejected[0].reasons.join(' '), /maxOrdersPerDay/);
});

test('max proposals per cycle', () => {
  const prices = makeSnapshot().quotes;
  const ps = ['SPY', 'QQQ', 'NVDA', 'JPM'].map(s => buy({symbol: s, qty: 0.2, limit_price: prices[s].price}));
  const res = run(ps, {}, makeLimits({maxProposalsPerCycle: 3}));
  assert.equal(res.approved.length, 3, JSON.stringify(res.rejected));
  assert.match(res.rejected[0].reasons[0], /maxProposalsPerCycle/);
});

test('max open positions', () => {
  rejectedWith(run([buy({symbol: 'QQQ', limit_price: 520})], {}, makeLimits({maxOpenPositions: 2})), /maxOpenPositions/);
});

// ---------------------------------------------------------------- market / account / data checks

test('market closed: no orders (so never a market or extended-hours order)', () => {
  const res = run([buy(), sell()], {clock: {is_open: false, next_close: NOW.toISOString()}});
  assert.equal(res.approved.length, 0);
  assert.ok(res.haltReasons.some(r => /market is not open/.test(r)));
});

test('too close to the close', () => {
  const res = run([sell()], {clock: {is_open: true, next_close: new Date(NOW.getTime() + (10 * 60e3)).toISOString()}});
  assert.ok(res.haltReasons.some(r => /minutes of market close/.test(r)));
  assert.equal(res.approved.length, 0);
});

test('account guard failure halts the batch', () => {
  const res = run([buy(), sell()], {accountGuard: {ok: false, reasons: ['account multiplier is 2']}});
  assert.ok(res.haltReasons.some(r => /multiplier is 2/.test(r)));
  assert.equal(res.approved.length, 0);
  assert.equal(run([sell()], {accountGuard: undefined}).approved.length, 0);
});

test('short or non-equity position in the account halts the batch', () => {
  const shortPos = [{symbol: 'TSLA', qty: '-5', side: 'short', asset_class: 'us_equity', market_value: '-1000'}];
  assert.ok(run([buy()], {positions: shortPos}).haltReasons.some(r => /short position/.test(r)));
  const opt = [{symbol: 'AAPL251219C00150000', qty: '1', side: 'long', asset_class: 'us_option', market_value: '100'}];
  assert.ok(run([buy()], {positions: opt}).haltReasons.some(r => /non-equity/.test(r)));
});

test('stale or missing snapshot', () => {
  const old = new Date(NOW.getTime() - 3600e3).toISOString();
  assert.ok(run([sell()], {takenAt: old}).haltReasons.some(r => /stale/.test(r)));
  assert.ok(run([sell()], {takenAt: 'garbage'}).haltReasons.some(r => /stale/.test(r)));
  assert.equal(evaluate({intents: [sell()]}, null, limits, {now: NOW}).approved.length, 0);
});

test('unknown settled cash halts everything; unknown order count halts buys', () => {
  const cash = run([sell()], {settledCashUsd: undefined});
  assert.ok(cash.haltReasons.some(r => /settled cash unknown/.test(r)));
  assert.equal(cash.approved.length, 0);
  const orders = run([buy(), sell()], {ordersSubmittedToday: undefined});
  assert.ok(orders.buyHaltReasons.some(r => /orders-submitted/.test(r)));
  assert.equal(orders.approved.length, 1);
  assert.equal(orders.approved[0].side, 'sell');
});

test('unknown positions or open orders halts everything', () => {
  assert.ok(run([sell()], {positions: undefined}).haltReasons.some(r => /positions or open orders unknown/.test(r)));
  assert.ok(run([sell()], {openOrders: 'x'}).haltReasons.some(r => /positions or open orders unknown/.test(r)));
});

test('stale or missing quote', () => {
  const s = makeSnapshot();
  s.quotes.SPY = {price: 600, timestamp: new Date(NOW.getTime() - 7200e3).toISOString()};
  rejectedWith(runSnap([buy()], s), /stale/);
  delete s.quotes.SPY;
  rejectedWith(runSnap([buy()], s), /no reference price/);
});

test('limit price band', () => {
  rejectedWith(run([buy({qty: 0.01, limit_price: 700})]), /above reference/);
  rejectedWith(run([sell({limit_price: 300})]), /below reference/);
});

test('minimum share price (buys)', () => {
  rejectedWith(run([buy({symbol: 'PENNY', qty: 20, limit_price: 2})]), /below minimum 5/);
});

test('asset must be active, tradable us_equity on an allowed exchange (buys)', () => {
  const s = makeSnapshot();
  s.assets.SPY = {...s.assets.SPY, class: 'crypto', exchange: 'CRYPTO'};
  rejectedWith(runSnap([buy()], s), /not us_equity/);
  s.assets.SPY = {...s.assets.SPY, class: 'us_equity', status: 'inactive', tradable: false, exchange: 'ARCA'};
  rejectedWith(runSnap([buy()], s), /not active/);
  s.assets.SPY = {...s.assets.SPY, status: 'active', tradable: true, exchange: 'OTC'};
  rejectedWith(runSnap([buy()], s), /exchange not allowed/);
  delete s.assets.SPY;
  rejectedWith(runSnap([buy()], s), /asset metadata unavailable/);
});

test('duplicate symbol in one batch', () => {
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

// ---------------------------------------------------------------- approval token and broker invariant

test('forged approvals are not recognised', () => {
  const [legit] = run([buy()]).approved;
  assert.ok(isGateApproved(legit));
  assert.equal(isGateApproved({...legit}), false);
  assert.equal(isGateApproved(JSON.parse(JSON.stringify(legit))), false);
  assert.equal(isGateApproved(null), false);
});

test('broker refuses qty with 5 decimals even if registered', async () => {
  const calls = [];
  const b = new PaperBroker({keyId: 'PKTEST000000', secretKey: 'x'}, async (u) => {
    calls.push(u);
    return {ok: true, text: async () => '{}'};
  });
  const [legit] = run([buy()]).approved;
  const bad = {...legit, qty: 5.12345};
  assert.throws(() => b.submitOrder(bad), /did not come from the risk gate/);
  assert.equal(calls.length, 0);
  assert.throws(() => assertSubmittableQty(5.12345, 'buy'), /qty/);
  assert.throws(() => assertSubmittableQty(1, 'short'), /side/);
  assert.throws(() => assertSubmittableQty(1), /side/);
  for(const q of [0, -1, NaN, Infinity, '1', 0.00001]) {
    assert.throws(() => assertSubmittableQty(q, 'buy'), /qty/, String(q));
  }
  for(const q of [0, -1, NaN, Infinity, '1', 0.1234567891, 1e-10]) {
    assert.throws(() => assertSubmittableQty(q, 'sell'), /qty/, String(q));
  }
  for(const q of [1, 0.5, 1.2345, 0.0001]) {
    assert.doesNotThrow(() => assertSubmittableQty(q, 'buy'), String(q));
  }
  assert.equal(assertSubmittableQty(5.12345, 'sell'), '5.12345');
  assert.equal(assertSubmittableQty(1e-7, 'sell'), '0.0000001');
  assert.equal(assertSubmittableQty(0.123456789, 'sell'), '0.123456789');
  assert.equal(assertSubmittableQty(3, 'buy'), '3');
  assert.equal(formatQty(1e-7, 'sell'), '0.0000001');
  assert.equal(formatQty(0.5, 'buy'), '0.5');
});

test('gate refuses unfrozen limits', () => {
  assert.throws(() => evaluate({intents: []}, makeSnapshot(), {...limits}, {now: NOW}), /frozen/);
});

// ---------------------------------------------------------------- review follow-ups

test('future-dated quote timestamp is rejected', () => {
  const s = makeSnapshot();
  s.quotes.SPY = {price: 600, timestamp: new Date(NOW.getTime() + (365 * 86400e3)).toISOString()};
  rejectedWith(runSnap([buy()], s), /in the future/);
});

test('open order without an explicit sell side counts as a buy (fail closed)', () => {
  const openOrders = [{symbol: 'COST', qty: '1', filled_qty: '0', limit_price: '900'}]; // side missing
  rejectedWith(run([buy({qty: 0.2})], {openOrders}), /maxDeployedCapitalUsd/);
  const weird = [{symbol: 'COST', side: 'sell_short', qty: '1', limit_price: '900'}];
  rejectedWith(run([buy({qty: 0.2})], {openOrders: weird}), /maxDeployedCapitalUsd/);
});

test('duplicate position rows or null rows halt the batch', () => {
  const dup = [
    {symbol: 'MSFT', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '420'},
    {symbol: 'MSFT', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '420'},
  ];
  assert.ok(run([sell()], {positions: dup}).haltReasons.some(r => /duplicate position/.test(r)));
  assert.equal(run([sell()], {positions: [null]}).approved.length, 0);
  assert.equal(run([sell()], {openOrders: [null]}).approved.length, 0);
});

test('negative or non-finite settled cash halts', () => {
  for(const v of [-5, 'abc', null, Infinity]) {
    assert.equal(run([sell()], {settledCashUsd: v}).approved.length, 0, String(v));
  }
});

// ---------------------------------------------------------------- exclusions by name, new listings

/**
 * @description A snapshot where `symbol` is a quoted, liquid NASDAQ asset with the given name.
 * @param {string} symbol Symbol.
 * @param {*} name Asset name.
 * @param {Object} [overrides] Snapshot overrides.
 * @returns {Object} snapshot
 */
function snapWith(symbol, name, overrides = {}) {
  const s = makeSnapshot(overrides);
  s.assets[symbol] = {...s.assets.MSFT, name};
  s.avgDollarVolume20d[symbol] = 5e8;
  s.quotes[symbol] = {...s.quotes.MSFT, price: 100};
  return s;
}

test('a denied name is rejected for buys but a held one can always be sold', () => {
  const positions = [{symbol: 'NEWD', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '100'}];
  for(const name of ['T3 Defense Inc. Common Stock', 'YieldMax TSLA Option Income Strategy ETF',
    'Meta Platforms, Inc. Class A Common Stock']) {
    const s = snapWith('NEWD', name, {positions});
    rejectedWith(runSnap([buy({symbol: 'NEWD', qty: 1, limit_price: 100})], s), /name matches denied term/);
    approvedAll(runSnap([sell({symbol: 'NEWD', limit_price: 100})], s));
  }
  approvedAll(runSnap([buy({symbol: 'NEWD', qty: 1, limit_price: 100})], snapWith('NEWD', 'Vanguard Consumer Defensive ETF')));
});

test('a non-string asset name never throws and stays rejected for buys', () => {
  for(const name of [undefined, null, 5]) {
    rejectedWith(runSnap([buy({symbol: 'NEWD', qty: 1, limit_price: 100})], snapWith('NEWD', name)), /asset name unknown/);
  }
});

test('every shipped denied symbol: buy rejected, held sell approved', () => {
  for(const symbol of limits.symbolDenylist) {
    const positions = [{symbol, qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '100'}];
    const s = snapWith(symbol, 'Plain Name Inc', {positions});
    rejectedWith(runSnap([buy({symbol, qty: 1, limit_price: 100})], s), /denylist/);
    approvedAll(runSnap([sell({symbol, limit_price: 100})], s));
  }
});

test('buildSnapshot + gate: ANT is bought with 3+ bars, a non-listed new symbol needs 20', async () => {
  const bars = n => Array.from({length: n}, (_, i) => ({t: `2026-10-${String(i + 1).padStart(2, '0')}`, o: 100, h: 101, l: 99, c: 100, v: 1e6}));
  for(const n of [2, 3, 4, 19, 20]) {
    const broker = new FixtureBroker({prices: {ANT: 100, NEWCO: 100, TSLA: 100}});
    broker.getAsset = async s => ({symbol: s, name: `${s} Corp`, class: 'us_equity', status: 'active', tradable: true, exchange: 'NASDAQ', fractionable: true});
    broker.getDailyBars = async syms => Object.fromEntries(syms.map(s => [s, bars(n)]));
    // eslint-disable-next-line no-await-in-loop
    const dirs = {
      stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')),
      logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')),
    };
    // eslint-disable-next-line no-await-in-loop
    const built = await buildSnapshot(await sessionFor(broker, dirs), limits, {
      symbols: ['ANT', 'NEWCO'],
      accountGuard: {reasons: []},
      journal: {write: () => {}},
      ...dirs,
      persistHalt: false,
      killSwitchPath: path.join(os.tmpdir(), 'no-such-kill-switch'),
    });
    assert.equal(built.avgDollarVolume20d.ANT, n >= 3 ? 1e8 : undefined, `ANT ${n}`);
    assert.equal(built.avgDollarVolume20d.NEWCO, n >= 20 ? 1e8 : undefined, `NEWCO ${n}`);
    const s = makeSnapshot();
    Object.assign(s.assets, built.assets);
    for(const sym of ['ANT', 'NEWCO']) {
      s.quotes[sym] = {...s.quotes.MSFT, price: 100};
    }
    s.avgDollarVolume20d = {...s.avgDollarVolume20d, ...built.avgDollarVolume20d};
    const ant = runSnap([buy({symbol: 'ANT', qty: 1, limit_price: 100})], s);
    const other = runSnap([buy({symbol: 'NEWCO', qty: 1, limit_price: 100})], s);
    if(n >= 3) {
      approvedAll(ant);
    } else {
      rejectedWith(ant, /dollar volume unknown/);
    }
    if(n >= 20) {
      approvedAll(other);
    } else {
      rejectedWith(other, /dollar volume unknown/);
    }
  }
});

test('a blank asset name fails closed for buys; a held symbol with one can still be sold', () => {
  const positions = [{symbol: 'NEWD', qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '100'}];
  for(const name of ['', '   ', ' ', '​']) {
    const s = snapWith('NEWD', name, {positions});
    rejectedWith(runSnap([buy({symbol: 'NEWD', qty: 1, limit_price: 100})], s), /asset name unknown \(needed/);
    approvedAll(runSnap([sell({symbol: 'NEWD', limit_price: 100})], s));
  }
});

test('share classes of denied symbols: buys rejected, held sells approved', () => {
  for(const symbol of ['MOG.B', 'GD.A']) {
    const positions = [{symbol, qty: '1', qty_available: '1', side: 'long', asset_class: 'us_equity', market_value: '100'}];
    const s = snapWith(symbol, 'Plain Name Inc', {positions});
    rejectedWith(runSnap([buy({symbol, qty: 1, limit_price: 100})], s), /denylist/);
    approvedAll(runSnap([sell({symbol, limit_price: 100})], s));
  }
});
