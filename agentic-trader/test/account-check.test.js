const test = require('node:test');
const assert = require('node:assert/strict');
const {checkAccount} = require('../src/account-check');

/**
 * @description An Alpaca position.
 * @param {string} symbol Symbol.
 * @param {string} qty Quantity.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} position
 */
const pos = (symbol, qty, over = {}) => ({symbol, qty, side: 'long', qty_available: qty, ...over});

/**
 * @description Checks one symbol (SPY).
 * @param {Object} p {alpaca, swing, day, unattributed}: quantities, each optional.
 * @returns {Object} the SPY row
 */
function spy({alpaca, swing, day, unattributed}) {
  const book = q => (q === undefined ? {} : {SPY: {qty: q, avgCost: 1}});
  const res = checkAccount({
    alpacaPositions: alpaca === undefined ? [] : [pos('SPY', alpaca)],
    books: {swing: book(swing), day: book(day)},
    unattributed: unattributed === undefined ? {} : {SPY: unattributed},
  });
  const row = res.symbols.find(s => s.symbol === 'SPY');
  assert.equal(res.ok, row.status === 'ok');
  return row;
}

test('both agents hold the symbol and it balances', () => {
  assert.deepEqual(spy({alpaca: '8', swing: '5', day: '3'}), {symbol: 'SPY', swing: '5', day: '3', unattributed: '0', alpaca: '8', status: 'ok'});
});

test('a manual buy is extra, a manual sell is short', () => {
  assert.equal(spy({alpaca: '10', swing: '5', day: '3', unattributed: '2'}).status, 'extra');
  assert.equal(spy({alpaca: '10', unattributed: '10'}).status, 'extra');
  assert.equal(spy({alpaca: '6', swing: '5', day: '3', unattributed: '-2'}).status, 'short');
  assert.equal(spy({swing: '5'}).status, 'short');
  assert.equal(spy({alpaca: '0', day: '0.00001'}).status, 'short');
});

test('short is exactly Alpaca below the books by more than 1e-6', () => {
  const at = alpaca => spy({alpaca, swing: '5', day: '3'}).status;
  assert.equal(at('8'), 'ok');
  assert.equal(at('7.999999'), 'ok');
  assert.equal(at('7.999998999'), 'short');
  assert.equal(at('8.000001'), 'ok');
  assert.equal(at('8.000001001'), 'extra');
  // No float comparison: 0.1 + 0.2 is 0.3.
  assert.equal(spy({alpaca: '0.3', swing: '0.1', day: '0.2'}).status, 'ok');
});

test('a negative unattributed quantity with enough shares is extra, never short', () => {
  assert.equal(spy({alpaca: '8', swing: '5', day: '3', unattributed: '-1'}).status, 'extra');
  assert.equal(spy({alpaca: '9', swing: '5', day: '3', unattributed: '-1'}).status, 'extra');
  assert.equal(spy({unattributed: '-1'}).status, 'extra');
});

test('unattributed is informational otherwise: unknown never changes the status', () => {
  assert.deepEqual(spy({alpaca: '8', swing: '5', day: '3', unattributed: null}).unattributed, null);
  for(const unattributed of [null, '0', '4']) {
    assert.equal(spy({alpaca: '8', swing: '5', day: '3', unattributed}).status, 'ok');
    assert.equal(spy({alpaca: '7', swing: '5', day: '3', unattributed}).status, 'short');
    assert.equal(spy({alpaca: '9', swing: '5', day: '3', unattributed}).status, 'extra');
  }
  const books = {swing: {SPY: {qty: '1'}}, day: {}};
  const res = checkAccount({alpacaPositions: [pos('SPY', '1')], books, unattributed: null});
  assert.equal(res.ok, true);
  assert.equal(res.symbols[0].unattributed, null);
});

test('an Alpaca short position is short', () => {
  const books = {swing: {SPY: {qty: '5'}}, day: {}};
  const status = p => checkAccount({alpacaPositions: [p], books, unattributed: {}}).symbols[0];
  assert.equal(status(pos('SPY', '-5', {side: 'short'})).status, 'short');
  assert.equal(status(pos('SPY', '-5')).status, 'short');
  const sideOnly = status(pos('SPY', '5', {side: 'short'}));
  assert.equal(sideOnly.status, 'short');
  assert.equal(sideOnly.alpaca, '-5');
  assert.equal(spy({alpaca: '-5'}).status, 'short');
});

test('symbols on any side are covered, sorted, and one bad symbol fails the whole check', () => {
  const res = checkAccount({
    alpacaPositions: [pos('SPY', '5'), pos('AAPL', '1')],
    books: {swing: {SPY: {qty: '5'}, MSFT: {qty: '1'}}, day: {QQQ: {qty: '2'}}},
    unattributed: {AAPL: '1', NVDA: '0', TSLA: null},
  });
  assert.deepEqual(res.symbols.map(s => [s.symbol, s.status]), [
    ['AAPL', 'extra'], ['MSFT', 'short'], ['NVDA', 'ok'], ['QQQ', 'short'], ['SPY', 'ok'], ['TSLA', 'ok'],
  ]);
  assert.equal(res.ok, false);
  const empty = checkAccount({alpacaPositions: [], books: {swing: {}, day: {}}, unattributed: {}});
  assert.deepEqual(empty, {ok: true, symbols: []});
});

test('a cost-basis book (numbers) and bare quantities are accepted', () => {
  const res = checkAccount({
    alpacaPositions: [pos('SPY', '0.3')],
    books: {swing: {SPY: {qty: 0.1 + 0.2, avgCost: 600}}, day: {QQQ: '0'}},
    unattributed: {},
  });
  assert.equal(res.ok, true);
});

test('malformed input throws: an unknown side is never zero', () => {
  const good = {alpacaPositions: [pos('SPY', '5')], books: {swing: {}, day: {}}, unattributed: {}};
  for(const qty of ['', 'x', '1e3', null, undefined, NaN, Infinity, 5, '1.0000000001', {}]) {
    assert.throws(() => checkAccount({...good, alpacaPositions: [pos('SPY', qty)]}), /quantity/, `alpaca ${qty}`);
  }
  for(const qty of ['', 'x', '1e3', null, undefined, NaN, Infinity, '-1', -1, {}, '1.0000000001']) {
    for(const id of ['swing', 'day']) {
      assert.throws(() => checkAccount({...good, books: {...good.books, [id]: {SPY: {qty}}}}), /quantity/, `${id} ${qty}`);
    }
  }
  for(const qty of ['', 'x', '1e3', NaN, {}]) {
    assert.throws(() => checkAccount({...good, unattributed: {SPY: qty}}), /quantity/);
  }
  for(const alpacaPositions of [undefined, null, {}, 'x', [null], [{qty: '5'}], [pos('SPY', '1'), pos('SPY', '1')]]) {
    assert.throws(() => checkAccount({...good, alpacaPositions}));
  }
  for(const books of [undefined, {}, {swing: {}}, {day: {}}, {swing: null, day: {}}, {swing: [], day: {}}]) {
    assert.throws(() => checkAccount({...good, books}), /book/);
  }
  assert.throws(() => checkAccount({...good, unattributed: 'x'}), /unattributed/);
});
