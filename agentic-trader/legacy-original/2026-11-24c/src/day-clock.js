/*
 * Alpaca's time for the day agent. What is due, how old a price is and how long there is to the close are all about Alpaca's
 * clock; the Mac's may be off, and then a price looks as if it were from the future, or stale, and nothing would be sold.
 *
 * A snapshot says when Alpaca's clock was asked, when its answer arrived, and what it said. The difference is known only
 * within the time the answer took, so the smallest that fits is taken: a slow answer is not a clock that is off.
 */

const {alertDaily} = require('./notify');

const ALERT_MS = 5000;

/**
 * @description How far Alpaca's clock is ahead of the Mac's.
 * @param {Object} snapshot Snapshot (clock, clockAskedAt, clockReadAt).
 * @returns {number} ms; 0 when it cannot be told
 */
function clockOffsetMs({clock, clockAskedAt, clockReadAt}) {
  const [said, asked, read] = [(clock || {}).timestamp, clockAskedAt, clockReadAt].map(t => Date.parse(t));
  if([said, asked, read].some(Number.isNaN)) {
    return 0;
  }
  const [least, most] = [said - read, said - asked];
  if(least > 0) {
    return least;
  }
  return most < 0 ? most : 0;
}

/**
 * @description A snapshot whose own times, which are the Mac's, are Alpaca's.
 * @param {Object} snapshot Snapshot.
 * @param {number} offsetMs From clockOffsetMs.
 * @returns {Object} snapshot
 */
function atAlpacaTime(snapshot, offsetMs) {
  const shift = t => new Date(Date.parse(t) + offsetMs).toISOString();
  const {takenAt, clockAskedAt, clockReadAt} = snapshot;
  return offsetMs === 0 ? snapshot
    : {...snapshot, takenAt: shift(takenAt), clockAskedAt: shift(clockAskedAt), clockReadAt: shift(clockReadAt)};
}

/**
 * @description Says, once a day, that the Mac's clock is off.
 * @param {Object} run Run state.
 * @param {number} offsetMs From clockOffsetMs.
 */
function alertClock(run, offsetMs) {
  if(Math.abs(offsetMs) <= ALERT_MS) {
    return;
  }
  const seconds = Math.round(Math.abs(offsetMs) / 1000);
  run.journal.write('mac_clock_off', {offsetMs});
  const message = `Trader: the Mac's clock is ${seconds} s ${offsetMs > 0 ? 'behind' : 'ahead of'} Alpaca's. Exits go by Alpaca's; `
    + 'swing\'s sells may be refused. Set the Mac\'s time.';
  alertDaily(run, 'mac_clock_off', message, {thread: 'ops', priority: 'high'});
}

module.exports = {alertClock, atAlpacaTime, clockOffsetMs};
