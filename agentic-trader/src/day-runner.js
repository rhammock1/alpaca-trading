/*
 * The day runner (every 5 minutes, 9:28 to 16:02 ET on trading days): one trading pass of the day agent (day-pass.js) in one
 * hold of the account lock, then the planning session that is due, if one is, is started in its own process (day-planning.js).
 * No Claude here.
 *
 * Only one runner runs at a time (day-run.lock): a second one ends at once. It waits up to 90 s for the account lock; under it
 * the watchdog ends a hung run after 180 s. The whole run has a limit, too: launchd does not start the next one before.
 *
 * Dry run: reads the account and prints what it would do. Writes nothing, sends nothing, cancels nothing, orders nothing. It
 * does not take the account lock either, so it may see a run of either agent half done; it says so.
 */

const path = require('path');
const {getAgent} = require('./agents');
const {Journal, redactClip} = require('./journal');
const {acquireLock} = require('./lock');
const {alertDaily} = require('./notify');
const {HIGH, couldNotStart, createDayRun, drainAlerts} = require('./day-run');
const {tellAtRisk} = require('./day-failures');
const {tellPastDeadline} = require('./day-overdue');
const {tradingPass} = require('./day-pass');
const {startPlanning} = require('./day-planning');
const {underLock} = require('./run-lock');
const {dayRunDue} = require('./schedule-window');
const {startWatchdog} = require('./watchdog');

const NO_LOCK_NOTE = 'dry run: account lock not taken';
const LOCK_FILE = 'day-run.lock';
const LOCK_WAIT_MS = 90e3;
// Waiting for the lock and a pass that the watchdog ends take 279 s; the rest is for alerts.
const RUN_LIMIT_MS = 8 * 60e3;

/**
 * @description Everything of a run once it has begun.
 * @param {Object} run Run state.
 * @returns {Promise<Object>} summary
 */
async function runOnce(run) {
  const {summary, isDry} = run;
  if(isDry) {
    const out = await tradingPass(run);
    return {...out, note: NO_LOCK_NOTE, planning: run.read ? await startPlanning(run, run.read.calendar) : null};
  }
  drainAlerts(run);
  const traded = await underLock(run, 'day runner', LOCK_WAIT_MS, () => tradingPass(run));
  const out = traded.lockTimeout ? {...summary, halted: 'locked'} : traded.out;
  // Whatever becomes of it, the trading is done.
  const planning = run.read ? await startPlanning(run, run.read.calendar) : null;
  return {...out, planning};
}

/**
 * @description A run, while no other one is. Never throws once it has begun.
 * @param {Object} opts {dryRun, offline, inWindow, dirs, deps}.
 * @returns {Promise<Object>} summary
 */
async function runLocked({dryRun, offline, inWindow, dirs, deps}) {
  const p = {job: 'run', idPrefix: 'dr', dryRun, offline, dirs, deps, isQuiet: inWindow};
  let created;
  try {
    created = createDayRun(p);
  } catch(err) {
    return couldNotStart(p, err);
  }
  const {run, ended} = created;
  const {journal, summary, job} = run;
  const onExpire = () => journal.write('day_run_expired', {job});
  const stop = dryRun ? () => {} : startWatchdog({ms: deps.runLimitMs || RUN_LIMIT_MS, onExpire, exit: deps.exit});
  let out = ended;
  try {
    if(out) {
      drainAlerts(run); // the kill switch stops trading, not what there is to tell
    } else {
      out = await runOnce(run);
    }
  } catch(err) {
    const error = redactClip(err && err.message ? err.message : err, 150);
    journal.write('day_run_error', {job, error});
    alertDaily(run, `day_run_error:${job}`, `Trader: the run failed: ${error}. The next one is in 5 minutes.`, HIGH);
    out = {...summary, halted: 'error', error};
  } finally {
    stop();
  }
  if(!dryRun) {
    tellAtRisk({...run, halted: out.halted});
    tellPastDeadline(run);
    run.losses.flush();
  }
  journal.write('day_run_end', {job, ...out});
  return out;
}

/**
 * @description Runs the day agent once.
 * @param {Object} [opts] Options.
 * @param {boolean} [opts.dryRun] Read and print; write, send, cancel and order nothing.
 * @param {boolean} [opts.offline] Dry-run only: fixture broker.
 * @param {boolean} [opts.inWindow] A scheduled run: do nothing outside the schedule (schedule-window.js dayRunDue), and do not
 *   print the journal.
 * @param {Object} [opts.dirs] {stateDir, logDir}; tests only.
 * @param {Object} [opts.deps] Injection for tests: broker, limits ({limits, sha256}), sources ({domains}), config, notify,
 *   killSwitchPath (one path or a list), otherStateDir (swing's state directory), accountLock ({waitMs, now, sleep, watchdogMs,
 *   exit}), deadlines (deadline.js), sleep (between attempts to replace an exit), spawn and planningArgs (the planning process),
 *   echo, runLimitMs, exit; and what runDaySession takes. isMuted: pass --no-notify on.
 * @returns {Promise<Object>} summary {runId, mode, submitted, approved, rejected, cancelled, halted?, haltReasons?,
 *   buyHaltReasons?, planning (the session started)}; dry: also intents, cancels, exitReasons and wouldSend; {skipped} when it
 *   did not run
 */
async function runDay({dryRun = false, offline = false, inWindow = false, dirs = {}, deps = {}} = {}) {
  if(offline && !dryRun) {
    throw new Error('--offline is only allowed with --dry-run');
  }
  const {stateDir = getAgent('day').stateDir} = dirs;
  if(inWindow) {
    const {due, reason} = dayRunDue(new Date(), stateDir);
    if(!due) {
      return {skipped: reason};
    }
  }
  const lock = dryRun ? {acquired: true, release: () => {}}
    : acquireLock(path.join(stateDir, LOCK_FILE), {label: 'day runner'});
  if(!lock.acquired) {
    const {logDir = getAgent('day').logDir} = dirs;
    const {pid, label, startedAt} = lock.holder || {};
    const {echo = !inWindow} = deps;
    const journal = new Journal({cycleId: 'day-run-busy', dir: logDir, echo});
    journal.write('day_run_skipped', {reason: 'busy', holder: {pid, label, startedAt}});
    return {skipped: 'busy'};
  }
  try {
    return await runLocked({dryRun, offline, inWindow, dirs, deps});
  } finally {
    lock.release();
  }
}

module.exports = {runDay};
