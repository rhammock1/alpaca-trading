/*
 * Ends this process when it has held the account lock too long (a hung read or submit). Its lock file stays behind and
 * lock.js's dead-process rule frees it for the next run. Dying mid-submit is safe: order ids are unique and fills are
 * re-read from Alpaca.
 *
 * The timer keeps the process alive until it is stopped, which it is when the lock is released: a promise that never settles,
 * with nothing else alive, must end here too, not silently. Once it has fired there is no way back: the alert gets hardExitMs at most,
 * and since an alert can block the whole process (the notify CLI is run synchronously), a worker thread kills the
 * process if nothing else has by then.
 */

const {Worker} = require('worker_threads');

const WATCHDOG_MS = 180000;
// Below 10 s, so the process is gone within 10 s of expiry whatever the alert does.
const HARD_EXIT_MS = 9000;
const WATCHDOG_EXIT_CODE = 70;

/**
 * @description Kills this process after ms from another thread, so a blocked main thread cannot prevent it.
 * @param {number} ms Delay.
 * @returns {void}
 */
function killFromThread(ms) {
  try {
    const code = `setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), ${Math.max(0, Math.trunc(ms))});`;
    const worker = new Worker(code, {eval: true});
    worker.on('error', () => {});
    worker.unref();
  } catch(err) {
    // the timer in startWatchdog still applies
  }
}

/**
 * @description Starts the watchdog.
 * @param {Object} opts Options.
 * @param {number} [opts.ms] Time allowed.
 * @param {Function} opts.onExpire Journals and alerts, at most once. May throw, reject or hang.
 * @param {Function} [opts.exit] Ends the process (tests inject one; then nothing is killed).
 * @param {number} [opts.hardExitMs] Longest time onExpire gets.
 * @returns {Function} stop(): call when the lock is released. Does nothing once the watchdog has fired.
 */
function startWatchdog({ms = WATCHDOG_MS, onExpire, exit = null, hardExitMs = HARD_EXIT_MS}) {
  const end = exit || (code => process.exit(code));
  let ended = false;
  let hard = null;
  const finish = () => {
    if(!ended) {
      ended = true;
      clearTimeout(hard);
      end(WATCHDOG_EXIT_CODE);
    }
  };
  const expire = () => {
    if(!exit) {
      killFromThread(hardExitMs);
    }
    // Not unref'd: if the hung call comes back now, the process must still end here with a nonzero code.
    hard = setTimeout(finish, hardExitMs);
    let alerted;
    try {
      alerted = onExpire();
    } catch(err) {
      alerted = null;
    }
    Promise.resolve(alerted).then(finish, finish);
  };
  // Not unref'd either: with nothing else alive, a call that never settles would end the process silently with exit code 0.
  const timer = setTimeout(expire, ms);
  return () => clearTimeout(timer);
}

module.exports = {startWatchdog, WATCHDOG_MS, HARD_EXIT_MS, WATCHDOG_EXIT_CODE};
