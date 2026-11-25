/*
 * Which shares may be sold today when same-day sells are blocked (limits.blockSameDaySells): those held since before today.
 * Pure; exact units. One rule for the gate, which enforces it, and the executor, which plans by it.
 */

const {formatQty, parseQty} = require('./lots');

// Alpaca refuses an order worth less than this.
const MIN_NOTIONAL_USD = 1;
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
 *   bought quantity is unknown, a symbol that was bought today may not be sold at all. A symbol counts as bought today when
 *   either of the snapshot's fields has it (only boughtTodayQty has shares that an adjustment added).
 * @param {Object} position Position {symbol, qty, qty_available}.
 * @param {Object} snapshot Snapshot (symbolsBoughtToday, boughtTodayQty).
 * @param {number} [limitPrice] The sell's limit price. With it, an older remainder worth less than Alpaca's minimum counts
 *   as none: Alpaca would refuse the order.
 * @returns {number|null} shares (0: none); null when nothing of the symbol was bought today, so the rule says nothing
 */
function sellableToday(position, {symbolsBoughtToday, boughtTodayQty}, limitPrice = NaN) {
  const {symbol, qty, qty_available: available} = position;
  const isKnown = !!boughtTodayQty && typeof boughtTodayQty === 'object';
  const hasOwn = isKnown && Object.prototype.hasOwnProperty.call(boughtTodayQty, symbol);
  if(!hasOwn && !(Array.isArray(symbolsBoughtToday) && symbolsBoughtToday.includes(symbol))) {
    return null;
  }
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
  const shares = older > 0n ? Number(formatQty(older)) : 0;
  return shares * limitPrice < MIN_NOTIONAL_USD ? 0 : shares;
}

module.exports = {SAME_DAY_REASON, sellableToday};
