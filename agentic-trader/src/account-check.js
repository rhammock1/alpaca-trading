/*
 * Account check: compares Alpaca's share counts with the two agents' books, per symbol. Pure.
 *
 *   short  Alpaca holds fewer shares than swing and day own together (by more than 1e-6): any sale could take the other
 *          agent's shares.
 *   extra  Alpaca holds more than they own, or the fills no agent placed net to a sale although the shares are there.
 *   ok     equal within 1e-6.
 *
 * `unattributed` (the net of fills placed by neither agent) is informational: it can turn ok into extra, never into short.
 * Not to be confused with account-guard.js checkAccount, which checks the account's own settings.
 */

const {formatQty, isSymbol, parseQty, parseSignedQty} = require('./lots');

const EPSILON_UNITS = 1000n; // 1e-6 shares

/**
 * @description True for a plain (non-array) object.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is an object
 */
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * @description Units owned in one book entry: a quantity string, a cost-basis.json number (to its nearest 1e-9), or an
 *   object with either as `qty`. Anything else, or a negative, throws.
 * @param {*} entry Book entry.
 * @returns {bigint} units
 */
function bookUnits(entry) {
  const qty = isObject(entry) ? entry.qty : entry;
  return parseQty(typeof qty === 'number' ? qty.toFixed(9) : qty);
}

/**
 * @description Alpaca's units per symbol, negative for a short position.
 * @param {Object[]} positions Alpaca positions.
 * @returns {Map<string, bigint>} units by symbol
 */
function alpacaUnits(positions) {
  if(!Array.isArray(positions)) {
    throw new Error('Alpaca positions unknown');
  }
  const out = new Map();
  for(const p of positions) {
    if(!isObject(p) || !isSymbol(p.symbol) || out.has(p.symbol)) {
      throw new Error('malformed or duplicate Alpaca position');
    }
    const units = parseSignedQty(p.qty);
    out.set(p.symbol, p.side === 'short' && units > 0n ? -units : units);
  }
  return out;
}

/**
 * @description One agent's units per symbol.
 * @param {*} book {[symbol]: entry}, see bookUnits.
 * @param {string} id Agent id.
 * @returns {Map<string, bigint>} units by symbol
 */
function agentUnits(book, id) {
  if(!isObject(book)) {
    throw new Error(`the ${id} book is unknown`);
  }
  return new Map(Object.entries(book).map(([symbol, entry]) => [symbol, bookUnits(entry)]));
}

/**
 * @description Compares Alpaca's positions with both agents' books. Throws when any quantity, or a whole side, is
 *   malformed or missing: an unknown quantity is never zero.
 * @param {Object} p
 * @param {Object[]} p.alpacaPositions Alpaca's own positions for the whole account.
 * @param {{swing: Object, day: Object}} p.books Each {[symbol]: {qty}}: a view's book(), or cost-basis.json's book.
 * @param {Object|null} [p.unattributed] {[symbol]: net signed quantity string, or null when unknown}, such as a view's
 *   unattributed(); null when unknown altogether.
 * @returns {{ok: boolean, symbols: Object[]}} symbols: {symbol, swing, day, unattributed, alpaca, status}, sorted, for
 *   every symbol on any side; quantities are strings, unattributed may be null; ok is true only when all are ok
 */
function checkAccount({alpacaPositions, books, unattributed = null}) {
  const alpaca = alpacaUnits(alpacaPositions);
  if(!isObject(books)) {
    throw new Error('the books are unknown');
  }
  const swing = agentUnits(books.swing, 'swing');
  const day = agentUnits(books.day, 'day');
  if(unattributed !== null && !isObject(unattributed)) {
    throw new Error('malformed unattributed quantities');
  }
  const known = unattributed || {};
  const others = new Map(Object.entries(known).map(([s, q]) => [s, q === null ? null : parseSignedQty(q)]));
  const all = new Set([alpaca, swing, day, others].flatMap(m => [...m.keys()]));
  const symbols = [...all].sort().map((symbol) => {
    const own = (swing.get(symbol) || 0n) + (day.get(symbol) || 0n);
    const held = alpaca.get(symbol) || 0n;
    const missing = unattributed === null ? null : 0n;
    const other = others.has(symbol) ? others.get(symbol) : missing;
    let status = 'ok';
    if(held < own - EPSILON_UNITS) {
      status = 'short';
    } else if(held > own + EPSILON_UNITS || (other !== null && other < -EPSILON_UNITS)) {
      status = 'extra';
    }
    return {
      symbol,
      swing: formatQty(swing.get(symbol) || 0n),
      day: formatQty(day.get(symbol) || 0n),
      unattributed: other === null ? null : formatQty(other),
      alpaca: formatQty(held),
      status,
    };
  });
  return {ok: symbols.every(s => s.status === 'ok'), symbols};
}

module.exports = {checkAccount};
