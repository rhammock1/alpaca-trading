/*
 * One agent's picture of the shared account for one account-lock hold: its AgentView, synced, and the account check.
 *
 * open: sync this agent's view (and, in memory only and within a deadline, the other agent's). reconcile(): book the fills.
 * check(), called first by buildSnapshot: read Alpaca's positions and open orders once, and compare them with both books
 * (account-check.js). When something does not add up, everything is synced and read once more before it counts: a fill
 * between two reads looks just like a dispute. A second look that fails takes away nothing the first one proved. The
 * snapshot then uses the positions and open orders that were compared, never others; its own reads are started together with
 * theirs. The exits wait for all of this, so what does not depend on another read is read in parallel with it. A look's
 * positions do depend on the sync: they are always read after its fills.
 *
 * What it means for trading (status()): a disputed symbol is not bought, and not sold while it is `short`. Anything that
 * cannot be known (a failed sync, the other agent's books, a held-back fill) stops buys. Sells go on from the positions
 * the view can prove; when the sync cannot complete at all there are none, so nothing can be sold.
 *
 * Alerts and the journal: each held-back fill, lost line and so on at most once a day. What lagging fills cause is not
 * alerted before a second run sees it. Shares that are extra: see tellExtra.
 */

const fs = require('fs');
const path = require('path');
const {createAgentView, costBasisDiffs} = require('./agent-view');
const {checkAccount} = require('./account-check');
const {accountLockPathFor} = require('./account-lock');
const {getAgent, agentOfClientOrderId} = require('./agents');
const {reconcileFillsAndLedger, recordOrderFills, writeFileAtomic} = require('./ledger');
const {formatQty, parseQty, parseSignedQty} = require('./lots');
const {ACCOUNT_LOCK_PATH} = require('./paths');
const {readJournal, redactClip} = require('./journal');
const {alertDaily, markAlertSent, notifyOnce} = require('./notify');
const {deadlinesFor, withDeadline} = require('./deadline');
const {startAll} = require('./start-all');
const {etDate} = require('./time');

const OTHER = Object.freeze({swing: 'day', day: 'swing'});
const HIGH = Object.freeze({thread: 'ops', priority: 'high'});
const EPSILON_UNITS = 1000n; // 1e-6 shares
// How many shares more than the agents own were last alerted about, by `account_extra:<symbol>`. Kept until it adds up again.
const EXTRA_FILE = 'extra-alerts.json';
// Shares that are nobody's are the owner's, as a rule: one agent says so, the other one only when their number changes.
const QUIET_ABOUT_EXTRA = 'day';
// View events journaled at most once a day, and the fields that tell them apart.
const DAILY_EVENTS = Object.freeze({
  fill_held_back: ['fillId', 'orderId', 'symbol'],
  ledger_oversell: ['fillId', 'symbol'],
  fills_missing: ['orderId'],
  ledger_incomplete: [],
  adjustment_mismatch: ['id'],
  possible_double_count: ['symbol', 'orderId'],
  account_disputed: ['symbol', 'status', 'excess'],
  account_unreadable: [],
  attribution_sync_failed: ['sells'],
  other_agent_unreadable: [],
  cost_basis_disagrees: [],
  sale_waits_for_purchase: ['symbol'],
});
const READS_SHARED = new Set(['getPositions', 'getOpenOrders']);
// Lists read from an instant on, and the field that says when a row happened.
const LISTS_SHARED = Object.freeze({getOrdersSince: 'submitted_at', getFillActivitiesSince: 'transaction_time'});

/**
 * @description The state directory of the other agent: the profile's for this program's own directories; for a directory
 *   elsewhere (a test's temp dir) there is none.
 * @param {Object} agent Profile.
 * @param {string} stateDir This agent's state directory.
 * @returns {string|null} directory
 */
function otherStateDirFor(agent, stateDir) {
  return accountLockPathFor(stateDir) === ACCOUNT_LOCK_PATH ? getAgent(OTHER[agent.id]).stateDir : null;
}

/**
 * @description A row of the account check; one that is extra says by how much.
 * @param {Object} r Row.
 * @returns {Object} row
 */
function withExcess(r) {
  if(r.status !== 'extra') {
    return r;
  }
  const owned = parseQty(r.swing) + parseQty(r.day) + parseSignedQty(r.lagging);
  return {...r, excess: formatQty(parseSignedQty(r.alpaca) - owned)};
}

/**
 * @description Whether two quantities are the same, within 1e-6.
 * @param {*} a Quantity string; anything else is not the same.
 * @param {string} b Quantity string.
 * @returns {boolean} whether they are
 */
function isSameQty(a, b) {
  try {
    const diff = parseQty(a) - parseQty(b);
    return diff <= EPSILON_UNITS && diff >= -EPSILON_UNITS;
  } catch(err) {
    return false;
  }
}

/**
 * @description What was last alerted about shares that are extra.
 * @param {string} stateDir State directory.
 * @returns {Object} key -> quantity; {} when there is nothing, or it cannot be read (then it is said again)
 */
function readExtra(stateDir) {
  try {
    const told = JSON.parse(fs.readFileSync(path.join(stateDir, EXTRA_FILE), 'utf8'));
    return told && typeof told === 'object' && !Array.isArray(told) ? told : {};
  } catch(err) {
    return {};
  }
}

/**
 * @description Identity of a daily event.
 * @param {string} event Event.
 * @param {Object} data Its fields.
 * @returns {string} key
 */
const dailyKey = (event, data) => [event, ...DAILY_EVENTS[event].map(k => String(data[k]))].join('|');

/**
 * @description A journal that writes each daily event once per ET day (dry runs included: the journal itself remembers),
 *   and keeps them all, written or not, in `seen`.
 * @param {Object} journal Journal.
 * @param {string} logDir Journal directory.
 * @returns {{write: Function, seen: Object[], wasWritten: Function}} journal; wasWritten(event, data) says whether an
 *   earlier run wrote it today
 */
function dailyJournal(journal, logDir) {
  const today = readJournal(etDate(), logDir).filter(r => DAILY_EVENTS[r.event]);
  const earlier = new Set(today.filter(r => r.cycleId !== journal.cycleId).map(r => dailyKey(r.event, r)));
  const written = new Set(today.map(r => dailyKey(r.event, r)));
  const seen = [];
  return {
    seen,
    wasWritten: (event, data = {}) => earlier.has(dailyKey(event, data)),
    write: (event, data = {}) => {
      if(!DAILY_EVENTS[event]) {
        journal.write(event, data);
        return;
      }
      const key = dailyKey(event, data);
      if(!seen.some(s => s.key === key)) {
        seen.push({key, event, data});
      }
      if(!written.has(key)) {
        written.add(key);
        journal.write(event, data);
      }
    },
  };
}

/**
 * @description The broker, with reads shared: positions and open orders are read once until refresh(), so the check, the
 *   views and the snapshot look at the same ones; and a list of fills, or (while a sync runs) of orders, serves every later
 *   request it covers, until refreshAll(). So the settled-cash estimate may use fills that are seconds older than the
 *   account's cash; a sale that filled in between counts as settled for that run, and the sleeve still caps buys.
 * @param {Object} broker Broker.
 * @returns {Object} the broker's methods that views use, and refresh, refreshAll, shareOrders, keep and restore;
 *   and getOrdersAnew (getOrdersSince, never shared)
 */
function sharedReads(broker) {
  let moments = new Map();
  let lists = [];
  let isSharingOrders = false;
  const out = {
    mode: broker.mode,
    getOrdersAnew: (after, until) => broker.getOrdersSince(after, until),
    refresh: () => {
      moments = new Map();
    },
    refreshAll: () => {
      moments = new Map();
      lists = [];
    },
    shareOrders: (on) => {
      isSharingOrders = on;
    },
    keep: () => moments,
    restore: (kept) => {
      moments = kept;
    },
  };
  const names = new Set(['patchAccountConfigurations', 'submitOrder', 'cancelOrder']);

  /**
   * @description Makes a read, or repeats the answer it gave since the last refresh. A failed one is not remembered.
   * @param {string} name Method.
   * @returns {Promise<*>} answer
   */
  const once = async (name) => {
    const cache = moments;
    if(!cache.has(name)) {
      cache.set(name, (async () => broker[name]())());
    }
    const mine = cache.get(name);
    try {
      return await mine;
    } catch(err) {
      if(cache.get(name) === mine) {
        cache.delete(name);
      }
      throw err;
    }
  };

  /**
   * @description Rows of a list, from one read earlier if it covers the request. Rows whose time is unreadable are always
   *   passed on.
   * @param {string} name Method.
   * @param {Date} after Exclusive start.
   * @param {Date} [until] Exclusive end.
   * @returns {Promise<Object[]>} rows
   */
  const listSince = async (name, after, until) => {
    if(name === 'getOrdersSince' && !isSharingOrders) {
      return broker[name](after, until);
    }
    const covers = l => l.name === name && l.after <= after.getTime()
      && (l.until === null || (until !== undefined && until.getTime() <= l.until));
    const known = lists.find(covers);
    if(known) {
      const isIn = (r) => {
        const at = Date.parse(r && r[LISTS_SHARED[name]]);
        return !(at <= after.getTime()) && !(until && at >= until.getTime());
      };
      return known.rows.filter(isIn);
    }
    // A read that is overtaken by refreshAll must not be found by what comes after it.
    const mine = lists;
    const rows = await broker[name](after, until);
    if(Array.isArray(rows)) {
      mine.push({name, after: after.getTime(), until: until ? until.getTime() : null, rows});
    }
    return rows;
  };

  for(let o = broker; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    Object.getOwnPropertyNames(o).filter(name => /^get[A-Z]/.test(name)).forEach(name => names.add(name));
  }
  names.forEach((name) => {
    // Called on the broker: its transport is bound to that instance.
    if(READS_SHARED.has(name)) {
      out[name] = () => once(name);
    } else if(LISTS_SHARED[name]) {
      out[name] = (after, until) => listSince(name, after, until);
    } else {
      out[name] = (...args) => broker[name](...args);
    }
  });
  return out;
}

/**
 * @description Syncs this agent's view. When only its saving failed, the sync is made again in memory: its positions are as
 *   good, so sells go on.
 * @param {Object} view View.
 * @param {boolean} persist Save it.
 * @param {Promise|null} ready See the view's sync.
 * @returns {Promise<{ok: boolean, saved: boolean, error: (Error|null), newFills: number}>} result
 */
async function syncOwn(view, persist, ready) {
  const failed = error => ({ok: false, saved: false, error, newFills: 0});
  try {
    const {newFills} = await view.sync({persist, ready});
    return {ok: true, saved: persist, error: null, newFills};
  } catch(err) {
    if(!err.isSaveFailure) {
      return failed(err);
    }
    try {
      const {newFills} = await view.sync({persist: false, ready});
      return {ok: true, saved: false, error: err, newFills};
    } catch(again) {
      return failed(again);
    }
  }
}

/**
 * @description The other agent's side of the account check, read without writing anything, within a deadline (this agent's
 *   sells wait for it). Its orders are not looked up one by one: what its cache and the order lists say has to do.
 * @param {Object} p {raw, id, stateDir (null: none), deadlines}.
 * @returns {Promise<{state: string, book: Object, lagging: (Object|null), newFills: number, error: (string|null),
 *   tookMs: number}>} state: 'none' (no state directory: it owns nothing), 'ok' or 'unreadable'
 */
async function readOther({raw, id, stateDir, deadlines}) {
  const startedMs = Date.now();
  const result = rest => ({book: {}, lagging: {}, newFills: 0, error: null, tookMs: Date.now() - startedMs, ...rest});
  if(!stateDir || !fs.existsSync(stateDir)) {
    return result({state: 'none'});
  }
  const getOrder = async () => {
    throw new Error('not looked up for the other agent');
  };
  try {
    const view = createAgentView({broker: {...raw, getOrder}, agent: getAgent(id), stateDir, deadlines});
    const {expired, value} = await withDeadline(deadlines.otherSyncMs, 0, () => view.sync({persist: false}));
    if(expired) {
      return result({state: 'unreadable', error: `not read within ${deadlines.otherSyncMs / 1000} s`});
    }
    return result({state: 'ok', book: view.book(), lagging: view.lagging(), newFills: value.newFills});
  } catch(err) {
    return result({state: 'unreadable', error: redactClip(err.message, 200)});
  }
}

/**
 * @description Opens the session: syncs (see the top of this file). What goes wrong is in `failed`, `syncError` and status();
 *   it throws only what p.ready rejects with. Its check() must run before positions are read; buildSnapshot sees to that.
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {Object} p.agent Profile from getAgent.
 * @param {string} p.stateDir The agent's state directory.
 * @param {string|null} [p.otherStateDir] The other agent's; null: it has none.
 * @param {string} p.logDir Journal directory.
 * @param {Object} p.journal Journal.
 * @param {Object} p.alertCtx {stateDir, journal, isDry, notify, today?}.
 * @param {boolean} p.persist Save the sync (false in dry runs).
 * @param {Object} [p.deadlines] See deadline.js.
 * @param {Promise} [p.ready] Something to wait for while the orders are read already. As if the session were opened after it:
 *   until it resolves nothing is written, journaled or alerted here, and if it rejects nothing ever is.
 * @returns {Promise<Object>} session {view, raw, agent, otherStateDir, takenAt, failed, saved, syncError, check, recheck,
 *   status, reconcile, recordOrderFills, raiseAlerts}. view and takenAt may change during check().
 */
async function openAccountSession(p) {
  const {broker, agent, stateDir, logDir, journal, alertCtx, persist, deadlines = deadlinesFor(), ready = null} = p;
  const {otherStateDir = otherStateDirFor(agent, stateDir)} = p;
  const otherId = OTHER[agent.id];
  const daily = dailyJournal(journal, logDir);
  const raw = sharedReads(broker);
  const raised = new Set();
  let view;
  let own;
  let other;
  let takenAt = new Date();
  let rows = [];
  let isUnreadable = false;
  let isChecked = false;
  let checkError = null;
  let disagrees = false;
  let waiting = []; // symbols with a sale that is not booked until its purchase is
  let isBookingFailed = false;
  let booking = null; // the last reconcile's arguments
  let reads = null; // what the look that counts read for its caller (see check)
  // What a sync notes before `ready` (about its files, in the first syncs of the session): written once it resolves.
  let early = ready === null ? null : [];
  const viewJournal = {write: (event, data) => (early ? early.push([event, data]) : daily.write(event, data))};
  if(ready) {
    ready.then(() => {
      const notes = early;
      early = null;
      notes.forEach(note => daily.write(...note));
    }, () => {});
  }

  /**
   * @description Syncs both agents with a fresh view of this one.
   * @param {Object|null} before The other agent's side so far; kept when reading it was slow.
   * @param {Promise|null} [wait] See the view's sync (ready).
   * @returns {Promise<Object>} {view, own, other}
   */
  const syncBoth = async (before = null, wait = null) => {
    raw.refreshAll();
    raw.shareOrders(true);
    try {
      const tell = (key, message) => {
        alert(key, message, {thread: 'ops', priority: 'high'}, true); // eslint-disable-line no-use-before-define
      };
      const fresh = createAgentView({broker: raw, agent, stateDir, journal: viewJournal, deadlines, alert: tell});
      const result = await syncOwn(fresh, persist, wait);
      if(!result.ok) {
        return {view: fresh, own: result, other: null};
      }
      const isSlow = before && before.tookMs > deadlines.otherSlowMs;
      const theirs = isSlow ? before : await readOther({raw, id: otherId, stateDir: otherStateDir, deadlines});
      return {view: fresh, own: result, other: theirs};
    } finally {
      raw.shareOrders(false);
    }
  };

  /**
   * @description Compares positions with both books. Where the other agent's are unknown, or cannot be compared, it counts
   *   as owning nothing, and only what is short even so is reported: that follows from this agent's own book alone.
   * @param {Object[]} alpacaPositions Alpaca's positions.
   * @returns {{rows: Object[], isUnreadable: boolean, error: (string|null)}} symbols that do not add up
   */
  const compare = (alpacaPositions) => {
    const pair = (mine, theirs) => ({[agent.id]: mine, [otherId]: theirs});
    const checkWith = theirs => checkAccount({
      alpacaPositions,
      books: pair(view.book(), theirs.book),
      lagging: pair(view.lagging(), theirs.lagging),
      unattributed: view.unattributed(),
    });
    let error = null;
    if(other.state !== 'unreadable') {
      try {
        const result = checkWith(other);
        const found = result.symbols.filter(s => s.status !== 'ok').map(withExcess);
        return {rows: found, isUnreadable: result.unreadable, error};
      } catch(err) {
        error = redactClip(err.message, 200);
      }
    }
    const result = checkWith({book: {}, lagging: {}});
    return {rows: result.symbols.filter(s => s.status === 'short'), isUnreadable: result.unreadable, error};
  };

  /**
   * @description Starts the reads of a look: the positions, the open orders, and what else the caller of check() needs.
   * @param {Function|null} startReads See check.
   * @returns {Object} {at (before the first of them), answer (positions and open orders), reads}
   */
  const startLook = (startReads) => {
    raw.refresh();
    const at = new Date();
    const [answer] = startAll([() => Promise.all([raw.getPositions(), raw.getOpenOrders()])]);
    const started = startReads ? startReads({at, held: Object.keys(view.book())}) : null;
    return {at, answer, reads: started};
  };

  /**
   * @description Compares what a look reads. Nothing changes unless that works out.
   * @param {Object} started From startLook.
   */
  const look = async (started) => {
    const [positions] = await started.answer;
    const result = compare(positions);
    takenAt = started.at;
    ({reads} = started);
    ({rows, isUnreadable, error: checkError} = result);
    isChecked = true;
  };

  /**
   * @description Books fills that a second sync brought in, like the caller's reconcile before it.
   */
  const bookAgain = async () => {
    if(!booking || !own.saved) {
      return;
    }
    try {
      await reconcile(booking); // eslint-disable-line no-use-before-define
    } catch(err) {
      const error = redactClip(err.message, 300);
      isBookingFailed = true;
      journal.write('reconcile_error', {error});
      alert('reconcile_error', `Trader: fill reconcile failed (${redactClip(error, 100)}); ` // eslint-disable-line no-use-before-define
        + 'P&L, losses and cooldowns may be missing. Check the dashboard.');
    }
  };

  /**
   * @description The second look. Its sync is kept even if its read of the positions then fails: the positions of the first
   *   look are then a little older than the ledger. That is safe for sells (a position is the ledger's, capped by what
   *   Alpaca said was available, and what the first look found short stays so), and buys halt.
   *   Its reads are started strictly after the sync: positions that are older than the fills could hide a shortage.
   * @param {Function|null} startReads See check.
   */
  const lookAgain = async (startReads) => {
    const compared = raw.keep();
    try {
      const again = await syncBoth(other);
      // A second sync that fails takes away nothing the first one proved.
      if(again.own.ok && (again.other.state !== 'unreadable' || other.state === 'unreadable')) {
        ({view, own, other} = again);
        if(own.newFills) {
          await bookAgain();
        }
      }
      await look(startLook(startReads));
    } catch(err) {
      raw.restore(compared);
      checkError = `the second look failed (${redactClip(err.message, 150)})`;
    }
  };

  ({view, own, other} = await syncBoth(null, ready));
  await ready;

  /**
   * @description What the snapshot needs. Call it after the snapshot's own reads, which may have held back more fills.
   * @returns {{disputed: (Object|null), buyBlocks: Object, buyHalts: string[], lagging: (string[]|null)}} disputed: symbol ->
   *   extra, short or error (null: unknown); buyBlocks: symbol -> why it must not be bought; buyHalts: why nothing may be
   *   bought; lagging: symbols with own fills that are not in the ledger yet (null: unknown)
   */
  const status = () => {
    if(!own.ok) {
      return {disputed: null, buyBlocks: {}, buyHalts: ['fills could not be attributed (sync failed)'], lagging: null};
    }
    const held = view.heldBackFills();
    const late = view.unbooked();
    const unbooked = late && [...new Set([...late, ...waiting])].sort();
    const buyBlocks = {};
    (unbooked || []).forEach((s) => {
      buyBlocks[s] = 'its latest fills are not in the ledger yet';
    });
    view.inconsistentSymbols().forEach((s) => {
      buyBlocks[s] = 'its ledger is inconsistent';
    });
    held.filter(f => f.symbol).forEach((f) => {
      buyBlocks[f.symbol] = `a fill is held back: ${f.reason}`;
    });
    view.possibleDoubleCounts().forEach((s) => {
      buyBlocks[s] = 'possible double count: an order has filled that an adjustment was said not to be for';
    });
    const buyHalts = [
      ...own.error ? ['fills could not be saved (sync failed)'] : [],
      ...checkError ? [`account check: ${checkError}`] : [],
      ...isUnreadable ? ['account check: positions or fills unreadable'] : [],
      ...other.state === 'unreadable' ? [`account check: the ${otherId} agent's books could not be read`] : [],
      ...held.some(f => f.stopsAllBuys) ? ['a fill of an unknown symbol is held back'] : [],
      ...isBookingFailed ? ['fill reconcile failed'] : [],
      ...disagrees ? ['cost-basis.json and ledger.jsonl disagree'] : [],
    ];
    const disputed = isChecked ? Object.fromEntries(rows.map(r => [r.symbol, r.status])) : null;
    return {disputed, buyBlocks, buyHalts, lagging: unbooked};
  };

  /**
   * @description Alerts once per key and session; notify.js makes that once a day.
   * @param {string} key Key.
   * @param {string} message Message.
   * @param {Object} [extra] {thread, priority}.
   * @param {boolean} [durable] Must survive a crash.
   */
  const alert = (key, message, extra = {thread: 'ops'}, durable = false) => {
    if(raised.has(key)) {
      return;
    }
    raised.add(key);
    if(durable) {
      notifyOnce(alertCtx, `alerts-${alertCtx.today || etDate()}.json`, key, message, 'Trader alert', extra, true);
    } else {
      alertDaily(alertCtx, key, message, extra);
    }
  };

  /**
   * @description Alert text for a daily event, or null when it needs none (yet).
   * @param {string} event Event.
   * @param {Object} d Its fields.
   * @returns {string|null} message
   */
  const eventMessage = (event, d) => {
    const symbol = d.symbol || 'an unknown symbol';
    switch(event) {
      case 'fill_held_back':
        return `Trader: a fill of ${symbol} cannot be attributed (${redactClip(d.reason, 100)}). `
          + `${d.stopsAllBuys ? 'No buys' : `No buys of ${symbol}`} until it can.`;
      case 'ledger_oversell': {
        // A sale's activity can appear before its purchase's. (lagging() leaves out what such a sale used up.)
        const lagging = own.ok ? view.lagging() : null;
        return lagging && Object.prototype.hasOwnProperty.call(lagging, d.symbol) ? null
          : `Trader: the ledger sold more ${symbol} than it bought (${d.qty} too many). It is not traded until fixed.`;
      }
      case 'fills_missing':
        return `Trader: fills of an order in ${symbol} never arrived (${d.side} ${d.qty === null ? '?' : d.qty}). Check the dashboard.`;
      case 'ledger_incomplete':
        return 'Trader: ledger.jsonl lost or changed lines and is being rebuilt from Alpaca. Check the dashboard.';
      case 'possible_double_count':
        return `Trader: shares of ${symbol} may be counted twice: an order (${redactClip(d.orderId, 40)}) filled that a ledger `
          + `adjustment was said not to be for. The fill is not booked, and no buys of ${symbol}, until you settle it (ledger check).`;
      case 'adjustment_mismatch':
        return `Trader: a ledger adjustment (${redactClip(d.id, 40)}) does not match the order it names and was not counted for it.`;
      default:
        return null;
    }
  };

  /**
   * @description Says that there are more shares than the agents own: once, and again only when their number has changed and
   *   a second run still sees it. Not by the day agent, which begins with what it first sees twice, unless it is alone.
   * @param {Object} r Row (excess).
   * @param {string} owned Text.
   */
  const tellExtra = (r, owned) => {
    const key = `account_extra:${r.symbol}`;
    const told = readExtra(stateDir)[key];
    const isKnown = told !== undefined;
    const isSeenTwice = daily.wasWritten('account_disputed', r);
    if(isSameQty(told, r.excess) || (isKnown && !isSeenTwice)) {
      return;
    }
    if(!isKnown && agent.id === QUIET_ABOUT_EXTRA && other.state !== 'none') {
      if(isSeenTwice && !alertCtx.isDry) {
        markAlertSent(stateDir, EXTRA_FILE, key, journal, r.excess);
      }
      return;
    }
    if(!raised.has(`${key}:${r.excess}`)) {
      raised.add(`${key}:${r.excess}`);
      const changed = isKnown ? `, and the number has changed (${told} more before, ${r.excess} now)` : '';
      const message = `Trader: ${r.symbol} is disputed: Alpaca holds more shares than the agents own${changed} (${owned}). `
        + 'No buys of it; sells continue.';
      notifyOnce(alertCtx, EXTRA_FILE, key, message, 'Trader alert', {thread: 'ops'}, true, r.excess);
    }
  };

  /**
   * @description Forgets what was said about shares that add up again.
   */
  const forgetExtra = () => {
    const isWhole = isChecked && !checkError && !isUnreadable && other.state !== 'unreadable';
    if(!isWhole || alertCtx.isDry) {
      return;
    }
    const all = Object.entries(readExtra(stateDir));
    const isStill = ([key]) => rows.some(r => key === `account_extra:${r.symbol}`);
    if(!all.every(isStill)) {
      try {
        writeFileAtomic(path.join(stateDir, EXTRA_FILE), `${JSON.stringify(Object.fromEntries(all.filter(isStill)))}\n`);
      } catch(err) {
        journal.write('alert_state_write_failed', {file: EXTRA_FILE, error: redactClip(err.message, 200)});
      }
    }
  };

  /**
   * @description Alerts about the sync and the account check. Can be called again after more reads.
   */
  const raiseAlerts = () => {
    if(own.error) {
      const sells = own.ok ? 'No buys; sells continue from the positions it could prove. The next run tries again.'
        : 'No orders, sells included, until it completes. The next run tries again.';
      const why = redactClip(own.error.message, 120);
      alert(`attribution_sync_failed:${own.ok ? 'buys' : 'all'}`, `Trader: fills could not be attributed (${why}). ${sells}`, HIGH, !own.ok);
    }
    daily.seen.forEach(({key, event, data}) => {
      const message = eventMessage(event, data);
      if(message !== null) {
        alert(key, message, HIGH);
      }
    });
    if(!own.ok) {
      return;
    }
    rows.forEach((r) => {
      const owned = `${agent.id} ${r[agent.id]}, ${otherId} ${r[otherId]}, Alpaca ${r.alpaca === null ? '?' : r.alpaca}`;
      if(r.status === 'short') {
        alert(
          `account_short:${r.symbol}`,
          `Trader: ${r.symbol} is SHORT: Alpaca holds fewer shares than the agents own (${owned}). `
          + 'Neither agent buys or sells it until it adds up again.',
          HIGH,
          true,
        );
      } else if(r.status === 'extra') {
        tellExtra(r, owned);
      } else if(r.lagging !== null || r.alpaca === null || daily.wasWritten('account_disputed', r)) {
        const message = `Trader: ${r.symbol} is disputed: it cannot be checked (${r.error}) (${owned}). No buys of it; sells continue.`;
        alert(`account_${r.status}:${r.symbol}`, message);
      }
    });
    forgetExtra();
    if(other.state === 'unreadable') {
      const why = redactClip(other.error, 100);
      const what = `the ${otherId} agent's books could not be read (${why})`;
      alert('other_agent_unreadable', `Trader: ${what}. No buys; sells continue.`, HIGH);
    }
    if(checkError) {
      alert('account_check_failed', `Trader: account check: ${checkError}. No buys this run; sells continue, except of disputed `
        + 'shares.', HIGH);
    }
    if(isUnreadable && daily.wasWritten('account_unreadable')) {
      alert('account_unreadable', 'Trader: the account check is incomplete: a position, or what an agent has filled, cannot be '
        + 'read. No buys; sells continue, except of disputed shares.', HIGH);
    }
  };

  /**
   * @description Reconciles the ledger into cost-basis.json and makes sure the two agree; a difference is journaled, alerted
   *   and halts buys (status()). Throws when the reconcile fails.
   * @param {Object} p {notify, limits, orderFills (see reconcileFillsAndLedger)}.
   * @returns {Promise<string[]>} differences ([]: they agree)
   */
  const reconcile = async ({notify, limits, orderFills = true}) => {
    booking = {notify, limits, orderFills};
    ({waiting} = await reconcileFillsAndLedger({broker: view, journal, stateDir, notify, limits, orderFills}));
    waiting.forEach(symbol => daily.write('sale_waits_for_purchase', {symbol}));
    // What waits is in the ledger and not in cost-basis.json; the sleeve is unknown meanwhile (status().lagging).
    const isWaiting = diff => waiting.some(symbol => diff.startsWith(`${symbol} `)) || diff.startsWith('realized P&L');
    const diffs = costBasisDiffs(stateDir, view.ledgerSummary()).filter(diff => !waiting.length || !isWaiting(diff));
    disagrees = diffs.length > 0;
    if(disagrees) {
      const text = redactClip(diffs.join('; '), 300);
      daily.write('cost_basis_disagrees', {reason: text});
      alert('cost_basis_disagrees', `Trader: cost-basis.json and ledger.jsonl disagree (${redactClip(text, 150)}). `
        + 'No buys; sells continue. Check the dashboard.', HIGH);
    }
    return diffs;
  };

  /**
   * @description The journal's note about the run, and what disputes there are.
   */
  const note = async () => {
    rows.forEach(r => daily.write('account_disputed', r));
    if(isUnreadable) {
      daily.write('account_unreadable', {reason: 'a position or what an agent has filled cannot be read'});
    }
    if(other.state === 'unreadable') {
      daily.write('other_agent_unreadable', {agent: otherId, error: other.error});
    }
    const open = await raw.getOpenOrders().catch(() => null);
    const isOf = id => o => o && agentOfClientOrderId(o.client_order_id) === id;
    const openOf = id => (Array.isArray(open) ? open.filter(isOf(id)).length : null);
    const held = view.heldBackFills();
    const lagging = view.lagging();
    journal.write('attribution', {
      agents: {
        [agent.id]: {newFills: own.newFills, symbols: Object.keys(view.book()).length, openOrders: openOf(agent.id)},
        [otherId]: {
          state: other.state,
          newFills: other.newFills,
          symbols: Object.keys(other.book).length,
          openOrders: openOf(otherId),
        },
      },
      heldBack: held.length,
      lagging: lagging === null ? null : Object.keys(lagging).length,
      disputed: Object.fromEntries(rows.map(r => [r.symbol, r.status])),
      ...checkError ? {checkError} : {},
    });
  };

  /**
   * @description The account check, once per session. Throws when the positions cannot be read (tried twice, unless the
   *   first try took long) or compared: then there is nothing to trade on.
   * @param {Function} [startReads] Called with {at, held (symbols this agent owns)} each time the positions are about to be
   *   read, right after the time `at` is taken: starts what the caller wants read at that time, and returns it.
   * @returns {Promise<*>} what startReads returned for the positions that count; null when the check was made before
   */
  const check = async (startReads = null) => {
    if(isChecked) {
      return null;
    }
    const startedMs = Date.now();
    try {
      await look(startLook(startReads));
    } catch(err) {
      if(Date.now() - startedMs > deadlines.otherSyncMs) {
        throw err;
      }
      await look(startLook(startReads));
    }
    if(rows.length || isUnreadable) {
      await lookAgain(startReads);
    }
    await note();
    raiseAlerts();
    return reads;
  };

  /**
   * @description Compares Alpaca's positions, read anew with the open orders, with the books as they are. Nothing is synced: a
   *   fill since the last sync looks like a dispute.
   * @returns {Promise<Object>} {[symbol]: status} of the symbols that do not add up. Rejects when they cannot be read.
   */
  const recheck = async () => {
    const [positions] = await startLook(null).answer;
    return Object.fromEntries(compare(positions).rows.map(r => [r.symbol, r.status]));
  };

  if(own.error) {
    daily.write('attribution_sync_failed', {
      error: redactClip(own.error.message, 300),
      sells: own.ok ? 'from proven positions' : 'none possible',
    });
  }
  raiseAlerts();
  return Object.freeze({
    agent,
    raw,
    otherStateDir,
    failed: !own.ok,
    check,
    recheck,
    status,
    reconcile,
    recordOrderFills: () => recordOrderFills({broker: view, journal, stateDir}),
    raiseAlerts,
    get view() {
      return view;
    },
    get takenAt() {
      return takenAt;
    },
    get saved() {
      return own.saved;
    },
    get syncError() {
      return own.error;
    },
  });
}

module.exports = {openAccountSession, otherStateDirFor};
