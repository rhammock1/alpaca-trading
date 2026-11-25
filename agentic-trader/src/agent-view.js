/*
 * One agent's view of the shared Alpaca PAPER account.
 *
 * Two agents (order prefixes swg- and day-) and the owner trade one account and may hold the same stock, so Alpaca's own
 * positions cannot say who owns what. A view answers the broker's read methods for one agent only:
 *
 * - orders and open orders are those whose client_order_id has the agent's prefix;
 * - fills are those of the agent's orders (attribution, below), kept in state/ledger.jsonl (see lots.js);
 * - positions are built from that ledger, never from Alpaca's quantities. Alpaca supplies only the price, and a cap on
 *   what is sellable.
 *
 * sync({persist}) reads the new fills. Every read that depends on them throws until it has completed in this instance, and
 * again after it fails. Only sync({persist: true}) writes (the ledger and state/order-agent.json), and submitOrder, which
 * records the order's plan entry in state/order-plan.json before it is sent. Reads never write, and persist false writes
 * nothing. The journal belongs to the caller and is written either way.
 *
 * Attribution: an order's agent comes from its client_order_id, from the order lists (which sync reads first), else from
 * getOrder, at most 20 lookups per sync, none after 3 failures in a row, and bounded in time (deadline.js). Only a
 * definitive answer is remembered ('swing', 'day' or 'none'), and it is saved as it comes. A fill whose order cannot be
 * read, or that is malformed, is held back: it is in no ledger and no position, it is listed by heldBackFills() so callers
 * can stop buying its symbol, and it is kept in the cache and tried again every sync, however old it gets.
 *
 * Alpaca publishes a fill's activity some time after the fill. What this agent's orders say has filled but the ledger does
 * not have yet (lagging()) is not sellable again, and is not a discrepancy (account-check.js).
 *
 * That lasts until the ledger covers it, however long: such orders are kept in the cache, and an adjustment that names the
 * order (orderId) covers it too.
 *
 * state/order-agent.json: {[order id]: 'swing'|'day'|'none'} plus reserved keys: lastSyncAt (last successful sync),
 * ledger (fingerprint of the ledger then), heldBack, laggingOrders, dropped (from before ledger-drops.js; moved there),
 * oldCursor (where reading old history goes on) and answeredOn (the day each order not in the ledger was first answered
 * about). An answer is forgotten after 400 days, unless the order has an open lot, lags, or has a fill that is held back: what
 * is seen again is learnt again. A ledger that lost or changed lines since, or is missing, and a cache
 * that cannot be read, make sync read every fill since the sleeve started.
 *
 * What the owner decided about held-back fills and orders is kept apart (ledger-drops.js), so that losing the cache forgets
 * none of it. Decisions that shares of an order are an adjustment's add up, each for a quantity; while that adjustment has
 * units left, more that the order fills is held back and asked about again, never booked beside it.
 */

const fs = require('fs');
const path = require('path');
const {agentOfClientOrderId, assertKnownAgent, getAgent} = require('./agents');
const {BrokerError, NotSentError} = require('./broker');
const {isGateApproved} = require('./risk-gate');
const {deadlinesFor, withDeadline} = require('./deadline');
const {startAll} = require('./start-all');
const {redactClip} = require('./journal');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {AVG_COST_TOLERANCE, costBasisDiffs} = require('./ledger-agreement');
const {appendDecisions, readDecisions} = require('./ledger-drops');
const {holdingsOf, readFacts} = require('./holdings');
const {loadOrderPlans, recordOrderPlan, readOrderPlans} = require('./order-plan');
const {etMidnight} = require('./time');
const {
  LEDGER_FILE, appendLines, createLedger, exitReasonOf, fingerprint, formatQty, isSymbol, loadLedger, orderedLines,
  parsePrice, parseQty, parseTime, summarize, valueOf,
} = require('./lots');

const CACHE_FILE = 'order-agent.json';
// Reserved keys in the cache file, beside the order ids (which are UUIDs).
const RESERVED_KEYS = new Set([
  'lastSyncAt', 'ledger', 'heldBack', 'laggingOrders', 'dropped', 'oldCursor', 'answeredOn',
]);
const OWNERS = new Set(['swing', 'day', 'none']);
const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 5;
const RESYNC_DAYS = 1;
// Orders are read from this much before the fills: an order may be older than its fill.
const ORDER_LEAD_MS = DAY_MS;
// History is read in windows, split further when one holds more rows than the broker pages through.
const WINDOW_MS = 30 * DAY_MS;
const MIN_WINDOW_MS = 10;
// Windows overlap, because both of their ends are exclusive.
const WINDOW_OVERLAP_MS = 1;
// All orders are day orders, so an order fills within this long of being submitted (a long weekend included).
const ORDER_LIFE_MS = 5 * DAY_MS;
// How long a fill whose order cannot be found counts as possibly ours without any other evidence, and how long a filled
// order may go without its fills before it is journaled.
const GRACE_MS = DAY_MS;
// Most separate stretches of old history read per sync, beyond the routine lookback.
const MAX_OLD_RANGES = 10;
// How far past an empty stretch the orders are read on for the first one after it.
const MAX_FORWARD_WINDOWS = 14;
// Answers about older orders are forgotten.
const KEEP_ANSWERS_MS = 400 * DAY_MS;
const MAX_LOOKUPS = 20;
const MAX_FAILURES_IN_A_ROW = 3;
const NS_PER_MS = 1000000n;
// What is kept of an order whose fills have not all reached the ledger.
const ORDER_FIELDS = ['id', 'client_order_id', 'side', 'symbol', 'qty', 'filled_qty', 'status', 'submitted_at'];
const TERMINAL_ORDER_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced']);
const NO_CURSOR = Object.freeze({fills: null, orders: null});
const NO_JOURNAL = Object.freeze({write() {}});

/**
 * @description True for a non-empty string.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isText = v => typeof v === 'string' && v !== '';

/**
 * @description The UTC day of an instant.
 * @param {number} ms Instant.
 * @returns {string} YYYY-MM-DD
 */
const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

/**
 * @description Short, redacted text of an untrusted value, for the journal. Never throws.
 * @param {*} v Value.
 * @returns {string} text
 */
function clip(v) {
  try {
    return redactClip(typeof v === 'string' ? v : JSON.stringify(v), 120);
  } catch(err) {
    return typeof v;
  }
}

/**
 * @description Parses a quantity, or null when it is malformed.
 * @param {*} v Quantity.
 * @returns {bigint|null} units
 */
function unitsOrNull(v) {
  try {
    return parseQty(v);
  } catch(err) {
    return null;
  }
}

/**
 * @description The order kind in an agent's client order id (`<prefix><cycle>-<kind>-<n>`).
 * @param {string|null} clientOrderId Client order id.
 * @returns {string|null} kind, or null when it has none
 */
function kindOf(clientOrderId) {
  const m = agentOfClientOrderId(clientOrderId) && /^[a-z]+-.+-([a-z_]+)-\d+$/.exec(clientOrderId);
  return m ? m[1] : null;
}

/**
 * @description Reads one FILL activity.
 * @param {*} raw Activity, untrusted.
 * @returns {Object} {raw, fillId, orderId, symbol, side, units, price, time, at, error}: each field null when unusable;
 *   error says what is wrong, null when the whole activity is usable; units (1e-9 shares) and at (ns) are bigints
 */
function parseActivity(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const out = {
    raw,
    fillId: isText(f.id) ? f.id : null,
    // The cache's own keys can never be order ids.
    orderId: isText(f.order_id) && !RESERVED_KEYS.has(f.order_id) ? f.order_id : null,
    symbol: isSymbol(f.symbol) ? f.symbol : null,
    side: f.side === 'buy' || f.side === 'sell' ? f.side : null,
    units: unitsOrNull(f.qty) || null,
    price: null,
    time: null,
    at: null,
    error: null,
  };
  try {
    out.price = parsePrice(f.price) > 0n ? f.price : null;
  } catch(err) {
    // stays null
  }
  try {
    out.at = parseTime(f.transaction_time);
    out.time = f.transaction_time;
  } catch(err) {
    // stays null
  }
  const missing = ['fillId', 'orderId', 'symbol', 'side', 'units', 'price', 'time'].filter(k => out[k] === null);
  out.error = missing.length ? `malformed activity: ${missing.join(', ')}` : null;
  return out;
}

/**
 * @description One text for everything a fill says, to compare repeats of one id.
 * @param {Object} f Parsed activity.
 * @returns {string} comparable text
 */
const fillText = f => [f.orderId, f.symbol, f.side, f.units, f.price && parsePrice(f.price), f.at, f.error].join('|');

/**
 * @description Marks an activity as one of several that share an id and differ.
 * @param {Object} f Parsed activity, changed.
 */
function markConflict(f) {
  f.isConflict = true;
  f.error = 'activities with the same id differ';
}

/**
 * @description The identity of an activity: its id, else its text.
 * @param {Object} f Parsed activity.
 * @returns {string} key
 */
function activityKey(f) {
  if(f.fillId !== null) {
    return `id ${f.fillId}`;
  }
  try {
    return `row ${JSON.stringify(f.raw)}`;
  } catch(err) {
    return `row ${typeof f.raw}`;
  }
}

/**
 * @description Orders activities by (time, id). Unreadable times and ids come first; they are all held back.
 * @param {Object} a Parsed activity.
 * @param {Object} b Parsed activity.
 * @returns {number} sort order
 */
function compareActivities(a, b) {
  if(a.at !== b.at) {
    return (a.at || 0n) < (b.at || 0n) ? -1 : 1;
  }
  const [x, y] = [a.fillId || '', b.fillId || ''];
  return x < y ? -1 : Number(x > y);
}

/**
 * @description Parses activities, in (time, id) order, each once. Copies of one id that differ are marked as conflicts.
 * @param {*} rows Activities, untrusted.
 * @returns {Object[]} parsed activities
 */
function parseActivities(rows) {
  if(!Array.isArray(rows)) {
    throw new Error('unexpected activities response');
  }
  const byKey = new Map();
  for(const raw of rows) {
    const f = parseActivity(raw);
    const key = activityKey(f);
    const first = byKey.get(key);
    if(!first) {
      byKey.set(key, f);
    } else if(fillText(first) !== fillText(f)) {
      first.isConflict = true;
    }
  }
  const out = [...byKey.values()];
  out.filter(f => f.isConflict).forEach(markConflict);
  return out.sort(compareActivities);
}

/**
 * @description Reads a date range in windows, so its length never matters. A window with more rows than the broker pages
 *   through (code TOO_MANY_ROWS) is split.
 * @param {Function} read Called with (after, until), both Dates and exclusive; until is undefined for the last window.
 * @param {number} sinceMs Start.
 * @param {number} nowMs Clock reading.
 * @param {number|null} [untilMs] End; null reads to the present.
 * @returns {Promise<Array>} rows, some of them more than once
 */
async function readWindows(read, sinceMs, nowMs, untilMs = null) {
  const windows = [];
  let from = sinceMs;
  while(from + WINDOW_MS < (untilMs === null ? nowMs : untilMs)) {
    windows.push([from, from + WINDOW_MS]);
    from += WINDOW_MS - WINDOW_OVERLAP_MS;
  }
  windows.push([from, untilMs]);
  const out = [];
  while(windows.length) {
    const [start, end] = windows.shift();
    try {
      // eslint-disable-next-line no-await-in-loop
      const rows = await read(new Date(start), end === null ? undefined : new Date(end));
      if(!Array.isArray(rows)) {
        throw new Error('unexpected response: not a list');
      }
      // Not push(...rows): a window may hold more rows than a call takes arguments.
      rows.forEach(r => out.push(r));
    } catch(err) {
      const length = (end === null ? nowMs : end) - start;
      if(!err || err.code !== 'TOO_MANY_ROWS' || length < MIN_WINDOW_MS) {
        throw err;
      }
      const middle = start + Math.floor(length / 2);
      windows.unshift([start, middle], [middle - WINDOW_OVERLAP_MS, end]);
    }
  }
  return out;
}

/**
 * @description Splits a stretch of time into windows that overlap by WINDOW_OVERLAP_MS.
 * @param {number} start Start in ms.
 * @param {number} end End in ms.
 * @returns {number[][]} [start, end] in ms, none longer than WINDOW_MS
 */
function splitRange(start, end) {
  const out = [];
  for(let from = start; from < end; from += WINDOW_MS - WINDOW_OVERLAP_MS) {
    out.push([from, Math.min(from + WINDOW_MS, end)]);
  }
  return out;
}

/**
 * @description Merges overlapping stretches of time, as long as the result is no longer than WINDOW_MS. Every stretch
 *   given (if no longer than that) lies wholly within one of the results.
 * @param {number[][]} ranges [start, end] in ms.
 * @returns {number[][]} oldest first
 */
function mergeRanges(ranges) {
  const out = [];
  for(const [start, end] of [...ranges].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = out[out.length - 1];
    const merged = last ? Math.max(last[1], end) : null;
    if(last && start <= last[1] && merged - last[0] <= WINDOW_MS) {
      last[1] = merged;
    } else {
      out.push([start, end]);
    }
  }
  return out;
}

/**
 * @description The stretches to read now: at most MAX_OLD_RANGES, starting after the one read last and going round.
 * @param {number[][]} ranges [start, end] in ms.
 * @param {number|null} cursor Start of the stretch read last.
 * @returns {number[][]} stretches
 */
function takeTurns(ranges, cursor) {
  const all = mergeRanges(ranges);
  const later = cursor === null ? -1 : all.findIndex(r => r[0] > cursor);
  const first = Math.max(later, 0);
  return [...all.slice(first), ...all.slice(0, first)].slice(0, MAX_OLD_RANGES);
}

/**
 * @description Remembers which agent placed each order, for one agent's view.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {Object} p.journal Journal.
 * @param {Function} [p.onOrder] Called with every usable order.
 * @param {Object} p.deadlines {lookupMs, lookupTotalMs}: one lookup, and all of them since reset.
 * @returns {Object} {answers (Map of order id -> 'swing'|'day'|'none'), clientOrderIds (Map), learn, note, lookUp, reset,
 *   tried (Set of order ids looked up since reset), failed (Map of order id -> why), gone (Set of order ids Alpaca said 404
 *   about since reset)}
 */
function createAttribution({broker, journal, onOrder = () => {}, deadlines = deadlinesFor()}) {
  const answers = new Map();
  const clientOrderIds = new Map();
  const failed = new Map();
  const tried = new Set();
  const gone = new Set(); // Alpaca said 404
  // Separate limits for re-reading open orders and for attributing fills, so neither uses up the other's.
  const budgets = {fills: {lookups: 0, failuresInARow: 0}, refresh: {lookups: 0, failuresInARow: 0}};
  let until = Date.now() + deadlines.lookupTotalMs;

  /**
   * @description Learns from an order. Only an order with both ids says anything.
   * @param {*} o Order, untrusted.
   * @returns {string|null} 'swing', 'day' or 'none'; null when the order is malformed
   */
  const learn = (o) => {
    const usable = !!o && typeof o === 'object' && isText(o.id) && !RESERVED_KEYS.has(o.id) && isText(o.client_order_id);
    if(!usable) {
      return null;
    }
    if(!answers.has(o.id)) {
      answers.set(o.id, agentOfClientOrderId(o.client_order_id) || 'none');
    }
    clientOrderIds.set(o.id, o.client_order_id);
    return answers.get(o.id);
  };

  /**
   * @description Learns from a list of orders. Malformed ones are journaled and left out.
   * @param {*} orders Orders, untrusted.
   * @returns {Object[]} the usable orders
   */
  const note = (orders) => {
    if(!Array.isArray(orders)) {
      throw new Error('unexpected orders response');
    }
    return orders.filter((o) => {
      const isUsable = learn(o) !== null;
      if(isUsable) {
        onOrder(o);
      } else {
        journal.write('order_malformed', {order: clip(o)});
      }
      return isUsable;
    });
  };

  /**
   * @description Looks an order up, once per reset and within the lookup limits. Never throws: what went wrong is in
   *   `failed`.
   * @param {string} orderId Order id.
   * @param {string} [purpose] Whose limits: 'fills' or 'refresh'.
   * @returns {Promise<boolean>} whether it was read now
   */
  const lookUp = async (orderId, purpose = 'fills') => {
    const budget = budgets[purpose];
    if(tried.has(orderId)) {
      return false;
    }
    const left = until - Date.now();
    if(budget.lookups >= MAX_LOOKUPS || budget.failuresInARow >= MAX_FAILURES_IN_A_ROW || left <= 0) {
      failed.set(orderId, 'order not looked up: too many lookups or failures in this run');
      return false;
    }
    tried.add(orderId);
    budget.lookups += 1;
    let why = 'order lookup returned no usable order';
    try {
      const ms = Math.min(deadlines.lookupMs, left);
      const {expired, value: o} = await withDeadline(ms, 0, () => broker.getOrder(orderId));
      if(expired) {
        throw new Error('timed out');
      }
      // An answer about any other order says nothing about this one.
      if(o && o.id === orderId && learn(o) !== null) {
        onOrder(o);
        failed.delete(orderId);
        budget.failuresInARow = 0;
        return true;
      }
    } catch(err) {
      why = `order lookup failed: ${clip(String(err && err.message))}`;
      if(err instanceof BrokerError && err.status === 404) {
        gone.add(orderId);
      }
    }
    failed.set(orderId, why);
    budget.failuresInARow += 1;
    return false;
  };

  /**
   * @description Allows lookups again.
   */
  const reset = () => {
    failed.clear();
    tried.clear();
    gone.clear();
    Object.values(budgets).forEach(b => Object.assign(b, {lookups: 0, failuresInARow: 0}));
    until = Date.now() + deadlines.lookupTotalMs;
  };
  return {answers, clientOrderIds, learn, note, lookUp, reset, tried, failed, gone};
}

/**
 * @description Sorts parsed activities by owner, from what is known. Looks nothing up.
 * @param {Object[]} fills Parsed activities.
 * @param {Object} attribution From createAttribution.
 * @param {string} agentId The view's agent.
 * @returns {{own: Object[], none: Object[], heldBack: Object[]}} own: this agent's; none: neither agent's; heldBack:
 *   malformed or unattributable, each with owner (null when unknown) and reason
 */
function classifyFills(fills, attribution, agentId) {
  const out = {own: [], none: [], heldBack: []};
  for(const f of fills) {
    const owner = (f.orderId && attribution.answers.get(f.orderId)) || null;
    if(f.error || !owner) {
      out.heldBack.push({...f, owner, reason: f.error || attribution.failed.get(f.orderId) || 'order not looked up'});
    } else if(owner === agentId) {
      out.own.push(f);
    } else if(owner === 'none') {
      out.none.push(f);
    }
  }
  return out;
}

/**
 * @description Looks up the orders of fills that cannot be attributed, or (own) described, without it.
 * @param {Object} p
 * @param {Object[]} p.fills Parsed activities, most important first.
 * @param {Object} p.attribution From createAttribution.
 * @param {string} p.agentId The view's agent.
 * @param {Function} [p.isSettled] True for an own malformed fill that a lookup would tell nothing new about.
 * @param {Function} [p.onAnswer] Called after each order read.
 */
async function lookUpOrders({fills, attribution, agentId, isSettled = () => true, onAnswer = () => {}}) {
  const {answers, clientOrderIds, lookUp} = attribution;
  for(const f of fills) {
    const owner = answers.get(f.orderId);
    const isEnough = owner && (owner !== agentId || (clientOrderIds.has(f.orderId) && (!f.error || isSettled(f))));
    // eslint-disable-next-line no-await-in-loop
    if(f.orderId && !isEnough && await lookUp(f.orderId)) {
      onAnswer();
    }
  }
}

/**
 * @description The ledger line of one of an agent's fills.
 * @param {Object} f Parsed activity.
 * @param {string} agentId Agent id.
 * @param {Object} attribution From createAttribution.
 * @param {Map<string, Object>} [plans] Order-plan records (order-plan.js): neither the fill nor the order carries its plan
 *   entry. planEntryId is null without one.
 * @returns {Object} ledger line
 */
function lineOf(f, agentId, attribution, plans = new Map()) {
  const clientOrderId = attribution.clientOrderIds.get(f.orderId) || null;
  const record = plans.get(clientOrderId);
  return {
    v: 1,
    type: 'fill',
    fillId: f.fillId,
    orderId: f.orderId,
    clientOrderId,
    agent: agentId,
    symbol: f.symbol,
    side: f.side,
    qty: f.raw.qty,
    price: f.price,
    time: f.time,
    planEntryId: record ? record.planEntryId : null,
    kind: record ? record.kind : kindOf(clientOrderId),
    ...f.side === 'sell' ? exitReasonOf(record) : {},
  };
}

/**
 * @description Runs a write of a sync's. Its failure is marked (isSaveFailure): the same sync can still be made in memory.
 * @param {Function} write Write.
 */
function saving(write) {
  try {
    write();
  } catch(err) {
    throw Object.assign(err, {isSaveFailure: true});
  }
}

/**
 * @description The instant a sleeve's first day starts (00:00 New York time).
 * @param {string} startDate YYYY-MM-DD.
 * @returns {Date} instant
 */
const sleeveFloor = startDate => etMidnight(new Date(`${startDate}T12:00:00.000Z`));

/**
 * @description The instant a sync reads back to at most: the sleeve's start; today when it has not started. Without a
 *   readable cost-basis.json, the day of the ledger's first line. Throws when there is no ledger but there may be positions.
 * @param {Object} p
 * @param {string} p.stateDir State directory.
 * @param {boolean} p.hasLedger Whether ledger.jsonl exists.
 * @param {Object[]} p.lines Its lines.
 * @param {Date} p.now Clock reading.
 * @returns {Date} instant
 */
function syncFloor({stateDir, hasLedger, lines, now}) {
  let loaded = null;
  let error = null;
  try {
    loaded = loadSleeve(stateDir);
  } catch(err) {
    error = err;
  }
  if(!hasLedger && error) {
    throw new Error(`${LEDGER_FILE} is missing and ${clip(error.message)}`);
  }
  if(!hasLedger && loaded && Object.keys(loaded.book).length) {
    throw new Error(`${LEDGER_FILE} is missing although cost-basis.json has positions: `
      + 'run the ledger migration (cli.js ledger migrate) first');
  }
  if(loaded && loaded.sleeve) {
    return sleeveFloor(loaded.sleeve.startDate);
  }
  const first = error ? orderedLines(lines)[0] : null;
  return etMidnight(first ? new Date(Number(parseTime(first.time) / NS_PER_MS)) : now);
}

/**
 * @description True unless a parsed activity is from before an instant (an unreadable time never is).
 * @param {Date} floor Instant.
 * @returns {Function} filter
 */
const notBefore = floor => f => f.at === null || f.at >= BigInt(floor.getTime()) * NS_PER_MS;

/**
 * @description When orders were first answered about, as the cache has it. What is not a day says nothing.
 * @param {*} raw The cache's answeredOn, untrusted.
 * @returns {Map<string, string>} order id -> YYYY-MM-DD
 */
function readAnsweredOn(raw) {
  const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : [];
  return new Map(entries.filter(([, v]) => /^\d{4}-\d{2}-\d{2}$/.test(v)));
}

/**
 * @description Reads the attribution cache. Anything malformed discards all of it (it can be rebuilt by looking up again
 *   from the sleeve start), journaled.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {Object} cache {answers (Map of order id -> owner), lastSyncMs (null when unknown), ledger (its fingerprint then,
 *   or null), heldBack ({row, isConflict, isNotOurs}), laggingOrders (Alpaca orders, the fields of ORDER_FIELDS),
 *   dropped ({key, reason, at}), oldCursor ({fills, orders}: start in ms of the old stretch read last, or null),
 *   answeredOn (Map of order id -> day)}
 */
function readCache(stateDir, journal) {
  const empty = {answers: new Map(), lastSyncMs: null, ledger: null, heldBack: [], laggingOrders: [], dropped: []};
  empty.oldCursor = {...NO_CURSOR};
  empty.answeredOn = new Map();
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, CACHE_FILE), 'utf8');
  } catch(err) {
    if(err.code === 'ENOENT') {
      return empty;
    }
    throw err;
  }
  try {
    const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
    const check = (ok, why) => {
      if(!ok) {
        throw new Error(why);
      }
    };
    const raw = JSON.parse(text);
    check(isObject(raw), 'not an object');
    const {lastSyncAt, ledger = null, heldBack = [], laggingOrders = [], dropped = [], oldCursor = NO_CURSOR} = raw;
    const answers = new Map(Object.entries(raw).filter(([k]) => !RESERVED_KEYS.has(k)));
    check([...answers.values()].every(v => OWNERS.has(v)), 'unknown agent');
    check(ledger === null || (isObject(ledger) && Number.isInteger(ledger.lines) && ledger.lines >= 0
      && typeof ledger.sha256 === 'string'), 'malformed ledger fingerprint');
    check(Array.isArray(heldBack) && heldBack.every(h => isObject(h) && isObject(h.row)), 'malformed held-back fills');
    const lastSyncMs = lastSyncAt === undefined ? null : Number(parseTime(lastSyncAt) / NS_PER_MS);
    check(
      Array.isArray(laggingOrders)
        && laggingOrders.every(o => isObject(o) && isText(o.id) && isText(o.client_order_id)),
      'malformed lagging orders',
    );
    check(Array.isArray(dropped) && dropped.every(d => isObject(d) && isText(d.key)), 'malformed dropped fills');
    const isCursor = v => v === null || Number.isFinite(v);
    check(isObject(oldCursor) && isCursor(oldCursor.fills) && isCursor(oldCursor.orders), 'malformed cursor');
    const rows = heldBack.map(h => ({row: h.row, isConflict: h.isConflict === true, isNotOurs: h.isNotOurs === true}));
    const {fills, orders} = oldCursor;
    const answeredOn = readAnsweredOn(raw.answeredOn);
    const kept = {heldBack: rows, laggingOrders, dropped, oldCursor: {fills, orders}};
    return {answers, answeredOn, lastSyncMs, ledger, ...kept};
  } catch(err) {
    journal.write('order_agent_cache_unreadable', {error: clip(err.message)});
    return empty;
  }
}

/**
 * @description Writes the attribution cache atomically.
 * @param {string} stateDir State directory.
 * @param {Object} cache As readCache returns it.
 */
function writeCache(stateDir, {answers, lastSyncMs, ledger, answeredOn, ...rest}) {
  const {heldBack, laggingOrders, dropped, oldCursor} = rest;
  const out = Object.fromEntries(answers);
  if(lastSyncMs !== null) {
    out.lastSyncAt = new Date(lastSyncMs).toISOString();
  }
  if(ledger !== null) {
    out.ledger = ledger;
  }
  Object.assign(out, {heldBack, laggingOrders, dropped, oldCursor, answeredOn: Object.fromEntries(answeredOn)});
  fs.mkdirSync(stateDir, {recursive: true});
  writeFileAtomic(path.join(stateDir, CACHE_FILE), `${JSON.stringify(out)}\n`);
}

/**
 * @description The drops-file line of a drop of which only the key is known.
 * @param {{key: string, reason: string, at: string}} d Drop, as the cache kept it.
 * @returns {Object} line (ledger-drops.js)
 */
const dropLine = ({key, reason, at}) => ({
  v: 1,
  type: 'drop',
  key,
  fillId: null,
  orderId: null,
  symbol: null,
  side: null,
  reason: isText(reason) ? reason : 'not recorded',
  at: isText(at) && !Number.isNaN(Date.parse(at)) ? at : new Date(0).toISOString(),
});

/**
 * @description What is in doubt: orders that the owner said an adjustment does not stand for (notFor), and what the owner has
 *   decided about them since (ledger-drops.js 'same' and 'different'). An order and an adjustment stay open, however much of the
 *   order was said to be the adjustment's, until the adjustment has no units left or the owner says the rest are other shares:
 *   whatever the order fills meanwhile may be the adjustment's too.
 * @param {Object[]} lines Ledger lines.
 * @param {Map<string, Object>} doubles The decisions that count, from readDecisions.
 * @returns {{open: Function, same: Function, isOther: Function, mapped: Object[], leftOf: Function, free: Function,
 *   nextPart: Function}} open(order id, {symbol, side}): the adjustments that excluded the order and could still be about the
 *   same shares (a null symbol or side is any); same(order id): the decisions that shares of it are an adjustment's;
 *   isOther(order id, adjustment id): whether the rest of the two was said to be other shares; mapped: adjustment lines that
 *   stand for an order by such decisions, one per decision, for its quantity; leftOf(adjustment): units of it no order has taken;
 *   free({symbol, side}): the adjustments of these with some left; nextPart(order id, adjustment id): the number of the next
 *   decision about the two
 */
function doubtsOf(lines, doubles) {
  const adjustments = new Map(lines.filter(l => l.type === 'adjustment').map(l => [l.id, l]));
  const excluded = new Map();
  adjustments.forEach(l => (l.notFor || []).forEach(id => excluded.set(id, [...excluded.get(id) || [], l])));
  const all = [...doubles.values()];
  const decided = all.filter(d => adjustments.has(d.adjustmentId));
  const sames = decided.filter(d => d.type === 'same');
  const same = id => sames.filter(d => d.orderId === id);
  const isOther = (id, adjustmentId) => decided
    .some(d => d.type === 'different' && d.orderId === id && d.adjustmentId === adjustmentId);
  const leftOf = l => (l.orderId === undefined ? parseQty(l.qty) : 0n)
    - sames.filter(d => d.adjustmentId === l.id).reduce((sum, d) => sum + parseQty(d.qty), 0n);
  const isLike = ({symbol, side}) => l => (symbol === null || l.symbol === symbol)
    && (side === null || l.side === side);
  return {
    same,
    isOther,
    leftOf,
    free: about => [...adjustments.values()].filter(isLike(about)).filter(l => leftOf(l) > 0n),
    open: (id, about) => (excluded.get(id) || []).filter(isLike(about))
      .filter(l => !isOther(id, l.id) && leftOf(l) > 0n),
    nextPart: (id, adjustmentId) => all.filter(d => d.orderId === id && d.adjustmentId === adjustmentId)
      .reduce((most, d) => Math.max(most, d.part || 0), 0) + 1,
    mapped: sames.map(({orderId, adjustmentId, qty}) => ({...adjustments.get(adjustmentId), orderId, qty})),
  };
}

/**
 * @description Net signed quantity per symbol of the fills neither agent placed; null for a symbol that also has a fill
 *   that could not be attributed or read.
 * @param {Object} attributed {none, heldBack} from attributeFills.
 * @returns {Object} {[symbol]: string|null}
 */
function netUnattributed({none, heldBack}) {
  const net = new Map();
  for(const f of none) {
    net.set(f.symbol, (net.get(f.symbol) || 0n) + (f.side === 'buy' ? f.units : -f.units));
  }
  const out = new Map([...net].map(([symbol, units]) => [symbol, formatQty(units)]));
  heldBack.filter(f => f.symbol && (f.owner === null || f.owner === 'none')).forEach(f => out.set(f.symbol, null));
  return Object.fromEntries(out);
}

/**
 * @description Plain decimal text of an average cost.
 * @param {number} n Average cost.
 * @returns {string} never in exponent form
 */
const decimalText = n => (/e/i.test(String(n)) ? n.toFixed(12) : String(n));

/**
 * @description Alpaca's positions by symbol. A malformed row, or a symbol listed twice, is journaled and left out.
 * @param {*} rows Positions, untrusted.
 * @param {Object} journal Journal.
 * @returns {Map<string, Object>} position by symbol
 */
function alpacaPositionsBySymbol(rows, journal) {
  if(!Array.isArray(rows)) {
    throw new Error('unexpected positions response');
  }
  const out = new Map();
  const twice = new Set();
  for(const p of rows) {
    if(!p || !isSymbol(p.symbol)) {
      journal.write('position_malformed', {position: clip(p)});
    } else if(out.has(p.symbol)) {
      twice.add(p.symbol);
    } else {
      out.set(p.symbol, p);
    }
  }
  for(const symbol of twice) {
    journal.write('position_malformed', {symbol, reason: 'listed twice'});
    out.delete(symbol);
  }
  return out;
}

/**
 * @description A position's cost and unrealized P&L, in Alpaca's string formats.
 * @param {bigint} units Own units.
 * @param {number} avg Average cost.
 * @param {string|null} value Market value, null without a price.
 * @returns {{cost_basis: (string|null), unrealized_pl: (string|null), unrealized_plpc: (string|null)}} unrealized figures
 *   are null without a price
 */
function unrealizedFields(units, avg, value) {
  const text = n => (Number.isFinite(n) ? decimalText(Number(n.toFixed(10))) : null);
  const cost = Number(formatQty(units)) * avg;
  const gain = value === null ? NaN : Number(value) - cost;
  return {cost_basis: text(cost), unrealized_pl: text(gain), unrealized_plpc: text(gain / cost)};
}

/**
 * @description True for an error that says Alpaca refused a request: any 4xx but 408 (timeout), 429 (too many) and a resent
 *   order that it already has.
 * @param {*} err Error.
 * @returns {boolean} whether the request certainly did nothing
 */
const isRejection = err => err instanceof BrokerError && err.mayHaveArrived !== true
  && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;

/**
 * @description Creates one agent's view of the account. See the top of this file.
 * @param {Object} p
 * @param {Object} p.broker Broker (PaperBroker, FixtureBroker). Its data is untrusted.
 * @param {Object} p.agent Profile from getAgent.
 * @param {string} p.stateDir The agent's state directory.
 * @param {Object} [p.journal] {write(event, data)}.
 * @param {Function} [p.now] Clock, returns a Date.
 * @param {Object} [p.deadlines] See deadline.js (lookupMs, lookupTotalMs).
 * @param {Function} [p.alert] (key, message): tells the owner at once (order-plan.js).
 * @returns {Object} Frozen view. agentId; the broker's get* methods, with getPositions, getOpenOrders, getOrdersSince and
 *   getFillActivitiesSince narrowed to this agent; mode, patchAccountConfigurations, submitOrder and cancelOrder pass
 *   through; plus sync, book, lots, holdings, setExitFacts, setExitReasons, ledgerFills,
 *   ledgerLines, ledgerSummary, lagging, unbooked, laggingOrders, unattributed, heldBackFills,
 *   droppedFills, releasedOrders, possibleDoubleCounts, doubtfulOrders, checkDouble, settleDouble, inconsistentSymbols, dropHeldBack, checkRelease and releaseOrder.
 */
function createAgentView(options) {
  const {broker, agent, stateDir, journal = NO_JOURNAL, now = () => new Date(), deadlines = deadlinesFor()} = options;
  const {alert = () => {}} = options;
  assertKnownAgent(agent);
  // This agent's orders seen by this view: order id -> {side, symbol, qty, filled (bigints), isFinal, submittedAt (ms), raw};
  // symbol, qty and filled are null when unreadable; raw holds ORDER_FIELDS.
  const orders = new Map();
  // Sells that may have reached Alpaca although no usable answer came back: client order id -> {symbol, units}.
  const unanswered = new Map();
  // Order ids that Alpaca itself answered about in this instance (the others come from the cache), and that its last list of
  // open orders had; and the orders the owner released (ledger-drops.js), by id.
  const seen = new Set();
  let listedOpen = new Set();
  let released = new Map();
  let doubts = doubtsOf([], new Map());
  // Result of the last completed sync; null before it, and after a failed one.
  let synced = null;
  let exitFacts = new Map();
  let exitReasons = new Map();

  /**
   * @description The last sync's result. Throws when there is none.
   * @returns {Object} result
   */
  const requireSync = () => {
    if(!synced) {
      throw new Error(`the ${agent.id} view has not completed a sync`);
    }
    return synced;
  };

  /**
   * @description Remembers what one of this agent's orders has filled and may still fill. Ignores other orders.
   * @param {Object} o Order with both ids; the rest untrusted.
   */
  const trackOrder = (o) => {
    if(agentOfClientOrderId(o.client_order_id) !== agent.id) {
      return;
    }
    unanswered.delete(o.client_order_id);
    const isFinal = TERMINAL_ORDER_STATUSES.has(o.status);
    const filled = unitsOrNull(o.filled_qty);
    const known = orders.get(o.id);
    const isFewer = !!known && known.filled !== null && filled !== null && filled < known.filled;
    if(known && !isFinal && (known.isFinal || isFewer)) {
      return; // an older answer, read later or at the same time
    }
    orders.set(o.id, {
      side: o.side === 'buy' ? 'buy' : 'sell',
      symbol: isSymbol(o.symbol) ? o.symbol : null,
      qty: unitsOrNull(o.qty),
      // A rejected order never traded; an unreadable filled quantity there is none.
      filled: filled === null && o.status === 'rejected' ? 0n : filled,
      isFinal,
      submittedAt: Date.parse(o.submitted_at),
      raw: Object.fromEntries(ORDER_FIELDS.map(k => [k, o[k]])),
    });
  };

  /**
   * @description Remembers an order as Alpaca answered it.
   * @param {Object} o Order with both ids.
   */
  const sawOrder = (o) => {
    seen.add(o.id);
    trackOrder(o);
  };

  const attribution = createAttribution({broker, journal, onOrder: sawOrder, deadlines});

  /**
   * @description Keeps this agent's orders, remembering what they fill.
   * @param {*} list Orders, untrusted.
   * @returns {Object[]} this agent's orders
   */
  const ownOrders = list => attribution.note(list).filter(o => agentOfClientOrderId(o.client_order_id) === agent.id);

  /**
   * @description Keeps this agent's orders of a list of the open ones.
   * @param {*} list Open orders, untrusted.
   * @returns {Object[]} this agent's
   */
  const ownOpenOrders = (list) => {
    const own = ownOrders(list);
    listedOpen = new Set(own.map(o => o.id));
    return own;
  };

  /**
   * @description Whether the owner's release of an order holds: until Alpaca says more about it (that it is open, or what a
   *   finished one filled).
   * @param {string} id Order id.
   * @param {Object} o Tracked order.
   * @returns {boolean} whether it reserves nothing and is missing nothing
   */
  const isReleased = (id, o) => released.has(id) && (!seen.has(id) || (o.isFinal && o.filled === null));

  /**
   * @description Re-reads orders that were open when last seen and are no longer listed as open, and finished ones that
   *   could not be read properly. One that cannot be read stays as it was: a sell stays fully reserved.
   * @param {Object[]} open This agent's open orders.
   */
  const refreshOrders = async (open) => {
    const listed = new Set(open.map(o => o.id));
    const isUnclear = o => o.isFinal && (o.filled === null || o.symbol === null);
    const stale = [...orders].filter(([id, o]) => (o.isFinal ? isUnclear(o) : !listed.has(id)))
      .filter(([id, o]) => !isReleased(id, o)).map(([id]) => id);
    for(const id of stale) {
      // eslint-disable-next-line no-await-in-loop
      if(!await attribution.lookUp(id, 'refresh')) {
        journal.write('order_refresh_failed', {orderId: clip(id), error: clip(attribution.failed.get(id))});
      }
    }
  };

  /**
   * @description Journals held-back fills.
   * @param {Object[]} heldBack Held-back fills.
   */
  const journalHeldBack = heldBack => heldBack.forEach(f => journal.write('fill_held_back', {
    fillId: clip(f.fillId),
    orderId: clip(f.orderId),
    symbol: f.symbol,
    reason: f.reason,
    stopsAllBuys: f.symbol === null,
  }));

  /**
   * @description True for an order whose fills are all from before the ledger starts.
   * @param {Object} o Tracked order.
   * @param {Date} floor Sleeve start.
   * @returns {boolean} whether to ignore it
   */
  const isOld = (o, floor) => o.isFinal && o.submittedAt < floor.getTime();

  /**
   * @description What a ledger has per order id: its fills, and the adjustments that name the order.
   * @param {Object[]} lines Ledger lines.
   * @returns {Map<string, {fills: bigint, adjustments: Object[]}>} units of fills, and adjustment lines
   */
  const unitsByOrder = (lines) => {
    const out = new Map();
    lines.filter(l => l.orderId).forEach((l) => {
      const sum = out.get(l.orderId) || {fills: 0n, adjustments: []};
      out.set(l.orderId, l.type === 'fill'
        ? {...sum, fills: sum.fills + parseQty(l.qty)} : {...sum, adjustments: [...sum.adjustments, l]});
    });
    return out;
  };

  /**
   * @description True when an adjustment can be about an order: the same side, and the same symbol if the order's is known.
   * @param {Object} o Tracked order, or a fill of one.
   * @returns {Function} filter for adjustment lines
   */
  const isAbout = o => l => l.side === o.side && (o.symbol === null || l.symbol === o.symbol);

  /**
   * @description Adjustments in a ledger that name an order and are about it.
   * @param {string} id Order id.
   * @param {Object} o Tracked order, or a fill of one.
   * @param {Map<string, Object>} applied From unitsByOrder.
   * @returns {Object[]} adjustment lines
   */
  const adjustmentsOf = (id, o, applied) => (applied.has(id) ? applied.get(id).adjustments.filter(isAbout(o)) : []);

  /**
   * @description Units of one of this agent's orders that a ledger has.
   * @param {string} id Order id.
   * @param {Object} o Tracked order.
   * @param {Map<string, Object>} applied From unitsByOrder.
   * @returns {bigint} units
   */
  const appliedUnits = (id, o, applied) => adjustmentsOf(id, o, applied)
    .reduce((sum, l) => sum + parseQty(l.qty), applied.has(id) ? applied.get(id).fills : 0n);

  /**
   * @description Units one of this agent's orders has filled that a ledger does not have. An adjustment about it settles a
   *   finished order whose filled quantity cannot be read.
   * @param {string} id Order id.
   * @param {Object} o Tracked order.
   * @param {Map<string, Object>} applied From unitsByOrder.
   * @returns {bigint|null} units, never negative; null when unknown
   */
  const lateUnits = (id, o, applied) => {
    if(o.filled === null) {
      return o.isFinal && adjustmentsOf(id, o, applied).length ? 0n : null;
    }
    const left = o.filled - appliedUnits(id, o, applied);
    return left > 0n ? left : 0n;
  };

  /**
   * @description Whether an order may be an adjustment's shares, for the owner to say. Until then a buy counts nowhere; a sell
   *   counts as sold in the account check, and its shares stay reserved (it may have been made, and then they are gone). Neither
   *   makes the sleeve unknown.
   * @param {string} id Order id.
   * @param {Object} o Tracked order.
   * @returns {boolean} whether it is in doubt
   */
  const isInDoubt = (id, o) => doubts.open(id, o).length > 0;

  /**
   * @description Units that the adjustments for an order (named, or by the owner's decision) cover beyond the fills those
   *   decisions were made about.
   * @param {string} id Order id.
   * @param {Object} o Tracked order, or a fill of one.
   * @param {Map<string, Object>} applied From unitsByOrder.
   * @returns {bigint} units
   */
  const coverLeft = (id, o, applied) => adjustmentsOf(id, o, applied).reduce((sum, l) => sum + parseQty(l.qty), 0n)
    - doubts.same(id).reduce((sum, d) => sum + parseQty(d.fillQty), 0n);

  /**
   * @description This agent's orders that matter to the ledger.
   * @param {Date} floor Sleeve start.
   * @returns {Array[]} [order id, tracked order]
   */
  const currentOrders = floor => [...orders].filter(([id, o]) => !isOld(o, floor) && !isReleased(id, o));

  /**
   * @description Reads stretches of history that the routine lookback does not reach, in turn when there are too many for
   *   one sync. One that cannot be read is left out.
   * @param {Function} read Called with (after, until).
   * @param {number[][]} ranges [start, end] in ms.
   * @param {number} nowMs Clock reading.
   * @param {Object} cursor Cursor to start from and to move: {[kind]: ms or null}.
   * @param {string} kind 'fills' or 'orders'.
   * @returns {Promise<Object[]>} {start, end, rows} per stretch that was read whole
   */
  const readOld = async (read, ranges, nowMs, cursor, kind) => {
    const out = [];
    for(const [start, end] of takeTurns(ranges, cursor[kind])) {
      cursor[kind] = start;
      try {
        // eslint-disable-next-line no-await-in-loop
        out.push({start, end, rows: await readWindows(read, start, nowMs, end)});
      } catch(err) {
        // Nothing depends on it: what it would have settled stays reserved, and a later sync tries again.
        journal.write('history_unread', {from: new Date(start).toISOString(), error: clip(String(err && err.message))});
      }
    }
    return out;
  };

  /**
   * @description Reads on from the end of a stretch without any order until one is listed.
   * @param {Function} read Called with (after, until).
   * @param {Object} stretch {start, end} in ms.
   * @param {number} nowMs Clock reading.
   * @returns {Promise<Object|null>} {start, end, rows} as far as it was read; null when a read failed
   */
  const readOnward = async (read, {start, end}, nowMs) => {
    let reached = end;
    let rows = [];
    try {
      for(let n = 0; n < MAX_FORWARD_WINDOWS && !rows.length && reached < nowMs; n += 1) {
        const from = reached - WINDOW_OVERLAP_MS;
        reached = Math.min(reached + WINDOW_MS, nowMs);
        // eslint-disable-next-line no-await-in-loop
        rows = await readWindows(read, from, nowMs, reached);
      }
    } catch(err) {
      journal.write('history_unread', {from: new Date(reached).toISOString(), error: clip(String(err && err.message))});
      return null;
    }
    return {start, end: reached, rows};
  };

  /**
   * @description Reads orders and new fills, attributes the fills, and (persist true) appends this agent's to its ledger.
   *   Looks back to min(now - 5 days, last successful sync - 1 day), never before the sleeve start; all the way to it when
   *   there is no known last sync, or the ledger is missing or has lost or changed lines since. Held-back fills are
   *   tried again however old they are. Throws on a malformed ledger or a failed read of orders or fills, and when there is
   *   no ledger although cost-basis.json has positions (or cannot be read): that state was never migrated, or lost its
   *   ledger, and an empty one must not take its place. With a ledger, an unreadable cost-basis.json does not stop a sync.
   *   The open orders and the list of orders are read in parallel, both before the fills.
   * @param {Object} opts
   * @param {boolean} opts.persist Required. False (dry runs) keeps everything in memory and writes nothing.
   * @param {Promise} [opts.ready] Nothing is written, nor any answer used, before this resolves; the first two reads are made
   *   meanwhile. If it rejects, so does the sync.
   * @returns {Promise<{newFills: number, heldBack: number}>} counts
   */
  async function sync({persist, ready = null} = {}) {
    if(typeof persist !== 'boolean') {
      throw new Error('sync needs persist: true or false');
    }
    synced = null;
    attribution.reset();
    const startedMs = now().getTime();
    const {exists: hasLedger, rows, lines} = loadLedger(stateDir, {journal});
    if(lines.some(l => l.agent !== agent.id)) {
      throw new Error(`the ledger in the ${agent.id} agent's state belongs to another agent`);
    }
    const floor = syncFloor({stateDir, hasLedger, lines, now: new Date(startedMs)});
    const plans = readOrderPlans(stateDir, journal);
    const cache = readCache(stateDir, journal);
    cache.answers.forEach((owner, id) => attribution.answers.has(id) || attribution.answers.set(id, owner));
    cache.laggingOrders.filter(o => !orders.has(o.id) && attribution.learn(o) !== null).forEach(trackOrder);
    const decisions = readDecisions(stateDir, {journal});
    released = decisions.settled;
    doubts = doubtsOf(lines, decisions.doubles);
    // The ledger as orders are measured against it: with the adjustments that stand for one by the owner's decision.
    const measured = [...lines, ...doubts.mapped];
    // Drops that only the cache has, from before they had a file of their own.
    const unmoved = cache.dropped.filter(d => !decisions.drops.has(d.key)).map(dropLine);
    const drops = new Map([...decisions.drops, ...unmoved.map(d => [d.key, d])]);
    const dropped = new Set(drops.keys());
    lines.filter(l => l.type === 'fill').forEach((l) => {
      attribution.answers.set(l.orderId, agent.id);
      if(l.clientOrderId) {
        attribution.clientOrderIds.set(l.orderId, l.clientOrderId);
      }
    });

    // The ledger may have grown since the last sync (a crash before the cache was written, an adjustment); it must still
    // start with the lines it had then.
    const isIntact = hasLedger && cache.ledger !== null
      && fingerprint(rows, cache.ledger.lines).sha256 === cache.ledger.sha256;
    if(cache.ledger !== null && !isIntact) {
      journal.write('ledger_incomplete', {expectedLines: cache.ledger.lines, lines: rows.length, exists: hasLedger});
    }
    const inLedgerIds = new Set(lines.filter(l => l.type === 'fill').map(l => l.orderId));
    /**
     * @description Notes when the orders that the ledger says nothing about were first answered about.
     * @returns {Map<string, string>} cache.answeredOn
     */
    const dated = () => {
      [...attribution.answers.keys()].filter(id => !inLedgerIds.has(id) && !cache.answeredOn.has(id))
        .forEach(id => cache.answeredOn.set(id, dayOf(startedMs)));
      return cache.answeredOn;
    };
    /**
     * @description Saves what is known so far (persist true only).
     */
    const save = () => {
      if(persist) {
        saving(() => writeCache(stateDir, {...cache, answers: attribution.answers, answeredOn: dated()}));
      }
    };
    const isRebuild = !isIntact && cache.lastSyncMs !== null;
    if(isRebuild) {
      cache.lastSyncMs = null;
    }
    let sinceMs = floor.getTime();
    if(isIntact && cache.lastSyncMs !== null) {
      const back = Math.min(startedMs - (LOOKBACK_DAYS * DAY_MS), cache.lastSyncMs - (RESYNC_DAYS * DAY_MS));
      sinceMs = Math.max(back, sinceMs);
    }

    // Orders before fills: whatever a sell fills from here on, seen or not, is already known to be reserved. An order that
    // closes between the two reads of orders is in one of them or is looked up (refreshOrders).
    const ordersSinceMs = sinceMs - ORDER_LEAD_MS;
    const readOrders = (after, until) => broker.getOrdersSince(after, until);
    const [openRead, listRead] = startAll([
      () => broker.getOpenOrders(),
      () => readWindows(readOrders, ordersSinceMs, startedMs),
    ]);
    await ready;
    if(isRebuild) {
      // Before any answer is used: a rebuild that fails part-way must not look like a finished one.
      save();
    }
    const open = ownOpenOrders(await openRead);
    const listed = await listRead;
    ownOrders(listed);
    await refreshOrders(open);
    save();

    const readFills = (after, until) => broker.getFillActivitiesSince(after, until);
    const latest = await readWindows(readFills, sinceMs, startedMs);
    // A late activity carries the time of its fill, so orders that still lag are looked for where they were filled.
    const before = unitsByOrder(measured);
    const {oldCursor} = cache;
    // An order with no readable time counts as old: its fills could be anywhere.
    const lagged = currentOrders(floor)
      .filter(([id, o]) => lateUnits(id, o, before) !== 0n && !(o.submittedAt >= sinceMs))
      .flatMap(([, o]) => (Number.isNaN(o.submittedAt) ? splitRange(floor.getTime() - 1, sinceMs + 1)
        : [[o.submittedAt - 1, Math.min(o.submittedAt + ORDER_LIFE_MS, sinceMs + 1)]]));
    const earlier = (await readOld(readFills, lagged, startedMs, oldCursor, 'fills')).flatMap(r => r.rows);
    save();
    const isWanted = f => notBefore(floor)(f) && !dropped.has(activityKey(f));
    const recent = parseActivities(latest.concat(earlier)).filter(isWanted);
    // What Alpaca says now replaces what it said when the fill was held back.
    const recentKeys = new Set(recent.map(activityKey));
    const kept = cache.heldBack.map((h) => {
      const f = parseActivity(h.row);
      if(h.isConflict) {
        markConflict(f);
      }
      return f;
    }).filter(f => !recentKeys.has(activityKey(f))).filter(isWanted);
    const cachedKeys = new Set(cache.heldBack.map(h => activityKey(parseActivity(h.row))));
    const inLedger = new Map(lines.filter(l => l.type === 'fill').map(l => [l.fillId, fillText({
      ...l,
      units: parseQty(l.qty),
      at: parseTime(l.time),
      error: null,
    })]));
    const isNew = f => !inLedger.has(f.fillId);
    // New fills first, then held-back ones, least recently tried first (the order they were saved in).
    const rank = new Map(cache.heldBack.map((h, i) => [activityKey(parseActivity(h.row)), i]));
    const again = [...recent.filter(f => cachedKeys.has(activityKey(f))), ...kept]
      .sort((a, b) => rank.get(activityKey(a)) - rank.get(activityKey(b)));
    await lookUpOrders({
      fills: [...recent.filter(f => !cachedKeys.has(activityKey(f))), ...again].filter(isNew),
      attribution,
      agentId: agent.id,
      isSettled: f => orders.has(f.orderId),
      onAnswer: save,
    });
    const fills = [...recent, ...kept].sort(compareActivities);

    // A fill whose order cannot be found is not ours once the orders around it have been read and ours are not among
    // them. The list must prove itself: every order in it is usable, and the orders of the fills in the ledger are there.
    const cleared = new Set(cache.heldBack.filter(h => h.isNotOurs).map(h => fillText(parseActivity(h.row))));
    const isOpenQuestion = f => f.orderId !== null && !attribution.answers.has(f.orderId);
    const atMs = f => Number(f.at / NS_PER_MS);
    const isPastGrace = f => f.at !== null && startedMs - atMs(f) >= GRACE_MS;
    const isDue = f => isOpenQuestion(f) && isPastGrace(f) && !cleared.has(fillText(f));
    // Twice the life of an order: the orders of every fill in the second half must be listed.
    const needed = f => [atMs(f) - (2 * ORDER_LIFE_MS), atMs(f) + 1];
    const covers = (r, f) => r.start <= needed(f)[0] && r.end >= needed(f)[1];
    const ledgerFills = lines.filter(l => l.type === 'fill')
      .map(l => ({orderId: l.orderId, ms: Number(parseTime(l.time) / NS_PER_MS)}));
    const isProof = (r) => {
      const ids = new Set(r.rows.map(o => attribution.learn(o) !== null && o.id));
      const known = ledgerFills.filter(l => l.ms >= r.start + ORDER_LIFE_MS && l.ms < r.end);
      return r.rows.length > 0 && !ids.has(false) && known.every(l => ids.has(l.orderId));
    };
    const routine = {start: ordersSinceMs, end: startedMs, rows: listed};
    const due = fills.filter(f => isDue(f) && !covers(routine, f)).map(needed);
    const history = await readOld(readOrders, due, startedMs, oldCursor, 'orders');
    history.forEach(r => ownOrders(r.rows));
    save();
    // Where no order is listed at all, the list is read on to the first later one: it is a list of orders, then.
    const emptyStretch = history.find(r => r.rows.length === 0);
    const onward = emptyStretch ? await readOnward(readOrders, emptyStretch, startedMs) : null;
    if(onward) {
      ownOrders(onward.rows);
      save();
    }
    const proofs = [routine, ...history, ...onward ? [onward] : []].filter(isProof);
    fills.forEach((f) => {
      const isProven = isDue(f) && proofs.some(r => covers(r, f));
      // Never remembered as an answer about the order: only this fill stops blocking sells.
      f.isNotOurs = isOpenQuestion(f) && (cleared.has(fillText(f)) || isProven);
    });
    const attributed = classifyFills(fills, attribution, agent.id);

    const conflicts = fills.filter(f => inLedger.has(f.fillId) && inLedger.get(f.fillId) !== fillText(f));
    conflicts.forEach(f => journal.write('fill_conflict', {
      fillId: clip(f.fillId),
      reason: clip(f.error || 'differs from the ledger'),
    }));
    const conflictIds = new Set(conflicts.map(f => f.fillId));
    // An adjustment that names an order stands for fills of it that never appeared. One that does appear counts only if
    // the order filled more than the ledger already has.
    const applied = unitsByOrder(measured);
    const covered = [];
    const doubtful = [];
    const taken = new Map(); // order -> units of its adjustments that this sync's fills have taken
    const fresh = attributed.own.filter(isNew).filter((f) => {
      const o = orders.get(f.orderId);
      const sum = applied.get(f.orderId) || {fills: 0n, adjustments: []};
      const fits = !!o && o.filled !== null && appliedUnits(f.orderId, o, applied) + f.units <= o.filled;
      // Adjustments of an order cover what they are for and no more: the rest is for the owner to say.
      const left = coverLeft(f.orderId, o || f, applied) - (taken.get(f.orderId) || 0n);
      const isDecided = doubts.same(f.orderId).some(d => d.fillIds.includes(f.fillId));
      if(isDecided || (!fits && f.units <= left)) {
        taken.set(f.orderId, (taken.get(f.orderId) || 0n) + (isDecided ? 0n : f.units));
        covered.push(f);
        return false;
      }
      const undecided = doubts.open(f.orderId, f);
      // Not those whose rest the owner said is other shares: that is what this fill is.
      const holding = adjustmentsOf(f.orderId, o || f, applied).filter(l => !doubts.isOther(f.orderId, l.id));
      if(undecided.length || (!fits && holding.length)) {
        const why = undecided.length ? `adjustment ${undecided[0].id} was made without its order` : 'more than its adjustments cover';
        doubtful.push({...f, owner: agent.id, isDoubtful: true, reason: `possible double count: ${why}`});
        return false;
      }
      applied.set(f.orderId, {...sum, fills: sum.fills + f.units});
      return true;
    }).map(f => lineOf(f, agent.id, attribution, plans));
    covered.forEach(f => journal.write('fill_covered_by_adjustment', {
      fillId: clip(f.fillId),
      orderId: clip(f.orderId),
      symbol: f.symbol,
    }));
    lines.filter(l => l.type === 'adjustment' && orders.has(l.orderId) && !isAbout(orders.get(l.orderId))(l))
      .forEach(l => journal.write('adjustment_mismatch', {
        id: clip(l.id),
        orderId: clip(l.orderId),
        symbol: l.symbol,
        side: l.side,
      }));
    const all = [...lines, ...fresh];
    // A malformed row of an order that is finished, and wholly in the ledger, is missing nothing.
    const isAccounted = (f) => {
      const o = f.owner === agent.id ? orders.get(f.orderId) : null;
      return !!o && o.isFinal && o.filled !== null && o.filled > 0n && lateUnits(f.orderId, o, applied) === 0n;
    };
    const heldBack = [...attributed.heldBack.filter(f => isNew(f) && !isAccounted(f)), ...doubtful];
    journalHeldBack(heldBack);
    const current = currentOrders(floor);
    const isLate = ([id, o]) => lateUnits(id, o, applied) !== 0n;
    const doubles = [
      ...doubtful.flatMap(f => doubts.open(f.orderId, f).map(l => [f.orderId, l])),
      ...current.filter(isLate).flatMap(([id, o]) => doubts.open(id, o).map(l => [id, l])),
    ].filter(([id, l], i, pairs) => pairs.findIndex(([x, m]) => x === id && m.id === l.id) === i);
    doubles.forEach(([id, l]) => journal.write('possible_double_count', {
      symbol: l.symbol,
      orderId: clip(id),
      adjustmentId: clip(l.id),
    }));
    const missing = current.filter(isLate);
    const isOverdue = ([id, o]) => !isInDoubt(id, o) && !(o.submittedAt >= startedMs - GRACE_MS);
    missing.filter(isOverdue).forEach(([id, o]) => {
      const late = lateUnits(id, o, applied);
      journal.write('fills_missing', {
        orderId: clip(id),
        symbol: o.symbol,
        side: o.side,
        qty: late === null ? null : formatQty(late),
      });
    });

    const summary = summarize(all);
    if(persist) {
      // Created whole or not at all. An empty ledger says "nothing yet"; a missing one means every fill must be read again.
      saving(() => (hasLedger ? appendLines(stateDir, fresh, {journal}) : createLedger(stateDir, fresh)));
      saving(() => appendDecisions(stateDir, unmoved, {journal}));
      // Kept until resolved. A row with neither id can never be, so it counts only while Alpaca returns it.
      const pending = heldBack.filter(f => (f.owner === null || f.owner === agent.id) && (f.fillId || f.orderId));
      const wasTried = f => attribution.tried.has(f.orderId);
      const position = f => (rank.has(activityKey(f)) ? rank.get(activityKey(f)) : Infinity);
      const queue = [...pending].sort((a, b) =>
        Number(wasTried(a)) - Number(wasTried(b)) || (position(a) === position(b) ? 0 : position(a) - position(b)));
      const laggingOrders = current.filter(e => !e[1].isFinal || missing.includes(e)).map(([, o]) => o.raw);
      // The last day each of the ledger's orders filled; the others are dated by when they were answered about.
      const filledOn = new Map(orderedLines(all).filter(l => l.type === 'fill')
        .map(l => [l.orderId, dayOf(Number(parseTime(l.time) / NS_PER_MS))]));
      const inUse = new Set([
        ...summary.open.map(l => l.orderId), ...laggingOrders.map(o => o.id), ...pending.map(f => f.orderId),
      ]);
      const oldest = dayOf(startedMs - KEEP_ANSWERS_MS);
      const answeredOn = dated();
      const isKept = id => inUse.has(id) || !((filledOn.get(id) || answeredOn.get(id)) < oldest);
      saving(() => writeCache(stateDir, {
        answers: new Map([...attribution.answers].filter(([id]) => isKept(id))),
        answeredOn: new Map([...answeredOn].filter(([id]) => isKept(id) && attribution.answers.has(id)
          && !filledOn.has(id))),
        // While an applied fill is in dispute every sync reads the whole history, so the dispute is never forgotten.
        lastSyncMs: conflicts.length ? null : startedMs,
        ledger: conflicts.length ? null : fingerprint(loadLedger(stateDir).rows),
        heldBack: queue.map(f => ({row: f.raw, isConflict: !!f.isConflict, isNotOurs: f.isNotOurs})),
        // Until the ledger covers it. An open order may still fill.
        laggingOrders,
        dropped: [],
        oldCursor,
      }));
    }
    summary.excess.forEach(e => journal.write('ledger_oversell', e));
    const conflictSymbols = lines.filter(l => conflictIds.has(l.fillId)).map(l => l.symbol);
    synced = {
      ...summary,
      lines: orderedLines(all),
      isPersisted: persist,
      floor,
      applied,
      drops,
      dropped,
      covered: new Set(covered.map(activityKey)),
      taken,
      doubles: [...new Set(doubles.map(([, l]) => l.symbol))].sort(),
      heldBack: new Map(heldBack.map(f => [activityKey(f), f])),
      unattributed: netUnattributed({...attributed, heldBack}),
      // Malformed rows that are missing nothing, and conflicts with the ledger: not held back, also not by later reads.
      settled: new Set(attributed.heldBack.filter(f => !heldBack.includes(f)).map(activityKey)),
      inconsistent: [...new Set([...summary.excess.map(e => e.symbol), ...conflictSymbols])].sort(),
    };
    return {newFills: fresh.length, heldBack: heldBack.length};
  }

  /**
   * @description True while some order of this agent has filled shares of a symbol that are not in its ledger (or might:
   *   its symbol or filled quantity cannot be read).
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {boolean} whether the symbol lags
   */
  const hasLag = (symbol, state) => currentOrders(state.floor)
    .some(([id, o]) => (o.symbol === null || o.symbol === symbol) && lateUnits(id, o, state.applied) !== 0n);

  /**
   * @description Units of a symbol that a held-back fill may have taken from this agent. Anything not known to be a buy is
   *   a sell; a fill without a readable symbol counts for every symbol, and without a readable quantity is unknown.
   * - No order id and no symbol: nothing. (It stops every buy instead: heldBackFills().stopsAllBuys.)
   * - No order id: unknown, while an own order in that symbol lags; if it was ours, that order would.
   * - An order that cannot be found, once the order list shows it is not ours (isNotOurs): nothing.
   * @param {Object} f Held-back fill.
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {bigint|null} units; null when unknown
   */
  const heldBackUnits = (f, symbol, state) => {
    const mayBeOurs = f.owner === agent.id || (f.owner === null && !f.isNotOurs);
    if(!mayBeOurs || f.side === 'buy' || (f.symbol !== null && f.symbol !== symbol)) {
      return 0n;
    }
    if(f.orderId === null) {
      return f.symbol !== null && hasLag(symbol, state) ? null : 0n;
    }
    return f.units;
  };

  /**
   * @description Units of the orders of which fills are held back as doubtful, less what their adjustments cover.
   * @param {Object} state Last sync's result.
   * @returns {Map<string, {fills: Object[], units: bigint, cover: bigint}>} by order id; cover: units of its adjustments that
   *   no fill has taken
   */
  const doubtfulFills = (state) => {
    const out = new Map();
    [...state.heldBack.values()].filter(f => f.isDoubtful).forEach((f) => {
      const {fills} = out.get(f.orderId) || {fills: []};
      out.set(f.orderId, {fills: [...fills, f]});
    });
    out.forEach((entry, id) => {
      const total = entry.fills.reduce((sum, f) => sum + f.units, 0n);
      const cover = coverLeft(id, entry.fills[0], state.applied) - (state.taken.get(id) || 0n);
      entry.cover = cover > 0n ? cover : 0n;
      entry.units = total > entry.cover ? total - entry.cover : 0n;
    });
    return out;
  };

  /**
   * @description Sells with doubtful fills that Alpaca does not list.
   * @param {Object} state Last sync's result.
   * @returns {Object[]} {orderId, symbol, units}
   */
  const doubtfulSells = (state) => {
    const current = new Set(currentOrders(state.floor).map(([id]) => id));
    return [...doubtfulFills(state)].filter(([id, {fills}]) => !current.has(id) && fills[0].side === 'sell')
      .map(([orderId, {fills, units}]) => ({orderId, symbol: fills[0].symbol, units}));
  };

  /**
   * @description Units of a symbol that this agent's own sells have taken from the ledger's quantity, or may still take:
   *   what its sell orders filled that the ledger does not have, what open ones may still fill, sells whose submit got no
   *   usable answer, and held-back fills that may be this agent's sells (heldBackUnits).
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {bigint|null} units; null when unknown (nothing is sellable)
   */
  const reservedUnits = (symbol, state) => {
    const amounts = [];
    const matches = s => s === null || s === symbol;
    const current = currentOrders(state.floor).filter(([, o]) => o.side === 'sell');
    current.filter(([, o]) => matches(o.symbol)).forEach(([id, o]) => {
      const total = o.qty === null ? null : o.qty - appliedUnits(id, o, state.applied);
      const left = o.isFinal ? lateUnits(id, o, state.applied) : total;
      const positive = left !== null && left < 0n ? 0n : left;
      // Unknown symbol: unknown, unless there is nothing left to take.
      amounts.push(o.symbol === null && positive !== 0n ? null : positive);
    });
    [...unanswered.values()].filter(u => matches(u.symbol)).forEach(u => amounts.push(u.units));
    const counted = new Set(current.map(([id]) => id));
    [...state.heldBack.values()].filter(f => !counted.has(f.orderId) && !f.isDoubtful)
      .forEach(f => amounts.push(heldBackUnits(f, symbol, state)));
    doubtfulSells(state).filter(d => d.symbol === symbol).forEach(d => amounts.push(d.units));
    return amounts.includes(null) ? null : amounts.reduce((sum, u) => sum + u, 0n);
  };

  /**
   * @description Units of a symbol that this agent's sells have filled and the ledger does not have yet.
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {bigint} units (unknown ones count as none)
   */
  const laggingSold = (symbol, state) => currentOrders(state.floor)
    .filter(([id, o]) => o.side === 'sell' && o.symbol === symbol && !isInDoubt(id, o))
    .reduce((sum, [id, o]) => sum + (lateUnits(id, o, state.applied) || 0n), 0n);

  /**
   * @description This agent's positions, from its ledger. qty is the exact sum of its open FIFO lots. avg_entry_price is
   *   the moving average of ledger.js applyFill over the same lines, so it agrees with cost-basis.json; FIFO figures are
   *   in lots(). current_price is Alpaca's for the symbol, and market_value is qty at that price; both are null when
   *   Alpaca has no position or no usable price (journaled as position_price_missing), never invented; unrealized_pl and
   *   unrealized_plpc follow from them, and cost_basis is qty at avg_entry_price. qty_available is
   *   own qty less own sells not yet in the ledger (reservedUnits), at most Alpaca's qty_available, and 0 while that
   *   cannot be known or the symbol is inconsistent.
   * @returns {Promise<Object[]>} positions, sorted by symbol: {symbol, qty, avg_entry_price, current_price, market_value,
   *   cost_basis, unrealized_pl, unrealized_plpc, qty_available, side, asset_class}
   */
  async function getPositions() {
    const state = requireSync();
    const [positions, openOrders] = await Promise.all([broker.getPositions(), broker.getOpenOrders()]);
    ownOpenOrders(openOrders);
    const alpaca = alpacaPositionsBySymbol(positions, journal);
    return [...state.units.keys()].sort().map((symbol) => {
      const qty = state.units.get(symbol);
      // All of it has been sold, though the ledger does not have the fills yet: a row of Alpaca's is the other agent's.
      const isSoldOut = laggingSold(symbol, state) >= qty;
      const isAtAlpaca = alpaca.has(symbol) && !isSoldOut;
      const theirs = isAtAlpaca ? alpaca.get(symbol) : {};
      let price = null;
      try {
        price = parsePrice(theirs.current_price) > 0n ? theirs.current_price : null;
      } catch(err) {
        // stays null
      }
      if(price === null) {
        journal.write('position_price_missing', {symbol, atAlpaca: isAtAlpaca});
      }
      const reserved = state.inconsistent.includes(symbol) ? null : reservedUnits(symbol, state);
      const own = reserved === null || reserved > qty ? 0n : qty - reserved;
      const available = unitsOrNull(theirs.qty_available) || 0n;
      const avg = state.avgCost.get(symbol);
      const value = price === null ? null : valueOf(qty, price);
      return {
        symbol,
        qty: formatQty(qty),
        avg_entry_price: decimalText(avg),
        current_price: price,
        market_value: value,
        ...unrealizedFields(qty, avg, value),
        qty_available: formatQty(own < available ? own : available),
        side: 'long',
        asset_class: isText(theirs.asset_class) ? theirs.asset_class : 'us_equity',
      };
    });
  }

  /**
   * @description This agent's FILL activities since an instant, as Alpaca returns them, each once, in (time, id) order.
   *   Fills that cannot be attributed are left out and added to heldBackFills(); dropped ones, and ones an adjustment
   *   stands for, are left out.
   * @param {Date} after Instant.
   * @returns {Promise<Object[]>} activities
   */
  async function getFillActivitiesSince(after) {
    requireSync();
    const read = (from, until) => broker.getFillActivitiesSince(from, until);
    const rows = await readWindows(read, after.getTime(), now().getTime());
    const fills = parseActivities(rows).filter(f => !requireSync().dropped.has(activityKey(f)));
    await lookUpOrders({fills, attribution, agentId: agent.id});
    const state = requireSync();
    const attributed = classifyFills(fills, attribution, agent.id);
    const fresh = attributed.heldBack.filter(f => notBefore(state.floor)(f) && !state.heldBack.has(activityKey(f)));
    const unseen = fresh.filter(f => !state.settled.has(activityKey(f)));
    journalHeldBack(unseen);
    unseen.forEach(f => state.heldBack.set(activityKey(f), f));
    const isCounted = f => !state.covered.has(activityKey(f)) && !state.heldBack.has(activityKey(f));
    return attributed.own.filter(isCounted).map(f => f.raw);
  }

  /**
   * @description Reserves a sell that may have reached Alpaca. An unreadable symbol or quantity reserves everything.
   * @param {*} approved Gate-approved order, as given to submitOrder.
   */
  const reserveUnanswered = (approved) => {
    const a = approved && typeof approved === 'object' ? approved : {};
    if(a.side === 'buy') {
      return;
    }
    const isQty = typeof a.qty === 'number' && Number.isFinite(a.qty) && a.qty > 0;
    unanswered.set(isText(a.clientOrderId) ? a.clientOrderId : `unidentified ${unanswered.size}`, {
      symbol: isSymbol(a.symbol) ? a.symbol : null,
      units: isQty && isSymbol(a.symbol) ? unitsOrNull(a.qty.toFixed(9)) : null,
    });
  };

  const own = {
    mode: broker.mode,
    agentId: agent.id,
    sync,
    getPositions,
    getFillActivitiesSince,

    /**
     * @description This agent's open orders.
     * @returns {Promise<Object[]>} orders
     */
    async getOpenOrders() {
      return ownOpenOrders(await broker.getOpenOrders());
    },

    /**
     * @description This agent's orders since an instant.
     * @param {Date} after Instant.
     * @param {Promise} [read] The read of everyone's orders since then, if it was started earlier.
     * @returns {Promise<Object[]>} orders
     */
    async getOrdersSince(after, read = null) {
      return ownOrders(await (read || broker.getOrdersSince(after)));
    },

    /**
     * @description Says what the buys of plan entries are recorded with when they are submitted (holdings.js,
     *   day-executor.js exitFactsOf). Replaces what was said before. A new view (session.check() may make one) knows
     *   none.
     * @param {Map<string, Object>} facts Plan entry id -> {horizon, stop, target}.
     */
    setExitFacts(facts) {
      exitFacts = new Map(facts);
    },

    /**
     * @description Says why each symbol's sell is made (lots.js EXIT_REASONS), for the record of it. Replaces what was said
     *   before. A new view knows none.
     * @param {Map<string, string>} reasons Symbol -> reason.
     */
    setExitReasons(reasons) {
      exitReasons = new Map(reasons);
    },

    /**
     * @description Records which plan entry the order is for (a buy's with its exit facts, a sell's with its reason), then passes it through, and
     *   reserves the shares of a sell at once. When the answer is an error that may have reached Alpaca, or is not this
     *   order, the whole approved quantity stays reserved until the order is seen. What cannot be recorded, and a
     *   sandbox-only agent's buy without usable facts (its exit would be lost), stops a buy (NotSentError), never a
     *   sell.
     * @param {Object} approved Gate-approved order.
     * @returns {Promise<Object>} Alpaca order
     */
    async submitOrder(...args) {
      const [approved] = args;
      if(isGateApproved(approved)) {
        const {side, symbol, clientOrderId, planEntryId} = approved;
        const exit = side === 'sell' ? null : readFacts(exitFacts.get(planEntryId));
        const exitReason = side === 'sell' ? exitReasons.get(symbol) : null;
        if(agent.sandboxOnly && side !== 'sell' && exit === null) {
          journal.write('exit_facts_unusable', {clientOrderId, planEntryId});
          throw new NotSentError('refusing to submit: the buy has no usable horizon, stop and target');
        }
        try {
          recordOrderPlan(stateDir, approved, {now: now(), journal, exit, exitReason, alert});
        } catch(err) {
          journal.write('order_plan_write_failed', {clientOrderId: approved.clientOrderId, error: clip(err.message)});
          if(approved.side !== 'sell') {
            throw new NotSentError('refusing to submit: the order could not be recorded (order-plan.json)');
          }
        }
      }
      let o;
      try {
        o = await broker.submitOrder(...args);
      } catch(err) {
        if(!isRejection(err) && !(err instanceof NotSentError)) {
          reserveUnanswered(approved);
        }
        throw err;
      }
      const isThisOrder = attribution.learn(o) !== null && !!approved && o.client_order_id === approved.clientOrderId
        && o.side === approved.side;
      if(attribution.learn(o) !== null) {
        sawOrder(o);
      }
      if(!isThisOrder) {
        reserveUnanswered(approved);
      }
      return o;
    },

    /**
     * @description Passes through, and frees the shares a finished sell did not take.
     * @param {Object} cancel Gate-issued cancel.
     * @returns {Promise<Object>} last read of the Alpaca order
     */
    async cancelOrder(...args) {
      const o = await broker.cancelOrder(...args);
      if(attribution.learn(o) !== null) {
        sawOrder(o);
      }
      return o;
    },

    /**
     * @description This agent's book, in cost-basis.json's shape but with exact quantities.
     * @returns {Object} {[symbol]: {qty: string, avgCost: number (moving average)}}
     */
    book() {
      const {units, avgCost} = requireSync();
      return Object.fromEntries([...units].map(([s, u]) => [s, {qty: formatQty(u), avgCost: avgCost.get(s)}]));
    },

    /**
     * @description Every line of this agent's ledger (with a sync's own new ones, persisted or not), in (time, id) order,
     *   in the shape of Alpaca's FILL activities. For ledger.js reconcileFillsAndLedger.
     * @returns {Object[]} {id, type ('fill' or 'adjustment'), order_id (null for an adjustment that names none), symbol,
     *   side, qty, price, transaction_time, kind}
     */
    ledgerFills() {
      return requireSync().lines.map(l => ({
        id: l.type === 'adjustment' ? l.id : l.fillId,
        type: l.type,
        order_id: l.orderId || null,
        symbol: l.symbol,
        side: l.side,
        qty: l.qty,
        price: l.price,
        transaction_time: l.time,
        kind: l.type === 'adjustment' ? 'adjustment' : l.kind,
      }));
    },

    /**
     * @description Every line of this agent's ledger, as it is stored (a sync's own new ones included, persisted or not), in
     *   (time, id) order.
     * @returns {Object[]} lines (see lots.js)
     */
    ledgerLines() {
      return requireSync().lines.map(l => ({...l}));
    },

    /**
     * @description What the ledger adds up to, for costBasisDiffs.
     * @returns {{units: Map<string, bigint>, avgCost: Map<string, number>, realizedPnlUsd: number}} summary
     */
    ledgerSummary() {
      const {units, avgCost, realizedPnlUsd} = requireSync();
      return {units, avgCost, realizedPnlUsd};
    },

    /**
     * @description This agent's FIFO lots (see lots.js matchLots).
     * @returns {{open: Object[], closed: Object[]}} lots
     */
    lots() {
      const {open, closed} = requireSync();
      return {open, closed};
    },

    /**
     * @description This agent's holdings with the facts recorded when they were bought (holdings.js holdingsOf):
     *   dayIntents' openLots. The records are read anew; when they cannot be read, every holding has isUnread true.
     * @returns {Object[]} see holdingsOf
     */
    holdings() {
      const {lines} = requireSync();
      const {records, isUnread} = loadOrderPlans(stateDir, journal);
      const found = holdingsOf(lines, records, attribution.clientOrderIds);
      return isUnread ? found.map(h => ({...h, isUnread})) : found;
    },

    /**
     * @description Shares this agent's orders have filled that are not in its ledger yet, however old the orders.
     *   buy is less any part that a sell already in the ledger has used up. Of orders in doubt only sells are among them.
     *   For checkAccount, which says what to do about it.
     * @returns {Object|null} {[symbol]: {buy, sell} quantity strings, or null when unknown}; null when some order's symbol
     *   cannot be read. A symbol not listed has none.
     */
    lagging() {
      const state = requireSync();
      const out = new Map();
      const entries = currentOrders(state.floor).filter(([id, o]) => o.side === 'sell' || !isInDoubt(id, o))
        .map(([id, o]) => ({...o, units: lateUnits(id, o, state.applied)}))
        .concat(doubtfulSells(state).map(d => ({...d, side: 'sell'})))
        .filter(o => o.units !== 0n);
      if(entries.some(o => o.symbol === null)) {
        return null;
      }
      for(const {symbol, side, units} of entries) {
        const sum = out.has(symbol) ? out.get(symbol) : {buy: 0n, sell: 0n};
        out.set(symbol, sum && units !== null ? {...sum, [side]: sum[side] + units} : null);
      }
      state.excess.forEach(({symbol, qty}) => {
        const sum = out.get(symbol);
        if(sum) {
          sum.buy = sum.buy > parseQty(qty) ? sum.buy - parseQty(qty) : 0n;
        }
      });
      return Object.fromEntries([...out].map(([symbol, sum]) =>
        [symbol, sum && {buy: formatQty(sum.buy), sell: formatQty(sum.sell)}]));
    },

    /**
     * @description Symbols with shares that this agent's orders have filled and whose cost and proceeds are in no figure yet:
     *   the sleeve is unknown meanwhile. Not those in doubt: they may be in the books as an adjustment.
     * @returns {string[]|null} symbols; null when some order's symbol cannot be read
     */
    unbooked() {
      const state = requireSync();
      const late = currentOrders(state.floor)
        .filter(([id, o]) => !isInDoubt(id, o) && lateUnits(id, o, state.applied) !== 0n).map(([, o]) => o.symbol);
      return late.includes(null) ? null : [...new Set(late)].sort();
    },

    /**
     * @description This agent's orders that are not settled: some of what they filled is not in the ledger (or might not be), or
     *   they are neither finished nor listed as open. Each is described by what is known of it.
     * @returns {Object[]} {orderId, clientOrderId, symbol, side, qty, filledQty, status, submittedAt, missingQty (filled and
     *   not in the ledger), isOpen, isFinal, isDoubtful (see doubtfulOrders)}; a field is null where unknown
     */
    laggingOrders() {
      const state = requireSync();
      const text = units => (units === null ? null : formatQty(units));
      return currentOrders(state.floor).map(([id, o]) => ({id, o, late: lateUnits(id, o, state.applied)}))
        .filter(({id, o, late}) => late !== 0n || (!o.isFinal && !listedOpen.has(id)))
        .map(({id, o, late}) => ({
          orderId: id,
          clientOrderId: o.raw.client_order_id,
          symbol: o.symbol,
          side: o.side,
          qty: text(o.qty),
          filledQty: text(o.filled),
          status: isText(o.raw.status) ? clip(o.raw.status) : null,
          submittedAt: isText(o.raw.submitted_at) ? o.raw.submitted_at : null,
          missingQty: text(late),
          isOpen: listedOpen.has(id),
          isFinal: o.isFinal,
          isDoubtful: isInDoubt(id, o),
        }));
    },

    /**
     * @description What the owner dropped, and whose order it turned out to be (not those whose order a decision settled).
     * @returns {Object[]} {key, fillId, orderId, symbol, side, owner}: null where unknown
     */
    droppedFills() {
      const drops = [...requireSync().drops.values()].filter(d => !doubts.same(d.orderId).length);
      return drops.map(({key, fillId, orderId, symbol, side}) => (
        {key, fillId, orderId, symbol, side, owner: (orderId && attribution.answers.get(orderId)) || null}));
    },

    /**
     * @description Orders the owner released, unless Alpaca has since said that nothing of them can be missing.
     * @returns {Object[]} {orderId, symbol, side, qty, submittedAt}: null where unknown
     */
    releasedOrders() {
      const state = requireSync();
      const isOver = (id) => {
        const o = orders.get(id);
        return !!o && seen.has(id) && o.isFinal && lateUnits(id, o, state.applied) === 0n;
      };
      return [...released.values()].filter(r => !isOver(r.orderId) && !doubts.same(r.orderId).length)
        .map(({orderId, symbol, side, qty, submittedAt}) => ({orderId, symbol, side, qty, submittedAt}));
    },

    /**
     * @description Symbols of which shares may stand in the books once as an adjustment and again as an order's: the owner made
     *   the adjustment saying it was not for that order (notFor), and the order has turned out to be this agent's and to have
     *   filled. Its fills are held back, not booked. Callers must not buy them.
     * @returns {string[]} symbols
     */
    possibleDoubleCounts() {
      return [...requireSync().doubles];
    },

    /**
     * @description Net of the fills neither agent placed, among those the last sync read (its lookback, not all history).
     *   Informational. A symbol not listed had none.
     * @returns {Object} {[symbol]: signed quantity string, or null when unknown}
     */
    unattributed() {
      return {...requireSync().unattributed};
    },

    /**
     * @description Fills that are in no ledger because they are malformed or their order could not be read. Callers must
     *   not buy their symbols, nor anything at all while one has stopsAllBuys (its symbol cannot be read).
     * @returns {Object[]} {fillId, key, orderId, symbol, side, qty, time, owner, reason, stopsAllBuys, isNotOurs}: null
     *   where unknown; key identifies a row without a fillId to dropHeldBack; isNotOurs: the order list shows it is not
     *   this agent's, so it no longer blocks sells
     */
    heldBackFills() {
      return [...requireSync().heldBack.values()].map(f => ({
        fillId: f.fillId,
        key: activityKey(f),
        orderId: f.orderId,
        symbol: f.symbol,
        side: f.side,
        qty: f.units === null ? null : formatQty(f.units),
        time: f.time,
        owner: f.owner,
        reason: f.reason,
        stopsAllBuys: f.symbol === null,
        isNotOurs: !!f.isNotOurs,
        isDoubtful: !!f.isDoubtful,
      }));
    },

    /**
     * @description Drops one held-back fill, for the owner: it blocks nothing any more, and is never held back or applied
     *   again. If it was ours after all, its order lags until an adjustment settles it. Throws unless the last sync was
     *   persisted, the fill is held back and there is a reason.
     * @param {Object} p
     * @param {string} [p.fillId] Fill id.
     * @param {string} [p.key] Or its key from heldBackFills(), for a row without a fill id.
     * @param {string} p.reason Why.
     */
    dropHeldBack({fillId, key = `id ${fillId}`, reason} = {}) {
      const state = requireSync();
      if(!state.isPersisted) {
        throw new Error('dropHeldBack needs a sync with persist: true');
      }
      if(!isText(reason)) {
        throw new Error('dropHeldBack needs a reason');
      }
      const f = state.heldBack.get(key);
      if(!f) {
        throw new Error(`no fill ${clip(key)} is held back`);
      }
      const line = {
        ...dropLine({key, reason: clip(reason), at: now().toISOString()}),
        fillId: f.fillId,
        orderId: f.orderId,
        symbol: f.symbol,
        side: f.side,
      };
      // First: a crash after it loses nothing, and the next sync takes the row out of the cache.
      appendDecisions(stateDir, [line], {journal});
      state.heldBack.delete(key);
      state.drops.set(key, line);
      state.dropped.add(key);
      const cache = readCache(stateDir, journal);
      const isOther = h => activityKey(parseActivity(h.row)) !== key;
      writeCache(stateDir, {...cache, heldBack: cache.heldBack.filter(isOther)});
      journal.write('fill_held_back_dropped', {
        fillId: clip(f.fillId),
        orderId: clip(f.orderId),
        symbol: f.symbol,
        reason: clip(reason),
      });
    },

    /**
     * @description Asks Alpaca about one of laggingOrders(), and says whether the owner may release it: Alpaca no longer has it
     *   (404), or it is finished and what it filled cannot be read. Throws, saying why, when it may not.
     * @param {string} orderId Order id.
     * @returns {Promise<Object>} {orderId, symbol, side, missingQty (known to have filled, and not in the ledger; null when
     *   unknown), why}
     */
    async checkRelease(orderId) {
      if(listedOpen.has(orderId)) {
        throw new Error(`Alpaca lists it as open: ${clip(orderId)}`);
      }
      const order = own.laggingOrders().find(o => o.orderId === orderId);
      if(!order) {
        throw new Error(`no unsettled order ${clip(orderId)} of the ${agent.id} agent`);
      }
      const {symbol, side, missingQty} = order;
      let o;
      try {
        o = await broker.getOrder(orderId);
      } catch(err) {
        if(err instanceof BrokerError && err.status === 404) {
          return {orderId, symbol, side, missingQty, why: 'Alpaca no longer has it (404)'};
        }
        throw new Error(`order ${clip(orderId)} could not be read (${clip(String(err && err.message))}): try again later`);
      }
      if(!o || o.id !== orderId || agentOfClientOrderId(o.client_order_id) !== agent.id) {
        throw new Error(`Alpaca gave no usable answer about order ${clip(orderId)}: try again later`);
      }
      if(!TERMINAL_ORDER_STATUSES.has(o.status)) {
        throw new Error(`Alpaca still lists it as ${clip(o.status)}: ${clip(orderId)}`);
      }
      if(unitsOrNull(o.filled_qty) !== null || o.status === 'rejected') {
        throw new Error(`what order ${clip(orderId)} filled can be read (${clip(o.filled_qty)}, ${clip(o.status)}): `
          + 'if its fills never appear, use ledger adjust with its --order-id');
      }
      return {orderId, symbol, side, missingQty, why: `it is ${o.status} and its filled quantity cannot be read`};
    },

    /**
     * @description Releases an order, for the owner: it reserves nothing and is missing nothing any more, for as long as Alpaca
     *   says no more about it. Fills of it that appear after all are applied as usual. Throws unless the last sync was
     *   persisted, there is a reason, and checkRelease allows it.
     * @param {Object} p
     * @param {string} p.orderId Order id.
     * @param {string} p.reason Why.
     * @returns {Promise<Object>} checkRelease's answer
     */
    async releaseOrder({orderId, reason} = {}) {
      if(!requireSync().isPersisted) {
        throw new Error('releaseOrder needs a sync with persist: true');
      }
      if(!isText(reason)) {
        throw new Error('releaseOrder needs a reason');
      }
      const checked = await own.checkRelease(orderId);
      const {symbol, side, qty, submittedAt} = own.laggingOrders().find(o => o.orderId === orderId);
      const at = now().toISOString();
      const line = {v: 1, type: 'settled', orderId, symbol, side, qty, submittedAt, reason: clip(reason), at};
      appendDecisions(stateDir, [line], {journal});
      released = new Map([...released, [orderId, line]]);
      const {missingQty} = checked;
      journal.write('ledger_order_released', {orderId: clip(orderId), symbol, side, missingQty, reason: clip(reason)});
      return checked;
    },

    /**
     * @description Orders in doubt that have filled something (shares that may stand in the books as an adjustment already, or
     *   more than their adjustments cover), and finished ones missing shares that some adjustment could be.
     * @returns {Object[]} {orderId, symbol, side, missingQty (filled, and neither booked nor covered; null when unknown), isInDoubt,
     *   isOpen (not when Alpaca no longer has it, released or not), isListed (Alpaca lists it), fillIds and fillQty (its fills held
     *   back), adjustments: [{id, qty, leftQty (what no order has taken of it: never 0 here), isExcluding (it was said not to be for
     *   the order, and the two are still open), isOther (the owner said that what it has left is other shares)}] it could be}
     */
    doubtfulOrders() {
      const state = requireSync();
      const held = doubtfulFills(state);
      const current = new Map(currentOrders(state.floor));
      const entries = [...new Set([...held.keys(), ...current.keys()])].map((id) => {
        const {fills, units} = held.get(id) || {fills: [], units: 0n};
        const tracked = current.get(id); // not of a released order that Alpaca says nothing about
        const {symbol, side} = tracked || fills[0];
        // A vanished order is remembered as it was: its fills that appeared since say more.
        const late = tracked ? lateUnits(id, tracked, state.applied) : units;
        const missing = late !== null && late < units ? units : late;
        const open = doubts.open(id, {symbol, side});
        const others = doubts.free({symbol, side}).filter(l => !open.includes(l));
        return {
          orderId: id,
          symbol,
          side,
          missingQty: missing === null ? null : formatQty(missing),
          isInDoubt: fills.length > 0 || open.length > 0,
          isOpen: listedOpen.has(id) || (!!tracked && !tracked.isFinal && !attribution.gone.has(id)),
          isListed: !!tracked,
          fillIds: fills.map(f => f.fillId),
          fillQty: formatQty(fills.reduce((sum, f) => sum + f.units, 0n)),
          adjustments: [...open, ...others].map(l => ({
            id: l.id,
            qty: l.qty,
            leftQty: formatQty(doubts.leftOf(l)),
            isExcluding: open.includes(l),
            isOther: doubts.isOther(id, l.id),
          })),
        };
      });
      return entries.filter(d => d.missingQty !== '0' && (d.isInDoubt || (!d.isOpen && d.adjustments.length)));
    },

    /**
     * @description Checks a decision about an order in doubt. Throws, saying why, when it must not be made.
     * @param {Object} p {orderId, adjustmentId, isSame}.
     * @returns {Object} the entry of doubtfulOrders(), with `adjustment` (the one meant) and, for the same shares, coversQty
     *   (what the decision covers: what is missing, at most what the adjustment has left) and restQty (what stays missing);
     *   both null for other shares
     */
    checkDouble({orderId, adjustmentId, isSame}) {
      const state = requireSync();
      const entry = own.doubtfulOrders().find(d => d.orderId === orderId);
      if(!entry) {
        throw new Error(`order ${clip(orderId)} is not in doubt: nothing to settle`);
      }
      const adjustment = entry.adjustments.find(l => l.id === adjustmentId);
      if(!adjustment) {
        const ids = entry.adjustments.map(l => `${l.id} (${l.qty})`).join(', ');
        throw new Error(`no adjustment ${clip(adjustmentId)} could stand for order ${clip(orderId)}: ${ids || 'none could'}`);
      }
      if(!isSame && !adjustment.isExcluding) {
        throw new Error(`adjustment ${adjustmentId} was not said to be without order ${clip(orderId)}: to book the order, use ledger `
          + `adjust --order-id ${clip(orderId)}`);
      }
      if(entry.isOpen) {
        throw new Error(`order ${clip(orderId)} is still open: wait until it is finished, or cancel it in the dashboard`);
      }
      const {missingQty, symbol, side} = entry;
      if(!isSame && missingQty !== null && side === 'sell') {
        const [was, is] = [[], [{...state.lines[0], type: 'adjustment', id: 'x', symbol, side, qty: missingQty, time: now().toISOString()}]]
          .map(more => summarize([...state.lines, ...more]).excess.filter(e => e.symbol === symbol)
            .reduce((sum, e) => sum + parseQty(e.qty), 0n));
        if(is > was) {
          throw new Error(`booking order ${clip(orderId)} as well would make the quantity of ${symbol} negative: it can only be the `
            + 'same shares');
        }
      }
      if(!isSame) {
        return {...entry, adjustment, coversQty: null, restQty: null};
      }
      // As much of the order as the adjustment has left: the rest stays for another adjustment, or to be booked.
      const left = parseQty(adjustment.leftQty);
      const missing = missingQty === null ? left : parseQty(missingQty);
      const covers = missing < left ? missing : left;
      return {...entry, adjustment, coversQty: formatQty(covers), restQty: formatQty(missing - covers)};
    },

    /**
     * @description Records the owner's decision about an order in doubt: shares of it are the adjustment's (as many as that has
     *   left: they book nothing, and fills of the order are covered up to them), or the rest of the two are other shares (the
     *   order's fills are booked as usual). One more line each time, numbered. Takes effect with the next sync. Throws unless
     *   the last sync was persisted, there is a reason, and checkDouble allows it.
     * @param {Object} p {orderId, adjustmentId, isSame, reason}.
     * @returns {Object} checkDouble's answer
     */
    settleDouble({orderId, adjustmentId, isSame, reason}) {
      if(!requireSync().isPersisted) {
        throw new Error('settleDouble needs a sync with persist: true');
      }
      if(!isText(reason)) {
        throw new Error('settleDouble needs a reason');
      }
      const checked = own.checkDouble({orderId, adjustmentId, isSame});
      const {symbol, side, missingQty, coversQty} = checked;
      // The held-back fills that all the decisions about the order now cover whole; a fill covered in part stays held back.
      const {fills, cover} = doubtfulFills(requireSync()).get(orderId) || {fills: [], cover: 0n};
      let room = isSame ? cover + parseQty(coversQty) : 0n;
      const whole = fills.filter((f) => {
        const fits = f.units <= room;
        room -= fits ? f.units : 0n;
        return fits;
      });
      const fillQty = formatQty(whole.reduce((sum, f) => sum + f.units, 0n));
      appendDecisions(stateDir, [{
        v: 1,
        type: isSame ? 'same' : 'different',
        orderId,
        adjustmentId,
        symbol,
        side,
        ...isSame ? {qty: coversQty, fillIds: whole.map(f => f.fillId), fillQty} : {},
        part: doubts.nextPart(orderId, adjustmentId),
        reason: clip(reason),
        at: now().toISOString(),
      }], {journal});
      journal.write('ledger_double_settled', {
        symbol,
        side,
        orderId: clip(orderId),
        adjustmentId: clip(adjustmentId),
        verdict: isSame ? 'same' : 'different',
        qty: isSame ? coversQty : missingQty,
        reason: clip(reason),
      });
      return checked;
    },

    /**
     * @description Symbols whose ledger cannot be right: a sell bigger than the agent's lots, or an applied fill that
     *   Alpaca now reports differently.
     * @returns {string[]} symbols
     */
    inconsistentSymbols() {
      return [...requireSync().inconsistent];
    },
  };

  const passed = {};
  const names = new Set(['patchAccountConfigurations']);
  for(let o = broker; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    Object.getOwnPropertyNames(o).filter(name => /^get[A-Z]/.test(name)).forEach(name => names.add(name));
  }
  names.forEach((name) => {
    // Called on the broker: its transport is bound to that instance.
    passed[name] = (...args) => broker[name](...args);
  });
  return Object.freeze({...passed, ...own});
}

/**
 * @description Differences between the cost-basis state and what the fills say.
 * @param {Object} p
 * @param {Object} p.book cost-basis.json book.
 * @param {Object} p.sleeve cost-basis.json sleeve.
 * @param {Object} p.summary From summarize.
 * @returns {string[]} differences
 */
function migrationDiffs({book, sleeve, summary}) {
  const diffs = [];
  for(const symbol of [...new Set([...Object.keys(book), ...summary.units.keys()])].sort()) {
    const isListed = Object.prototype.hasOwnProperty.call(book, symbol);
    const entry = isListed ? book[symbol] : {qty: 0, avgCost: null};
    const bookQty = entry ? entry.qty : null;
    const units = summary.units.get(symbol) || 0n;
    const bookUnits = typeof bookQty === 'number' ? unitsOrNull(bookQty.toFixed(9)) : null;
    if(bookUnits !== units) {
      diffs.push(`${symbol} quantity: cost-basis ${bookQty}, fills ${formatQty(units)}`);
    }
    const avg = summary.avgCost.get(symbol);
    const bookAvg = entry ? entry.avgCost : null;
    if(isListed && avg !== undefined
      && !(typeof bookAvg === 'number' && Math.abs(bookAvg - avg) <= AVG_COST_TOLERANCE)) {
      diffs.push(`${symbol} average cost: cost-basis ${bookAvg}, fills ${avg}`);
    }
  }
  const cents = n => Math.round(n * 100);
  if(!sleeve.realizedUnknown && cents(sleeve.realizedPnlUsd) !== cents(summary.realizedPnlUsd)) {
    diffs.push(`realized P&L: sleeve ${sleeve.realizedPnlUsd}, fills ${summary.realizedPnlUsd}`);
  }
  return diffs;
}

/**
 * @description Builds swing's ledger.jsonl, once, from its own orders' fills since the sleeve started. Refuses, writing
 *   nothing, unless the result equals cost-basis.json: quantity (to 1e-9) and average cost (within 1e-6) of every symbol
 *   on either side, and realized P&L to the cent when the sleeve knows it. Also refuses when a ledger exists, the sleeve
 *   has not started, any fill cannot be attributed, or more was sold than bought (which the average cost would not show). The
 *   ledger appears whole or not at all.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {string} p.stateDir Swing's state directory.
 * @param {Function} [p.now] Clock, returns a Date.
 * @param {Object} [p.journal] Journal.
 * @param {boolean} [p.isDry] Write nothing.
 * @param {string|null} [p.expect] Write only if sha256 is this (what an earlier dry call returned).
 * @returns {Promise<{fills: number, symbols: string[], sha256: string, proof: Object}>} what was (or, dry, would be) written:
 *   the fingerprint of its lines, and both sides of the comparison: {symbols: [{symbol, qty, costBasisQty, avgCost,
 *   costBasisAvgCost}], realizedPnlUsd, costBasisRealizedPnlUsd, isRealizedCompared}
 */
async function migrateSwing(options) {
  const {broker, stateDir, now = () => new Date(), journal = NO_JOURNAL, isDry = false, expect = null} = options;
  const agent = getAgent('swing');
  const refuse = why => new Error(`ledger migration refused: ${why}`);
  if(fs.existsSync(path.join(stateDir, LEDGER_FILE))) {
    throw refuse(`${LEDGER_FILE} already exists`);
  }
  const loaded = loadSleeve(stateDir);
  if(!loaded || !loaded.sleeve) {
    throw refuse('the sleeve has not started');
  }
  const {sleeve, book} = loaded;
  const floor = sleeveFloor(sleeve.startDate);
  if(floor > now()) {
    throw refuse(`the sleeve starts in the future (${sleeve.startDate})`);
  }
  const attribution = createAttribution({broker, journal});
  const nowMs = now().getTime();
  const readOrders = (after, until) => broker.getOrdersSince(after, until);
  attribution.note(await readWindows(readOrders, floor.getTime() - ORDER_LEAD_MS, nowMs));
  const readFills = (after, until) => broker.getFillActivitiesSince(after, until);
  const fills = parseActivities(await readWindows(readFills, floor.getTime(), nowMs)).filter(notBefore(floor));
  await lookUpOrders({fills, attribution, agentId: agent.id});
  const {own, heldBack} = classifyFills(fills, attribution, agent.id);
  if(heldBack.length) {
    const list = heldBack.map(f => `${clip(f.fillId)} (${f.reason})`).join('; ');
    throw refuse(`${heldBack.length} fill(s) could not be attributed: ${list}`);
  }
  const lines = orderedLines(own.map(f => lineOf(f, agent.id, attribution)));
  const summary = summarize(lines);
  const diffs = migrationDiffs({book, sleeve, summary});
  diffs.push(...summary.excess.map(e => `sold ${e.qty} more ${e.symbol} than was bought by then`));
  if(diffs.length) {
    throw refuse(diffs.join('; '));
  }
  const {sha256} = fingerprint(lines.map(l => JSON.stringify(l)));
  if(expect !== null && expect !== sha256) {
    throw refuse('the fills have changed since they were shown');
  }
  const symbols = [...summary.units.keys()].sort();
  const proof = {
    symbols: symbols.map(symbol => ({
      symbol,
      qty: formatQty(summary.units.get(symbol)),
      costBasisQty: book[symbol].qty,
      avgCost: summary.avgCost.get(symbol),
      costBasisAvgCost: book[symbol].avgCost,
    })),
    realizedPnlUsd: summary.realizedPnlUsd,
    costBasisRealizedPnlUsd: sleeve.realizedPnlUsd,
    isRealizedCompared: !sleeve.realizedUnknown,
  };
  if(!isDry) {
    createLedger(stateDir, lines);
    journal.write('ledger_migrated', {fills: lines.length, symbols});
  }
  return {fills: lines.length, symbols, sha256, proof};
}

module.exports = {createAgentView, costBasisDiffs, migrateSwing, readWindows};
