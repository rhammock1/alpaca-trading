/*
 * The day agent's trades, from its ledger alone (FIFO): what a trade is, its P&L, hold and reason, and what is no trade. Pure.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {statsOf, tradesOf} = require('../src/day-trades');

const MON = '2026-11-23';
const TUE = '2026-11-24';
let serial = 0;

/**
 * @description A fill as the ledger has it.
 * @param {string} side buy or sell.
 * @param {string} symbol Symbol.
 * @param {string} qty Quantity.
 * @param {string} price Price.
 * @param {string} day Day.
 * @param {string} time HH:MM, New York.
 * @param {Object} [o] Fields to replace.
 * @returns {Object} line
 */
function fill(side, symbol, qty, price, day, time, o = {}) {
  serial += 1;
  const at = new Date(`${day}T${time}:00-05:00`).toISOString();
  const base = {v: 1, type: 'fill', fillId: `f${serial}`, orderId: `o${serial}`, clientOrderId: `day-x-entry-${serial}`, agent: 'day'};
  return {...base, symbol, side, qty, price, time: at, planEntryId: null, kind: null, ...o};
}
const buy = (...a) => fill('buy', ...a);
const sell = (...a) => fill('sell', ...a);
const because = exitReason => ({exitReason});
const adjust = (side, symbol, qty, price, day, time) => {
  const {symbol: s, side: d, qty: q, price: p, time: at} = fill(side, symbol, qty, price, day, time);
  return {v: 1, type: 'adjustment', id: `a${serial}`, agent: 'day', symbol: s, side: d, qty: q, price: p, time: at, reason: 'r'};
};
const cents = x => Math.round(x * 100) / 100;

test('a trade is a holding from its first share to its last: partial fills and several sells are one', () => {
  const lines = [
    buy('NVDA', '0.3', '100', MON, '10:00'), buy('NVDA', '0.2', '101', MON, '10:01'),
    sell('NVDA', '0.1', '104', MON, '11:00', because('target')), sell('NVDA', '0.4', '99', MON, '15:30', because('deadline')),
  ];
  const {trades, adjustments, excess} = tradesOf(lines);
  assert.equal(trades.length, 1);
  const [t] = trades;
  assert.deepEqual([t.symbol, t.isClosed, t.qty, cents(t.pnlUsd)], ['NVDA', true, '0.5', cents(0.4 - 0.2 - 0.4)]);
  assert.deepEqual([t.firstBuyAt, t.lastSaleAt], [lines[0].time, lines[3].time]);
  assert.deepEqual(t.sales.map(s => [s.exitReason, s.qty]), [['target', '0.1'], ['deadline', '0.2'], ['deadline', '0.2']]);
  // 0.1 for 60 minutes, 0.2 for 330, 0.2 for 329
  assert.ok(Math.abs(t.heldMs - ((((0.1 * 60) + (0.2 * 330) + (0.2 * 329)) / 0.5) * 60e3)) < 1000, `${t.heldMs}`);
  assert.ok(Math.abs(t.costUsd - 50.2) < 1e-9);
  assert.deepEqual([adjustments, excess], [[], []]);
});

test('sold out and bought again is a second trade; what is partly sold is open; other symbols are their own', () => {
  const lines = [
    buy('NVDA', '1', '100', MON, '10:00'), sell('NVDA', '1', '101', MON, '11:00'),
    buy('NVDA', '1', '100', MON, '13:00'), sell('NVDA', '0.4', '98', MON, '14:00'),
    buy('XOM', '2', '50', MON, '10:00'), sell('XOM', '2', '50', MON, '10:30'),
    buy('JPM', '1', '10', MON, '10:00'),
  ];
  const {trades} = tradesOf(lines.reverse());
  const brief = trades.map(t => [t.symbol, t.isClosed, t.qty, cents(t.pnlUsd)]);
  assert.deepEqual(brief, [['XOM', true, '2', 0], ['NVDA', true, '1', 1], ['NVDA', false, '0.4', -0.8]]);
});

test('less than a millionth of a share left over is nothing: the next purchase begins a new trade', () => {
  const lines = [
    buy('NVDA', '1.000000001', '100', MON, '10:00'), sell('NVDA', '1', '101', MON, '11:00'),
    buy('NVDA', '1', '100', TUE, '10:00'), sell('NVDA', '1', '99', TUE, '11:00'),
  ];
  const {trades} = tradesOf(lines);
  const brief = trades.map(t => [t.isClosed, cents(t.pnlUsd), t.firstBuyAt]);
  assert.deepEqual(brief, [[true, 1, lines[0].time], [true, -1, lines[2].time]]);
  assert.ok(trades[1].heldMs < 61 * 60e3, 'the leftover of Monday does not make it a day longer');
  const dust = [...lines.slice(0, 2), sell('NVDA', '0.000000001', '101', TUE, '10:00')];
  assert.equal(tradesOf(dust).trades.length, 1, 'a sale of nothing but the leftover is no trade');
});

test('adjustments are no trades and no P&L of any: they are listed apart', () => {
  const lines = [
    buy('NVDA', '1', '100', MON, '10:00'), adjust('sell', 'NVDA', '0.4', '0', MON, '11:00'), sell('NVDA', '0.6', '110', MON, '12:00'),
    adjust('buy', 'XOM', '1', '50', MON, '10:00'), sell('XOM', '1', '60', MON, '11:00'),
    buy('JPM', '1', '10', MON, '10:00'), adjust('sell', 'JPM', '1', '9', MON, '10:30'),
  ];
  const {trades, adjustments} = tradesOf(lines);
  assert.deepEqual(trades.map(t => [t.symbol, t.qty, cents(t.pnlUsd), t.isClosed, t.isAdjusted]), [['NVDA', '0.6', 6, true, true]]);
  assert.deepEqual(adjustments.map(a => [a.symbol, a.qty, cents(a.pnlUsd)]), [['JPM', '1', -1], ['NVDA', '0.4', -40], ['XOM', '1', 10]]);
});

test('more sold than bought is counted as far as it was bought, and said', () => {
  const lines = [buy('NVDA', '1', '100', MON, '10:00'), sell('NVDA', '1.5', '101', MON, '11:00')];
  const {trades, excess} = tradesOf(lines);
  assert.deepEqual([trades.length, trades[0].qty, excess.map(e => [e.symbol, e.qty])], [1, '1', [['NVDA', '0.5']]]);
  assert.deepEqual(tradesOf([]), {trades: [], adjustments: [], excess: []});
});

test('figures of a day: sold out that day for the win rate, sold that day for the P&L, by reason', () => {
  const lines = [
    buy('NVDA', '1', '100', MON, '10:00'), sell('NVDA', '0.5', '110', MON, '15:30', because('target')),
    sell('NVDA', '0.5', '90', TUE, '15:30', because('deadline')),
    buy('XOM', '1', '100', TUE, '10:00'), sell('XOM', '1', '97', TUE, '10:30', because('stop')),
    buy('JPM', '1', '100', TUE, '10:00'), sell('JPM', '1', '102', TUE, '12:30', because('target')),
    buy('COST', '1', '100', TUE, '10:00'), sell('COST', '1', '104', TUE, '13:30'),
    buy('AAPL', '1', '100', TUE, '10:00'), sell('AAPL', '0.5', '101', TUE, '13:30', because('plan_exit')),
  ];
  const {trades} = tradesOf(lines);
  const tue = statsOf(trades, day => day === TUE);
  assert.deepEqual([tue.finished.length, tue.wins, tue.losses, tue.even], [4, 2, 1, 1]);
  assert.equal(tue.winRate, 0.5);
  assert.equal(cents(tue.realizedUsd), cents(-5 - 3 + 2 + 4 + 0.5));
  assert.deepEqual([tue.best.symbol, tue.worst.symbol], ['COST', 'XOM']);
  assert.deepEqual(tue.byReason.map(r => [r.reason, r.trades, cents(r.pnlUsd)]), [
    ['deadline', 1, -5], ['stop', 1, -3], ['plan_exit', 1, 0.5], ['target', 1, 2], ['not recorded', 1, 4]]);
  // NVDA 14.75 h on average (5.5 and 29.5, half each, 24 h later 17.5), XOM 0.5, JPM 2.5, COST 3.5
  const hours = (((5.5 + 29.5) / 2) + 0.5 + 2.5 + 3.5) / 4;
  assert.ok(Math.abs(tue.avgHeldMs - (hours * 3600e3)) < 1000, `${tue.avgHeldMs}`);
  const none = statsOf(trades, () => false);
  const {finished, winRate, avgHeldMs, best, worst, realizedUsd, byReason} = none;
  const empty = [finished, winRate, avgHeldMs, best, worst, realizedUsd, byReason];
  assert.deepEqual(empty, [[], null, null, null, null, 0, []]);
  const month = statsOf(trades, day => day.startsWith('2026-11'));
  assert.equal(cents(month.realizedUsd), cents(tue.realizedUsd + 5));
});

test('a gain of less than half a cent is neither won nor lost', () => {
  const lines = [buy('NVDA', '0.001', '100', MON, '10:00'), sell('NVDA', '0.001', '101', MON, '11:00')];
  const {wins, losses, even, winRate} = statsOf(tradesOf(lines).trades, () => true);
  assert.deepEqual([wins, losses, even, winRate], [0, 0, 1, 0]);
});
