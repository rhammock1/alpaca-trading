/*
 * Monitor (trading days, every 30 minutes): executes the saved plan in code, through the risk gate, and asks
 * Claude for a narrow check-in only when a trigger fires and the check-in caps and spend cap allow it.
 * This is the only path that submits (paper) orders. It replaces the legacy single `cycle`.
 *
 * Flow: limits + sources (hashes journaled) -> kill switch (before any network) -> config / credentials -> alerts left
 * by an earlier run -> EDGAR and news for the triggers (bounded), then
 *   1. ACCOUNT LOCK (firstStage): kill switch -> account guard (read-only in dry-run, tighten otherwise) -> account session
 *      (fills attributed to agents) -> ledger reconcile -> plan file -> snapshot (begins with the account check: both agents'
 *      books against Alpaca) -> high-water mark -> mark expired / filled entries -> planIntents.
 *      SELLS go through the gate and are submitted now, before Claude is ever asked; stops and targets first get a second
 *      look at the price. Then the triggers are judged (not for positions that are being sold completely). With nothing to
 *      ask Claude, buys go too, and the run is over without releasing the lock in between.
 *   2. Only for a check-in: lock released, one combined Claude call, holding this agent's review.lock, under one overall
 *      deadline (deadline.js).
 *   3. ACCOUNT LOCK again (lastStage): kill switch -> limits + sources reloaded -> account guard -> reconcile -> plan file
 *      -> FRESH snapshot -> high-water mark -> mark entries -> merge the check-in -> planIntents -> gate -> submit what is
 *      left: buys, and exits the check-in or the new prices produce. A symbol already ordered in stage 1 is not ordered again.
 * A run of either agent between 1 and 3 (its fills, orders, plan marks, halts) is seen: stage 3 starts over from the files
 * and the broker. plan.json is only ever written under the account lock.
 *
 * A check-in result is applied to the plan as it is by then (commitCheckIn): never over a newer plan, never to an entry
 * that was removed, and a buy or add only if the entry and the position are what Claude was shown.
 *
 * Plan entry updates (before intents are computed, so a just-filled entry cannot buy in the same run):
 *   - filled: an active buy/add whose held position's market value is >= 95% of
 *     min(targetUsd, maxPositionUsdFor(confidence)). A filled entry's exitPlan keeps protecting the position
 *     (the executor evaluates stops/targets/review dates for active AND filled entries).
 *   - buy window closed (validUntil < today): an active 'hold' (same exitPlan) when the symbol is held, so a partly
 *     filled position keeps its stop; 'expired' when it is not held.
 *
 * A failure anywhere in the check-in is journaled (checkin_error) and the run continues with the plan as it is. Modules:
 * monitor-stages.js (the two stages), check-in.js (triggers, the call, applying its answer).
 *
 * No Anthropic key: paper mode stays paper (code-only entries and exits still submit); check-ins are skipped
 * (checkin_skipped_no_key) with a once-per-day phone alert. The stub engine is used only in dry runs.
 *
 * Dry run: never calls submitOrder and writes no state that changes trading behaviour (plan, check-in caps,
 * high-water mark, daily halt, ledger, alert and EDGAR-seen files). Journal only; once-per-day phone alerts are
 * journaled as alert_dry_run instead of sent.
 */

const {Journal, redact, redactClip} = require('./journal');
const {accountPhase} = require('./account-phase');
const {accountLockPathFor} = require('./account-lock');
const {createAlertQueue} = require('./alert-queue');
const {sendNotification, alertDaily, notifyOnce, titleFor} = require('./notify');
const {PaperBroker} = require('./broker');
const {FixtureBroker} = require('./fixture-broker');
const {loadAlpacaPaperCredentials, loadAnthropicKeyFromKeychain, loadDataSourceConfig} = require('./credentials');
const {loadAgentConfig} = require('./cycle');
const {etDate} = require('./time');
const {deadlinesFor} = require('./deadline');
const {fallbackNotify, loadLimitsAndSources} = require('./review');
const {firstStage, lastStage, abortRun, haltIfKilled, GATE_LOCK_WAIT_MS} = require('./monitor-stages');
const {gatherTriggerData, askClaude, proposedExits, checkInFailed, isoWeek, newId} = require('./check-in');
const {getAgent} = require('./agents');
const {STATE_DIR, LOG_DIR} = require('./paths');

// A lock older than this is not about to be released: the watchdog ends its holder after about 190 s.
const STUCK_LOCK_MS = 5 * 60 * 1000;
// Summary of a run that never got the account lock.
const SKIPPED = Object.freeze({runId: null, submitted: 0, approved: 0, rejected: 0, checkIns: 0, halted: 'locked'});
const CONFIG_DEFAULTS = Object.freeze({
  llm: {model: 'claude-opus-5-5', monthlySpendCapUsd: 50},
  web: {},
  checkIns: {maxPerDay: 2, maxPerWeek: 6},
  triggers: {dropFromEntryPct: 8, dropOnDayPct: 5},
  notify: {},
});

/**
 * @description Agent config with defaults for the keys the monitor reads.
 * @param {Object} raw config.json contents.
 * @returns {Object} config
 */
function withDefaults(raw) {
  const out = {...raw};
  for(const [k, v] of Object.entries(CONFIG_DEFAULTS)) {
    out[k] = {...v, ...(raw && raw[k]) || {}};
  }
  out.barsLookbackDays = Number.isFinite(out.barsLookbackDays) ? out.barsLookbackDays : 380;
  return out;
}

/**
 * @description What a run needs before it touches the account: kill switch, config, notify, keys and the broker client.
 *   No lock and no network. Fills in `run`.
 * @param {Object} run Run state (mutated).
 * @returns {Object|null} a summary when the run ends here
 */
function prepareRun(run) {
  const {offline, deps, journal, summary} = run;
  run.killSwitchPath = deps.killSwitchPath || getAgent('swing').killSwitchPaths;
  const killed = haltIfKilled(run, 'kill switch file present');
  if(killed) {
    return killed;
  }
  run.config = withDefaults('config' in deps ? deps.config : loadAgentConfig());
  run.isDry = summary.mode === 'dry-run';
  const paths = () => ({paths: run.config.notify.paths});
  const phone = (msg, o = {}) => sendNotification(msg, {...o, title: titleFor('swing', o.title), ...paths()});
  const rawNotify = deps.notify || phone;
  const {stateDir, isDry} = run;
  run.alerts = createAlertQueue((msg, o) => rawNotify(redact(String(msg)), o), journal, {stateDir, isDry});
  run.notify = run.alerts.notify;
  
  // No Anthropic key: paper mode keeps running code-only plan entries and exits; only check-ins are disabled
  // (the stub engine is for dry runs only, so no fake plan data can reach the real plan).
  run.anthropicKey = 'anthropicKey' in deps ? deps.anthropicKey : loadAnthropicKeyFromKeychain();
  run.dataCfg = deps.dataSourceConfig || loadDataSourceConfig();

  run.fixtureFallback = false;
  run.broker = deps.broker;
  if(!run.broker) {
    const creds = offline ? null : loadAlpacaPaperCredentials();
    if(creds) {
      run.broker = new PaperBroker(creds);
    } else if(offline || run.isDry) {
      if(!offline) {
        journal.write('offline_fallback', {reason: 'Alpaca paper credentials not found; using fixture broker'});
      }
      run.broker = new FixtureBroker();
      run.fixtureFallback = true;
    } else {
      return abortRun(run, 'Alpaca paper credentials not found', 'no alpaca credentials');
    }
  }
  return null;
}

/**
 * @description Says that the account lock stayed held, so this run does nothing. Every time in the journal, once a day on the
 *   phone: loudly and durably when the lock is so old that nobody is about to free it, since no exit is sent until then.
 * @param {Object} run Run state.
 * @param {Error} err LOCK_TIMEOUT, with holder {pid, label, startedAt}.
 * @returns {void}
 */
function alertLocked(run, err) {
  const {stateDir, journal} = run;
  const {pid, startedAt} = err.holder;
  const ageMs = Date.now() - Date.parse(startedAt);
  if(!(ageMs > STUCK_LOCK_MS)) {
    alertDaily(
      run,
      'skip_locked:monitor',
      'Trader: monitor skipped: another run holds state/cycle.lock. If this repeats, check for a stuck process.',
    );
    return;
  }
  const lockPath = accountLockPathFor(stateDir);
  const who = `pid ${Number.isInteger(pid) ? pid : 'unknown'}`;
  journal.write('exits_blocked_by_lock', {lockPath, holder: err.holder, ageMs});
  notifyOnce(
    run,
    `alerts-${run.today || etDate()}.json`,
    'exits_blocked_by_lock',
    `Trader: exits are not being sent: ${lockPath} held by ${who} since ${new Date(startedAt).toISOString()}. `
      + 'Stop that process, or delete the file if it is not a trading run.',
    'Trader alert',
    {thread: 'ops', priority: 'high'},
    true,
  );
}

/**
 * @description Runs one stage under the account lock.
 * @param {Object} run Run state.
 * @param {string} label Lock label.
 * @param {Function} fn Stage, called with the lock info.
 * @returns {Promise<{out: *}|{lockTimeout: Error}>} the stage's result, or the timeout when the lock stayed held
 */
async function underLock(run, label, fn) {
  const {stateDir, journal, alerts, isDry, deps} = run;
  try {
    const opts = {waitMs: GATE_LOCK_WAIT_MS, ...deps.accountLock};
    return {out: await accountPhase({label, stateDir, journal, alerts, isDry, opts}, fn)};
  } catch(err) {
    if(err.code !== 'LOCK_TIMEOUT') {
      throw err;
    }
    journal.write('skip_locked', {reason: err.message, holder: err.holder});
    alertLocked(run, err);
    return {lockTimeout: err};
  }
}

/**
 * @description Alerts, apart from the skip itself, that exits could not be sent because the lock stayed held.
 * @param {Object} run Run state.
 * @param {string[]} symbols Symbols.
 * @returns {void}
 */
function alertExitsNotSent(run, symbols) {
  if(!symbols.length) {
    return;
  }
  const list = [...new Set(symbols)].sort();
  notifyOnce(
    run,
    `alerts-${run.today || etDate()}.json`,
    `exits_not_sent:${list.join(',')}`,
    `Trader: exits not sent for ${list.join(', ')}: another run held the account lock. The next run tries again.`,
    'Trader alert',
    {thread: 'ops', priority: 'high'},
    true,
  );
}

/**
 * @description Everything after monitor_start; unexpected throws are caught by monitorUnlocked.
 * @param {Object} run Run state (mutated: mode/isDry, engine, notify, ...).
 * @returns {Promise<Object>} summary
 */
async function monitorBody(run) {
  const {journal, summary} = run;
  const ended = prepareRun(run);
  if(ended) {
    return ended;
  }
  run.alerts.drain();
  const data = await gatherTriggerData(run);
  run.newsKnown = data.newsKnown;
  try {
    const first = await underLock(run, 'swing monitor', () => firstStage(run, data));
    if(first.lockTimeout) {
      return {...SKIPPED};
    }
    if(first.out.done) {
      return first.out.done;
    }
    const {request, unsent} = first.out;
    let pending = null;
    try {
      pending = await askClaude(run, request);
    } catch(err) {
      checkInFailed(run, err);
    }
    if(!pending) {
      run.reviewLock.release();
    }
    const last = await underLock(run, 'swing monitor (gate)', info => lastStage(run, pending, info));
    if(last.lockTimeout) {
      alertExitsNotSent(run, [...unsent, ...proposedExits(pending)]);
      const out = {...summary, halted: 'locked'};
      journal.write('monitor_end', out);
      return out;
    }
    return last.out;
  } finally {
    if(run.reviewLock && run.reviewLock.acquired) {
      run.reviewLock.release();
    }
  }
}

/**
 * @description Loads limits and runs the body. Catches unexpected errors. Takes the account lock only for its stages.
 * @param {Object} opts {dryRun, simulateOpen, offline}.
 * @param {Object} dirs {stateDir, logDir}.
 * @param {Object} deps See runMonitor.
 * @returns {Promise<Object>} summary
 */
async function monitorUnlocked({dryRun, simulateOpen, offline}, {stateDir, logDir}, deps) {
  const now = deps.now || (() => new Date());
  const runId = newId('mn', now());
  const journal = new Journal({cycleId: runId, dir: logDir});
  const summary = {runId, mode: dryRun ? 'dry-run' : 'paper', submitted: 0, approved: 0, rejected: 0, checkIns: 0, errors: []};
  let loaded;
  try {
    loaded = loadLimitsAndSources(deps);
  } catch(err) {
    journal.write('monitor_start', {mode: summary.mode, simulateOpen, offline});
    const ctx = {stateDir, journal, isDry: dryRun, notify: fallbackNotify(deps), now, summary};
    const out = abortRun(ctx, 'risk limits or sources failed to load', 'limits or sources unreadable', err);
    journal.write('monitor_end', out);
    return out;
  }
  const {limitsSha256, sourcesSha256} = loaded;
  journal.write('monitor_start', {mode: summary.mode, limitsSha256, sourcesSha256, simulateOpen, offline});
  const run = {
    dryRun,
    simulateOpen,
    offline,
    stateDir,
    logDir,
    deps,
    now,
    journal,
    summary,
    ...loaded,
    deadlines: deadlinesFor(deps.deadlines),
    buyHalts: [],
    ordered: new Set(),
    unsent: new Set(),
    soldQty: new Map(),
    newsKnown: new Set(),
    gatedBuys: 0,
    reviewLock: null,
    marked: new Set(),
    seenEvents: new Set(),
  };
  try {
    return await monitorBody(run);
  } catch(err) {
    const message = redactClip(err && err.message ? err.message : err, 150);
    journal.write('monitor_error', {error: message});
    journal.write('monitor_end', {...summary, error: message});
    try {
      const notify = run.notify || fallbackNotify(deps);
      notify(redact(`Monitor failed: ${message}`), {title: 'Trader', thread: 'ops'});
    } catch(e) {
      // notification is best effort
    }
    return {...summary, error: message, halted: 'error'};
  }
}

/**
 * @description Runs one monitor pass. The only path that submits (paper) orders. Waits for the account lock (up to 200 s)
 *   and holds it only while reading the account and while gating and submitting, never during a Claude call.
 * @param {Object} [opts] Options.
 * @param {boolean} [opts.dryRun] Everything except submission and trading-state writes.
 * @param {boolean} [opts.simulateOpen] Dry-run only: pretend the market is open with fresh quotes.
 * @param {boolean} [opts.offline] Dry-run only: fixture broker, no EDGAR.
 * @param {Object} [opts.dirs] {stateDir, logDir}; tests only.
 * @param {Object} [opts.deps] Injection for tests: broker, engine, edgar, fetchImpl, now, notify, anthropicKey,
 *   dataSourceConfig, limits ({limits, sha256}), sources ({domains, sha256}), config, killSwitchPath (one path or a list),
 *   otherStateDir (the other agent's state directory), accountLock ({waitMs, now, sleep, watchdogMs, exit}), deadlines (see deadline.js), mergeCheckIn.
 * @returns {Promise<{runId: string|null, submitted: number, approved: number, rejected: number, checkIns: number,
 *   halted?: string}>} summary
 */
async function runMonitor({dryRun = false, simulateOpen = false, offline = false, dirs = {}, deps = {}} = {}) {
  if((simulateOpen || offline) && !dryRun) {
    throw new Error('--simulate-open and --offline are only allowed with --dry-run');
  }
  const {stateDir = STATE_DIR, logDir = LOG_DIR} = dirs;
  return monitorUnlocked({dryRun, simulateOpen, offline}, {stateDir, logDir}, deps);
}

module.exports = {runMonitor, isoWeek};
