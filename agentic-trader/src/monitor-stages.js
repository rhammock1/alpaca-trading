/*
 * The monitor's two stages under the account lock, and what they share. See monitor.js for the whole flow.
 *
 * Rules both stages keep:
 *  - Reconcile and the account configuration come BEFORE the account check, with which the snapshot begins; after the
 *    snapshot the only network read until the sells are decided is the short second look at the prices of stops and targets.
 *    So slow reads age nothing the gate looks at.
 *  - Sells first: what they wait for is read in parallel where one read does not depend on another, and what only buys and the
 *    journal need (average volumes, order-level fills) is read once the sells are out. The gate still judges the snapshot's age
 *    when it decides the buys.
 *  - What fails along the way (reconcile, high-water mark, a later account configuration read) halts buys, never sells.
 *  - Swing sees only itself: each stage opens one account session (account-session.js) and reads its orders, fills and
 *    positions through it.
 */

const {redactClip, readJournal} = require('./journal');
const {notifyOnce, alertDaily} = require('./notify');
const {enforceAccountConfig} = require('./account-guard');
const {buildSnapshot, dollarVolumes, readDrawdownState, stopNearClose, submitApproved, sleeveEquity} = require('./cycle');
const {openAccountSession} = require('./account-session');
const {resolveConflicts, blockingBuys, cancelOwnBuys} = require('./conflicts');
const {recordRejection, clearRejections} = require('./conflict-log');
const {SAME_DAY_REASON} = require('./same-day');
const {updateHighWaterMark} = require('./ledger');
const {updateEntries} = require('./plan');
const {planIntents, ceilCents} = require('./executor');
const {evaluate, maxPositionUsdFor} = require('./risk-gate');
const {withDeadline} = require('./deadline');
const {alertUnprotected, loadLimitsAndSources} = require('./review');
const {getAgent, activeKillSwitch} = require('./agents');
const {etDate} = require('./time');
const {planText, readPlan, planCheckIn, commitCheckIn, checkInFailed} = require('./check-in');

// Longer than the watchdog needs to end a hung holder (180 s, plus its hard exit), so a gate never gives up on a lock that
// is about to be freed.
const GATE_LOCK_WAIT_MS = 200000;
const RECONCILE_FAILED = 'fill reconcile failed';
const FILLED_FRACTION = 0.95;
// Plan events journaled once a day, not every run.
const DAILY_PLAN_EVENTS = new Set(['older_remainder_too_small']);
const EXIT_KINDS = new Set(['stop', 'target', 'exit', 'trim']);
// Sells that one price triggers. The others (a plan's exit or trim) need no second look.
const PRICE_KINDS = new Set(['stop', 'target']);
// Widest live quote, as a share of its mid, that can stand in for a second trade.
const MAX_QUOTE_SPREAD = 0.02;
// Another run of this agent may have submitted an order moments ago that Alpaca's lists don't show yet.
const RECENT_ORDER_MS = 60e3;
// Cancelling an order can take 47 s. After this long no further one is started, so the watchdog leaves the run alone.
const CONFLICT_BUDGET_MS = 60e3;

/**
 * @description Journals an abort, alerts once per ET day (keyed by the reason) and returns the halted summary.
 * @param {Object} run Run state.
 * @param {string} reason Human reason (also the alert text).
 * @param {string} halted Summary `halted` value.
 * @param {*} [err] Error, if any.
 * @returns {Object} summary
 */
function abortRun(run, reason, halted, err) {
  const error = err === undefined ? undefined : redactClip(err && err.message ? err.message : err, 300);
  run.journal.write('abort', {reason, ...error === undefined ? {} : {error}});
  alertDaily(run, `abort:${halted}`, `Trader: monitor stopped: ${reason}${error ? ` (${redactClip(error, 100)})` : ''}`);
  return {...run.summary, halted};
}

/**
 * @description Journals the halt and returns the summary when a kill switch is on.
 * @param {Object} run Run state.
 * @param {string} reason Journal reason.
 * @returns {Object|null} summary, or null when every kill switch is off
 */
function haltIfKilled(run, reason) {
  const killSwitch = activeKillSwitch(run.killSwitchPath);
  if(!killSwitch) {
    return null;
  }
  run.journal.write('halt', {reason, path: killSwitch});
  return {...run.summary, halted: 'kill switch'};
}

/**
 * @description Updates active buy/add entries BEFORE intents are computed (so a just-filled entry cannot buy again):
 *   - filled: the held position's market value is >= 95% of min(targetUsd, maxPositionUsdFor(confidence));
 *   - buy window closed (entry.validUntil < today) and the symbol is held: becomes an active 'hold' (entry and
 *     targetUsd null, same exitPlan), so a partly filled position keeps its stop/target protection;
 *   - buy window closed and not held: expired.
 *   Changes apply in memory always and are persisted (one atomic write) unless dry. A failed write is journaled and
 *   the in-memory plan is still used for this run.
 * @param {Object} plan Plan.
 * @param {Object} snapshot Snapshot.
 * @param {Object} run {stateDir, journal, isDry, limits, today, marked}. `marked` (ids journaled so far) keeps a run that
 *   marks twice (before and after the check-in) from journaling the same mark twice in a dry run.
 * @returns {Object} the updated plan
 */
function markEntries(plan, snapshot, {stateDir, journal, isDry, limits, today, marked}) {
  const positions = new Map((snapshot.positions || []).map(p => [p.symbol, p]));
  const updates = [];
  for(const e of plan.entries) {
    if(e.status !== 'active' || (e.action !== 'buy' && e.action !== 'add') || !e.entry) {
      continue; // eslint-disable-line no-continue
    }
    const pos = positions.get(e.symbol);
    const goal = Math.min(e.targetUsd, maxPositionUsdFor(e.confidence, limits));
    let next = null;
    if(pos && Number(pos.market_value) >= FILLED_FRACTION * goal) {
      next = {...e, status: 'filled'};
    } else if(e.entry.validUntil < today) {
      next = pos ? {...e, action: 'hold', entry: null, targetUsd: null} : {...e, status: 'expired'};
    }
    if(next) {
      updates.push(next);
      const change = next.status === 'active' ? 'converted_to_hold' : next.status;
      if(!marked.has(`${e.id}:${change}`)) {
        marked.add(`${e.id}:${change}`);
        journal.write(isDry ? 'plan_entry_mark_dry_run' : 'plan_entry_marked', {id: e.id, symbol: e.symbol, change});
      }
    }
  }
  if(!updates.length) {
    return plan;
  }
  const byId = new Map(updates.map(u => [u.id, u]));
  const inMemory = {...plan, entries: plan.entries.map(e => byId.get(e.id) || e)};
  if(isDry) {
    return inMemory;
  }
  try {
    return updateEntries(plan, updates, stateDir);
  } catch(err) {
    journal.write('plan_mark_failed', {ids: updates.map(u => u.id), error: err.message});
    return inMemory;
  }
}

/**
 * @description Ends the run when there is no usable plan.
 * @param {Object} run Run state.
 * @param {{plan: Object, error: string}} read From readPlan.
 * @returns {Promise<Object|null>} summary, or null when the plan is usable
 */
async function endWithoutPlan(run, {plan, error}) {
  const {journal, summary, today} = run;
  if(error !== null || !plan) {
    await recordOrderFills(run); // eslint-disable-line no-use-before-define
  }
  if(error !== null) {
    journal.write('plan_unreadable', {error});
    notifyOnce(
      run,
      `alerts-${today}.json`,
      'plan_unreadable',
      'Trader: plan.json unreadable; no buys or plan exits until the next weekly review',
      'Trader',
      {thread: 'ops'},
    );
    journal.write('monitor_end', {...summary, plan: 'unreadable'});
    return {...summary, plan: 'unreadable'};
  }
  if(!plan) {
    journal.write('no_plan', {reason: 'no state/plan.json; exits need a plan, so nothing is submitted'});
    alertDaily(run, 'no_plan', 'Trader: no plan (state/plan.json missing); the monitor places no orders until a weekly '
      + 'review saves one');
    journal.write('monitor_end', {...summary, plan: 'none'});
    return {...summary, plan: 'none'};
  }
  return null;
}

/**
 * @description Checks (and in paper runs tightens) the account configuration. Sets run.accountGuard, which the gate uses.
 * @param {Object} run Run state.
 * @returns {Promise<void>} Rejects when the configuration cannot be read or tightened.
 */
async function checkAccountConfig(run) {
  const {broker, isDry, journal} = run;
  const res = await enforceAccountConfig(broker, {readOnly: isDry});
  run.accountGuard = {reasons: res.reasons};
  journal.write('account_config', {
    ok: res.ok,
    reasons: res.reasons,
    changed: res.changed,
    max_margin_multiplier: res.config.max_margin_multiplier,
    no_shorting: res.config.no_shorting,
  });
}

/**
 * @description Opens this stage's account session (run.session): fills attributed. (The account is checked when the snapshot
 *   is taken.) Nothing is written in dry runs.
 *   Its orders are read while the account configuration still is (configRead), but nothing comes of that before it is there.
 * @param {Object} run Run state.
 * @param {Promise} configRead Of checkAccountConfig. Rejects with what it rejects with.
 * @returns {Promise<Object|null>} a summary when the run ends here: the sync cannot complete, so it has no positions to
 *   trade (the session has alerted)
 */
async function openSession(run, configRead) {
  const {broker, stateDir, logDir, journal, isDry, deps, summary, deadlines} = run;
  const {otherStateDir} = deps;
  const where = {broker, agent: getAgent('swing'), stateDir, otherStateDir, logDir};
  const opts = {journal, alertCtx: run, persist: !isDry, deadlines, ready: configRead};
  run.session = await openAccountSession({...where, ...opts});
  if(!run.session.failed) {
    return null;
  }
  journal.write('abort', {reason: 'attribution sync failed', error: redactClip(run.session.syncError.message, 300)});
  return {...summary, halted: 'attribution sync failed'};
}

/**
 * @description A snapshot of the account, held symbols and the given symbols. Alerts (before it is written) when it starts a daily loss
 *   halt.
 * @param {Object} run Run state.
 * @param {string[]} symbols Symbols to quote besides held ones.
 * @returns {Promise<Object>} snapshot
 */
async function takeSnapshot(run, symbols) {
  const {session, limits, accountGuard, journal, stateDir, logDir, killSwitchPath, isDry, simulateOpen, notify} = run;
  const opts = {symbols: [...new Set(symbols)], accountGuard, journal, stateDir, logDir, killSwitchPath};
  const beforeDailyHalt = pnl => notify(
    `Daily loss halt: day P&L $${pnl.toFixed(2)} (limit -$${limits.dailyLossLimitUsd}). `
    + 'Buying stopped for today; exits continue.',
    {title: 'Trader halt', thread: 'halt', priority: 'high'},
    {id: `daily_halt:${etDate()}`, durable: true},
  );
  const snap = await buildSnapshot(session, limits, {...opts, deferBars: true, persistHalt: !isDry, beforeDailyHalt});
  session.raiseAlerts(); // its reads may have held back more fills
  if(snap.dayPnlUnknown) {
    alertDaily(run, 'day_pnl_unknown', `Trader: No buys: no recent close (${snap.dayPnlUnknown}).`);
  }
  if(simulateOpen) {
    const nowIso = new Date().toISOString();
    const nextClose = new Date(Date.now() + (3 * 3600e3)).toISOString();
    snap.clock = {...snap.clock, is_open: true, next_close: nextClose, simulated: true};
    for(const q of Object.values(snap.quotes)) {
      q.timestamp = nowIso;
    }
  }
  return snap;
}

/**
 * @description Symbols of a plan that still matter.
 * @param {Object|null} plan Plan.
 * @returns {string[]} symbols
 */
const planSymbols = plan => (plan ? plan.entries.filter(e => e.status !== 'superseded').map(e => e.symbol) : []);

/**
 * @description Halts this stage's buys because fills could not be reconciled, and says so (once).
 * @param {Object} run Run state (buyHalts is added to).
 * @param {Error} err Error.
 * @returns {void}
 */
function reconcileFailed(run, err) {
  // The session says so itself when the booking of a second sync failed.
  const isKnown = [...run.buyHalts, ...run.session.status().buyHalts].includes(RECONCILE_FAILED);
  run.buyHalts.push(RECONCILE_FAILED);
  if(isKnown) {
    return;
  }
  run.journal.write('reconcile_error', {error: redactClip(err.message, 300)});
  alertDaily(run, 'reconcile_error', `Trader: fill reconcile failed (${redactClip(err.message, 100)}); `
    + 'P&L, losses and cooldowns may be missing. Check the dashboard.');
}

/**
 * @description Journals order-level fills, once per stage whose fills were reconciled. Part of the reconcile, made after the
 *   sells: it takes a read. A failure halts the stage's buys like one of the reconcile itself.
 * @param {Object} run Run state (buyHalts is added to).
 * @returns {Promise<void>}
 */
async function recordOrderFills(run) {
  if(!run.orderFillsDue) {
    return;
  }
  run.orderFillsDue = false;
  try {
    await run.session.recordOrderFills();
  } catch(err) {
    reconcileFailed(run, err);
  }
}

/**
 * @description Runs a stage and, however it ends, has the order-level fills journaled.
 * @param {Object} run Run state.
 * @param {Function} stage Stage.
 * @returns {Promise<*>} its result
 */
async function withOrderFills(run, stage) {
  run.orderFillsDue = false;
  try {
    return await stage();
  } finally {
    await recordOrderFills(run);
  }
}

/**
 * @description Reconciles the fill ledger into cost-basis.json (paper runs). A failure halts buys for this stage, as losses
 *   and cooldowns may be missing. A difference between the two that remains halts buys through the session, as does a sync
 *   that was not saved, which is not booked. Order-level fills are journaled later (recordOrderFills).
 * @param {Object} run Run state (buyHalts is added to).
 * @returns {Promise<void>}
 */
async function reconcile(run) {
  const {session, notify, limits, fixtureFallback, isDry} = run;
  if(isDry || fixtureFallback) {
    return;
  }
  if(!session.saved) {
    return; // the session halts buys
  }
  run.orderFillsDue = true;
  try {
    await session.reconcile({notify, limits, orderFills: false});
  } catch(err) {
    reconcileFailed(run, err);
  }
}

/**
 * @description Updates the high-water mark (paper runs) on SLEEVE equity; the ledger notifies once when the drawdown halt
 *   trips. An unknown sleeve never touches the mark: with a mark present buys halt (non-numeric equity rule); with none,
 *   nothing is seeded. A failure halts buys for this stage.
 * @param {Object} run Run state (buyHalts is added to).
 * @param {Object} snapshot Snapshot (drawdownHaltActive is replaced).
 * @returns {void}
 */
function updateDrawdown(run, snapshot) {
  const {journal, stateDir, notify, limits, isDry} = run;
  if(isDry) {
    return;
  }
  const equity = sleeveEquity(snapshot.sleeve);
  if(!Number.isFinite(equity)) {
    journal.write('hwm_skipped_sleeve_unknown', {reasons: snapshot.sleeve.reasons});
    snapshot.drawdownHaltActive = readDrawdownState(stateDir, NaN, limits);
    return;
  }
  try {
    snapshot.drawdownHaltActive = updateHighWaterMark({equity, stateDir, limits, journal, notify}).drawdownHaltActive;
  } catch(err) {
    run.buyHalts.push('high-water mark update failed');
    journal.write('hwm_update_failed', {error: redactClip(err.message, 300)});
    alertDaily(run, 'hwm_update_failed', `Trader: equity high-water mark not saved (${redactClip(err.message, 100)}); `
      + 'no buys this run. Exits continue.');
  }
}

/**
 * @description Journals plan events not journaled yet this run (some: not yet today), and alerts on suspected splits.
 * @param {Object} run Run state.
 * @param {Object[]} events From planIntents.
 * @returns {void}
 */
function journalPlanEvents(run, events) {
  const {journal, today, logDir, seenEvents} = run;
  const key = e => `${e.type}:${e.symbol}`;
  if(events.some(e => DAILY_PLAN_EVENTS.has(e.type))) {
    readJournal(today, logDir).filter(r => r.event === 'plan_event' && DAILY_PLAN_EVENTS.has(r.type))
      .forEach(r => seenEvents.add(key(r)));
  }
  for(const e of events.filter(x => !seenEvents.has(key(x)))) {
    journal.write('plan_event', e);
  }
  events.forEach(e => seenEvents.add(key(e)));
  for(const e of events.filter(x => x.type === 'suspected_split_or_bad_tick')) {
    notifyOnce(
      run,
      `alerts-${today}.json`,
      `split:${e.symbol}`,
      `Trader: ${e.symbol} price ${e.detail.ref} is far below previous close ${e.detail.prevClose} `
      + '(split or bad tick?). Auto-sell suppressed.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
    );
  }
}

/**
 * @description Leaves out intents for a symbol that another run of this agent submitted an order for moments ago: a run
 *   that waited for the lock reads the account right after that submission, when Alpaca may not show the order, its fill or
 *   the changed position yet, and would repeat it. A buy is always held back; a sell after an order Alpaca does not list,
 *   or after a sell that (partly) filled, whose position may lag. The next run picks the symbol up again.
 * @param {Object} run Run state.
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot (orderStates).
 * @returns {Object[]} intents to gate
 */
function dropRecentlyOrdered(run, intents, snapshot) {
  const {journal, logDir, summary, today} = run;
  const now = Date.now();
  const listed = snapshot.orderStates || {};
  const blocksSell = (r) => {
    const order = Object.prototype.hasOwnProperty.call(listed, r.orderId) ? listed[r.orderId] : null;
    return !order || (r.side !== 'buy' && (order.status === 'filled' || order.filledQty > 0));
  };
  const recent = new Map(); // symbol -> whether a sell is held back too
  for(const r of readJournal(today, logDir)) {
    const age = now - Date.parse(r.ts);
    if(r.event === 'order_submitted' && r.cycleId !== summary.runId && age >= 0 && age < RECENT_ORDER_MS) {
      recent.set(r.symbol, blocksSell(r) || recent.get(r.symbol) === true);
    }
  }
  return intents.filter((i) => {
    const skip = recent.has(i.symbol) && (i.side !== 'sell' || recent.get(i.symbol));
    if(skip) {
      journal.write('order_skipped_recent', {symbol: i.symbol, side: i.side, kind: i.kind, reason: 'another run just ordered it'});
    }
    return !skip;
  });
}

/**
 * @description What may go to the gate: not a symbol this run already sent an order for (a sell is never repeated, and a
 *   symbol is never bought and sold in one run), no buys when something halted them, beyond the run's cap on buy intents, or whose
 *   news could not be read.
 * @param {Object} run Run state (ordered: symbols sent so far; gatedBuys: buy intents gated so far; newsKnown).
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot.
 * @returns {Object[]} intents
 */
function allowedIntents(run, intents, snapshot) {
  const {journal, limits, ordered, buyHalts, summary} = run;
  const left = dropRecentlyOrdered(run, intents.filter(i => !ordered.has(i.symbol)), snapshot);
  const reject = (intent, reasons) => {
    journal.write('gate_rejected', {intent, reasons});
    summary.rejected += 1;
    return false;
  };
  let room = limits.maxProposalsPerCycle - run.gatedBuys;
  return left.filter((i) => {
    if(i.side !== 'buy') {
      return true;
    }
    if(buyHalts.length) {
      return reject(i, ['buys halted', ...buyHalts]);
    }
    if(!run.newsKnown.has(i.symbol)) {
      journal.write('buy_held_no_news', {symbol: i.symbol, kind: i.kind});
      return false;
    }
    if(run.gatedBuys > 0 && room <= 0) {
      return reject(i, [`more than maxProposalsPerCycle (${limits.maxProposalsPerCycle}) intents`]);
    }
    room -= 1;
    return true;
  });
}

/**
 * @description Journals a refused intent and, for an exit, alerts once per symbol and day.
 * @param {Object} run Run state.
 * @param {Object} intent Intent.
 * @param {string[]} reasons Reasons.
 * @param {string} [alertKey] Daily key of the alert (default: the symbol, for "Couldn't sell X").
 * @returns {void}
 */
function refuse(run, intent, reasons, alertKey) {
  run.journal.write('gate_rejected', {intent, reasons});
  run.summary.rejected += 1;
  const i = intent || {};
  if(i.side === 'sell' && EXIT_KINDS.has(i.kind)) {
    const reason = reasons.find(x => x !== 'batch halted') || reasons[0] || 'unknown';
    notifyOnce(
      run,
      `exit-alerts-${run.today}.json`,
      alertKey || i.symbol,
      `Couldn't sell ${i.symbol}: ${reason}`,
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
}

/**
 * @description Reads quotes again, quickly, each attempt bounded.
 * @param {Object} run Run state.
 * @param {string[]} symbols Symbols.
 * @param {number} attempts Attempts.
 * @param {number} until Time (ms) by which to be done; no attempt lasts longer.
 * @returns {Promise<{quotes: Object, error: (string|null)}>} quotes as the broker returns them ({} when every attempt failed)
 */
async function readQuotesAgain({broker, deadlines}, symbols, attempts, until) {
  const read = () => broker.getSnapshots(symbols, {quick: true});
  let error = null;
  for(let i = 0; i < attempts; i += 1) {
    const ms = Math.max(1, Math.min(deadlines.secondLookMs, until - Date.now()));
    try {
      // eslint-disable-next-line no-await-in-loop
      const {expired, value} = await withDeadline(ms, 0, read);
      if(!expired) {
        return {quotes: value || {}, error: null};
      }
      error = 'timed out';
    } catch(err) {
      error = redactClip(err.message, 200);
    }
  }
  return {quotes: {}, error};
}

/**
 * @description The middle of a live quote, when it can be trusted: both sides above 0, not crossed, and at most 2% apart.
 * @param {*} quote latestQuote.
 * @returns {number} mid, or NaN
 */
function quoteMid(quote) {
  const {bp, ap} = quote || {};
  const isTwoSided = Number.isFinite(bp) && Number.isFinite(ap) && bp > 0 && ap >= bp;
  const mid = isTwoSided ? (bp + ap) / 2 : NaN;
  return ap - bp <= MAX_QUOTE_SPREAD * mid ? mid : NaN;
}

/**
 * @description What a later read says about a symbol's price.
 * @param {Object} firstTrade The first read's latestTrade.
 * @param {*} again The symbol's row of the later read.
 * @returns {{kind: string, price?: number, timestamp?: string}} kind: 'new' (a later trade), 'quote' (the same trade, but a
 *   usable live quote: its mid, with the trade's own time, so the gate still sees how old the trade is), 'same' (the same
 *   trade and no usable quote) or 'none' (nothing usable)
 */
function readAgain(firstTrade, again) {
  const trade = again && again.latestTrade;
  if(!trade || !Number.isFinite(trade.p) || !(trade.p > 0) || !(Date.parse(trade.t) >= Date.parse(firstTrade.t))) {
    return {kind: 'none'};
  }
  if(trade.t !== firstTrade.t) {
    return {kind: 'new', price: trade.p, timestamp: trade.t};
  }
  const mid = quoteMid(again.latestQuote);
  return Number.isFinite(mid) ? {kind: 'quote', price: mid, timestamp: trade.t} : {kind: 'same'};
}

/**
 * @description Second prices for symbols. The same trade seen twice confirms nothing: the live quote decides then, or, with
 *   no usable quote, one extra read after a short wait. Everything stays within deadlines.secondLookTotalMs.
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @param {string[]} symbols Symbols.
 * @returns {Promise<Map<string, {price: number, timestamp: string}|null>>} symbol -> second price, or null: none to be had
 */
async function secondPrices(run, snapshot, symbols) {
  const {journal, deadlines} = run;
  const until = Date.now() + deadlines.secondLookTotalMs;
  const firstTrade = s => snapshot.snapshots[s].latestTrade;
  const read = await readQuotesAgain(run, symbols, 2, until);
  const found = new Map(symbols.map(s => [s, readAgain(firstTrade(s), read.quotes[s])]));
  const unread = symbols.filter(s => found.get(s).kind === 'none');
  if(unread.length) {
    journal.write('second_quote_failed', {symbols: unread, error: read.error || 'no usable price'});
  }
  const note = (symbol, path, price) => journal.write('second_look_same_trade', {symbol, path, price});
  for(const s of symbols.filter(x => found.get(x).kind === 'quote')) {
    note(s, 'quote', found.get(s).price);
  }
  const same = symbols.filter(s => found.get(s).kind === 'same');
  if(same.length && until - Date.now() <= deadlines.secondLookWaitMs) {
    same.forEach(s => note(s, 'no_time_left'));
  } else if(same.length) {
    await new Promise((resolve) => {
      setTimeout(resolve, deadlines.secondLookWaitMs);
    });
    const extra = await readQuotesAgain(run, same, 1, until);
    const paths = {new: 'reread_new_trade', quote: 'reread_quote', same: 'still_same_trade', none: 'reread_failed'};
    for(const s of same) {
      const again = readAgain(firstTrade(s), extra.quotes[s]);
      found.set(s, again);
      note(s, paths[again.kind], again.price);
    }
  }
  return new Map(symbols.map((s) => {
    const {price, timestamp} = found.get(s);
    return [s, price === undefined ? null : {price, timestamp}];
  }));
}

/**
 * @description A second look at the price before a stop or target is sold, so that one bad print cannot do it. The sell is
 *   refused only when the second price is back on the safe side of the trigger AND more than maxSellDeviationPct away from
 *   the first; a price that only hovers around its trigger still sells. A stop is then priced, and gated, on the second price; a target on the lower of the two, so it does not rest
 *   above the market. When there is no second price to be had, the sell goes out on the first.
 * @param {Object} run Run state.
 * @param {Object[]} intents Intents.
 * @param {Object} snapshot Snapshot.
 * @param {Object} plan Plan the intents came from (for the triggers).
 * @returns {Promise<{intents: Object[], snapshot: Object}>} what to gate, with the prices the orders were set from in place
 */
async function secondLook(run, intents, snapshot, plan) {
  const {limits, simulateOpen} = run;
  const isWatched = i => i.side === 'sell' && PRICE_KINDS.has(i.kind);
  const symbols = [...new Set(intents.filter(isWatched).map(i => i.symbol))];
  if(!symbols.length) {
    return {intents, snapshot};
  }
  const seconds = await secondPrices(run, snapshot, symbols);
  const exitPlans = new Map(plan.entries.map(e => [e.id, e.exitPlan]));
  const quotes = {...snapshot.quotes};
  const out = [];
  for(const i of intents) {
    const second = isWatched(i) ? seconds.get(i.symbol) : null;
    if(second) {
      const first = snapshot.quotes[i.symbol];
      const isStop = i.kind === 'stop';
      const {stopPrice, targetPrice} = exitPlans.get(i.plan_entry_id);
      const isPast = isStop ? second.price <= stopPrice : second.price >= targetPrice;
      // Float noise must not turn a move of exactly the band into a refusal.
      const isNear = Math.abs(second.price - first.price) <= (first.price * limits.maxSellDeviationPct) + 1e-9;
      if(isPast || isNear) {
        const price = isStop ? second.price : Math.min(first.price, second.price);
        quotes[i.symbol] = {price, timestamp: simulateOpen ? first.timestamp : second.timestamp};
        out.push({...i, limit_price: ceilCents(price * (1 - limits.maxSellDeviationPct))});
      } else {
        const back = isStop ? `above its stop (${stopPrice})` : `below its target (${targetPrice})`;
        refuse(run, i, [`price is back ${back}: ${first.price}, then ${second.price}`], `second_look:${i.symbol}`);
      }
    } else {
      out.push(i);
    }
  }
  return {intents: out, snapshot: {...snapshot, quotes}};
}

/**
 * @description Closes the plan's buys of symbols whose own resting buy was cancelled for a sell: the position is being sold, so
 *   they must not be sent again. They become holds, which keep the stop and target until the shares are gone.
 * @param {Object} run Run state.
 * @param {Object[]} cancelled From resolveConflicts.
 * @returns {void}
 */
function closeOwnBuys({journal, stateDir, session}, cancelled) {
  const symbols = new Set(cancelled.filter(c => c.agent === session.agent.id).map(c => c.symbol));
  const {plan} = readPlan(stateDir);
  const isBuy = e => e.status === 'active' && (e.action === 'buy' || e.action === 'add') && symbols.has(e.symbol);
  const updates = (plan ? plan.entries : []).filter(isBuy).map(e => ({...e, action: 'hold', entry: null, targetUsd: null}));
  if(!updates.length) {
    return;
  }
  try {
    updateEntries(plan, updates, stateDir);
    updates.forEach(e => journal.write('plan_entry_marked', {id: e.id, symbol: e.symbol, change: 'converted_to_hold'}));
  } catch(err) {
    journal.write('plan_mark_failed', {ids: updates.map(e => e.id), error: redactClip(err.message, 200)});
  }
}

/**
 * @description Submits gate-approved orders. Those without a conflict go first; then, one at a time, sells that an open buy
 *   of either agent stands in the way of, once that buy is cancelled. A sell whose conflict cannot be cleared is withheld
 *   (alerted) until the next run; one whose symbol has had its cancels for today goes out beside the buy (alerted); a buy is
 *   skipped while the other agent sells its symbol. Nothing is cancelled for a sell that comes too late in the session.
 * @param {Object} run Run state.
 * @param {Object[]} approved Gate-approved orders.
 * @param {Object} snapshot Snapshot they were approved with (allOpenOrders: everyone's).
 * @param {number} startedAt When this stage began.
 * @returns {Promise<void>}
 */
async function submitWithoutConflicts(run, approved, snapshot, startedAt) {
  const {journal, summary, isDry, session, killSwitchPath, notify, stateDir, limits} = run;
  const {allOpenOrders} = snapshot;
  const closing = {snapshot, limits};
  const onNotSent = a => run.unsent.add(a.symbol);
  const isInTime = a => a.side !== 'sell'
    || stopNearClose(a, {closing, nowMs: Date.now(), journal, notify: isDry ? null : notify, onNotSent}) === null;
  const {agent, view} = session;
  const onSent = a => a.side === 'sell' && run.soldQty.set(a.symbol, a.qty);
  const until = Date.now() + CONFLICT_BUDGET_MS;
  const submit = async (list, onRejected = () => {}) => {
    const {errors} = summary;
    const hooks = {notify, onSent, onRejected, onNotSent, closing};
    const shared = {broker: view, journal, cycleStartedAt: startedAt, errors, killSwitchPath, ...hooks};
    const submitted = await submitApproved({...shared, approved: list});
    summary.submitted += submitted.length;
    const accepted = new Set(submitted.map(o => o.client_order_id));
    list.filter(a => a.side === 'sell' && accepted.has(a.clientOrderId))
      .forEach(a => clearRejections(stateDir, a.symbol, {now: new Date(), journal}));
  };
  const resolve = async (intents) => {
    const res = await resolveConflicts({intents, allOpenOrders, broker: view, agent, journal, stateDir, isDry, until});
    closeOwnBuys(run, res.cancelled);
    res.skipped.forEach(a => run.unsent.add(a.symbol));
    for(const {intent, reason} of res.withheld) {
      run.unsent.add(intent.symbol);
      notifyOnce(
        run,
        `exit-alerts-${run.today}.json`,
        `conflict:${intent.symbol}`,
        `Trader: ${intent.symbol} ${intent.kind} not sent: an open buy of it is in the way (${redactClip(reason, 120)}). `
          + 'The next run tries again.',
        'Trader alert',
        {thread: 'ops', priority: 'high'},
        true,
      );
    }
    for(const intent of res.capped) {
      notifyOnce(
        run,
        `exit-alerts-${run.today}.json`,
        `conflict_cap:${intent.symbol}`,
        `Trader: ${intent.symbol} ${intent.kind} sent beside an open buy of it: Alpaca refused its sells after the buys in the `
          + 'way were cancelled, so no more are cancelled today.',
        'Trader alert',
        {thread: 'ops', priority: 'high'},
        true,
      );
    }
    return res.send;
  };
  if(isDry) {
    for(const a of await resolve(approved.filter(isInTime))) {
      onSent(a);
      journal.write('dry_run_not_submitted', {symbol: a.symbol, side: a.side, qty: a.qty, limitPrice: a.limitPrice, kind: a.kind});
    }
    return;
  }
  const isBlocked = a => blockingBuys(a, allOpenOrders).length > 0;
  await submit(await resolve(approved.filter(a => !isBlocked(a) && isInTime(a))));
  for(const a of approved.filter(isBlocked)) {
    if(activeKillSwitch(killSwitchPath)) {
      // eslint-disable-next-line no-await-in-loop
      await submit([a]); // journals the halt, sends nothing
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    const ready = await resolve([a].filter(isInTime));
    // eslint-disable-next-line no-await-in-loop
    await submit(ready, x => recordRejection(stateDir, x.symbol, {now: new Date(), journal}));
  }
}

/**
 * @description Cancels swing's own open buys of symbols whose exit is due but was refused because all of it was bought today:
 *   it must not keep buying a stock at its stop. Their plan entries are closed.
 * @param {Object} run Run state.
 * @param {Object[]} rejected From the gate.
 * @param {Object[]} allOpenOrders Everyone's open orders.
 * @returns {Promise<void>}
 */
async function cancelBuysOfRefusedExits(run, rejected, allOpenOrders) {
  const {journal, isDry, session, stateDir, killSwitchPath} = run;
  const isSameDay = r => r.reasons.length > 0 && r.reasons.every(x => x === SAME_DAY_REASON);
  const intents = rejected.filter(isSameDay).map(r => r.intent);
  if(!intents.length || activeKillSwitch(killSwitchPath)) {
    return;
  }
  const until = Date.now() + CONFLICT_BUDGET_MS;
  const {agent, view} = session;
  const res = await cancelOwnBuys({intents, allOpenOrders, broker: view, agent, journal, stateDir, isDry, until});
  closeOwnBuys(run, res.cancelled);
  for(const {symbol, reason} of res.failed) {
    notifyOnce(
      run,
      `exit-alerts-${run.today}.json`,
      `own_buy:${symbol}`,
      `Trader: ${symbol}'s exit is due but its own open buy was not cancelled (${redactClip(reason, 120)}). `
        + 'The next run tries again.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
}

/**
 * @description Gates the intents (stops and targets after a second look) and submits what was approved (or, dry, journals
 *   it).
 * @param {Object} run Run state.
 * @param {Object[]} wanted Intents.
 * @param {Object} taken Fresh snapshot.
 * @param {{startedAt: number, cycleId: string, plan: Object}} opts When this stage began (the submit deadline counts from
 *   here), the id its client order ids carry (different per stage, so they never repeat), and the plan of the intents.
 * @returns {Promise<Object>} gate result
 */
async function gateAndSubmit(run, wanted, taken, {startedAt, cycleId, plan}) {
  const {journal, summary, limits, session: {agent}} = run;
  const {intents, snapshot} = await secondLook(run, wanted, taken, plan);
  const result = evaluate({intents}, snapshot, limits, {now: new Date(), cycleId, agent});
  for(const r of result.rejected) {
    refuse(run, r.intent, r.reasons);
  }
  for(const a of result.approved) {
    journal.write('gate_approved', {order: a});
    const {tradable, fractionable} = (snapshot.assets || {})[a.symbol] || {};
    if(a.side === 'sell' && (tradable !== true || (!Number.isInteger(a.qty) && typeof fractionable !== 'boolean'))) {
      journal.write('sell_without_asset_data', {symbol: a.symbol, kind: a.kind, qty: a.qty});
    }
  }
  summary.approved += result.approved.length;
  run.gatedBuys += intents.filter(i => i.side === 'buy').length;
  // Counted as sent even if the submit fails: it may have reached Alpaca all the same.
  result.approved.forEach(a => run.ordered.add(a.symbol));
  if(result.approved.length) {
    await submitWithoutConflicts(run, result.approved, snapshot, startedAt);
  }
  await cancelBuysOfRefusedExits(run, result.rejected, snapshot.allOpenOrders);
  return result;
}

/**
 * @description This agent's resting sells whose submit got no usable answer earlier today (journal order_error, maybeSent).
 * @param {Object} run Run state.
 * @param {Object} snapshot Snapshot.
 * @returns {Map<string, string>} symbol -> kind of the sell
 */
function foundAfterAll({today, logDir}, {openOrders}) {
  const open = new Set(openOrders.filter(o => o.side === 'sell').map(o => o.client_order_id));
  return new Map(readJournal(today, logDir)
    .filter(r => r.event === 'order_error' && r.maybeSent === true && r.side === 'sell' && open.has(r.clientOrderId))
    .map(r => [r.symbol, r.kind]));
}

/**
 * @description Alerts (once a day each) for held symbols without a stop and for exits blocked by a resting order.
 * @param {Object} run Run state.
 * @param {Object} plan Plan.
 * @param {Object} snapshot Snapshot.
 * @param {Object[]} events Plan events.
 * @returns {void}
 */
function alertAboutExits(run, plan, snapshot, events) {
  alertUnprotected(run, plan, snapshot.positions.map(p => p.symbol), run.today);
  const suppressed = events.filter(x => x.type === 'stop_suppressed_open_order');
  const found = suppressed.length ? foundAfterAll(run, snapshot) : new Map();
  for(const {symbol} of suppressed.filter(x => found.has(x.symbol))) {
    // The other half of "its answer was lost; checking next run": not a sell that could not be sent.
    notifyOnce(
      run,
      `alerts-${run.today}.json`,
      `found:${symbol}`,
      `Trader: the ${found.get(symbol)} sell of ${symbol} whose answer was lost did reach Alpaca. It is resting, not filled yet, so it is `
        + 'not sent again. It can be cancelled in the dashboard.',
      'Trader alert',
      {thread: 'ops'},
    );
  }
  for(const e of suppressed.filter(x => !found.has(x.symbol))) {
    notifyOnce(
      run,
      `alerts-${run.today}.json`,
      `suppressed:${e.symbol}`,
      `Trader: ${e.symbol} ${e.detail.kind} not sent: an open sell of it is resting. `
      + 'It can be cancelled in the dashboard.',
      'Trader alert',
      {thread: 'ops', priority: 'high'},
      true,
    );
  }
}

/**
 * @description Ends a run: journals monitor_end.
 * @param {Object} run Run state.
 * @param {Object} result Gate result.
 * @returns {Object} summary
 */
function endRun({journal, summary, buyHalts}, result) {
  const buyHaltReasons = [...new Set([...buyHalts, ...result.buyHaltReasons])];
  const out = {...summary, haltReasons: result.haltReasons, buyHaltReasons};
  journal.write('monitor_end', out);
  return out;
}

/**
 * @description Gates and submits buys, once the sells are out: first reads what only buys need.
 * @param {Object} run Run state.
 * @param {Object[]} intents Intents; those that are not buys are left out.
 * @param {Object} snapshot Snapshot.
 * @param {Object} opts See gateAndSubmit, and sentBefore: how many symbols were sent before the snapshot was taken.
 * @returns {Promise<Object>} gate result
 */
async function gateBuys(run, intents, snapshot, opts) {
  const {session, limits, journal} = run;
  const buys = intents.filter(i => i.side === 'buy');
  const [avgDollarVolume20d] = await Promise.all([
    dollarVolumes(session, snapshot, buys.map(i => i.symbol), limits, journal),
    recordOrderFills(run),
  ]);
  // The sells just sent count toward the day's orders, as they do when the gate sees them in one batch with the buys (or do not,
  // for an agent of which only buys count).
  const sent = session.agent.capCountsBuysOnly ? 0 : run.ordered.size - run.unsent.size - opts.sentBefore;
  const after = {...snapshot, avgDollarVolume20d, ordersSubmittedToday: snapshot.ordersSubmittedToday + sent};
  return gateAndSubmit(run, allowedIntents(run, buys, after), after, opts);
}

/**
 * @description First stage, under the account lock: books up to date, snapshot, plan. Sells are gated and submitted here,
 *   before Claude is ever asked. With nothing to ask, buys are too and the run is over, all in this one lock hold.
 * @param {Object} run Run state.
 * @param {Object} data Trigger data (gatherTriggerData).
 * @returns {Promise<{done: Object}|Object>} {done: summary} when the run ends here, else {request, unsent}: the check-in
 *   to make, and the symbols whose sells were not approved
 */
async function runFirstStage(run, data) {
  const {stateDir, journal, isDry, anthropicKey, summary} = run;
  const startedAt = Date.now();
  // The wait for the lock can be long enough for the owner to have pulled the switch.
  const killed = haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return {done: killed};
  }
  let configError = null;
  const configRead = checkAccountConfig(run).then(() => {
    if(isDry) {
      journal.write('reconcile_skipped', {reason: 'dry run writes no ledger state'});
    }
  }).catch((err) => {
    configError = err;
    throw err;
  });
  configRead.catch(() => {});
  let unattributed;
  try {
    unattributed = await openSession(run, configRead);
  } catch(err) {
    if(err !== configError) {
      throw err;
    }
    return {done: abortRun(run, 'account configuration check failed', 'account config check failed', err)};
  }
  if(unattributed) {
    return {done: unattributed};
  }
  await reconcile(run);
  const read = readPlan(stateDir);
  let snapshot;
  try {
    snapshot = await takeSnapshot(run, planSymbols(read.plan));
  } catch(err) {
    return {done: abortRun(run, 'snapshot failed', 'snapshot failed', err)};
  }
  journal.write('account_snapshot', {
    accountOk: snapshot.accountGuard.ok,
    accountReasons: snapshot.accountGuard.reasons,
    accountWarnings: snapshot.accountGuard.warnings,
    marketOpen: snapshot.clock.is_open,
    simulatedClock: !!snapshot.clock.simulated,
    equity: snapshot.account.equity,
    lastEquity: snapshot.account.last_equity,
    cash: snapshot.account.cash,
    settledCashUsd: snapshot.settledCashUsd,
    positions: snapshot.positions.map(p => ({symbol: p.symbol, qty: p.qty, marketValue: p.market_value})),
    openOrders: snapshot.openOrders.length,
    ordersSubmittedToday: snapshot.ordersSubmittedToday,
    buySymbolsThisWeek: snapshot.buySymbolsThisWeek,
    dayPnlUsd: snapshot.dayPnlUsd,
    dailyHaltActive: snapshot.dailyHaltActive,
    cooldownsKnown: snapshot.lossCooldownUntil !== null,
    sleeve: snapshot.sleeve,
  });
  run.today = snapshot.todayEtDate;
  updateDrawdown(run, snapshot);
  const noPlan = await endWithoutPlan(run, read);
  if(noPlan) {
    return {done: noPlan};
  }
  if(!anthropicKey && !isDry) {
    journal.write('anthropic_key_missing', {reason: 'Anthropic key not found in Keychain (service anthropic-api-key)'});
    const message = 'Trader: no Anthropic key — check-ins disabled, plan exits still running';
    notifyOnce(run, `alerts-${run.today}.json`, 'no_anthropic_key', message, 'Trader', {thread: 'ops'});
  }
  const plan = markEntries(read.plan, snapshot, run);
  const {intents, events} = planIntents(plan, snapshot, run.limits, {today: run.today, agent: run.session.agent});
  journalPlanEvents(run, events);
  alertAboutExits(run, plan, snapshot, events);
  const opts = {startedAt, cycleId: summary.runId, plan, sentBefore: 0};
  const sells = intents.filter(i => i.side === 'sell');
  await gateAndSubmit(run, allowedIntents(run, sells, snapshot), snapshot, opts);
  let request = null;
  try {
    request = planCheckIn(run, {plan, snapshot, intents, events, data});
  } catch(err) {
    checkInFailed(run, err);
  }
  if(!request) {
    return {done: endRun(run, await gateBuys(run, intents, snapshot, opts))};
  }
  const unsent = sells.map(i => i.symbol).filter(s => !run.ordered.has(s));
  return {request: {...request, planOnDisk: planText(stateDir)}, unsent};
}

/**
 * @description Last stage, only after a check-in was attempted, under the account lock: everything is read again, the
 *   answer (if any) is merged, and the remaining intents go through the gate.
 * @param {Object} run Run state.
 * @param {Object|null} pending Check-in to apply.
 * @param {Object} lockInfo {waitedMs}.
 * @returns {Promise<Object>} summary
 */
async function runLastStage(run, pending, {waitedMs}) {
  const {journal, deps, stateDir, summary} = run;
  const startedAt = Date.now();
  const killed = haltIfKilled(run, 'kill switch appeared before the gate');
  if(killed) {
    return killed;
  }
  let loaded;
  try {
    loaded = loadLimitsAndSources(deps);
  } catch(err) {
    const out = abortRun(run, 'risk limits or sources failed to load', 'limits or sources unreadable', err);
    journal.write('monitor_end', out);
    return out;
  }
  const {limits, limitsSha256, sourcesSha256} = loaded;
  Object.assign(run, loaded, {buyHalts: []});
  journal.write('account_lock_reacquired', {waitedMs, limitsSha256, sourcesSha256});
  const configRead = checkAccountConfig(run).catch((err) => {
    // The last known answer stands: an account found unsafe stays unsafe (sells too); otherwise only buys pay for this.
    run.buyHalts.push('account configuration could not be re-read');
    journal.write('context_error', {source: 'account_config', error: redactClip(err.message, 200)});
  });
  const unattributed = await openSession(run, configRead);
  if(unattributed) {
    return unattributed;
  }
  await reconcile(run);
  const read = readPlan(stateDir);
  let snapshot;
  try {
    snapshot = await takeSnapshot(run, [...planSymbols(read.plan), ...pending ? pending.symbols : []]);
  } catch(err) {
    return abortRun(run, 'pre-gate snapshot failed; nothing more submitted', 'pre-gate snapshot failed', err);
  }
  run.today = snapshot.todayEtDate;
  updateDrawdown(run, snapshot);
  const noPlan = await endWithoutPlan(run, read);
  if(noPlan) {
    return noPlan;
  }

  const before = markEntries(read.plan, snapshot, run);
  let plan = before;
  let planned;
  if(pending) {
    try {
      plan = commitCheckIn(run, pending, before, snapshot);
      planned = planIntents(plan, snapshot, limits, {today: run.today, agent: run.session.agent});
    } catch(err) {
      checkInFailed(run, err);
      plan = before;
    }
  }
  if(!planned) {
    planned = planIntents(plan, snapshot, limits, {today: run.today, agent: run.session.agent});
  }
  const {intents} = planned;
  // A stop this run already sent rests on its own order: not a stop that was held back.
  const events = planned.events.filter(e => !(e.type === 'stop_suppressed_open_order' && run.ordered.has(e.symbol)));
  journalPlanEvents(run, events);
  if(plan !== before) {
    journal.write('plan_recomputed', {intents: intents.length, events: events.length});
  }
  alertAboutExits(run, plan, snapshot, events);
  const opts = {startedAt, cycleId: `${summary.runId}s2`, plan, sentBefore: run.ordered.size - run.unsent.size};
  await gateAndSubmit(run, allowedIntents(run, intents.filter(i => i.side === 'sell'), snapshot), snapshot, opts);
  return endRun(run, await gateBuys(run, intents, snapshot, opts));
}

/**
 * @description The first stage, see runFirstStage.
 * @param {Object} run Run state.
 * @param {Object} data Trigger data.
 * @returns {Promise<Object>} see runFirstStage
 */
const firstStage = (run, data) => withOrderFills(run, () => runFirstStage(run, data));

/**
 * @description The last stage, see runLastStage.
 * @param {Object} run Run state.
 * @param {Object|null} pending Check-in to apply.
 * @param {Object} lockInfo {waitedMs}.
 * @returns {Promise<Object>} summary
 */
const lastStage = (run, pending, lockInfo) => withOrderFills(run, () => runLastStage(run, pending, lockInfo));

module.exports = {firstStage, lastStage, abortRun, haltIfKilled, GATE_LOCK_WAIT_MS};
