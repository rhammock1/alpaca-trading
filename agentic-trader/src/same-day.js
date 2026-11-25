/*
 * Which shares may be sold today when same-day sells are blocked (limits.blockSameDaySells): those held since before today.
 * Pure; exact units. One rule for the gate, which enforces it, and the executor, which plans by it.
 */

const {formatQty, parseQty} = require('./lots');

// Also how the monitor recognises this refusal.
const SAME_DAY_REASON = 'shares bought today cannot be sold today (day-trade / PDT avoidance)';

/**
 * @description Units of a quantity (a decimal string as Alpaca and the ledger write it), or null when it is anything else.
 * @param {*} v Quantity.
 * @returns {bigint|null} units of 1e-9 shares
 */
function unitsOrNull(v) {
  try {
    return parseQty(v);
  } catch(err) {
    return null;
  }
}

/**
 * @description How much of a position may be sold without selling what was bought today: what is available less that.
 *   (Available already leaves out what earlier sells of today took, so today's shares never go in their place.) Where the
 *   bought quantity is unknown, a symbol that was bought today may not be sold at all.
 * @param {Object} position Position {symbol, qty, qty_available}.
 * @param {Object} snapshot Snapshot (symbolsBoughtToday, boughtTodayQty).
 * @returns {number|null} shares (0: none); null when nothing of the symbol was bought today, so the rule says nothing
 */
function sellableToday({symbol, qty, qty_available: available}, {symbolsBoughtToday, boughtTodayQty}) {
  if(!Array.isArray(symbolsBoughtToday) || !symbolsBoughtToday.includes(symbol)) {
    return null;
  }
  const isKnown = !!boughtTodayQty && typeof boughtTodayQty === 'object';
  const hasOwn = isKnown && Object.prototype.hasOwnProperty.call(boughtTodayQty, symbol);
  let bought = null;
  if(isKnown) {
    // Not listed: bought, but not in the position yet.
    bought = hasOwn ? unitsOrNull(boughtTodayQty[symbol]) : 0n;
  }
  const [held, free] = [qty, available].map(unitsOrNull);
  if(bought === null || held === null || free === null) {
    return 0;
  }
  const older = (free < held ? free : held) - bought;
  return older > 0n ? Number(formatQty(older)) : 0;
}

module.exports = {SAME_DAY_REASON, sellableToday};
