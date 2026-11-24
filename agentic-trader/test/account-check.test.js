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
  assert.deepEqual(spy({alpaca: '8', swing: '5', day: '3'}), {symbol: 'SPY', swing: '5', day: '3', lagging: '0', unattributed: '0', alpaca: '8', status: 'ok'});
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

test('a negative unattributed quantity never changes the status', () => {
  assert.equal(spy({alpaca: '8', swing: '5', day: '3', unattributed: '-1'}).status, 'ok');
  assert.equal(spy({alpaca: '9', swing: '5', day: '3', unattributed: '-1'}).status, 'extra');
  assert.equal(spy({alpaca: '7', swing: '5', day: '3', unattributed: '-1'}).status, 'short');
  assert.equal(spy({unattributed: '-1'}).status, 'ok');
});

test('unattributed is informational: unknown never changes the status', () => {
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
  assert.deepEqual(empty, {ok: true, unreadable: false, symbols: []});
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
  for(const qty of ['', 'x', '1e3', null, undefined, NaN, Infinity, '-1', -1, {}, '1.0000000001']) {
    for(const id of ['swing', 'day']) {
      assert.throws(() => checkAccount({...good, books: {...good.books, [id]: {SPY: {qty}}}}), /quantity/, `${id} ${qty}`);
    }
  }
  for(const qty of ['', 'x', '1e3', NaN, {}]) {
    assert.throws(() => checkAccount({...good, unattributed: {SPY: qty}}), /quantity/);
  }
  for(const alpacaPositions of [undefined, null, {}, 'x']) {
    assert.throws(() => checkAccount({...good, alpacaPositions}));
  }
  for(const books of [undefined, {}, {swing: {}}, {day: {}}, {swing: null, day: {}}, {swing: [], day: {}}]) {
    assert.throws(() => checkAccount({...good, books}), /book/);
  }
  assert.throws(() => checkAccount({...good, unattributed: 'x'}), /unattributed/);
});

test('an unreadable quantity is an error for that symbol only', () => {
  const books = {swing: {SPY: {qty: '5'}, QQQ: {qty: '1'}}, day: {}};
  for(const qty of ['', 'x', '1e3', null, undefined, NaN, Infinity, 5, '1.0000000001', {}]) {
    const res = checkAccount({alpacaPositions: [pos('SPY', qty), pos('QQQ', '1')], books, unattributed: {}});
    const [qqq, bad] = res.symbols;
    assert.equal(res.ok, false);
    assert.equal(res.unreadable, false);
    assert.equal(qqq.status, 'ok');
    assert.deepEqual([bad.symbol, bad.status, bad.alpaca, bad.swing], ['SPY', 'error', null, '5']);
    assert.match(bad.error, /quantity/);
    assert.equal('error' in qqq, false);
  }
  const twice = checkAccount({alpacaPositions: [pos('SPY', '5'), pos('SPY', '5'), pos('QQQ', '1')], books, unattributed: {}});
  assert.deepEqual(twice.symbols.map(r => r.status), ['ok', 'error']);
  assert.match(twice.symbols[1].error, /twice/);
});

test('a position whose symbol cannot be read makes the whole check unreadable, without throwing', () => {
  const books = {swing: {SPY: {qty: '5'}}, day: {}};
  for(const row of [null, 5, 'x', [], {}, {qty: '5'}, pos('b@d', '1'), pos(null, '1'), pos('__proto__', '1')]) {
    const res = checkAccount({alpacaPositions: [pos('SPY', '5'), row], books, unattributed: {}});
    assert.equal(res.ok, false);
    assert.equal(res.unreadable, true);
    assert.deepEqual(res.symbols.map(r => [r.symbol, r.status]), [['SPY', 'ok']]);
  }
});

test('filled shares that have not reached a ledger count for their agent', () => {
  const run = (alpaca, lagging, books = {swing: {SPY: {qty: '3'}}, day: {SPY: {qty: '3'}}}) => {
    const res = checkAccount({alpacaPositions: [pos('SPY', alpaca)], books, lagging, unattributed: {}});
    return [res.symbols[0].status, res.symbols[0].lagging];
  };
  const lag = (buy, sell) => ({SPY: {buy, sell}});
  assert.deepEqual(run('9', {swing: {}, day: lag('3', '0')}), ['ok', '3']);
  assert.deepEqual(run('9', {swing: {}, day: {}}), ['extra', '0']);
  assert.deepEqual(run('9', undefined), ['extra', '0']);
  assert.deepEqual(run('3', {swing: lag('0', '3'), day: {}}), ['ok', '-3']);
  assert.deepEqual(run('6', {swing: lag('0', '3'), day: lag('3', '0')}), ['ok', '0']);
  assert.deepEqual(run('5', {swing: lag('0', '3'), day: lag('3', '0')}), ['short', '0']);
  assert.deepEqual(run('2', {swing: {}, day: lag('2', '0')}, {swing: {}, day: {}}), ['ok', '2']);
  // Unknown: neither agent's share count is known.
  assert.deepEqual(run('6', {swing: {SPY: null}, day: {}}), ['error', null]);
  const whole = checkAccount({alpacaPositions: [pos('SPY', '6')], books: {swing: {}, day: {}}, lagging: {swing: null, day: {}}, unattributed: {}});
  assert.deepEqual([whole.ok, whole.unreadable], [false, true]);
  for(const lagging of [{}, {swing: {}}, {swing: [], day: {}}, {swing: lag('x', '0'), day: {}}, {swing: lag('-1', '0'), day: {}}]) {
    assert.throws(() => run('6', lagging), /lagging|quantity/);
  }
});
