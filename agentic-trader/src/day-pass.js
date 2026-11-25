/*
 * One trading pass of the day agent, in one hold of the account lock: what it holds is sold when it is due, what its plan says
 * is bought.
 *
 * Kill switches -> limits -> account configuration, sync, reconcile, account check and snapshot (run-account.js, as swing's;
 * the calendar is read meanwhile) -> sleeve and halts -> entries that have filled -> dayIntents -> day-run.json -> second look
 * at stops and targets -> gate -> conflicts, own cancels -> sells -> cancels confirmed, exits to be priced again sent -> buys,
 * on the same snapshot, after a gate that still judges its age. A symbol is never ordered twice in a pass.
 *
 * Time: what is due, how old a price is and how long there is to the close go by Alpaca's clock (day-clock.js); how long the
 * pass may go on by the Mac's. Nothing is started so late that the watchdog could end the run before it is done.
 *
 * Everything that goes wrong on the way to the sells is either about buys alone (they are halted) or ends the pass with an
 * alert; the next one is 5 minutes away.
 */

const {loadLimits, assertLimitsOf} = require('./limits');
const {alertDaily} = require('./notify');
const {redactClip} = require('./journal');
const {readPlan} = require('./check-in');
const {updateEntries} = require('./plan');
const {readOrderPlans, tightenOrderPlan} = require('./order-plan');
const {dayIntents, exitFactsOf, exitLimit, minutesToClose} = require('./day-executor');
const {loadDayCalendar, pruneAlertFiles, readDayRun, writeDayRun} = require('./day-state');
const {noteEvents} = require('./day-events');
const {alertClock, atAlpacaTime, clockOffsetMs} = require('./day-clock');
const {tellFailedExits} = require('./day-failures');
const {CONFLICT_UNTIL_MS, SUBMIT_UNTIL_MS, resell, sendCancels} = require('./day-cancels');
const {abortRun, haltIfKilled, journalSnapshot, openCheckedSession, reconcile} = require('./run-account');
const {takeSnapshot, updateDrawdown, withOrderFills} = require('./run-account');
const {allowedIntents, gateAndSubmit, gateBuys} = require('./run-orders');
const {activeKillSwitch} = require('./agents');

// An order's time is Alpaca's, its entry's this Mac's.
const CLOCK_SKEW_MS = 60e3;
// Buys are not begun this long after the run got the lock, nor the order-level fills read: they read first, which can take a
// minute, the watchdog ends the run after 180 s, and the next run is near.
const BUYS_UNTIL_MS = 70e3;
const FILLS_UNTIL_MS = 100e3;

/**
 * @description The day agent's limits.
 * @param {Object} run Run state {agent, deps}.
 * @returns {{limits: Object, limitsSha256: string}} limits. Throws when they may not be used.
 */
function loadDayLimits({agent, deps}) {
  const {limits, sha256} = deps.limits || loadLimits({agent});
  assertLimitsOf(agent, limits);
  return {limits, limitsSha256: sha256};
}

/**
 * @description The day agent's plan. Without a readable one there are exits only.
 * @param {Object} run Run state.
 * @returns {Object|null} plan
 */
function readDayPlan(run) {
  const {plan, error} = readPlan(run.stateDir);
  if(error !== null) {
    run.journal.write('plan_unreadable', {error: redactClip(error, 200)});
    alertDaily(run, 'plan_unreadable', 'Trader: plan.json unreadable; no buys until the next planning session. Exits go on.');
  }
  return plan;
}

/**
 * @description Reads the account: configuration, session, books, snapshot, calendar. Under the account lock.
 * @param {Object} run Run state (session, accountGuard, today, limits and buyHalts are set).
 * @param {Object|null} plan Plan (whose symbols are quoted).
 * @returns {Promise<{done: Object}|{snapshot: Object, calendar: (Object[]|null)}>} done: the pass ends here
 */
async function readAccount(run, plan) {
  const {journal} = run;
  const calendarRead = loadDayCalendar(run);
  const ended = await openCheckedSession(run);
  if(ended) {
    return {done: ended};
  }
  await reconcile(run);
  const symbols = plan ? plan.entries.filter(e => e.status === 'active').map(e => e.symbol) : [];
  let snapshot;
  try {
    snapshot = await takeSnapshot(run, symbols);
  } catch(err) {
    return {done: abortRun(run, 'snapshot failed', 'snapshot failed', err)};
  }
  journalSnapshot(journal, snapshot);
  run.today = snapshot.todayEtDate;
  updateDrawdown(run, snapshot);
  return {snapshot, calendar: await calendarRead};
}

/**
 * @description Marks the buys of the plan that have filled anything: such an entry never buys again, also when what it bought is
 *   sold before the next planning session.
 * @param {Object} run Run state (session).
 * @param {Object|null} plan Plan.
 * @returns {Object|null} the plan, marked
 */
function markFilled(run, plan) {
  const {session: {view}, stateDir, journal, isDry} = run;
  const buys = plan ? plan.entries.filter(e => e.status === 'active' && e.action === 'buy') : [];
  if(!buys.length) {
    return plan;
  }
  const records = readOrderPlans(stateDir, journal);
  const entryOf = clientOrderId => (records.get(clientOrderId) || {}).planEntryId;
  const filled = [
    ...view.ledgerLines().filter(l => l.type === 'fill' && l.side === 'buy')
      .map(l => ({symbol: l.symbol, at: Date.parse(l.time), entryId: l.planEntryId || entryOf(l.clientOrderId)})),
    ...view.laggingOrders().filter(o => o.side === 'buy' && o.filledQty !== '0')
      .map(o => ({symbol: o.symbol, at: Date.parse(o.submittedAt) + CLOCK_SKEW_MS, entryId: entryOf(o.clientOrderId)})),
  ];
  const isOf = e => f => f.entryId === e.id || (f.symbol === e.symbol && f.at >= Date.parse(e.createdAt));
  const isFilled = e => filled.some(isOf(e));
  const updates = buys.filter(isFilled).map(e => ({...e, status: 'filled'}));
  if(!updates.length) {
    return plan;
  }
  const event = isDry ? 'plan_entry_mark_dry_run' : 'plan_entry_marked';
  updates.forEach(e => journal.write(event, {id: e.id, symbol: e.symbol, change: 'filled'}));
  const byId = new Map(updates.map(e => [e.id, e]));
  const marked = {...plan, entries: plan.entries.map(e => byId.get(e.id) || e)};
  if(isDry) {
    return marked;
  }
  try {
    return updateEntries(plan, updates, stateDir);
  } catch(err) {
    journal.write('plan_mark_failed', {ids: updates.map(e => e.id), error: redactClip(err.message, 200)});
    return marked;
  }
}

/**
 * @description Makes what a plan has tightened last, one holding at a time.
 * @param {Object} run Run state.
 * @param {Object[]} tightened From dayIntents.
 */
function keepTightened({stateDir, journal, isDry}, tightened) {
  if(isDry) {
    return;
  }
  for(const item of tightened) {
    try {
      tightenOrderPlan(stateDir, item, {journal});
    } catch(err) {
      // day-run.json has it, too, and it is tried again by the next run.
      journal.write('tighten_failed', {symbol: item.symbol, error: redactClip(err.message, 200)});
    }
  }
}

/**
 * @description Notes the approved sells that were not even tried in the time of the pass.
 * @param {Object} run Run state.
 * @param {Object[]} approved Gate-approved sells.
 */
function noteUnsent(run, approved) {
  const {soldQty, failedExits, unsent, isDry, journal, killSwitchPath} = run;
  const isUntried = a => !soldQty.has(a.symbol) && !failedExits.has(a.symbol) && !unsent.has(a.symbol);
  const left = isDry || activeKillSwitch(killSwitchPath) ? [] : approved.filter(isUntried).map(a => a.symbol);
  if(left.length) {
    journal.write('sells_left_for_next_run', {symbols: left});
    left.forEach(symbol => run.exitFailed(symbol, 'no time left in this run'));
  }
}

/**
 * @description Removes what nobody needs any more. A failure is journaled.
 * @param {Object} run Run state.
 */
function tidy({stateDir, today, journal}) {
  try {
    pruneAlertFiles(stateDir, today);
  } catch(err) {
    journal.write('alert_state_write_failed', {file: 'alerts', error: redactClip(err.message, 200)});
  }
}

/**
 * @description Journals the end of a pass.
 * @param {Object} run Run state.
 * @param {Object[]} results Gate results.
 * @returns {Object} summary
 */
function endPass({summary, buyHalts}, results) {
  const of = key => [...new Set(results.flatMap(r => r[key]))];
  return {...summary, haltReasons: of('haltReasons'), buyHaltReasons: [...new Set([...buyHalts, ...of('buyHaltReasons')])]};
}

/**
 * @description The pass, see the top of this file.
 * @param {Object} run Run state.
 * @returns {Promise<Object>} summary; run.read is {snapshot, calendar} when the account could be read
 */
async function runPass(run) {
  const {isDry, summary, journal} = run;
  const startedMs = Date.now();
  // The wait for the lock can be long enough for the owner to have pulled the switch or changed the limits.
  const killed = haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return killed;
  }
  try {
    Object.assign(run, loadDayLimits(run));
  } catch(err) {
    return abortRun(run, 'risk limits failed to load', 'limits unreadable', err);
  }
  const before = readDayPlan(run);
  const read = await readAccount(run, before);
  if(read.done) {
    return read.done;
  }
  const offsetMs = clockOffsetMs(read.snapshot);
  alertClock(run, offsetMs);
  run.clockNow = () => Date.now() + offsetMs;
  run.read = {...read, snapshot: atAlpacaTime(read.snapshot, offsetMs)};
  const {snapshot, calendar} = run.read;
  const startedAt = {mac: startedMs, alpaca: startedMs + offsetMs};
  const {limits, session} = run;
  const plan = markFilled(run, before);
  const kept = readDayRun(run);
  const openLots = session.view.holdings();
  const now = new Date(run.clockNow());
  const decided = dayIntents({plan, snapshot, limits, openLots, calendar, now, lastRun: kept.lastRun});
  run.prepareView = (view) => {
    view.setExitFacts(exitFactsOf(plan));
    view.setExitReasons(new Map(Object.entries(decided.exitReasons)));
  };
  run.minutesLeft = () => minutesToClose({snapshot, calendar, now: new Date(run.clockNow())});
  run.sellLimit = price => exitLimit(price, {left: run.minutesLeft(), limits});
  run.conflictUntil = startedMs + CONFLICT_UNTIL_MS;
  run.submitDeadlineMs = SUBMIT_UNTIL_MS;
  noteEvents(run, decided.events);
  // Before any exit is cancelled to be priced again.
  const saved = isDry ? {ok: true} : writeDayRun(run, decided, kept);
  if(isDry) {
    const brief = i => ({symbol: i.symbol, side: i.side, qty: i.qty, limitPrice: i.limit_price, kind: i.kind});
    const cancels = decided.cancels.map(c => ({symbol: c.order.symbol, side: c.order.side, reason: c.reason}));
    Object.assign(summary, {intents: decided.intents.map(brief), cancels, exitReasons: decided.exitReasons});
  }

  const opts = {startedAt: startedAt.alpaca, cycleId: summary.runId, plan: decided.triggers, sentBefore: 0};
  let cancelling = Promise.resolve([]);
  const afterGate = ({approved}) => {
    const selling = new Set(approved.map(a => a.symbol));
    const o = {allOpenOrders: snapshot.allOpenOrders, startedAt: startedMs, isKept: saved.ok, selling};
    cancelling = sendCancels(run, decided.cancels, o);
    cancelling.catch(() => {}); // awaited below
  };
  const sells = allowedIntents(run, decided.intents.filter(i => i.side === 'sell'), snapshot);
  const results = [await gateAndSubmit(run, sells, snapshot, {...opts, afterGate})];
  const cancelled = await cancelling;
  noteUnsent(run, results[0].approved);
  const lastRun = {pendingExits: decided.pendingExits, tightened: decided.tightened};
  const again = await resell(run, cancelled, {plan, calendar, lastRun, startedAt, snapshot});
  if(again.decided && !isDry) {
    writeDayRun(run, again.decided, readDayRun(run));
  }
  keepTightened(run, again.decided ? again.decided.tightened : decided.tightened);
  const buys = decided.intents.filter(i => i.side === 'buy');
  const isLate = buys.length > 0 && Date.now() - startedMs > BUYS_UNTIL_MS;
  if(isLate) {
    journal.write('buys_left_for_next_run', {symbols: buys.map(i => i.symbol)});
  }
  if(Date.now() - startedMs > FILLS_UNTIL_MS) {
    run.orderFillsDue = false; // the next run journals them
  }
  results.push(await gateBuys(run, isLate ? [] : buys, snapshot, opts));
  if(isDry) {
    const brief = ({symbol, side, qty, limitPrice, kind}) => ({symbol, side, qty, limitPrice, kind});
    summary.wouldSend = journal.rows.filter(r => r.event === 'dry_run_not_submitted').map(brief);
  } else {
    tidy(run);
  }
  return endPass(run, results);
}

/**
 * @description Says which exits of a pass failed. However the pass ended.
 * @param {Object} run Run state.
 */
function tellFailed(run) {
  const {failedExits, soldQty, minutesLeft, read} = run;
  // One that was sent after all did not fail; one whose answer was lost may have.
  [...failedExits].filter(([symbol, why]) => soldQty.has(symbol) && !/^its answer was lost/.test(why))
    .forEach(([symbol]) => failedExits.delete(symbol));
  tellFailedExits(run, read ? minutesLeft() : null);
}

/**
 * @description A trading pass; however it ends, the order-level fills are journaled. Call it under the account lock.
 * @param {Object} run Run state (day-run.js createDayRun).
 * @returns {Promise<Object>} summary
 */
const tradingPass = run => withOrderFills(run, async () => {
  try {
    return await runPass(run);
  } finally {
    run.assets.save();
    tellFailed(run);
  }
});

module.exports = {loadDayLimits, readAccount, readDayPlan, tradingPass};
