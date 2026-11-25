/*
 * The day agent's own cancels, and what has to follow them: an exit that was cancelled to be priced again is sent again in the
 * same run. All of it under the account lock.
 *
 * A cancelled exit leaves its holding without an order, so nothing is cancelled for a new price when the run is already late or
 * has made many requests, and the new sell is tried after 2, 4, 8, 8, ... seconds until it is sent, the session is too close to
 * its end, the watchdog would be near, or the requests it may cost are spent (both agents share 200 a minute). Then the owner
 * is told; the next run goes on, because day-run.json has the exit as pending before the cancel.
 *
 * An attempt reads positions and open orders, checks them against both books, and takes the rest from the pass's snapshot, whose
 * age the gate still judges. Only when that does not do (a cancel whose outcome is unknown, a symbol that does not add up) is
 * the whole account read again.
 */

const {exitFactsOf, dayIntents} = require('./day-executor');
const {sendCancel} = require('./conflicts');
const {nearCloseReason, buildSnapshot} = require('./cycle');
const {openAccountSession} = require('./account-session');
const {clockOffsetMs, atAlpacaTime} = require('./day-clock');
const {withDeadline} = require('./deadline');
const {redactClip} = require('./journal');
const {approveCancel} = require('./risk-gate');
const {activeKillSwitch} = require('./agents');
const {noteEvents} = require('./day-events');
const {allowedIntents, gateAndSubmit} = require('./run-orders');

// Counted from when the run got the lock; the watchdog ends it after 180 s. A cancel can take 47 s, a second look 15 s, a submit
// 42 s: no cancel for a new price starts later than this, no other cancel later than CONFLICT_UNTIL_MS, no attempt to send an
// exit again later than RESELL_UNTIL_MS, and no sell or buy later than SUBMIT_UNTIL_MS.
const REPRICE_UNTIL_MS = 45e3;
const CONFLICT_UNTIL_MS = 100e3;
const RESELL_UNTIL_MS = 110e3;
const SUBMIT_UNTIL_MS = 130e3;
const FIRST_WAIT_MS = 2000;
const MAX_WAIT_MS = 8000;
// Requests: what replacing exits may cost a run, what a run may have made when it starts another such cancel (which takes a
// cancel, its check and a sell), and what reading the account again costs.
const RESELL_REQUESTS = 40;
const REPRICE_REQUESTS = 110;
const EACH_REPRICE = 3;
const LEAN_READS = 2;
const FULL_READS = 12;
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
 * @description Why a run starts no (further) cancel of an exit to price it again.
 * @param {Object} run Run state.
 * @param {{startedAt: number, isKept: boolean, started: number}} o When it got the lock, whether day-run.json has the pending
 *   exits, and how many it has started.
 * @returns {string|null} reason
 */
function noReprice({killSwitchPath, requests}, {startedAt, isKept, started}) {
  if(!isKept) {
    return 'day-run.json could not be written';
  }
  if(activeKillSwitch(killSwitchPath)) {
    return 'kill switch';
  }
  // The cancels under way have been counted; their sells have not.
  if(requests.n + started + EACH_REPRICE > REPRICE_REQUESTS) {
    return 'too many requests in this run';
  }
  return Date.now() - startedAt > REPRICE_UNTIL_MS ? 'too little time left in this run' : null;
}

/**
 * @description Sends the executor's cancels and makes sure of each: entries that are over, and exits to be priced again. Dry:
 *   journaled only.
 * @param {Object} run Run state (session, requests).
 * @param {Object[]} cancels {order, reason} from dayIntents.
 * @param {Object} o {allOpenOrders, startedAt, isKept (see noReprice), selling (symbols whose sell goes out now: the buys in its
 *   way are cancelled with it, by conflicts.js)}.
 * @returns {Promise<Object[]>} {symbol, orderId, reason, isClosed, order} of every cancel sent
 */
async function sendCancels(run, cancels, {allOpenOrders, startedAt, isKept, selling}) {
  const {journal, isDry, session, summary} = run;
  const queue = cancels.filter(({order, reason}) => !(reason === 'entry_expired' && selling.has(order.symbol)));
  const out = [];
  let started = 0;
  const next = async ({order, reason}) => {
    const isReprice = reason === 'reprice_exit';
    const isLate = Date.now() - startedAt > CONFLICT_UNTIL_MS;
    const why = isReprice ? noReprice(run, {startedAt, isKept, started}) : isLate && 'too little time left in this run';
    if(why && !isDry) {
      journal.write(isReprice ? 'reprice_skipped' : 'cancel_refused', {symbol: order.symbol, reason: why});
      return;
    }
    const {cancel, reasons} = approveCancel({order, reason, openOrders: allOpenOrders});
    if(!cancel) {
      journal.write('cancel_refused', {symbol: order.symbol, reason, reasons});
      return;
    }
    if(isDry) {
      journal.write('day_cancel_dry_run', {symbol: cancel.symbol, orderId: cancel.orderId, reason});
      return;
    }
    started += isReprice ? 1 : 0;
    const {why: open, order: after} = await sendCancel(cancel, {broker: session.view, journal});
    summary.cancelled += open === null ? 1 : 0;
    out.push({symbol: cancel.symbol, orderId: cancel.orderId, reason, isClosed: open === null, order: after});
  };
  const lane = async () => {
    while(queue.length) {
      // eslint-disable-next-line no-await-in-loop
      await next(queue.shift());
    }
  };
  await Promise.all(Array.from({length: LANES}, lane));
  return out;
}

/**
 * @description Reads the whole account again. Writes nothing: what is left behind when time runs out may go on after the lock is
 *   released.
 * @param {Object} run Run state.
 * @returns {Promise<Object>} {session, snapshot}. Rejects when it cannot be read.
 */
async function readAll(run) {
  const {broker, agent, stateDir, logDir, journal, deps, limits, accountGuard, killSwitchPath, deadlines} = run;
  const where = {broker, agent, stateDir, otherStateDir: deps.otherStateDir, logDir};
  const session = await openAccountSession({...where, journal, alertCtx: run, persist: false, deadlines});
  if(session.failed) {
    throw session.syncError;
  }
  const said = {accountGuard, journal, stateDir, logDir, killSwitchPath};
  const opts = {...said, symbols: [], persistHalt: false, deferBars: true};
  const snapshot = await buildSnapshot(session, limits, opts);
  return {session, snapshot: atAlpacaTime(snapshot, clockOffsetMs(snapshot))};
}

/**
 * @description Reads positions and open orders again, and checks them against the books.
 * @param {Object} run Run state (session: its view knows what this run's cancels and sells did).
 * @param {Object} taken The pass's snapshot.
 * @returns {Promise<Object>} {session, snapshot}. Rejects when they cannot be read.
 */
async function readLean({session}, taken) {
  const found = await session.recheck();
  const {view, raw} = session;
  const reads = [view.getPositions(), view.getOpenOrders(), raw.getOpenOrders()];
  const [positions, openOrders, allOpenOrders] = await Promise.all(reads);
  const disputed = {...taken.disputed, ...found};
  return {session, snapshot: {...taken, positions, openOrders, allOpenOrders, disputed}};
}

/**
 * @description Takes out of the pending ones those that need no new sell.
 * @param {Object} run Run state.
 * @param {Map<string, Object>} pending Symbol -> {orderId, isUnknown (its state needs all to be read), isUnclosed (its cancel's
 *   outcome is unknown)}. Changed.
 * @param {Object} p {snapshot, decided}.
 */
function settle(run, pending, {snapshot, decided}) {
  for(const [symbol, {orderId}] of [...pending]) {
    const isHeld = snapshot.positions.some(p => p.symbol === symbol);
    const isSold = !isHeld || (snapshot.orderStates[orderId] || {}).status === 'filled';
    const open = snapshot.openOrders.find(o => o.symbol === symbol && o.side !== 'buy' && o.status !== 'pending_cancel');
    const isDust = decided.events.some(e => e.type === 'dust' && e.symbol === symbol);
    const reason = (isSold && 'it is sold') || (open && 'a sell of it is open') || (isDust && 'what is left is dust');
    if(reason) {
      run.journal.write('exit_needs_no_replacement', {symbol, reason});
      pending.delete(symbol);
    }
  }
}

/**
 * @description One attempt to send what was cancelled again.
 * @param {Object} run Run state of the run.
 * @param {Object} p {plan, calendar, lastRun, startedAt, snapshot}.
 * @param {Map<string, Object>} pending Changed.
 * @param {{n: number, isFull: boolean, leftMs: number}} o Attempt, from 1; whether to read all; time left for the reads.
 * @returns {Promise<Object|null>} what dayIntents decided; null when time ran out
 */
async function attempt(run, {plan, calendar, lastRun, startedAt, snapshot: taken}, pending, {n, isFull, leftMs}) {
  const {expired, value} = await withDeadline(leftMs, 0, () => (isFull ? readAll(run) : readLean(run, taken)));
  if(expired) {
    return null;
  }
  const {session, snapshot} = value;
  const {limits, clockNow} = run;
  const openLots = session.view.holdings();
  const now = new Date(clockNow());
  const decided = dayIntents({plan, snapshot, limits, openLots, calendar, now, lastRun, mayReprice: false});
  noteEvents(run, decided.events);
  settle(run, pending, {snapshot, decided});
  for(const [symbol, entry] of pending) {
    // What does not add up may be a fill that a sync would bring in.
    const isDoubtful = !!snapshot.disputed && snapshot.disputed[symbol] !== undefined;
    pending.set(symbol, {...entry, isUnknown: isDoubtful && !isFull});
  }
  const sent = new Set();
  const again = {
    ...run,
    session,
    prepareView: (view) => {
      view.setExitFacts(exitFactsOf(plan));
      view.setExitReasons(new Map(Object.entries(decided.exitReasons)));
    },
    // Every symbol is to be tried as if this run had not ordered it yet.
    ordered: new Set(),
    soldQty: {set: symbol => sent.add(symbol)},
  };
  const wanted = decided.intents.filter(i => i.side === 'sell' && pending.has(i.symbol) && !pending.get(i.symbol).isUnknown);
  const sells = allowedIntents(again, wanted, snapshot);
  if(sells.length) {
    const opts = {startedAt: startedAt.alpaca, cycleId: `${run.summary.runId}r${n}`, plan: decided.triggers, isConfirmed: true};
    await gateAndSubmit(again, sells, snapshot, opts);
  }
  for(const symbol of sent) {
    run.ordered.add(symbol);
    run.soldQty.set(symbol, null);
    pending.delete(symbol);
  }
  return decided;
}

/**
 * @description Whether the orders whose cancels nobody knows the outcome of are out of the way. One that is open as if nothing
 *   had happened rests on.
 * @param {Object} run Run state.
 * @param {Map<string, Object>} pending Changed.
 * @returns {Promise<boolean>} whether there is something to send now
 */
async function isClear(run, pending) {
  const open = await run.broker.getOpenOrders();
  let isWaiting = false;
  for(const [symbol, {orderId, isUnclosed}] of [...pending]) {
    const order = isUnclosed ? open.find(o => o && o.id === orderId) : null;
    if(order && order.status !== 'pending_cancel') {
      run.journal.write('exit_needs_no_replacement', {symbol, reason: 'its sell was not cancelled'});
      pending.delete(symbol);
    } else if(order) {
      isWaiting = true;
    } else {
      pending.set(symbol, {...pending.get(symbol), isUnclosed: false});
    }
  }
  return pending.size > 0 && !isWaiting;
}

/**
 * @description Why there is no (further) attempt.
 * @param {Object} run Run state.
 * @param {Object} p {startedAt, snapshot, spent (requests so far), cost (of the attempt), n}.
 * @returns {string|null} reason
 */
function noAttempt({killSwitchPath, limits, clockNow}, {startedAt, snapshot, spent, cost, n}) {
  if(activeKillSwitch(killSwitchPath)) {
    return 'kill switch';
  }
  if(Date.now() - startedAt.mac >= RESELL_UNTIL_MS) {
    return 'no time left in this run';
  }
  if(n > 1 && spent + cost > RESELL_REQUESTS) {
    return 'request budget of this run spent';
  }
  return nearCloseReason('sell', {snapshot, limits}, clockNow());
}

/**
 * @description Sends the exits again that were cancelled to be priced again (see the top of this file).
 * @param {Object} run Run state.
 * @param {Object[]} cancelled From sendCancels.
 * @param {Object} p {plan, calendar, lastRun ({pendingExits, tightened} of the first call), startedAt ({mac, alpaca}: when the
 *   run got the lock, by each clock), snapshot}.
 * @returns {Promise<{decided: (Object|null), failed: string[]}>} the last decision; symbols that could not be sent again
 */
async function resell(run, cancelled, p) {
  const {journal, deps, requests} = run;
  const {sleep = wait} = deps;
  const isGone = c => c.isClosed && c.order.status === 'filled';
  const isOver = c => c.reason === 'reprice_exit' && !isGone(c);
  // One that is open as if nothing had happened rests on: its holding has its exit.
  const isUntouched = c => !c.isClosed && c.order && c.order.status !== 'pending_cancel';
  cancelled.filter(c => isOver(c) && isUntouched(c)).forEach(({symbol}) => {
    journal.write('exit_needs_no_replacement', {symbol, reason: 'its sell was not cancelled'});
  });
  const left = cancelled.filter(c => isOver(c) && !isUntouched(c));
  // What one has filled meanwhile is in no book before a sync.
  const isPartlyFilled = c => c.isClosed && Number(c.order.filled_qty) > 0;
  const stateOf = c => ({orderId: c.orderId, isUnknown: !c.isClosed || isPartlyFilled(c), isUnclosed: !c.isClosed});
  const pending = new Map(left.map(c => [c.symbol, stateOf(c)]));
  const before = requests.n;
  let decided = null;
  let why = null;
  let pause = FIRST_WAIT_MS;
  for(let n = 1; pending.size && why === null; n += 1) {
    /* eslint-disable no-await-in-loop */
    const isFull = [...pending.values()].some(x => x.isUnknown);
    if(n > 1 || isFull) {
      await sleep(pause);
      pause = Math.min(pause * 2, MAX_WAIT_MS);
    }
    const isUnclosed = [...pending.values()].some(x => x.isUnclosed);
    const cost = isUnclosed ? 1 : (isFull ? FULL_READS : LEAN_READS) + pending.size;
    why = noAttempt(run, {startedAt: p.startedAt, snapshot: p.snapshot, spent: requests.n - before, cost, n});
    if(why === null) {
      try {
        if(isUnclosed && !await isClear(run, pending)) {
          continue; // eslint-disable-line no-continue
        }
        const leftMs = Math.max(p.startedAt.mac + RESELL_UNTIL_MS - Date.now(), 0);
        decided = await attempt(run, p, pending, {n, isFull, leftMs}) || decided;
      } catch(err) {
        journal.write('resell_failed', {attempt: n, error: redactClip(err && err.message, 200)});
      }
    }
    /* eslint-enable no-await-in-loop */
  }
  for(const symbol of pending.keys()) {
    journal.write('exit_not_replaced', {symbol, reason: why});
    run.exitFailed(symbol, `exit could not be replaced: ${why}`, true);
  }
  return {decided, failed: [...pending.keys()]};
}

module.exports = {CONFLICT_UNTIL_MS, SUBMIT_UNTIL_MS, resell, sendCancels};
