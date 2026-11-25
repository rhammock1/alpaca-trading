/*
 * One agent's picture of the shared account for one account-lock hold: its AgentView, synced, and the account check.
 *
 * open: sync this agent's view (and, in memory only, the other agent's), read Alpaca's positions and open orders once, and
 * compare them with both books (account-check.js). When something does not add up, everything is read once more before it
 * counts: a fill between two reads looks just like a dispute. The snapshot then uses those same positions and open orders,
 * so what the gate sees is what was checked.
 *
 * What it means for trading (status()): a disputed symbol is not bought, and not sold while it is `short`. Anything that
 * cannot be known (a failed sync, the other agent's ledger, a held-back fill) stops buys. Sells go on from the positions
 * the view can prove; when the sync cannot complete at all there are none, so nothing can be sold.
 *
 * Alerts and the journal: each held-back fill, lost line and so on at most once a day. What lagging fills cause is not
 * alerted before a second run sees it.
 */

const fs = require('fs');
const {createAgentView, costBasisDiffs} = require('./agent-view');
const {checkAccount} = require('./account-check');
const {accountLockPathFor} = require('./account-lock');
const {getAgent, agentOfClientOrderId} = require('./agents');
const {reconcileFillsAndLedger} = require('./ledger');
const {ACCOUNT_LOCK_PATH} = require('./paths');
const {readJournal, redactClip} = require('./journal');
const {alertDaily, notifyOnce} = require('./notify');
const {etDate} = require('./time');

const OTHER = Object.freeze({swing: 'day', day: 'swing'});
const HIGH = Object.freeze({thread: 'ops', priority: 'high'});
// View events journaled at most once a day, and the fields that tell them apart.
const DAILY_EVENTS = Object.freeze({
  fill_held_back: ['fillId', 'orderId', 'symbol'],
  ledger_oversell: ['fillId', 'symbol'],
  fills_missing: ['orderId'],
  ledger_incomplete: [],
  adjustment_mismatch: ['id'],
  account_disputed: ['symbol', 'status'],
  account_unreadable: [],
  attribution_sync_failed: ['sells'],
  other_agent_unreadable: [],
  cost_basis_disagrees: [],
});
const READS_SHARED = new Set(['getPositions', 'getOpenOrders']);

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
 * @description The broker, with the reads that describe the account at one moment made once until refresh(): the check, the
 *   views and the snapshot then look at the same positions and open orders.
 * @param {Object} broker Broker.
 * @returns {Object} the broker's methods that views use, and refresh()
 */
function sharedReads(broker) {
  const cache = new Map();
  const out = {mode: broker.mode, refresh: () => cache.clear()};
  const names = new Set(['patchAccountConfigurations', 'submitOrder', 'cancelOrder']);

  /**
   * @description Makes a read, or repeats the answer it gave since the last refresh. A failed one is not remembered.
   * @param {string} name Method.
   * @returns {Promise<*>} answer
   */
  const once = async (name) => {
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
  for(let o = broker; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    Object.getOwnPropertyNames(o).filter(name => /^get[A-Z]/.test(name)).forEach(name => names.add(name));
  }
  names.forEach((name) => {
    // Called on the broker: its transport is bound to that instance.
    out[name] = READS_SHARED.has(name) ? () => once(name) : (...args) => broker[name](...args);
  });
  return out;
}

/**
 * @description Syncs this agent's view. When it cannot be saved, the sync is made in memory instead: its positions are as
 *   good, so sells go on.
 * @param {Object} view View.
 * @param {boolean} persist Save it.
 * @returns {Promise<{ok: boolean, saved: boolean, error: (Error|null), newFills: number}>} result
 */
async function syncOwn(view, persist) {
  let error;
  try {
    const {newFills} = await view.sync({persist});
    return {ok: true, saved: persist, error: null, newFills};
  } catch(err) {
    error = err;
  }
  try {
    const {newFills} = persist ? await view.sync({persist: false}) : {newFills: null};
    return {ok: persist, saved: false, error, newFills};
  } catch(err) {
    return {ok: false, saved: false, error, newFills: 0};
  }
}

/**
 * @description The other agent's side of the account check, read without writing anything.
 * @param {Object} p {raw, id, stateDir (null: none)}.
 * @returns {Promise<{state: string, book: Object, lagging: (Object|null), newFills: number, error: (string|null)}>} state:
 *   'none' (no state directory: it owns nothing), 'ok' or 'unreadable'
 */
async function readOther({raw, id, stateDir}) {
  const empty = {book: {}, lagging: {}, newFills: 0, error: null};
  if(!stateDir || !fs.existsSync(stateDir)) {
    return {...empty, state: 'none'};
  }
  try {
    const view = createAgentView({broker: raw, agent: getAgent(id), stateDir});
    const {newFills} = await view.sync({persist: false});
    return {state: 'ok', book: view.book(), lagging: view.lagging(), newFills, error: null};
  } catch(err) {
    return {...empty, state: 'unreadable', error: redactClip(err.message, 200)};
  }
}

/**
 * @description Opens the session (see the top of this file). Never throws: what went wrong is in `failed`, `syncError` and
 *   status().
 * @param {Object} p
 * @param {Object} p.broker Broker.
 * @param {Object} p.agent Profile from getAgent.
 * @param {string} p.stateDir The agent's state directory.
 * @param {string|null} [p.otherStateDir] The other agent's; null: it has none.
 * @param {string} p.logDir Journal directory.
 * @param {Object} p.journal Journal.
 * @param {Object} p.alertCtx {stateDir, journal, isDry, notify, today?}.
 * @param {boolean} p.persist Save the sync (false in dry runs).
 * @returns {Promise<Object>} session {view, raw, agent, takenAt, failed, saved, syncError, status, reconcile, raiseAlerts}
 */
async function openAccountSession(p) {
  const {broker, agent, stateDir, logDir, journal, alertCtx, persist} = p;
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
  let checkError = null;
  let disagrees = false;

  /**
   * @description Syncs both agents with a fresh view of this one.
   * @returns {Promise<Object>} {view, own, other}
   */
  const syncBoth = async () => {
    raw.refresh();
    const fresh = createAgentView({broker: raw, agent, stateDir, journal: daily});
    const result = await syncOwn(fresh, persist);
    const theirs = result.ok ? await readOther({raw, id: otherId, stateDir: otherStateDir}) : null;
    return {view: fresh, own: result, other: theirs};
  };

  /**
   * @description Reads the positions and open orders, and checks them against both books. While the other agent's ledger is
   *   unreadable it counts as owning nothing: what is short even so is certainly short.
   */
  const check = async () => {
    raw.refresh();
    takenAt = new Date();
    try {
      const [alpacaPositions] = await Promise.all([raw.getPositions(), raw.getOpenOrders()]);
      const pair = (mine, theirs) => ({[agent.id]: mine, [otherId]: theirs});
      const result = checkAccount({
        alpacaPositions,
        books: pair(view.book(), other.book),
        lagging: pair(view.lagging(), other.lagging),
        unattributed: view.unattributed(),
      });
      const bad = result.symbols.filter(s => s.status !== 'ok');
      rows = other.state === 'unreadable' ? bad.filter(s => s.status === 'short') : bad;
      isUnreadable = result.unreadable;
      checkError = null;
    } catch(err) {
      rows = [];
      checkError = redactClip(err.message, 200);
    }
  };

  ({view, own, other} = await syncBoth());
  if(own.ok) {
    await check();
    if(rows.length || isUnreadable) {
      const again = await syncBoth();
      // A second look that fails takes away nothing the first one proved.
      if(again.own.ok && (again.other.state !== 'unreadable' || other.state === 'unreadable')) {
        ({view, own, other} = again);
      }
      await check();
    }
  }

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
    const lagging = view.lagging();
    const buyBlocks = {};
    Object.keys(lagging || {}).forEach((s) => {
      buyBlocks[s] = 'its latest fills are not in the ledger yet';
    });
    view.inconsistentSymbols().forEach((s) => {
      buyBlocks[s] = 'its ledger is inconsistent';
    });
    held.filter(f => f.symbol).forEach((f) => {
      buyBlocks[f.symbol] = `a fill is held back: ${f.reason}`;
    });
    const buyHalts = [
      ...own.error ? ['fills could not be saved (sync failed)'] : [],
      ...checkError ? [`account check failed: ${checkError}`] : [],
      ...isUnreadable ? ['account check: positions or fills unreadable'] : [],
      ...other.state === 'unreadable' ? [`account check: the ${otherId} agent's ledger is unreadable`] : [],
      ...held.some(f => f.stopsAllBuys) ? ['a fill of an unknown symbol is held back'] : [],
      ...disagrees ? ['cost-basis.json and ledger.jsonl disagree'] : [],
    ];
    const disputed = checkError ? null : Object.fromEntries(rows.map(r => [r.symbol, r.status]));
    return {disputed, buyBlocks, buyHalts, lagging: lagging && Object.keys(lagging).sort()};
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
      case 'adjustment_mismatch':
        return `Trader: a ledger adjustment (${redactClip(d.id, 40)}) does not match the order it names and was not counted for it.`;
      default:
        return null;
    }
  };

  /**
   * @description Alerts about the sync and the account check. Can be called again after more reads.
   */
  const raiseAlerts = () => {
    if(own.error) {
      const sells = own.ok ? 'No buys; sells continue from the positions it could prove.'
        : 'No orders, sells included, until it completes.';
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
          + 'Neither agent buys or sells it until you settle it.',
          HIGH,
          true,
        );
      } else if(r.lagging !== null || r.alpaca === null || daily.wasWritten('account_disputed', r)) {
        const what = r.status === 'extra' ? 'Alpaca holds more shares than the agents own' : `it cannot be checked (${r.error})`;
        const message = `Trader: ${r.symbol} is disputed: ${what} (${owned}). No buys of it; sells continue.`;
        alert(`account_${r.status}:${r.symbol}`, message);
      }
    });
    if(other.state === 'unreadable') {
      const why = redactClip(other.error, 100);
      alert('other_agent_unreadable', `Trader: the ${otherId} agent's ledger is unreadable (${why}). No buys; sells continue.`, HIGH);
    }
    if(checkError || (isUnreadable && daily.wasWritten('account_unreadable'))) {
      alert('account_check_failed', 'Trader: the account check could not be made. No buys; sells continue.', HIGH);
    }
  };

  /**
   * @description Reconciles the ledger into cost-basis.json and makes sure the two agree; a difference is journaled, alerted
   *   and halts buys (status()). Throws when the reconcile fails.
   * @param {Object} p {notify, limits}.
   * @returns {Promise<string[]>} differences ([]: they agree)
   */
  const reconcile = async ({notify, limits}) => {
    await reconcileFillsAndLedger({broker: view, journal, stateDir, notify, limits});
    const diffs = costBasisDiffs(stateDir, view.ledgerSummary());
    disagrees = diffs.length > 0;
    if(disagrees) {
      const text = redactClip(diffs.join('; '), 300);
      daily.write('cost_basis_disagrees', {reason: text});
      alert('cost_basis_disagrees', `Trader: cost-basis.json and ledger.jsonl disagree (${redactClip(text, 150)}). `
        + 'No buys; sells continue. Check the dashboard.', HIGH);
    }
    return diffs;
  };

  if(own.error) {
    daily.write('attribution_sync_failed', {
      error: redactClip(own.error.message, 300),
      sells: own.ok ? 'from proven positions' : 'none possible',
    });
  }
  if(own.ok) {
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
  }
  raiseAlerts();
  return Object.freeze({
    agent,
    view,
    raw,
    takenAt,
    failed: !own.ok,
    saved: own.saved,
    syncError: own.error,
    status,
    reconcile,
    raiseAlerts,
  });
}

module.exports = {openAccountSession, otherStateDirFor};
