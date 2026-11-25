/*
 * Whether cost-basis.json (the operational state) and ledger.jsonl (the record of every fill) say the same. Reads only; used
 * by runs, the ledger commands and the app server, which must not load agent-view.js (it loads the broker).
 */

const {loadSleeve, QTY_EPSILON} = require('./ledger');
const {formatQty} = require('./lots');

const AVG_COST_TOLERANCE = 1e-6;

/**
 * @description Differences between cost-basis.json and a ledger, after a reconcile. Quantities within 1e-6
 *   agree (applyFill drops such a remainder), average costs within 1e-6, realized P&L to the cent unless the sleeve does
 *   not know its own.
 * @param {string} stateDir State directory.
 * @param {{units: Map<string, bigint>, avgCost: Map<string, number>, realizedPnlUsd: number}} summary view.ledgerSummary(),
 *   or summarize() of the ledger's lines.
 * @returns {string[]} differences. Throws when cost-basis.json cannot be read.
 */
function costBasisDiffs(stateDir, summary) {
  const {sleeve, book} = loadSleeve(stateDir) || {sleeve: null, book: {}};
  const diffs = [];
  for(const symbol of [...new Set([...Object.keys(book), ...summary.units.keys()])].sort()) {
    const entry = Object.prototype.hasOwnProperty.call(book, symbol) ? book[symbol] : {qty: 0, avgCost: null};
    const qty = entry ? entry.qty : null;
    const ledgerQty = formatQty(summary.units.get(symbol) || 0n);
    const avg = summary.avgCost.get(symbol);
    if(!(typeof qty === 'number' && Math.abs(qty - Number(ledgerQty)) <= QTY_EPSILON)) {
      diffs.push(`${symbol} quantity: cost-basis ${qty}, ledger ${ledgerQty}`);
    } else if(qty > QTY_EPSILON && avg !== undefined
      && !(typeof entry.avgCost === 'number' && Math.abs(entry.avgCost - avg) <= AVG_COST_TOLERANCE)) {
      diffs.push(`${symbol} average cost: cost-basis ${entry.avgCost}, ledger ${avg}`);
    }
  }
  const cents = n => Math.round(n * 100);
  if(sleeve && !sleeve.realizedUnknown && cents(sleeve.realizedPnlUsd) !== cents(summary.realizedPnlUsd)) {
    diffs.push(`realized P&L: sleeve ${sleeve.realizedPnlUsd}, ledger ${summary.realizedPnlUsd}`);
  }
  return diffs;
}

module.exports = {AVG_COST_TOLERANCE, costBasisDiffs};
