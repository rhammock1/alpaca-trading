/*
 * The account lock. Both agents trade one Alpaca account, so both take the same lock (swing's state/cycle.lock, a
 * constant path) around snapshot -> reconcile -> gate -> submit. Claude calls and data gathering happen outside it.
 *
 * Acquiring, releasing, and when a lock may be broken are lock.js's rules, unchanged: a live process's lock is never
 * broken. The only difference is that a run waits for the lock instead of skipping at once.
 */

const path = require('path');
const {acquireLock} = require('./lock');
const {ACCOUNT_LOCK_PATH, AGENT_DIR} = require('./paths');

const WAIT_MS = 90000;
const POLL_MS = 500;

/**
 * @description Waits. The default for withAccountLock's injectable sleep.
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>} Resolves after ms.
 */
const defaultSleep = ms => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

/**
 * @description The account lock a run with this state directory uses: the shared constant for every directory of this
 *   program (both agents), and a lock inside the directory only for a directory elsewhere (a test's temp dir).
 * @param {string} stateDir State directory.
 * @returns {string} lock path
 */
function accountLockPathFor(stateDir) {
  const rel = path.relative(AGENT_DIR, path.resolve(stateDir));
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return outside ? path.join(stateDir, 'cycle.lock') : ACCOUNT_LOCK_PATH;
}

/**
 * @description The error for a lock that stayed held.
 * @param {number} waitMs How long we waited.
 * @param {Object|null} holder Lock contents, if readable.
 * @returns {Error} error with code LOCK_TIMEOUT and holder {pid, label, startedAt}
 */
function lockTimeout(waitMs, holder) {
  const {pid, label, startedAt} = holder || {};
  const who = `pid ${Number.isInteger(pid) ? pid : 'unknown'}${label ? `, ${String(label).slice(0, 60)}` : ''}`;
  const err = new Error(`the account lock was still held after ${Math.round(waitMs / 1000)} s (${who})`);
  return Object.assign(err, {code: 'LOCK_TIMEOUT', holder: {pid, label, startedAt}});
}

/**
 * @description Runs fn while holding the account lock. Polls for up to waitMs, then throws LOCK_TIMEOUT. The lock is
 *   always released afterwards, and only if it is still ours. Not reentrant.
 * @param {Object} opts Options.
 * @param {number} [opts.waitMs] Longest wait.
 * @param {string} opts.label Who is taking it (stored in the lock file).
 * @param {string} [opts.lockPath] Lock file.
 * @param {Function} [opts.now] Clock, ms.
 * @param {Function} [opts.sleep] Waits ms.
 * @param {Function} [opts.onAcquired] Called with {staleRemoved, waitedMs} once the lock is held; may return a function
 *   that is called once the lock has been released (the watchdog's stop).
 * @param {Function} fn Called with {staleRemoved, waitedMs}.
 * @returns {Promise<*>} fn's result
 */
async function withAccountLock(opts, fn) {
  const {waitMs = WAIT_MS, label, lockPath = ACCOUNT_LOCK_PATH, now = Date.now} = opts;
  const {sleep = defaultSleep, onAcquired = null} = opts;
  if(typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) {
    throw new Error('account lock: waitMs must be a finite number of milliseconds');
  }
  const startedAt = now();
  // A second bound, so a clock that stops or runs backwards cannot make the wait endless.
  let polls = Math.ceil(waitMs / POLL_MS);
  let lock = acquireLock(lockPath, {label});
  while(!lock.acquired) {
    const left = waitMs - (now() - startedAt);
    if(!(left > 0) || polls <= 0) {
      throw lockTimeout(waitMs, lock.holder);
    }
    polls -= 1;
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(POLL_MS, left));
    lock = acquireLock(lockPath, {label});
  }
  let afterRelease = null;
  try {
    const info = {staleRemoved: lock.staleRemoved, waitedMs: now() - startedAt};
    afterRelease = onAcquired ? onAcquired(info) : null;
    return await fn(info);
  } finally {
    lock.release();
    if(typeof afterRelease === 'function') {
      afterRelease();
    }
  }
}

module.exports = {withAccountLock, accountLockPathFor, WAIT_MS};
