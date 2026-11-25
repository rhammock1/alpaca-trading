/*
 * Sleeve calculator: the trader behaves as if it had its own small account (the sleeve) inside the larger paper
 * account. Pure: figures come from the ledger's sleeve record and cost-basis book plus the snapshot's positions and
 * open orders. Anything inconsistent makes the sleeve unknown (callers fail closed for buys).
 */

const {assertLimitsOf} = require('./limits');
const {getAgent} = require('./agents');

const QTY_EPSILON = 1e-6;

/**
 * @description Parses a broker number (number or non-empty numeric string). Anything else is NaN.
 * @param {*} v
 * @returns {number}
 */
function num(v) {
  if(typeof v === 'number') {
    return v;
  }
  if(typeof v === 'string' && v.trim() !== '') {
    return Number(v);
  }
  return NaN;
}

/**
 * @description Open-buy notional of one open order (the single implementation shared with the risk gate). Fail
 *   closed: any order whose side isn't exactly 'sell' is a buy, valued at remaining qty x limit price, else its
 *   notional, else Infinity. A sell is 0.
 * @param {*} o - broker open order
 * @returns {number}
 */
function openBuyNotionalOf(o) {
  if(o && o.side === 'sell') {
    return 0;
  }
  const remaining = o ? Math.max(num(o.qty) - (num(o.filled_qty) || 0), 0) : NaN;
  const px = o ? num(o.limit_price) : NaN;
  const notional = Number.isFinite(px) && Number.isFinite(remaining) ? remaining * px : num(o && o.notional);
  return Number.isFinite(notional) ? notional : Infinity;
}

/**
 * @description Total open-buy notional by the gate's rule (see openBuyNotionalOf).
 * @param {Object[]} openOrders
 * @returns {number}
 */
function openBuyNotional(openOrders) {
  let total = 0;
  for(const o of openOrders || []) {
    total += openBuyNotionalOf(o);
  }
  return total;
}

/**
 * @description Computes sleeve cash and equity.
 *   cash = startingCapital + realizedPnl - (book cost of held positions) - openBuy;
 *   equity = cash + openBuy + (market value of held positions).
 * @param {Object} p
 * @param {(Object|null)} p.sleeve - {startDate, startingCapitalUsd, realizedPnlUsd, realizedUnknown}
 * @param {Object} p.book - {[symbol]: {qty, avgCost}}
 * @param {Object[]} p.positions - broker positions
 * @param {Object[]} p.openOrders - broker open orders
 * @param {Object} [p.disputed] - snapshot.disputed: a 'short' symbol that the positions or the book have makes the sleeve
 *   unknown (nobody can say whose shares are gone)
 * @returns {{known: boolean, reasons: string[], cashUsd: (number|null), equityUsd: (number|null),
 *   investedCostUsd: number, openBuyUsd: number, marketValueUsd: number}}
 */
function computeSleeve({sleeve, book, positions, openOrders, disputed = {}}) {
  const reasons = [];
  const ledger = book || {};
  let investedCostUsd = 0;
  let marketValueUsd = 0;
  for(const p of positions || []) {
    const symbol = p && p.symbol;
    const qty = p ? num(p.qty) : NaN;
    const mv = p ? num(p.market_value) : NaN;
    const entry = symbol && Object.prototype.hasOwnProperty.call(ledger, symbol) ? ledger[symbol] : null;
    if(!Number.isFinite(qty) || !Number.isFinite(mv)) {
      reasons.push(`position ${symbol} has a non-finite qty or market value`);
    } else if(!entry) {
      reasons.push(`position ${symbol} has no cost-basis entry`);
    } else if(!Number.isFinite(entry.qty) || !Number.isFinite(entry.avgCost)) {
      reasons.push(`cost basis for ${symbol} is non-finite`);
    } else if(Math.abs(entry.qty - qty) > QTY_EPSILON) {
      reasons.push(`cost-basis qty ${entry.qty} for ${symbol} differs from position qty ${qty}`);
    } else {
      investedCostUsd += entry.qty * entry.avgCost;
    }
    if(Number.isFinite(mv)) {
      marketValueUsd += mv;
    }
  }
  const held = new Set((positions || []).map(p => p && p.symbol));
  for(const [symbol, entry] of Object.entries(ledger)) {
    if(!held.has(symbol) && !(entry && Math.abs(entry.qty) <= QTY_EPSILON)) {
      reasons.push(`book holds ${symbol} but no position`);
    }
  }
  for(const [symbol, status] of Object.entries(disputed || {})) {
    if(status === 'short' && (held.has(symbol) || Object.prototype.hasOwnProperty.call(ledger, symbol))) {
      reasons.push(`account check: ${symbol} short`);
    }
  }
  const openBuyUsd = openBuyNotional(openOrders);
  if(!Number.isFinite(openBuyUsd)) {
    reasons.push('an open buy order has no usable notional');
  }
  if(sleeve) {
    if(sleeve.realizedUnknown) {
      reasons.push('realized P&L is unknown (a sell had no cost basis)');
    }
    if(!Number.isFinite(sleeve.startingCapitalUsd) || !Number.isFinite(sleeve.realizedPnlUsd)) {
      reasons.push('sleeve starting capital or realized P&L is non-finite');
    }
  } else {
    reasons.push('sleeve not started (no paper reconcile yet)');
  }
  let cashUsd = null;
  let equityUsd = null;
  if(!reasons.length) {
    const cents = v => Math.round(v * 100) / 100;
    const rawCash = sleeve.startingCapitalUsd + sleeve.realizedPnlUsd - investedCostUsd - openBuyUsd;
    cashUsd = cents(rawCash);
    equityUsd = cents(rawCash + openBuyUsd + marketValueUsd);
    if(!Number.isFinite(cashUsd) || !Number.isFinite(equityUsd)) {
      reasons.push('sleeve cash or equity is non-finite');
      cashUsd = null;
      equityUsd = null;
    }
  }
  return {known: reasons.length === 0, reasons, cashUsd, equityUsd, investedCostUsd, openBuyUsd, marketValueUsd};
}

/**
 * @description The sleeve figures Claude's contexts carry in place of account equity and cash (the paper account's
 *   own figures are never sent). Cash available = min(sleeve cash, settled cash) - cashReserveUsd, floored at 0. An
 *   unknown sleeve gives sleeveKnown false, the reasons and 0 cash, so Claude proposes no buys.
 * @param {Object} snapshot - buildSnapshot result (sleeve, settledCashUsd)
 * @param {Object} limits - validated limits (cashReserveUsd, sleeveStartingCapitalUsd)
 * @param {Object} [agent] - profile from getAgent, whose limits and snapshot these must be. Default swing
 * @returns {{sleeveKnown: boolean, reasons: string[], sleeveEquityUsd: (number|null), sleeveCashAvailableUsd: number,
 *   sleeveStartingCapitalUsd: number}}
 */
function sleeveContext(snapshot, limits, agent = getAgent('swing')) {
  assertLimitsOf(agent, limits);
  const s = snapshot && snapshot.agentId === agent.id ? snapshot.sleeve : null;
  const known = !!s && s.known === true && Number.isFinite(s.equityUsd) && Number.isFinite(s.cashUsd);
  const startingCapital = limits.sleeveStartingCapitalUsd;
  if(!known) {
    const reasons = s && Array.isArray(s.reasons) && s.reasons.length ? s.reasons : ['sleeve figures unavailable'];
    return {
      sleeveKnown: false,
      reasons,
      sleeveEquityUsd: null,
      sleeveCashAvailableUsd: 0,
      sleeveStartingCapitalUsd: startingCapital,
    };
  }
  const settled = Number(snapshot.settledCashUsd);
  const spendable = Math.min(s.cashUsd, Number.isFinite(settled) ? settled : 0) - limits.cashReserveUsd;
  return {
    sleeveKnown: true,
    reasons: [],
    sleeveEquityUsd: s.equityUsd,
    sleeveCashAvailableUsd: Math.max(Math.round(spendable * 100) / 100, 0),
    sleeveStartingCapitalUsd: startingCapital,
  };
}

module.exports = {computeSleeve, num, openBuyNotional, openBuyNotionalOf, sleeveContext};
