/*
 * One stretch of work under the account lock: waits for the lock, runs the watchdog for exactly as long as the lock is
 * held, and holds alerts back until it is released.
 */

const {withAccountLock, accountLockPathFor} = require('./account-lock');
const {startWatchdog, WATCHDOG_MS} = require('./watchdog');

// The notify CLI is probed and run, each bounded by this, so the alert ends well before the watchdog's hard exit.
const ALERT_TIMEOUT_MS = 4000;

/**
 * @description Runs fn under the account lock. Throws LOCK_TIMEOUT when the lock stays held.
 * @param {Object} p Parameters.
 * @param {string} p.label Who is taking the lock, e.g. 'swing monitor'.
 * @param {string} p.stateDir State directory (decides the lock path, see accountLockPathFor).
 * @param {Object} p.journal Journal.
 * @param {Object} p.alerts Alert queue (see alert-queue.js).
 * @param {boolean} [p.isDry] Journal the watchdog's alert instead of sending it.
 * @param {Object} [p.opts] For tests: {waitMs, now, sleep, watchdogMs, exit}.
 * @param {Function} fn Called with {staleRemoved, waitedMs}.
 * @returns {Promise<*>} fn's result
 */
async function accountPhase({label, stateDir, journal, alerts, isDry = false, opts = {}}, fn) {
  const {waitMs, now, sleep, watchdogMs = WATCHDOG_MS, exit} = opts;
  const onExpire = () => {
    const unsent = alerts.pending();
    const seconds = Math.round(watchdogMs / 1000);
    try {
      journal.write('watchdog_expired', {label, seconds, unsentAlerts: unsent.map(a => String(a.message))});
    } catch(err) {
      // the alert still goes out
    }
    const message = `Trader: ${label} was stopped after holding the account lock for ${seconds} s (hung). `
      + 'The next run continues.';
    if(isDry) {
      journal.write('alert_dry_run', {key: 'watchdog_expired', message});
      return;
    }
    // This alert first; then, if there is time, what the lock was holding back (also in the journal entry above).
    const first = {message, opts: {title: 'Trader alert', thread: 'ops', priority: 'high'}};
    for(const a of [first, ...unsent]) {
      try {
        alerts.send(a.message, {...a.opts, timeoutMs: ALERT_TIMEOUT_MS});
      } catch(err) {
        // best effort
      }
    }
  };
  const onAcquired = ({staleRemoved}) => {
    if(staleRemoved) {
      journal.write('stale_lock_removed', {holder: staleRemoved});
    }
    alerts.hold();
    return startWatchdog({ms: watchdogMs, onExpire, exit});
  };
  try {
    return await withAccountLock({waitMs, label, lockPath: accountLockPathFor(stateDir), now, sleep, onAcquired}, fn);
  } finally {
    alerts.release();
  }
}

module.exports = {accountPhase};
