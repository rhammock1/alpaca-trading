/*
 * What an agent holds and the facts that travel with it: when the first fill of the current holding was, and the horizon, stop and
 * target recorded when it was bought (order-plan.js). Pure.
 *
 * A holding begins with the first fill after the quantity was last zero and ends when it is zero again (1e-6 shares or less), so a
 * partial exit, later fills of the same entry, or which lots are still open change nothing about when it was bought.
 */

const {compareHorizons, isHorizon} = require('./market-calendar');
const {formatQty, orderedLines, parseQty} = require('./lots');

// Less than this is nothing (1e-6 shares), as everywhere quantities are compared.
const DUST_UNITS = 1000n;

/**
 * @description True for a usable price.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is a finite number above 0
 */
const isPrice = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * @description The facts of an order-plan record, or of a plan's entry written the same way.
 * @param {*} r Candidate.
 * @returns {{horizon: string, stop: number, target: (number|null)}|null} null unless all three are usable (no target: null)
 */
function readFacts(r) {
  const {horizon, stop, target} = r && typeof r === 'object' ? r : {};
  return isHorizon(horizon) && isPrice(stop) && (target === null || isPrice(target)) ? {horizon, stop, target} : null;
}

// Per field: what a usable value is, and whether one is tighter than another.
const FIELDS = [
  ['horizon', isHorizon, (a, b) => compareHorizons(a, b) < 0],
  ['stop', isPrice, (a, b) => a > b],
  ['target', isPrice, (a, b) => a < b],
];

/**
 * @description Facts tightened by others: an earlier horizon, a higher stop, a lower target, or a first stop or target. A value that
 *   is looser, or not usable, is ignored. Null or undefined says nothing.
 * @param {{horizon: string, stop: (number|null), target: (number|null)}} held Facts that hold now.
 * @param {{horizon?: string, stop?: number, target?: number}} next Others, untrusted.
 * @returns {{facts: Object, changes: Object[], ignored: Object[]}} changes: {field, from, to}; ignored: {field, held, asked}
 */
function tightenFacts(held, next) {
  const facts = {...held};
  const changes = [];
  const ignored = [];
  for(const [field, isUsable, isTighter] of FIELDS) {
    const now = held[field];
    const asked = next[field] === undefined ? null : next[field];
    if(asked !== null && asked !== now) {
      if(isUsable(asked) && (now === null || isTighter(asked, now))) {
        facts[field] = asked;
        changes.push({field, from: now, to: asked});
      } else {
        ignored.push({field, held: now, asked});
      }
    }
  }
  return {facts, changes, ignored};
}

/**
 * @description The facts of a holding's buys: the tightest of those on record. Without a readable record for any one of them the
 *   horizon is null, and the stop and target are what the others say.
 * @param {Object[]} buys Its ledger lines.
 * @param {Function} recordOf Called with a line: its order-plan record.
 * @returns {{horizon: (string|null), stop: (number|null), target: (number|null)}} facts
 */
function factsOfBuys(buys, recordOf) {
  const all = buys.map(line => readFacts(recordOf(line)));
  const [first, ...rest] = all.filter(f => f !== null);
  if(!first) {
    return {horizon: null, stop: null, target: null};
  }
  const facts = rest.reduce((sum, f) => tightenFacts(sum, f).facts, first);
  return all.includes(null) ? {...facts, horizon: null} : facts;
}

/**
 * @description An agent's current holdings.
 * @param {Object[]} lines Ledger lines, in any order (lots.js).
 * @param {Map<string, Object>} records Order-plan records by client order id (order-plan.js readOrderPlans).
 * @returns {Object[]} {symbol, qty (decimal string), firstFillTime (as the ledger has it), horizon, stop, target, planEntryId (its
 *   first fill's)}, by symbol. horizon null: some of it has no readable record; stop, target and planEntryId may be null.
 */
function holdingsOf(lines, records) {
  const open = new Map(); // symbol -> {units, buys}
  const clientIds = new Map();
  lines.filter(l => l.orderId && l.clientOrderId).forEach(l => clientIds.set(l.orderId, l.clientOrderId));
  const recordOf = line => records.get(line.clientOrderId || clientIds.get(line.orderId));
  for(const line of orderedLines(lines)) {
    const units = parseQty(line.qty);
    const now = open.get(line.symbol);
    if(line.side === 'buy') {
      open.set(line.symbol, now ? {units: now.units + units, buys: [...now.buys, line]} : {units, buys: [line]});
    } else if(now && now.units - units > DUST_UNITS) {
      open.set(line.symbol, {...now, units: now.units - units});
    } else {
      open.delete(line.symbol);
    }
  }
  return [...open.keys()].sort().map((symbol) => {
    const {units, buys} = open.get(symbol);
    const [{time, planEntryId}] = buys;
    return {
      symbol,
      qty: formatQty(units),
      firstFillTime: time,
      ...factsOfBuys(buys, recordOf),
      planEntryId: planEntryId || null,
    };
  });
}

module.exports = {DUST_UNITS, holdingsOf, isPrice, readFacts, tightenFacts};
