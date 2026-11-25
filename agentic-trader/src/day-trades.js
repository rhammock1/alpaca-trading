/*
 * The day agent's trades, from its ledger alone. Pure.
 *
 * A trade is one holding: from its first fill until the quantity is zero again (1e-6 shares or less, as in holdings.js), however
 * many fills and sells that takes. Its P&L is that of its first-in-first-out lots (lots.js), unrounded, as the ledger's prices
 * give it. Adjustments are the owner's corrections of the books: what they bought or sold is no trade and in no figure here, and
 * is listed apart.
 */

const {DUST_UNITS} = require('./holdings');
const {formatQty, matchLots, orderedLines, parseQty} = require('./lots');
const {etDate} = require('./time');

const NO_REASON = 'not recorded';

/**
 * @description Which holding each sale is of, and when each holding was over.
 * @param {Object[]} lines Ledger lines.
 * @returns {Map<string, Object>} sale's id -> its holding {symbol, firstBuyAt, closedAt (null: still held)}
 */
function holdingsBySale(lines) {
  const open = new Map(); // symbol -> {units, holding}
  const holdingOf = new Map();
  for(const line of orderedLines(lines)) {
    const {symbol, side, time} = line;
    const units = parseQty(line.qty);
    const now = open.get(symbol);
    if(side === 'buy') {
      const {units: had, holding} = now || {units: 0n, holding: {symbol, firstBuyAt: time, closedAt: null}};
      open.set(symbol, {units: had + units, holding});
    } else if(now) {
      holdingOf.set(line.type === 'adjustment' ? line.id : line.fillId, now.holding);
      const left = now.units - units;
      if(left > DUST_UNITS) {
        open.set(symbol, {...now, units: left});
      } else {
        now.holding.closedAt = time;
        open.delete(symbol);
      }
    }
  }
  return holdingOf;
}

/**
 * @description The trades of a ledger of which something was sold.
 * @param {Object[]} lines Ledger lines, in any order.
 * @returns {{trades: Object[], adjustments: Object[], excess: Object[]}} trades, by their last sale: {symbol, firstBuyAt,
 *   lastSaleAt, closedAt, isClosed, qty (sold, decimal string), costUsd, pnlUsd, heldMs (by share), sales (lots.js closed rows),
 *   isAdjusted (some of it is among the adjustments)}; adjustments: closed rows that an adjustment bought or sold; excess: what was
 *   sold without a purchase (lots.js)
 */
function tradesOf(lines) {
  const {closed, excess} = matchLots(lines);
  const holdingOf = holdingsBySale(lines);
  const adjusting = new Set(lines.filter(l => l.type === 'adjustment').map(l => l.id));
  const isAdjustment = r => adjusting.has(r.sellFillId) || adjusting.has(r.buyFillId);
  const adjustments = closed.filter(isAdjustment);
  const rowsOf = new Map();
  // A sale of what is less than a millionth of a share is of no holding.
  for(const row of closed.filter(r => holdingOf.has(r.sellFillId))) {
    const holding = holdingOf.get(row.sellFillId);
    rowsOf.set(holding, [...rowsOf.get(holding) || [], row]);
  }
  const trades = [];
  for(const [{symbol, firstBuyAt, closedAt}, rows] of rowsOf) {
    const sales = rows.filter(r => !isAdjustment(r));
    if(sales.length) {
      const sum = of => sales.reduce((total, r) => total + of(r), 0);
      const shares = sum(r => Number(r.qty));
      trades.push({
        symbol,
        firstBuyAt,
        lastSaleAt: sales[sales.length - 1].closedAt,
        closedAt,
        isClosed: closedAt !== null,
        qty: formatQty(sales.reduce((total, r) => total + parseQty(r.qty), 0n)),
        costUsd: sum(r => Number(r.qty) * Number(r.buyPrice)),
        pnlUsd: sum(r => r.pnlUsd),
        heldMs: sum(r => Number(r.qty) * r.heldMs) / shares,
        sales,
        isAdjusted: sales.length < rows.length,
      });
    }
  }
  trades.sort((a, b) => Date.parse(a.lastSaleAt) - Date.parse(b.lastSaleAt));
  return {trades, adjustments, excess};
}

/**
 * @description Dollars, in whole cents.
 * @param {number} usd Amount.
 * @returns {number} rounded
 */
const toCents = usd => Math.round(usd * 100) / 100;

/**
 * @description Figures of some days: of what was sold out then (how many won, how long they were held, the best and the worst) and
 *   of what was sold then (P&L, by reason).
 * @param {Object[]} trades From tradesOf.
 * @param {Function} isDay Called with an ET date: whether it is one of those days.
 * @returns {Object} {finished (trades), wins, losses, even, winRate (null: none finished), avgHeldMs, best, worst (trades or null),
 *   realizedUsd, byReason ([{reason, trades, pnlUsd}], the worst first)}
 */
function statsOf(trades, isDay) {
  const isThen = time => isDay(etDate(new Date(time)));
  const finished = trades.filter(t => t.isClosed && isThen(t.closedAt));
  const wins = finished.filter(t => toCents(t.pnlUsd) > 0).length;
  const losses = finished.filter(t => toCents(t.pnlUsd) < 0).length;
  const byPnl = [...finished].sort((a, b) => b.pnlUsd - a.pnlUsd);
  const reasons = new Map();
  let realizedUsd = 0;
  for(const trade of trades) {
    for(const sale of trade.sales.filter(s => isThen(s.closedAt))) {
      const reason = sale.exitReason || NO_REASON;
      const row = reasons.get(reason) || {of: new Set(), pnlUsd: 0};
      row.of.add(trade);
      row.pnlUsd += sale.pnlUsd;
      reasons.set(reason, row);
      realizedUsd += sale.pnlUsd;
    }
  }
  return {
    finished,
    wins,
    losses,
    even: finished.length - wins - losses,
    winRate: finished.length ? wins / finished.length : null,
    avgHeldMs: finished.length ? finished.reduce((sum, t) => sum + t.heldMs, 0) / finished.length : null,
    best: byPnl[0] || null,
    worst: byPnl[byPnl.length - 1] || null,
    realizedUsd,
    byReason: [...reasons].map(([reason, {of, pnlUsd}]) => ({reason, trades: of.size, pnlUsd}))
      .sort((a, b) => a.pnlUsd - b.pnlUsd),
  };
}

module.exports = {NO_REASON, statsOf, toCents, tradesOf};
