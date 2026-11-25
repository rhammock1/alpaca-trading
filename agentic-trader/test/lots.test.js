const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {appendFill, appendLines, fingerprint, loadLedger, matchLots, readLedger, summarize} = require('../src/lots');
const {formatQty, parseQty, parseSignedQty, parseTime} = require('../src/lots');

/**
 * @description A fresh temp directory.
 * @returns {string} path
 */
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agt-lots-'));

/**
 * @description Journal stub capturing events.
 * @returns {Object} journal
 */
const makeJournal = () => ({
  events: [],
  write(event, data) {
    this.events.push({event, ...data});
  },
});

let serial = 0;
/**
 * @description A ledger fill line.
 * @param {string} side 'buy' or 'sell'.
 * @param {string} qty Quantity.
 * @param {string} price Price.
 * @param {string} time Time, as HH:MM on 2026-11-23, or a full timestamp.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} line
 */
function fill(side, qty, price, time, over = {}) {
  serial += 1;
  return {
    v: 1,
    type: 'fill',
    fillId: `f${String(serial).padStart(4, '0')}`,
    orderId: `o${serial}`,
    clientOrderId: `swg-c1-entry-${serial}`,
    agent: 'swing',
    symbol: 'SPY',
    side,
    qty,
    price,
    time: time.length === 5 ? `2026-11-23T${time}:00Z` : time,
    planEntryId: null,
    kind: 'entry',
    ...over,
  };
}

/**
 * @description A ledger adjustment line.
 * @param {Object} [over] Fields to replace.
 * @returns {Object} line
 */
const adjustment = (over = {}) => ({
  v: 1,
  type: 'adjustment',
  id: 'adj-1',
  agent: 'swing',
  symbol: 'SPY',
  side: 'sell',
  qty: '1',
  price: '90',
  time: '2026-11-23T20:00:00Z',
  reason: 'owner sold by hand',
  ...over,
});

// ---------------------------------------------------------------- quantities

test('parseQty: plain decimals become exact 1e-9 units', () => {
  const ok = [['0', 0n], ['5', 5000000000n], ['0.1', 100000000n], ['0.000000001', 1n], ['5.000000000', 5000000000n],
    ['123456789.987654321', 123456789987654321n], ['007.5', 7500000000n]];
  for(const [text, units] of ok) {
    assert.equal(parseQty(text), units, text);
  }
});

test('parseQty: rejects everything that is not a plain, unsigned decimal with up to 9 places', () => {
  const bad = ['', ' ', '1.', '.5', '1.0000000000', '0.0000000001', '1e3', '1E-7', '-1', '+1', '1,000', ' 1', '1 ', '1\n',
    '0x10', 'NaN', 'Infinity', 'abc', '1.2.3', '1_0', '١', '9'.repeat(40), 1, 1n, 0.5, null, undefined, {}, [], ['1'], true];
  for(const v of bad) {
    assert.throws(() => parseQty(v), /quantity/, String(v));
  }
});

test('parseSignedQty allows one leading minus and nothing else', () => {
  assert.equal(parseSignedQty('-1.5'), -1500000000n);
  assert.equal(parseSignedQty('1.5'), 1500000000n);
  for(const v of ['--1', '+1', '- 1', '-', '-1e2', -1]) {
    assert.throws(() => parseSignedQty(v), /quantity/);
  }
});

test('formatQty: plain decimal, no exponent, no trailing zeros, and round trips', () => {
  assert.equal(formatQty(1n), '0.000000001');
  assert.equal(formatQty(0n), '0');
  assert.equal(formatQty(-1500000000n), '-1.5');
  assert.equal(formatQty(10000000000n), '10');
  for(const s of ['0.1', '3', '0.333333333', '1234567.000000001']) {
    assert.equal(formatQty(parseQty(s)), s);
  }
});

test('nine-decimal sums are exact', () => {
  const lines = [];
  for(let i = 0; i < 10; i += 1) {
    lines.push(fill('buy', '0.1', '100', '14:30'));
  }
  for(const q of ['0.000000001', '0.333333333', '0.333333333', '0.333333333']) {
    lines.push(fill('buy', q, '100', '14:31'));
  }
  assert.equal(formatQty(summarize(lines).units.get('SPY')), '2');
  // 0.1 + 0.2 - 0.3 is exactly nothing: no float dust stays behind.
  const flat = summarize([fill('buy', '0.1', '10', '14:30'), fill('buy', '0.2', '10', '14:31'), fill('sell', '0.3', '10', '14:32')]);
  assert.equal(flat.units.has('SPY'), false);
  assert.deepEqual(flat.open, []);
});

test('parseTime orders by instant, whatever the format', () => {
  const asc = ['2026-11-23T14:30:00Z', '2026-11-23T14:30:00.000000001Z', '2026-11-23T14:30:00.5Z', '2026-11-23T09:30:01-05:00'];
  const ns = asc.map(parseTime);
  for(let i = 1; i < ns.length; i += 1) {
    assert.ok(ns[i] > ns[i - 1], asc[i]);
  }
  for(const v of ['', '2026-11-23', 'yesterday', '2026-13-40T00:00:00Z', '2026-11-23T14:30:00', null, 5, {}]) {
    assert.throws(() => parseTime(v), /time/);
  }
});

// ---------------------------------------------------------------- matching

test('matchLots: FIFO across partial fills, with P&L and holding time', () => {
  const a = fill('buy', '2', '100', '14:30');
  const b = fill('buy', '3', '110', '15:00');
  const c = fill('sell', '4', '120', '16:00', {kind: 'target'});
  const {open, closed, excess} = matchLots([a, b, c]);
  assert.deepEqual(excess, []);
  assert.deepEqual(closed.map(l => [l.buyFillId, l.sellFillId, l.qty, l.pnlUsd, l.heldMs, l.kind]), [
    [a.fillId, c.fillId, '2', 40, 90 * 60e3, 'target'],
    [b.fillId, c.fillId, '2', 20, 60 * 60e3, 'target'],
  ]);
  assert.deepEqual(open.map(l => [l.symbol, l.fillId, l.qty, l.price]), [['SPY', b.fillId, '1', '110']]);
});

test('matchLots: symbols are matched separately', () => {
  const {open, closed} = matchLots([
    fill('buy', '1', '100', '14:30'), fill('buy', '1', '500', '14:31', {symbol: 'QQQ'}), fill('sell', '1', '501', '14:32', {symbol: 'QQQ'}),
  ]);
  assert.deepEqual(open.map(l => l.symbol), ['SPY']);
  assert.deepEqual(closed.map(l => [l.symbol, l.pnlUsd]), [['QQQ', 1]]);
});

test('matchLots: arrival order never changes the result, even with shared timestamps', () => {
  const lines = [
    fill('buy', '1', '100', '14:30'), fill('buy', '1', '101', '14:30'), fill('sell', '1.5', '105', '14:31'),
    fill('buy', '2', '99', '14:31'), fill('sell', '1', '98', '14:31'), fill('sell', '0.25', '97', '15:00'),
  ];
  const want = matchLots(lines);
  const rotate = n => [...lines.slice(n), ...lines.slice(0, n)];
  for(let i = 0; i < lines.length; i += 1) {
    assert.deepEqual(matchLots(rotate(i)), want);
    assert.deepEqual(matchLots(rotate(i).reverse()), want);
  }
  // Nothing about the input is changed.
  assert.equal(lines[2].qty, '1.5');
});

test('matchLots: a duplicate id counts once', () => {
  const a = fill('buy', '1', '100', '14:30');
  const adj = adjustment({side: 'buy', qty: '2'});
  const {open} = matchLots([a, {...a}, adj, {...adj}]);
  assert.deepEqual(open.map(l => l.qty), ['1', '2']);
});

test('matchLots: an oversell is reported and never makes a quantity negative', () => {
  const s = fill('sell', '3', '120', '15:00');
  const {open, closed, excess} = matchLots([fill('buy', '2', '100', '14:30'), s, fill('buy', '1', '100', '16:00')]);
  assert.deepEqual(excess, [{symbol: 'SPY', fillId: s.fillId, qty: '1'}]);
  assert.deepEqual(closed.map(l => l.qty), ['2']);
  assert.deepEqual(open.map(l => l.qty), ['1']);
  assert.deepEqual(matchLots([fill('sell', '1', '1', '14:00')]).open, []);
});

test('matchLots: adjustments are treated like fills', () => {
  const buy = fill('buy', '3', '100', '14:30');
  const {open, closed} = matchLots([buy, adjustment()]);
  assert.deepEqual(open.map(l => l.qty), ['2']);
  assert.deepEqual(closed.map(l => [l.sellFillId, l.qty, l.pnlUsd]), [['adj-1', '1', -10]]);
});

test('summarize: average cost is ledger.js moving average, not FIFO', () => {
  const s = summarize([fill('buy', '2', '100', '14:30'), fill('buy', '2', '110', '15:00'), fill('sell', '1', '120', '16:00')]);
  assert.equal(s.avgCost.get('SPY'), 105);
  assert.equal(s.realizedPnlUsd, 15);
  assert.equal(s.closed[0].pnlUsd, 20);
  // Dust below the book's 1e-6 cut-off is still owned exactly, at its last known cost.
  const dust = summarize([fill('buy', '1.0000005', '100', '14:30'), fill('sell', '1', '120', '16:00')]);
  assert.equal(formatQty(dust.units.get('SPY')), '0.0000005');
  assert.equal(dust.avgCost.get('SPY'), 100);
});

// ---------------------------------------------------------------- file

test('appendFill and readLedger round trip, in the documented shape', () => {
  const dir = path.join(tmp(), 'new');
  const f = fill('buy', '0.123456789', '100.25', '14:30');
  appendFill(dir, f);
  appendFill(dir, fill('sell', '0.1', '101', '15:00'));
  assert.deepEqual(readLedger(dir)[0], f);
  const lines = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '');
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ['v', 'type', 'fillId', 'orderId', 'clientOrderId', 'agent', 'symbol',
    'side', 'qty', 'price', 'time', 'planEntryId', 'kind']);
  assert.deepEqual(readLedger(tmp()), []);
});

test('appendFill fsyncs before it returns', (t) => {
  const dir = tmp();
  const calls = [];
  const real = {write: fs.writeFileSync, sync: fs.fsyncSync, close: fs.closeSync};
  t.mock.method(fs, 'writeFileSync', (...a) => {
    calls.push('write');
    return real.write(...a);
  });
  t.mock.method(fs, 'fsyncSync', (fd) => {
    calls.push('fsync');
    return real.sync(fd);
  });
  appendFill(dir, fill('buy', '1', '100', '14:30'));
  assert.ok(calls.indexOf('fsync') > calls.indexOf('write') && calls.includes('write'), calls.join());
});

test('a duplicate id in the file is read once', () => {
  const dir = tmp();
  const f = fill('buy', '1', '100', '14:30');
  const adj = adjustment();
  for(const line of [f, f, adj, adj]) {
    appendFill(dir, line);
  }
  assert.deepEqual(readLedger(dir).map(l => l.fillId || l.id), [f.fillId, 'adj-1']);
});

test('a fill and an adjustment with the same id are two entries', () => {
  const f = fill('buy', '3', '100', '14:30', {fillId: 'x'});
  const dir = tmp();
  appendFill(dir, f);
  appendFill(dir, adjustment({id: 'x'}));
  assert.equal(readLedger(dir).length, 2);
});

test('a truncated last line is ignored and journaled, and reading never writes', () => {
  const dir = tmp();
  const file = path.join(dir, 'ledger.jsonl');
  const f = fill('buy', '1', '100', '14:30');
  appendFill(dir, f);
  const next = JSON.stringify(fill('buy', '2', '100', '14:31'));
  for(const torn of ['{', '{}', next.slice(0, 40), next.slice(0, -1), next.replace('"qty":"2"', '"qty":"x"')]) {
    fs.appendFileSync(file, torn);
    const before = fs.readFileSync(file, 'utf8');
    const journal = makeJournal();
    assert.deepEqual(readLedger(dir, {journal}), [f]);
    assert.deepEqual(journal.events.map(e => e.event), ['ledger_truncated_line']);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    fs.writeFileSync(file, `${JSON.stringify(f)}\n`);
  }
});

test('a whole valid last line that lacks its newline counts, and the next append ends it', () => {
  const dir = tmp();
  const file = path.join(dir, 'ledger.jsonl');
  const [a, b, c] = ['14:30', '14:31', '14:32'].map(at => fill('buy', '1', '100', at));
  fs.writeFileSync(file, `${JSON.stringify(a)}\n${JSON.stringify(b)}`);
  const journal = makeJournal();
  assert.deepEqual(readLedger(dir, {journal}), [a, b]);
  assert.equal(loadLedger(dir).rows.length, 2);
  assert.deepEqual(journal.events, []);
  const before = fingerprint(loadLedger(dir).rows);
  appendFill(dir, c, {journal});
  assert.deepEqual(journal.events, [{event: 'ledger_line_repaired', droppedBytes: 0}]);
  assert.equal(fs.readFileSync(file, 'utf8'), [a, b, c].map(l => `${JSON.stringify(l)}\n`).join(''));
  assert.deepEqual(fingerprint(loadLedger(dir).rows, 2), before);
});

test('appendFill repairs a truncated last line first', () => {
  const dir = tmp();
  const file = path.join(dir, 'ledger.jsonl');
  const [a, b] = [fill('buy', '1', '100', '14:30'), fill('buy', '2', '100', '14:31')];
  appendFill(dir, a);
  fs.appendFileSync(file, '{"v":1,"type":"fi');
  const journal = makeJournal();
  appendFill(dir, b, {journal});
  assert.deepEqual(journal.events.map(e => [e.event, e.droppedBytes]), [['ledger_line_repaired', 17]]);
  assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify(a)}\n${JSON.stringify(b)}\n`);
  fs.writeFileSync(file, 'torn first line');
  appendFill(dir, a);
  assert.deepEqual(readLedger(dir), [a]);
});

test('any other malformed line throws', () => {
  const good = JSON.stringify(fill('buy', '1', '100', '14:30'));
  const base = fill('buy', '1', '100', '14:31');
  const variants = [
    {v: 2}, {v: undefined}, {type: undefined}, {type: 'trade'}, {fillId: ''}, {fillId: 7}, {orderId: null}, {agent: 'night'},
    {agent: undefined}, {symbol: ''}, {symbol: '__proto__'}, {symbol: 'spy'}, {side: 'short'}, {qty: 1}, {qty: '0'}, {qty: '-1'},
    {qty: '1e2'}, {price: '0'}, {price: '-1'}, {price: 100}, {price: 'x'}, {time: 'x'}, {time: undefined}, {kind: 5},
    {planEntryId: 5}, {clientOrderId: 5},
  ].map(over => JSON.stringify({...base, ...over}));
  const adj = [{id: ''}, {reason: 5}, {reason: ''}, {side: 'x'}, {qty: '0'}, {price: '-1'}].map(o => JSON.stringify(adjustment(o)));
  for(const bad of ['', '{', 'null', '[]', '5', '"x"', ...variants, ...adj]) {
    for(const text of [`${bad}\n${good}\n`, `${good}\n${bad}\n`]) {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, 'ledger.jsonl'), text);
      assert.throws(() => readLedger(dir), /ledger.jsonl line [12]/, bad);
    }
  }
});

test('an adjustment may say which orders it is not for', () => {
  const dir = tmp();
  appendFill(dir, adjustment({notFor: ['o1', 'o2']}));
  assert.deepEqual(readLedger(dir)[0].notFor, ['o1', 'o2']);
  for(const notFor of [[], 'o1', [''], [5], null]) {
    assert.throws(() => appendFill(dir, adjustment({id: 'x', notFor})), /notFor/);
  }
});

test('appending refuses a malformed line and writes nothing', () => {
  const dir = tmp();
  const bad = {...fill('buy', '1', '100', '14:30'), qty: 1};
  assert.throws(() => appendFill(dir, bad), /quantity/);
  assert.throws(() => appendLines(dir, [fill('buy', '1', '100', '14:30'), bad]), /quantity/);
  assert.equal(fs.existsSync(path.join(dir, 'ledger.jsonl')), false);
  appendLines(dir, []);
  assert.equal(fs.existsSync(path.join(dir, 'ledger.jsonl')), false);
});

test('fingerprint: a longer file keeps the print of its start, and any other change breaks it', () => {
  const dir = tmp();
  assert.deepEqual([loadLedger(dir).exists, loadLedger(dir).rows], [false, []]);
  const lines = [fill('buy', '1', '100', '14:30'), fill('buy', '2', '100', '14:31'), fill('sell', '1', '100', '14:32')];
  appendLines(dir, lines.slice(0, 2));
  const {rows, exists} = loadLedger(dir);
  assert.equal(exists, true);
  const print = fingerprint(rows);
  assert.equal(print.lines, 2);
  appendFill(dir, lines[2]);
  const longer = loadLedger(dir).rows;
  assert.deepEqual(fingerprint(longer, 2), print);
  assert.notDeepEqual(fingerprint(longer), print);
  assert.notDeepEqual(fingerprint([rows[0], longer[2]]), print);
  assert.notDeepEqual(fingerprint([rows[1], rows[0]]), print);
  assert.notDeepEqual(fingerprint(rows.slice(0, 1)), print);
  // A torn last line is not a row.
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(lines[0]).slice(0, -1));
  assert.deepEqual(fingerprint(loadLedger(dir).rows), fingerprint(longer));
});

test('an adjustment may name the order it settles', () => {
  const dir = tmp();
  appendFill(dir, adjustment());
  appendFill(dir, adjustment({id: 'adj-2', orderId: 'o9'}));
  const [plain, named] = readLedger(dir);
  assert.equal('orderId' in plain, false);
  assert.equal(named.orderId, 'o9');
  for(const orderId of ['', 5, {}, null]) {
    assert.throws(() => appendFill(dir, adjustment({id: 'adj-3', orderId})), /orderId/);
  }
});

test('a sell line may say why it was sold; one that says something else, or nothing, loads all the same', () => {
  const dir = tmp();
  const reasons = ['overdue', 'deadline', 'stop', 'target', 'plan_exit', 'horizon_shortened'];
  const sells = reasons.map((exitReason, i) => fill('sell', '0.1', '101', `15:0${i}`, {exitReason}));
  appendFill(dir, fill('buy', '1', '100', '14:30'));
  sells.forEach(f => appendFill(dir, f));
  assert.deepEqual(readLedger(dir).slice(1), sells);
  assert.deepEqual(matchLots(readLedger(dir)).closed.map(c => c.exitReason), reasons);
  const odd = [fill('sell', '0.1', '1', '16:00', {exitReason: 'luck'}), fill('sell', '0.1', '1', '16:01', {exitReason: 5}),
    fill('sell', '0.1', '1', '16:02', {exitReason: null}), fill('buy', '0.1', '1', '16:03', {exitReason: 'stop'})];
  odd.forEach(f => appendFill(dir, f));
  const bare = (f) => {
    const copy = {...f};
    delete copy.exitReason;
    return copy;
  };
  assert.deepEqual(readLedger(dir).slice(7), odd.map(bare));
  assert.ok(matchLots(readLedger(dir)).closed.slice(6).every(c => !('exitReason' in c)));
});
