/*
 * Overall deadlines, so a hung planning call cannot keep its run (and so the next scheduled one) waiting for long.
 */

const DEADLINES = Object.freeze({
  // Whole planning call, including its data, retries and continuations.
  checkInMs: 5 * 60e3,
  reviewMs: 15 * 60e3,
  // What an aborted call gets to clean up (record its cost) before it is left behind.
  graceMs: 5000,
  // EDGAR and news reads before the first stage, each: exits wait for these, so not for long.
  triggerDataMs: 30e3,
  // One news request of those reads: short enough to try a failed one again.
  newsRequestMs: 5000,
  // The second look at prices before a stop or target is sold: one attempt, the wait before an extra read, and all of it.
  secondLookMs: 5000,
  secondLookWaitMs: 2000,
  secondLookTotalMs: 15000,
  // Under the account lock, before the sells: one order lookup of a sync (agent-view.js) and all of them; the other agent's
  // sync, and how long its first one may take for it to be made again.
  lookupMs: 5000,
  lookupTotalMs: 20000,
  otherSyncMs: 20000,
  otherSlowMs: 5000,
  // Alpaca's calendar, read at the start of a day run: exits wait for it, so not for long.
  calendarMs: 10e3,
  // A planning session of the day agent: all of it; of that, its candidates, its news and filings, what the call leaves
  // for the save, and what must be left for it to be made.
  daySessionMs: 4 * 60e3,
  dayCandidatesMs: 45e3,
  dayNewsMs: 30e3,
  daySaveMs: 20e3,
  dayMinCallMs: 60e3,
});

/**
 * @description Runs fn with an abort signal that fires after ms. A call that has not settled graceMs after that is left
 *   behind: whatever it does later must check the signal.
 * @param {number} ms Deadline.
 * @param {number} graceMs Extra time to settle once aborted.
 * @param {Function} fn (signal) => Promise.
 * @returns {Promise<{expired: boolean, value: *}>} value is undefined when the call was left behind. Rejects with fn's
 *   error, unless the deadline had passed.
 */
async function withDeadline(ms, graceMs, fn) {
  const ctl = new AbortController();
  const timers = [];
  // These timers keep the process alive on purpose: a hung promise alone would not, and the run has to go on.
  const left = new Promise((resolve) => {
    timers.push(setTimeout(() => {
      ctl.abort();
      timers.push(setTimeout(() => resolve({expired: true, value: undefined}), graceMs));
    }, ms));
  });
  const call = (async () => fn(ctl.signal))().then(
    value => ({expired: ctl.signal.aborted, value}),
    (err) => {
      if(ctl.signal.aborted) {
        return {expired: true, value: undefined};
      }
      throw err;
    },
  );
  try {
    return await Promise.race([call, left]);
  } finally {
    timers.forEach(clearTimeout);
  }
}

/**
 * @description Deadlines with a caller's overrides (tests).
 * @param {Object} [over] Overrides.
 * @returns {Object} deadlines
 */
const deadlinesFor = over => ({...DEADLINES, ...over || {}});

module.exports = {withDeadline, deadlinesFor, DEADLINES};
