/*
 * The day agent's own cancels, and what has to follow them: an exit that was cancelled to be priced again is sent again in the
 * same run. All of it under the account lock.
 *
 * A cancelled exit leaves its holding without an order, so nothing is cancelled for a new price when the run is already late,
 * and the new sell is tried every 2 seconds until it is sent, the session is too close to its end, or the watchdog would be
 * near. Then the owner is told; the next run goes on, because day-run.json has the exit as pending before the cancel.
 */

const {exitFactsOf, dayIntents} = require('./day-executor');
const {sendCancel} = require('./conflicts');
const {nearCloseReason, buildSnapshot} = require('./cycle');
const {openAccountSession} = require('./account-session');
const {withDeadline} = require('./deadline');
const {redactClip} = require('./journal');
const {notifyOnce} = require('./notify');
const {approveCancel} = require('./risk-gate');
const {activeKillSwitch} = require('./agents');
const {noteEvents} = require('./day-events');
const {allowedIntents, gateAndSubmit} = require('./run-orders');

// Counted from when the run got the lock; the watchdog ends it after 180 s. A cancel can take 47 s, a second look 15 s, a submit
// half a minute: no cancel for a new price starts later than this, no other cancel later than CONFLICT_UNTIL_MS, and no
// attempt to send an exit again later than RESELL_UNTIL_MS.
const REPRICE_UNTIL_MS = 45e3;
const CONFLICT_UNTIL_MS = 100e3;
const RESELL_UNTIL_MS = 110e3;
const RETRY_MS = 2000;
// An attempt takes about 12 requests, of the 200 a minute that both agents share: after the first ones, only every third goes
// ahead.
const FAST_ATTEMPTS = 10;
const SLOW_EVERY = 3;
// How many cancels are under way at once.
const LANES = 4;

/**
 * @description Waits.
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>} Resolves after ms.
 */
const wait = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * @description Why a run cancels no exit to price it again.
 * @param {Object} run Run state.
 * @param {{startedAt: number, isKept: boolean}} o When it got the lock, and whether day-run.json has the pending exits.
 * @returns {string|null} reason
 */
function noReprice({killSwitchPath}, {startedAt, isKept}) {
  if(!isKept) {
    return 'day-run.json could not be written';
  }
  if(activeKillSwitch(killSwitchPath)) {
    return 'kill switch';
  }
  return Date.now() - startedAt > REPRICE_UNTIL_MS ? 'too little time left in this run' : null;
}

/**
 * @description Sends the executor's cancels and makes sure of each: entries that are over, and exits to be priced again. Dry:
 *   journaled only.
 * @param {Object} run Run state (session).
 * @param {Object[]} cancels {order, reason} from dayIntents.
 * @param {Object} o {allOpenOrders, startedAt, isKept (see noReprice), selling (symbols whose sell goes out now: the buys in its
 *   way are cancelled with it, by conflicts.js)}.
 * @returns {Promise<Object[]>} {symbol, orderId, reason, isClosed, order} of every cancel sent
 */
async function sendCancels(run, cancels, {allOpenOrders, startedAt, isKept, selling}) {
  const {journal, isDry, session, summary} = run;
  const why = noReprice(run, {startedAt, isKept});
  const wanted = cancels.filter(({order, reason}) => {
    const no = reason === 'reprice_exit' && why;
    if(no && !isDry) {
      journal.write('reprice_skipped', {symbol: order.symbol, reason: why});
    }
    return !no && !(reason === 'entry_expired' && selling.has(order.symbol));
  });
  const queue = [];
  for(const {order, reason} of wanted) {
    const {cancel, reasons} = approveCancel({order, reason, openOrders: allOpenOrders});
    if(!cancel) {
      journal.write('cancel_refused', {symbol: order.symbol, reason, reasons});
    } else if(isDry) {
      journal.write('day_cancel_dry_run', {symbol: cancel.symbol, orderId: cancel.orderId, reason});
    } else {
      queue.push(cancel);
    }
  }
  const out = [];
  const lane = async () => {
    while(queue.length) {
      const cancel = queue.shift();
      // eslint-disable-next-line no-await-in-loop
      const {why: open, order} = await sendCancel(cancel, {broker: session.view, journal});
      summary.cancelled += open === null ? 1 : 0;
      out.push({symbol: cancel.symbol, orderId: cancel.orderId, reason: cancel.reason, isClosed: open === null, order});
    }
  };
  await Promise.all(Array.from({length: LANES}, lane));
  return out;
}

/**
 * @description Reads the account again for one attempt. Writes nothing: what is left behind when time runs out may go on after
 *   the lock is released.
 * @param {Object} run Run state.
 * @returns {Promise<Object>} {session, snapshot}. Rejects when it cannot be read.
 */
async function readAgain(run) {
  const {broker, agent, stateDir, logDir, journal, deps, limits, accountGuard, killSwitchPath, deadlines} = run;
  const where = {broker, agent, stateDir, otherStateDir: deps.otherStateDir, logDir};
  const session = await openAccountSession({...where, journal, alertCtx: run, persist: false, deadlines});
  if(session.failed) {
    throw session.syncError;
  }
  const said = {accountGuard, journal, stateDir, logDir, killSwitchPath};
  const opts = {...said, symbols: [], persistHalt: false, deferBars: true};
  return {session, snapshot: await buildSnapshot(session, limits, opts)};
}

/**
 * @description One attempt to send what was cancelled again.
 * @param {Object} run Run state of the run.
 * @param {Object} p {plan, calendar, lastRun, startedAt}.
 * @param {Map<string, string>} pending Symbol -> order id of those still to be sent. Changed.
 * @param {number} n Attempt, from 1.
 * @param {number} leftMs Time left for the reads.
 * @returns {Promise<{snapshot: (Object|null), decided: (Object|null)}>} what it was decided on
 */
async function attempt(run, {plan, calendar, lastRun, startedAt}, pending, n, leftMs) {
  const {expired, value} = await withDeadline(leftMs, 0, () => readAgain(run));
  if(expired) {
    return {snapshot: null, decided: null};
  }
  const {session, snapshot} = value;
  const now = new Date();
  const openLots = session.view.holdings();
  const {limits} = run;
  const decided = dayIntents({plan, snapshot, limits, openLots, calendar, now, lastRun, mayReprice: false});
  noteEvents(run, decided.events);
  for(const [symbol, orderId] of [...pending]) {
    const isHeld = snapshot.positions.some(p => p.symbol === symbol);
    const isSold = !isHeld || (snapshot.orderStates[orderId] || {}).status === 'filled';
    const isOpen = snapshot.openOrders.some(o => o.symbol === symbol && o.side !== 'buy');
    const isDust = decided.events.some(e => e.type === 'dust' && e.symbol === symbol);
    const reason = (isSold && 'it is sold') || (isOpen && 'a sell of it is open') || (isDust && 'what is left is dust');
    if(reason) {
      run.journal.write('exit_needs_no_replacement', {symbol, reason});
      pending.delete(symbol);
    }
  }
  const sent = new Set();
  const onceOnly = {
    ...run,
    session,
    prepareView: (view) => {
      view.setExitFacts(exitFactsOf(plan));
      view.setExitReasons(new Map(Object.entries(decided.exitReasons)));
    },
    // Every symbol is to be tried as if this run had not ordered it yet.
    ordered: new Set(),
    soldQty: {set: symbol => sent.add(symbol)},
    // Only the first refusal is told; that nothing worked is told at the end.
    notify: (message, opts, meta = {}) => (n > 1 && /^sell_failed:/.test(meta.id) && !/was sent but/.test(message)
      ? {deferred: true} : run.notify(message, opts, meta)),
  };
  const wanted = decided.intents.filter(i => i.side === 'sell' && pending.has(i.symbol));
  const sells = allowedIntents(onceOnly, wanted, snapshot);
  if(sells.length) {
    const opts = {startedAt, cycleId: `${run.summary.runId}r${n}`, plan: decided.triggers};
    await gateAndSubmit(onceOnly, sells, snapshot, opts);
  }
  for(const symbol of sent) {
    run.ordered.add(symbol);
    pending.delete(symbol);
  }
  return {snapshot, decided};
}

/**
 * @description Whether the cancelled orders are out of the way. One that is open as if nothing had happened rests on: its
 *   holding has its exit.
 * @param {Object} run Run state.
 * @param {Map<string, string>} pending Changed.
 * @returns {Promise<boolean>} whether there is something to send now
 */
async function isClear(run, pending) {
  const open = await run.broker.getOpenOrders();
  let isWaiting = false;
  for(const [symbol, orderId] of [...pending]) {
    const order = open.find(o => o && o.id === orderId);
    if(order && order.status !== 'pending_cancel') {
      run.journal.write('exit_needs_no_replacement', {symbol, reason: 'its sell was not cancelled'});
      pending.delete(symbol);
    }
    isWaiting = isWaiting || (!!order && order.status === 'pending_cancel');
  }
  return !isWaiting;
}

/**
 * @description Sends the exits again that were cancelled to be priced again (see the top of this file).
 * @param {Object} run Run state.
 * @param {Object[]} cancelled From sendCancels.
 * @param {Object} p {plan, calendar, lastRun ({pendingExits, tightened} of the first call), startedAt, snapshot}.
 * @returns {Promise<{decided: (Object|null), failed: string[]}>} the last decision; symbols that could not be sent again
 */
async function resell(run, cancelled, p) {
  const {journal, limits, deps, killSwitchPath} = run;
  const {sleep = wait} = deps;
  const isGone = c => c.isClosed && c.order.status === 'filled';
  const pending = new Map(cancelled.filter(c => c.reason === 'reprice_exit' && !isGone(c)).map(c => [c.symbol, c.orderId]));
  const until = p.startedAt + RESELL_UNTIL_MS;
  let {snapshot} = p;
  let decided = null;
  let why = null;
  for(let n = 1; pending.size && why === null; n += 1) {
    /* eslint-disable no-await-in-loop */
    if(n > 1 || cancelled.some(c => !c.isClosed && pending.has(c.symbol))) {
      await sleep(RETRY_MS);
    }
    const left = until - Date.now();
    if(activeKillSwitch(killSwitchPath)) {
      why = 'kill switch';
    } else if(left <= 0) {
      why = 'no time left in this run';
    } else {
      why = nearCloseReason('sell', {snapshot, limits}, Date.now());
    }
    const isDue = n <= FAST_ATTEMPTS || n % SLOW_EVERY === 0;
    if(why === null && isDue) {
      try {
        if(await isClear(run, pending) && pending.size) {
          const got = await attempt(run, p, pending, n, Math.max(until - Date.now(), 0));
          snapshot = got.snapshot || snapshot;
          decided = got.decided || decided;
        }
      } catch(err) {
        journal.write('resell_failed', {attempt: n, error: redactClip(err && err.message, 200)});
      }
    }
    /* eslint-enable no-await-in-loop */
  }
  for(const symbol of pending.keys()) {
    journal.write('exit_not_replaced', {symbol, reason: why});
    notifyOnce(
      run,
      `exit-alerts-${run.today}.json`,
      `exit_not_replaced:${symbol}`,
      `Trader: exit could not be replaced: ${symbol} (${why}). It has no sell order now; the next run tries again.`,
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
  return {decided, failed: [...pending.keys()]};
}

module.exports = {CONFLICT_UNTIL_MS, resell, sendCancels};
