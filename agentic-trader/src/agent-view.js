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
 * again after it fails. Only sync({persist: true}) writes: the ledger and state/order-agent.json. Reads never write, and
 * persist false writes nothing. The journal belongs to the caller and is written either way.
 *
 * Attribution: an order's agent comes from its client_order_id, from the order lists (which sync reads first), else from
 * getOrder, at most 20 lookups per sync and none after 3 failures in a row. Only a definitive answer is remembered
 * ('swing', 'day' or 'none'), and it is saved as it comes. A fill whose order cannot be read, or that is malformed, is held
 * back: it is in no ledger and no position, it is listed by heldBackFills() so callers can stop buying its symbol, and it
 * is kept in the cache and tried again every sync, however old it gets.
 *
 * Alpaca publishes a fill's activity some time after the fill. What this agent's orders say has filled but the ledger does
 * not have yet (lagging()) is not sellable again, and is not a discrepancy (account-check.js).
 *
 * state/order-agent.json: {[order id]: 'swing'|'day'|'none'} plus three reserved keys: lastSyncAt (last successful sync),
 * ledger (fingerprint of the ledger then) and heldBack. A ledger that lost or changed lines since, or is missing, and a
 * cache that cannot be read, make sync read every fill since the sleeve started.
 */

const fs = require('fs');
const path = require('path');
const {agentOfClientOrderId, assertKnownAgent, getAgent} = require('./agents');
const {BrokerError} = require('./broker');
const {redactClip} = require('./journal');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {etMidnight} = require('./time');
const {
  LEDGER_FILE, appendLines, createLedger, fingerprint, formatQty, isSymbol, loadLedger, orderedLines, parsePrice,
  parseQty, parseTime, summarize, valueOf,
} = require('./lots');

const CACHE_FILE = 'order-agent.json';
// Reserved keys in the cache file, beside the order ids (which are UUIDs).
const RESERVED_KEYS = new Set(['lastSyncAt', 'ledger', 'heldBack']);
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
const MAX_LOOKUPS = 20;
const MAX_FAILURES_IN_A_ROW = 3;
const NS_PER_MS = 1000000n;
const AVG_COST_TOLERANCE = 1e-6;
const TERMINAL_ORDER_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced']);
const NO_JOURNAL = Object.freeze({write() {}});

/**
 * @description True for a non-empty string.
 * @param {*} v Candidate.
 * @returns {boolean} whether it is one
 */
const isText = v => typeof v === 'string' && v !== '';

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
 * @returns {Promise<Array>} rows, some of them more than once
 */
async function readWindows(read, sinceMs, nowMs) {
  const windows = [];
  let from = sinceMs;
  while(from + WINDOW_MS < nowMs) {
    windows.push([from, from + WINDOW_MS]);
    from += WINDOW_MS - WINDOW_OVERLAP_MS;
  }
  windows.push([from, null]);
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
 * @description Remembers which agent placed each order, for one agent's view.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {Object} p.journal Journal.
 * @param {Function} [p.onOrder] Called with every usable order.
 * @returns {Object} {answers (Map of order id -> 'swing'|'day'|'none'), clientOrderIds (Map), learn, note, lookUp, reset,
 *   tried (Set of order ids looked up since reset), failed (Map of order id -> why)}
 */
function createAttribution({broker, journal, onOrder = () => {}}) {
  const answers = new Map();
  const clientOrderIds = new Map();
  const failed = new Map();
  const tried = new Set();
  let failuresInARow = 0;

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
   * @returns {Promise<boolean>} whether it was read now
   */
  const lookUp = async (orderId) => {
    if(tried.has(orderId)) {
      return false;
    }
    if(tried.size >= MAX_LOOKUPS || failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      failed.set(orderId, 'order not looked up: too many lookups or failures in this run');
      return false;
    }
    tried.add(orderId);
    let why = 'order lookup returned no usable order';
    try {
      const o = await broker.getOrder(orderId);
      // An answer about any other order says nothing about this one.
      if(o && o.id === orderId && learn(o) !== null) {
        onOrder(o);
        failed.delete(orderId);
        failuresInARow = 0;
        return true;
      }
    } catch(err) {
      why = `order lookup failed: ${clip(String(err && err.message))}`;
    }
    failed.set(orderId, why);
    failuresInARow += 1;
    return false;
  };

  /**
   * @description Allows lookups again.
   */
  const reset = () => {
    failed.clear();
    tried.clear();
    failuresInARow = 0;
  };
  return {answers, clientOrderIds, learn, note, lookUp, reset, tried, failed};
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
 * @returns {Object} ledger line. planEntryId is null: neither the fill nor the order carries it.
 */
function lineOf(f, agentId, attribution) {
  const clientOrderId = attribution.clientOrderIds.get(f.orderId) || null;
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
    planEntryId: null,
    kind: kindOf(clientOrderId),
  };
}

/**
 * @description The instant a sleeve's first day starts (00:00 New York time).
 * @param {string} startDate YYYY-MM-DD.
 * @returns {Date} instant
 */
const sleeveFloor = startDate => etMidnight(new Date(`${startDate}T12:00:00.000Z`));

/**
 * @description True unless a parsed activity is from before an instant (an unreadable time never is).
 * @param {Date} floor Instant.
 * @returns {Function} filter
 */
const notBefore = floor => f => f.at === null || f.at >= BigInt(floor.getTime()) * NS_PER_MS;

/**
 * @description Reads the attribution cache. Anything malformed discards all of it (it can be rebuilt by looking up again
 *   from the sleeve start), journaled.
 * @param {string} stateDir State directory.
 * @param {Object} journal Journal.
 * @returns {{answers: Map<string, string>, lastSyncMs: (number|null), ledger: (Object|null), heldBack: Object[]}} cache;
 *   ledger is the ledger's fingerprint then, heldBack holds {row, isConflict}
 */
function readCache(stateDir, journal) {
  const empty = {answers: new Map(), lastSyncMs: null, ledger: null, heldBack: []};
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
    const {lastSyncAt, ledger = null, heldBack = []} = raw;
    const answers = new Map(Object.entries(raw).filter(([k]) => !RESERVED_KEYS.has(k)));
    check([...answers.values()].every(v => OWNERS.has(v)), 'unknown agent');
    check(ledger === null || (isObject(ledger) && Number.isInteger(ledger.lines) && ledger.lines >= 0
      && typeof ledger.sha256 === 'string'), 'malformed ledger fingerprint');
    check(Array.isArray(heldBack) && heldBack.every(h => isObject(h) && isObject(h.row)), 'malformed held-back fills');
    const lastSyncMs = lastSyncAt === undefined ? null : Number(parseTime(lastSyncAt) / NS_PER_MS);
    const rows = heldBack.map(h => ({row: h.row, isConflict: h.isConflict === true}));
    return {answers, lastSyncMs, ledger, heldBack: rows};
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
function writeCache(stateDir, {answers, lastSyncMs, ledger, heldBack}) {
  const out = Object.fromEntries(answers);
  if(lastSyncMs !== null) {
    out.lastSyncAt = new Date(lastSyncMs).toISOString();
  }
  if(ledger !== null) {
    out.ledger = ledger;
  }
  out.heldBack = heldBack;
  fs.mkdirSync(stateDir, {recursive: true});
  writeFileAtomic(path.join(stateDir, CACHE_FILE), `${JSON.stringify(out)}\n`);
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
 * @description True for an error that says Alpaca refused a request: any 4xx but 408 (timeout) and 429 (too many).
 * @param {*} err Error.
 * @returns {boolean} whether the request certainly did nothing
 */
const isRejection = err => err instanceof BrokerError
  && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;

/**
 * @description Creates one agent's view of the account. See the top of this file.
 * @param {Object} p
 * @param {Object} p.broker Broker (PaperBroker, FixtureBroker). Its data is untrusted.
 * @param {Object} p.agent Profile from getAgent.
 * @param {string} p.stateDir The agent's state directory.
 * @param {Object} [p.journal] {write(event, data)}.
 * @param {Function} [p.now] Clock, returns a Date.
 * @returns {Object} Frozen view. The broker's get* methods, with getPositions, getOpenOrders, getOrdersSince and
 *   getFillActivitiesSince narrowed to this agent; mode, patchAccountConfigurations, submitOrder and cancelOrder pass
 *   through; plus sync, book, lots, lagging, unattributed, heldBackFills and inconsistentSymbols.
 */
function createAgentView({broker, agent, stateDir, journal = NO_JOURNAL, now = () => new Date()}) {
  assertKnownAgent(agent);
  // This agent's orders seen by this view: order id -> {side, symbol, qty, filled (bigints), isFinal, submittedAt (ms)};
  // symbol, qty and filled are null when unreadable.
  const orders = new Map();
  // Sells that may have reached Alpaca although no usable answer came back: client order id -> {symbol, units}.
  const unanswered = new Map();
  // Result of the last completed sync; null before it, and after a failed one.
  let synced = null;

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
    const known = orders.get(o.id);
    if(known && known.isFinal && !isFinal) {
      return; // an older answer, read later
    }
    orders.set(o.id, {
      side: o.side === 'buy' ? 'buy' : 'sell',
      symbol: isSymbol(o.symbol) ? o.symbol : null,
      qty: unitsOrNull(o.qty),
      filled: unitsOrNull(o.filled_qty),
      isFinal,
      submittedAt: Date.parse(o.submitted_at),
    });
  };

  const attribution = createAttribution({broker, journal, onOrder: trackOrder});

  /**
   * @description Keeps this agent's orders, remembering what they fill.
   * @param {*} list Orders, untrusted.
   * @returns {Object[]} this agent's orders
   */
  const ownOrders = list => attribution.note(list).filter(o => agentOfClientOrderId(o.client_order_id) === agent.id);

  /**
   * @description Re-reads orders that were open when last seen and are no longer listed as open. One that cannot be read
   *   stays as it was: a sell stays fully reserved.
   * @param {Object[]} open This agent's open orders.
   */
  const refreshOrders = async (open) => {
    const listed = new Set(open.map(o => o.id));
    const gone = [...orders].filter(([id, o]) => !o.isFinal && !listed.has(id)).map(([id]) => id);
    for(const id of gone) {
      // eslint-disable-next-line no-await-in-loop
      if(!await attribution.lookUp(id)) {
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
  }));

  /**
   * @description True for an order whose fills are all from before the ledger starts.
   * @param {Object} o Tracked order.
   * @param {Date} floor Sleeve start.
   * @returns {boolean} whether to ignore it
   */
  const isOld = (o, floor) => o.isFinal && o.submittedAt < floor.getTime();

  /**
   * @description Units per order id that a ledger has.
   * @param {Object[]} lines Ledger lines.
   * @returns {Map<string, bigint>} units
   */
  const unitsByOrder = (lines) => {
    const out = new Map();
    lines.filter(l => l.type === 'fill').forEach((l) => {
      out.set(l.orderId, (out.get(l.orderId) || 0n) + parseQty(l.qty));
    });
    return out;
  };

  /**
   * @description Reads orders and new fills, attributes the fills, and (persist true) appends this agent's to its ledger.
   *   Looks back to min(now - 5 days, last successful sync - 1 day), never before the sleeve start; all the way to it when
   *   there is no known last sync, or the ledger is missing or has lost or changed lines since. Held-back fills are
   *   tried again however old they are. Throws on a malformed ledger or a failed read of orders or fills.
   * @param {Object} opts
   * @param {boolean} opts.persist Required. False (dry runs) keeps everything in memory and writes nothing.
   * @returns {Promise<{newFills: number, heldBack: number}>} counts
   */
  async function sync({persist} = {}) {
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
    const loaded = loadSleeve(stateDir);
    const floor = loaded && loaded.sleeve ? sleeveFloor(loaded.sleeve.startDate) : etMidnight(new Date(startedMs));
    const cache = readCache(stateDir, journal);
    cache.answers.forEach((owner, id) => attribution.answers.has(id) || attribution.answers.set(id, owner));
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
    /**
     * @description Saves what is known so far (persist true only).
     */
    const save = () => {
      if(persist) {
        writeCache(stateDir, {...cache, answers: attribution.answers});
      }
    };
    if(!isIntact && cache.lastSyncMs !== null) {
      // Before anything is read or written: a rebuild that fails part-way must not look like a finished one.
      cache.lastSyncMs = null;
      save();
    }
    let sinceMs = floor.getTime();
    if(isIntact && cache.lastSyncMs !== null) {
      const back = Math.min(startedMs - (LOOKBACK_DAYS * DAY_MS), cache.lastSyncMs - (RESYNC_DAYS * DAY_MS));
      sinceMs = Math.max(back, sinceMs);
    }

    // Orders before fills: whatever a sell fills from here on, seen or not, is already known to be reserved.
    const open = ownOrders(await broker.getOpenOrders());
    const ordersSinceMs = sinceMs - ORDER_LEAD_MS;
    ownOrders(await readWindows((after, until) => broker.getOrdersSince(after, until), ordersSinceMs, startedMs));
    await refreshOrders(open);
    save();

    const readFills = (after, until) => broker.getFillActivitiesSince(after, until);
    const recent = parseActivities(await readWindows(readFills, sinceMs, startedMs)).filter(notBefore(floor));
    // What Alpaca says now replaces what it said when the fill was held back.
    const recentKeys = new Set(recent.map(activityKey));
    const kept = cache.heldBack.map((h) => {
      const f = parseActivity(h.row);
      if(h.isConflict) {
        markConflict(f);
      }
      return f;
    }).filter(f => !recentKeys.has(activityKey(f))).filter(notBefore(floor));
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
    const attributed = classifyFills(fills, attribution, agent.id);

    const conflicts = fills.filter(f => inLedger.has(f.fillId) && inLedger.get(f.fillId) !== fillText(f));
    conflicts.forEach(f => journal.write('fill_conflict', {
      fillId: clip(f.fillId),
      reason: clip(f.error || 'differs from the ledger'),
    }));
    const conflictIds = new Set(conflicts.map(f => f.fillId));
    const fresh = attributed.own.filter(isNew).map(f => lineOf(f, agent.id, attribution));
    const all = [...lines, ...fresh];
    const applied = unitsByOrder(all);
    // A malformed row of an order that is finished, and wholly in the ledger, is missing nothing.
    const isAccounted = (f) => {
      const o = f.owner === agent.id ? orders.get(f.orderId) : null;
      return !!o && o.isFinal && o.filled !== null && o.filled > 0n && (applied.get(f.orderId) || 0n) >= o.filled;
    };
    const heldBack = attributed.heldBack.filter(f => isNew(f) && !isAccounted(f));
    journalHeldBack(heldBack);

    const summary = summarize(all);
    if(persist) {
      if(hasLedger) {
        appendLines(stateDir, fresh, {journal});
      } else {
        // Whole or not at all. An empty ledger says "nothing yet"; a missing one means every fill must be read again.
        createLedger(stateDir, fresh);
      }
      // Kept until resolved. A row with neither id can never be, so it counts only while Alpaca returns it.
      const pending = heldBack.filter(f => (f.owner === null || f.owner === agent.id) && (f.fillId || f.orderId));
      const wasTried = f => attribution.tried.has(f.orderId);
      const position = f => (rank.has(activityKey(f)) ? rank.get(activityKey(f)) : Infinity);
      const queue = [...pending].sort((a, b) =>
        Number(wasTried(a)) - Number(wasTried(b)) || (position(a) === position(b) ? 0 : position(a) - position(b)));
      writeCache(stateDir, {
        answers: attribution.answers,
        // While an applied fill is in dispute every sync reads the whole history, so the dispute is never forgotten.
        lastSyncMs: conflicts.length ? null : startedMs,
        ledger: conflicts.length ? null : fingerprint(loadLedger(stateDir).rows),
        heldBack: queue.map(f => ({row: f.raw, isConflict: !!f.isConflict})),
      });
    }
    summary.excess.forEach(e => journal.write('ledger_oversell', e));
    const conflictSymbols = lines.filter(l => conflictIds.has(l.fillId)).map(l => l.symbol);
    synced = {
      ...summary,
      floor,
      applied,
      heldBack: new Map(heldBack.map(f => [activityKey(f), f])),
      unattributed: netUnattributed({...attributed, heldBack}),
      // Malformed rows that are missing nothing, and conflicts with the ledger: not held back, also not by later reads.
      settled: new Set(attributed.heldBack.filter(f => !heldBack.includes(f)).map(activityKey)),
      inconsistent: [...new Set([...summary.excess.map(e => e.symbol), ...conflictSymbols])].sort(),
    };
    return {newFills: fresh.length, heldBack: heldBack.length};
  }

  /**
   * @description Units of a symbol that this agent's own sells have taken from the ledger's quantity, or may still take:
   *   what its sell orders filled that the ledger does not have, what open ones may still fill, sells whose submit got no
   *   usable answer, and held-back fills that may be this agent's sells. Anything not known to be a buy is a sell, and
   *   anything without a readable symbol counts for every symbol.
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {bigint|null} units; null when unknown (nothing is sellable)
   */
  const reservedUnits = (symbol, state) => {
    const amounts = [];
    const isAbout = s => s === null || s === symbol;
    const current = [...orders].filter(([, o]) => o.side === 'sell' && !isOld(o, state.floor));
    current.filter(([, o]) => isAbout(o.symbol)).forEach(([id, o]) => {
      const units = o.isFinal ? o.filled : o.qty;
      const left = units === null || o.symbol === null ? null : units - (state.applied.get(id) || 0n);
      amounts.push(left !== null && left < 0n ? 0n : left);
    });
    [...unanswered.values()].filter(u => isAbout(u.symbol)).forEach(u => amounts.push(u.units));
    const counted = new Set(current.map(([id]) => id));
    [...state.heldBack.values()]
      .filter(f => (f.owner === agent.id || f.owner === null) && f.side !== 'buy' && isAbout(f.symbol))
      .filter(f => !counted.has(f.orderId))
      .forEach(f => amounts.push(f.units));
    return amounts.includes(null) ? null : amounts.reduce((sum, u) => sum + u, 0n);
  };

  /**
   * @description This agent's positions, from its ledger. qty is the exact sum of its open FIFO lots. avg_entry_price is
   *   the moving average of ledger.js applyFill over the same lines, so it agrees with cost-basis.json; FIFO figures are
   *   in lots(). current_price is Alpaca's for the symbol, and market_value is qty at that price; both are null when
   *   Alpaca has no position or no usable price (journaled as position_price_missing), never invented. qty_available is
   *   own qty less own sells not yet in the ledger (reservedUnits), at most Alpaca's qty_available, and 0 while that
   *   cannot be known or the symbol is inconsistent.
   * @returns {Promise<Object[]>} positions, sorted by symbol: {symbol, qty, avg_entry_price, current_price, market_value,
   *   qty_available, side, asset_class}
   */
  async function getPositions() {
    const state = requireSync();
    const [positions, openOrders] = await Promise.all([broker.getPositions(), broker.getOpenOrders()]);
    ownOrders(openOrders);
    const alpaca = alpacaPositionsBySymbol(positions, journal);
    return [...state.units.keys()].sort().map((symbol) => {
      const qty = state.units.get(symbol);
      const theirs = alpaca.get(symbol) || {};
      let price = null;
      try {
        price = parsePrice(theirs.current_price) > 0n ? theirs.current_price : null;
      } catch(err) {
        // stays null
      }
      if(price === null) {
        journal.write('position_price_missing', {symbol, atAlpaca: alpaca.has(symbol)});
      }
      const reserved = state.inconsistent.includes(symbol) ? null : reservedUnits(symbol, state);
      const own = reserved === null || reserved > qty ? 0n : qty - reserved;
      const available = unitsOrNull(theirs.qty_available) || 0n;
      return {
        symbol,
        qty: formatQty(qty),
        avg_entry_price: decimalText(state.avgCost.get(symbol)),
        current_price: price,
        market_value: price === null ? null : valueOf(qty, price),
        qty_available: formatQty(own < available ? own : available),
        side: 'long',
        asset_class: isText(theirs.asset_class) ? theirs.asset_class : 'us_equity',
      };
    });
  }

  /**
   * @description This agent's FILL activities since an instant, as Alpaca returns them, each once, in (time, id) order.
   *   Fills that cannot be attributed are left out and added to heldBackFills().
   * @param {Date} after Instant.
   * @returns {Promise<Object[]>} activities
   */
  async function getFillActivitiesSince(after) {
    requireSync();
    const read = (from, until) => broker.getFillActivitiesSince(from, until);
    const fills = parseActivities(await readWindows(read, after.getTime(), now().getTime()));
    await lookUpOrders({fills, attribution, agentId: agent.id});
    const state = requireSync();
    const attributed = classifyFills(fills, attribution, agent.id);
    const fresh = attributed.heldBack.filter(f => notBefore(state.floor)(f) && !state.heldBack.has(activityKey(f)));
    const unseen = fresh.filter(f => !state.settled.has(activityKey(f)));
    journalHeldBack(unseen);
    unseen.forEach(f => state.heldBack.set(activityKey(f), f));
    return attributed.own.map(f => f.raw);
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
    sync,
    getPositions,
    getFillActivitiesSince,

    /**
     * @description This agent's open orders.
     * @returns {Promise<Object[]>} orders
     */
    async getOpenOrders() {
      return ownOrders(await broker.getOpenOrders());
    },

    /**
     * @description This agent's orders since an instant.
     * @param {Date} after Instant.
     * @returns {Promise<Object[]>} orders
     */
    async getOrdersSince(after) {
      return ownOrders(await broker.getOrdersSince(after));
    },

    /**
     * @description Passes through, and reserves the shares of a sell at once. When the answer is an error that may have
     *   reached Alpaca, or is not this order, the whole approved quantity stays reserved until the order is seen.
     * @param {Object} approved Gate-approved order.
     * @returns {Promise<Object>} Alpaca order
     */
    async submitOrder(...args) {
      const [approved] = args;
      let o;
      try {
        o = await broker.submitOrder(...args);
      } catch(err) {
        if(!isRejection(err)) {
          reserveUnanswered(approved);
        }
        throw err;
      }
      const isThisOrder = attribution.learn(o) !== null && !!approved && o.client_order_id === approved.clientOrderId
        && o.side === approved.side;
      if(attribution.learn(o) !== null) {
        trackOrder(o);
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
        trackOrder(o);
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
     * @description This agent's FIFO lots (see lots.js matchLots).
     * @returns {{open: Object[], closed: Object[]}} lots
     */
    lots() {
      const {open, closed} = requireSync();
      return {open, closed};
    },

    /**
     * @description Shares this agent's orders have filled, as far as this view has seen them (the order lists sync reads,
     *   its lookback), that are not in its ledger yet. buy is less any part that a sell already in the ledger has used up.
     *   For checkAccount, which says what to do about it.
     * @returns {Object|null} {[symbol]: {buy, sell} quantity strings, or null when unknown}; null when some order's symbol
     *   cannot be read. A symbol not listed has none.
     */
    lagging() {
      const state = requireSync();
      const out = new Map();
      const current = [...orders].filter(([, o]) => !isOld(o, state.floor));
      const late = ([id, o]) => (o.filled === null ? null : o.filled - (state.applied.get(id) || 0n));
      const entries = current.map(e => ({...e[1], units: late(e)})).filter(o => o.units === null || o.units > 0n);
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
     * @description Net of the fills neither agent placed, among those the last sync read (its lookback, not all history).
     *   Informational. A symbol not listed had none.
     * @returns {Object} {[symbol]: signed quantity string, or null when unknown}
     */
    unattributed() {
      return {...requireSync().unattributed};
    },

    /**
     * @description Fills that are in no ledger because they are malformed or their order could not be read. A null symbol
     *   means it could be any symbol.
     * @returns {Object[]} {fillId, orderId, symbol, side, qty, time, owner, reason}: null where unknown
     */
    heldBackFills() {
      return [...requireSync().heldBack.values()].map(f => ({
        fillId: f.fillId,
        orderId: f.orderId,
        symbol: f.symbol,
        side: f.side,
        qty: f.units === null ? null : formatQty(f.units),
        time: f.time,
        owner: f.owner,
        reason: f.reason,
      }));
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
 *   has not started, or any fill cannot be attributed. The ledger appears whole or not at all.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {string} p.stateDir Swing's state directory.
 * @param {Function} [p.now] Clock, returns a Date.
 * @param {Object} [p.journal] Journal.
 * @returns {Promise<{fills: number, symbols: string[]}>} what was written
 */
async function migrateSwing({broker, stateDir, now = () => new Date(), journal = NO_JOURNAL}) {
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
  if(diffs.length) {
    throw refuse(diffs.join('; '));
  }
  createLedger(stateDir, lines);
  const symbols = [...summary.units.keys()].sort();
  journal.write('ledger_migrated', {fills: lines.length, symbols});
  return {fills: lines.length, symbols};
}

module.exports = {createAgentView, migrateSwing};
