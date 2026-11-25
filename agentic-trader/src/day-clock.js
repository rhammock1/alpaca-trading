/*
 * Alpaca's time for the day agent. What is due, how old a price is and how long there is to the close are all about Alpaca's
 * clock; the Mac's may be off, and then a price looks as if it were from the future, or stale, and nothing would be sold.
 *
 * A snapshot says when Alpaca's clock was asked, when its answer arrived, and what it said. The difference is known only
 * within the time the answer took, so the smallest that fits is taken: a slow answer is not a clock that is off.
 *
 * The trades of the snapshot have the last word, as nothing trades in the future: the time is never earlier than the newest of
 * them, and a clock of Alpaca's that says it is, by more than a few seconds, is not used (the Mac's is). A trade time that neither
 * clock nor another stock's trade comes near is not believed, and its price is refused by the gate as before.
 */

const {alertDaily} = require('./notify');

// What the gate, too, takes for a difference between two clocks.
const TOLERANCE_MS = 5000;
// How far a trade may be ahead of both clocks, or of another stock's trade, to be believed.
const SUPPORT_MS = 5 * 60e3;

/**
 * @description How far Alpaca's clock is ahead of the Mac's, as far as it says.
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
 * @param {number} offsetMs From timeOf.
 * @returns {Object} snapshot
 */
function atAlpacaTime(snapshot, offsetMs) {
  const shift = t => new Date(Date.parse(t) + offsetMs).toISOString();
  const {takenAt, clockAskedAt, clockReadAt} = snapshot;
  return offsetMs === 0 ? snapshot
    : {...snapshot, takenAt: shift(takenAt), clockAskedAt: shift(clockAskedAt), clockReadAt: shift(clockReadAt)};
}

/**
 * @description The newest trade of a snapshot that can be believed: one that is not much later than the latest clock, or that
 *   another stock's trade comes near.
 * @param {*} quotes Snapshot's quotes.
 * @param {number} latestMs The later of the two clocks.
 * @returns {number} ms; -Infinity when there is none
 */
function newestTradeMs(quotes, latestMs) {
  const read = Object.values(quotes || {}).map(q => Date.parse(q && q.timestamp));
  const times = read.filter(Number.isFinite).sort((a, b) => b - a);
  const isSupported = (ms, i) => ms <= latestMs + SUPPORT_MS || times[i + 1] >= ms - SUPPORT_MS;
  const newest = times.find(isSupported);
  return newest === undefined ? -Infinity : newest;
}

/**
 * @description What time it is.
 * @param {Object} snapshot Snapshot.
 * @param {number} nowMs The Mac's clock, once the snapshot is there.
 * @returns {{offsetMs: number, saidMs: number, newestMs: number, isContradicted: boolean}} offsetMs: to be added to the Mac's
 *   clock; saidMs: what Alpaca's clock said it is; newestMs: the newest trade; isContradicted: that trade is later than that clock
 */
function timeOf(snapshot, nowMs) {
  const saidMs = clockOffsetMs(snapshot);
  const newestMs = newestTradeMs(snapshot.quotes, nowMs + Math.max(saidMs, 0));
  const isContradicted = saidMs < 0 && newestMs - (nowMs + saidMs) > TOLERANCE_MS;
  const offsetMs = Math.max(isContradicted ? 0 : saidMs, newestMs - nowMs);
  return {offsetMs, saidMs, newestMs, isContradicted};
}

/**
 * @description Says, once a day, which clock is off.
 * @param {Object} run Run state.
 * @param {Object} time From timeOf.
 */
function alertClock(run, {offsetMs, saidMs, newestMs, isContradicted}) {
  const {journal} = run;
  const seconds = ms => Math.round(Math.abs(ms) / 1000);
  const high = {thread: 'ops', priority: 'high'};
  if(isContradicted) {
    journal.write('alpaca_clock_contradicted', {saidMs, offsetMs, newestTrade: new Date(newestMs).toISOString()});
    const message = `Trader: Alpaca's clock is ${seconds(saidMs)} s behind the Mac's, but trades are newer than it says. It is not `
      + 'used: exits go by the Mac\'s clock and the trades. There is nothing to set.';
    alertDaily(run, 'alpaca_clock_contradicted', message, high);
    return;
  }
  if(Math.abs(offsetMs) <= TOLERANCE_MS) {
    return;
  }
  journal.write('mac_clock_off', {offsetMs, saidMs});
  const isByTrades = offsetMs !== saidMs;
  const than = isByTrades ? `${seconds(offsetMs)} s behind the trades` : `${seconds(offsetMs)} s ${offsetMs > 0 ? 'behind' : 'ahead of'} Alpaca's`;
  const message = `Trader: the Mac's clock is ${than}. Exits go by ${isByTrades ? 'the trades' : 'Alpaca\'s'}; swing's sells may be `
    + 'refused. Set the Mac\'s time.';
  alertDaily(run, 'mac_clock_off', message, high);
}

/**
 * @description Makes the time of a run what a snapshot of it says, and says so when a clock is off.
 * @param {Object} run Run state {time: {offsetMs} (changed), journal, ...}.
 * @param {Object} snapshot Snapshot, just taken.
 * @returns {Object} the snapshot, its times by that clock
 */
function adoptTime(run, snapshot) {
  const time = timeOf(snapshot, Date.now());
  alertClock(run, time);
  run.time.offsetMs = time.offsetMs;
  return atAlpacaTime(snapshot, time.offsetMs);
}

module.exports = {adoptTime, atAlpacaTime, clockOffsetMs, timeOf};
