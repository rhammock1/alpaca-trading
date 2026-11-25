/*
 * What the owner decided about fills and orders that cannot be settled otherwise (state/ledger-drops.jsonl; `cli.js ledger
 * drop-held-back` and `release-order`): append-only and fsynced, and apart from the attribution cache (order-agent.json),
 * which may be lost and rebuilt. Losing the cache must not bring a dropped fill back: it may stand in the ledger already, as
 * an adjustment, and would be counted twice. So a damaged file throws, like a damaged ledger.
 *
 *   {v: 1, type: 'drop', key, fillId, orderId, symbol, side, reason, at}: a held-back row that is never held back or applied
 *     again (key: its fill id, or its text; the others null where the row was unreadable)
 *   {v: 1, type: 'settled', orderId, symbol, side, qty, submittedAt, reason, at}: an order that reserves nothing and is missing
 *     nothing, for as long as Alpaca says no more about it (what it was for, null where unknown)
 *   {v: 1, type: 'same', orderId, adjustmentId, symbol, side, qty, fillIds, fillQty, part, reason, at}: qty of an order's shares
 *     are an adjustment's after all (one that named no order): the adjustment stands for them and they book nothing. fillIds
 *     (fillQty together) are the order's fills that the decisions about the order cover whole so far. Means nothing while the
 *     ledger lacks the adjustment
 *   {v: 1, type: 'different', orderId, adjustmentId, symbol, side, part, reason, at}: what the adjustment has left is not the
 *     order's: its other fills are booked
 *   part (1, 2, ...) numbers the decisions about one order and adjustment. Those with a part all count, the quantities of
 *   'same' adding up; one written twice (the same part) counts once. A line without a part is from before there were parts,
 *   when one decision settled an order and an adjustment for good: of those about the two only the first counts, as it did
 *   then.
 */

const path = require('path');
const {appendText, readRows} = require('./jsonl');

const DROPS_FILE = 'ledger-drops.jsonl';

/**
 * @description True for a non-empty string.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isText = v => typeof v === 'string' && v !== '';

/**
 * @description True for a quantity.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isQty = v => typeof v === 'string' && /^\d{1,15}(\.\d{1,9})?$/.test(v);

/**
 * @description Validates one line. Throws when it is malformed.
 * @param {*} line Candidate.
 * @returns {Object} the line with exactly the documented keys
 */
function validateDecision(line) {
  const check = (ok, what) => {
    if(!ok) {
      throw new Error(`malformed ${what}`);
    }
  };
  check(!!line && typeof line === 'object' && !Array.isArray(line) && line.v === 1, 'line (not version 1)');
  const {v, type, reason, at} = line;
  check(['drop', 'settled', 'same', 'different'].includes(type), 'type');
  check(isText(reason), 'reason');
  check(isText(at) && !Number.isNaN(Date.parse(at)), 'time');
  const optional = (name) => {
    check(line[name] === null || line[name] === undefined || isText(line[name]), name);
    return line[name] || null;
  };
  const [symbol, side] = ['symbol', 'side'].map(optional);
  if(type === 'settled') {
    check(isText(line.orderId), 'orderId');
    const [qty, submittedAt] = ['qty', 'submittedAt'].map(optional);
    return {v, type, orderId: line.orderId, symbol, side, qty, submittedAt, reason, at};
  }
  if(type === 'same' || type === 'different') {
    check(isText(line.orderId), 'orderId');
    check(isText(line.adjustmentId), 'adjustmentId');
    check(line.part === undefined || (Number.isSafeInteger(line.part) && line.part > 0), 'part');
    const pair = {v, type, orderId: line.orderId, adjustmentId: line.adjustmentId, symbol, side};
    const rest = {...line.part === undefined ? {} : {part: line.part}, reason, at};
    if(type === 'different') {
      return {...pair, ...rest};
    }
    const {qty, fillIds, fillQty = '0'} = line;
    check(isQty(qty) && isQty(fillQty), 'qty');
    check(Array.isArray(fillIds) && fillIds.every(isText), 'fillIds');
    return {...pair, qty, fillIds, fillQty, ...rest};
  }
  check(isText(line.key), 'key');
  return {v, type, key: line.key, fillId: optional('fillId'), orderId: optional('orderId'), symbol, side, reason, at};
}

/**
 * @description Whether text is one whole, valid line.
 * @param {string} text Text.
 * @returns {boolean} whether it is
 */
function isWhole(text) {
  try {
    validateDecision(JSON.parse(text));
    return true;
  } catch(err) {
    return false;
  }
}

/**
 * @description Reads the decisions. Never writes. A torn last line is ignored and journaled; any other malformed one throws.
 * @param {string} stateDir State directory.
 * @param {{journal?: Object}} [opts] Journal.
 * @returns {{drops: Map<string, Object>, settled: Map<string, Object>, doubles: Map<string, Object>, lines: number}} lines by
 *   key and by order id (the first of each); the 'same' and 'different' lines that count (see above), in file order, by
 *   order id, adjustment id and part; and how many lines there are
 */
function readDecisions(stateDir, {journal = null} = {}) {
  const {rows} = readRows(path.join(stateDir, DROPS_FILE), {isWhole, journal});
  const out = {drops: new Map(), settled: new Map(), doubles: new Map(), lines: rows.length};
  rows.forEach((row, i) => {
    let line;
    try {
      line = validateDecision(JSON.parse(row));
    } catch(err) {
      throw new Error(`${DROPS_FILE} line ${i + 1} is malformed: ${err.message}`);
    }
    // Lines without a part share one key: the first of them counts, whichever it says.
    const decision = JSON.stringify([line.orderId, line.adjustmentId, line.part || 0]);
    const [map, key] = {
      drop: [out.drops, line.key],
      settled: [out.settled, line.orderId],
      same: [out.doubles, decision],
      different: [out.doubles, decision],
    }[line.type];
    if(!map.has(key)) {
      map.set(key, line);
    }
  });
  return out;
}

/**
 * @description Appends decisions, fsynced. Validates every line first, so a bad one writes nothing.
 * @param {string} stateDir State directory.
 * @param {Object[]} lines Lines.
 * @param {{journal?: Object}} [opts] Journal.
 */
function appendDecisions(stateDir, lines, {journal = null} = {}) {
  const content = lines.map(line => `${JSON.stringify(validateDecision(line))}\n`).join('');
  appendText(path.join(stateDir, DROPS_FILE), content, {isWhole, journal});
}

module.exports = {DROPS_FILE, appendDecisions, readDecisions};
