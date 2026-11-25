/*
 * One stage of a run (either agent's) under the account lock, and what the owner is told when the lock cannot be had.
 */

const {accountPhase} = require('./account-phase');
const {accountLockPathFor} = require('./account-lock');
const {alertDaily, notifyOnce} = require('./notify');
const {etDate} = require('./time');

// A lock older than this is not about to be released: the watchdog ends its holder after about 190 s.
const STUCK_LOCK_MS = 5 * 60 * 1000;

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
      `skip_locked:${run.job}`,
      `Trader: ${run.job} skipped: another run holds state/cycle.lock. If this repeats, check for a stuck process.`,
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
 * @param {number} waitMs Longest wait for the lock.
 * @param {Function} fn Stage, called with the lock info.
 * @returns {Promise<{out: *}|{lockTimeout: Error}>} the stage's result, or the timeout when the lock stayed held
 */
async function underLock(run, label, waitMs, fn) {
  const {stateDir, journal, alerts, isDry, deps} = run;
  try {
    const opts = {waitMs, ...deps.accountLock};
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

module.exports = {underLock};
