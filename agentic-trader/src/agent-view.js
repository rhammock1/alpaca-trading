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
 * Attribution: an order's agent comes from its client_order_id, from an order this view has already fetched, else
 * getOrder. Only a definitive answer is remembered ('swing', 'day' or 'none'). A fill whose order cannot be read, or that
 * is malformed, is held back: it is in no ledger and no position, it is listed by heldBackFills() so callers can stop
 * buying its symbol, and later syncs look back far enough to try it again.
 */

const fs = require('fs');
const path = require('path');
const {agentOfClientOrderId, assertKnownAgent, getAgent} = require('./agents');
const {redactClip} = require('./journal');
const {loadSleeve, writeFileAtomic} = require('./ledger');
const {etMidnight} = require('./time');
const {
  LEDGER_FILE, appendLines, createLedger, formatQty, isSymbol, orderedLines, parsePrice, parseQty, parseTime,
  readLedger, summarize, valueOf,
} = require('./lots');

const CACHE_FILE = 'order-agent.json';
// Reserved key in the cache file, beside the order ids (which are UUIDs).
const LAST_SYNC_KEY = 'lastSyncAt';
const OWNERS = new Set(['swing', 'day', 'none']);
const DAY_MS = 24 * 60 * 60 * 1000;
const LOOKBACK_DAYS = 5;
const RESYNC_DAYS = 1;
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
    // The cache's own key can never be an order id.
    orderId: isText(f.order_id) && f.order_id !== LAST_SYNC_KEY ? f.order_id : null,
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
 * @description Parses activities, in (time, id) order, each id once. Copies of one id that differ are marked as errors.
 * @param {*} rows Activities, untrusted.
 * @returns {Object[]} parsed activities
 */
function parseActivities(rows) {
  if(!Array.isArray(rows)) {
    throw new Error('unexpected activities response');
  }
  const byId = new Map();
  const out = [];
  for(const raw of rows) {
    const f = parseActivity(raw);
    const first = f.fillId === null ? undefined : byId.get(f.fillId);
    if(!first) {
      out.push(f);
      byId.set(f.fillId, f);
    } else if(fillText(first) !== fillText(f)) {
      first.error = 'activities with the same id differ';
    }
  }
  // Unreadable times and ids sort first; they are all held back.
  const id = f => f.fillId || '';
  const compareIds = (a, b) => (id(a) < id(b) ? -1 : Number(id(a) > id(b)));
  return out.sort((a, b) => Number((a.at || 0n) - (b.at || 0n)) || compareIds(a, b));
}

/**
 * @description Remembers which agent placed each order, for one agent's view.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {Object} p.journal Journal.
 * @returns {Object} {answers (Map of order id -> 'swing'|'day'|'none'), clientOrderIds (Map), learn, note, resolve}
 */
function createAttribution({broker, journal}) {
  const answers = new Map();
  const clientOrderIds = new Map();

  /**
   * @description Learns from an order. Only an order with both ids says anything.
   * @param {*} o Order, untrusted.
   * @returns {string|null} 'swing', 'day' or 'none'; null when the order is malformed
   */
  const learn = (o) => {
    const usable = !!o && typeof o === 'object' && isText(o.id) && o.id !== LAST_SYNC_KEY && isText(o.client_order_id);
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
      if(!isUsable) {
        journal.write('order_malformed', {order: clip(o)});
      }
      return isUsable;
    });
  };

  /**
   * @description Who placed an order. Looks it up when nothing already known answers.
   * @param {string} orderId Order id.
   * @param {string} detailsFor Agent whose orders also need their client order id.
   * @param {Map<string, string>} failed Lookups that failed in this pass (order id -> reason), so each is tried once.
   * @returns {Promise<{owner: (string|null), reason: (string|null)}>} owner is null when unknown
   */
  const resolve = async (orderId, detailsFor, failed) => {
    const known = answers.get(orderId);
    const isEnough = known && (known !== detailsFor || clientOrderIds.has(orderId));
    if(!isEnough && !failed.has(orderId)) {
      try {
        const o = await broker.getOrder(orderId);
        // An answer about any other order says nothing about this one.
        if(!o || o.id !== orderId || learn(o) === null) {
          failed.set(orderId, 'order lookup returned no usable order');
        }
      } catch(err) {
        failed.set(orderId, `order lookup failed: ${clip(String(err && err.message))}`);
      }
    }
    const owner = answers.get(orderId) || null;
    return {owner, reason: owner ? null : failed.get(orderId)};
  };
  return {answers, clientOrderIds, learn, note, resolve};
}

/**
 * @description Attributes parsed activities.
 * @param {Object[]} fills Parsed activities.
 * @param {Object} attribution From createAttribution.
 * @param {string} agentId The view's agent.
 * @returns {Promise<{own: Object[], none: Object[], heldBack: Object[]}>} own: this agent's; none: neither agent's;
 *   heldBack: malformed or unattributable, each with owner (null when unknown) and reason
 */
async function attributeFills(fills, attribution, agentId) {
  const out = {own: [], none: [], heldBack: []};
  const failed = new Map();
  for(const f of fills) {
    // eslint-disable-next-line no-await-in-loop
    const who = f.orderId ? await attribution.resolve(f.orderId, agentId, failed) : {owner: null, reason: null};
    if(f.error || !who.owner) {
      out.heldBack.push({...f, owner: who.owner, reason: f.error || who.reason});
    } else if(who.owner === agentId) {
      out.own.push(f);
    } else if(who.owner === 'none') {
      out.none.push(f);
    }
  }
  return out;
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
 * @returns {{answers: Map<string, string>, lastSyncMs: (number|null)}} cache
 */
function readCache(stateDir, journal) {
  const empty = {answers: new Map(), lastSyncMs: null};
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
    const raw = JSON.parse(text);
    if(!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('not an object');
    }
    const entries = Object.entries(raw);
    const lastSync = entries.find(([k]) => k === LAST_SYNC_KEY);
    const answers = new Map(entries.filter(([k]) => k !== LAST_SYNC_KEY));
    const lastSyncMs = lastSync ? Number(parseTime(lastSync[1]) / NS_PER_MS) : null;
    if(![...answers.values()].every(v => OWNERS.has(v))) {
      throw new Error('unknown agent');
    }
    return {answers, lastSyncMs};
  } catch(err) {
    journal.write('order_agent_cache_unreadable', {error: clip(err.message)});
    return empty;
  }
}

/**
 * @description Writes the attribution cache atomically.
 * @param {string} stateDir State directory.
 * @param {Map<string, string>} answers Order id -> 'swing'|'day'|'none'.
 * @param {number|null} lastSyncMs Last successful sync.
 */
function writeCache(stateDir, answers, lastSyncMs) {
  const out = Object.fromEntries(answers);
  if(lastSyncMs !== null) {
    out[LAST_SYNC_KEY] = new Date(lastSyncMs).toISOString();
  }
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
 * @description Creates one agent's view of the account. See the top of this file.
 * @param {Object} p
 * @param {Object} p.broker Broker (PaperBroker, FixtureBroker). Its data is untrusted.
 * @param {Object} p.agent Profile from getAgent.
 * @param {string} p.stateDir The agent's state directory.
 * @param {Object} [p.journal] {write(event, data)}.
 * @param {Function} [p.now] Clock, returns a Date.
 * @returns {Object} Frozen view. The broker's get* methods, with getPositions, getOpenOrders, getOrdersSince and
 *   getFillActivitiesSince narrowed to this agent; mode, patchAccountConfigurations, submitOrder and cancelOrder pass
 *   through; plus sync, book, lots, unattributed, heldBackFills and inconsistentSymbols.
 */
function createAgentView({broker, agent, stateDir, journal = NO_JOURNAL, now = () => new Date()}) {
  assertKnownAgent(agent);
  const attribution = createAttribution({broker, journal});
  // Own sell orders seen by this view: order id -> {symbol, units (bigint, null = unknown), isFinal, submittedAt (ms)}.
  const sells = new Map();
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
   * @description Remembers how many shares one of this agent's sell orders has taken or may still take. Never throws.
   * @param {*} o Order, untrusted.
   */
  const trackSell = (o) => {
    if(attribution.learn(o) !== agent.id || o.side === 'buy') {
      return;
    }
    const isFinal = TERMINAL_ORDER_STATUSES.has(o.status);
    const known = sells.get(o.id);
    if(known && known.isFinal && !isFinal) {
      return; // an older answer, read later
    }
    sells.set(o.id, {
      symbol: isSymbol(o.symbol) ? o.symbol : null,
      units: unitsOrNull(isFinal ? o.filled_qty : o.qty),
      isFinal,
      submittedAt: Date.parse(o.submitted_at),
    });
  };

  /**
   * @description Keeps this agent's orders, remembering its sells.
   * @param {*} orders Orders, untrusted.
   * @returns {Object[]} this agent's orders
   */
  const ownOrders = (orders) => {
    const own = attribution.note(orders).filter(o => agentOfClientOrderId(o.client_order_id) === agent.id);
    own.forEach(trackSell);
    return own;
  };

  /**
   * @description Re-reads sell orders that were open when last seen and are no longer listed as open. One that cannot be
   *   read stays fully reserved.
   * @param {Object[]} open This agent's open orders.
   */
  const refreshSells = async (open) => {
    const listed = new Set(open.map(o => o.id));
    for(const [id, sell] of sells) {
      if(!sell.isFinal && !listed.has(id)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const o = await broker.getOrder(id);
          if(o && o.id === id) {
            trackSell(o);
          }
        } catch(err) {
          journal.write('order_refresh_failed', {orderId: clip(id), error: clip(String(err && err.message))});
        }
      }
    }
  };

  /**
   * @description Journals held-back fills.
   * @param {Object[]} heldBack Held-back fills.
   */
  const journalHeldBack = (heldBack) => {
    heldBack.forEach(f => journal.write('fill_held_back', {fillId: clip(f.fillId), orderId: clip(f.orderId), symbol: f.symbol, reason: f.reason}));
  };

  /**
   * @description Reads new fills, attributes them, and (persist true) appends this agent's to its ledger.
   *   Looks back to min(now - 5 days, last successful sync - 1 day), never before the sleeve start; all the way to it when
   *   there is no known last sync or no ledger yet. Throws on a malformed ledger or a failed read of fills or open orders.
   * @param {Object} opts
   * @param {boolean} opts.persist Required. False (dry runs) keeps everything in memory and writes nothing.
   * @returns {Promise<{newFills: number, heldBack: number}>} counts
   */
  async function sync({persist} = {}) {
    if(typeof persist !== 'boolean') {
      throw new Error('sync needs persist: true or false');
    }
    synced = null;
    const startedMs = now().getTime();
    const hasLedger = fs.existsSync(path.join(stateDir, LEDGER_FILE));
    const lines = readLedger(stateDir, {journal});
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
    let since = floor;
    if(hasLedger && cache.lastSyncMs !== null) {
      const back = Math.min(startedMs - (LOOKBACK_DAYS * DAY_MS), cache.lastSyncMs - (RESYNC_DAYS * DAY_MS));
      since = new Date(Math.max(back, floor.getTime()));
    }
    // Open orders first: a sell that fills after this is still known, and stays reserved until its fill is in the ledger.
    await refreshSells(ownOrders(await broker.getOpenOrders()));
    const fills = parseActivities(await broker.getFillActivitiesSince(since)).filter(notBefore(floor));
    const attributed = await attributeFills(fills, attribution, agent.id);

    const inLedger = new Map(lines.filter(l => l.type === 'fill').map(l => [l.fillId, fillText({...l, units: parseQty(l.qty), at: parseTime(l.time), error: null})]));
    const conflicts = fills.filter(f => inLedger.has(f.fillId) && inLedger.get(f.fillId) !== fillText(f));
    conflicts.forEach(f => journal.write('fill_conflict', {fillId: clip(f.fillId), reason: clip(f.error || 'differs from the ledger')}));
    const conflictIds = new Set(conflicts.map(f => f.fillId));
    const heldBack = attributed.heldBack.filter(f => !inLedger.has(f.fillId));
    journalHeldBack(heldBack);
    const fresh = attributed.own.filter(f => !inLedger.has(f.fillId)).map(f => lineOf(f, agent.id, attribution));

    const all = [...lines, ...fresh];
    const summary = summarize(all);
    if(persist) {
      if(hasLedger || fresh.length) {
        appendLines(stateDir, fresh, {journal});
      } else {
        // An empty ledger says "nothing yet"; a missing one means every fill must be read again.
        createLedger(stateDir, []);
      }
      // Never past a fill that still has to be applied. One with no readable time keeps the previous value.
      const pending = heldBack.filter(f => f.owner === null || f.owner === agent.id);
      const times = pending.map(f => (f.at === null ? cache.lastSyncMs : Number(f.at / NS_PER_MS)));
      const lastSyncMs = times.includes(null) ? null : Math.min(startedMs, ...times);
      writeCache(stateDir, attribution.answers, lastSyncMs);
    }
    summary.excess.forEach(e => journal.write('ledger_oversell', e));
    const sold = new Map();
    all.filter(l => l.side === 'sell' && l.type === 'fill').forEach((l) => {
      sold.set(l.orderId, (sold.get(l.orderId) || 0n) + parseQty(l.qty));
    });
    const conflictSymbols = lines.filter(l => conflictIds.has(l.fillId)).map(l => l.symbol);
    synced = {
      ...summary,
      floor,
      sold,
      heldBack: new Map(heldBack.map((f, i) => [f.fillId || `unidentified ${i}`, f])),
      unattributed: netUnattributed({...attributed, heldBack}),
      inconsistent: [...new Set([...summary.excess.map(e => e.symbol), ...conflictSymbols])].sort(),
    };
    return {newFills: fresh.length, heldBack: heldBack.length};
  }

  /**
   * @description Units of a symbol that this agent's own sells have taken from the ledger's quantity, or may still take:
   *   open sells, sells that filled without their fills having reached the ledger, and held-back sells that may be ours.
   * @param {string} symbol Symbol.
   * @param {Object} state Last sync's result.
   * @returns {bigint|null} units; null when unknown (nothing is sellable)
   */
  const reservedUnits = (symbol, state) => {
    let total = 0n;
    for(const [id, sell] of sells) {
      const isOld = sell.isFinal && sell.submittedAt < state.floor.getTime(); // before the ledger starts
      if(!isOld && (sell.symbol === null || sell.symbol === symbol)) {
        if(sell.units === null || sell.symbol === null) {
          return null;
        }
        const left = sell.units - (state.sold.get(id) || 0n);
        total += left > 0n ? left : 0n;
      }
    }
    for(const f of state.heldBack.values()) {
      const mayBeOurs = f.owner === agent.id || f.owner === null;
      if(mayBeOurs && f.symbol === symbol && f.side === 'sell' && !sells.has(f.orderId)) {
        if(f.units === null && f.owner === agent.id) {
          return null;
        }
        total += f.units || 0n;
      }
    }
    return total;
  };

  /**
   * @description This agent's positions, from its ledger. qty is the exact sum of its open FIFO lots. avg_entry_price is
   *   the moving average of ledger.js applyFill over the same lines, so it agrees with cost-basis.json; FIFO figures are
   *   in lots(). current_price is Alpaca's for the symbol, and market_value is qty at that price; both are null when
   *   Alpaca has no position or no usable price (journaled as position_price_missing), never invented. qty_available is
   *   own qty less own sells not yet in the ledger, at most Alpaca's qty_available, never below 0.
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
      const reserved = reservedUnits(symbol, state);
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
    const fills = parseActivities(await broker.getFillActivitiesSince(after));
    const {own, heldBack} = await attributeFills(fills, attribution, agent.id);
    const state = requireSync();
    const fresh = heldBack.filter(f => f.fillId && notBefore(state.floor)(f) && !state.heldBack.has(f.fillId));
    journalHeldBack(fresh);
    fresh.forEach(f => state.heldBack.set(f.fillId, f));
    return own.map(f => f.raw);
  }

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
     * @description Passes through, and reserves the shares of a sell at once.
     * @param {Object} approved Gate-approved order.
     * @returns {Promise<Object>} Alpaca order
     */
    async submitOrder(...args) {
      const o = await broker.submitOrder(...args);
      trackSell(o);
      return o;
    },

    /**
     * @description Passes through, and frees the shares a finished sell did not take.
     * @param {Object} cancel Gate-issued cancel.
     * @returns {Promise<Object>} last read of the Alpaca order
     */
    async cancelOrder(...args) {
      const o = await broker.cancelOrder(...args);
      trackSell(o);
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
  const fills = parseActivities(await broker.getFillActivitiesSince(floor)).filter(notBefore(floor));
  const {own, heldBack} = await attributeFills(fills, attribution, agent.id);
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
