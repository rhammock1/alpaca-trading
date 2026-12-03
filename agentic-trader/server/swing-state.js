/*
 * Swing's part of the shared account, for the app: positions, open orders and the sleeve, from the files swing's runs write
 * (ledger.jsonl, cost-basis.json, order-agent.json, the journal). The day agent and the owner trade the same account, so
 * Alpaca's quantities, costs and P&L say nothing about swing: Alpaca supplies prices, and the open orders that carry swing's
 * prefix. Nothing here writes, syncs a view or asks Alpaca about fills: between runs the figures are those of the last run.
 *
 * A figure that cannot be relied on is null, with the reason: never zero, and never the account's.
 *
 * readAgent reads the day agent's part the same way, from its own files and its own orders (server/day-state.js).
 */

const fs = require('fs');
const path = require('path');
const {agentOfClientOrderId} = require('../src/agents');
const {redactClip} = require('../src/journal');
const {costBasisDiffs} = require('../src/ledger-agreement');
const {loadSleeve} = require('../src/ledger');
const {readConflictCancels} = require('../src/conflict-log');
const {readDecisions} = require('../src/ledger-drops');
const {LEDGER_FILE, formatQty, loadLedger, matchLots, parsePrice, parseQty, summarize, valueOf} = require('../src/lots');
const {computeSleeve, num} = require('../src/sleeve');
const {etDate} = require('../src/time');
const {journalDay, journalDaysSince, lastDays, readPlan} = require('./state-read');

const RUN_LOOKBACK_DAYS = 7;
const FINAL_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced']);
// Run starts of either agent: a dry run's account may be a fixture.
const RUN_STARTS = new Set(['monitor_start', 'review_start', 'day_run_start']);
const QUIET = Object.freeze({write() {}});

/**
 * @description True for an order of an agent's.
 * @param {*} o Order, untrusted.
 * @param {string} agentId 'swing' or 'day'.
 * @returns {boolean} whether its client order id has the agent's prefix
 */
const isAgentOrder = (o, agentId) => !!o && agentOfClientOrderId(o.client_order_id) === agentId;

/**
 * @description True for an order of swing's.
 * @param {*} o Order, untrusted.
 * @returns {boolean} whether its client order id has swing's prefix
 */
const isSwingOrder = o => isAgentOrder(o, 'swing');

/**
 * @description Units of a quantity, or null when it is unreadable.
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
 * @description A price as Alpaca writes it, or null when there is none.
 * @param {*} v Price.
 * @returns {string|null} price
 */
function priceOrNull(v) {
  try {
    return parsePrice(v) > 0n ? v : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description An agent's ledger and what it adds up to, read again only when the file changed.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {string} [agentId] Whose ledger it must be.
 * @returns {{lines: Object[], summary: Object|null, lots: Object[], problem: (string|null)}} lots: the open ones
 */
function readLedgerState(cache, stateDir, agentId = 'swing') {
  const bad = problem => ({lines: [], summary: null, lots: [], problem});
  try {
    const loaded = cache.read(path.join(stateDir, LEDGER_FILE), () => {
      const {lines} = loadLedger(stateDir);
      if(lines.some(l => l.agent !== agentId)) {
        throw new Error('it belongs to another agent');
      }
      return {lines, summary: summarize(lines), lots: matchLots(lines).open};
    });
    return loaded ? {...loaded, problem: null} : bad(`${LEDGER_FILE} is missing (see ledger migrate)`);
  } catch(err) {
    return bad(`${LEDGER_FILE} is unreadable (${redactClip(err.message, 120)})`);
  }
}

/**
 * @description An agent's books: the ledger, cost-basis.json, and whether they agree.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {string} [agentId] Whose books they must be.
 * @returns {Object} {lines, summary, lots, record (the sleeve's, or null), book, problem (null: the two agree), isPartial
 *   (one of the two could not be read)}
 */
function readBooks(cache, stateDir, agentId = 'swing') {
  const ledger = readLedgerState(cache, stateDir, agentId);
  let basis = null;
  try {
    basis = loadSleeve(stateDir);
  } catch(err) {
    const problem = `cost-basis.json is unreadable (${redactClip(err.message, 120)})`;
    return {...ledger, record: null, book: {}, problem, isPartial: true};
  }
  const {sleeve: record, book} = basis || {sleeve: null, book: {}};
  const books = {...ledger, record, book, isPartial: ledger.problem !== null};
  if(ledger.problem) {
    return books;
  }
  const diffs = costBasisDiffs(stateDir, ledger.summary);
  return diffs.length
    ? {...books, problem: `cost-basis.json and ${LEDGER_FILE} disagree (${redactClip(diffs.join('; '), 200)})`} : books;
}

/**
 * @description What swing's shares of a symbol gained today: those held since before today since the previous close, those
 *   bought today since they were bought.
 * @param {Object[]} lots Open lots of the symbol.
 * @param {number} price Price now.
 * @param {number} lastClose Previous close.
 * @param {string} today ET date.
 * @returns {number} dollars, NaN when unknown
 */
const dayGain = (lots, price, lastClose, today) => lots.reduce((sum, lot) => {
  const from = etDate(new Date(lot.time)) === today ? num(lot.price) : lastClose;
  return sum + (num(lot.qty) * (price - from));
}, 0);

/**
 * @description One position of swing's, in the shape of Alpaca's (see positionView): own quantity, cost and lots, Alpaca's
 *   prices. Without books every figure but those prices is null.
 * @param {Object} p {symbol, books (null: unknown), theirs (Alpaca's row of the symbol, or {}), today}.
 * @returns {Object} position
 */
function ownPosition({symbol, books, theirs, today}) {
  const price = priceOrNull(theirs.current_price);
  const out = {symbol, side: 'long', asset_class: 'us_equity', current_price: price, change_today: theirs.change_today};
  if(books === null) {
    return {
      ...out,
      qty: null,
      avg_entry_price: null,
      market_value: null,
      cost_basis: null,
      unrealized_pl: null,
      unrealized_plpc: null,
      unrealized_intraday_pl: null,
    };
  }
  const units = books.summary.units.get(symbol);
  const avg = books.summary.avgCost.get(symbol);
  const cost = num(formatQty(units)) * avg;
  const value = price === null ? null : valueOf(units, price);
  const gain = value === null ? null : num(value) - cost;
  const lots = books.lots.filter(l => l.symbol === symbol);
  return {
    ...out,
    qty: formatQty(units),
    avg_entry_price: Number(avg.toFixed(6)), // without the noise of the moving average
    market_value: value,
    cost_basis: cost,
    unrealized_pl: gain,
    unrealized_plpc: gain === null ? null : gain / cost,
    unrealized_intraday_pl: price === null ? null : dayGain(lots, num(price), num(theirs.lastday_price), today),
  };
}

/**
 * @description A holding an agent has just bought and its ledger does not have yet: Alpaca's price, no figure of its own.
 * @param {string} symbol Symbol.
 * @param {*} alpacaPositions Alpaca's positions, untrusted.
 * @returns {Object} position, in the shape of readAgent's
 */
function bookingPosition(symbol, alpacaPositions) {
  const theirs = (Array.isArray(alpacaPositions) ? alpacaPositions : []).find(r => r && r.symbol === symbol) || {};
  const price = priceOrNull(theirs.current_price);
  return {
    symbol,
    side: 'long',
    asset_class: 'us_equity',
    current_price: price,
    change_today: theirs.change_today,
    qty: null,
    avg_entry_price: null,
    market_value: null,
    cost_basis: null,
    unrealized_pl: null,
    unrealized_plpc: null,
    unrealized_intraday_pl: null,
  };
}

/**
 * @description The positions to list: the ledger's, and, while new fills are being booked, the symbols they bought that the
 *   ledger does not hold yet.
 * @param {Object} day readAgent's.
 * @param {Object|null} booking bookingOf's booking.
 * @param {*} alpacaPositions Alpaca's positions.
 * @returns {Object} readAgent's, with those positions
 */
function withBooking(day, booking, alpacaPositions) {
  if(!booking) {
    return day;
  }
  const held = new Set(day.positions.map(p => p.symbol));
  const extra = booking.symbols.filter(symbol => !held.has(symbol) && symbol !== 'an unknown symbol')
    .map(symbol => bookingPosition(symbol, alpacaPositions));
  return extra.length ? {...day, positions: [...day.positions, ...extra]} : day;
}

/**
 * @description Swing's positions by its ledger, and as they may be shown: while the books have a problem, every symbol that
 *   the ledger or the cost basis has, without figures.
 * @param {Object} books From readBooks.
 * @param {*} rows Alpaca's positions, untrusted.
 * @param {string} today ET date.
 * @returns {{ledger: Object[], shown: Object[]}} positions, each sorted by symbol
 */
function ownPositions(books, rows, today) {
  const bySymbol = new Map((Array.isArray(rows) ? rows : []).filter(Boolean).map(r => [r.symbol, r]));
  const list = (symbols, from) => [...symbols].sort()
    .map(symbol => ownPosition({symbol, books: from, theirs: bySymbol.get(symbol) || {}, today}));
  const held = books.summary ? [...books.summary.units.keys()] : [];
  const ledger = list(held, books);
  return {ledger, shown: books.problem ? list(new Set([...held, ...Object.keys(books.book)]), null) : ledger};
}

/**
 * @description state/order-agent.json, where each run leaves what its sync knew; null when missing or unusable.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @returns {Object|null} contents
 */
function readSyncState(cache, stateDir) {
  try {
    const v = cache.json(path.join(stateDir, 'order-agent.json'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch(err) {
    return null;
  }
}

/**
 * @description An agent's order_submitted records from an ET date on.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir Journal directory.
 * @param {string} from First day.
 * @param {string} today Last day.
 * @param {string} [agentId] Whose orders.
 * @returns {Object[]} records
 */
const submittedSince = (journals, logDir, from, today, agentId = 'swing') => journalDaysSince(logDir, from)
  .filter(d => d <= today).flatMap(day => journalDay(journals, logDir, day))
  .filter(r => r.event === 'order_submitted' && agentOfClientOrderId(r.clientOrderId) === agentId);

/**
 * @description Symbols whose orders may have filled shares that are not in the ledger yet: until the next run books them,
 *   their cost and proceeds are in no figure. An order that was open at the last sync, or was sent after it, and is no
 *   longer listed as open counts, unless the ledger has all of it. One in doubt (a possible double count), or settled as an
 *   adjustment's shares, does not.
 *   Each comes with the earliest its unbooked fill can be from: an open order's last update, a sent order's sending, an order
 *   that was open at the last sync that sync's time, one already final then its submission (NaN when not known); and isSeen:
 *   the last sync already knew of a fill of it the ledger lacks (it was final then, or had filled more than the ledger has),
 *   so the fill is older than that sync.
 * @param {Object} p {lines, doubles (the owner's decisions), open (the agent's open orders), sync (order-agent.json, or null),
 *   submitted (order_submitted records), today, agentId}.
 * @returns {{symbol: string, atMs: number, isSeen: boolean}[]} orders
 */
function unbookedOrders({lines, doubles, open, sync, submitted, today, agentId = 'swing'}) {
  const isOther = (id, l) => doubles.some(d => d.type === 'different' && d.orderId === id && d.adjustmentId === l.id);
  const excused = new Set(lines.flatMap(l => (l.notFor || []).filter(id => !isOther(id, l))));
  const units = new Map();
  lines.filter(l => l.orderId).forEach(l => units.set(l.orderId, (units.get(l.orderId) || 0n) + parseQty(l.qty)));
  const has = id => units.get(id) || 0n;
  const isShort = (id, qty) => {
    const want = unitsOrNull(qty);
    return want === null || want > has(id);
  };
  const listed = new Set(open.map(o => o.id));
  const fromOpen = open.filter(o => isShort(o.id, o.filled_qty));
  const lagging = sync && Array.isArray(sync.laggingOrders) ? sync.laggingOrders : [];
  const known = lagging.filter(o => isAgentOrder(o, agentId));
  const gone = known.filter(o => !listed.has(o.id)).filter((o) => {
    if(!FINAL_STATUSES.has(o.status)) {
      return isShort(o.id, o.qty);
    }
    if(unitsOrNull(o.filled_qty) === null) {
      // Nothing was filled by a rejected order; for another, an adjustment in the ledger settles it.
      return o.status !== 'rejected' && has(o.id) === 0n;
    }
    return isShort(o.id, o.filled_qty);
  });
  const knownIds = new Set(known.map(o => o.id));
  const lastSync = Date.parse(sync && sync.lastSyncAt);
  const isLater = r => (Number.isNaN(lastSync) ? etDate(new Date(r.ts)) === today : Date.parse(r.ts) > lastSync);
  const sent = submitted.filter(r => isLater(r) && !listed.has(r.orderId) && !knownIds.has(r.orderId)
    && isShort(r.orderId, String(r.qty)));
  const msOf = v => (typeof v === 'string' ? Date.parse(v) : NaN);
  // What the last sync knew had filled beyond the ledger is older than that sync: its run should have booked it.
  const sawShort = id => known.some((o) => {
    const filled = unitsOrNull(o.filled_qty);
    return o.id === id && filled !== null && filled > has(id);
  });
  const timed = [
    ...fromOpen.map(o => [o, msOf(o.updated_at), sawShort(o.id)]),
    ...gone.map((o) => {
      const isSeen = sawShort(o.id);
      return [o, FINAL_STATUSES.has(o.status) || isSeen ? msOf(o.submitted_at) : lastSync, isSeen];
    }),
    ...sent.map(r => [r, msOf(r.ts), false]),
  ];
  return timed.filter(([x]) => !excused.has(x.orderId || x.id)).map(([x, atMs, isSeen]) => ({
    symbol: typeof x.symbol === 'string' ? x.symbol : 'an unknown symbol',
    atMs,
    isSeen: isSeen || FINAL_STATUSES.has(x.status),
  }));
}

/**
 * @description The symbols of unbookedOrders, sorted.
 * @param {Object[]} orders unbookedOrders's.
 * @returns {string[]} symbols
 */
const symbolsOf = orders => [...new Set(orders.map(o => o.symbol))].sort();

/**
 * @description What the last real run's account check found, among everybody's symbols.
 * @param {Object} journals Journal-day cache.
 * @param {string} logDir Journal directory.
 * @param {string} today ET date.
 * @returns {Object|null} symbol -> status; null when no run of the last week says. A dry run's account may be a fixture.
 */
function lastDisputes(journals, logDir, today) {
  for(const day of lastDays(today, RUN_LOOKBACK_DAYS)) {
    const records = journalDay(journals, logDir, day);
    const dry = new Set(records.filter(r => RUN_STARTS.has(r.event) && r.mode !== 'paper').map(r => r.cycleId));
    const notes = records.filter(r => r.event === 'attribution' && !dry.has(r.cycleId));
    const last = notes[notes.length - 1];
    if(last) {
      return last.disputed && typeof last.disputed === 'object' ? last.disputed : {};
    }
  }
  return null;
}

/**
 * @description Symbols an agent has anything to do with: in its ledger, cost basis or plan. Another symbol in its journal is
 *   the other agent's or the owner's.
 * @param {Object} books From readBooks.
 * @param {Object|null} plan Plan.
 * @returns {Set<string>} symbols
 */
const swingSymbols = (books, plan) => new Set([
  ...books.lines.map(l => l.symbol), ...Object.keys(books.book), ...(plan ? plan.entries : []).map(e => e.symbol),
]);

/**
 * @description Whether a symbol is the agent's (swing's by default), for the activity feed: in its books or its plan.
 * @param {Object} cache State cache.
 * @param {string} stateDir State directory.
 * @param {string} [agentId] Whose books they are.
 * @returns {Function} symbol => boolean
 */
function ourSymbols(cache, stateDir, agentId = 'swing') {
  const symbols = swingSymbols(readBooks(cache, stateDir, agentId), readPlan(cache, stateDir).plan);
  return symbol => symbols.has(symbol);
}

/**
 * @description An agent's sleeve, unknown (with the reasons) while the books have a problem or fills are not booked yet; and
 *   the sleeve as of its last run (its books as they are, without the fills not booked yet).
 * @param {Object} p {books, positions (by the ledger), open, disputed, unbooked}.
 * @returns {{sleeve: Object, asOfLastRun: Object}} computeSleeve results
 */
function sleeveOf({books, positions, open, disputed, unbooked}) {
  const sleeve = computeSleeve({sleeve: books.record, book: books.book, positions, openOrders: open, disputed});
  let {reasons} = sleeve;
  if(books.problem && (books.isPartial || !reasons.length)) {
    reasons = [books.problem];
  }
  const unknown = list => (list.length
    ? {...sleeve, known: false, reasons: list, cashUsd: null, equityUsd: null} : sleeve);
  const asOfLastRun = unknown(reasons);
  if(!books.problem && unbooked.length) {
    return {sleeve: unknown([...reasons, `fills not in the ledger yet: ${unbooked.join(', ')}`]), asOfLastRun};
  }
  return {sleeve: asOfLastRun, asOfLastRun};
}

/**
 * @description The owner's decisions about possible double counts; none when they cannot be read (runs stop then).
 * @param {string} stateDir State directory.
 * @returns {Object[]} lines (see ledger-drops.js)
 */
function readDoubles(stateDir) {
  try {
    return [...readDecisions(stateDir).doubles.values()];
  } catch(err) {
    return [];
  }
}

/**
 * @description An agent's part of the account.
 * @param {Object} p
 * @param {string} [p.agentId] 'swing' (default) or 'day'.
 * @param {Object} p.cache State cache.
 * @param {Object} p.journals Journal-day cache.
 * @param {string} p.stateDir The agent's state directory.
 * @param {string} p.logDir The agent's journal directory.
 * @param {string} p.today ET date.
 * @param {*} p.alpacaPositions Alpaca's positions, for their prices.
 * @param {*} [p.openOrders] Alpaca's open orders. Without them only the positions are usable.
 * @returns {Object} {books, positions, problem (why the figures of the positions are unknown, or null), sleeve,
 *   unknownReason (why the sleeve is unknown, or null), disputed (symbol -> status of the agent's symbols, or null), heldBack
 *   (count, or null), open (the agent's open orders), unbooked (symbols whose fills the ledger does not have yet), unbookedAt
 *   (unbookedOrders'), openKnown (whether its open orders were read: without them a resting order is taken as
 *   unbooked), sleeveAsOfLastRun (the sleeve without those fills), lastSyncAt (of order-agent.json, or
 *   null)}
 */
function readAgent({agentId = 'swing', cache, journals, stateDir, logDir, today, alpacaPositions, openOrders}) {
  const books = readBooks(cache, stateDir, agentId);
  const {ledger, shown} = ownPositions(books, alpacaPositions, today);
  const open = (Array.isArray(openOrders) ? openOrders : []).filter(o => isAgentOrder(o, agentId));
  const sync = readSyncState(cache, stateDir);
  const submitted = submittedSince(journals, logDir, lastDays(today, RUN_LOOKBACK_DAYS).pop(), today, agentId);
  const doubles = readDoubles(stateDir);
  const unbookedAt = books.problem ? []
    : unbookedOrders({lines: books.lines, doubles, open, sync, submitted, today, agentId});
  const unbooked = symbolsOf(unbookedAt);
  const all = lastDisputes(journals, logDir, today);
  const ours = swingSymbols(books, readPlan(cache, stateDir).plan);
  const disputed = all && Object.fromEntries(Object.entries(all).filter(([symbol]) => ours.has(symbol)));
  const {sleeve, asOfLastRun} = sleeveOf({books, positions: ledger, open, disputed: disputed || {}, unbooked});
  return {
    books,
    positions: shown,
    problem: books.problem,
    sleeve,
    unknownReason: sleeve.known ? null : books.problem || sleeve.reasons.join('; '),
    disputed,
    heldBack: sync && Array.isArray(sync.heldBack) ? sync.heldBack.length : null,
    open,
    unbooked,
    unbookedAt,
    openKnown: Array.isArray(openOrders),
    sleeveAsOfLastRun: asOfLastRun,
    lastSyncAt: sync && typeof sync.lastSyncAt === 'string' ? sync.lastSyncAt : null,
  };
}

/**
 * @description Swing's part of the account. See readAgent.
 * @param {Object} p See readAgent (without agentId).
 * @returns {Object} readAgent's result
 */
const readSwing = p => readAgent({...p, agentId: 'swing'});

/**
 * @description Distinct symbols swing set out to buy since Monday 00:00 ET, as the gate counts them: its orders (from its
 *   journal) and fills (from its ledger), without buys that a sell had cancelled before they filled anything.
 * @param {Object} p {books, journals, stateDir, dayStateDir (or null), logDir, weekStart, today}.
 * @returns {{count: (number|null), symbols: string[], unknownReason: (string|null)}} count is null when the books have a
 *   problem: what filled cannot be known
 */
function buysThisWeek({books, journals, stateDir, dayStateDir, logDir, weekStart, today}) {
  if(books.problem) {
    return {count: null, symbols: [], unknownReason: books.problem};
  }
  const dirs = [stateDir, dayStateDir].filter(d => d && fs.existsSync(d));
  // Either agent may have cancelled them; only swing's own order ids are looked for.
  const cancels = dirs.flatMap(dir => readConflictCancels(dir, QUIET).cancels.filter(c => c.doneAt));
  const cancelled = new Set(cancels.map(c => c.orderId));
  const orders = submittedSince(journals, logDir, weekStart, today)
    .filter(r => r.side === 'buy' && typeof r.symbol === 'string' && !cancelled.has(r.orderId));
  // What a cancelled one filled all the same counts here.
  const fills = books.lines.filter(l => l.type === 'fill' && l.side === 'buy' && etDate(new Date(l.time)) >= weekStart);
  const symbols = [...new Set([...orders, ...fills].map(x => x.symbol))].sort();
  return {count: symbols.length, symbols, unknownReason: null};
}

module.exports = {readAgent, withBooking, readSwing, buysThisWeek, ourSymbols, isAgentOrder, isSwingOrder};
