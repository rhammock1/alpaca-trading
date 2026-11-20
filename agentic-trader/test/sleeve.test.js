const test = require('node:test');
const assert = require('node:assert/strict');
const {computeSleeve} = require('../src/sleeve');

/**
 * @description A sleeve record with optional overrides.
 * @param {Object} [o] Fields to replace.
 * @returns {Object} sleeve
 */
const sleeve = o => ({startDate: '2026-11-20', startingCapitalUsd: 1000, realizedPnlUsd: 0, realizedUnknown: false, ...o});
/**
 * @description A long position row as Alpaca returns it.
 * @param {string} symbol
 * @param {string} qty
 * @param {string} marketValue
 * @returns {Object} position
 */
const pos = (symbol, qty, marketValue) => ({symbol, qty, market_value: marketValue, side: 'long'});

test('fresh sleeve cash and equity', () => {
  const r = computeSleeve({sleeve: sleeve(), book: {}, positions: [], openOrders: []});
  assert.equal(r.known, true);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.cashUsd, 1000);
  assert.equal(r.equityUsd, 1000);
  assert.equal(r.investedCostUsd, 0);
  assert.equal(r.openBuyUsd, 0);
  assert.equal(r.marketValueUsd, 0);
});

test('held position at cost and market', () => {
  const r = computeSleeve({
    sleeve: sleeve(),
    book: {MSFT: {qty: 0.5, avgCost: 400}},
    positions: [pos('MSFT', '0.5', '210')],
    openOrders: [],
  });
  assert.equal(r.known, true);
  assert.equal(r.cashUsd, 800);
  assert.equal(r.equityUsd, 1010);
  assert.equal(r.investedCostUsd, 200);
  assert.equal(r.marketValueUsd, 210);
});

test('realized loss is not topped up', () => {
  const r = computeSleeve({sleeve: sleeve({realizedPnlUsd: -200}), book: {}, positions: [], openOrders: []});
  assert.equal(r.known, true);
  assert.equal(r.cashUsd, 800);
  assert.equal(r.equityUsd, 800);
});

test('open buy reduces cash', () => {
  const r = computeSleeve({
    sleeve: sleeve(),
    book: {},
    positions: [],
    openOrders: [{symbol: 'XOM', side: 'buy', qty: '1', filled_qty: '0', limit_price: '100'}],
  });
  assert.equal(r.known, true);
  assert.equal(r.openBuyUsd, 100);
  assert.equal(r.cashUsd, 900);
  assert.equal(r.equityUsd, 1000);
});

test('open-buy notional follows the gate rule (non-sell side, remaining qty, notional, else unknown)', () => {
  const r = computeSleeve({
    sleeve: sleeve(),
    book: {},
    positions: [],
    openOrders: [
      {symbol: 'A', side: 'buy', qty: '2', filled_qty: '1.5', limit_price: '100'},
      {symbol: 'B', side: 'BUY', qty: '1', limit_price: '10'},
      {symbol: 'C', side: 'buy', notional: '25'},
      {symbol: 'D', side: 'sell', qty: '1', limit_price: '999'},
    ],
  });
  assert.equal(r.openBuyUsd, 85);
  assert.equal(r.cashUsd, 915);
  const inf = computeSleeve({sleeve: sleeve(), book: {}, positions: [], openOrders: [{symbol: 'E', side: 'buy'}]});
  assert.equal(inf.known, false);
  assert.equal(inf.cashUsd, null);
  assert.equal(inf.equityUsd, null);
  assert.ok(inf.reasons.length > 0);
});

test('position without book entry is unknown', () => {
  const r = computeSleeve({sleeve: sleeve(), book: {}, positions: [pos('MSFT', '1', '420')], openOrders: []});
  assert.equal(r.known, false);
  assert.equal(r.cashUsd, null);
  assert.equal(r.equityUsd, null);
  assert.ok(r.reasons.some(x => /MSFT/.test(x)), r.reasons.join());
});

test('qty mismatch is unknown', () => {
  const r = computeSleeve({
    sleeve: sleeve(),
    book: {MSFT: {qty: 0.5, avgCost: 400}},
    positions: [pos('MSFT', '0.6', '252')],
    openOrders: [],
  });
  assert.equal(r.known, false);
  assert.ok(r.reasons.some(x => /MSFT/.test(x)), r.reasons.join());
  const close = computeSleeve({
    sleeve: sleeve(),
    book: {MSFT: {qty: 0.5, avgCost: 400}},
    positions: [pos('MSFT', '0.5000000001', '210')],
    openOrders: [],
  });
  assert.equal(close.known, true);
});

test('realizedUnknown is unknown', () => {
  const r = computeSleeve({sleeve: sleeve({realizedUnknown: true}), book: {}, positions: [], openOrders: []});
  assert.equal(r.known, false);
  assert.equal(r.cashUsd, null);
  assert.ok(r.reasons.length > 0);
});

test('null sleeve is unknown', () => {
  const r = computeSleeve({sleeve: null, book: {}, positions: [], openOrders: []});
  assert.equal(r.known, false);
  assert.equal(r.cashUsd, null);
  assert.equal(r.equityUsd, null);
  assert.ok(r.reasons.length > 0);
});

test('non-finite numbers are unknown', () => {
  const cases = [
    {sleeve: sleeve({realizedPnlUsd: NaN}), book: {}, positions: []},
    {sleeve: sleeve({startingCapitalUsd: Infinity}), book: {}, positions: []},
    {sleeve: sleeve(), book: {MSFT: {qty: 1, avgCost: NaN}}, positions: [pos('MSFT', '1', '420')]},
    {sleeve: sleeve(), book: {MSFT: {qty: 1, avgCost: 400}}, positions: [pos('MSFT', '1', '')]},
    {sleeve: sleeve(), book: {MSFT: {qty: 1, avgCost: 400}}, positions: [pos('MSFT', 'x', '420')]},
  ];
  for(const c of cases) {
    const r = computeSleeve({...c, openOrders: []});
    assert.equal(r.known, false, JSON.stringify(c));
    assert.equal(r.cashUsd, null);
    assert.ok(r.reasons.length > 0);
  }
});

test('book entry with no matching position is unknown', () => {
  const r = computeSleeve({sleeve: sleeve(), book: {NVDA: {qty: 2, avgCost: 100}}, positions: [], openOrders: []});
  assert.equal(r.known, false);
  assert.equal(r.cashUsd, null);
  assert.ok(r.reasons.includes('book holds NVDA but no position'), r.reasons.join());
  const dustBook = {NVDA: {qty: 1e-7, avgCost: 100}};
  const dust = computeSleeve({sleeve: sleeve(), book: dustBook, positions: [], openOrders: []});
  assert.equal(dust.known, true);
});

test('cash and equity are rounded to cents', () => {
  const r = computeSleeve({
    sleeve: sleeve({realizedPnlUsd: 0.1}),
    book: {AAPL: {qty: 0.3, avgCost: 0.1}, MSFT: {qty: 0.1234567, avgCost: 413.37}},
    positions: [pos('AAPL', '0.3', '0.07'), pos('MSFT', '0.1234567', '51.2')],
    openOrders: [{symbol: 'XOM', side: 'buy', qty: '0.7', limit_price: '0.1'}],
  });
  assert.equal(r.known, true);
  const rawCash = 1000 + 0.1 - ((0.3 * 0.1) + (0.1234567 * 413.37)) - (0.7 * 0.1);
  assert.notEqual(rawCash, Math.round(rawCash * 100) / 100, 'fixture must produce float noise');
  assert.equal(r.cashUsd, Math.round(rawCash * 100) / 100);
  assert.equal(r.cashUsd, 948.97);
  assert.equal(r.equityUsd, 1000.31);
});
