/*
 * Account check: compares Alpaca's share counts with the two agents' books, per symbol. Pure.
 *
 *   short  Alpaca holds fewer shares than swing and day own together (by more than 1e-6): any sale could take the other
 *          agent's shares.
 *   extra  Alpaca holds more than they own.
 *   ok     equal within 1e-6.
 *   error  Alpaca's quantity for the symbol, or what an agent has filled, cannot be read.
 *
 * What an agent owns is its book plus the shares its orders have filled that are not in its ledger yet (`lagging`: Alpaca
 * publishes a fill's activity after the fill). `unattributed` (the net of fills placed by neither agent) is
 * informational and never changes a status.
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
 * @returns {{units: Map<string, bigint>, errors: Map<string, string>, isUnreadable: boolean}} units by symbol, what is
 *   wrong by symbol, and whether some row's symbol cannot be read
 */
function alpacaUnits(positions) {
  if(!Array.isArray(positions)) {
    throw new Error('Alpaca positions unknown');
  }
  const out = {units: new Map(), errors: new Map(), isUnreadable: false};
  for(const p of positions) {
    if(!isObject(p) || !isSymbol(p.symbol)) {
      out.isUnreadable = true;
    } else if(out.units.has(p.symbol) || out.errors.has(p.symbol)) {
      out.errors.set(p.symbol, 'Alpaca lists the position twice');
    } else {
      try {
        const units = parseSignedQty(p.qty);
        out.units.set(p.symbol, p.side === 'short' && units > 0n ? -units : units);
      } catch(err) {
        out.errors.set(p.symbol, err.message);
      }
    }
  }
  out.errors.forEach((_, symbol) => out.units.delete(symbol));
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
 * @description One agent's net lagging units per symbol.
 * @param {*} lagging A view's lagging(): {[symbol]: {buy, sell} or null when unknown}, or null when it is all unknown.
 * @param {string} id Agent id.
 * @returns {Map<string, (bigint|null)>|null} net units by symbol
 */
function laggingUnits(lagging, id) {
  if(lagging === null) {
    return null;
  }
  if(!isObject(lagging) || !Object.values(lagging).every(v => v === null || isObject(v))) {
    throw new Error(`malformed lagging quantities for ${id}`);
  }
  const net = v => (v === null ? null : parseQty(v.buy) - parseQty(v.sell));
  return new Map(Object.entries(lagging).map(([symbol, v]) => [symbol, net(v)]));
}

/**
 * @description Compares Alpaca's positions with what both agents own. An unknown quantity is never zero: a whole side that
 *   is missing or malformed, or a malformed book, throws; a position row that cannot be read is reported.
 *
 *   While fills lag: sync both views, then read Alpaca's positions, then call this with both views' lagging(). A lagging
 *   fill then changes no status: it is not a dispute and needs no alert. Do not buy a symbol whose `lagging` is not 0 or
 *   whose status is error (its cost is not in the book yet); selling it is safe, because a view's qty_available already
 *   leaves out what its own sells have taken. Check again next run. A fill between the reads can show as short or extra
 *   for one run. A symbol that still lags a day later will not resolve by itself: alert.
 * @param {Object} p
 * @param {Object[]} p.alpacaPositions Alpaca's own positions for the whole account.
 * @param {{swing: Object, day: Object}} p.books Each {[symbol]: {qty}}: a view's book(), or cost-basis.json's book.
 * @param {{swing: (Object|null), day: (Object|null)}} [p.lagging] Each view's lagging(). Default: nothing lags.
 * @param {Object|null} [p.unattributed] {[symbol]: net signed quantity string, or null when unknown}, such as a view's
 *   unattributed(); null when unknown altogether.
 * @returns {{ok: boolean, unreadable: boolean, symbols: Object[]}} symbols: {symbol, swing, day, lagging, unattributed,
 *   alpaca, status}, plus `error` (what is wrong) with status error; sorted, for every symbol on any side. Quantities are
 *   strings, null where unknown; swing and day are the books alone, lagging is both agents' net. unreadable: some row's
 *   symbol, or all that an agent has filled, cannot be read, so it could be about any symbol. ok is true only when it is
 *   false and every status is ok.
 */
function checkAccount({alpacaPositions, books, lagging = {swing: {}, day: {}}, unattributed = null}) {
  const alpaca = alpacaUnits(alpacaPositions);
  if(!isObject(books)) {
    throw new Error('the books are unknown');
  }
  const swing = agentUnits(books.swing, 'swing');
  const day = agentUnits(books.day, 'day');
  if(!isObject(lagging)) {
    throw new Error('malformed lagging quantities');
  }
  const lags = [laggingUnits(lagging.swing, 'swing'), laggingUnits(lagging.day, 'day')];
  if(unattributed !== null && !isObject(unattributed)) {
    throw new Error('malformed unattributed quantities');
  }
  const known = unattributed || {};
  const others = new Map(Object.entries(known).map(([s, q]) => [s, q === null ? null : parseSignedQty(q)]));
  const isUnreadable = alpaca.isUnreadable || lags.includes(null);
  const sides = [alpaca.units, alpaca.errors, swing, day, others, ...lags.filter(m => m !== null)];
  const all = new Set(sides.flatMap(m => [...m.keys()]));
  const text = units => (units === null ? null : formatQty(units));
  const symbols = [...all].sort().map((symbol) => {
    const parts = lags.map(m => (m && m.has(symbol) ? m.get(symbol) : 0n));
    const isLagKnown = !lags.includes(null) && !parts.includes(null);
    const lag = isLagKnown ? parts[0] + parts[1] : null;
    const missing = unattributed === null ? null : 0n;
    const row = {
      symbol,
      swing: formatQty(swing.get(symbol) || 0n),
      day: formatQty(day.get(symbol) || 0n),
      lagging: text(lag),
      unattributed: text(others.has(symbol) ? others.get(symbol) : missing),
      alpaca: alpaca.errors.has(symbol) ? null : formatQty(alpaca.units.get(symbol) || 0n),
      status: 'ok',
    };
    if(alpaca.errors.has(symbol) || lag === null) {
      const error = alpaca.errors.get(symbol) || 'what an agent has filled cannot be read';
      return {...row, status: 'error', error};
    }
    const owned = (swing.get(symbol) || 0n) + (day.get(symbol) || 0n) + lag;
    const held = alpaca.units.get(symbol) || 0n;
    if(held < owned - EPSILON_UNITS) {
      row.status = 'short';
    } else if(held > owned + EPSILON_UNITS) {
      row.status = 'extra';
    }
    return row;
  });
  return {ok: !isUnreadable && symbols.every(s => s.status === 'ok'), unreadable: isUnreadable, symbols};
}

module.exports = {checkAccount};
