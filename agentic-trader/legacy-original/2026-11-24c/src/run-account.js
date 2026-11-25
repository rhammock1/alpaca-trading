/*
 * What a run of either agent does with the account before it trades, under the account lock: its configuration, the session
 * (fills attributed, account checked), the reconcile, the snapshot and the high-water mark. Shared by the monitor's stages
 * (swing) and the day runner; everything about the agent comes from the run: {agent, job, stateDir, logDir, killSwitchPath,
 * limits, ...}.
 *
 * What fails along the way (reconcile, high-water mark) halts buys through run.buyHalts, never sells.
 */

const {redactClip} = require('./journal');
const {alertDaily} = require('./notify');
const {enforceAccountConfig} = require('./account-guard');
const {buildSnapshot, readDrawdownState, sleeveEquity} = require('./cycle');
const {openAccountSession} = require('./account-session');
const {updateHighWaterMark} = require('./ledger');
const {activeKillSwitch} = require('./agents');
const {etDate} = require('./time');

const RECONCILE_FAILED = 'fill reconcile failed';

/**
 * @description Journals an abort, alerts once per ET day (keyed by the reason) and returns the halted summary.
 * @param {Object} run Run state (job: what the alert calls it).
 * @param {string} reason Human reason (also the alert text).
 * @param {string} halted Summary `halted` value.
 * @param {*} [err] Error, if any.
 * @returns {Object} summary
 */
function abortRun(run, reason, halted, err) {
  const error = err === undefined ? undefined : redactClip(err && err.message ? err.message : err, 300);
  run.journal.write('abort', {reason, ...error === undefined ? {} : {error}});
  alertDaily(run, `abort:${halted}`, `Trader: ${run.job} stopped: ${reason}${error ? ` (${redactClip(error, 100)})` : ''}`);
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
  const where = {broker, agent: run.agent, stateDir, otherStateDir, logDir};
  const opts = {journal, alertCtx: run, persist: !isDry, deadlines, ready: configRead};
  run.session = await openAccountSession({...where, ...opts});
  if(!run.session.failed) {
    return null;
  }
  journal.write('abort', {reason: 'attribution sync failed', error: redactClip(run.session.syncError.message, 300)});
  return {...summary, halted: 'attribution sync failed'};
}

/**
 * @description Checks the account configuration and opens the session, whose orders are read meanwhile.
 * @param {Object} run Run state (accountGuard and session are set).
 * @returns {Promise<Object|null>} a summary when the run ends here
 */
async function openCheckedSession(run) {
  const {isDry, journal} = run;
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
  try {
    return await openSession(run, configRead);
  } catch(err) {
    if(err !== configError) {
      throw err;
    }
    return abortRun(run, 'account configuration check failed', 'account config check failed', err);
  }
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
 * @description Journals the snapshot a run trades on.
 * @param {Object} journal Journal.
 * @param {Object} snapshot Snapshot.
 * @returns {void}
 */
function journalSnapshot(journal, snapshot) {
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
}

module.exports = {
  abortRun,
  haltIfKilled,
  checkAccountConfig,
  openCheckedSession,
  openSession,
  takeSnapshot,
  journalSnapshot,
  recordOrderFills,
  withOrderFills,
  reconcile,
  updateDrawdown,
};
