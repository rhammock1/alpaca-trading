/*
 * Alpaca's time, for both agents. How old a price is, how long there is to the close and (day) what is due are all about
 * Alpaca's clock; the Mac's may be off, and then a price looks as if it were from the future, or stale, and nothing would be sold.
 * How old they may be is the limits' business, and does not change.
 *
 * A snapshot says when Alpaca's clock was asked, when its answer arrived, and what it said. The difference is known only
 * within the time the answer took, so the smallest that fits is taken: a slow answer is not a clock that is off.
 *
 * The trades of the snapshot have the last word, as nothing trades in the future: the time is never earlier than the newest of
 * them, and a clock of Alpaca's that says it is, by more than a few seconds, is not used (the Mac's is). A trade time that neither
 * clock nor another stock's trade comes near is not believed, and its price is refused by the gate as before.
 *
 * A run has one offset (run.time.offsetMs), taken from its snapshot (adoptTime) and raised by what it reads later (inTimeOf).
 */

const {alertDaily} = require('./notify');

// Differences smaller than this are not journaled.
const JOURNAL_MS = 1000;
// What the gate, too, takes for a difference between two clocks.
const TOLERANCE_MS = 5000;
// How far a trade may be ahead of both clocks, or of another stock's trade, to be believed.
const SUPPORT_MS = 5 * 60e3;

/**
 * @description How far Alpaca's clock is ahead of the Mac's, as far as it says.
 * @param {Object} snapshot Snapshot (clock, clockAskedAt, clockReadAt).
 * @returns {number} ms; 0 when it cannot be told
 */
function saidOffsetMs({clock, clockAskedAt, clockReadAt}) {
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
 * @param {Object} snapshot Snapshot; clockOffsetMs: the offset its times have already.
 * @param {number} offsetMs From timeOf.
 * @returns {Object} snapshot
 */
function atAlpacaTime(snapshot, offsetMs) {
  const {takenAt, clockAskedAt, clockReadAt, clockOffsetMs: had = 0} = snapshot;
  if(offsetMs === had) {
    return snapshot;
  }
  const shift = t => (Number.isNaN(Date.parse(t)) ? t : new Date(Date.parse(t) + offsetMs - had).toISOString());
  const times = {takenAt: shift(takenAt), clockAskedAt: shift(clockAskedAt), clockReadAt: shift(clockReadAt)};
  return {...snapshot, ...times, clockOffsetMs: offsetMs};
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
  const saidMs = saidOffsetMs(snapshot);
  const newestMs = newestTradeMs(snapshot.quotes, nowMs + Math.max(saidMs, 0));
  const isContradicted = saidMs < 0 && newestMs - (nowMs + saidMs) > TOLERANCE_MS;
  const offsetMs = Math.max(isContradicted ? 0 : saidMs, newestMs - nowMs);
  return {offsetMs, saidMs, newestMs, isContradicted};
}

/**
 * @description Journals by how much the clocks differ and, once a day, says which is off.
 * @param {Object} run Run state {journal, stateDir, isDry, notify, today}.
 * @param {Object} time From timeOf.
 */
function noteTime(run, {offsetMs, saidMs, newestMs, isContradicted}) {
  const {journal} = run;
  const seconds = ms => Math.round(Math.abs(ms) / 1000);
  const high = {thread: 'ops', priority: 'high'};
  if(Math.abs(offsetMs) >= JOURNAL_MS) {
    journal.write('clock_offset', {offsetMs, saidMs});
  }
  if(isContradicted) {
    journal.write('alpaca_clock_contradicted', {saidMs, offsetMs, newestTrade: new Date(newestMs).toISOString()});
    const message = `Trader: Alpaca's clock is ${seconds(saidMs)} s behind the Mac's, but trades are newer than it says. It is not `
      + 'used: exits go by the Mac\'s clock and the trades. There is nothing to set.';
    alertDaily(run, 'alpaca_clock_contradicted', message, high);
  } else if(Math.abs(offsetMs) > TOLERANCE_MS) {
    // A trade is often a little newer than an answer that took its time.
    const whose = offsetMs - saidMs > TOLERANCE_MS ? 'the trades' : 'Alpaca\'s';
    const than = `${seconds(offsetMs)} s ${offsetMs > 0 ? 'behind' : 'ahead of'} ${whose}`;
    alertDaily(run, 'mac_clock_off', `Trader: the Mac's clock is ${than}. Exits go by ${whose}. Set the Mac's time.`, high);
  }
}

/**
 * @description Makes the time of a run what a snapshot of it says, and says so when a clock is off.
 * @param {Object} run Run state {time: {offsetMs} (changed), journal, ...}.
 * @param {Object} snapshot Snapshot, just taken.
 * @returns {Object} the snapshot, its times by that clock
 */
function adoptTime(run, snapshot) {
  const time = timeOf(snapshot, Date.now());
  noteTime(run, time);
  run.time.offsetMs = time.offsetMs;
  return atAlpacaTime(snapshot, time.offsetMs);
}

/**
 * @description A snapshot by the time of the run it is gated in, which is never earlier than the newest of its trades: prices may have
 *   been read again since it was taken.
 * @param {Object} run Run state {time: {offsetMs} (changed)}.
 * @param {Object} snapshot Snapshot.
 * @returns {Object} snapshot
 */
function inTimeOf({time}, snapshot) {
  const nowMs = Date.now();
  const newestMs = newestTradeMs(snapshot.quotes, nowMs + Math.max(time.offsetMs, 0));
  time.offsetMs = Math.max(time.offsetMs, newestMs - nowMs);
  return atAlpacaTime(snapshot, time.offsetMs);
}

module.exports = {adoptTime, inTimeOf, noteTime, timeOf};
