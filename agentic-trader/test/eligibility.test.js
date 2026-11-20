const test = require('node:test');
const assert = require('node:assert/strict');
const {eligibilityReasons, isLeveragedOrInverse, ALLOWED_EXCHANGES} = require('../src/eligibility');
const {makeLimits} = require('./helpers');

const GOOD_ASSET = {class: 'us_equity', status: 'active', tradable: true, exchange: 'NYSE', name: 'Acme Corp'};

/**
 * @description Builds eligibility input with overrides.
 */
function input(overrides = {}) {
  return {symbol: 'ACME', asset: GOOD_ASSET, price: 50, avgDollarVolume20d: 50e6, ...overrides};
}

test('liquid NYSE stock is eligible', () => {
  assert.deepEqual(eligibilityReasons(input(), makeLimits()), []);
});

test('OTC is ineligible', () => {
  const r = eligibilityReasons(input({asset: {...GOOD_ASSET, exchange: 'OTC'}}), makeLimits());
  assert.ok(r.some(x => /exchange/.test(x)));
});

test('inactive is ineligible', () => {
  const r = eligibilityReasons(input({asset: {...GOOD_ASSET, status: 'inactive'}}), makeLimits());
  assert.ok(r.some(x => /active/.test(x)));
});

test('price below minimum', () => {
  const r = eligibilityReasons(input({price: 2}), makeLimits());
  assert.ok(r.some(x => /price/.test(x)));
});

test('non-finite price is ineligible', () => {
  assert.ok(eligibilityReasons(input({price: NaN}), makeLimits()).some(x => /price/.test(x)));
});

test('low dollar volume', () => {
  const r = eligibilityReasons(input({avgDollarVolume20d: 1e6}), makeLimits());
  assert.ok(r.some(x => /dollar volume/.test(x)));
});

test('unknown dollar volume', () => {
  const r = eligibilityReasons(input({avgDollarVolume20d: undefined}), makeLimits());
  assert.ok(r.includes('average dollar volume unknown'));
});

test('denylisted symbol', () => {
  const r = eligibilityReasons(input({symbol: 'BAD'}), makeLimits({symbolDenylist: ['BAD']}));
  assert.ok(r.some(x => /denylist/.test(x)));
});

test('missing asset fields fail closed and all reasons are returned', () => {
  const r = eligibilityReasons(input({asset: {}, price: 1}), makeLimits());
  assert.ok(r.length >= 5);
});

test('leveraged by name', () => {
  assert.equal(isLeveragedOrInverse('XYZ', 'ProShares UltraPro QQQ'), true);
});

test('leveraged by denylist', () => {
  assert.equal(isLeveragedOrInverse('SOXL', 'Direxion Daily Semiconductor'), true);
});

test('plain ETF is not leveraged', () => {
  assert.equal(isLeveragedOrInverse('SPY', 'SPDR S&P 500 ETF Trust'), false);
  assert.equal(isLeveragedOrInverse('SPY', null), false);
});

test('leveraged ETF is ineligible via eligibilityReasons', () => {
  const r = eligibilityReasons(input({symbol: 'TQQQ'}), makeLimits());
  assert.ok(r.some(x => /leveraged/.test(x)));
});

test('allowed exchanges constant', () => {
  assert.deepEqual(ALLOWED_EXCHANGES, ['NYSE', 'NASDAQ', 'ARCA', 'BATS', 'AMEX']);
});

test('leveraged name variants are caught', () => {
  for(const name of ['ProShares UltraShort QQQ', 'Bears 3x', 'Daily Bulls', 'Something -1x Fund']) {
    assert.equal(isLeveragedOrInverse('XYZ', name), true, name);
  }
});

test('added denylist tickers are caught', () => {
  assert.equal(isLeveragedOrInverse('DXD', 'Some Fund'), true);
  assert.equal(isLeveragedOrInverse('QID', 'Some Fund'), true);
});

test('plain ETF name still not leveraged', () => {
  assert.equal(isLeveragedOrInverse('SPY', 'SPDR S&P 500 ETF Trust'), false);
});
